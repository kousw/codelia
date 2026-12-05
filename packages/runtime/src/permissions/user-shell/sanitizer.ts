import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithin } from "../../utils/paths";
import { containsCredentialMaterial } from "../review-privacy";
import { analyzeShell } from "../shell-analysis";
import type { RawShellDump } from "./dumper";
import { cleanShellOptions } from "./system-shell";
import type {
	SnapshotAliasEntry,
	SnapshotFunctionEntry,
	SnapshotManifest,
	SupportedShellDialect,
} from "./types";

const VALID_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
/** Single-line literal words only (explicitly excludes newlines so multi-command aliases are never collapsed). */
const SAFE_SIMPLE_ALIAS_PATTERN =
	/^[A-Za-z0-9_./:@%+=,-]+(?:[ \t]+[A-Za-z0-9_./:@%+=,-]+)*$/;

/** Shell-specification hook and completion entrypoints excluded from snapshots. */
const SHELL_OFFICIAL_HOOK_NAMES: ReadonlySet<string> = new Set([
	"precmd",
	"preexec",
	"chpwd",
	"periodic",
	"zshexit",
	"zshaddhistory",
	"command_not_found_handler",
	"command_not_found_handle",
	"compinit",
	"compdef",
	"compaudit",
	"compdump",
	"bash_completion",
]);

/** Dynamic/indirect execution wrappers that prevent static command verification. */
const DYNAMIC_DISPATCH_COMMANDS: ReadonlySet<string> = new Set([
	"eval",
	"source",
	".",
	"command",
	"exec",
	"xargs",
	"env",
	"nohup",
	"timeout",
	"nice",
	"ssh",
	"sh",
	"bash",
	"zsh",
	"dash",
	"ksh",
	"sudo",
	"su",
	"doas",
]);

