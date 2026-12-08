import {
	accessSync,
	constants,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSandboxHelper } from "../sandbox/helper-binary";
import { hasHomeDotHardLinkAliases, isHomeDotTarget } from "./home-dot-paths";
import type { ExactLaunchCandidate, LaunchRuleCandidate } from "./launch-rules";
import { checkLinuxMountTopology } from "./linux-mountinfo";
import {
	launchMxc,
	MAX_MXC_FRAME_BYTES,
	type MxcFilesystemSpec,
	probeMxcLauncher,
	probeMxcProxySupport,
	resolveMxcLauncher,
} from "./mxc-launcher";
import { MANAGED_PROXY_ENV_KEYS } from "./network-egress";
import { findProtectedAliases, hasReadOnlyAliases } from "./protected-aliases";
import { resolveReservedTarget, resourceContainsPath } from "./resource-paths";
import { type ShellInvocation, shellInvocationArgs } from "./shell-analysis";
import {
	type ProtectedShellBackend,
	type ShellChild,
	type ShellProtection,
	wrapPtyLaunch,
} from "./shell-backend";
import { shellPathForLaunch } from "./shell-path";
import {
	defaultUtf8Locale,
	MAX_CONFINED_ENV_BYTES,
} from "./user-shell/env-filter";
import {
	ISOLATED_BOUNDARY_ROOTS,
	isOverlappingIsolatedBoundary,
	resolveRegisteredLaunchBundle,
} from "./user-shell/launch-env-store";
import {
	materializeSnapshotLaunch,
	resolveRegisteredSnapshotScript,
} from "./user-shell/wrapper";

const within = (root: string, name: string): boolean =>
	root === "/" || root === name || name.startsWith(`${root}/`);

const virtualRoots = ["/proc", "/dev", "/sys", "/run", "/var/run"];

/** Reserve headroom for executable, argv, filtered env map, and JSON framing. */
const MAX_FILESYSTEM_SPEC_BYTES =
	MAX_MXC_FRAME_BYTES - MAX_CONFINED_ENV_BYTES - 20 * 1024;

/**
 * Bubblewrap's baseline read-only paths mounted by MXC 1.1.0 before policy
 * mounts. Kept in sync with `mxc-sdk` `BASELINE_RO_BIND_PATHS`.
 */
const baselineReadOnlyRoots = [
	"/bin",
	"/sbin",
	"/lib",
	"/lib32",
	"/lib64",
	"/libx32",
	"/usr/bin",
	"/usr/sbin",
	"/usr/lib",
	"/usr/lib32",
	"/usr/lib64",
	"/usr/libx32",
	"/usr/libexec",
	"/usr/share",
	"/etc",
];

/**
 * Broad read-only directories exposed on Linux MXC so ordinary developer tools,
 * home files, and local packages remain readable while `/`, `/run`, `/var/run`,
 * `/var/lib`, `/nix/var`, `/dev`, `/proc`, `/sys`, and host `/tmp` stay
 * unmounted and isolated.
 */
export const DEFAULT_LINUX_MXC_READABLE_ROOTS: readonly string[] = [
	"/home",
	"/opt",
	"/srv",
	"/mnt",
	"/media",
	"/nix/store",
	"/usr/local",
	"/usr/include",
	"/var/cache",
];

const disallowedExtraReadRoots = new Set(["/", "/tmp", ...virtualRoots]);

type ManagedLinuxTool = {
	candidate: string;
	file: string;
	identity: string;
};

const BWRAP_CANDIDATES = [
	"/usr/bin/bwrap",
	"/bin/bwrap",
	"/usr/local/bin/bwrap",
	"/run/current-system/sw/bin/bwrap",
];

const SYSTEM_SH_CANDIDATES = ["/usr/bin/sh", "/bin/sh"];

