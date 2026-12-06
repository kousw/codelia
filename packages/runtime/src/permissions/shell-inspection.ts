import { statSync } from "node:fs";
import path from "node:path";
import type { ToolCallConcurrency } from "@codelia/core";
import type { SandboxMode } from "@codelia/shared-types";
import {
	analyzeShell,
	type ShellAnalysis,
	type ShellInvocation,
	type ShellOperation,
} from "./shell-analysis";
import { resolveShellExecutable, type ShellProtection } from "./shell-backend";
import { classifyShellOperations } from "./shell-command-policy";
import {
	type AliasExpansionResult,
	type EscalatedSnapshotFunctionsResult,
	expandSnapshotAliases,
	inspectEscalatedSnapshotFunctions,
} from "./user-shell/manifest-policy";
import type { EnvironmentEpoch, SnapshotManifest } from "./user-shell/types";

/**
 * Shared concurrency group for read-only local `shell` invocations.
 * Kept at max 2 concurrent subprocesses within the overall tool concurrency cap.
 */
export const SHELL_SHARED_CONCURRENCY: ToolCallConcurrency = Object.freeze({
	mode: "shared",
	group: "shell",
	maxParallel: 2,
});

export type ShellInspectionInput = {
	invocation: ShellInvocation;
	binPaths: readonly string[];
	cwd: string;
	shellEpoch?: EnvironmentEpoch;
};

export type ShellInspectionResult = {
	analyzed: ShellAnalysis;
	epochMatchesInvocation: boolean;
	activeManifest: SnapshotManifest | undefined;
	aliasExpansion: AliasExpansionResult;
	trustedBun: string | undefined;
	escalatedSnapshotFunctions: EscalatedSnapshotFunctionsResult;
	analysis: ShellAnalysis;
	effectiveAnalysisForEffects: ShellAnalysis;
	effects: ReturnType<typeof classifyShellOperations>;
};

/**
 * Pure shell command inspection pipeline shared between shell admission
 * (`createShellAuthorizer`) and side-effect-free concurrency preflight.
 */
export const inspectShellInvocation = ({
	invocation,
	binPaths,
	cwd,
	shellEpoch,
}: ShellInspectionInput): ShellInspectionResult => {
	const analyzed = analyzeShell(invocation);
	const epochMatchesInvocation =
		invocation.kind === "source" &&
		shellEpoch !== undefined &&
		invocation.executable === shellEpoch.shell.executable &&
		invocation.dialect === shellEpoch.shell.dialect;
	const activeManifest = epochMatchesInvocation
		? shellEpoch.manifest
		: undefined;
	const aliasExpansion = activeManifest
		? expandSnapshotAliases(analyzed.operations, activeManifest)
		: {
				operations: analyzed.operations,
				complexOrCyclicAlias: false,
				expandedAliases: [],
			};
	const expandedOperations = aliasExpansion.operations;
	const trustedBun = (() => {
		if (
			!expandedOperations.some(({ argv }) => path.basename(argv[0]) === "bun")
		)
			return undefined;
		try {
			return resolveShellExecutable("bun", binPaths, cwd);
		} catch {
			return undefined;
		}
	})();
	const normalizedOperations = expandedOperations.map((operation) => {
		const [command, ...args] = operation.argv;
		return trustedBun && command === trustedBun
			? { ...operation, argv: ["bun", ...args] }
			: operation;
	});
	const escalatedSnapshotFunctions = inspectEscalatedSnapshotFunctions(
		normalizedOperations,
		activeManifest,
	);
	const analysis: ShellAnalysis = {
		...analyzed,
		opaque: analyzed.opaque || aliasExpansion.complexOrCyclicAlias,
		operations: normalizedOperations,
	};
	const effectiveAnalysisForEffects: ShellAnalysis =
		escalatedSnapshotFunctions.transitiveOperations.length > 0
			? {
					...analysis,
					operations: [
						...analysis.operations,
						...escalatedSnapshotFunctions.transitiveOperations,
					],
				}
			: analysis;
	const effects = classifyShellOperations(effectiveAnalysisForEffects);
	return {
		analyzed,
		epochMatchesInvocation,
		activeManifest,
		aliasExpansion,
		trustedBun,
		escalatedSnapshotFunctions,
		analysis,
		effectiveAnalysisForEffects,
		effects,
	};
};

const systemCommandName = (value: string): string =>
	value === `/usr/bin/${path.basename(value)}` ||
	value === `/bin/${path.basename(value)}`
		? path.basename(value)
		: value;

