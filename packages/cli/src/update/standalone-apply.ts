import fsSync, { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	resolveStandaloneInstallation,
	selfInvocationEnv,
} from "@codelia/storage";
import {
	type ApplyUpdateResult,
	type CommandRunner,
	defaultCommandRunner,
	recordApplyFailure,
	summarizeCommandStderr,
} from "./apply";
import type { FetchLike } from "./registry";
import { compareVersions, isNewerVersion, isValidVersion } from "./semver";
import {
	buildStandaloneArchiveName,
	downloadStandaloneArchive,
	fetchStandaloneChecksumsText,
	parseStandaloneChecksums,
	resolveStandaloneReleaseSource,
	resolveStandaloneTarget,
	type StandaloneTarget,
} from "./standalone-release";
import {
	clampMessage,
	mutateUpdateState,
	readUpdateState,
	tryWithSqliteLock,
	type UpdatePaths,
} from "./state";

const APPLY_LOCK_WAIT_MS = 250;
const TAR_EXTRACT_TIMEOUT_MS = 60_000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const MAX_SYMLINK_HOPS = 40;

const REQUIRED_FILES = [
	["bin/codelia", 0o755],
	["libexec/codelia-tui", 0o755],
	["libexec/codelia-helper", 0o755],
	["libexec/codelia-mxc-launcher", 0o755],
	["libexec/MXC-LICENSE.md", 0o644],
] as const;

export type StandaloneManagedLayout = {
	installDir: string;
	versionsDir: string;
	releasesDir: string;
	commandPath: string;
	target: StandaloneTarget;
	executable: string;
};

export type StandaloneLayoutResolution =
	| { ok: true; versionRoot: string; layout: StandaloneManagedLayout }
	| { ok: false; versionRoot: string; reason: string };

const realpath = fsSync.realpathSync.native ?? fsSync.realpathSync;

const isRealEntry = (target: string, kind: "dir" | "file"): boolean => {
	try {
		const info = fsSync.lstatSync(target);
		return (
			!info.isSymbolicLink() &&
			(kind === "dir" ? info.isDirectory() : info.isFile())
		);
	} catch {
		return false;
	}
};

const isWritableDir = (dir: string): boolean => {
	try {
		fsSync.accessSync(dir, fsSync.constants.W_OK);
		return true;
	} catch {
		return false;
	}
};

const isSafeSystemExecutable = (candidate: string): boolean => {
	try {
		fsSync.accessSync(candidate, fsSync.constants.X_OK);
		const real = realpath(candidate);
		const info = fsSync.statSync(real);
		if (!info.isFile()) return false;
		if (info.uid !== 0 || (info.mode & 0o022) !== 0) return false;
		const parent = fsSync.statSync(path.dirname(real));
		if (parent.uid !== 0 || (parent.mode & 0o022) !== 0) return false;
		return true;
	} catch {
		return false;
	}
};

export const resolveSystemTarBinary = (
	platform: NodeJS.Platform = process.platform,
): string | null => {
	const candidates =
		platform === "darwin"
			? ["/usr/bin/tar"]
			: platform === "linux"
				? ["/usr/bin/tar", "/bin/tar"]
				: [];
	return candidates.find(isSafeSystemExecutable) ?? null;
};

/**
 * Walks symlink aliases starting at `commandPath` and returns the symlink that
 * directly targets `<versionsDir>/<version>/bin/codelia` (matching `install.sh`).
 */
export const resolveManagedStandaloneCommandLink = (
	commandPath: string,
	versionsDir: string,
): string | null => {
	try {
		let current = path.resolve(commandPath);
		for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops += 1) {
			if (!fsSync.lstatSync(current).isSymbolicLink()) return null;
			if (readStandaloneInstalledVersion(current, versionsDir)) {
				return current;
			}
			const target = fsSync.readlinkSync(current);
			current = path.isAbsolute(target)
				? path.normalize(target)
				: path.resolve(path.dirname(current), target);
		}
		return null;
	} catch {
		return null;
	}
};

export const isManagedStandaloneCommandLink = (
	commandPath: string,
	versionsDir: string,
): boolean => readStandaloneInstalledVersion(commandPath, versionsDir) !== null;

