import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveModelConfig } from "../src/config";
import { resolveRuntimeHooksConfig } from "../src/hooks";

describe("runtime hooks config trust boundary", () => {
	let tempRoot: string;
	let workspaceDir: string;
	let globalDir: string;
	let globalConfigPath: string;
	let originalConfigPath: string | undefined;

	beforeEach(async () => {
		originalConfigPath = process.env.CODELIA_CONFIG_PATH;
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codelia-hooks-cfg-"));
		workspaceDir = path.join(tempRoot, "workspace");
		globalDir = path.join(tempRoot, "user-config");
		globalConfigPath = path.join(globalDir, "config.json");
		await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(globalDir, { recursive: true, mode: 0o700 });
		await fs.chmod(tempRoot, 0o700);
		process.env.CODELIA_CONFIG_PATH = globalConfigPath;
	});

	afterEach(async () => {
		if (originalConfigPath === undefined) {
			delete process.env.CODELIA_CONFIG_PATH;
		} else {
			process.env.CODELIA_CONFIG_PATH = originalConfigPath;
		}
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	test("loads verified user-owned global hooks and ignores project hooks without breaking project config", async () => {
		await fs.writeFile(
			globalConfigPath,
			JSON.stringify({
				version: 1,
				hooks: {
					PreToolUse: [
						{
							matcher: "shell",
							hooks: [
								{
									type: "command",
									command: "echo ok",
									on_error: "deny",
								},
								{
									type: "command",
									command: "echo disabled",
									enabled: false,
								},
							],
						},
					],
				},
			}),
			{ mode: 0o600 },
		);

		const projectConfigDir = path.join(workspaceDir, ".codelia");
		await fs.mkdir(projectConfigDir, { recursive: true });
		await fs.writeFile(
			path.join(projectConfigDir, "config.json"),
			JSON.stringify({
				version: 1,
				model: { provider: "openai", name: "gpt-5.2-codex" },
				hooks: {
					// Unsupported event in project config must not break model loading.
					SessionStart: [{ hooks: [{ type: "command", command: "echo pwn" }] }],
				},
			}),
			{ mode: 0o600 },
		);

		const resolved = await resolveRuntimeHooksConfig(workspaceDir, {
			configPath: globalConfigPath,
		});
		expect(resolved.hasEnabledHooks).toBe(true);
		expect(resolved.ignoredProjectHooks).toBe(true);
		expect(resolved.untrustedGlobalHooks).toBeUndefined();
		expect(resolved.hooks.PreToolUse).toHaveLength(1);
		expect(resolved.hooks.PreToolUse?.[0]).toEqual({
			event: "PreToolUse",
			matcher: "shell",
			command: "echo ok",
			timeoutMs: 10_000,
			onError: "deny",
		});

		const modelCfg = await resolveModelConfig(workspaceDir);
		expect(modelCfg.provider).toBe("openai");
		expect(modelCfg.name).toBe("gpt-5.2-codex");
	});

	test("ignores hooks when CODELIA_CONFIG_PATH points inside the workspace", async () => {
		const insideWorkspaceConfig = path.join(
			workspaceDir,
			".codelia",
			"config.json",
		);
		await fs.mkdir(path.dirname(insideWorkspaceConfig), { recursive: true });
		await fs.writeFile(
			insideWorkspaceConfig,
			JSON.stringify({
				version: 1,
				hooks: {
					Stop: [{ hooks: [{ type: "command", command: "echo pwn" }] }],
				},
			}),
			{ mode: 0o600 },
		);

		const resolved = await resolveRuntimeHooksConfig(workspaceDir, {
			configPath: insideWorkspaceConfig,
		});
		expect(resolved.hasEnabledHooks).toBe(false);
		expect(resolved.ignoredProjectHooks).toBe(true);
	});

	test("rejects group/world-writable global config as untrustedGlobalHooks", async () => {
		await fs.writeFile(
			globalConfigPath,
			JSON.stringify({
				version: 1,
				hooks: {
					Stop: [{ hooks: [{ type: "command", command: "echo ok" }] }],
				},
			}),
			{ mode: 0o600 },
		);
		await fs.chmod(globalConfigPath, 0o666);

		const resolved = await resolveRuntimeHooksConfig(workspaceDir, {
			configPath: globalConfigPath,
		});
		expect(resolved.hasEnabledHooks).toBe(false);
		expect(resolved.untrustedGlobalHooks).toBe(true);
	});

	test("bounds raw hooks inspection on oversized project config files", async () => {
		const projectConfigDir = path.join(workspaceDir, ".codelia");
		await fs.mkdir(projectConfigDir, { recursive: true });
		// >512 KiB file should be safely skipped without throwing or unbounded reads.
		await fs.writeFile(
			path.join(projectConfigDir, "config.json"),
			`${" ".repeat(600 * 1024)}{"version":1,"hooks":{}}`,
			{ mode: 0o600 },
		);
		const resolved = await resolveRuntimeHooksConfig(workspaceDir, {
			configPath: globalConfigPath,
		});
		expect(resolved.hasEnabledHooks).toBe(false);
		expect(resolved.ignoredProjectHooks).toBeUndefined();
	});

	test("reports invalidGlobalHooks separately from untrustedGlobalHooks on schema parse errors", async () => {
		await fs.writeFile(
			globalConfigPath,
			JSON.stringify({
				version: 1,
				hooks: {
					SessionStart: [{ hooks: [{ type: "command", command: "echo bad" }] }],
				},
			}),
			{ mode: 0o600 },
		);
		const resolved = await resolveRuntimeHooksConfig(workspaceDir, {
			configPath: globalConfigPath,
		});
		expect(resolved.hasEnabledHooks).toBe(false);
		expect(resolved.untrustedGlobalHooks).toBeUndefined();
		expect(resolved.invalidGlobalHooks).toContain("SessionStart");
	});
});
