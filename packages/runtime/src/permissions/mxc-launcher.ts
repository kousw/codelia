import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	binaryFileIdentity,
	matchesBinarySha256,
	normalizeBinarySha256,
	resolveInstallLayout,
	resolveStandaloneInstallation,
} from "@codelia/storage";
import { isHomeDotTarget } from "./home-dot-paths";
import type { ShellChild, ShellProtection } from "./shell-backend";

declare const __CODELIA_MXC_SHA256__: string | undefined;

const binaryName = "codelia-mxc-launcher";
export const MXC_PROTOCOL_VERSION = 4;
export const MAX_MXC_FRAME_BYTES = 256 * 1024;
const supportedMxcPackages = new Map<string, string>([
	["darwin-arm64", "@codelia/tui-darwin-arm64"],
	["linux-x64", "@codelia/tui-linux-x64"],
	["linux-arm64", "@codelia/tui-linux-arm64"],
]);
const moduleDir =
	typeof __dirname === "string"
		? __dirname
		: path.dirname(fileURLToPath(import.meta.url));

const helperCwd = (): string =>
	process.platform === "darwin" ? "/private/tmp" : "/tmp";

type TrustedLauncher = { file: string; identity: string };
type ResolvedLauncher = TrustedLauncher & { candidate: string };

const packageVersion = (
	directory: string,
	name: string,
): string | undefined => {
	try {
		const manifest = path.join(directory, "package.json");
		const info = lstatSync(manifest);
		if (!info.isFile() || info.size > 64 * 1024) return undefined;
		const parsed = JSON.parse(readFileSync(manifest, "utf8"));
		return parsed.name === name && typeof parsed.version === "string"
			? parsed.version
			: undefined;
	} catch {
		return undefined;
	}
};

const directoryId = (info: { dev: bigint; ino: bigint }) =>
	`${info.dev}:${info.ino}`;

const isTrustedCargoSubdir = (
	info: {
		isDirectory: () => boolean;
		dev: bigint;
		ino: bigint;
		uid: bigint;
		mode: bigint;
	},
	writableDirs: ReadonlySet<string>,
	uid: bigint,
): boolean =>
	info.isDirectory() &&
	!writableDirs.has(directoryId(info)) &&
	(info.uid === uid || info.uid === 0n) &&
	(info.mode & 0o022n) === 0n;

const MAX_CARGO_LINK_SCAN_DEPTH = 6;
const MAX_CARGO_LINK_SCAN_ENTRIES = 100_000;
const SKIPPED_CARGO_SUBDIRS = new Set([".fingerprint", "incremental"]);

const accountsForCargoTargetLinks = (
	directory: string,
	launcherFile: string,
	info: { dev: bigint; ino: bigint; nlink: bigint },
	writableDirs: ReadonlySet<string>,
	uid: bigint,
): boolean => {
	if (info.nlink === 1n) return true;
	const targetDir = path.dirname(directory);
	const queue: Array<{ dir: string; depth: number }> = [
		{ dir: directory, depth: 0 },
	];
	for (const sibling of ["build", "deps"]) {
		const root = path.join(targetDir, sibling);
		const rootInfo = lstatSync(root, { bigint: true, throwIfNoEntry: false });
		if (rootInfo && isTrustedCargoSubdir(rootInfo, writableDirs, uid)) {
			queue.push({ dir: root, depth: 0 });
		}
	}
	let accounted = 1n;
	let visited = 0;
	for (let head = 0; head < queue.length; head += 1) {
		const item = queue[head];
		if (!item || item.depth > MAX_CARGO_LINK_SCAN_DEPTH) continue;
		let names: string[];
		try {
			names = readdirSync(item.dir);
		} catch {
			// Unreadable or concurrently removed Cargo subdirs leave any links
			// inside unaccounted for, so `accounted === info.nlink` fails closed.
			continue;
		}
		names.sort((left, right) => {
			const leftPriority = left.includes("codelia") ? 0 : 1;
			const rightPriority = right.includes("codelia") ? 0 : 1;
			return leftPriority - rightPriority;
		});
		for (const name of names) {
			if (SKIPPED_CARGO_SUBDIRS.has(name)) continue;
			if (++visited > MAX_CARGO_LINK_SCAN_ENTRIES) return false;
			const entryPath = path.join(item.dir, name);
			if (entryPath === launcherFile) continue;
			const child = lstatSync(entryPath, {
				bigint: true,
				throwIfNoEntry: false,
			});
			if (!child) continue;
			if (child.isFile() && child.dev === info.dev && child.ino === info.ino) {
				accounted += 1n;
				if (accounted === info.nlink) return true;
			} else if (
				item.depth < MAX_CARGO_LINK_SCAN_DEPTH &&
				child.isDirectory() &&
				isTrustedCargoSubdir(child, writableDirs, uid)
			) {
				queue.push({ dir: entryPath, depth: item.depth + 1 });
			}
		}
	}
	return accounted === info.nlink;
};

