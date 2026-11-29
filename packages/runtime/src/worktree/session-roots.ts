import { lstatSync } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import {
	deriveRepoKey,
	disjointWorktreesDir,
	inspectWorktreeLinkage,
	isManagedWorktreeLocation,
	repositoryCheckoutRoots,
} from "./identity";

export function repositorySessionMatcher(
	workspaceRoot: string,
	storage: StoragePaths,
): (savedRoot: string) => string | undefined {
	const roots = repositoryCheckoutRoots(workspaceRoot, storage);
	const { commonDir } = inspectWorktreeLinkage(workspaceRoot, storage);
	const repoKey = commonDir && deriveRepoKey(commonDir);
	const base = roots && disjointWorktreesDir(storage);
	const container = base && repoKey && path.join(base, repoKey);
	const matches = new Map<string, string | undefined>();
	return (savedRoot) => {
		if (!roots || !path.isAbsolute(savedRoot)) return;
		const root = path.normalize(savedRoot);
		if (matches.has(root)) return matches.get(root);
		const { checkoutRoot } = inspectWorktreeLinkage(root, storage);
		let match =
			checkoutRoot && roots.has(checkoutRoot) ? checkoutRoot : undefined;
		if (!checkoutRoot && base && repoKey && container) {
			const [uniqueDir] = path.relative(container, root).split(path.sep);
			const candidate = path.join(container, uniqueDir);
			if (uniqueDir && isManagedWorktreeLocation(candidate, base, repoKey)) {
				try {
					if (
						!lstatSync(candidate, { throwIfNoEntry: false }) ||
						(roots.has(candidate) &&
							missingSubdirectoryOf(root, candidate, storage))
					)
						match = candidate;
				} catch {
					// An unreadable checkout cannot establish repository membership.
				}
			}
		}
		matches.set(root, match);
		return match;
	};
}

function missingSubdirectoryOf(
	root: string,
	checkout: string,
	storage: StoragePaths,
): boolean {
	let existing = root;
	while (
		existing !== checkout &&
		!lstatSync(existing, { throwIfNoEntry: false })
	)
		existing = path.dirname(existing);
	// An existing ancestor may belong to a separate nested repository.
	return (
		existing !== root &&
		inspectWorktreeLinkage(existing, storage).checkoutRoot === checkout
	);
}