/** Positional argument / parameter / command substitution expansion pattern. */
const DYNAMIC_EXPANSION_PATTERN = /\$[@*0-9{#(]|\$[A-Za-z_]|`/u;

const sha256 = (value: string): string =>
	createHash("sha256").update(value, "utf8").digest("hex");

const posixSingleQuote = (value: string): string =>
	`'${value.replaceAll("'", "'\\''")}'`;

/** Strip the outer `name ()\n{ ... }` wrapper from Bash `declare -f` definitions. */
const extractFunctionBodyForAnalysis = (
	body: string,
	dialect: SupportedShellDialect,
): string => {
	if (dialect !== "bash") return body.trim();
	const lines = body.trim().split(/\r?\n/u);
	if (
		lines.length >= 3 &&
		/^\s*[^\s()]+\s*\(\)\s*$/u.test(lines[0]) &&
		lines[1].trim() === "{" &&
		lines[lines.length - 1].trim() === "}"
	) {
		return lines.slice(2, -1).join("\n").trim();
	}
	return body.trim();
};

/**
 * Analyze a function body or alias value using `analyzeShell` so full argv
 * tuples (including subcommands/arguments) are preserved for dispatch-time
 * deny-taint and transitive Auto Review effect checks.
 */
export const analyzeDefinitionCommands = (
	body: string,
	dialect: SupportedShellDialect = "bash",
): {
	operations: readonly (readonly string[])[];
	staticCommands: readonly string[];
	hasDynamicDispatch: boolean;
} => {
	const inner = extractFunctionBodyForAnalysis(body, dialect);
	const strippedComments = inner
		.split(/\r?\n/u)
		.map((line) => line.replace(/(^|[ \t])#.*$/u, "").trim())
		.filter(Boolean)
		.join("\n");

	if (!strippedComments) {
		return {
			operations: Object.freeze([]),
			staticCommands: Object.freeze([]),
			hasDynamicDispatch: false,
		};
	}

	const analyzed = analyzeShell({
		kind: "source",
		executable:
			dialect === "zsh"
				? "/bin/zsh"
				: dialect === "posix"
					? "/bin/sh"
					: "/bin/bash",
		dialect,
		options: cleanShellOptions(dialect),
		source: strippedComments,
	});

	const operations = analyzed.operations.map((op) =>
		Object.freeze([...op.argv]),
	);
	const staticCommands = new Set<string>();
	let hasDynamicDispatch =
		analyzed.opaque || DYNAMIC_EXPANSION_PATTERN.test(strippedComments);

	for (const argv of operations) {
		const head = argv[0];
		if (!head) continue;
		staticCommands.add(head);
		if (DYNAMIC_DISPATCH_COMMANDS.has(head)) {
			hasDynamicDispatch = true;
		}
		if (
			head === "find" &&
			argv.some((arg) => arg === "-exec" || arg === "-execdir" || arg === "-ok")
		) {
			hasDynamicDispatch = true;
		}
	}

	return {
		operations: Object.freeze(operations),
		staticCommands: Object.freeze([...staticCommands].sort()),
		hasDynamicDispatch,
	};
};

const verifyUserOwnedSource = (
	sourceFile: string | undefined,
	workspaceRoot?: string,
): boolean => {
	if (!sourceFile || !path.isAbsolute(sourceFile)) return false;
	const uid =
		process.geteuid !== undefined ? BigInt(process.geteuid()) : undefined;
	try {
		const canonical = realpathSync(sourceFile);
		if (workspaceRoot) {
			const canonicalWorkspace = realpathSync(workspaceRoot);
			if (isWithin(canonicalWorkspace, canonical)) return false;
		}
		const info = statSync(canonical, { bigint: true, throwIfNoEntry: false });
		if (!info?.isFile()) return false;
		if (uid !== undefined && info.uid !== uid && info.uid !== 0n) return false;
		if ((info.mode & 0o002n) !== 0n) return false;
		return true;
	} catch {
		return false;
	}
};

const isExcludedHookOrTrap = (
	name: string,
	hooks: ReadonlySet<string>,
): boolean =>
	hooks.has(name) ||
	SHELL_OFFICIAL_HOOK_NAMES.has(name) ||
	name.startsWith("TRAP") ||
	name.endsWith("_functions");

const formatFunctionDefinition = (
	dialect: SupportedShellDialect,
	name: string,
	body: string,
): string =>
	dialect === "zsh"
		? `function -- ${posixSingleQuote(name)} {\n${body}\n}`
		: body;

/** Dash does not accept `alias -- name=val`; `VALID_IDENTIFIER_PATTERN` prevents leading `-`. */
export const formatAliasDefinition = (name: string, value: string): string =>
	`alias ${name}=${posixSingleQuote(value)}`;

export const buildRestoreScript = (
	dialect: SupportedShellDialect,
	functions: readonly SnapshotFunctionEntry[],
	aliases: readonly SnapshotAliasEntry[],
): string => {
	const lines: string[] = [];
	if (dialect === "zsh") {
		lines.push("fpath=()", "unsetopt aliases", "setopt NO_NOMATCH");
		for (const fn of functions) lines.push(fn.definition);
		lines.push("setopt aliases");
		for (const al of aliases)
			lines.push(formatAliasDefinition(al.name, al.value));
	} else if (dialect === "bash") {
		lines.push("shopt -s expand_aliases");
		for (const fn of functions) lines.push(fn.definition);
		for (const al of aliases)
			lines.push(formatAliasDefinition(al.name, al.value));
	} else {
		for (const fn of functions) lines.push(fn.definition);
		for (const al of aliases)
			lines.push(formatAliasDefinition(al.name, al.value));
	}
	return `${lines.join("\n")}\n`;
};

export type DryRunTester = (
	shellExecutable: string,
	dialect: SupportedShellDialect,
	script: string,
) => Promise<boolean> | boolean;

/** Unconfined dry-run tester (used only under explicit `probe: "user"` or unit tests). */
export const defaultDryRunTester: DryRunTester = (
	shellExecutable,
	dialect,
	script,
) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "codelia-snap-check-"));
	try {
		const file = path.join(dir, "snap.sh");
		writeFileSync(file, script, { flag: "wx", mode: 0o600 });
		const options = cleanShellOptions(dialect);
		const result = spawnSync(
			shellExecutable,
			[...options, '. "$1" && true', "_", file],
			{
				env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
				stdio: "ignore",
				timeout: 2_000,
				killSignal: "SIGKILL",
			},
		);
		return result.status === 0;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

type SanitizedItem =
	| { kind: "fn"; entry: SnapshotFunctionEntry }
	| { kind: "alias"; entry: SnapshotAliasEntry };

const filterWorkingItems = async (
	items: readonly SanitizedItem[],
	dialect: SupportedShellDialect,
	shellExecutable: string,
	dryRun: DryRunTester,
	droppedReasons: Record<string, string>,
): Promise<SanitizedItem[]> => {
	if (items.length === 0) return [];
	const buildFor = (subset: readonly SanitizedItem[]) =>
		buildRestoreScript(
			dialect,
			subset
				.filter(
					(item): item is { kind: "fn"; entry: SnapshotFunctionEntry } =>
						item.kind === "fn",
				)
				.map((item) => item.entry),
			subset
				.filter(
					(item): item is { kind: "alias"; entry: SnapshotAliasEntry } =>
						item.kind === "alias",
				)
				.map((item) => item.entry),
		);

	if (await dryRun(shellExecutable, dialect, buildFor(items))) {
		return [...items];
	}
	if (items.length === 1) {
		droppedReasons[items[0].entry.name] = "dry_run_load_failed";
		return [];
	}
	const mid = Math.floor(items.length / 2);
	const left = await filterWorkingItems(
		items.slice(0, mid),
		dialect,
		shellExecutable,
		dryRun,
		droppedReasons,
	);
	const right = await filterWorkingItems(
		items.slice(mid),
		dialect,
		shellExecutable,
		dryRun,
		droppedReasons,
	);
	const combined = [...left, ...right];
	if (combined.length === 0) return [];
	if (await dryRun(shellExecutable, dialect, buildFor(combined))) {
		return combined;
	}
	const kept = left.length >= right.length ? left : right;
	const dropped = left.length >= right.length ? right : left;
	for (const item of dropped) {
		droppedReasons[item.entry.name] = "dry_run_conflict";
	}
	return kept;
};

export type SanitizedSnapshotResult = Readonly<{
	manifest: SnapshotManifest;
	restoreScript?: string;
	restoreDigest?: string;
	ok: boolean;
}>;

const checkCandidateDropReason = (
	name: string,
	content: string,
	dump: RawShellDump,
): string | undefined => {
	if (!VALID_IDENTIFIER_PATTERN.test(name)) return "invalid_identifier";
	if (dump.builtins.has(name)) return "shadows_builtin_or_keyword";
	if (isExcludedHookOrTrap(name, dump.hooks)) return "shell_hook_or_completion";
	if (containsCredentialMaterial(content))
		return "contains_credential_material";
	return undefined;
};

export const sanitizeShellDump = async ({
	dump,
	dialect,
	shellExecutable,
	workspaceRoot,
	dryRun = defaultDryRunTester,
}: {
	dump: RawShellDump;
	dialect: SupportedShellDialect;
	shellExecutable: string;
	workspaceRoot?: string;
	dryRun?: DryRunTester;
}): Promise<SanitizedSnapshotResult> => {
	const droppedReasons: Record<string, string> = {};
	const candidateItems: SanitizedItem[] = [];

	for (const [name, info] of Object.entries(dump.functions).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const reason =
			checkCandidateDropReason(name, info.body, dump) ??
			(dialect === "zsh" && info.body.includes("builtin autoload")
				? "unresolved_autoload"
				: undefined);
		if (reason) {
			droppedReasons[name] = reason;
			continue;
		}
		const definition = formatFunctionDefinition(dialect, name, info.body);
		const { operations, staticCommands, hasDynamicDispatch } =
			analyzeDefinitionCommands(info.body, dialect);
		candidateItems.push({
			kind: "fn",
			entry: Object.freeze({
				name,
				definition,
				digest: sha256(definition),
				...(info.sourceFile ? { sourceFile: info.sourceFile } : {}),
				userOwned: verifyUserOwnedSource(info.sourceFile, workspaceRoot),
				operations,
				staticCommands,
				hasDynamicDispatch,
			}),
		});
	}

	for (const [name, value] of Object.entries(dump.aliases).sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const reason = checkCandidateDropReason(name, value, dump);
		if (reason) {
			droppedReasons[name] = reason;
			continue;
		}
		const trimmed = value.trim();
		const simpleWords = SAFE_SIMPLE_ALIAS_PATTERN.test(trimmed)
			? Object.freeze(trimmed.split(/[ \t]+/u))
			: undefined;
		const { operations, staticCommands, hasDynamicDispatch } =
			analyzeDefinitionCommands(value, dialect);
		candidateItems.push({
			kind: "alias",
			entry: Object.freeze({
				name,
				value,
				...(simpleWords ? { simpleWords } : {}),
				digest: sha256(value),
				operations,
				staticCommands,
				hasDynamicDispatch,
			}),
		});
	}

	const workingItems = await filterWorkingItems(
		candidateItems,
		dialect,
		shellExecutable,
		dryRun,
		droppedReasons,
	);

	const definedFunctions: Record<string, SnapshotFunctionEntry> = {};
	const definedAliases: Record<string, SnapshotAliasEntry> = {};
	const fnList: SnapshotFunctionEntry[] = [];
	const aliasList: SnapshotAliasEntry[] = [];

	for (const item of workingItems) {
		if (item.kind === "fn") {
			definedFunctions[item.entry.name] = item.entry;
			fnList.push(item.entry);
		} else {
			definedAliases[item.entry.name] = item.entry;
			aliasList.push(item.entry);
		}
	}

	const hasDefinitions = fnList.length > 0 || aliasList.length > 0;
	const restoreScript = hasDefinitions
		? buildRestoreScript(dialect, fnList, aliasList)
		: undefined;
	const restoreDigest = restoreScript ? sha256(restoreScript) : undefined;
	const manifest: SnapshotManifest = Object.freeze({
		dialect,
		definedFunctions: Object.freeze(definedFunctions),
		definedAliases: Object.freeze(definedAliases),
		droppedNames: Object.freeze(Object.keys(droppedReasons).sort()),
		droppedReasons: Object.freeze({ ...droppedReasons }),
	});

	return Object.freeze({
		manifest,
		...(restoreScript ? { restoreScript, restoreDigest } : {}),
		ok: hasDefinitions || candidateItems.length === 0,
	});
};
