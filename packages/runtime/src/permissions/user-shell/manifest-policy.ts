import type { PermissionRule } from "@codelia/config";
import type { ShellOperation } from "../shell-analysis";
import { isShellPermissionRule, matchBashRule } from "../utils";
import type { SnapshotFunctionEntry, SnapshotManifest } from "./types";

const MAX_ALIAS_EXPANSION_DEPTH = 4;

export type AliasExpansionResult = Readonly<{
	operations: readonly ShellOperation[];
	/** True when any operation invoked a complex (non-simple-word) or cyclic alias. */
	complexOrCyclicAlias: boolean;
	/** Names of snapshot aliases expanded across all operations. */
	expandedAliases: readonly string[];
}>;

/**
 * Expand unquoted simple literal-word aliases from the sanitized snapshot
 * manifest up to depth 4 before command classification, target binding, and
 * Auto Review inspection. Quoted command words (`headQuoted: true`) are never
 * expanded, matching POSIX/Bash/Zsh semantics.
 */
export const expandSnapshotAliases = (
	operations: readonly ShellOperation[],
	manifest?: SnapshotManifest,
): AliasExpansionResult => {
	if (!manifest || Object.keys(manifest.definedAliases).length === 0) {
		return {
			operations,
			complexOrCyclicAlias: false,
			expandedAliases: [],
		};
	}

	let complexOrCyclicAlias = false;
	const expandedAliases = new Set<string>();
	const expanded: ShellOperation[] = [];

	for (const operation of operations) {
		if (operation.headQuoted) {
			expanded.push(operation);
			continue;
		}
		let argv = [...operation.argv];
		const seen = new Set<string>();
		let depth = 0;

		while (argv.length > 0 && depth < MAX_ALIAS_EXPANSION_DEPTH) {
			const head = argv[0];
			const alias = manifest.definedAliases[head];
			if (!alias) break;
			if (seen.has(head)) {
				complexOrCyclicAlias = true;
				break;
			}
			seen.add(head);
			expandedAliases.add(head);
			if (!alias.simpleWords?.length || alias.hasDynamicDispatch) {
				complexOrCyclicAlias = true;
				break;
			}
			argv = [...alias.simpleWords, ...argv.slice(1)];
			depth += 1;
		}
		if (
			depth >= MAX_ALIAS_EXPANSION_DEPTH &&
			argv.length > 0 &&
			manifest.definedAliases[argv[0]]
		) {
			complexOrCyclicAlias = true;
		}
		expanded.push({ argv, span: operation.span });
	}

	return {
		operations: expanded,
		complexOrCyclicAlias,
		expandedAliases: [...expandedAliases].sort(),
	};
};

/** True when a command name is shadowed by a snapshot function or alias. */
export const isCommandShadowedByManifest = (
	command: string,
	manifest?: SnapshotManifest,
): boolean => {
	if (!manifest) return false;
	return (
		Object.hasOwn(manifest.definedFunctions, command) ||
		Object.hasOwn(manifest.definedAliases, command)
	);
};

/**
 * Per-invocation command-binding check: an invocation remains bindable as long
 * as none of its operations invoke a name shadowed by the snapshot manifest.
 */
export const isInvocationBindableWithManifest = (
	operations: readonly ShellOperation[],
	manifest?: SnapshotManifest,
): boolean => {
	if (!manifest) return true;
	return operations.every(
		({ argv }) => !argv[0] || !isCommandShadowedByManifest(argv[0], manifest),
	);
};

export type DenyTaintResult = Readonly<{
	tainted: boolean;
	reason?: "matches_deny_rule" | "dynamic_dispatch_in_snapshot";
	symbol?: string;
}>;

/**
 * Dispatch-time transitive deny-taint analysis against the *current* combined
 * deny rule set (`input.deny` + `policy().deny`). Evaluates full parsed argv
 * tuples (so subcommand rules like `git push` cannot be bypassed inside user
 * functions) and rejects dynamic/positional-arg dispatch (`$@`, `$1`, opaque
 * bodies, wrapper commands) whenever any shell deny rule is active.
 */
