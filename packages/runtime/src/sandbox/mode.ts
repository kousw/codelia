import { promises as fs } from "node:fs";
import type { SandboxModeInfo } from "@codelia/protocol";
import {
	type ApprovalMode,
	parseApprovalMode,
	parseSandboxMode,
	type SandboxMode,
} from "@codelia/shared-types";
import { ProjectsPolicyStore } from "@codelia/storage";
import type { EffectiveRuntimeEnvironment } from "../environment";
import { policyFileRevision } from "../permissions/runtime-resource-policy";
import { inspectWorktreeLinkage } from "../worktree/identity";

export const defaultSandboxMode: SandboxModeInfo = Object.freeze({
	value: "workspace-write",
	source: "fallback",
});

export const configuredRuntimeSandboxMode = (
	environment: EffectiveRuntimeEnvironment,
): SandboxModeInfo | undefined => {
	const value = environment.workspace.sandboxMode;
	return value
		? { value, source: environment.sandboxModeSource ?? "sdk" }
		: undefined;
};

// A legacy approval preference cannot opt the user out of OS isolation.
const fromLegacy = (legacy: ApprovalMode): SandboxMode =>
	legacy === "minimal" ? "readonly" : "workspace-write";

const readFlag = (
	args: readonly string[],
	flag: string,
): string | undefined => {
	for (const [index, arg] of args.entries()) {
		if (arg === "--") break;
		if (arg === flag) return args[index + 1] ?? "";
		if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
	}
	return undefined;
};

const parseMode = (
	value: string,
	label: string,
	source: "cli" | "env",
	legacy: boolean,
): SandboxModeInfo => {
	const old = legacy ? parseApprovalMode(value.trim()) : undefined;
	if (old) return { value: fromLegacy(old), source, legacy: old };
	const mode = legacy ? undefined : parseSandboxMode(value.trim());
	if (mode) return { value: mode, source };
	const expected = legacy
		? "minimal, trusted, full-access"
		: "readonly, workspace-write, full-access";
	throw new Error(`Invalid ${label} (expected ${expected})`);
};

export const resolveRuntimeSandboxMode = async (
	environment: EffectiveRuntimeEnvironment,
	input: {
		args?: readonly string[];
		env?: NodeJS.ProcessEnv;
		store?: ProjectsPolicyStore;
	} = {},
): Promise<SandboxModeInfo> => {
	const configured = configuredRuntimeSandboxMode(environment);
	if (configured) return configured;
	const { root } = environment.workspace;
	if (environment.sourcePreset !== "tui-local" || !root)
		return defaultSandboxMode;

	const args = input.args ?? process.argv.slice(2);
	const env = input.env ?? process.env;
	const modeFlag = readFlag(args, "--sandbox-mode");
	if (modeFlag !== undefined)
		return parseMode(modeFlag, "--sandbox-mode", "cli", false);
	if (env.CODELIA_SANDBOX_MODE !== undefined)
		return parseMode(
			env.CODELIA_SANDBOX_MODE,
			"CODELIA_SANDBOX_MODE",
			"env",
			false,
		);

	const store = input.store ?? new ProjectsPolicyStore();
	const linkage = inspectWorktreeLinkage(root, store.getStoragePaths());
	const { mode, inherited } = await resolveProjectMode(root, store, linkage);
	if (!inherited && !linkage.restrictiveCandidateRoots?.length) return mode;
	const bound = { ...mode };
	inheritedModes.set(bound, { store, linkage, inherited });
	return bound;
};

type Linkage = ReturnType<typeof inspectWorktreeLinkage>;
const inheritedModes = new WeakMap<
	SandboxModeInfo,
	{ store: ProjectsPolicyStore; linkage: Linkage; inherited: boolean }
>();

const resolveEntryMode = (entry?: {
	sandbox_mode?: SandboxMode;
	approval_mode?: ApprovalMode;
}) =>
	entry?.sandbox_mode ??
	(entry?.approval_mode ? fromLegacy(entry.approval_mode) : undefined);

