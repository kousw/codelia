import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";
import {
	resourceContainsPath,
	traceReservedSymlinkHops,
} from "./resource-paths";

const isMissing = (error: unknown) =>
	(error as NodeJS.ErrnoException).code === "ENOENT";

const metadataPathSize = 16 * 1024;

const readPointer = (filename: string, prefix: string): string => {
	const fd = openSync(
		filename,
		constants.O_RDONLY |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0),
	);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > metadataPathSize)
			throw new Error("invalid_git_metadata_pointer");
		const bytes = Buffer.alloc(metadataPathSize + 1);
		const length = readSync(fd, bytes, 0, bytes.length, 0);
		if (length !== stat.size || length > metadataPathSize)
			throw new Error("invalid_git_metadata_pointer");
		const text = new TextDecoder("utf-8", { fatal: true }).decode(
			bytes.subarray(0, length),
		);
		const value = text.slice(prefix.length).replace(/[\r\n]+$/u, "");
		if (
			!text.startsWith(prefix) ||
			!value ||
			[...value].some((character) => character < " " || character === "\x7f")
		)
			throw new Error("invalid_git_metadata_pointer");
		return value;
	} finally {
		closeSync(fd);
	}
};

const findMarker = (start: string): string | undefined => {
	let directory = start;
	for (;;) {
		const marker = path.join(directory, ".git");
		try {
			lstatSync(marker);
			return marker;
		} catch (error) {
			if (!isMissing(error)) throw error;
		}
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
};

export type GitRepositoryLayout = Readonly<{
	gitDirectory: string;
	commonDirectory: string;
	/** Directory spellings that make the whole Git directory read-only. */
	directoryEntries: readonly string[];
	/**
	 * True only when this repository's `.git` marker lives directly at the
	 * workspace root (not a parent repo or nested cwd pointer) and any `.git`
	 * file pointer is verified bidirectionally via `worktrees/<name>/gitdir`
	 * without symlinks.
	 */
	writable: boolean;
}>;

type GitMetadataPaths = Readonly<{
	readOnlyPaths: readonly string[];
	repositories: readonly GitRepositoryLayout[];
	// Keep an unused marker reserved without requiring a newer shell adapter.
	reservedMarkers: readonly string[];
}>;

const gitObjectStoreConfigPaths = (directory: string): string[] =>
	["alternates", "http-alternates"].map((name) =>
		path.join(directory, "info", name),
	);

const isNonStrictSkippable = (error: unknown): boolean => {
	const code = (error as NodeJS.ErrnoException)?.code ?? "";
	return (
		code === "ENOENT" ||
		code === "ENOTDIR" ||
		code === "ELOOP" ||
		code === "EACCES" ||
		code === "EPERM" ||
		(error instanceof Error && error.message === "reserved_path_unresolved")
	);
};

const addProtectedChain = (
	target: Set<string>,
	entry: string,
	options?: { strict?: boolean },
): void => {
	try {
		traceReservedSymlinkHops(entry, 64, target);
	} catch (error) {
		if (!options?.strict && isNonStrictSkippable(error)) return;
		throw error;
	}
};

const gitHookTargets = (
	common: string,
	options?: { strict?: boolean },
): string[] => {
	const hooksLink = path.join(common, "hooks");
	const targets = new Set<string>();
	// Record symlink hops and destination for `hooks` itself so a symlinked
	// `.git/hooks -> <workspace>/my-hooks` protects both the directory and any
	// regular hook files inside it even when `.git` is read-only.
	const hooksLstat = lstatSync(hooksLink, { throwIfNoEntry: false });
	if (hooksLstat?.isSymbolicLink()) {
		addProtectedChain(targets, hooksLink, options);
	}
	let hooks: string;
	try {
		hooks = realpathSync(hooksLink);
		if (!statSync(hooks).isDirectory()) return [...targets];
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			(!options?.strict && isNonStrictSkippable(error))
		)
			return [...targets];
		throw error;
	}
	let entries: readonly { name: string; isSymbolicLink(): boolean }[];
	try {
		entries = readdirSync(hooks, { withFileTypes: true });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			(!options?.strict && isNonStrictSkippable(error))
		)
			return [...targets];
		throw error;
	}
	for (const entry of entries) {
		if (!entry.isSymbolicLink()) continue;
		const filename = path.join(hooks, entry.name);
		addProtectedChain(targets, filename, options);
	}
	return [...targets];
};

/**
 * Resolve only the Git layout of the selected working directories. Reading a
 * pointer never establishes authority over its target.
 */