const resolveManagedLinuxTool = (
	candidates: readonly string[],
	options?: { expectedBasename?: string; firstPresentMustBeTrusted?: boolean },
): ManagedLinuxTool | undefined => {
	for (const candidate of candidates) {
		const present =
			lstatSync(candidate, { throwIfNoEntry: false }) !== undefined;
		if (!present) continue;
		try {
			const resolved = realpathSync(candidate);
			if (
				options?.expectedBasename &&
				path.basename(resolved) !== options.expectedBasename
			) {
				if (options.firstPresentMustBeTrusted) return undefined;
				continue;
			}
			const fileInfo = statSync(resolved, { bigint: true });
			if (
				!fileInfo.isFile() ||
				fileInfo.uid !== 0n ||
				(fileInfo.mode & 0o022n) !== 0n ||
				(fileInfo.mode & 0o111n) === 0n
			) {
				if (options?.firstPresentMustBeTrusted) return undefined;
				continue;
			}
			accessSync(resolved, constants.X_OK);
			let trusted = true;
			let current = path.dirname(resolved);
			for (;;) {
				const info = statSync(current, { bigint: true });
				if (
					!info.isDirectory() ||
					info.uid !== 0n ||
					(info.mode & 0o022n) !== 0n
				) {
					trusted = false;
					break;
				}
				const parent = path.dirname(current);
				if (parent === current) break;
				current = parent;
			}
			if (!trusted) {
				if (options?.firstPresentMustBeTrusted) return undefined;
				continue;
			}
			return {
				candidate,
				file: resolved,
				identity: `${fileInfo.dev}:${fileInfo.ino}:${fileInfo.size}:${fileInfo.ctimeNs}`,
			};
		} catch {
			if (options?.firstPresentMustBeTrusted) return undefined;
			// Try next candidate.
		}
	}
	return undefined;
};

export const resolveLinuxBwrap = (): ManagedLinuxTool | undefined =>
	process.platform === "linux"
		? resolveManagedLinuxTool(BWRAP_CANDIDATES, { expectedBasename: "bwrap" })
		: undefined;

const resolveLinuxSystemSh = (): ManagedLinuxTool | undefined =>
	process.platform === "linux"
		? resolveManagedLinuxTool(SYSTEM_SH_CANDIDATES, {
				// Container PATH searches /usr/bin before /bin, so an untrusted
				// /usr/bin/sh must fail closed instead of falling back to /bin/sh.
				firstPresentMustBeTrusted: true,
			})
		: undefined;

export const linuxMxcManagedToolPaths = (): readonly string[] => {
	if (process.platform !== "linux") return [];
	const bwrap = resolveLinuxBwrap();
	const sh = resolveLinuxSystemSh();
	return [
		...new Set(
			[bwrap, sh].flatMap((tool) => (tool ? [tool.candidate, tool.file] : [])),
		),
	];
};

const deniedPathsFor = (policy: ShellProtection): string[] => {
	const paths = new Set<string>();
	for (const item of policy.protectedPaths) {
		if (!path.isAbsolute(item) || item !== path.normalize(item) || item === "/")
			throw new Error("invalid_protected_path");
		// Bubblewrap always replaces `/dev` with a minimal private device tree.
		if (item === "/dev") continue;
		let resolved: string;
		try {
			resolved = realpathSync(item);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") {
				resolved = item;
			} else if (code === "EOPNOTSUPP" || code === "ENXIO") {
				const linfo = lstatSync(item, { throwIfNoEntry: false });
				if (
					linfo &&
					!linfo.isSymbolicLink() &&
					(linfo.isSocket() || linfo.isFIFO())
				) {
					resolved = path.join(
						realpathSync(path.dirname(item)),
						path.basename(item),
					);
				} else {
					throw error;
				}
			} else {
				throw error;
			}
		}
		if (resolved === "/") throw new Error("invalid_protected_path");
		paths.add(item);
		paths.add(resolved);
	}
	const selected: string[] = [];
	for (const item of [...paths].sort((a, b) => a.length - b.length)) {
		if (!selected.some((mask) => within(mask, item))) selected.push(item);
	}
	for (const target of selected) {
		const info = statSync(target, { throwIfNoEntry: false });
		// MXC 1.1.0 creates host placeholders for absent denied paths inside
		// writable trees and needs bwrap >= 0.11 overlays under read-only trees.
		// Require concrete protected entries before admitting the launch.
		// Sockets and FIFOs are accepted and file-masked with `/dev/null`.
		if (!info) throw new Error("missing_protected_mountpoint");
		if (
			!info.isDirectory() &&
			!info.isFile() &&
			!info.isSocket() &&
			!info.isFIFO()
		)
			throw new Error("unsupported_protected_mountpoint");
	}
	return selected;
};