const findManagedCommandLink = (
	versionsDir: string,
	env: NodeJS.ProcessEnv,
): string | null => {
	const explicitBinDir = (env.CODELIA_BIN_DIR ?? "").trim();
	if (explicitBinDir) {
		const candidate = path.join(path.resolve(explicitBinDir), "codelia");
		return resolveManagedStandaloneCommandLink(candidate, versionsDir);
	}
	const candidates: string[] = [];
	if (path.isAbsolute(process.execPath)) candidates.push(process.execPath);
	for (const entry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
		const dir = entry.trim();
		if (dir && path.isAbsolute(dir)) candidates.push(path.join(dir, "codelia"));
	}
	const home = (env.HOME ?? "").trim();
	if (home && path.isAbsolute(home)) {
		candidates.push(path.join(home, ".local", "bin", "codelia"));
	}
	const seen = new Set<string>();
	for (const raw of candidates) {
		const candidate = path.resolve(raw);
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		const managed = resolveManagedStandaloneCommandLink(candidate, versionsDir);
		if (managed) return managed;
	}
	return null;
};

export const resolveStandaloneManagedLayout = (options?: {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}): StandaloneLayoutResolution => {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	if (platform === "win32") {
		return {
			ok: false,
			versionRoot: "",
			reason: "standalone updates are unsupported on Windows",
		};
	}
	let executable: string;
	let versionRoot: string;
	try {
		({ executable, versionRoot } = resolveStandaloneInstallation());
	} catch {
		return {
			ok: false,
			versionRoot: "",
			reason: "invalid standalone installation layout",
		};
	}
	const target = resolveStandaloneTarget(platform);
	if (!target) {
		return { ok: false, versionRoot, reason: "unsupported standalone target" };
	}
	const releasesDir = path.dirname(versionRoot);
	const versionsDir = path.dirname(releasesDir);
	if (
		path.basename(releasesDir) !== ".releases" ||
		path.basename(versionsDir) !== "versions" ||
		!isRealEntry(versionsDir, "dir") ||
		!isRealEntry(releasesDir, "dir")
	) {
		return {
			ok: false,
			versionRoot,
			reason: "manual standalone archive installation",
		};
	}
	const commandPath = findManagedCommandLink(versionsDir, env);
	if (!commandPath) {
		return {
			ok: false,
			versionRoot,
			reason: "standalone command symlink not found",
		};
	}
	if (
		!isWritableDir(versionsDir) ||
		!isWritableDir(releasesDir) ||
		!isWritableDir(path.dirname(commandPath))
	) {
		return {
			ok: false,
			versionRoot,
			reason: "install directory is not writable",
		};
	}
	return {
		ok: true,
		versionRoot,
		layout: {
			installDir: path.dirname(versionsDir),
			versionsDir,
			releasesDir,
			commandPath,
			target,
			executable,
		},
	};
};

export const readStandaloneInstalledVersion = (
	commandPath: string,
	versionsDir: string,
): string | null => {
	try {
		if (!fsSync.lstatSync(commandPath).isSymbolicLink()) return null;
		const target = fsSync.readlinkSync(commandPath);
		const resolved = path.isAbsolute(target)
			? path.normalize(target)
			: path.resolve(path.dirname(commandPath), target);
		const realVersions = realpath(versionsDir);
		const parts = path
			.relative(realVersions, resolved)
			.split(path.sep)
			.filter(Boolean);
		if (
			parts.length !== 3 ||
			parts[1] !== "bin" ||
			parts[2] !== "codelia" ||
			!isValidVersion(parts[0])
		) {
			return null;
		}
		const finalTarget = realpath(commandPath);
		const finalRel = path.relative(realVersions, finalTarget);
		if (
			!finalRel ||
			finalRel.startsWith("..") ||
			path.isAbsolute(finalRel) ||
			!fsSync.statSync(finalTarget).isFile()
		) {
			return null;
		}
		return parts[0];
	} catch {
		return null;
	}
};

export const resolveStandaloneApplyLockFile = (versionsDir: string): string =>
	path.join(versionsDir, ".codelia-update.lock.sqlite");

