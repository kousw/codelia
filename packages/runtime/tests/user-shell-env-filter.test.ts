import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveShellConfig } from "../src/config";
import type { ApprovalRequest } from "../src/permissions/dispatch";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { buildLinuxMxcFilesystemPolicy } from "../src/permissions/linux-mxc-backend";
import { linuxRunscMountArgs } from "../src/permissions/linux-shell-backend";
import { createShellAuthorizer } from "../src/permissions/shell-approval";
import type {
	ProtectedShellBackend,
	ShellProtection,
} from "../src/permissions/shell-backend";
import {
	computeEnvAuthorityDigest,
	normalizeUtf8Locale,
	resolveConfinedEnvironment,
	resolveFullAccessEnvironment,
} from "../src/permissions/user-shell/env-filter";
import {
	clearRegisteredLaunchEnvironmentsForTests,
	extractReadableEnvDirectories,
	formatPosixEnvScript,
	registerLaunchEnvironment,
	resolveRegisteredLaunchBundle,
	resolveRegisteredLaunchEnvironment,
} from "../src/permissions/user-shell/launch-env-store";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string): string => {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
	clearRegisteredLaunchEnvironmentsForTests();
});

describe("user-shell env-filter", () => {
	test("filtered mode inherits ordinary vars while stripping injection hooks, CODELIA_*, IPC sockets, and name/value secrets", () => {
		const resolved = resolveConfinedEnvironment(
			{
				CUSTOM_TOOLCHAIN_ROOT: "/opt/custom-sdk",
				EDITOR: "vim",
				LANG: "ja_JP.UTF-8",
				PATH: "/custom/bin:/usr/bin",
				HOME: "/Users/test",
				TMPDIR: "/tmp/host",
				XDG_CACHE_HOME: "/Users/test/.cache",
				GIT_OPTIONAL_LOCKS: "1",
				BASH_ENV: "/tmp/hook.sh",
				LD_PRELOAD: "/tmp/evil.so",
				DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
				"BASH_FUNC_ls%%": "() { evil; }",
				NODE_OPTIONS: "--require /tmp/evil.js",
				ZDOTDIR: "/tmp/zdot",
				FPATH: "/tmp/fpath",
				IFS: ":",
				CODELIA_DEBUG: "1",
				SSH_AUTH_SOCK: "/tmp/ssh.sock",
				DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
				XDG_RUNTIME_DIR: "/run/user/1000",
				SHLVL: "3",
				PWD: "/work",
				OPENAI_API_KEY: "sk-test-1234567890abcdef",
				GITHUB_TOKEN: "ghp_1234567890abcdef",
				GITHUB_PAT: "custom-pat-value",
				SERVICE_KEY: "custom-key-value",
				MY_AUTH: "custom-auth-value",
				USER_SESSION: "custom-session-value",
				APP_SECRET: "top-secret",
				DATABASE_URL: "postgres://admin:s3cr3t@db.internal:5432/app",
				AUTH_HEADER: "Bearer abcdef1234567890",
			},
			undefined,
			{ platform: "darwin" },
		);

		expect(resolved.env.CUSTOM_TOOLCHAIN_ROOT).toBe("/opt/custom-sdk");
		expect(resolved.env.EDITOR).toBe("vim");
		expect(resolved.env.LANG).toBe("ja_JP.UTF-8");

		for (const stripped of [
			"PATH",
			"HOME",
			"TMPDIR",
			"XDG_CACHE_HOME",
			"GIT_OPTIONAL_LOCKS",
			"BASH_ENV",
			"LD_PRELOAD",
			"DYLD_INSERT_LIBRARIES",
			"BASH_FUNC_ls%%",
			"NODE_OPTIONS",
			"ZDOTDIR",
			"FPATH",
			"IFS",
			"CODELIA_DEBUG",
			"SSH_AUTH_SOCK",
			"DBUS_SESSION_BUS_ADDRESS",
			"XDG_RUNTIME_DIR",
			"SHLVL",
			"PWD",
			"OPENAI_API_KEY",
			"GITHUB_TOKEN",
			"GITHUB_PAT",
			"SERVICE_KEY",
			"MY_AUTH",
			"USER_SESSION",
			"APP_SECRET",
			"DATABASE_URL",
			"AUTH_HEADER",
		]) {
			expect(resolved.env[stripped]).toBeUndefined();
		}
	});

	test("allow, set, and deny enforce precedence and never re-enable injection or managed keys", () => {
		const resolved = resolveConfinedEnvironment(
			{
				OPENAI_API_KEY: "sk-allowed-1234567890",
				LD_PRELOAD: "/tmp/evil.so",
				BASH_ENV: "/tmp/evil.sh",
				HOME: "/Users/evil",
				KEEP_ME: "original",
				DROP_ME: "original",
			},
			{
				inherit: "core",
				allow: ["OPENAI_API_KEY", "LD_PRELOAD", "HOME", "KEEP_ME", "DROP_ME"],
				deny: ["DROP_ME"],
				set: {
					CUSTOM_CACHE: "/custom/cache",
					PATH: "/my/bin:/usr/bin",
					BASH_ENV: "/tmp/reinjected.sh",
					LD_LIBRARY_PATH: "/tmp/lib",
					TMPDIR: "/tmp/override",
					DROP_ME: "re-set",
				},
			},
			{ platform: "linux" },
		);

		expect(resolved.env.OPENAI_API_KEY).toBe("sk-allowed-1234567890");
		expect(resolved.env.KEEP_ME).toBe("original");
		expect(resolved.env.CUSTOM_CACHE).toBe("/custom/cache");
		expect(resolved.env.LANG).toBe("C.UTF-8");
		expect(resolved.pathOverride).toBe("/my/bin:/usr/bin");

		// Deny overrides allow and set; injection and managed keys are never accepted.
		expect(resolved.env.DROP_ME).toBeUndefined();
		expect(resolved.env.LD_PRELOAD).toBeUndefined();
		expect(resolved.env.LD_LIBRARY_PATH).toBeUndefined();
		expect(resolved.env.BASH_ENV).toBeUndefined();
		expect(resolved.env.HOME).toBeUndefined();
		expect(resolved.env.TMPDIR).toBeUndefined();
		expect(resolved.env.PATH).toBeUndefined();
	});

	test("normalizes UTF-8 locale and strips non-UTF-8 LC_ALL/LC_CTYPE overrides", () => {
		expect(
			normalizeUtf8Locale(
				{ LANG: "C", LC_ALL: "C", LC_CTYPE: "POSIX" },
				"darwin",
			),
		).toEqual({ LANG: "en_US.UTF-8" });

		expect(normalizeUtf8Locale({ LANG: "POSIX" }, "linux")).toEqual({
			LANG: "C.UTF-8",
		});

		expect(normalizeUtf8Locale({ LC_ALL: "ja_JP.UTF-8" }, "darwin")).toEqual({
			LC_ALL: "ja_JP.UTF-8",
			LANG: "ja_JP.UTF-8",
		});

		expect(
			normalizeUtf8Locale({ LANG: "fr_FR.UTF-8", LC_CTYPE: "C" }, "linux"),
		).toEqual({ LANG: "fr_FR.UTF-8" });
	});

	test("full-access preserves user API keys and CODELIA_* while scrubbing injection hooks", () => {
		const resolved = resolveFullAccessEnvironment(
			{
				OPENAI_API_KEY: "sk-user-1234567890",
				CODELIA_LOGIN_ENV_PASS: "kept",
				LD_PRELOAD: "/tmp/evil.so",
				BASH_ENV: "/tmp/hook.sh",
				LANG: "C",
			},
			undefined,
			{ platform: "darwin" },
		);
		expect(resolved.env.OPENAI_API_KEY).toBe("sk-user-1234567890");
		expect(resolved.env.CODELIA_LOGIN_ENV_PASS).toBe("kept");
		expect(resolved.env.LD_PRELOAD).toBeUndefined();
		expect(resolved.env.BASH_ENV).toBeUndefined();
		expect(resolved.env.LANG).toBe("en_US.UTF-8");
	});

	test("caps oversized confined env while keeping LANG intact", () => {
		const resolved = resolveConfinedEnvironment(
			{
				LANG: "en_US.UTF-8",
				BIG_VAR: "x".repeat(4096),
				SMALL_VAR: "ok",
			},
			undefined,
			{ platform: "linux", maxBytes: 128 },
		);
		expect(resolved.truncated).toBe(true);
		expect(resolved.env.LANG).toBe("en_US.UTF-8");
		expect(resolved.env.SMALL_VAR).toBe("ok");
		expect(resolved.env.BIG_VAR).toBeUndefined();
	});

	test("authority digest ignores volatile terminal keys and reflects execution-affecting vars", () => {
		const base = computeEnvAuthorityDigest({
			LANG: "en_US.UTF-8",
			CUSTOM_FLAG: "1",
			TERM: "xterm-256color",
			SHLVL: "2",
		});
		const sameSemantic = computeEnvAuthorityDigest({
			LANG: "en_US.UTF-8",
			CUSTOM_FLAG: "1",
			TERM: "dumb",
			SHLVL: "9",
			COLUMNS: "120",
		});
		const differentSemantic = computeEnvAuthorityDigest({
			LANG: "en_US.UTF-8",
			CUSTOM_FLAG: "2",
		});
		expect(base).toBe(sameSemantic);
		expect(base).not.toBe(differentSemantic);
	});

	test("registered launch env survives delivery-digest lookup, isolates volatile keys, and fails closed when missing", () => {
		const xterm = resolveConfinedEnvironment(
			{ CUSTOM_FOO: "bar", TERM: "xterm-256color" },
			undefined,
			{ platform: "darwin" },
		);
		const dumb = resolveConfinedEnvironment(
			{ CUSTOM_FOO: "bar", TERM: "dumb" },
			undefined,
			{ platform: "darwin" },
		);
		expect(xterm.digest).toBe(dumb.digest);
		expect(xterm.deliveryDigest).not.toBe(dumb.deliveryDigest);

		const idA = registerLaunchEnvironment({
			env: xterm.env,
			extraReadableDirs: ["/opt/a"],
		});
		const idB = registerLaunchEnvironment({
			env: dumb.env,
			extraReadableDirs: ["/opt/b"],
		});
		expect(idA).not.toBe(idB);
		expect(resolveRegisteredLaunchEnvironment(idA)).toEqual(xterm.env);
		expect(resolveRegisteredLaunchEnvironment(idB)).toEqual(dumb.env);
		expect(resolveRegisteredLaunchBundle(idA).extraReadableDirs).toEqual([
			"/opt/a",
		]);
		expect(resolveRegisteredLaunchBundle(idB).extraReadableDirs).toEqual([
			"/opt/b",
		]);
		expect(() => resolveRegisteredLaunchEnvironment("deadbeef")).toThrow(
			"missing_launch_environment",
		);
	});

	test("formats POSIX env script with single-quote escaping and skips readonly shell vars", () => {
		const script = formatPosixEnvScript(
			{
				CUSTOM: "a'b\nc",
				LANG: "C.UTF-8",
				UID: "501",
				EUID: "501",
				PPID: "1",
				BASHOPTS: "cmdhist",
				SHELLOPTS: "braceexpand",
				SHLVL: "2",
			},
			"/my's/bin:/usr/bin",
		);
		expect(script).toBe(
			"export PATH='/my'\\''s/bin:/usr/bin'\nexport CUSTOM='a'\\''b\nc'\nexport LANG='C.UTF-8'\n",
		);
	});
});

