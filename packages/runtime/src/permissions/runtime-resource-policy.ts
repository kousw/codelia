import { statSync } from "node:fs";
import path from "node:path";
import type { StoragePaths } from "@codelia/core";
import { ProjectsPolicyStore, resolveStoragePaths } from "@codelia/storage";
import type { RuntimeState } from "../runtime-state";
import { SandboxContext } from "../sandbox/context";
import {
	inspectWorktreeLinkage,
	linkedCheckoutRoots,
} from "../worktree/identity";
import { resourceContainsPath } from "./resource-paths";
import { canonicalPolicyPaths, resolvePolicyPath } from "./shell-backend";

type RuntimeResourcePolicy = Readonly<{
	protectedPaths: readonly string[];
	hostProtectedPaths: readonly string[];
	readOnlyPaths: readonly string[];
}>;

function workspaceTopology(
	workspace: string,
	storage: StoragePaths,
	delegatingRoot?: string,
) {
	const root = resolvePolicyPath(workspace);
	const linkage = inspectWorktreeLinkage(workspace, storage);
	const { candidateParentRoot, checkoutRoot, commonDir } = linkage;
	const candidateWorkspaces = [
		...new Set(
			[
				candidateParentRoot,
				checkoutRoot,
				...(linkage.restrictiveCandidateRoots ?? []),
				delegatingRoot,
			].filter((candidate): candidate is string =>
				Boolean(candidate && candidate !== root),
			),
		),
	];
	const projections = new Map<string, Set<string>>();
	const addProjection = (source: string, targets: Iterable<string>) => {
		const existing = projections.get(source) ?? new Set<string>();
		for (const target of targets) if (target !== source) existing.add(target);
		if (existing.size) projections.set(source, existing);
	};
	const primary = candidateParentRoot ?? checkoutRoot;
	if (primary && commonDir)
		addProjection(primary, linkedCheckoutRoots(commonDir));
	if (candidateParentRoot && checkoutRoot)
		addProjection(candidateParentRoot, [checkoutRoot]);
	for (const candidate of linkage.restrictiveCandidateRoots ?? []) {
		const enclosing = inspectWorktreeLinkage(candidate, storage);
		if (enclosing.candidateParentRoot && enclosing.checkoutRoot)
			addProjection(enclosing.candidateParentRoot, [enclosing.checkoutRoot]);
		if (
			enclosing.commonDir &&
			enclosing.checkoutRoot === candidate &&
			!enclosing.candidateParentRoot
		)
			addProjection(candidate, linkedCheckoutRoots(enclosing.commonDir));
	}
	if (delegatingRoot) addProjection(delegatingRoot, [root]);
	return { root, candidateWorkspaces, projections, revision: linkage.revision };
}

type WorkspaceTopology = ReturnType<typeof workspaceTopology>;

async function loadProtectedRules(
	{ root, candidateWorkspaces }: WorkspaceTopology,
	storage: StoragePaths,
	hostProtectedPaths: readonly string[],
	readLocalPolicy: boolean,
): Promise<readonly string[]> {
	const local = readLocalPolicy
		? await new ProjectsPolicyStore(storage).loadUserOwned(root, {
				strict: true,
				candidateWorkspaces,
			})
		: null;
	return [
		...(local?.default?.protected_paths ?? []),
		...hostProtectedPaths,
		...[root, ...candidateWorkspaces].flatMap(
			(candidate) => local?.projects?.[candidate]?.protected_paths ?? [],
		),
	];
}

function projectProtectedRules(
	configuredRules: readonly string[],
	{ projections }: WorkspaceTopology,
): readonly string[] {
	const rules = canonicalPolicyPaths(configuredRules);
	const projected: string[] = [];
	for (const [source, targets] of projections) {
		const depth = source
			.slice(path.parse(source).root.length)
			.split(path.sep)
			.filter(Boolean).length;
		for (const rule of rules) {
			if (resourceContainsPath(source, rule)) {
				const relative = rule
					.slice(path.parse(rule).root.length)
					.split(path.sep)
					.slice(depth);
				for (const target of targets)
					projected.push(path.join(target, ...relative));
			} else if (resourceContainsPath(rule, source)) {
				projected.push(...targets);
			}
		}
	}
	return canonicalPolicyPaths([...rules, ...projected]);
}

export async function resolveWorkspaceProtectedPaths(
	workspace: string,
	{
		storage = resolveStoragePaths(),
		hostProtectedPaths = [],
		readLocalPolicy = true,
		delegatingRoot,
	}: {
		storage?: StoragePaths;
		hostProtectedPaths?: readonly string[];
		readLocalPolicy?: boolean;
		delegatingRoot?: string;
	} = {},
): Promise<readonly string[]> {
	const topology = workspaceTopology(workspace, storage, delegatingRoot);
	const rules = await loadProtectedRules(
		topology,
		storage,
		hostProtectedPaths,
		readLocalPolicy,
	);
	return projectProtectedRules(rules, topology);
}