export type ApplyStandaloneUpdateOptions = {
	paths: UpdatePaths;
	layout: StandaloneManagedLayout;
	from: string;
	to: string;
	env?: NodeJS.ProcessEnv;
	fetchImpl?: FetchLike;
	runner?: CommandRunner;
	now?: () => number;
};

export const applyStandaloneUpdate = async (
	options: ApplyStandaloneUpdateOptions,
): Promise<ApplyUpdateResult> => {
	const env = options.env ?? process.env;
	const runner = options.runner ?? defaultCommandRunner;
	const now = options.now ?? Date.now;
	const { layout } = options;

	const locked = await tryWithSqliteLock(
		resolveStandaloneApplyLockFile(layout.versionsDir),
		APPLY_LOCK_WAIT_MS,
		async (): Promise<ApplyUpdateResult> => {
			const fail = async (
				raw: string,
				unmanaged?: true,
			): Promise<ApplyUpdateResult> => {
				const message = clampMessage(raw);
				await recordApplyFailure(
					options.paths.stateFile,
					options.to,
					message,
					now,
					unmanaged,
				);
				return unmanaged
					? { status: "failed", message, unmanaged }
					: { status: "failed", message };
			};

			const onDisk = readStandaloneInstalledVersion(
				layout.commandPath,
				layout.versionsDir,
			);
			if (!onDisk) {
				return fail(
					"Could not verify the currently linked standalone version",
					true,
				);
			}
			if (onDisk !== options.from) {
				return { status: "changed", installed: onDisk };
			}
			const state = await readUpdateState(options.paths.stateFile);
			if (
				state.latest_version &&
				(compareVersions(state.latest_version, options.to) ?? 0) !== 0
			) {
				return { status: "superseded" };
			}
			if (!isNewerVersion(options.to, options.from)) {
				return { status: "changed", installed: options.from };
			}
			if (
				!isRealEntry(layout.versionsDir, "dir") ||
				!isRealEntry(layout.releasesDir, "dir")
			) {
				return fail(
					"Standalone installation layout is no longer managed",
					true,
				);
			}
			const versionPath = path.join(layout.versionsDir, options.to);
			try {
				if (!fsSync.lstatSync(versionPath).isSymbolicLink()) {
					return fail(
						`${versionPath} already exists outside this installer's layout`,
						true,
					);
				}
			} catch {
				// Target version link does not exist yet.
			}

			let downloadDir: string | null = null;
			let stagedRelease: string | null = null;
			let versionLinkDir: string | null = null;
			let binLinkDir: string | null = null;
			let published = false;

			try {
				const source = resolveStandaloneReleaseSource(env);
				const archiveName = buildStandaloneArchiveName(
					options.to,
					layout.target,
				);
				const rawSums = await fetchStandaloneChecksumsText({
					source,
					version: options.to,
					fetchImpl: options.fetchImpl,
				});
				const entry = parseStandaloneChecksums(rawSums, layout.target).get(
					archiveName,
				);
				if (!entry) {
					return fail(`SHA256SUMS has no valid checksum for ${archiveName}`);
				}

				downloadDir = await fs.mkdtemp(
					path.join(os.tmpdir(), "codelia-update-"),
				);
				await fs.chmod(downloadDir, 0o700);
				const archivePath = path.join(downloadDir, archiveName);
				await downloadStandaloneArchive({
					source,
					version: options.to,
					target: layout.target,
					expectedSha256: entry.sha256,
					destination: archivePath,
					fetchImpl: options.fetchImpl,
				});

				const tarBinary = resolveSystemTarBinary();
				if (!tarBinary) {
					return fail("Trusted system tar executable not found");
				}
				const unpackDir = path.join(downloadDir, "unpack");
				await fs.mkdir(unpackDir, { mode: 0o700 });
				const tarEnv: NodeJS.ProcessEnv = {
					PATH: "/usr/bin:/bin",
					COPYFILE_DISABLE: "1",
					LC_ALL: "C",
					...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}),
				};
				const extract = await runner({
					command: tarBinary,
					args: [
						"-xzf",
						archivePath,
						"--no-same-owner",
						"--no-same-permissions",
						"-C",
						unpackDir,
						"--",
						`versions/${options.to}`,
					],
					env: tarEnv,
					timeoutMs: TAR_EXTRACT_TIMEOUT_MS,
				});
				if (extract.code !== 0) {
					return fail(
						summarizeCommandStderr(
							extract.stderr,
							`Could not extract ${archiveName}`,
						),
					);
				}

				const payload = path.join(unpackDir, "versions", options.to);
				for (const dir of [
					path.join(unpackDir, "versions"),
					payload,
					path.join(payload, "bin"),
					path.join(payload, "libexec"),
				]) {
					if (!isRealEntry(dir, "dir")) {
						return fail(
							`Invalid directory in ${archiveName}: ${path.relative(unpackDir, dir)}`,
						);
					}
				}
				for (const [rel] of REQUIRED_FILES) {
					if (!isRealEntry(path.join(payload, rel), "file")) {
						return fail(`Missing regular file in ${archiveName}: ${rel}`);
					}
				}

				stagedRelease = await fs.mkdtemp(
					path.join(layout.releasesDir, `${options.to}.`),
				);
				await fs.mkdir(path.join(stagedRelease, "bin"), { mode: 0o755 });
				await fs.mkdir(path.join(stagedRelease, "libexec"), { mode: 0o755 });
				for (const [rel, mode] of REQUIRED_FILES) {
					const dest = path.join(stagedRelease, rel);
					await fs.copyFile(path.join(payload, rel), dest);
					await fs.chmod(dest, mode);
				}
				await fs.chmod(stagedRelease, 0o755);

				const probe = await runner({
					command: path.join(stagedRelease, "bin", "codelia"),
					args: ["--version"],
					env: selfInvocationEnv(env),
					timeoutMs: VERSION_PROBE_TIMEOUT_MS,
				});
				if (probe.code !== 0) {
					return fail(
						summarizeCommandStderr(
							probe.stderr,
							`Staged codelia --version failed for v${options.to}`,
						),
					);
				}
				const reported = probe.stdout.trim();
				const githubReleases = source.kind === "https" && source.githubReleases;
				if (
					reported !== options.to &&
					(githubReleases || !reported.startsWith(`${options.to} (dev `))
				) {
					return fail(
						`Staged codelia --version returned '${reported}', expected '${options.to}'`,
					);
				}

				versionLinkDir = await fs.mkdtemp(
					path.join(layout.versionsDir, ".link."),
				);
				binLinkDir = await fs.mkdtemp(
					path.join(path.dirname(layout.commandPath), ".codelia."),
				);
				const pendingVersionLink = path.join(versionLinkDir, options.to);
				const pendingBinLink = path.join(binLinkDir, "codelia");
				await fs.symlink(
					path.join(".releases", path.basename(stagedRelease)),
					pendingVersionLink,
				);
				await fs.symlink(
					path.join(versionPath, "bin", "codelia"),
					pendingBinLink,
				);
				const currentBeforePublish = readStandaloneInstalledVersion(
					layout.commandPath,
					layout.versionsDir,
				);
				if (!currentBeforePublish) {
					return fail(
						"Command path is no longer a managed standalone symlink",
						true,
					);
				}
				if (currentBeforePublish !== options.from) {
					return { status: "changed", installed: currentBeforePublish };
				}

				// Once publication begins, keep the immutable tree for active readers.
				published = true;
				await fs.rename(pendingVersionLink, versionPath);
				await fs.rename(pendingBinLink, layout.commandPath);

				await mutateUpdateState(options.paths.stateFile, (current) => {
					const next = {
						...current,
						version: 1 as const,
						applied: {
							from: options.from,
							to: options.to,
							at: new Date(now()).toISOString(),
						},
					};
					delete next.apply_failure;
					return next;
				}).catch(() => {
					// Best-effort applied marker update; the new release is already active.
				});
				return { status: "installed", from: options.from, to: options.to };
			} catch (error) {
				return fail(error instanceof Error ? error.message : String(error));
			} finally {
				for (const temp of [
					downloadDir,
					versionLinkDir,
					binLinkDir,
					...(published ? [] : [stagedRelease]),
				]) {
					if (!temp) continue;
					await fs.rm(temp, { recursive: true, force: true }).catch(() => {
						// Best-effort temporary cleanup; original update outcome is preserved.
					});
				}
			}
		},
	);

	return locked.acquired ? locked.value : { status: "deferred" };
};