const trustedLauncher = (
	candidate: string,
	writableDirs: ReadonlySet<string>,
	uid: bigint,
	protectedHome?: string,
	allowCargoTargetLinks = false,
): ResolvedLauncher | undefined => {
	try {
		const directory = realpathSync(path.dirname(candidate));
		const file = path.join(directory, binaryName);
		const info = lstatSync(file, { bigint: true });
		const linksAccounted = allowCargoTargetLinks
			? accountsForCargoTargetLinks(directory, file, info, writableDirs, uid)
			: info.nlink === 1n;
		if (
			!info.isFile() ||
			!linksAccounted ||
			info.size === 0n ||
			(info.uid !== uid && info.uid !== 0n) ||
			(info.mode & 0o6022n) !== 0n ||
			(info.mode & 0o100n) === 0n
		)
			return undefined;
		const protectedInHomeDot =
			protectedHome !== undefined && isHomeDotTarget(protectedHome, directory);
		let current = directory;
		for (;;) {
			const parent = statSync(current, { bigint: true });
			const systemSticky = parent.uid === 0n && (parent.mode & 0o1000n) !== 0n;
			const isWritableParent =
				writableDirs.has(directoryId(parent)) &&
				!(protectedInHomeDot && current === protectedHome);
			if (
				!parent.isDirectory() ||
				isWritableParent ||
				(parent.uid !== uid && parent.uid !== 0n) ||
				((parent.mode & 0o022n) !== 0n && !systemSticky)
			)
				return undefined;
			const next = path.dirname(current);
			if (next === current) break;
			current = next;
		}
		return {
			candidate,
			file,
			identity: binaryFileIdentity(info),
		};
	} catch {
		return undefined;
	}
};

export const resolveMxcLauncher = (
	protection: ShellProtection,
): ResolvedLauncher | undefined => {
	const uid = process.geteuid?.();
	const packageName = supportedMxcPackages.get(
		`${process.platform}-${process.arch}`,
	);
	if (!packageName || uid === undefined) return undefined;
	try {
		const mutable = new Set(
			[
				protection.root,
				...protection.writeRoots,
				...(protection.gitWriteRoots ?? []),
				...(process.platform === "darwin" &&
				protection.profile === "development"
					? ["/private/tmp"]
					: []),
			].map((root) => directoryId(statSync(root, { bigint: true }))),
		);
		if (resolveInstallLayout() === "standalone") {
			const expected = normalizeBinarySha256(
				typeof __CODELIA_MXC_SHA256__ === "undefined"
					? undefined
					: __CODELIA_MXC_SHA256__,
			);
			if (!expected) return undefined;
			const { versionRoot } = resolveStandaloneInstallation();
			const verified = trustedLauncher(
				path.join(versionRoot, "libexec", binaryName),
				mutable,
				BigInt(uid),
				protection.homeDotDirectory,
			);
			return verified &&
				matchesBinarySha256(verified.file, verified.identity, expected)
				? verified
				: undefined;
		}
		const actualModule = realpathSync(moduleDir);
		const projectPackage =
			path.basename(actualModule) === "permissions"
				? path.resolve(actualModule, "../..")
				: path.dirname(actualModule);
		const suffix = path.join("packages", "runtime");
		if (projectPackage.endsWith(`${path.sep}${suffix}`)) {
			const checkout = path.resolve(projectPackage, "../..");
			const built = trustedLauncher(
				path.join(checkout, "crates/mxc-launcher/target/release", binaryName),
				mutable,
				BigInt(uid),
				undefined,
				true,
			);
			if (built) return built;
		}
		// Resolve relative to the loaded runtime, like a normal dependency.
		// Project cwd, NODE_PATH and the command's PATH have no role here.
		const version = packageVersion(projectPackage, "@codelia/runtime");
		if (!version) return undefined;
		const packagePath = path.join("node_modules", ...packageName.split("/"));
		let directory = actualModule;
		for (;;) {
			const candidatePackage = path.join(directory, packagePath);
			const installed =
				packageVersion(candidatePackage, packageName) === version
					? trustedLauncher(
							path.join(candidatePackage, "bin", binaryName),
							mutable,
							BigInt(uid),
							protection.homeDotDirectory,
						)
					: undefined;
			if (installed) return installed;
			const parent = path.dirname(directory);
			if (parent === directory) return undefined;
			directory = parent;
		}
	} catch {
		return undefined;
	}
};