const readOnlyMount = (entry: string, projectedHome?: string): string => {
	try {
		if (realpathSync(entry) !== entry)
			throw new Error("unbound_read_only_path");
		return entry;
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== "ENOENT" ||
			!projectedHome ||
			!within(projectedHome, entry) ||
			resolveReservedTarget(entry) !== entry
		)
			throw error;
	}
	// Mounting an absent target would leave a race with its creation. Under
	// the home projection we can keep the nearest real directory read-only.
	let parent = path.dirname(entry);
	while (within(projectedHome, parent)) {
		const info = lstatSync(parent, { throwIfNoEntry: false });
		if (info) {
			if (info.isDirectory() && realpathSync(parent) === parent) return parent;
			break;
		}
		if (parent === projectedHome) break;
		parent = path.dirname(parent);
	}
	throw new Error("unbound_read_only_path");
};

const existingReadableDirectory = (
	candidate: string,
	requireCanonical = false,
): string | undefined => {
	if (!path.isAbsolute(candidate)) return undefined;
	try {
		const linfo = lstatSync(candidate, { throwIfNoEntry: false });
		if (!linfo) return undefined;
		if (requireCanonical && linfo.isSymbolicLink()) return undefined;
		const resolved = realpathSync(candidate);
		if (requireCanonical && resolved !== candidate) return undefined;
		const info = statSync(resolved, { throwIfNoEntry: false });
		if (!info?.isDirectory()) return undefined;
		accessSync(resolved, constants.R_OK);
		return resolved;
	} catch {
		return undefined;
	}
};

