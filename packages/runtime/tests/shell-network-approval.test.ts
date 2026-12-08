import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { PermissionRule } from "@codelia/config";
import {
	type ApprovalChoice,
	ApprovalDispatcher,
	type Confirmation,
} from "../src/permissions/dispatch";
import { NETWORK_CEILING_ANY } from "../src/permissions/network-egress";
import { buildLocalShellEvidence } from "../src/permissions/review-evidence";
import {
	createShellAuthorizer,
	type ShellApprovalInput,
} from "../src/permissions/shell-approval";
import {
	fixedBash,
	type ProtectedShellBackend,
	type ShellChild,
	type ShellProtection,
} from "../src/permissions/shell-backend";

let root: string;
let storageRoot: string;
let prevHome: string | undefined;
let prevLayout: string | undefined;
let prevXdgConfig: string | undefined;
let prevXdgState: string | undefined;
let prevXdgCache: string | undefined;
let prevXdgData: string | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "codelia-net-approve-")));
	storageRoot = realpathSync(
		mkdtempSync(path.join(tmpdir(), "codelia-net-storage-")),
	);
	mkdirSync(path.join(storageRoot, "home"), { recursive: true });
	mkdirSync(path.join(storageRoot, "config"), { recursive: true });
	mkdirSync(path.join(storageRoot, "state"), { recursive: true });
	mkdirSync(path.join(storageRoot, "cache"), { recursive: true });
	mkdirSync(path.join(storageRoot, "data"), { recursive: true });
	prevHome = process.env.HOME;
	prevLayout = process.env.CODELIA_LAYOUT;
	prevXdgConfig = process.env.XDG_CONFIG_HOME;
	prevXdgState = process.env.XDG_STATE_HOME;
	prevXdgCache = process.env.XDG_CACHE_HOME;
	prevXdgData = process.env.XDG_DATA_HOME;
	process.env.HOME = path.join(storageRoot, "home");
	process.env.CODELIA_LAYOUT = "xdg";
	process.env.XDG_CONFIG_HOME = path.join(storageRoot, "config");
	process.env.XDG_STATE_HOME = path.join(storageRoot, "state");
	process.env.XDG_CACHE_HOME = path.join(storageRoot, "cache");
	process.env.XDG_DATA_HOME = path.join(storageRoot, "data");
});

afterEach(() => {
	if (prevHome === undefined) delete process.env.HOME;
	else process.env.HOME = prevHome;
	if (prevLayout === undefined) delete process.env.CODELIA_LAYOUT;
	else process.env.CODELIA_LAYOUT = prevLayout;
	if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = prevXdgConfig;
	if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevXdgState;
	if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
	else process.env.XDG_CACHE_HOME = prevXdgCache;
	if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
	else process.env.XDG_DATA_HOME = prevXdgData;
	rmSync(root, { recursive: true, force: true });
	rmSync(storageRoot, { recursive: true, force: true });
});

const createRecordingBackend = (options: {
	supportsNetworkEgressProxy?: true;
	launches: ShellProtection[];
}): ProtectedShellBackend => ({
	supportsReadOnlyPaths: true,
	supportsCommandBinding: true,
	...(options.supportsNetworkEgressProxy
		? { supportsNetworkEgressProxy: true as const }
		: {}),
	supports: () => true,
	launch: (_invocation, protection) => {
		options.launches.push(protection);
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			stdin: null,
		}) as unknown as ShellChild;
		queueMicrotask(() => child.emit("close", 0, null));
		return child;
	},
});