const discoverGitMetadata = (
	directories: readonly string[],
): GitMetadataPaths => {
	const readOnlyPaths = new Set<string>();
	const repositories: GitRepositoryLayout[] = [];
	const reservedMarkers = new Set<string>();
	const recordExternalTargets = (
		commonDirectory: string,
		gitDirectory: string,
	) => {
		for (const configEntry of [
			path.join(commonDirectory, "config"),
			path.join(commonDirectory, "config.worktree"),
			path.join(gitDirectory, "config.worktree"),
		]) {
			if (lstatSync(configEntry, { throwIfNoEntry: false })?.isSymbolicLink()) {
				addProtectedChain(readOnlyPaths, configEntry);
			}
		}
		for (const target of gitHookTargets(commonDirectory)) {
			readOnlyPaths.add(target);
		}
	};
	const addDirectory = (location: string): string => {
		const actual = realpathSync(location);
		if (!statSync(actual).isDirectory())
			throw new Error("invalid_git_metadata_directory");
		readOnlyPaths.add(location);
		readOnlyPaths.add(actual);
		return actual;
	};
	const rootDirectory = directories[0];
	const verifyLinkedWorktree = (
		gitDirectory: string,
		commonDirectory: string,
		actualMarker: string,
	): boolean => {
		try {
			if (gitDirectory === commonDirectory) return false;
			if (
				path.dirname(gitDirectory) !== path.join(commonDirectory, "worktrees")
			)
				return false;
			const backPointer = readPointer(path.join(gitDirectory, "gitdir"), "");
			const resolvedBack = path.resolve(gitDirectory, backPointer);
			const backStat = lstatSync(resolvedBack);
			if (backStat.isSymbolicLink() || !backStat.isFile()) return false;
			return (
				realpathSync(path.dirname(resolvedBack)) ===
					path.dirname(actualMarker) &&
				realpathSync(resolvedBack) === actualMarker
			);
		} catch {
			return false;
		}
	};
	for (const directory of new Set(directories)) {
		const fromRoot = directory === rootDirectory;
		const marker = findMarker(directory);
		const localMarker = path.join(directory, ".git");
		if (marker !== localMarker) reservedMarkers.add(localMarker);
		if (!marker) continue;
		if (readOnlyPaths.has(marker)) continue;
		const isWorkspaceRootRepo = fromRoot && marker === localMarker;
		const markerLstat = lstatSync(marker);
		const actualMarker = realpathSync(marker);
		readOnlyPaths.add(marker);
		readOnlyPaths.add(actualMarker);
		const markerInfo = statSync(actualMarker);
		const directoryEntries: string[] = [];
		let gitDirectory: string;
		if (markerInfo.isDirectory()) {
			gitDirectory = actualMarker;
			directoryEntries.push(marker, actualMarker);
		} else {
			const location = path.resolve(
				path.dirname(marker),
				readPointer(actualMarker, "gitdir: "),
			);
			gitDirectory = addDirectory(location);
			directoryEntries.push(location, gitDirectory);
		}
		if (!statSync(path.join(gitDirectory, "HEAD")).isFile())
			throw new Error("invalid_git_metadata_directory");
		const commonPointer = path.join(gitDirectory, "commondir");
		let common: string;
		try {
			common = realpathSync(commonPointer);
		} catch (error) {
			if (!isMissing(error)) throw error;
			recordExternalTargets(gitDirectory, gitDirectory);
			repositories.push({
				gitDirectory,
				commonDirectory: gitDirectory,
				directoryEntries,
				writable:
					isWorkspaceRootRepo &&
					markerLstat.isDirectory() &&
					!markerLstat.isSymbolicLink(),
			});
			continue;
		}
		readOnlyPaths.add(commonPointer);
		readOnlyPaths.add(common);
		const commonLocation = path.resolve(gitDirectory, readPointer(common, ""));
		const commonDirectory = addDirectory(commonLocation);
		directoryEntries.push(commonLocation, commonDirectory);
		if (!statSync(path.join(commonDirectory, "objects")).isDirectory())
			throw new Error("invalid_git_common_directory");
		recordExternalTargets(commonDirectory, gitDirectory);
		repositories.push({
			gitDirectory,
			commonDirectory,
			directoryEntries,
			writable:
				isWorkspaceRootRepo &&
				markerLstat.isFile() &&
				!markerLstat.isSymbolicLink() &&
				verifyLinkedWorktree(gitDirectory, commonDirectory, actualMarker),
		});
	}
	return Object.freeze({
		readOnlyPaths: Object.freeze([...readOnlyPaths].sort()),
		repositories: Object.freeze(repositories),
		reservedMarkers: Object.freeze([...reservedMarkers].sort()),
	});
};

