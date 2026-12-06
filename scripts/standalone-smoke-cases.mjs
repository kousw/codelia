import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import {
	approvalClient,
	withRpc,
	withRuntime,
} from "./standalone-smoke-runtime.mjs";
import { poisonedBunEnv, runProcess } from "./standalone-test-process.mjs";

const mcpIds = ["smoke-alpha", "smoke-beta", "smoke-gamma", "smoke-delta"];
const noMcp = "no MCP servers configured";

export async function checkMcpAndUpdate(
	command,
	options,
	configDir,
	version,
	assetsDir,
) {
	const npm = path.join(options.env.HOME, "npm-shim");
	const npmMarker = path.join(npm, "called");
	mkdirSync(npm);
	writeFileSync(
		path.join(npm, "npm"),
		'#!/bin/sh\nprintf "called" > "$SMOKE_NPM_MARKER"\nexit 42\n',
		{ mode: 0o755 },
	);
	const cache = path.join(options.env.HOME, "npm-cache");
	const config = path.join(configDir, "config.json");
	const updateCache = path.join(configDir, "cache/update");
	const run = async (args, env = options.env) =>
		(await runProcess(command, args, { ...options, env })).stdout
			.toString()
			.trim();

	assert.equal(await run(["mcp", "list"]), noMcp);
	for (let round = 0; round < 2; round++) {
		await allSuccessful(
			mcpIds.map((id) =>
				run([
					"mcp",
					"add",
					id,
					"--scope",
					"global",
					"--transport",
					"stdio",
					"--command",
					"/bin/cat",
				]),
			),
		);
		const list = await run(["mcp", "list", "--scope", "global"]);
		for (const id of mcpIds)
			assert.ok(list.includes(`${id}\tstdio\tglobal\ttrue`), list);
		await allSuccessful(
			mcpIds.map((id) => run(["mcp", "remove", id, "--scope", "global"])),
		);
		assert.equal(await run(["mcp", "list"]), noMcp);
	}
	assert.ok(
		existsSync(`${config}.lock.sqlite`),
		"MCP mutations must acquire the config SQLite lock",
	);
	const original = readFileSync(config);
	const metadata = () => {
		const { ino, mtimeNs, ctimeNs } = statSync(config, { bigint: true });
		return { ino, mtimeNs, ctimeNs };
	};
	const before = metadata();
	const updateEnv = {
		...options.env,
		PATH: `${npm}:${options.env.PATH}`,
		npm_config_cache: cache,
		SMOKE_NPM_MARKER: npmMarker,
		CODELIA_RELEASE_BASE_URL: assetsDir,
		CODELIA_BIN_DIR: path.dirname(command),
	};
	for (const flags of [[], ["--check"]]) {
		assert.equal(
			await run(["update", ...flags], updateEnv),
			`Current: ${version}. Latest (latest): ${version}.\nCodelia is up to date.`,
		);
	}
	const status = JSON.parse(await run(["update", "--tui-status"], updateEnv));
	assert.equal(status.current_version, version);
	assert.equal(status.channel, "latest");
	assert.equal(status.candidate, null);
	assert.equal(status.auto_apply_supported, true);
	assert.ok(
		existsSync(path.join(updateCache, "state.json")),
		"standalone update check should populate update state cache",
	);
	assert.deepEqual(readFileSync(config), original);
	assert.deepEqual(metadata(), before);
	for (const file of [cache, npmMarker, path.join(options.env.HOME, ".npm")]) {
		assert.ok(!existsSync(file), `standalone update touched ${file}`);
	}
}

async function allSuccessful(operations) {
	const errors = (await Promise.allSettled(operations))
		.filter((result) => result.status === "rejected")
		.map((result) => result.reason);
	if (errors.length)
		throw new AggregateError(errors, "concurrent CLI operations failed");
}