export const probeMxcLauncher = (
	launcher: TrustedLauncher,
	options?: { bwrapPath?: string },
): boolean =>
	spawnSync(
		launcher.file,
		["--probe-v4", ...(options?.bwrapPath ? [options.bwrapPath] : [])],
		{
			cwd: helperCwd(),
			env: {},
			stdio: "ignore",
			// On Linux, MXC's internal `bwrap --version` probe uses a 5s deadline.
			timeout: process.platform === "linux" ? 6000 : 2500,
			killSignal: "SIGKILL",
		},
	).status === 0;

export const probeMxcProxySupport = (
	launcher: TrustedLauncher,
	options?: { bwrapPath?: string },
): boolean =>
	spawnSync(
		launcher.file,
		["--probe-proxy-v4", ...(options?.bwrapPath ? [options.bwrapPath] : [])],
		{
			cwd: helperCwd(),
			env: {},
			stdio: "ignore",
			timeout: process.platform === "linux" ? 6000 : 2500,
			killSignal: "SIGKILL",
		},
	).status === 0;

export type MxcFilesystemSpec = {
	readwrite_paths: string[];
	readonly_paths: string[];
	denied_paths: string[];
};

type LaunchRequest = {
	executable: string;
	args: string[];
	cwd: string;
	scratch: string;
	path: string;
	home?: string;
	env?: Record<string, string>;
} & (
	| { profile: string }
	| {
			filesystem: MxcFilesystemSpec;
			bwrap_path?: string;
			network_proxy_port?: number;
	  }
);

type Completion = "clean" | "unconfirmed";
type Lifecycle = { revoke: () => void; completed: Promise<Completion> };
const lifecycles = new WeakMap<ChildProcess, Lifecycle>();

export const mxcLifecycle = (child: ChildProcess): Lifecycle | undefined =>
	lifecycles.get(child);

export const launchMxc = (
	launcher: TrustedLauncher,
	request: LaunchRequest,
	stdin: ShellProtection["stdin"],
): ShellChild => {
	const frame = `${JSON.stringify({ version: MXC_PROTOCOL_VERSION, ...request })}\n`;
	if (Buffer.byteLength(frame) > MAX_MXC_FRAME_BYTES)
		throw new Error("sandbox_launch_failed");
	const child = spawn(launcher.file, ["--run"], {
		cwd: helperCwd(),
		env: {},
		detached: true,
		stdio: [stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe", "pipe"],
	}) as ShellChild;
	const control = child.stdio[3] as Duplex;
	let pending = "";
	let accepted = false;
	let failed = false;
	let expectedExit: number | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let reportCompletion: (result: Completion) => void;
	const completed = new Promise<Completion>((resolve) => {
		reportCompletion = resolve;
	});
	const boundCleanup = () => {
		deadline ??= setTimeout(() => {
			reportCompletion("unconfirmed");
			control.destroy();
			child.stdin?.destroy();
			child.stdout.destroy();
			child.stderr.destroy();
			child.unref();
		}, 8000);
	};
	const revoke = () => {
		if (!control.writableEnded && !control.destroyed) control.end();
		boundCleanup();
	};
	const rejectReport = () => {
		failed = true;
		revoke();
	};
	control.setEncoding("utf8");
	control.on("error", rejectReport);
	control.on("data", (chunk: string) => {
		if (failed) return;
		pending += chunk;
		if (pending.length > 256) return rejectReport();
		let newline = pending.indexOf("\n");
		while (newline !== -1) {
			try {
				const value = JSON.parse(pending.slice(0, newline));
				if (expectedExit !== undefined) return rejectReport();
				if (value.event === "started" && !accepted) accepted = true;
				else if (value.event === "cancelled") expectedExit = 143;
				else if (
					accepted &&
					value.event === "finished" &&
					Number.isInteger(value.exit_code) &&
					value.exit_code >= 0 &&
					value.exit_code <= 255
				)
					expectedExit = value.exit_code;
				else return rejectReport();
			} catch {
				return rejectReport();
			}
			pending = pending.slice(newline + 1);
			newline = pending.indexOf("\n");
		}
	});
	child.once("exit", boundCleanup);
	child.once("close", (code, signal) => {
		clearTimeout(deadline);
		reportCompletion(
			!failed && pending === "" && signal === null && code === expectedExit
				? "clean"
				: "unconfirmed",
		);
	});
	lifecycles.set(child, { revoke, completed });
	control.write(frame);
	return child;
};
