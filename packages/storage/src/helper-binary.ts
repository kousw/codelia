import {
	type BigIntStats,
	lstatSync,
	opendirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
	binaryFileIdentity,
	matchesBinarySha256,
	normalizeBinarySha256,
} from "./binary-integrity";
import {
	resolveInstallLayout,
	resolveStandaloneInstallation,
} from "./install-layout";

declare const __CODELIA_HELPER_SHA256__: string | undefined;

const binaryName =
	process.platform === "win32" ? "codelia-helper.exe" : "codelia-helper";
const supportedTargets = new Set([
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-x64",
]);

export type TrustedHelperBinary = Readonly<{
	file: string;
	identity: string;
	/** Package-manager entry, when the platform package resolves through a symlink. */
	candidate?: string;
}>;

export type ResolveHelperBinaryOptions = Readonly<{
	/** Directory identities (dev:ino) or absolute writable root paths. */
	writableDirs?: ReadonlySet<string> | readonly string[];
	protectedHome?: string;
	/** @internal Explicit candidate for tests only. Uses the installed-binary checks. */
	overridePath?: string;
}>;

const directoryId = (info: BigIntStats): string => `${info.dev}:${info.ino}`;

const packageVersion = (
	root: string,
	name: string,
	uid: bigint | undefined,
): string | undefined => {
	try {
		const manifest = path.join(root, "package.json");
		const info = lstatSync(manifest, { bigint: true });
		if (
			!info.isFile() ||
			info.size > 64n * 1024n ||
			(uid !== undefined &&
				((info.uid !== uid && info.uid !== 0n) || (info.mode & 0o022n) !== 0n))
		)
			return undefined;
		const parsed = JSON.parse(readFileSync(manifest, "utf8"));
		return parsed.name === name && typeof parsed.version === "string"
			? parsed.version
			: undefined;
	} catch {
		return undefined;
	}
};

const isProtectedHomeChild = (home: string, directory: string): boolean => {
	const relative = path.relative(home, directory);
	if (!relative || path.isAbsolute(relative)) return false;
	const first = relative.split(path.sep)[0];
	return (
		(first.startsWith(".") && first !== "..") ||
		(process.platform === "darwin" && first === "Library")
	);
};

const trustedDirectory = (
	info: BigIntStats,
	uid: bigint | undefined,
): boolean =>
	info.isDirectory() &&
	(uid === undefined ||
		((info.uid === uid || info.uid === 0n) && (info.mode & 0o022n) === 0n));

// Cargo can link the top-level bin to its hashed artifact in the same profile.
const cargoLinksAccounted = (
	directory: string,
	info: BigIntStats,
	writable: ReadonlySet<string>,
	uid: bigint | undefined,
): boolean => {
	const deps = path.join(directory, "deps");
	const depsInfo = lstatSync(deps, { bigint: true });
	if (!trustedDirectory(depsInfo, uid) || writable.has(directoryId(depsInfo)))
		return false;
	const entries = opendirSync(deps);
	try {
		let accounted = 1n;
		for (let scanned = 0; scanned < 100_000; scanned++) {
			const entry = entries.readSync();
			if (!entry) return false;
			if (!entry.isFile()) continue;
			const link = lstatSync(path.join(deps, entry.name), {
				bigint: true,
				throwIfNoEntry: false,
			});
			if (link?.isFile() && link.dev === info.dev && link.ino === info.ino) {
				accounted += 1n;
				if (accounted === info.nlink) return true;
			}
		}
		return false;
	} finally {
		entries.closeSync();
	}
};