async function resolveProjectMode(
	root: string,
	store: ProjectsPolicyStore,
	linkage: Linkage,
	previousLinkage?: Linkage,
) {
	const projectKey = await fs
		.realpath(root)
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return root;
		});
	const policy = await store.loadUserOwned(projectKey);
	const { candidateParentRoot, verifiedParentRoot } = linkage;
	const parentPolicy = candidateParentRoot
		? policy?.projects?.[candidateParentRoot]
		: undefined;
	const previousParent = previousLinkage?.candidateParentRoot;
	const restrictivePolicy = [
		...(linkage.restrictiveCandidateRoots ?? []),
		...(previousLinkage?.restrictiveCandidateRoots ?? []),
	]
		.map((candidate) => policy?.projects?.[candidate])
		.find((entry) => resolveEntryMode(entry) === "readonly");
	const previousMode =
		previousParent && previousParent !== candidateParentRoot
			? resolveEntryMode(policy?.projects?.[previousParent])
			: undefined;
	const parentMode =
		previousMode === "readonly" ? previousMode : resolveEntryMode(parentPolicy);
	const inheritedPolicy =
		parentMode === "readonly"
			? parentPolicy
			: verifiedParentRoot
				? (await store.loadUserOwned(verifiedParentRoot))?.projects?.[
						verifiedParentRoot
					]
				: undefined;
	for (const [source, entry, inherited] of [
		["project", restrictivePolicy, false],
		["project", policy?.projects?.[projectKey], false],
		["project", inheritedPolicy, true],
		["default", policy?.default, false],
	] as const) {
		const value = resolveEntryMode(entry);
		if (value) {
			const mode: SandboxModeInfo = {
				value,
				source,
				...(entry?.approval_mode && !entry.sandbox_mode
					? { legacy: entry.approval_mode }
					: {}),
			};
			return {
				mode,
				inherited,
				parentMode: restrictivePolicy ? "readonly" : parentMode,
			};
		}
	}
	return { mode: defaultSandboxMode, inherited: false, parentMode };
}

const modeOrder: readonly SandboxMode[] = [
	"readonly",
	"workspace-write",
	"full-access",
];

/** Recheck inherited authority on admission and bind an in-flight launch to that check. */
export async function runtimeSandboxModeSnapshot(
	initial: SandboxModeInfo,
	root: string,
): Promise<{ value: SandboxMode; current: () => boolean }> {
	const binding = inheritedModes.get(initial);
	if (!binding) return { value: initial.value, current: () => true };
	const storage = binding.store.getStoragePaths();
	const linkage = inspectWorktreeLinkage(root, storage);
	const revision = policyFileRevision(storage.projectsFile);
	const current = () => {
		const latest = inspectWorktreeLinkage(root, storage);
		return (
			latest.revision === linkage.revision &&
			latest.candidateParentRoot === linkage.candidateParentRoot &&
			latest.checkoutRoot === linkage.checkoutRoot &&
			JSON.stringify(latest.restrictiveCandidateRoots) ===
				JSON.stringify(linkage.restrictiveCandidateRoots) &&
			policyFileRevision(storage.projectsFile) === revision
		);
	};
	const { mode, inherited, parentMode } = await resolveProjectMode(
		root,
		binding.store,
		linkage,
		binding.linkage,
	);
	if (!current()) throw new Error("approval_expired");
	const sameLink =
		Boolean(linkage.revision) &&
		linkage.revision === binding.linkage.revision &&
		linkage.verifiedParentRoot === binding.linkage.verifiedParentRoot;
	const value = parentMode === "readonly" ? "readonly" : mode.value;
	const ceiling =
		!binding.inherited || (sameLink && inherited)
			? initial.value
			: "workspace-write";
	return {
		value:
			modeOrder[
				Math.min(
					modeOrder.indexOf(value),
					modeOrder.indexOf(ceiling),
					modeOrder.indexOf(initial.value),
				)
			],
		current,
	};
}
