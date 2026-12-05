import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { SupportedShellDialect } from "./types";

const MAX_SNAPSHOT_STORE_ENTRIES = 64;
const snapshotScriptStore = new Map<string, string>();

export const computeSnapshotScriptDigest = (script: string): string =>
	createHash("sha256").update(script, "utf8").digest("hex");

export const registerSnapshotScript = (script: string): string => {
	const digest = computeSnapshotScriptDigest(script);
	const existing = snapshotScriptStore.get(digest);
	if (existing !== undefined) {
		snapshotScriptStore.delete(digest);
		snapshotScriptStore.set(digest, existing);
		return digest;
	}
	if (snapshotScriptStore.size >= MAX_SNAPSHOT_STORE_ENTRIES) {
		const oldest = snapshotScriptStore.keys().next().value;
		if (oldest !== undefined) snapshotScriptStore.delete(oldest);
	}
	snapshotScriptStore.set(digest, script);
	return digest;
};

export const resolveRegisteredSnapshotScript = (digest: string): string => {
	const found = snapshotScriptStore.get(digest);
	if (found === undefined || computeSnapshotScriptDigest(found) !== digest) {
		throw new Error("missing_shell_snapshot");
	}
	return found;
};

export const clearRegisteredSnapshotScriptsForTests = (): void => {
	snapshotScriptStore.clear();
};

/**
 * Bootstrap script that loads the per-launch `0600` snapshot file, removes
 * both the snapshot file and load-failure marker, clears wrapper positional
 * parameters (`$# == 0`, `$@` empty), and evaluates the user command as a
 * separate input unit so aliases defined in the snapshot expand cleanly.
 *
 * If `. "$__codelia_snap"` fails, execution aborts with exit 125 while
 * leaving the marker file behind so the runtime can distinguish snapshot load
 * failures from a workload returning exit code 125.
 */
const SNAPSHOT_LOADER_SCRIPT = [
	"__codelia_cmd=$1",
	"__codelia_snap=$2",
	"__codelia_mark=$3",
	"shift 3",
	'if ! . "$__codelia_snap"; then',
	"  exit 125",
	"fi",
	'(/bin/rm -f "$__codelia_mark" 2>/dev/null || /usr/bin/rm -f "$__codelia_mark" 2>/dev/null || true)',
	'(/bin/rm -f "$__codelia_snap" 2>/dev/null || /usr/bin/rm -f "$__codelia_snap" 2>/dev/null || true)',
	"unset -v __codelia_snap __codelia_mark",
	'eval "unset -v __codelia_cmd',
	'$__codelia_cmd"',
].join("\n");

export type MaterializedSnapshotLaunch = Readonly<{
	args: readonly string[];
	snapshotFile: string;
	markerFile: string;
}>;

/**
 * Materialize a per-launch `0600` snapshot file inside a private `0700`
 * directory and return clean, rc-less shell arguments for executing `source`.
 */
export const materializeSnapshotLaunch = ({
	dialect,
	directory,
	snapshotScript,
	userCommand,
}: {
	dialect: SupportedShellDialect;
	directory: string;
	snapshotScript: string;
	userCommand: string;
}): MaterializedSnapshotLaunch => {
	const suffix = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const snapshotFile = path.join(directory, `.codelia-snap-${suffix}`);
	const markerFile = path.join(directory, `.codelia-snap-mark-${suffix}`);
	writeFileSync(snapshotFile, snapshotScript, { flag: "wx", mode: 0o600 });
	writeFileSync(markerFile, "1", { flag: "wx", mode: 0o600 });
	const baseOptions =
		dialect === "zsh"
			? ["-f", "-c"]
			: dialect === "bash"
				? ["--noprofile", "--norc", "-c"]
				: ["-c"];
	return Object.freeze({
		args: Object.freeze([
			...baseOptions,
			SNAPSHOT_LOADER_SCRIPT,
			dialect === "posix" ? "sh" : dialect,
			userCommand,
			snapshotFile,
			markerFile,
		]),
		snapshotFile,
		markerFile,
	});
};
