import { realpathSync } from "node:fs";
import { resolveStoragePaths } from "@codelia/storage";
import type { RuntimeState } from "../runtime-state";
import type { ChildWorkspaceBinding } from "../subagents/contracts";
import { inspectWorktreeLinkage } from "../worktree/identity";
import { shellPolicySnapshot, shellPolicyVersion } from "./policy-index";
import {
	policyFileRevision,
	runtimeResourcePolicy,
} from "./runtime-resource-policy";
import { directoryIdentity } from "./shell-backend";

export type VerifyWorktreeLease = (
	owner: string,
	lease: ChildWorkspaceBinding,
) => boolean;

export function childWorkspaceIdentityCurrent(
	lease: ChildWorkspaceBinding,
): boolean {
	try {
		return (
			realpathSync(lease.canonicalRoot) === lease.canonicalRoot &&
			directoryIdentity(lease.canonicalRoot) === lease.rootIdentity
		);
	} catch {
		return false;
	}
}

/** Bind delegated access to the launch identity and the current owning policies. */
export function bindChildWorkspace(
	state: RuntimeState,
	owner: string,
	lease: ChildWorkspaceBinding | undefined,
	verifyWorktreeLease?: VerifyWorktreeLease,
) {
	const parentRoot = state.runtimeSandboxRoot;
	if (!parentRoot || !owner || state.sessionId !== owner)
		throw new Error("owner_mismatch");
	if (!lease || !childWorkspaceIdentityCurrent(lease))
		throw new Error("unverified_child_workspace");

	const root = lease.canonicalRoot;
	const isolated = lease.mode === "worktree";
	const readLinkage = () => {
		const parent = inspectWorktreeLinkage(parentRoot);
		const primary = parent.verifiedParentRoot ?? parent.checkoutRoot;
		const child = inspectWorktreeLinkage(root);
		if (
			root === parentRoot ||
			parent.checkoutRoot !== parentRoot ||
			(parent.gitDir && !parent.verifiedParentRoot) ||
			!child.verifiedParentRoot ||
			child.verifiedParentRoot !== primary ||
			child.commonDir !== parent.commonDir
		)
			throw new Error("unverified_child_workspace");
		return {
			primary: child.verifiedParentRoot,
			parent: parent.revision,
			child: child.revision,
		};
	};
	if (isolated ? !verifyWorktreeLease?.(owner, lease) : root !== parentRoot)
		throw new Error("unverified_child_workspace");
	const linkage = isolated ? readLinkage() : undefined;

	const environment = state.effectiveEnvironment;
	const connection = state.approvalConnectionGeneration;
	const hostRevision = environment.adapters.approvalPolicyRevision?.();
	const projectsFile =
		environment.sourcePreset === "tui-local"
			? resolveStoragePaths().projectsFile
			: undefined;
	const resourcesVersion = projectsFile && policyFileRevision(projectsFile);
	const roots = [
		...new Set(linkage ? [parentRoot, linkage.primary, root] : [root]),
	];
	const bindings = roots.map((path) => ({
		path,
		identity: directoryIdentity(path),
		version: shellPolicyVersion(state, path),
	}));
	return {
		root,
		parentRoot,
		isolated,
		current: () => {
			try {
				return (
					state.sessionId === owner &&
					state.runtimeSandboxRoot === parentRoot &&
					state.effectiveEnvironment === environment &&
					state.approvalConnectionGeneration === connection &&
					environment.adapters.approvalPolicyRevision?.() === hostRevision &&
					(!projectsFile ||
						policyFileRevision(projectsFile) === resourcesVersion) &&
					childWorkspaceIdentityCurrent(lease) &&
					(!linkage ||
						(verifyWorktreeLease?.(owner, lease) === true &&
							JSON.stringify(readLinkage()) === JSON.stringify(linkage))) &&
					bindings.every(
						({ path, identity, version }) =>
							realpathSync(path) === path &&
							directoryIdentity(path) === identity &&
							shellPolicyVersion(state, path) === version,
					)
				);
			} catch {
				return false;
			}
		},
		policy: async () => {
			const policies = await Promise.all(
				bindings.map(({ path, version }) =>
					shellPolicySnapshot(state, path, version),
				),
			);
			const target = policies[policies.length - 1];
			return {
				...target,
				deny: policies.flatMap((policy) => policy.deny ?? []),
			};
		},
		resources: async () => {
			const policies = await Promise.all(
				roots.map((path) =>
					runtimeResourcePolicy(
						state,
						path,
						linkage && path === root && parentRoot !== linkage.primary
							? parentRoot
							: undefined,
					),
				),
			);
			return {
				protectedPaths: [
					...new Set(policies.flatMap((policy) => policy.protectedPaths)),
				],
				hostProtectedPaths: [
					...new Set(policies.flatMap((policy) => policy.hostProtectedPaths)),
				],
				readOnlyPaths: [
					...new Set(policies.flatMap((policy) => policy.readOnlyPaths)),
				],
			};
		},
	};
}
