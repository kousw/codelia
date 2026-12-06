import { expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import * as storage from "@codelia/storage";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { LinuxMxcBackend } from "../src/permissions/linux-mxc-backend";
import { LinuxRunscBackend } from "../src/permissions/linux-shell-backend";
import { authorizeRuntimeShell } from "../src/permissions/runtime-approval";
import { createShellAuthorizer } from "../src/permissions/shell-approval";
import {
	createMacMxcShellBackend,
	MacSeatbeltBackend,
	type ShellProtection,
} from "../src/permissions/shell-backend";
import { RuntimeState } from "../src/runtime-state";
import { SandboxContext } from "../src/sandbox/context";
import { createDirectoryMutationBroker } from "../src/sandbox/file-mutations";
import {
	approveFixture,
	fixtureShellAuthority,
	fixtureShellBackend,
} from "./fixtures/approval";

const backends = [{ name: "fixture", backend: fixtureShellBackend }];
if (
	process.platform === "darwin" &&
	process.env.CODELIA_TEST_APPROVAL_MAC_LIVE === "1"
) {
	backends.push({ name: "Seatbelt", backend: new MacSeatbeltBackend() });
	if (process.env.CODELIA_TEST_APPROVAL_MXC_LIVE === "1")
		backends.push({ name: "macOS MXC", backend: createMacMxcShellBackend() });
}
if (process.platform === "linux") {
	if (process.env.CODELIA_TEST_APPROVAL_LINUX_MXC_LIVE === "1")
		backends.push({ name: "Linux MXC", backend: new LinuxMxcBackend() });
	if (process.env.CODELIA_TEST_APPROVAL_LINUX_LIVE === "1")
		backends.push({ name: "Linux gVisor", backend: new LinuxRunscBackend() });
}

const workspace = () =>
	realpathSync(
		mkdtempSync(
			path.join(
				process.platform === "linux" ? homedir() : tmpdir(),
				"codelia-helper-test-",
			),
		),
	);

const fixtureMcpService = (cwd: string) =>
	({
		cwd,
		origin: "mcp_service",
		stdin: "pipe",
		trustedService: true,
		argv: ["/bin/sh", "-c", "exit 0"],
		mcpServiceEnvironment: { SERVICE_FIXTURE: "configured fixture" },
	}) as const;

test.skipIf(process.platform === "win32")(
	"MCP approval expires if the helper identity changes before launch",
	async () => {
		const root = workspace();
		const helper = storage.resolveTrustedHelperBinary();
		if (!helper) throw new Error("Expected the built helper");
		const resolver = spyOn(storage, "resolveTrustedHelperBinary");
		const launch = () => {
			throw new Error("unexpected launch");
		};
		try {
			const authorize = createShellAuthorizer({
				root,
				backend: { ...fixtureShellBackend, launch },
				authority: fixtureShellAuthority,
				dispatcher: new ApprovalDispatcher({ confirmation: approveFixture }),
			});
			let admitted = false;
			await expect(
				authorize(fixtureMcpService(root), async (admit) => {
					admitted = true;
					resolver.mockReturnValue({
						...helper,
						identity: `${helper.identity}:replaced`,
					});
					return admit();
				}),
			).rejects.toThrow("approval_expired");
			expect(admitted).toBe(true);
		} finally {
			resolver.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"MCP service environment cannot launch without a trusted helper",
	async () => {
		const root = workspace();
		const resolver = spyOn(
			storage,
			"resolveTrustedHelperBinary",
		).mockReturnValue(undefined);
		try {
			const authorize = createShellAuthorizer({
				root,
				backend: fixtureShellBackend,
				authority: fixtureShellAuthority,
				dispatcher: new ApprovalDispatcher({ confirmation: approveFixture }),
			});
			await expect(
				authorize(fixtureMcpService(root), async () => {
					throw new Error("unexpected launch");
				}),
			).rejects.toThrow("sandbox_mcp_service_environment_unavailable");
		} finally {
			resolver.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"additional shell write roots cannot grant access to the baseline helper directory",
	async () => {
		const helper = storage.resolveTrustedHelperBinary();
		if (!helper) throw new Error("Expected the built helper");
		const root = workspace();
		try {
			const state = new RuntimeState();
			state.setRuntimeEnvironment({
				environment: { preset: "tui-local" },
				adapters: { shellProtectionBackend: fixtureShellBackend },
			});
			state.runtimeSandboxRoot = root;
			state.runtimeWorkingDir = root;
			await expect(
				authorizeRuntimeShell(state)(
					{
						cwd: root,
						origin: "parent_agent",
						source: "touch fixture.txt",
						additionalWriteRoots: [path.dirname(helper.file)],
					},
					async () => {
						throw new Error("unexpected launch");
					},
				),
			).rejects.toThrow("outside_authority_ceiling");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.each(backends)(
	"fixed file mutations use the Rust helper ($name)",
	async ({ backend }) => {
		const root = workspace();
		try {
			const parent = path.join(root, "MixedCase");
			mkdirSync(parent);
			const alternateCase = existsSync(path.join(root, "mixedcase"));
			const destination = path.join(
				alternateCase ? "mixedcase" : "MixedCase",
				"new",
				"created.txt",
			);
			const protection = {
				root,
				cwd: root,
				profile: "development",
				writeRoots: [root],
				protectedPaths: [],
				stdin: "pipe",
			} satisfies ShellProtection;
			const mutations = createDirectoryMutationBroker({
				backend,
				useFixedSeatbelt: true,
				resolveProtection: () => protection,
			});
			const context = await SandboxContext.create(root, {
				protectResources: true,
				sandboxMode: "workspace-write",
				mutations,
			});
			const selected = context.selectFile(destination, "write");
			if (selected.identity !== null)
				throw new Error("Expected a missing file");
			expect(selected.parent).toBe(parent);
			if (backend.virtualizesHostFileIdentity) {
				expect(context.supportsDirectoryMutation()).toBe(false);
				await expect(
					context
						.bindFiles([selected])
						.writeSelectedFile(destination, "created"),
				).rejects.toThrow("sandbox_directory_mutation_unavailable");
				return;
			}
			expect(context.supportsDirectoryMutation()).toBe(true);
			await context
				.bindFiles([selected])
				.writeSelectedFile(destination, "created");
			expect(
				readFileSync(path.join(parent, "new", "created.txt"), "utf8"),
			).toBe("created");
			await context.moveSelectedFile(destination, "moved.txt", "moved");
			expect(existsSync(path.join(root, destination))).toBe(false);
			expect(readFileSync(path.join(root, "moved.txt"), "utf8")).toBe("moved");
			await context.deleteSelectedFile("moved.txt");
			expect(existsSync(path.join(root, "moved.txt"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("a helper masked by the sandbox is unavailable for directory mutation", async () => {
	const root = workspace();
	try {
		const checkout = path.resolve(import.meta.dir, "../../..");
		const broker = createDirectoryMutationBroker({
			backend: fixtureShellBackend,
			resolveProtection: () => ({
				root,
				cwd: root,
				profile: "development",
				writeRoots: [root],
				protectedPaths: [checkout],
				stdin: "pipe",
			}),
		});
		const context = await SandboxContext.create(root, { mutations: broker });
		expect(context.supportsDirectoryMutation()).toBe(false);
		await expect(context.writeSelectedFile("new.txt", "data")).rejects.toThrow(
			"sandbox_directory_mutation_unavailable",
		);
		expect(existsSync(path.join(root, "new.txt"))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32").each(backends)(
	"approved MCP service receives environment and subsequent stdin ($name)",
	async ({ backend }) => {
		const root = workspace();
		try {
			const launches: string[][] = [];
			const authorize = createShellAuthorizer({
				root,
				backend: {
					...backend,
					supports: backend.supports.bind(backend),
					supportsInvocation: backend.supportsInvocation?.bind(backend),
					launch: (invocation, protection) => {
						if (invocation.kind !== "argv") throw new Error("Expected argv");
						launches.push([invocation.executable, ...invocation.args]);
						return backend.launch(invocation, protection);
					},
				},
				authority: fixtureShellAuthority,
				dispatcher: new ApprovalDispatcher({ confirmation: approveFixture }),
			});
			const command =
				'IFS= read -r message; printf "%s|%s" "$SERVICE_FIXTURE" "$message"';
			const result = await authorize(
				{
					cwd: root,
					origin: "mcp_service",
					stdin: "pipe",
					trustedService: true,
					argv: ["/bin/sh", "-c", command],
					mcpServiceEnvironment: { SERVICE_FIXTURE: "configured fixture" },
				},
				async (admit) => {
					const child = admit();
					let stdout = "";
					let stderr = "";
					child.stdout.setEncoding("utf8").on("data", (data) => {
						stdout += data;
					});
					child.stderr.setEncoding("utf8").on("data", (data) => {
						stderr += data;
					});
					child.stdin?.end("protocol message\n");
					const [code] = await once(child, "close");
					return { stdout, stderr, code };
				},
			);
			expect(result).toEqual({
				stdout: "configured fixture|protocol message",
				stderr: "",
				code: 0,
			});
			expect(path.basename(launches[0][0])).toBe("codelia-helper");
			expect(launches[0].slice(1, 3)).toEqual(["mcp-env", "--"]);
			expect(JSON.stringify(launches)).not.toContain("configured fixture");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
