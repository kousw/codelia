import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import {
	resolveStoragePaths,
	verifyOwnedAncestorsSync,
} from "@codelia/storage";
import { isWithin } from "../utils/paths";
import {
	hasStandardGitConfig,
	hasStandardPrimaryGitConfig,
	readCoreWorktree,
	readGitMetadata,
	resolveGitPath,
} from "./git-config";

export const deriveRepoKey = (canonicalCommonDir: string): string => {
	const leaf = path.basename(canonicalCommonDir);
	const repo =
		leaf === ".git"
			? path.basename(path.dirname(canonicalCommonDir))
			: leaf.replace(/\.git$/i, "");
	const slug = repo.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 64) || "repo";
	return `${slug}-${createHash("sha256").update(canonicalCommonDir).digest("hex").slice(0, 12)}`;
};

function canonicalLocation(target: string): string {
	try {
		return realpathSync(target);
	} catch (error) {
		const parent = path.dirname(target);
		if (
			(error as NodeJS.ErrnoException).code !== "ENOENT" ||
			parent === target ||
			lstatSync(target, { throwIfNoEntry: false })
		)
			throw error;
		return path.join(canonicalLocation(parent), path.basename(target));
	}
}

function requireOwnedDirectory(directory: string): void {
	const info = lstatSync(directory);
	const uid = process.geteuid?.();
	if (
		!info.isDirectory() ||
		(uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0))
	)
		throw new Error("unsafe_worktree_container");
	if (uid !== undefined) verifyOwnedAncestorsSync(directory, uid);
}

export function disjointWorktreesDir(
	storage: StoragePaths,
): string | undefined {
	const configured = path.resolve(storage.worktreesDir);
	const base = canonicalLocation(configured);
	if (base === realpathSync(os.tmpdir())) return undefined;
	if (lstatSync(configured, { throwIfNoEntry: false })) {
		try {
			requireOwnedDirectory(configured);
			requireOwnedDirectory(base);
		} catch {
			return undefined;
		}
	}
	const authorities = [
		storage.root,
		storage.configDir,
		storage.cacheDir,
		storage.credentialsDir,
	];
	if (
		authorities.some((entry) => {
			const canonical = canonicalLocation(path.resolve(entry));
			return isWithin(canonical, base) || isWithin(base, canonical);
		})
	)
		return undefined;
	return base;
}

function managedPath(
	worktreePath: string,
	worktreesDir: string,
): string | undefined {
	if (
		worktreePath
			.split(/[\\/]/)
			.some((component) => component === "." || component === "..")
	)
		return undefined;
	const configured = path.resolve(worktreesDir);
	const base = realpathSync(configured);
	if (base === realpathSync(os.tmpdir())) return;
	requireOwnedDirectory(configured);
	requireOwnedDirectory(base);
	const absolute = path.resolve(worktreePath);
	const relative = path.relative(
		isWithin(configured, absolute) ? configured : base,
		absolute,
	);
	const parts = relative.split(path.sep);
	if (!isWithin(base, path.resolve(base, relative)) || parts.length !== 2)
		return undefined;

	const container = path.join(base, parts[0]);
	const checkout = path.join(container, parts[1]);
	requireOwnedDirectory(container);
	if (
		!lstatSync(checkout, { throwIfNoEntry: false })?.isDirectory() ||
		realpathSync(absolute) !== checkout
	)
		return undefined;
	return checkout;
}

export function isManagedWorktreePath(
	worktreePath: string,
	worktreesDir = resolveStoragePaths().worktreesDir,
): boolean {
	try {
		return managedPath(worktreePath, worktreesDir) !== undefined;
	} catch {
		return false;
	}
}

const pointer = (
	file: string,
	prefix: string,
	follow = false,
): string | undefined => {
	const target =
		follow && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
			? realpathSync(file)
			: file;
	const text = readGitMetadata(target, 16 * 1024)?.replace(/[\r\n]+$/, "");
	if (!text?.startsWith(prefix) || /\0/.test(text)) return;
	const value = text.slice(prefix.length);
	return value ? resolveGitPath(path.dirname(file), value) : undefined;
};

/** Accept orphan state only if its original checkout location still belongs to this repository. */
export function isManagedWorktreeLocation(
	target: string,
	base: string,
	repoKey: string,
): boolean {
	const container = path.join(base, repoKey);
	try {
		return (
			path.dirname(target) === container &&
			/^[a-z0-9_][a-z0-9_-]{0,63}-[a-f0-9]{16}$/.test(path.basename(target)) &&
			canonicalLocation(target) === target
		);
	} catch {
		return false;
	}
}