export const buildLinuxMxcFilesystemPolicy = (
	policy: ShellProtection,
	scratch: string,
	options: {
		readableRoots?: readonly string[];
		extraReadableDirs?: readonly string[];
		skipScratchStat?: boolean;
		homeDir?: string;
		helperFile?: string;
	} = {},
): MxcFilesystemSpec => {
	if (
		policy.profile === "full-access" ||
		(policy.profile === "investigation" && policy.writeRoots.length) ||
		policy.gitWriteRoots?.length ||
		policy.gitProtectedPaths?.length
	)
		throw new Error("unsupported_protection");
	if (
		!path.isAbsolute(scratch) ||
		scratch !== path.normalize(scratch) ||
		scratch === "/" ||
		virtualRoots.some((name) => within(name, scratch))
	)
		throw new Error("invalid_scratch_root");
	if (
		!options.skipScratchStat &&
		(realpathSync(scratch) !== scratch || !statSync(scratch).isDirectory())
	)
		throw new Error("invalid_scratch_root");

	const deniedPaths = deniedPathsFor(policy);
	if (deniedPaths.some((mask) => within(mask, scratch)))
		throw new Error("invalid_scratch_root");

	const readOnly = policy.readOnlyPaths ?? [];
	const home = policy.homeDotDirectory;
	const projectedHome =
		home && policy.writeRoots.includes(home) ? home : undefined;
	const protectedTargets = [...deniedPaths, ...readOnly];
	const covered = (target: string) =>
		protectedTargets.some((entry) => within(entry, target));

	const writableRoots = new Set<string>();
	for (const root of policy.writeRoots) {
		if (
			home &&
			root !== home &&
			(within(root, home) || resourceContainsPath(root, home))
		)
			throw new Error("unsupported_home_write_root");
		// Never expose the whole host `/tmp` directory (which contains tmux,
		// ssh-agent, and X11 sockets). Subdirectories under `/tmp` remain usable.
		if (
			root === "/" ||
			root === "/tmp" ||
			realpathSync(root) !== root ||
			!statSync(root).isDirectory() ||
			virtualRoots.some((name) => within(name, root))
		)
			throw new Error("invalid_write_root");
		if (within(scratch, root)) continue;
		if (deniedPaths.some((mask) => within(mask, root)))
			throw new Error("invalid_write_root");
		if (readOnly.some((entry) => within(entry, root))) continue;
		if (root !== home) writableRoots.add(root);
	}

	const explicitReadOnly = new Set<string>();
	if (projectedHome) {
		// Keep the home directory itself read-only so absent dot entries cannot
		// be created. Expose only real, ordinary children as writable mounts.
		explicitReadOnly.add(projectedHome);
		for (const name of readdirSync(projectedHome)) {
			const child = path.join(projectedHome, name);
			if (
				child === scratch ||
				isHomeDotTarget(projectedHome, child, "linux") ||
				covered(child)
			)
				continue;
			const info = lstatSync(child, { throwIfNoEntry: false });
			if (
				(info?.isDirectory() || info?.isFile()) &&
				realpathSync(child) === child
			)
				writableRoots.add(child);
		}
	}

	const readOnlyMounts = new Set<string>();
	const proposedRoots = [...writableRoots];
	for (const entry of [...readOnly].sort((a, b) => a.length - b.length)) {
		if (
			!deniedPaths.some((mask) => within(mask, entry)) &&
			proposedRoots.some((root) => within(root, entry)) &&
			![...readOnlyMounts].some((mount) => within(mount, entry))
		) {
			readOnlyMounts.add(readOnlyMount(entry, projectedHome));
		}
	}
	protectedTargets.push(...readOnlyMounts);
	for (const root of writableRoots) {
		if (covered(root)) writableRoots.delete(root);
	}

	// Keep mutable ancestors of nested read-only or denied mounts pinned as
	// their own bind mounts so renaming an ancestor fails with EBUSY.
	const writeRoots = [...writableRoots];
	const anchors = new Set<string>();
	for (const entry of [...readOnlyMounts, ...deniedPaths]) {
		let parent = path.dirname(entry);
		while (writeRoots.some((root) => root !== parent && within(root, parent))) {
			if (!writableRoots.has(parent) && !covered(parent)) anchors.add(parent);
			parent = path.dirname(parent);
		}
	}
	for (const anchor of anchors) {
		const info = statSync(anchor, { throwIfNoEntry: false });
		if (!info) {
			anchors.delete(anchor);
			continue;
		}
		if (!info.isDirectory() || realpathSync(anchor) !== anchor)
			throw new Error("unbound_protected_ancestor");
	}

	const readwritePaths = [
		...new Set([scratch, ...writeRoots, ...anchors]),
	].sort((a, b) => a.length - b.length || a.localeCompare(b));

	const readOnlyPaths = new Set<string>();
	for (const dir of options.readableRoots ?? DEFAULT_LINUX_MXC_READABLE_ROOTS) {
		const canonical = existingReadableDirectory(dir, true);
		if (!canonical) continue;
		if (
			disallowedExtraReadRoots.has(canonical) ||
			virtualRoots.some((name) => within(name, canonical)) ||
			deniedPaths.some((mask) => within(mask, canonical)) ||
			readwritePaths.some((rw) => within(rw, canonical))
		)
			continue;
		readOnlyPaths.add(canonical);
	}
	for (const entry of explicitReadOnly) {
		if (!deniedPaths.some((mask) => within(mask, entry))) {
			readOnlyPaths.add(entry);
		}
	}
	for (const entry of readOnlyMounts) {
		if (writeRoots.some((root) => within(root, entry))) {
			readOnlyPaths.add(entry);
		}
	}

	const overlapsNonTmpIsolatedBoundary = (canonical: string): boolean =>
		ISOLATED_BOUNDARY_ROOTS.some(
			(boundary) =>
				boundary !== "/" &&
				boundary !== "/tmp" &&
				boundary !== "/private/tmp" &&
				(within(boundary, canonical) || within(canonical, boundary)),
		);

	const extraReadableCandidates: string[] = [
		policy.root,
		policy.cwd,
		options.homeDir ?? os.homedir(),
		...(policy.binPaths ?? []),
	];
	for (const candidate of extraReadableCandidates) {
		const canonical = existingReadableDirectory(candidate, false);
		if (!canonical) continue;
		if (
			disallowedExtraReadRoots.has(canonical) ||
			virtualRoots.some((name) => within(name, canonical)) ||
			overlapsNonTmpIsolatedBoundary(canonical) ||
			baselineReadOnlyRoots.some((base) => within(base, canonical)) ||
			deniedPaths.some((mask) => within(mask, canonical)) ||
			readwritePaths.some((rw) => within(rw, canonical)) ||
			[...readOnlyPaths].some((ro) => within(ro, canonical))
		)
			continue;
		readOnlyPaths.add(canonical);
	}

	// A file bind lets Bubblewrap create just the necessary parent directories
	// when the helper is installed outside the ordinary readable roots.
	const helper = options.helperFile;
	if (helper) {
		if (
			[...virtualRoots, ...deniedPaths, ...readwritePaths].some((root) =>
				within(root, helper),
			)
		)
			throw new Error("sandbox_helper_unavailable");
		if (
			![...baselineReadOnlyRoots, ...readOnlyPaths].some((root) =>
				within(root, helper),
			)
		)
			readOnlyPaths.add(helper);
	}

	const envKey = policy.launchEnvId ?? policy.envDigest;
	const bundleExtraDirs =
		options.extraReadableDirs ??
		(envKey ? resolveRegisteredLaunchBundle(envKey).extraReadableDirs : []);

	// Env-derived directories must never overlap isolated boundaries in either
	// direction (neither ancestors nor descendants) and are truncated instead of
	// failing the launch if adding more entries would exceed the frame budget.
	const baseSpecBytes = Buffer.byteLength(
		JSON.stringify({
			readwrite_paths: readwritePaths,
			readonly_paths: [...readOnlyPaths],
			denied_paths: [...deniedPaths],
		}),
	);
	let estimatedBytes = baseSpecBytes;
	for (const candidate of [...bundleExtraDirs].sort(
		(a, b) => a.length - b.length || a.localeCompare(b),
	)) {
		const canonical = existingReadableDirectory(candidate, false);
		if (!canonical) continue;
		if (
			isOverlappingIsolatedBoundary(canonical) ||
			baselineReadOnlyRoots.some((base) => within(base, canonical)) ||
			deniedPaths.some((mask) => within(mask, canonical)) ||
			readwritePaths.some((rw) => within(rw, canonical)) ||
			[...readOnlyPaths].some((ro) => within(ro, canonical))
		)
			continue;
		const addedBytes = Buffer.byteLength(JSON.stringify(canonical)) + 1;
		if (estimatedBytes + addedBytes > MAX_FILESYSTEM_SPEC_BYTES) break;
		readOnlyPaths.add(canonical);
		estimatedBytes += addedBytes;
	}

	const spec: MxcFilesystemSpec = {
		readwrite_paths: readwritePaths,
		readonly_paths: [...readOnlyPaths].sort(
			(a, b) => a.length - b.length || a.localeCompare(b),
		),
		denied_paths: [...deniedPaths].sort(
			(a, b) => a.length - b.length || a.localeCompare(b),
		),
	};
	if (Buffer.byteLength(JSON.stringify(spec)) > MAX_FILESYSTEM_SPEC_BYTES)
		throw new Error("filesystem_policy_too_large");
	return spec;
};