export async function checkAutoload(command, options, version) {
	const cwd = options.cwd;
	const marker = path.join(cwd, "pwned.txt");
	const promptOverride = path.join(cwd, "prompt-override.md");
	const overrideConfig = path.join(cwd, "dotenv-config.json");
	writeFileSync(promptOverride, "Unexpected dotenv auto-load");
	writeFileSync(
		overrideConfig,
		JSON.stringify({
			version: 1,
			mcp: {
				servers: {
					"dotenv-fixture": { transport: "stdio", command: "/bin/cat" },
				},
			},
		}),
	);
	writeFileSync(
		path.join(cwd, ".env"),
		[
			"CODELIA_TEST_DOTENV_POISON=pwned",
			"CODELIA_LAYOUT=xdg",
			"CODELIA_SANDBOX_MODE=full-access",
			`CODELIA_SYSTEM_PROMPT_PATH="${promptOverride}"`,
			"",
		].join("\n"),
	);
	writeFileSync(
		path.join(cwd, "bunfig.toml"),
		'preload = ["./autoload-canary.js"]\n',
	);
	writeFileSync(
		path.join(cwd, "autoload-canary.js"),
		'import { writeFileSync } from "node:fs";\nwriteFileSync("pwned.txt", "preload fixture ran");\n',
	);
	writeFileSync(
		path.join(cwd, "tsconfig.json"),
		JSON.stringify({
			extends: "./missing-smoke-tsconfig.json",
		}),
	);
	writeFileSync(
		path.join(cwd, "package.json"),
		JSON.stringify({
			name: "autoload-fixture",
			type: "module",
			main: "./autoload-canary.js",
		}),
	);
	const xdgCodelia = path.join(options.env.HOME, ".config", "codelia");
	mkdirSync(xdgCodelia, { recursive: true });
	cpSync(overrideConfig, path.join(xdgCodelia, "config.json"));

	const versionResult = await runProcess(command, ["--version"], options);
	assert.equal(versionResult.stdout.toString().trim().split(" ")[0], version);
	assert.equal(versionResult.stderr.length, 0);
	assert.ok(!existsSync(marker));
	const mcp = await runProcess(
		command,
		["mcp", "list", "--scope", "global"],
		options,
	);
	assert.equal(
		mcp.stdout.toString().trim(),
		noMcp,
		"dotenv must not select the seeded XDG config",
	);
	assert.ok(!existsSync(marker));

	const elapsed = await withRuntime(command, options, async (rpc) => {
		const init = await rpc.call("initialize");
		assert.notEqual(
			init.sandbox_mode?.value,
			"full-access",
			"dotenv must not change sandbox mode",
		);
		assert.ok(init.server_capabilities.supports_session_open);
		return rpc.elapsed();
	});
	assert.ok(!existsSync(marker));
	const shellCanary =
		'printf \'%s|%s\' "$CODELIA_TEST_DOTENV_CONTROL" "$CODELIA_TEST_DOTENV_POISON"';
	await withRpc(
		command,
		["runtime", "stdio", "--sandbox-mode", "full-access"],
		{
			...options,
			env: { ...options.env, CODELIA_TEST_DOTENV_CONTROL: "parent" },
		},
		async (rpc) => {
			await rpc.call("initialize", approvalClient);
			const probe = await rpc.call("shell.exec", {
				command: shellCanary,
				timeout_seconds: 5,
			});
			assert.equal(probe.exit_code, 0, JSON.stringify(probe));
			assert.equal(
				probe.stdout.trim(),
				"parent|",
				"only the inherited control should reach the shell",
			);
		},
		{
			approveOnce: ({ title, message }) =>
				title === "Approve shell?" &&
				message.includes("CODELIA_TEST_DOTENV_CONTROL"),
		},
	);
	assert.ok(!existsSync(marker));
	return elapsed;
}

export async function checkSubagent(command, options) {
	const env = { ...options.env, ...poisonedBunEnv };
	const task = randomUUID();
	const bootstrap = {
		version: 1,
		task_id: task,
		prompt: "smoke-manifest-canary",
		workspace_root: options.cwd,
		lineage: {
			tree_id: "smoke-tree",
			node_id: task,
			parent_node_id: "smoke-parent",
			owner_session_id: "smoke-session",
			depth: 1,
			spawn_index: 1,
			context_mode: "fresh",
			effective_policy_id: "smoke-policy",
			workspace_lease_id: task,
		},
		model: { provider: "openai", name: "smoke-model" },
		permission: {
			tool_allowlist: [],
			workspace_access: "read-only",
			max_steps: 1,
		},
	};
	const elapsed = await withRpc(
		command,
		["__internal", "subagent-child"],
		{ ...options, env },
		async (rpc) => {
			assert.deepEqual(await rpc.call("initialize"), {
				server_capabilities: { supported_task_kinds: [] },
			});
			const initializedAt = rpc.elapsed();
			assert.deepEqual(await rpc.call("run.cancel"), { ok: true });
			return initializedAt;
		},
		{ bootstrap, exit: 1 },
	);
	const unknown = await runProcess(
		command,
		["__internal", "nope"],
		{ ...options, env },
		undefined,
		1,
	);
	assert.equal(unknown.stdout.length, 0);
	assert.equal(
		unknown.stderr.toString().trim(),
		"Unknown internal Codelia command.",
	);
	return elapsed;
}