/** Find the nearest physically enclosing checkout with verified managed Git linkage. */
export function findVerifiedManagedCheckoutRoot(
	cwd: string,
	storage = resolveStoragePaths(),
): string | undefined {
	for (let root = realpathSync(cwd); ; root = path.dirname(root)) {
		if (inspectWorktreeLinkage(root, storage).verifiedParentRoot) return root;
		if (path.dirname(root) === root) return;
	}
}

export type WorktreeLinkage = Readonly<{
	candidateParentRoot?: string;
	restrictiveCandidateRoots?: readonly string[];
	checkoutRoot?: string;
	verifiedParentRoot?: string;
	commonDir?: string;
	gitDir?: string;
	revision?: string;
}>;

/** Filesystem inspection only. A candidate can tighten policy, even when verification fails. */
export function inspectWorktreeLinkage(
	workspaceRoot: string,
	storage = resolveStoragePaths(),
): WorktreeLinkage {
	const nearest = inspectNearestWorktreeLinkage(workspaceRoot, storage);
	const { checkoutRoot, commonDir } = nearest;
	if (!checkoutRoot || commonDir !== path.join(checkoutRoot, ".git"))
		return nearest;

	const restrictiveCandidateRoots = new Set<string>();
	for (let root = checkoutRoot; path.dirname(root) !== root; ) {
		root = path.dirname(root);
		try {
			if (!lstatSync(path.join(root, ".git"), { throwIfNoEntry: false }))
				continue;
			const enclosing = inspectNearestWorktreeLinkage(root, storage);
			restrictiveCandidateRoots.add(root);
			if (enclosing.candidateParentRoot)
				restrictiveCandidateRoots.add(enclosing.candidateParentRoot);
		} catch {
			// An unreadable ancestor marker cannot supply repository identity.
			restrictiveCandidateRoots.add(root);
		}
	}
	return restrictiveCandidateRoots.size
		? { ...nearest, restrictiveCandidateRoots: [...restrictiveCandidateRoots] }
		: nearest;
}

function inspectNearestWorktreeLinkage(
	workspaceRoot: string,
	storage: StoragePaths,
): WorktreeLinkage {
	let candidate: WorktreeLinkage = {};
	try {
		const workspace = realpathSync(workspaceRoot);
		let root = workspace;
		let marker = path.join(root, ".git");
		for (;;) {
			const entry = lstatSync(marker, { throwIfNoEntry: false });
			if (entry?.isDirectory())
				return { checkoutRoot: root, commonDir: realpathSync(marker) };
			if (entry) break;
			if (root === path.dirname(root)) return candidate;
			root = path.dirname(root);
			marker = path.join(root, ".git");
		}
		let forward = pointer(marker, "gitdir: ", true);
		if (
			!forward &&
			lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()
		) {
			const linkedDirectory = realpathSync(marker);
			if (lstatSync(linkedDirectory).isDirectory()) forward = linkedDirectory;
		}
		if (!forward) return candidate;
		const gitDir = canonicalLocation(forward);
		const commondir = path.join(gitDir, "commondir");
		const adminParent = path.dirname(gitDir);
		const structuralCommon =
			path.basename(adminParent) === "worktrees"
				? path.dirname(adminParent)
				: undefined;
		const commonHint = structuralCommon ?? pointer(commondir, "", true);
		if (!commonHint) {
			if (
				path.basename(gitDir) === ".git" &&
				lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()
			) {
				const parent = path.dirname(gitDir);
				if (parent !== root)
					return { candidateParentRoot: parent, checkoutRoot: root };
			}
			// Git stores submodule gitdirs under the superproject's .git/modules.
			for (
				let dir = gitDir;
				path.dirname(dir) !== dir;
				dir = path.dirname(dir)
			) {
				if (
					path.basename(dir) === "modules" &&
					path.basename(path.dirname(dir)) === ".git"
				) {
					const parent = path.dirname(path.dirname(dir));
					if (parent !== root)
						return { candidateParentRoot: parent, checkoutRoot: root };
				}
			}
			const commonDir = realpathSync(gitDir);
			candidate = { checkoutRoot: root, commonDir };
			const primary = readCoreWorktree(commonDir);
			return {
				checkoutRoot: root,
				commonDir,
				...(primary && primary !== root
					? { candidateParentRoot: primary }
					: {}),
			};
		}
		const commonDir = realpathSync(commonHint);
		candidate = { checkoutRoot: root, commonDir, gitDir };
		const parent = path.dirname(commonDir);
		const primary =
			path.basename(commonDir) === ".git"
				? parent
				: (readCoreWorktree(commonDir) ?? commonDir);
		if (primary === root) return candidate;
		candidate = {
			candidateParentRoot: primary,
			checkoutRoot: root,
			commonDir,
			gitDir,
		};
		const declaredCommon = pointer(commondir, "");
		const liveForward = pointer(marker, "gitdir: ");
		if (workspace !== root) return candidate;
		const base = disjointWorktreesDir(storage);
		const checkout = base && managedPath(workspaceRoot, storage.worktreesDir);
		if (
			!checkout ||
			path.basename(path.dirname(checkout)) !== deriveRepoKey(commonDir) ||
			isWithin(parent, root) ||
			!structuralCommon ||
			!lstatSync(forward, { throwIfNoEntry: false })?.isDirectory() ||
			!liveForward ||
			realpathSync(liveForward) !== gitDir ||
			!declaredCommon ||
			realpathSync(declaredCommon) !== commonDir ||
			path.basename(commonDir) !== ".git" ||
			!lstatSync(path.join(parent, ".git"), {
				throwIfNoEntry: false,
			})?.isDirectory() ||
			realpathSync(path.join(parent, ".git")) !== commonDir
		)
			return candidate;

		const backlink = pointer(path.join(gitDir, "gitdir"), "");
		if (
			!backlink ||
			realpathSync(backlink) !== marker ||
			!hasStandardPrimaryGitConfig(commonDir, parent) ||
			!hasStandardGitConfig(path.join(gitDir, "config.worktree"), gitDir, root)
		)
			return candidate;
		const revision = JSON.stringify([
			root,
			parent,
			gitDir,
			...[root, marker, parent, commonDir, gitDir].map((file) => {
				const { dev, ino } = lstatSync(file, { bigint: true });
				return `${dev}:${ino}`;
			}),
		]);
		return { ...candidate, verifiedParentRoot: parent, revision };
	} catch {
		// Missing, malformed or unreadable metadata cannot confer authority.
		return candidate;
	}
}