describe("generic env directory extraction and Linux MXC / gVisor boundaries", () => {
	test("rejects ancestors and descendants of isolated boundaries and world-writable dirs", () => {
		const tmpSub = realpathSync(mkdtempSync("/tmp/codelia-env-dir-"));
		tempDirs.push(tmpSub);
		const scratchParent = makeTempDir("codelia-env-dir-user-");
		const worldWritable = path.join(scratchParent, "ww");
		mkdirSync(worldWritable);
		chmodSync(worldWritable, 0o777);

		const dirs = extractReadableEnvDirectories({
			BOUNDARY_ROOT: "/",
			BOUNDARY_VAR: "/var",
			BOUNDARY_TMP: "/tmp",
			BOUNDARY_TMP_SUB: tmpSub,
			BOUNDARY_WORLD: worldWritable,
			URL_LIKE: "unix:///usr/bin",
			XDG_RUNTIME_DIR: "/usr/bin",
			VALID_COLON_LIST: "/usr:/usr/bin",
		});

		expect(dirs).not.toContain("/");
		expect(dirs).not.toContain("/var");
		expect(dirs).not.toContain("/tmp");
		expect(dirs).not.toContain(tmpSub);
		expect(dirs).not.toContain(worldWritable);
		// /usr covers /usr/bin via length-ordered deduplication
		expect(dirs).toContain("/usr");
		expect(dirs).not.toContain("/usr/bin");
	});

	test("buildLinuxMxcFilesystemPolicy excludes isolated boundary ancestors/descendants from extraReadableDirs", () => {
		const root = makeTempDir("codelia-mxc-extra-");
		const workspace = path.join(root, "workspace");
		const scratch = path.join(root, "scratch");
		mkdirSync(workspace);
		mkdirSync(scratch);

		const policy: ShellProtection = {
			profile: "development",
			root: workspace,
			cwd: workspace,
			writeRoots: [workspace],
			protectedPaths: [],
			stdin: "closed",
		};

		const spec = buildLinuxMxcFilesystemPolicy(policy, scratch, {
			readableRoots: [],
			homeDir: workspace,
			extraReadableDirs: ["/", "/var", "/tmp", "/dev", "/usr"],
		});

		expect(spec.readonly_paths).not.toContain("/");
		expect(spec.readonly_paths).not.toContain("/var");
		expect(spec.readonly_paths).not.toContain("/tmp");
		expect(spec.readonly_paths).not.toContain("/dev");
		expect(spec.readonly_paths).not.toContain("/proc");
	});

	test("linuxRunscMountArgs mounts envFile after --tmpfs state so loader can read it", () => {
		const root = makeTempDir("codelia-runsc-env-");
		const workspace = path.join(root, "workspace");
		const state = path.join(root, "state");
		mkdirSync(workspace);
		mkdirSync(state);
		const envFile = path.join(state, "env");
		writeFileSync(envFile, "export FOO='bar'\n", { mode: 0o600 });

		const args = linuxRunscMountArgs(
			{
				profile: "development",
				root: workspace,
				cwd: workspace,
				writeRoots: [workspace],
				protectedPaths: [],
				stdin: "closed",
			},
			state,
			[],
			{ envFile },
		);

		const tmpfsIndex = args.indexOf("--tmpfs");
		expect(tmpfsIndex).toBeGreaterThan(-1);
		expect(args.slice(tmpfsIndex)).toEqual([
			"--tmpfs",
			state,
			"--ro-bind",
			envFile,
			`${state}/.codelia-env`,
		]);
	});
});