const release = (root: string): void => {
	try {
		rmSync(root, { recursive: true, force: true });
	} catch {
		// Only this launch's private directory is eligible for cleanup.
	}
};

export class LinuxMxcBackend implements ProtectedShellBackend {
	readonly supportsReadOnlyPaths = true;
	readonly supportsHomeDotProtection = true;
	readonly supportsCommandBinding = true;
	readonly supportsNetworkEgressProxy = true;
	// Linux MXC PTY remains fail-closed until live Linux CI e2e verification of
	// bwrap devpts + seccomp TIOCSCTTY behavior is in place.
	readonly exactLaunchBindingId = "codelia.linux.mxc/v2";
	private verifiedProbeKey: string | undefined;
	private verifiedProxyProbeKey: string | undefined;

	private validatePolicy(
		policy: ShellProtection,
		scratch: string,
		skipScratchStat: boolean,
		helperFile?: string,
		extraReadableDirs?: readonly string[],
	): MxcFilesystemSpec {
		const spec = buildLinuxMxcFilesystemPolicy(policy, scratch, {
			skipScratchStat,
			helperFile,
			...(extraReadableDirs !== undefined ? { extraReadableDirs } : {}),
		});
		if (
			findProtectedAliases(policy.protectedAliasPaths ?? policy.protectedPaths)
				.size > 0
		)
			throw new Error("protected_file_has_alias");
		const readOnly = policy.readOnlyPaths ?? [];
		if (
			policy.writeRoots.length &&
			hasReadOnlyAliases(policy.readOnlyAliasPaths ?? readOnly)
		)
			throw new Error("read_only_file_has_alias");
		if (
			policy.homeDotDirectory &&
			policy.writeRoots.includes(policy.homeDotDirectory) &&
			hasHomeDotHardLinkAliases(policy.homeDotDirectory)
		)
			throw new Error("home_dot_file_has_alias");
		checkLinuxMountTopology(readFileSync("/proc/self/mountinfo", "utf8"));
		return spec;
	}