/** Resolve relative to this installation, independent of cwd, PATH and NODE_PATH. */
export function resolveTrustedHelperBinary({
	writableDirs,
	protectedHome,
	overridePath,
}: ResolveHelperBinaryOptions = {}): TrustedHelperBinary | undefined {
	if (!supportedTargets.has(`${process.platform}-${process.arch}`))
		return undefined;
	const standalone = resolveInstallLayout() === "standalone";
	const expectedDigest = normalizeBinarySha256(
		typeof __CODELIA_HELPER_SHA256__ === "undefined"
			? undefined
			: __CODELIA_HELPER_SHA256__,
	);
	if (standalone && expectedDigest === undefined) return undefined;
	// Windows npm installs depend on the package and its directory ACLs. The
	// credential ACL probe is specific to private storage and starts PowerShell;
	// Node/Bun stat cannot perform an equivalent synchronous executable check.
	const posixUid = process.geteuid?.();
	if (process.platform !== "win32" && posixUid === undefined) return undefined;
	const uid = posixUid === undefined ? undefined : BigInt(posixUid);
	const canonical = realpathSync.native ?? realpathSync;
	try {
		const writable = new Set(
			Array.from(writableDirs ?? [], (entry) => {
				if (/^-?\d+:-?\d+$/u.test(entry)) return entry;
				if (!path.isAbsolute(entry))
					throw new Error("Expected an absolute writable directory");
				const info = statSync(entry, { bigint: true });
				if (!info.isDirectory())
					throw new Error("Expected a writable directory");
				return directoryId(info);
			}),
		);
		const home = protectedHome && canonical(protectedHome);
		const trustedAncestors = (directory: string): boolean => {
			const reservedHome = home && isProtectedHomeChild(home, directory);
			for (let current = directory; ; current = path.dirname(current)) {
				const ancestor = lstatSync(current, { bigint: true });
				if (
					!trustedDirectory(ancestor, uid) ||
					(writable.has(directoryId(ancestor)) &&
						!(reservedHome && current === home))
				)
					return false;
				if (path.dirname(current) === current) return true;
			}
		};
		const verify = (
			file: string,
			options: { cargo?: true; sha256?: string } = {},
		): TrustedHelperBinary | undefined => {
			try {
				if (!path.isAbsolute(file) || canonical(file) !== file)
					return undefined;
				const info = lstatSync(file, { bigint: true });
				if (
					!info.isFile() ||
					info.size === 0n ||
					(uid !== undefined &&
						((info.uid !== uid && info.uid !== 0n) ||
							(info.mode & 0o6022n) !== 0n ||
							(info.mode & 0o100n) === 0n))
				)
					return undefined;
				const directory = path.dirname(file);
				if (!trustedAncestors(directory)) return undefined;
				if (
					info.nlink !== 1n &&
					(!options.cargo ||
						!cargoLinksAccounted(directory, info, writable, uid))
				)
					return undefined;
				const identity = binaryFileIdentity(info);
				if (
					options.sha256 !== undefined &&
					!matchesBinarySha256(file, identity, options.sha256)
				)
					return undefined;
				return { file, identity };
			} catch {
				return undefined;
			}
		};

		if (standalone) {
			const { versionRoot } = resolveStandaloneInstallation();
			return verify(path.join(versionRoot, "libexec", binaryName), {
				sha256: expectedDigest,
			});
		}
		if (overridePath !== undefined) return verify(overridePath);

		const moduleDir = canonical(
			typeof __dirname === "string"
				? __dirname
				: path.dirname(fileURLToPath(import.meta.url)),
		);
		const storage = path.dirname(moduleDir);
		const version = packageVersion(storage, "@codelia/storage", uid);
		if (!version) return undefined;
		if (storage.endsWith(`${path.sep}${path.join("packages", "storage")}`)) {
			const target = path.resolve(storage, "../../crates/helper/target");
			for (const profile of ["release", "debug"]) {
				const helper = verify(path.join(target, profile, binaryName), {
					cargo: true,
				});
				if (helper) return helper;
			}
		}

		const name = `@codelia/tui-${process.platform}-${process.arch}`;
		for (let current = storage; ; current = path.dirname(current)) {
			const candidate = path.join(current, "node_modules", name);
			try {
				// Package manager symlinks may point at a shared installation store.
				const root = canonical(candidate);
				if (
					(root === candidate || trustedAncestors(path.dirname(candidate))) &&
					packageVersion(root, name, uid) === version
				) {
					const helper = verify(path.join(root, "bin", binaryName));
					if (helper)
						return root === candidate
							? helper
							: {
									...helper,
									candidate: path.join(candidate, "bin", binaryName),
								};
				}
			} catch (error) {
				// A dependency may be hoisted to a higher node_modules directory.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					return undefined;
			}
			if (path.dirname(current) === current) return undefined;
		}
	} catch {
		return undefined;
	}
}