export const evaluateManifestDenyTaint = (
	operations: readonly ShellOperation[],
	manifest: SnapshotManifest | undefined,
	denyRules: readonly PermissionRule[],
): DenyTaintResult => {
	if (!manifest) return { tainted: false };
	const shellDenyRules = denyRules.filter(isShellPermissionRule);
	if (shellDenyRules.length === 0) return { tainted: false };

	const matchesAnyDeny = (commandLine: string): boolean =>
		shellDenyRules.some((rule) => matchBashRule(rule, commandLine));

	const queue: string[] = [];
	const visited = new Set<string>();

	const enqueueIfDefined = (name: string | undefined) => {
		if (!name || visited.has(name)) return;
		if (
			Object.hasOwn(manifest.definedAliases, name) ||
			Object.hasOwn(manifest.definedFunctions, name)
		) {
			visited.add(name);
			queue.push(name);
		}
	};

	for (const op of operations) {
		if (!op.headQuoted) enqueueIfDefined(op.argv[0]);
		else if (
			op.argv[0] &&
			Object.hasOwn(manifest.definedFunctions, op.argv[0])
		) {
			// Quoted command skips aliases but still calls shell functions.
			enqueueIfDefined(op.argv[0]);
		}
	}

	while (queue.length > 0) {
		const current = queue.shift();
		if (!current) continue;

		const alias = manifest.definedAliases[current];
		if (alias) {
			if (alias.hasDynamicDispatch) {
				return {
					tainted: true,
					reason: "dynamic_dispatch_in_snapshot",
					symbol: current,
				};
			}
			if (matchesAnyDeny(alias.value)) {
				return {
					tainted: true,
					reason: "matches_deny_rule",
					symbol: current,
				};
			}
			for (const argv of alias.operations) {
				if (matchesAnyDeny(argv.join(" "))) {
					return {
						tainted: true,
						reason: "matches_deny_rule",
						symbol: current,
					};
				}
				enqueueIfDefined(argv[0]);
			}
			for (const cmd of alias.staticCommands) {
				if (matchesAnyDeny(cmd)) {
					return {
						tainted: true,
						reason: "matches_deny_rule",
						symbol: current,
					};
				}
				enqueueIfDefined(cmd);
			}
		}

		const fn = manifest.definedFunctions[current];
		if (fn) {
			if (fn.hasDynamicDispatch) {
				return {
					tainted: true,
					reason: "dynamic_dispatch_in_snapshot",
					symbol: current,
				};
			}
			for (const argv of fn.operations) {
				if (matchesAnyDeny(argv.join(" "))) {
					return {
						tainted: true,
						reason: "matches_deny_rule",
						symbol: current,
					};
				}
				enqueueIfDefined(argv[0]);
			}
			for (const cmd of fn.staticCommands) {
				if (matchesAnyDeny(cmd)) {
					return {
						tainted: true,
						reason: "matches_deny_rule",
						symbol: current,
					};
				}
				enqueueIfDefined(cmd);
			}
		}
	}

	return { tainted: false };
};

export type EscalatedSnapshotFunctionsResult = Readonly<{
	/** All transitively reachable snapshot functions invoked by this command. */
	invokedFunctions: readonly SnapshotFunctionEntry[];
	/** All operations inside transitively reachable snapshot functions (for effect & script checks). */
	transitiveOperations: readonly ShellOperation[];
	/** True when every reachable snapshot function is verified user-owned and free of dynamic dispatch. */
	allEligibleForAutoReview: boolean;
}>;

/**
 * Transitively inspect all snapshot functions reachable from an
 * `escalation: "unsandboxed"` command. Returns reachable function entries and
 * their inner operations so `classifyShellOperations` (destructive/indirect
 * checks) and workspace script inspection apply to the *real* commands run
 * inside user functions, not just the outer function name.
 */
export const inspectEscalatedSnapshotFunctions = (
	operations: readonly ShellOperation[],
	manifest?: SnapshotManifest,
): EscalatedSnapshotFunctionsResult => {
	if (!manifest) {
		return {
			invokedFunctions: [],
			transitiveOperations: [],
			allEligibleForAutoReview: true,
		};
	}
	const invoked: SnapshotFunctionEntry[] = [];
	const transitiveOperations: ShellOperation[] = [];
	const visited = new Set<string>();
	const queue: string[] = [];
	let allEligible = true;

	for (const { argv } of operations) {
		const head = argv[0];
		if (
			head &&
			Object.hasOwn(manifest.definedFunctions, head) &&
			!visited.has(head)
		) {
			visited.add(head);
			queue.push(head);
		}
	}

	while (queue.length > 0) {
		const name = queue.shift();
		if (!name) continue;
		const fn = manifest.definedFunctions[name];
		if (!fn) continue;
		invoked.push(fn);
		if (!fn.userOwned || fn.hasDynamicDispatch) {
			allEligible = false;
		}
		for (const argv of fn.operations) {
			transitiveOperations.push({ argv, span: [0, 0] });
			const nextHead = argv[0];
			if (
				nextHead &&
				Object.hasOwn(manifest.definedFunctions, nextHead) &&
				!visited.has(nextHead)
			) {
				visited.add(nextHead);
				queue.push(nextHead);
			}
		}
	}

	return {
		invokedFunctions: Object.freeze(invoked),
		transitiveOperations: Object.freeze(transitiveOperations),
		allEligibleForAutoReview: allEligible,
	};
};
