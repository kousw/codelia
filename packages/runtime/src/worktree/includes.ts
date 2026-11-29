import {
	closeSync,
	constants,
	createWriteStream,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	type Stats,
	unlinkSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { StoragePaths } from "@codelia/core";
import { resolveStoragePaths } from "@codelia/storage";
import type { ResolvedWorktreeConfig } from "../config";
import {
	homeDotDirectory,
	isHomeWriteReserved,
} from "../permissions/home-dot-paths";
import {
	comparableResourceName,
	resourceContainsPath,
} from "../permissions/resource-paths";
import { resolveWorkspaceProtectedPaths } from "../permissions/runtime-resource-policy";
import {
	runtimeAuthorityAliasPaths,
	runtimeProtectedCredentialPaths,
	runtimeReadOnlyPaths,
} from "../permissions/shell-backend";
import { runWorktreeGit, scanWorktreeGit, WorktreeError } from "./git";
import { inspectWorktreeLinkage } from "./identity";

const missing = (error: unknown) =>
	(error as NodeJS.ErrnoException).code === "ENOENT";
const lstatIfPresent = (name: string) =>
	fs.lstat(name).catch((error: unknown) => {
		if (!missing(error)) throw error;
		return undefined;
	});

function partsOf(filename: string): string[] {
	const parts = filename.split("/");
	for (const part of parts) {
		const name = comparableResourceName(part);
		if (
			!name ||
			/[\\:\0]/.test(part) ||
			[".", "..", ".git", ".codelia"].includes(name)
		)
			return [];
	}
	return parts;
}

function directory(
	root: string,
	parts: string[],
	create: boolean | "allow-missing" = false,
): string | undefined {
	if (
		!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
		realpathSync(root) !== root
	)
		return;
	let current = root;
	for (const part of parts) {
		current = path.join(current, part);
		let info = lstatSync(current, { throwIfNoEntry: false });
		if (!info && create === "allow-missing") return path.join(root, ...parts);
		if (!info && create === true) {
			try {
				mkdirSync(current, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			info = lstatSync(current, { throwIfNoEntry: false });
		}
		if (!info?.isDirectory() || realpathSync(current) !== current) return;
	}
	return current;
}

async function openRegular(
	file: string,
): Promise<{ handle: FileHandle; info: Stats } | undefined> {
	const info = await lstatIfPresent(file);
	if (!info?.isFile() || info.nlink !== 1) return;
	const handle = await fs.open(
		file,
		constants.O_RDONLY |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0),
	);
	try {
		const opened = await handle.stat();
		if (opened.isFile() && opened.nlink === 1 && sameInode(opened, info))
			return { handle, info: opened };
	} catch (error) {
		await handle.close();
		throw error;
	}
	await handle.close();
	return undefined;
}

async function readPatterns(
	parent: string,
	blocked: (file: string) => boolean,
): Promise<string[]> {
	const file = path.join(parent, ".worktreeinclude");
	if (blocked(file)) return [];
	const entry = await openRegular(file);
	if (!entry) return [];
	try {
		if (entry.info.size > 128 * 1024)
			throw new WorktreeError("worktree_include_too_large");
		return (await entry.handle.readFile("utf8"))
			.split(/\r?\n/)
			.filter(
				(line) => line.trim() && !line.startsWith("#") && !line.includes("\0"),
			);
	} finally {
		await entry.handle.close();
	}
}

function protectedByIndex(
	filename: string,
	tracked: Set<string>,
	trackedDirs: Set<string>,
): boolean {
	const parts = filename.split("/");
	if (trackedDirs.has(comparableResourceName(filename))) return true;
	return parts.some((_, index) =>
		tracked.has(comparableResourceName(parts.slice(0, index + 1).join("/"))),
	);
}

function sameInode(left: Stats, right?: Stats): boolean {
	return left.dev === right?.dev && left.ino === right.ino;
}

async function copyExclusive(
	source: string,
	name: string,
	root: string,
	parts: string[],
	signal?: AbortSignal,
): Promise<
	"source_unavailable" | "unsafe_destination" | "destination_exists" | undefined
> {
	const entry = await openRegular(source);
	if (!entry) return "source_unavailable";
	try {
		if (
			realpathSync(path.dirname(source)) !== path.dirname(source) ||
			!sameInode(entry.info, lstatSync(source, { throwIfNoEntry: false }))
		)
			return "source_unavailable";
		const parent = directory(root, parts, true);
		if (!parent) return "unsafe_destination";
		const originalParent = lstatSync(parent);
		const target = path.join(parent, name);
		let descriptor: number | undefined;
		try {
			descriptor = openSync(
				target,
				constants.O_WRONLY |
					constants.O_CREAT |
					constants.O_EXCL |
					(constants.O_NOFOLLOW ?? 0),
				0o600,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST")
				return "destination_exists";
			throw error;
		}
		let created: Stats | undefined;
		try {
			created = fstatSync(descriptor);
			if (
				!created.isFile() ||
				created.nlink !== 1 ||
				directory(root, parts) !== parent ||
				!sameInode(originalParent, lstatSync(parent)) ||
				!sameInode(created, lstatSync(target, { throwIfNoEntry: false }))
			)
				throw new WorktreeError("worktree_include_path_changed");
			const input = entry.handle.createReadStream({ autoClose: false });
			const output = createWriteStream(target, { fd: descriptor });
			descriptor = undefined; // The stream closes its descriptor on completion or error.
			await pipeline(input, output, { signal });
		} catch (error) {
			try {
				// A replacement at the same name belongs to somebody else.
				if (
					created &&
					directory(root, parts) === parent &&
					sameInode(originalParent, lstatSync(parent)) &&
					sameInode(created, lstatSync(target, { throwIfNoEntry: false }))
				)
					unlinkSync(target);
			} catch {
				// A concurrent rename can make cleanup impossible. Keep the write failure.
			}
			throw error;
		} finally {
			if (descriptor !== undefined) closeSync(descriptor);
		}
	} finally {
		await entry.handle.close();
	}
}

async function checkIgnored(
	root: string,
	files: readonly string[],
	worktreesDir: string,
): Promise<string[]> {
	const { stdout } = await runWorktreeGit(
		root,
		["check-ignore", "-z", "--stdin"],
		[1],
		[],
		{
			stdin: `${files.join("\0")}\0`,
			excludedDirectories: [worktreesDir],
		},
	);
	return stdout.split("\0").filter(Boolean);
}

async function* ignoredMatches(
	parent: string,
	patterns: readonly string[],
	worktreesDir: string,
	signal?: AbortSignal,
) {
	const matching = scanWorktreeGit(
		parent,
		[
			"ls-files",
			"--others",
			"--ignored",
			"-z",
			...patterns.map((pattern) => `--exclude=${pattern}`),
		],
		[worktreesDir],
	);
	let batch: string[] = [];
	for await (const file of matching) {
		signal?.throwIfAborted();
		if (!partsOf(file).length) continue;
		batch.push(file);
		if (batch.length < 128) continue;
		const ignored = await checkIgnored(parent, batch, worktreesDir);
		if (ignored.length) yield ignored;
		batch = [];
	}
	if (batch.length) {
		const ignored = await checkIgnored(parent, batch, worktreesDir);
		if (ignored.length) yield ignored;
	}
}

export async function copyWorktreeIncludes({
	parentRoot,
	worktreeRoot,
	config,
	storage = resolveStoragePaths(),
	hostProtectedPaths,
	signal,
}: {
	parentRoot: string;
	worktreeRoot: string;
	config: ResolvedWorktreeConfig;
	storage?: StoragePaths;
	hostProtectedPaths?: readonly string[];
	signal?: AbortSignal;
}): Promise<{
	copied: string[];
	skipped: { path: string; reason: string }[];
}> {
	const copied: string[] = [];
	const skipped: { path: string; reason: string }[] = [];
	signal?.throwIfAborted();
	if (!config.use_worktreeinclude && !config.include_files?.length)
		return { copied, skipped };
	const parent = await fs.realpath(parentRoot);
	const root = await fs.realpath(worktreeRoot);
	const linkage = inspectWorktreeLinkage(worktreeRoot, storage);
	if (linkage.verifiedParentRoot !== parent)
		throw new WorktreeError("unmanaged_worktree");
	const protectedPaths = [
		...(await resolveWorkspaceProtectedPaths(root, {
			storage,
			hostProtectedPaths,
		})),
		...runtimeProtectedCredentialPaths(storage, { prepare: false }),
		...runtimeAuthorityAliasPaths(storage),
		...runtimeReadOnlyPaths(storage),
	];
	const worktreesDir = path.dirname(path.dirname(root));
	const home = homeDotDirectory([parent]);
	const blocked = (file: string) =>
		protectedPaths.some((rule) => resourceContainsPath(rule, file)) ||
		Boolean(
			home &&
				resourceContainsPath(parent, file) &&
				isHomeWriteReserved(home, file),
		);
	const patterns = [
		...(config.use_worktreeinclude ? await readPatterns(parent, blocked) : []),
		...(config.include_files ?? []),
	];
	if (!patterns.length) return { copied, skipped };

	const tracked = new Set<string>();
	for await (const file of scanWorktreeGit(
		root,
		["ls-files", "--cached", "-z"],
		[worktreesDir],
	)) {
		signal?.throwIfAborted();
		tracked.add(comparableResourceName(file));
	}
	const trackedDirs = new Set<string>();
	for (const file of tracked) {
		const parts = file.split("/");
		for (let index = 1; index < parts.length; index++)
			trackedDirs.add(parts.slice(0, index).join("/"));
	}
	for await (const batch of ignoredMatches(
		parent,
		patterns,
		worktreesDir,
		signal,
	)) {
		signal?.throwIfAborted();
		const candidates: {
			file: string;
			name: string;
			parts: string[];
			source: string;
		}[] = [];
		for (const file of batch) {
			signal?.throwIfAborted();
			if (protectedByIndex(file, tracked, trackedDirs)) {
				skipped.push({ path: file, reason: "tracked_destination" });
				continue;
			}
			const parts = partsOf(file);
			const name = parts.pop();
			if (!name) continue;
			const source = path.join(parent, ...parts, name);
			const target = path.join(root, ...parts, name);
			if (
				blocked(source) ||
				blocked(target) ||
				resourceContainsPath(worktreesDir, source)
			) {
				skipped.push({ path: file, reason: "protected_path" });
				continue;
			}
			if (!directory(parent, parts)) {
				skipped.push({ path: file, reason: "source_unavailable" });
				continue;
			}
			if (!directory(root, parts, "allow-missing")) {
				skipped.push({ path: file, reason: "unsafe_destination" });
				continue;
			}
			candidates.push({ file, name, parts, source });
		}
		if (!candidates.length) continue;
		const destinationIgnored = new Set(
			await checkIgnored(
				root,
				candidates.map(({ file }) => file),
				worktreesDir,
			),
		);
		for (const { file, name, parts, source } of candidates) {
			signal?.throwIfAborted();
			if (!destinationIgnored.has(file)) {
				skipped.push({ path: file, reason: "not_ignored_in_destination" });
				continue;
			}
			if (
				inspectWorktreeLinkage(worktreeRoot, storage).revision !==
				linkage.revision
			)
				throw new WorktreeError("worktree_include_path_changed");
			const reason = await copyExclusive(source, name, root, parts, signal);
			if (reason) skipped.push({ path: file, reason });
			else copied.push(file);
		}
	}
	signal?.throwIfAborted();
	return { copied, skipped };
}