/** Candidate checkout roots from Git's registrations. */
export function linkedCheckoutRoots(commonDir: string): string[] {
	const admins = path.join(commonDir, "worktrees");
	if (!lstatSync(admins, { throwIfNoEntry: false })?.isDirectory()) return [];
	const roots = new Set<string>();
	for (const entry of readdirSync(admins, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		try {
			const marker = pointer(path.join(admins, entry.name, "gitdir"), "", true);
			if (!marker || path.basename(marker) !== ".git") continue;
			const root = path.dirname(marker);
			if (lstatSync(marker, { throwIfNoEntry: false }))
				roots.add(realpathSync(root));
		} catch (error) {
			// A registration can be removed while we enumerate the directory.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return [...roots].sort();
}

/** Live Git registrations, independent of whether Codelia manages the checkout. */
export function repositoryCheckoutRoots(
	workspaceRoot: string,
	storage = resolveStoragePaths(),
): Set<string> | undefined {
	const { commonDir, checkoutRoot, candidateParentRoot, gitDir } =
		inspectWorktreeLinkage(workspaceRoot, storage);
	if (!commonDir || !checkoutRoot) return undefined;
	const roots = new Set<string>();
	const primary = gitDir ? candidateParentRoot : checkoutRoot;
	if (primary) {
		const linkage = inspectWorktreeLinkage(primary, storage);
		if (
			linkage.commonDir === commonDir &&
			linkage.checkoutRoot === primary &&
			!linkage.gitDir
		)
			roots.add(primary);
	}
	const admins = path.join(commonDir, "worktrees");
	for (const root of linkedCheckoutRoots(commonDir)) {
		const linkage = inspectWorktreeLinkage(root, storage);
		if (
			linkage.commonDir !== commonDir ||
			linkage.checkoutRoot !== root ||
			!linkage.gitDir ||
			path.dirname(linkage.gitDir) !== admins
		)
			continue;
		const marker = path.join(root, ".git");
		try {
			const forward = pointer(marker, "gitdir: ");
			const backlink = pointer(path.join(linkage.gitDir, "gitdir"), "");
			const declaredCommon = pointer(
				path.join(linkage.gitDir, "commondir"),
				"",
			);
			if (
				forward &&
				backlink &&
				declaredCommon &&
				realpathSync(forward) === linkage.gitDir &&
				realpathSync(backlink) === marker &&
				realpathSync(declaredCommon) === commonDir
			)
				roots.add(root);
		} catch {
			// A registration that changes or becomes unreadable is excluded.
		}
	}
	return roots.has(checkoutRoot) ? roots : undefined;
}
