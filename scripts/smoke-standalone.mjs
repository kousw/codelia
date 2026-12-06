import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	checkAutoload,
	checkMcpAndUpdate,
	checkSubagent,
} from "./standalone-smoke-cases.mjs";
import { checkHelper, checkMxc } from "./standalone-smoke-helper.mjs";
import { tuiRuntimeArgs, withRpc } from "./standalone-smoke-runtime.mjs";
import { checkPromptStateAndProtection } from "./standalone-smoke-session.mjs";
import {
	assertNoDependencyTree,
	isolatedEnv,
	runProcess,
} from "./standalone-test-process.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const archivePattern =
	/^codelia-v(\d+\.\d+\.\d+)-(darwin-arm64|linux-x64(?:-baseline)?)\.tar\.gz$/;
const host = `${process.platform}-${process.arch}`;

function hostTarget() {
	if (host === "darwin-arm64") return host;
	assert.equal(host, "linux-x64", `No standalone installer target for ${host}`);
	return /\bavx2\b/.test(readFileSync("/proc/cpuinfo", "utf8"))
		? host
		: "linux-x64-baseline";
}

function runBuild(executable, args) {
	const build = spawnSync(executable, args, {
		cwd: repo,
		stdio: "inherit",
		timeout: 600_000,
	});
	if (build.error) throw build.error;
	assert.equal(build.status, 0, `build failed: ${args.join(" ")}`);
}

function prepareArchive(temp, supplied) {
	const assets = path.join(temp, "assets");
	mkdirSync(assets);
	const nativeTarget = hostTarget();
	if (!supplied) {
		runBuild("bun", ["run", "tui:build"]);
		runBuild(process.execPath, [
			path.join(repo, "scripts/build-standalone.mjs"),
			"--target",
			nativeTarget,
			"--out-dir",
			assets,
		]);
		const { version } = JSON.parse(
			readFileSync(path.join(repo, "packages/cli/package.json"), "utf8"),
		);
		return { assets, version, target: nativeTarget };
	}

	const archive = realpathSync(supplied);
	const filename = path.basename(supplied);
	const release = archivePattern.exec(filename);
	assert.ok(release, "expected --archive codelia-v<version>-<target>.tar.gz");
	const [, version, target] = release;
	assert.ok(
		target === nativeTarget ||
			(host === "linux-x64" && target === "linux-x64-baseline"),
		`archive target ${target} cannot be tested on ${nativeTarget}`,
	);
	symlinkSync(archive, path.join(assets, filename));
	const manifest = path.join(
		path.dirname(path.resolve(supplied)),
		"SHA256SUMS",
	);
	const sidecar = `${path.resolve(supplied)}.sha256`;
	if (existsSync(manifest)) {
		copyFileSync(manifest, path.join(assets, "SHA256SUMS"));
	} else if (existsSync(sidecar)) {
		copyFileSync(sidecar, path.join(assets, "SHA256SUMS"));
	} else {
		// A local archive can be supplied by itself. Keep its installer checksum
		// in the scratch directory without modifying the supplied file.
		const digest = createHash("sha256")
			.update(readFileSync(archive))
			.digest("hex");
		writeFileSync(path.join(assets, "SHA256SUMS"), `${digest}  ${filename}\n`);
	}
	return { assets, version, target };
}

async function step(label, verify) {
	const started = performance.now();
	const detail = await verify();
	const timing = `${Math.round(performance.now() - started)} ms`;
	if (detail?.skip) {
		console.log(`SKIP ${label} (${detail.skip})`);
		return;
	}
	console.log(`PASS ${label} (${detail ? `${detail}, ` : ""}${timing} total)`);
}

