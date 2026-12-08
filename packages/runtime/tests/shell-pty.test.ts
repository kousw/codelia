import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DependencyKey, ToolContext } from "@codelia/core";
import { TaskRegistryStore } from "@codelia/storage";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { createShellAuthorizer } from "../src/permissions/shell-approval";
import {
	fixedBash,
	type ProtectedShellBackend,
	type ShellChild,
	type ShellProtection,
	UserShellBackend,
} from "../src/permissions/shell-backend";
import { SandboxContext } from "../src/sandbox/context";
import { TaskManager } from "../src/tasks";
import {
	createShellStdinWriteTool,
	createShellTool,
	createShellWaitTool,
} from "../src/tools/shell";
import { VolatileToolOutputCacheStore } from "../src/volatile-stores";

let root: string;
let storageRoot: string;
let tasks: TaskManager;
let prevHome: string | undefined;
let prevLayout: string | undefined;
let prevXdgConfig: string | undefined;
let prevXdgState: string | undefined;
let prevXdgCache: string | undefined;
let prevXdgData: string | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "codelia-pty-test-")));
	storageRoot = realpathSync(
		mkdtempSync(path.join(tmpdir(), "codelia-pty-storage-")),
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
	tasks = new TaskManager({
		registry: new TaskRegistryStore(path.join(storageRoot, "tasks")),
	});
});

afterEach(async () => {
	await tasks.shutdown();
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

const createToolContext = (): ToolContext => {
	const deps: Record<string, unknown> = {};
	return {
		deps,
		now: () => new Date(),
		resolve: async <T>(key: DependencyKey<T>): Promise<T> => {
			if (key.id in deps) return deps[key.id] as T;
			const created = await key.create();
			deps[key.id] = created;
			return created;
		},
	};
};

describe.skipIf(process.platform === "win32")("shell PTY support", () => {
	test("runs TTY-dependent commands and interactive stdin_mode=pipe through codelia-helper pty", async () => {
		const sandbox = await SandboxContext.create(root, {
			sandboxMode: "full-access",
		});
		const sandboxKey: DependencyKey<SandboxContext> = {
			id: "sandbox-pty-test",
			create: () => sandbox,
		};
		const authorizeShell = createShellAuthorizer({
			root,
			sandboxMode: "full-access",
			fullAccessAutoAllow: true,
			authority: {
				investigation: true,
				workspaceWrite: "granted",
				stdinPipe: "granted",
			},
			resolveSource: fixedBash,
			backend: new UserShellBackend(),
		});
		const outputCacheStore = new VolatileToolOutputCacheStore();
		const shellTool = createShellTool(sandboxKey, {
			authorizeShell,
			taskManager: tasks,
			outputCacheStore,
		});
		const stdinWriteTool = createShellStdinWriteTool({
			taskManager: tasks,
			outputCacheStore,
		});
		const waitTool = createShellWaitTool({
			taskManager: tasks,
			outputCacheStore,
		});
		const ctx = createToolContext();

		// 1) Foreground pty=true with stdin_mode=closed verifies /dev/null stdin EOF + TTY stdout/stderr + /dev/tty.
		const fgResult = await shellTool.executeRaw(
			JSON.stringify({
				command:
					"! test -t 0 && test -t 1 && ! read -r _ && echo STDOUT_TTY && echo STDERR_TTY >&2 && echo DEVTTY_OK > /dev/tty",
				pty: true,
			}),
			ctx,
		);
		expect(fgResult.type).toBe("json");
		const fgValue =
			fgResult.type === "json"
				? (fgResult.value as Record<string, unknown>)
				: {};
		expect(fgValue.state).toBe("completed");
		expect(fgValue.exit_code).toBe(0);
		expect(String(fgValue.stdout)).toContain("STDOUT_TTY");
		expect(String(fgValue.stdout)).toContain("STDERR_TTY");
		expect(String(fgValue.stdout)).toContain("DEVTTY_OK");

		// 2) Detached pty=true + stdin_mode=pipe + shell_stdin_write drives an interactive read.
		const startResult = await shellTool.executeRaw(
			JSON.stringify({
				command: 'IFS= read -r line; printf "ECHOED:%s\\n" "$line"',
				detached_wait: true,
				stdin_mode: "pipe",
				pty: true,
			}),
			ctx,
		);
		expect(startResult.type).toBe("json");
		const key =
			startResult.type === "json"
				? String((startResult.value as Record<string, unknown>).key)
				: "";
		expect(key.length).toBeGreaterThan(0);

		await stdinWriteTool.executeRaw(
			JSON.stringify({
				key,
				text: "interactive-pty-input",
				append_newline: true,
				close: true,
			}),
			ctx,
		);

		const doneResult = await waitTool.executeRaw(
			JSON.stringify({ key, wait_timeout: 10 }),
			ctx,
		);
		expect(doneResult.type).toBe("json");
		const doneValue =
			doneResult.type === "json"
				? (doneResult.value as Record<string, unknown>)
				: {};
		expect(doneValue.state).toBe("completed");
		expect(doneValue.exit_code).toBe(0);
		expect(String(doneValue.stdout)).toContain("ECHOED:interactive-pty-input");
	});

	test("fails closed on backends without supportsPty, rejects child_agent, and marks concurrency exclusive", async () => {
		const noPtyBackend: ProtectedShellBackend = {
			supportsReadOnlyPaths: true,
			supports: () => true,
			launch: () => ({}) as ShellChild,
		};
		const prompts: string[] = [];
		const authorize = createShellAuthorizer({
			root,
			sandboxMode: "workspace-write",
			authority: {
				investigation: true,
				workspaceWrite: "granted",
				stdinPipe: "granted",
			},
			resolveSource: fixedBash,
			backend: noPtyBackend,
			dispatcher: new ApprovalDispatcher({
				confirmation: {
					confirm: async (req) => {
						prompts.push(req.preview);
						return { requestId: req.requestId, choice: "allow_once" };
					},
				},
			}),
		});

		await expect(
			authorize(
				{
					cwd: root,
					source: "echo hi",
					origin: "parent_agent",
					pty: true,
				},
				(admission) => admission("t1"),
			),
		).rejects.toThrow();
		expect(prompts).toHaveLength(0);

		await expect(
			authorize(
				{
					cwd: root,
					source: "echo hi",
					origin: "child_agent",
					pty: true,
				},
				(admission) => admission("t2"),
			),
		).rejects.toThrow("pty_not_permitted");

		expect(
			authorize.classifyConcurrency?.({
				cwd: root,
				source: "echo hi",
				origin: "parent_agent",
				pty: true,
			}),
		).toBe("exclusive");

		// Confirm preview mentions PTY when backend supports it.
		const ptyBackend: ProtectedShellBackend = {
			supportsReadOnlyPaths: true,
			supportsPty: true,
			supports: () => true,
			launch: (_inv, _prot: ShellProtection) => ({}) as ShellChild,
		};
		const authorizePty = createShellAuthorizer({
			root,
			sandboxMode: "workspace-write",
			authority: {
				investigation: true,
				workspaceWrite: "granted",
				stdinPipe: "granted",
			},
			resolveSource: fixedBash,
			backend: ptyBackend,
			dispatcher: new ApprovalDispatcher({
				confirmation: {
					confirm: async (req) => {
						prompts.push(req.preview);
						return { requestId: req.requestId, choice: "allow_once" };
					},
				},
			}),
		});
		await authorizePty(
			{
				cwd: root,
				source: "echo hi",
				origin: "parent_agent",
				pty: true,
			},
			(admission) => admission("t3"),
		);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Terminal: PTY (stderr merged into stdout)");
	});
});
