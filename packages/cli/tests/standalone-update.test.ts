import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runUpdateCommand } from "../src/commands/update";
import { applyUpdate } from "../src/update/apply";
import { runStandaloneCheck } from "../src/update/check";
import { detectInstallMethod } from "../src/update/install-method";
import { prepareTuiLaunch } from "../src/update/launch";
import type { FetchLike } from "../src/update/registry";
import {
	readStandaloneInstalledVersion,
	resolveStandaloneApplyLockFile,
} from "../src/update/standalone-apply";
import {
	buildStandaloneArchiveName,
	computeStandaloneSourceId,
	downloadStandaloneArchive,
	fetchLatestStandaloneRelease,
	parseStandaloneChecksums,
	resolveArchiveAssetLocation,
	resolveChecksumsAssetLocation,
	resolveStandaloneReleaseSource,
	type StandaloneTarget,
} from "../src/update/standalone-release";
import {
	readUpdateState,
	resolveUpdatePaths,
	tryWithSqliteLock,
	writeUpdateState,
} from "../src/update/state";

const posix = process.platform !== "win32";
const TARGET: StandaloneTarget = "darwin-arm64";
const globals = globalThis as typeof globalThis & {
	__CODELIA_INSTALL_LAYOUT__?: string;
	__CODELIA_STANDALONE_TARGET__?: string;
};

const makeManagedFixture = async (root: string, version: string) => {
	const versionsDir = path.join(root, "share", "codelia", "versions");
	const releaseTree = path.join(versionsDir, ".releases", `${version}.initial`);
	const binDir = path.join(root, "bin");
	await fs.mkdir(path.join(releaseTree, "bin"), { recursive: true });
	await fs.mkdir(path.join(releaseTree, "libexec"), { recursive: true });
	await fs.mkdir(binDir, { recursive: true });
	const cli = path.join(releaseTree, "bin", "codelia");
	await fs.writeFile(cli, `#!/bin/sh\nprintf '%s\\n' ${version}\n`, {
		mode: 0o755,
	});
	for (const name of [
		"codelia-tui",
		"codelia-helper",
		"codelia-mxc-launcher",
	]) {
		await fs.writeFile(path.join(releaseTree, "libexec", name), "bin", {
			mode: 0o755,
		});
	}
	await fs.writeFile(
		path.join(releaseTree, "libexec", "MXC-LICENSE.md"),
		"lic\n",
	);
	const versionLink = path.join(versionsDir, version);
	await fs.symlink(path.join(".releases", `${version}.initial`), versionLink);
	const commandPath = path.join(binDir, "codelia");
	await fs.symlink(path.join(versionLink, "bin", "codelia"), commandPath);
	return { versionsDir, releaseTree, binDir, commandPath };
};

const makeArchive = async (
	root: string,
	assetsDir: string,
	version: string,
	opts: { reportedVersion?: string; omitFile?: string } = {},
) => {
	const stage = await fs.mkdtemp(path.join(root, "stage-"));
	const verRoot = path.join(stage, "versions", version);
	await fs.mkdir(path.join(verRoot, "bin"), { recursive: true });
	await fs.mkdir(path.join(verRoot, "libexec"), { recursive: true });
	const ver = opts.reportedVersion ?? version;
	const files = [
		[
			"bin/codelia",
			`#!/bin/sh\n[ "$1" = "--version" ] && printf '%s\\n' ${JSON.stringify(ver)}\n`,
			0o755,
		],
		["libexec/codelia-tui", "tui-new", 0o755],
		["libexec/codelia-helper", "helper-new", 0o755],
		["libexec/codelia-mxc-launcher", "mxc-new", 0o755],
		["libexec/MXC-LICENSE.md", "lic-new\n", 0o644],
	] as const;
	for (const [rel, body, mode] of files) {
		if (rel !== opts.omitFile) {
			await fs.writeFile(path.join(verRoot, rel), body, { mode });
		}
	}
	await fs.mkdir(assetsDir, { recursive: true });
	const archiveName = buildStandaloneArchiveName(version, TARGET);
	const archivePath = path.join(assetsDir, archiveName);
	execFileSync("tar", ["-czf", archivePath, "-C", stage, "versions"], {
		env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" },
	});
	const sha256 = createHash("sha256")
		.update(await fs.readFile(archivePath))
		.digest("hex");
	await fs.rm(stage, { recursive: true, force: true });
	return { archiveName, sha256 };
};