const extractReadPathOperands = (
	operation: Pick<ShellOperation, "argv">,
): readonly string[] => {
	const [executable, ...args] = operation.argv;
	if (!executable) return [];
	const name = systemCommandName(executable);
	if (name === "cat") return args;
	if (name === "wc") return args[0] === "-l" ? args.slice(1) : args;
	if (name === "ls") return args.filter((arg) => !arg.startsWith("-"));
	if (name === "head" || name === "tail") {
		const count = /^-\d+$/u.test(args[0] ?? "")
			? 1
			: args[0] === "-n" && /^\d+$/u.test(args[1] ?? "")
				? 2
				: 0;
		return args.slice(count);
	}
	if (name === "sed") return args.slice(2);
	if (name === "rg" || name === "grep") {
		if (name === "rg" && args.length === 1 && args[0] === "--version") {
			return [];
		}
		let filesMode = false;
		const positional: string[] = [];
		for (let index = 0; index < args.length; index += 1) {
			const arg = args[index];
			if (arg === "--") {
				positional.push(...args.slice(index + 1));
				break;
			}
			if (name === "rg" && (arg === "-g" || arg === "--glob")) {
				index += 1;
				continue;
			}
			if (name === "rg" && arg === "--files") {
				filesMode = true;
				continue;
			}
			if (arg.startsWith("-")) continue;
			positional.push(arg);
		}
		// In normal search mode the first positional is the pattern; remaining
		// positionals are file/directory targets. Under `rg --files`, all
		// positionals are target paths.
		return filesMode ? positional : positional.slice(1);
	}
	return [];
};

/**
 * Returns true if any explicit path operand of a `localRead` operation resolves
 * to a special file (FIFO, socket, character/block device) whose reads can
 * destructively consume stream state across concurrent siblings.
 */
export const hasSpecialFileReadOperand = (
	operations: readonly Pick<ShellOperation, "argv">[],
	cwd: string,
): boolean => {
	for (const operation of operations) {
		for (const operand of extractReadPathOperands(operation)) {
			if (!operand) continue;
			try {
				const info = statSync(path.resolve(cwd, operand), {
					throwIfNoEntry: false,
				});
				if (info && !info.isFile() && !info.isDirectory()) {
					return true;
				}
			} catch {
				// Non-ENOENT stat errors (e.g. EACCES/ELOOP) fail closed so the
				// invocation runs exclusively and reports the normal runtime error.
				return true;
			}
		}
	}
	return false;
};

export type ShellCommandShapeEligibilityInput = {
	effects: Pick<ReturnType<typeof classifyShellOperations>, "localRead">;
	analysis: Pick<ShellAnalysis, "opaque" | "operations">;
	aliasExpansion: Pick<AliasExpansionResult, "complexOrCyclicAlias">;
	escalatedSnapshotFunctions: Pick<
		EscalatedSnapshotFunctionsResult,
		"invokedFunctions" | "transitiveOperations"
	>;
	detachedWait: boolean;
	stdin: "closed" | "pipe";
	escalated: boolean;
	additionalWriteRootsCount: number;
	profile: ShellProtection["profile"];
	sandboxMode: SandboxMode;
	cwd: string;
};

/**
 * Pure command-shape and confinement boundary check. Evaluated before
 * `evaluate()` in preflight so non-read, opaque, or full-access commands never
 * invoke backend capability checks or auto-review state lookups.
 *
 * `full-access` has neither OS write confinement nor an immediate launch rule
 * and therefore always stays `"exclusive"`.
 */
export const isShellCommandShapeConcurrencyEligible = ({
	effects,
	analysis,
	aliasExpansion,
	escalatedSnapshotFunctions,
	detachedWait,
	stdin,
	escalated,
	additionalWriteRootsCount,
	profile,
	sandboxMode,
	cwd,
}: ShellCommandShapeEligibilityInput): boolean => {
	if (
		detachedWait ||
		stdin !== "closed" ||
		escalated ||
		additionalWriteRootsCount > 0
	) {
		return false;
	}
	if (
		profile !== "investigation" ||
		sandboxMode === "full-access" ||
		!effects.localRead ||
		analysis.operations.length === 0 ||
		analysis.opaque ||
		aliasExpansion.complexOrCyclicAlias ||
		escalatedSnapshotFunctions.invokedFunctions.length > 0 ||
		escalatedSnapshotFunctions.transitiveOperations.length > 0
	) {
		return false;
	}
	return !hasSpecialFileReadOperand(analysis.operations, cwd);
};