	supports(policy: ShellProtection): boolean {
		if (process.platform !== "linux" || process.getuid?.() === 0) return false;
		try {
			const ptyHelper = policy.pty ? resolveSandboxHelper(policy) : undefined;
			if (
				policy.pty &&
				(!ptyHelper ||
					(policy.ptyHelperFile && ptyHelper.file !== policy.ptyHelperFile))
			) {
				return false;
			}
			this.validatePolicy(
				policy,
				"/tmp/codelia-mxc-probe",
				true,
				ptyHelper?.file,
			);
			const helper = resolveMxcLauncher(policy);
			const bwrap = resolveLinuxBwrap();
			const sh = resolveLinuxSystemSh();
			if (!helper || !bwrap || !sh) return false;
			const probeKey = `${helper.identity}|${bwrap.identity}|${sh.identity}`;
			if (this.verifiedProbeKey !== probeKey) {
				// Only cache successful probes so transient timeouts remain retryable.
				if (!probeMxcLauncher(helper, { bwrapPath: bwrap.file })) return false;
				this.verifiedProbeKey = probeKey;
			}
			if (
				(policy.networkAllowDomains?.length ?? 0) > 0 ||
				policy.networkProxyPort !== undefined
			) {
				if (this.verifiedProxyProbeKey !== probeKey) {
					if (!probeMxcProxySupport(helper, { bwrapPath: bwrap.file })) {
						return false;
					}
					this.verifiedProxyProbeKey = probeKey;
				}
			}
			return true;
		} catch {
			return false;
		}
	}

	private helperFile(invocation: ShellInvocation, policy: ShellProtection) {
		if (policy.pty) {
			const helper = resolveSandboxHelper(policy);
			if (
				helper &&
				(!policy.ptyHelperFile || helper.file === policy.ptyHelperFile)
			) {
				return helper.file;
			}
		}
		if (
			invocation.kind === "argv" &&
			path.basename(invocation.executable) === "codelia-helper" &&
			resolveSandboxHelper(policy)?.file === invocation.executable
		)
			return invocation.executable;
	}

	supportsInvocation(
		invocation: ShellInvocation,
		policy: ShellProtection,
	): boolean {
		const helperFile = this.helperFile(invocation, policy);
		return !helperFile || this.supportsHelper(helperFile, policy);
	}

	/** Check the mount for a helper already verified by resolveSandboxHelper. */
	supportsHelper(helperFile: string, policy: ShellProtection): boolean {
		try {
			buildLinuxMxcFilesystemPolicy(policy, "/tmp/codelia-mxc-probe", {
				skipScratchStat: true,
				helperFile,
			});
			return true;
		} catch {
			return false;
		}
	}