describe("standalone self-update", () => {
	let root: string;
	let origExec: string;
	let origLayout: string | undefined;
	let origTarget: string | undefined;

	beforeEach(async () => {
		root = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), "codelia-standalone-su-")),
		);
		origExec = process.execPath;
		origLayout = globals.__CODELIA_INSTALL_LAYOUT__;
		origTarget = globals.__CODELIA_STANDALONE_TARGET__;
		globals.__CODELIA_INSTALL_LAYOUT__ = "standalone";
		globals.__CODELIA_STANDALONE_TARGET__ = TARGET;
	});

	afterEach(async () => {
		process.execPath = origExec;
		globals.__CODELIA_INSTALL_LAYOUT__ = origLayout;
		globals.__CODELIA_STANDALONE_TARGET__ = origTarget;
		await fs.rm(root, { recursive: true, force: true });
	});

	test("release source validation, asset URLs, checksum parsing, and HTTPS redirects", async () => {
		const gh = resolveStandaloneReleaseSource({});
		expect(resolveChecksumsAssetLocation(gh)).toBe(
			"https://github.com/kousw/codelia/releases/latest/download/SHA256SUMS",
		);
		expect(resolveArchiveAssetLocation(gh, "0.2.0", TARGET)).toBe(
			"https://github.com/kousw/codelia/releases/download/v0.2.0/codelia-v0.2.0-darwin-arm64.tar.gz",
		);
		expect(() =>
			resolveStandaloneReleaseSource({
				CODELIA_RELEASE_BASE_URL: "http://example.test/releases",
			}),
		).toThrow(/https:\/\//);
		expect(() =>
			resolveStandaloneReleaseSource({
				CODELIA_RELEASE_BASE_URL: "https://u:p@example.test/releases",
			}),
		).toThrow(/credentials/);
		expect(() =>
			resolveStandaloneReleaseSource({
				CODELIA_RELEASE_BASE_URL: "./relative-assets",
			}),
		).toThrow(/absolute path/);

		const sums = [
			`${"1".repeat(64)}  codelia-v0.1.90-darwin-arm64.tar.gz`,
			`${"2".repeat(64)}  codelia-v0.1.92-darwin-arm64.tar.gz`,
			`${"3".repeat(64)}  codelia-v0.1.92-linux-x64.tar.gz`,
			`${"4".repeat(64)}  codelia-v0.1.99-darwin-arm64.tar.gz`,
			`${"5".repeat(64)}  codelia-v0.1.99-darwin-arm64.tar.gz`,
			"bad  codelia-v0.2.0-darwin-arm64.tar.gz",
		].join("\n");
		const parsed = parseStandaloneChecksums(sums, TARGET);
		expect([...parsed.keys()].sort()).toEqual([
			"codelia-v0.1.90-darwin-arm64.tar.gz",
			"codelia-v0.1.92-darwin-arm64.tar.gz",
		]);

		const okFetch: FetchLike = async (input) => {
			const url = String(input);
			if (url.endsWith("/latest/download/SHA256SUMS")) {
				return new Response(null, {
					status: 302,
					headers: {
						location: "https://release-assets.githubusercontent.com/SHA256SUMS",
					},
				});
			}
			return new Response(
				`${"a".repeat(64)}  codelia-v0.1.92-darwin-arm64.tar.gz\n`,
			);
		};
		expect(
			(
				await fetchLatestStandaloneRelease({
					source: gh,
					target: TARGET,
					fetchImpl: okFetch,
				})
			).version,
		).toBe("0.1.92");

		const downgrade: FetchLike = async () =>
			new Response(null, {
				status: 302,
				headers: { location: "http://evil.example.test/SHA256SUMS" },
			});
		await expect(
			fetchLatestStandaloneRelease({
				source: gh,
				target: TARGET,
				fetchImpl: downgrade,
			}),
		).rejects.toThrow(/must use https/);

		const loop: FetchLike = async () =>
			new Response(null, {
				status: 302,
				headers: { location: resolveChecksumsAssetLocation(gh) },
			});
		await expect(
			fetchLatestStandaloneRelease({
				source: gh,
				target: TARGET,
				fetchImpl: loop,
			}),
		).rejects.toThrow(/maximum redirects/);

		// Stalled body after headers must still honor timeoutMs
		const stalledBodyFetch: FetchLike = async () =>
			new Response(
				new ReadableStream({
					start() {
						// Never enqueue or close.
					},
				}),
				{ status: 200 },
			);
		await expect(
			fetchLatestStandaloneRelease({
				source: gh,
				target: TARGET,
				fetchImpl: stalledBodyFetch,
				timeoutMs: 25,
			}),
		).rejects.toThrow(/aborted/i);
		await expect(
			downloadStandaloneArchive({
				source: gh,
				version: "0.1.92",
				target: TARGET,
				expectedSha256: "a".repeat(64),
				destination: path.join(root, "stalled.tar.gz"),
				fetchImpl: stalledBodyFetch,
				timeoutMs: 25,
			}),
		).rejects.toThrow(/aborted/i);
	});

	test.skipIf(!posix)(
		"codelia update checks, verifies SHA-256, swaps symlinks atomically, and preserves previous tree",
		async () => {
			const fixture = await makeManagedFixture(root, "0.1.91");
			const assetsDir = path.join(root, "assets");
			const cacheDir = path.join(root, "cache");
			const configFile = path.join(root, "config.json");
			const archive = await makeArchive(root, assetsDir, "0.1.92");
			await fs.writeFile(
				path.join(assetsDir, "SHA256SUMS"),
				`${archive.sha256}  ${archive.archiveName}\n`,
			);
			process.execPath = fixture.commandPath;
			// Poison PATH with a fake tar and place an alias symlink ahead of binDir
			const poisonedBin = path.join(root, "poison-bin");
			const tarMarker = path.join(root, "poison-tar-ran");
			await fs.mkdir(poisonedBin, { recursive: true });
			await fs.writeFile(
				path.join(poisonedBin, "tar"),
				`#!/bin/sh\necho pwned > ${JSON.stringify(tarMarker)}\nexit 99\n`,
				{ mode: 0o755 },
			);
			const aliasLink = path.join(poisonedBin, "codelia");
			await fs.symlink(fixture.commandPath, aliasLink);
			const env: NodeJS.ProcessEnv = {
				PATH: `${poisonedBin}:${fixture.binDir}:${process.env.PATH ?? ""}`,
				HOME: root,
				CODELIA_RELEASE_BASE_URL: assetsDir,
			};

			const detected = detectInstallMethod({ env });
			expect(detected.autoApply.supported).toBe(true);
			if (detected.autoApply.supported && "standalone" in detected.autoApply) {
				// Alias symlink resolves through to the real managed commandPath
				expect(detected.autoApply.standalone.commandPath).toBe(
					fixture.commandPath,
				);
			}
			const checkOut: string[] = [];
			expect(
				await runUpdateCommand(["--check"], {
					currentVersion: "0.1.91",
					packageRoot: null,
					cacheDir,
					configFile,
					env,
					out: (l) => checkOut.push(l),
				}),
			).toBe(0);
			expect(checkOut).toEqual([
				"Current: 0.1.91. Latest (latest): 0.1.92.",
				"Update with: codelia update",
			]);

			const applyOut: string[] = [];
			expect(
				await runUpdateCommand([], {
					currentVersion: "0.1.91",
					packageRoot: null,
					cacheDir,
					configFile,
					env,
					out: (l) => applyOut.push(l),
				}),
			).toBe(0);
			expect(applyOut).toContain("Updated Codelia 0.1.91 -> 0.1.92.");
			expect(
				readStandaloneInstalledVersion(
					fixture.commandPath,
					fixture.versionsDir,
				),
			).toBe("0.1.92");
			expect(
				execFileSync(fixture.commandPath, ["--version"], {
					encoding: "utf8",
				}).trim(),
			).toBe("0.1.92");
			expect(await fs.stat(fixture.releaseTree)).toBeDefined();
			expect(await fs.stat(tarMarker).catch(() => null)).toBeNull();
			expect(
				(await readUpdateState(resolveUpdatePaths(cacheDir).stateFile)).applied,
			).toMatchObject({ from: "0.1.91", to: "0.1.92" });
		},
	);

	test.skipIf(!posix)(
		"rejects checksum mismatch, missing files, wrong --version, physical version dir, and lock contention",
		async () => {
			const fixture = await makeManagedFixture(root, "0.1.91");
			const assetsDir = path.join(root, "assets");
			const paths = resolveUpdatePaths(path.join(root, "cache"));
			await fs.mkdir(paths.dir, { recursive: true });
			process.execPath = fixture.commandPath;
			const env: NodeJS.ProcessEnv = {
				CODELIA_BIN_DIR: fixture.binDir,
				CODELIA_RELEASE_BASE_URL: assetsDir,
				PATH: process.env.PATH,
			};
			const method = detectInstallMethod({ env });
			const runApply = (to: string) =>
				applyUpdate({
					paths,
					method,
					from: "0.1.91",
					to,
					configuredChannel: null,
					env,
				});

			const good = await makeArchive(root, assetsDir, "0.1.92");
			await fs.writeFile(
				path.join(assetsDir, "SHA256SUMS"),
				`${"f".repeat(64)}  ${good.archiveName}\n`,
			);
			expect(await runApply("0.1.92")).toMatchObject({ status: "failed" });

			const missing = await makeArchive(root, assetsDir, "0.1.93", {
				omitFile: "libexec/codelia-mxc-launcher",
			});
			await fs.writeFile(
				path.join(assetsDir, "SHA256SUMS"),
				`${missing.sha256}  ${missing.archiveName}\n`,
			);
			expect(await runApply("0.1.93")).toMatchObject({ status: "failed" });

			const badVer = await makeArchive(root, assetsDir, "0.1.94", {
				reportedVersion: "9.9.9",
			});
			await fs.writeFile(
				path.join(assetsDir, "SHA256SUMS"),
				`${badVer.sha256}  ${badVer.archiveName}\n`,
			);
			expect(await runApply("0.1.94")).toMatchObject({ status: "failed" });

			await fs.mkdir(path.join(fixture.versionsDir, "0.1.95"));
			expect(await runApply("0.1.95")).toMatchObject({
				status: "failed",
				unmanaged: true,
			});

			const locked = await tryWithSqliteLock(
				resolveStandaloneApplyLockFile(fixture.versionsDir),
				1_000,
				() => runApply("0.1.92"),
			);
			expect(locked).toEqual({ acquired: true, value: { status: "deferred" } });

			// Concurrent external install (e.g. install.sh) advancing link during download must not roll back
			const v96 = await makeArchive(root, assetsDir, "0.1.96");
			const v97Tree = path.join(fixture.versionsDir, ".releases", "0.1.97.ext");
			await fs.mkdir(path.join(v97Tree, "bin"), { recursive: true });
			await fs.writeFile(path.join(v97Tree, "bin", "codelia"), "#!/bin/sh\n", {
				mode: 0o755,
			});
			await fs.symlink(
				path.join(".releases", "0.1.97.ext"),
				path.join(fixture.versionsDir, "0.1.97"),
			);
			const httpsArchive = await fs.readFile(
				path.join(assetsDir, v96.archiveName),
			);
			const raceFetch: FetchLike = async (input) => {
				if (String(input).endsWith("SHA256SUMS")) {
					return new Response(`${v96.sha256}  ${v96.archiveName}\n`);
				}
				// Simulate install.sh switching commandPath to 0.1.97 mid-download
				await fs.unlink(fixture.commandPath);
				await fs.symlink(
					path.join(fixture.versionsDir, "0.1.97", "bin", "codelia"),
					fixture.commandPath,
				);
				return new Response(httpsArchive);
			};
			const raceResult = await applyUpdate({
				paths,
				method,
				from: "0.1.91",
				to: "0.1.96",
				configuredChannel: null,
				env: {
					...env,
					CODELIA_RELEASE_BASE_URL: "https://mirror.example.test/codelia",
				},
				fetchImpl: raceFetch,
			});
			expect(raceResult).toEqual({ status: "changed", installed: "0.1.97" });
			expect(
				readStandaloneInstalledVersion(
					fixture.commandPath,
					fixture.versionsDir,
				),
			).toBe("0.1.97");
		},
	);

	test.skipIf(!posix)(
		"prepareTuiLaunch supports notify, auto direct reexec, TUI controls, channel guard, and scope isolation",
		async () => {
			const fixture = await makeManagedFixture(root, "0.1.91");
			const assetsDir = path.join(root, "assets");
			const cacheDir = path.join(root, "cache");
			const configFile = path.join(root, "config.json");
			const archive = await makeArchive(root, assetsDir, "0.1.92");
			await fs.writeFile(
				path.join(assetsDir, "SHA256SUMS"),
				`${archive.sha256}  ${archive.archiveName}\n`,
			);
			process.execPath = fixture.commandPath;
			const env: NodeJS.ProcessEnv = {
				CODELIA_BIN_DIR: fixture.binDir,
				CODELIA_RELEASE_BASE_URL: assetsDir,
				PATH: process.env.PATH,
			};
			const paths = resolveUpdatePaths(cacheDir);

			// Seed npm-scoped cache + apply_failure for same version 0.1.92; standalone must ignore & clear on check
			await writeUpdateState(paths.stateFile, {
				version: 1,
				last_check_at: new Date().toISOString(),
				last_check_ok: true,
				channel: "latest",
				registry_id: "b".repeat(64),
				configured_channel: null,
				latest_version: "0.1.92",
				checked_version: "0.1.91",
				apply_failure: {
					version: "0.1.92",
					at: new Date().toISOString(),
					message: "npm failed",
				},
			});
			const beforeStatus: string[] = [];
			await runUpdateCommand(["--tui-status"], {
				currentVersion: "0.1.91",
				packageRoot: null,
				cacheDir,
				configFile,
				env,
				out: (l) => beforeStatus.push(l),
			});
			expect(JSON.parse(beforeStatus[0] ?? "{}").candidate).toBeNull();

			// Non-latest channel rejected
			expect(
				await runStandaloneCheck({
					paths,
					currentVersion: "0.1.91",
					configuredChannel: "beta",
					env,
				}),
			).toMatchObject({ status: "failed", channel: "beta" });

			// First launch offers confirmation + background check caches standalone candidate
			const first = await prepareTuiLaunch({
				args: ["--debug"],
				currentVersion: "0.1.91",
				packageRoot: null,
				interactive: true,
				cacheDir,
				configFile,
				env,
			});
			expect(first.kind).toBe("launch");
			if (first.kind === "launch") {
				expect(first.session.startupConfirmations).toEqual(["update-mode"]);
				await first.session.startBackground();
				first.session.dispose();
			}
			const state = await readUpdateState(paths.stateFile);
			expect(state.registry_id).toBe(
				computeStandaloneSourceId(resolveStandaloneReleaseSource(env), TARGET),
			);
			expect(state.apply_failure).toBeUndefined();

			// TUI /update saves auto mode, then next launch applies and re-execs directly
			const saved: string[] = [];
			expect(
				await runUpdateCommand(["--tui-set-mode", "auto"], {
					currentVersion: "0.1.91",
					packageRoot: null,
					cacheDir,
					configFile,
					env,
					out: (l) => saved.push(l),
				}),
			).toBe(0);
			expect(JSON.parse(saved[0] ?? "{}")).toMatchObject({
				candidate: "0.1.92",
				saved_mode: "auto",
				auto_apply_supported: true,
			});

			const reexecCalls: Array<{
				entry: string;
				direct?: boolean;
				args: string[];
				env: NodeJS.ProcessEnv;
			}> = [];
			const autoLaunch = await prepareTuiLaunch({
				args: ["--debug"],
				currentVersion: "0.1.91",
				packageRoot: null,
				interactive: true,
				cacheDir,
				configFile,
				env,
				reexec: async (opts) => {
					reexecCalls.push(opts);
					return 0;
				},
			});
			expect(autoLaunch).toEqual({ kind: "exit", exitCode: 0 });
			expect(reexecCalls).toHaveLength(1);
			expect(reexecCalls[0]?.direct).toBe(true);
			expect(reexecCalls[0]?.entry).toBe(
				path.join(fixture.versionsDir, "0.1.92", "bin", "codelia"),
			);
			expect(reexecCalls[0]?.env.CODELIA_UPDATE_REEXEC).toBe("0.1.91");

			// Re-exec'd launch emits updated notice without looping
			const post = await prepareTuiLaunch({
				args: ["--debug"],
				currentVersion: "0.1.92",
				packageRoot: null,
				interactive: true,
				cacheDir,
				configFile,
				env: { ...env, CODELIA_UPDATE_REEXEC: "0.1.91" },
			});
			expect(post.kind).toBe("launch");
			if (post.kind === "launch") {
				const notice = JSON.parse(
					await fs.readFile(post.session.noticeFile as string, "utf8"),
				);
				expect(notice.notices).toEqual(["Updated Codelia 0.1.91 -> 0.1.92."]);
				post.session.dispose();
			}
		},
	);
});