export function policyFileRevision(file: string): string {
	try {
		const { dev, ino, size, mtimeNs, uid, mode } = statSync(file, {
			bigint: true,
		});
		return `${dev}:${ino}:${size}:${mtimeNs}:${uid}:${mode}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return "missing";
	}
}

type CachedRules = {
	environment: RuntimeState["effectiveEnvironment"];
	key: string;
	rules: Promise<readonly string[]>;
	resolved?: { stamp: string; policy: RuntimeResourcePolicy };
};

const policies = new WeakMap<RuntimeState, Map<string, CachedRules>>();

export async function runtimeResourcePolicy(
	state: RuntimeState,
	workspace: string,
	delegatingRoot?: string,
): Promise<RuntimeResourcePolicy> {
	const environment = state.effectiveEnvironment;
	const storage = resolveStoragePaths();
	const readLocalPolicy = environment.sourcePreset === "tui-local";
	const topology = workspaceTopology(workspace, storage, delegatingRoot);
	let rootIdentity = "missing";
	try {
		const { dev, ino } = statSync(topology.root, { bigint: true });
		rootIdentity = `${dev}:${ino}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const key = JSON.stringify([
		topology.root,
		rootIdentity,
		readLocalPolicy
			? [storage.projectsFile, policyFileRevision(storage.projectsFile)]
			: null,
		process.geteuid?.(),
		topology.revision,
		topology.candidateWorkspaces,
	]);
	let byWorkspace = policies.get(state);
	if (!byWorkspace) {
		byWorkspace = new Map();
		policies.set(state, byWorkspace);
	}
	const slot = JSON.stringify([workspace, delegatingRoot]);
	const { approvalProtectedPaths, approvalLaunchRuleStore } =
		environment.adapters;
	const hostProtectedPaths = Object.freeze([
		...new Set(
			(approvalProtectedPaths ?? []).map((entry) => path.resolve(entry)),
		),
	]);
	let cached = byWorkspace.get(slot);
	if (cached?.environment !== environment || cached.key !== key) {
		// Bound the parsed policy cache as sessions and delegated checkouts change.
		if (byWorkspace.size >= 16) byWorkspace.clear();
		const rules = loadProtectedRules(
			topology,
			storage,
			hostProtectedPaths,
			readLocalPolicy,
		).catch((error: unknown) => {
			if (byWorkspace.get(slot)?.rules === rules) byWorkspace.delete(slot);
			throw error;
		});
		cached = { environment, key, rules };
		byWorkspace.set(slot, cached);
	}
	// Symlink targets can change independently of projects.json or Git topology.
	const protectedPaths = projectProtectedRules(await cached.rules, topology);
	const stamp = JSON.stringify(protectedPaths);
	if (cached.resolved?.stamp === stamp) return cached.resolved.policy;
	const policy = Object.freeze({
		hostProtectedPaths,
		protectedPaths,
		readOnlyPaths: Object.freeze(
			approvalLaunchRuleStore ? [approvalLaunchRuleStore.directory] : [],
		),
	});
	cached.resolved = { stamp, policy };
	return policy;
}

export type ResourceReader = {
	allows: (target: string) => boolean | Promise<boolean>;
	readText: (target: string) => Promise<string>;
};

export const runtimeResourceReader = async (
	state: RuntimeState,
	workingDir: string,
): Promise<ResourceReader> => {
	const root =
		state.runtimeSandboxRoot ??
		state.effectiveEnvironment.workspace.root ??
		workingDir;
	let cached:
		| { policy: RuntimeResourcePolicy; sandbox: Promise<SandboxContext> }
		| undefined;
	const currentSandbox = async () => {
		const policy = await runtimeResourcePolicy(state, root);
		if (cached?.policy === policy) return cached.sandbox;
		const sandbox = SandboxContext.create(root, {
			sandboxMode: "readonly",
			protectResources: true,
			extraProtectedPaths: policy.protectedPaths,
			extraReadOnlyPaths: policy.readOnlyPaths,
		}).catch((error: unknown) => {
			if (cached?.sandbox === sandbox) cached = undefined;
			throw error;
		});
		cached = { policy, sandbox };
		return sandbox;
	};
	await currentSandbox();
	return {
		allows: async (target) => {
			try {
				(await currentSandbox()).resolvePath(target, "read");
				return true;
			} catch {
				return false;
			}
		},
		readText: async (target) =>
			(await (await currentSandbox()).readSelectedFile(target)).toString(
				"utf8",
			),
	};
};