const setup = (
	options: {
		sandboxMode?: "readonly" | "workspace-write" | "full-access";
		autoReview?: boolean;
		reviewDecision?: "allow_once" | "deny";
		userChoice?: ApprovalChoice;
		confinedAutoLaunch?: boolean;
		supportsNetworkEgressProxy?: boolean;
		shellNetworkPolicy?: { allowDomains?: string[]; denyDomains?: string[] };
		networkEgressCeiling?: string[];
		allow?: PermissionRule[];
		deny?: PermissionRule[];
	} = {},
) => {
	const launches: ShellProtection[] = [];
	const reviews: Record<string, unknown>[] = [];
	const prompts: Confirmation[] = [];
	const proxyStarts: Array<{
		allowDomains: readonly string[];
		denyDomains: readonly string[];
	}> = [];
	let proxyCloses = 0;

	const dispatcher = new ApprovalDispatcher({
		review: {
			categories: ["local_shell"],
			buildEvidence: async (request) =>
				buildLocalShellEvidence(request, root, {
					original: "Install npm dependencies and check CI status.",
					corrections: [],
				}),
			review: async (packet, _signal, request) => {
				reviews.push(JSON.parse(packet).evidence.operation);
				return {
					request_id: request.id,
					decision: options.reviewDecision ?? "allow_once",
					reason: "Matches user request.",
				};
			},
		},
		confirmation: {
			confirm: async (request) => {
				prompts.push(request);
				return {
					requestId: request.requestId,
					choice: options.userChoice ?? "allow_once",
				};
			},
		},
	});

	const sandboxMode = options.sandboxMode ?? "workspace-write";
	const authorize = createShellAuthorizer({
		root,
		sandboxMode,
		authority: {
			investigation: true,
			workspaceWrite: sandboxMode === "readonly" ? "forbid" : "granted",
			stdinPipe: "granted",
			networkEgressCeiling: options.networkEgressCeiling ?? [
				NETWORK_CEILING_ANY,
			],
		},
		policy: () => ({
			...(options.allow ? { allow: options.allow } : {}),
			...(options.deny ? { deny: options.deny } : {}),
		}),
		shellNetworkPolicy: options.shellNetworkPolicy,
		autoReviewEnabled: options.autoReview ? () => true : undefined,
		confinedLaunchRevision: options.confinedAutoLaunch
			? () => "rev-1"
			: undefined,
		resolveSource: fixedBash,
		backend: createRecordingBackend({
			supportsNetworkEgressProxy:
				options.supportsNetworkEgressProxy === false ? undefined : true,
			launches,
		}),
		escalationBackend: createRecordingBackend({ launches }),
		dispatcher,
		startEgressProxy: async (proxyOptions) => {
			proxyStarts.push({
				allowDomains: proxyOptions.allowDomains,
				denyDomains: proxyOptions.denyDomains ?? [],
			});
			return Object.freeze({
				port: 43210,
				allowDomains: proxyOptions.allowDomains,
				denyDomains: proxyOptions.denyDomains ?? [],
				getBlockedAttempts: () => [],
				close: async () => {
					proxyCloses += 1;
				},
			});
		},
	});

	const run = (
		overrides: Omit<Partial<ShellApprovalInput>, "argv"> & {
			source?: string;
		} = {},
	) =>
		authorize(
			{
				cwd: root,
				source: "npm install",
				origin: "parent_agent",
				networkAllowDomains: ["registry.npmjs.org"],
				justification: "Install dependencies for tests.",
				...overrides,
			},
			(admission) => admission("task-1"),
		);

	return {
		authorize,
		run,
		launches,
		reviews,
		prompts,
		proxyStarts,
		getProxyCloses: () => proxyCloses,
	};
};