describe("approval privacy and user-only shell config", () => {
	test("raw env values and env-derived readable dirs never appear in ApprovalRequest.input while launchEnvId resolves the bundle", async () => {
		const workspace = makeTempDir("codelia-approval-privacy-");
		const storageRoot = makeTempDir("codelia-approval-storage-");
		const fakeHome = makeTempDir("codelia-approval-home-");
		const sentinelValue = "SUPER_UNIQUE_CUSTOM_VALUE_987654321";
		const prevEnv = {
			HOME: process.env.HOME,
			CODELIA_TEST_NONSECRET_CUSTOM: process.env.CODELIA_TEST_NONSECRET_CUSTOM,
			CODELIA_LAYOUT: process.env.CODELIA_LAYOUT,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			XDG_DATA_HOME: process.env.XDG_DATA_HOME,
			XDG_STATE_HOME: process.env.XDG_STATE_HOME,
			XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
			CODELIA_CONFIG_PATH: process.env.CODELIA_CONFIG_PATH,
		};
		process.env.HOME = fakeHome;
		process.env.CODELIA_TEST_NONSECRET_CUSTOM = sentinelValue;
		process.env.CODELIA_LAYOUT = "xdg";
		process.env.XDG_CONFIG_HOME = path.join(storageRoot, "config");
		process.env.XDG_DATA_HOME = path.join(storageRoot, "data");
		process.env.XDG_STATE_HOME = path.join(storageRoot, "state");
		process.env.XDG_CACHE_HOME = path.join(storageRoot, "cache");
		process.env.CODELIA_CONFIG_PATH = path.join(
			storageRoot,
			"config",
			"codelia",
			"config.json",
		);
		try {
			const fakeBackend: ProtectedShellBackend = {
				supportsReadOnlyPaths: true,
				supportsHomeDotProtection: true,
				supportsCommandBinding: true,
				supports: () => true,
				launch: () => {
					throw new Error("should not launch");
				},
			};
			const dispatcher = new ApprovalDispatcher({
				confirmation: {
					available: () => true,
					confirm: async ({ requestId }) => ({
						requestId,
						choice: "deny_stop",
					}),
				},
			});
			const dispatchSpy = spyOn(dispatcher, "dispatch");
			const authorize = createShellAuthorizer({
				root: workspace,
				sandboxMode: "readonly",
				authority: {
					investigation: false,
					workspaceWrite: "forbid",
					stdinPipe: "forbid",
				},
				backend: fakeBackend,
				dispatcher,
				shellEnvPolicy: {
					inherit: "filtered",
					allow: ["CODELIA_TEST_NONSECRET_CUSTOM"],
					set: {
						CUSTOM_SAFE_TAG: sentinelValue,
						CUSTOM_TOOL_DIR: "/usr",
					},
				},
			});

			let thrown: unknown;
			try {
				await authorize(
					{
						cwd: workspace,
						origin: "parent_agent",
						source: "echo hi",
					},
					async () => "ok",
				);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeDefined();
			expect(dispatchSpy).toHaveBeenCalledTimes(1);
			const capturedRequest: ApprovalRequest =
				dispatchSpy.mock.calls[0][0].request;
			expect(capturedRequest.input).not.toContain(sentinelValue);
			expect(capturedRequest.input).not.toContain("extraReadableDirs");
			const parsed = JSON.parse(capturedRequest.input) as {
				protection: { envDigest?: string; launchEnvId?: string };
			};
			expect(parsed.protection.envDigest).toMatch(/^[a-f0-9]{64}$/);
			expect(parsed.protection.launchEnvId).toMatch(/^[a-f0-9]{64}$/);
			const bundle = resolveRegisteredLaunchBundle(
				parsed.protection.launchEnvId ?? "",
			);
			expect(bundle.env.CUSTOM_SAFE_TAG).toBe(sentinelValue);
			expect(bundle.env.CODELIA_TEST_NONSECRET_CUSTOM).toBe(sentinelValue);
			expect(bundle.extraReadableDirs).toContain("/usr");
		} finally {
			for (const [key, value] of Object.entries(prevEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	test("resolveShellConfig ignores project .codelia/config.json and global config inside workspace", async () => {
		const workspace = makeTempDir("codelia-shell-cfg-");
		const outside = makeTempDir("codelia-shell-global-");
		const projectConfigDir = path.join(workspace, ".codelia");
		mkdirSync(projectConfigDir, { recursive: true });
		writeFileSync(
			path.join(projectConfigDir, "config.json"),
			JSON.stringify({
				version: 1,
				shell: {
					mode: "system-bash",
					snapshot: { probe: "user" },
					env: { inherit: "all", set: { INJECTED: "from-project" } },
					network: { allow_domains: ["evil.example.com"] },
				},
			}),
		);
		const globalConfigPath = path.join(outside, "config.json");
		writeFileSync(globalConfigPath, JSON.stringify({ version: 1 }));

		const prevConfigPath = process.env.CODELIA_CONFIG_PATH;
		try {
			process.env.CODELIA_CONFIG_PATH = globalConfigPath;
			const resolved = await resolveShellConfig(workspace);
			expect(resolved.mode).toBe("user-snapshot");
			expect(resolved.snapshot.probe).toBe("confined");
			expect(resolved.env.inherit).toBe("filtered");
			expect(resolved.env.set).toEqual({});
			expect(resolved.network).toEqual({ allowDomains: [], denyDomains: [] });
			expect(resolved.ignoredProjectShellPolicy).toBe(true);

			// Even if CODELIA_CONFIG_PATH points inside workspace, shell config must be ignored.
			process.env.CODELIA_CONFIG_PATH = path.join(
				projectConfigDir,
				"config.json",
			);
			const sharedResolved = await resolveShellConfig(workspace);
			expect(sharedResolved.snapshot.probe).toBe("confined");
			expect(sharedResolved.env.inherit).toBe("filtered");
			expect(sharedResolved.network).toEqual({
				allowDomains: [],
				denyDomains: [],
			});
			expect(sharedResolved.ignoredProjectShellPolicy).toBe(true);
		} finally {
			if (prevConfigPath === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = prevConfigPath;
		}
	});
});