async function main() {
	const { values } = parseArgs({
		options: {
			archive: { type: "string" },
			"require-mxc": { type: "boolean" },
		},
	});
	const requireMxc = values["require-mxc"] || Boolean(process.env.CI);
	const temp = realpathSync(
		mkdtempSync(path.join(tmpdir(), "codelia-standalone-smoke-")),
	);
	try {
		const { assets, version, target } = prepareArchive(temp, values.archive);
		const home = path.join(temp, "home");
		const workspace = path.join(temp, "workspace");
		const poison = path.join(temp, "autoload-workspace");
		const configDir = path.join(home, ".codelia");
		for (const dir of [home, workspace, poison])
			mkdirSync(dir, { mode: 0o700 });
		for (const dir of [home, workspace, poison]) assertNoDependencyTree(dir);

		const install = path.join(home, ".local/share/codelia");
		const bin = path.join(home, ".local/bin");
		const command = path.join(bin, "codelia");
		const options = { cwd: workspace, env: isolatedEnv(home, temp) };
		await step("install.sh in isolated HOME", async () => {
			const { stdout } = await runProcess(
				"/bin/sh",
				[
					path.join(repo, "scripts/install.sh"),
					"--base-url",
					assets,
					"--version",
					version,
					"--target",
					target,
					"--install-dir",
					install,
					"--bin-dir",
					bin,
				],
				{ ...options, timeout: 60_000 },
			);
			assert.ok(
				stdout.toString().includes(`Installed Codelia v${version} (${target})`),
			);
		});
		const versionRoot = path.dirname(path.dirname(realpathSync(command)));
		assertNoDependencyTree(versionRoot);
		await step("installed CLI version and help", async () => {
			const start = performance.now();
			const versionResult = await runProcess(command, ["--version"], options);
			const elapsed = Math.round(performance.now() - start);
			assert.equal(
				versionResult.stdout.toString().trim().split(" ")[0],
				version,
			);
			assert.match(
				(await runProcess(command, ["--help"], options)).stdout.toString(),
				/usage: codelia/,
			);
			return `--version ${elapsed} ms`;
		});
		await step("TUI local runtime flags and initialize", async () => {
			const elapsed = await withRpc(
				command,
				tuiRuntimeArgs,
				options,
				async (rpc) => {
					const init = await rpc.call("initialize");
					assert.deepEqual(init.sandbox_mode, {
						value: "workspace-write",
						source: "cli",
					});
					assert.ok(init.server_capabilities.supports_session_open);
					return rpc.elapsed();
				},
			);
			return `initialize ${elapsed} ms`;
		});
		await step("SSH startup envelope and initialize", async () => {
			const cwd = path.join(home, "remote workspace");
			mkdirSync(cwd);
			const elapsed = await withRpc(
				command,
				["runtime", "stdio", "--startup-from-stdin"],
				options,
				async (rpc) => {
					const init = await rpc.call("initialize");
					const initializedAt = rpc.elapsed();
					assert.deepEqual(init.sandbox_mode, {
						value: "readonly",
						source: "cli",
					});
					const context = await rpc.call("context.inspect", {
						include_agents: false,
						include_skills: false,
					});
					assert.equal(context.runtime_working_dir, cwd);
					return initializedAt;
				},
				{
					startup: {
						type: "runtime.startup",
						cwd: "~/remote workspace",
						sandbox_mode: "readonly",
					},
				},
			);
			return `initialize ${elapsed} ms`;
		});
		await step("concurrent CLI MCP config changes and standalone update", () =>
			checkMcpAndUpdate(command, options, configDir, version, assets),
		);
		await step("working-directory autoload canaries", async () => {
			const elapsed = await checkAutoload(
				command,
				{ ...options, cwd: poison },
				version,
			);
			return `initialize ${elapsed} ms`;
		});
		await step(
			"FD 3 subagent initialize, cancel and unknown internal command",
			async () => {
				const elapsed = await checkSubagent(command, options);
				return `initialize ${elapsed} ms`;
			},
		);
		await step(
			"installed Rust helper mutation, MCP env and image conversion",
			() =>
				checkHelper(
					path.join(versionRoot, "libexec/codelia-helper"),
					options,
					version,
				),
		);
		await step("native MXC probe and launcher integrity", () =>
			checkMxc(versionRoot, options, temp, requireMxc),
		);
		await step(
			"embedded prompt, CLI relaunch environment, SQLite session reopen and protected versions",
			() =>
				checkPromptStateAndProtection(
					command,
					{ ...options, cwd: poison },
					configDir,
					install,
					versionRoot,
					readFileSync(
						path.join(repo, "packages/core/prompts/system.md"),
						"utf8",
					),
				),
		);
		console.log(`Standalone smoke passed for v${version} (${target}).`);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

await main();