describe("scoped network egress approval and lifecycle", () => {
	test("prompts human in explicit confirmation mode, starts ephemeral proxy, and keeps sandbox confined", async () => {
		const ctx = setup({ autoReview: false, confinedAutoLaunch: true });
		await ctx.run();

		expect(ctx.reviews).toHaveLength(0);
		expect(ctx.prompts).toHaveLength(1);
		expect(ctx.prompts[0].escalation).toBeUndefined();
		expect(ctx.prompts[0].preview).toContain(
			"Network: scoped proxy only (allowed domains: registry.npmjs.org",
		);
		expect(ctx.prompts[0].route.additional).toEqual([
			{ operation: "network", target: "registry.npmjs.org" },
		]);
		expect(ctx.proxyStarts).toEqual([
			{ allowDomains: ["registry.npmjs.org"], denyDomains: [] },
		]);
		expect(ctx.launches).toHaveLength(1);
		expect(ctx.launches[0].profile).toBe("development");
		expect(ctx.launches[0].networkProxyPort).toBe(43210);
		await Bun.sleep(10);
		expect(ctx.getProxyCloses()).toBe(1);
	});

	test("routes non-destructive workspace-write network requests through Auto Review with scoped_proxy evidence", async () => {
		const ctx = setup({ autoReview: true, reviewDecision: "allow_once" });
		await ctx.run();

		expect(ctx.prompts).toHaveLength(0);
		expect(ctx.reviews).toHaveLength(1);
		expect(ctx.reviews[0].network).toEqual({
			mode: "scoped_proxy",
			allowedDomains: ["registry.npmjs.org"],
		});
		expect(ctx.launches[0].profile).toBe("development");
		expect(ctx.launches[0].networkProxyPort).toBe(43210);
	});

	test("keeps destructive commands and readonly mode strictly human-confirmed", async () => {
		const destructive = setup({ autoReview: true });
		await destructive.run({
			source: "gh repo delete org/repo",
			networkAllowDomains: ["api.github.com"],
		});
		expect(destructive.reviews).toHaveLength(0);
		expect(destructive.prompts).toHaveLength(1);

		const readonly = setup({ sandboxMode: "readonly", autoReview: true });
		await readonly.run({
			source: "curl https://api.github.com/zen",
			networkAllowDomains: ["api.github.com"],
		});
		expect(readonly.reviews).toHaveLength(0);
		expect(readonly.prompts).toHaveLength(1);
		expect(readonly.launches[0].profile).toBe("investigation");
		expect(readonly.launches[0].writeRoots).toEqual([]);
	});

	test("grants verified global shell.network.allow_domains without extra prompt and enforces deny_domains before confirmation", async () => {
		const preApproved = setup({
			confinedAutoLaunch: true,
			shellNetworkPolicy: {
				allowDomains: ["registry.npmjs.org", "*.githubusercontent.com"],
				denyDomains: ["evil.githubusercontent.com"],
			},
		});
		await preApproved.run({
			source: "npm install",
			networkAllowDomains: ["registry.npmjs.org", "raw.githubusercontent.com"],
		});
		expect(preApproved.prompts).toHaveLength(0);
		expect(preApproved.reviews).toHaveLength(0);
		expect(preApproved.launches).toHaveLength(1);
		expect(preApproved.launches[0].networkAllowDomains).toContain(
			"registry.npmjs.org",
		);
		expect(preApproved.launches[0].networkDenyDomains).toEqual([
			"evil.githubusercontent.com",
		]);

		// Explicit deny_domains blocks before confirmation or review.
		await expect(
			preApproved.run({
				source: "curl https://evil.githubusercontent.com/x",
				networkAllowDomains: ["evil.githubusercontent.com"],
			}),
		).rejects.toThrow(/network_domain_denied|denied/i);
		expect(preApproved.prompts).toHaveLength(0);

		// Invalid domain (localhost / IP literal) rejected before confirmation.
		await expect(
			preApproved.run({
				source: "curl http://169.254.169.254/latest/meta-data",
				networkAllowDomains: ["169.254.169.254"],
			}),
		).rejects.toThrow();
		expect(preApproved.prompts).toHaveLength(0);
	});

	test("saved allow rules never grant unconfigured network_allow_domains", async () => {
		const ctx = setup({
			allow: [{ tool: "shell", command: "npm install" }],
		});
		await ctx.run({
			source: "npm install",
			networkAllowDomains: ["registry.npmjs.org"],
		});
		expect(ctx.prompts).toHaveLength(1);
	});

	test("fails closed on unsupported backend, child_agent widening, and escalation combination", async () => {
		const unsupported = setup({ supportsNetworkEgressProxy: false });
		await expect(unsupported.run()).rejects.toThrow();
		expect(unsupported.prompts).toHaveLength(0);

		const ctx = setup();
		await expect(
			ctx.run({
				origin: "child_agent",
				networkAllowDomains: ["registry.npmjs.org"],
			}),
		).rejects.toThrow("network_egress_not_permitted");

		await expect(
			ctx.run({
				escalation: "unsandboxed",
				networkAllowDomains: ["registry.npmjs.org"],
			}),
		).rejects.toThrow("escalation_with_network_allow_domains");

		expect(
			ctx.authorize.classifyConcurrency?.({
				cwd: root,
				source: "echo hi",
				origin: "parent_agent",
				networkAllowDomains: ["registry.npmjs.org"],
			}),
		).toBe("exclusive");
	});

	test("never bypasses ungranted workspaceWrite=confirm into Auto Review when global network or stdin grants exist", async () => {
		for (const variant of [
			{
				label: "network allow only",
				stdinPipe: "forbid" as const,
				shellNetworkPolicy: { allowDomains: ["registry.npmjs.org"] },
			},
			{
				label: "stdin grant only",
				stdinPipe: "granted" as const,
				shellNetworkPolicy: undefined,
			},
			{
				label: "both network allow and stdin grant",
				stdinPipe: "granted" as const,
				shellNetworkPolicy: { allowDomains: ["registry.npmjs.org"] },
			},
		]) {
			const launches: ShellProtection[] = [];
			const reviews: string[] = [];
			const prompts: string[] = [];
			const authorize = createShellAuthorizer({
				root,
				sandboxMode: "workspace-write",
				authority: {
					investigation: true,
					workspaceWrite: "confirm",
					stdinPipe: variant.stdinPipe,
					networkEgressCeiling: [NETWORK_CEILING_ANY],
				},
				shellNetworkPolicy: variant.shellNetworkPolicy,
				autoReviewEnabled: () => true,
				resolveSource: fixedBash,
				backend: createRecordingBackend({
					supportsNetworkEgressProxy: true,
					launches,
				}),
				dispatcher: new ApprovalDispatcher({
					confirmation: {
						confirm: async (request) => {
							prompts.push(request.preview);
							return {
								requestId: request.requestId,
								choice: "allow_once",
							};
						},
					},
					review: {
						categories: ["local_shell"],
						buildEvidence: async (request) =>
							buildLocalShellEvidence(request, root, {
								original: "Install dependencies.",
								corrections: [],
							}),
						review: async (_packet, _signal, request) => {
							reviews.push(request.id);
							return {
								request_id: request.id,
								decision: "allow_once",
								reason: "should not be called",
							};
						},
					},
				}),
			});
			await authorize(
				{
					cwd: root,
					source: "npm install",
					origin: "parent_agent",
				},
				(admission) => admission("task-ungranted"),
			);
			expect(reviews, variant.label).toHaveLength(0);
			expect(prompts, variant.label).toHaveLength(1);
		}
	});

	test("never attaches global allow_domains implicitly to offline commands and keeps unsupported backends working", async () => {
		const unsupported = setup({
			supportsNetworkEgressProxy: false,
			confinedAutoLaunch: true,
			shellNetworkPolicy: {
				allowDomains: ["registry.npmjs.org"],
			},
		});
		// Offline command without networkAllowDomains succeeds even on a backend without proxy support.
		await unsupported.run({
			source: "bun test",
			networkAllowDomains: undefined,
		});
		expect(unsupported.launches).toHaveLength(1);
		expect(unsupported.launches[0].networkAllowDomains).toBeUndefined();
		expect(unsupported.proxyStarts).toHaveLength(0);
	});

	test("requires review/confirmation for external_mutation or opaque commands even on pre-approved global domains", async () => {
		const ctx = setup({
			confinedAutoLaunch: true,
			autoReview: true,
			shellNetworkPolicy: {
				allowDomains: ["registry.npmjs.org"],
			},
		});
		// npm publish is external_mutation -> cannot bypass via pre-approved global allow_domains.
		await ctx.run({
			source: "npm publish",
			networkAllowDomains: ["registry.npmjs.org"],
		});
		expect(ctx.reviews).toHaveLength(1);
		expect(ctx.launches).toHaveLength(1);

		// Opaque/indirect command -> cannot bypass via pre-approved global allow_domains, and stays human-confirmed.
		await ctx.run({
			source: 'bash -c "npm install"',
			networkAllowDomains: ["registry.npmjs.org"],
		});
		expect(ctx.prompts).toHaveLength(1);
	});

	test("keeps investigation FS profile read-only when network_allow_domains is requested on an investigation command", async () => {
		const ctx = setup({ autoReview: true });
		await ctx.run({
			source: "git status",
			networkAllowDomains: ["api.github.com"],
		});
		expect(ctx.reviews).toHaveLength(1);
		expect(ctx.launches).toHaveLength(1);
		expect(ctx.launches[0].profile).toBe("investigation");
		expect(ctx.launches[0].writeRoots).toEqual([]);
		expect(ctx.launches[0].networkAllowDomains).toEqual(["api.github.com"]);
	});

	test("keeps model wildcard requests strictly human-confirmed and rejects shared-hosting wildcards upfront", async () => {
		const ctx = setup({ autoReview: true });
		await ctx.run({
			source: "npm install",
			networkAllowDomains: ["*.githubusercontent.com"],
		});
		expect(ctx.reviews).toHaveLength(0);
		expect(ctx.prompts).toHaveLength(1);
		expect(ctx.prompts[0].preview).toContain("Wildcard network domain");

		for (const disallowed of [
			"*.github.io",
			"*.amazonaws.com",
			"*.co.uk",
			"*.ngrok-free.app",
		]) {
			await expect(
				ctx.run({
					source: "curl https://example.github.io",
					networkAllowDomains: [disallowed],
				}),
			).rejects.toThrow(/network_wildcard_disallowed|denied/i);
		}
		expect(ctx.prompts).toHaveLength(1);
	});
});