export const gitMetadataPaths = (
	...directories: string[]
): GitMetadataPaths => {
	try {
		return discoverGitMetadata(directories);
	} catch (cause) {
		throw new Error("git_metadata_unavailable", { cause });
	}
};

/**
 * Ordinary local Git writes for a confined development shell. The Git and
 * common directories become writable, while entries that can redirect Git or
 * run code in a later unconfined Git command stay read-only, including ones
 * that do not exist yet.
 */
export type GitWriteScope = Readonly<{
	writeRoots: readonly string[];
	readOnlyPaths: readonly string[];
	/** Directory spellings that no longer need to be read-only. */
	releasedPaths: readonly string[];
}>;

export const gitWriteScope = (
	repositories: readonly GitRepositoryLayout[],
): GitWriteScope => {
	const writeRoots = new Set<string>();
	const readOnly = new Set<string>();
	const released = new Set<string>();
	for (const {
		gitDirectory,
		commonDirectory,
		directoryEntries,
		writable,
	} of repositories) {
		if (!writable) continue;
		const repoReadOnly = new Set<string>();
		const addProtected = (entry: string) => {
			addProtectedChain(repoReadOnly, entry, { strict: true });
		};
		try {
			const objectsDirectory = path.join(commonDirectory, "objects");
			const objectsInfo = path.join(objectsDirectory, "info");
			for (const entry of [
				path.join(commonDirectory, "config"),
				path.join(commonDirectory, "config.worktree"),
				path.join(gitDirectory, "config.worktree"),
				path.join(commonDirectory, "hooks"),
				path.join(commonDirectory, "commondir"),
				path.join(gitDirectory, "commondir"),
				path.join(gitDirectory, "gitdir"),
				...gitObjectStoreConfigPaths(objectsDirectory),
				path.join(commonDirectory, "remotes"),
				path.join(commonDirectory, "branches"),
				path.join(commonDirectory, "modules"),
				// Rebase/sequencer todo files can contain `exec <cmd>` lines that
				// execute during a later unconfined `git rebase --continue`.
				path.join(commonDirectory, "rebase-merge"),
				path.join(commonDirectory, "rebase-apply"),
				path.join(commonDirectory, "sequencer"),
				path.join(gitDirectory, "rebase-merge"),
				path.join(gitDirectory, "rebase-apply"),
				path.join(gitDirectory, "sequencer"),
			])
				addProtected(entry);
			if (lstatSync(objectsInfo, { throwIfNoEntry: false })?.isSymbolicLink()) {
				const hops = traceReservedSymlinkHops(objectsInfo);
				for (const hop of hops) repoReadOnly.add(hop);
				const targetInfo = hops[hops.length - 1] ?? objectsInfo;
				addProtected(path.join(targetInfo, "alternates"));
				addProtected(path.join(targetInfo, "http-alternates"));
			}
			for (const target of gitHookTargets(commonDirectory, { strict: true })) {
				repoReadOnly.add(target);
			}
			const worktrees = path.join(commonDirectory, "worktrees");
			if (lstatSync(worktrees, { throwIfNoEntry: false })?.isDirectory()) {
				for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
					if (!entry.isDirectory()) continue;
					const siblingDir = path.join(worktrees, entry.name);
					for (const name of [
						"gitdir",
						"commondir",
						"config.worktree",
						"rebase-merge",
						"rebase-apply",
						"sequencer",
					])
						addProtected(path.join(siblingDir, name));
				}
			}
			writeRoots.add(gitDirectory);
			writeRoots.add(commonDirectory);
			for (const entry of directoryEntries) released.add(entry);
			for (const entry of repoReadOnly) readOnly.add(entry);
		} catch {
			// Fail closed for this repository: keep its entire Git directory
			// read-only (never releasing directoryEntries), while preserving only
			// external symlink hops/targets outside `.git` already discovered above.
			for (const entry of repoReadOnly) {
				if (
					!resourceContainsPath(gitDirectory, entry) &&
					!resourceContainsPath(commonDirectory, entry)
				) {
					readOnly.add(entry);
				}
			}
		}
	}
	return Object.freeze({
		writeRoots: Object.freeze([...writeRoots].sort()),
		readOnlyPaths: Object.freeze([...readOnly].sort()),
		releasedPaths: Object.freeze([...released].sort()),
	});
};