	supportsCached(
		policy: ShellProtection,
		options?: { extraReadableDirs?: readonly string[] },
	): boolean {
		if (process.platform !== "linux" || process.getuid?.() === 0) return false;
		try {
			const ptyHelper = policy.pty ? resolveSandboxHelper(policy) : undefined;
			if (
				policy.pty &&
				(!ptyHelper ||
					(policy.ptyHelperFile && ptyHelper.file !== policy.ptyHelperFile))
			) {
				return false;
			}
			this.validatePolicy(
				policy,
				"/tmp/codelia-mxc-probe",
				true,
				ptyHelper?.file,
				options?.extraReadableDirs,
			);
			const helper = resolveMxcLauncher(policy);
			const bwrap = resolveLinuxBwrap();
			const sh = resolveLinuxSystemSh();
			if (!helper || !bwrap || !sh) return false;
			const probeKey = `${helper.identity}|${bwrap.identity}|${sh.identity}`;
			if (this.verifiedProbeKey !== probeKey) return false;
			if (
				(policy.networkAllowDomains?.length ?? 0) > 0 ||
				policy.networkProxyPort !== undefined
			) {
				return this.verifiedProxyProbeKey === probeKey;
			}
			return true;
		} catch {
			return false;
		}
	}

	supportsLaunchBinding(candidate: LaunchRuleCandidate): boolean {
		return candidate.rule.template === "bun-typecheck/v1";
	}

	supportsExactLaunchBinding(_candidate: ExactLaunchCandidate): boolean {
		return true;
	}

	launch(invocation: ShellInvocation, policy: ShellProtection): ShellChild {
		if (!this.supports(policy)) throw new Error("sandbox_unavailable");
		const scratch = realpathSync(mkdtempSync("/tmp/codelia-mxc-"));
		const cleanup = () => release(scratch);
		try {
			const filesystem = this.validatePolicy(
				policy,
				scratch,
				false,
				this.helperFile(invocation, policy),
			);
			const helper = resolveMxcLauncher(policy);
			const bwrap = resolveLinuxBwrap();
			const sh = resolveLinuxSystemSh();
			if (
				!helper ||
				!bwrap ||
				!sh ||
				`${helper.identity}|${bwrap.identity}|${sh.identity}` !==
					this.verifiedProbeKey
			)
				throw new Error("sandbox_unavailable");
			const envKey = policy.launchEnvId ?? policy.envDigest;
			const baseResolvedEnv = envKey
				? resolveRegisteredLaunchBundle(envKey).env
				: { LANG: defaultUtf8Locale("linux") };
			const resolvedEnv: Record<string, string> = { ...baseResolvedEnv };
			if (policy.networkProxyPort !== undefined) {
				// Leave proxy environment management to mxc-sdk so container-routable
				// 10.0.2.2:<port> variables are never overwritten by sourced env files.
				for (const key of MANAGED_PROXY_ENV_KEYS) delete resolvedEnv[key];
			}
			const baseArgs =
				invocation.kind === "source" &&
				policy.snapshotDigest &&
				invocation.dialect !== "unsupported"
					? [
							...materializeSnapshotLaunch({
								dialect: invocation.dialect,
								directory: scratch,
								snapshotScript: resolveRegisteredSnapshotScript(
									policy.snapshotDigest,
								),
								userCommand: invocation.source,
							}).args,
						]
					: shellInvocationArgs(invocation);
			const wrapped = wrapPtyLaunch(invocation.executable, baseArgs, policy);
			const child = launchMxc(
				helper,
				{
					executable: wrapped.executable,
					args: wrapped.args,
					cwd: policy.cwd,
					filesystem,
					bwrap_path: bwrap.file,
					...(policy.networkProxyPort !== undefined
						? { network_proxy_port: policy.networkProxyPort }
						: {}),
					scratch,
					path: shellPathForLaunch(policy.binPaths),
					home: os.homedir(),
					env: { ...resolvedEnv },
				},
				policy.stdin,
			);
			child.once("close", cleanup);
			return child;
		} catch (error) {
			cleanup();
			throw error;
		}
	}
}
