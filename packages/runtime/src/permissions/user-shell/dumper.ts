import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import type { Readable } from "node:stream";
import {
	buildBashDumpScript,
	buildPosixDumpScript,
	buildZshDumpScript,
	parseEnv0Buffer,
	parseRawShellDump,
	type RawShellDump,
} from "./dump-parsers";
import type { DetectedShellKind } from "./types";

export {
	buildBashDumpScript,
	buildPosixDumpScript,
	buildZshDumpScript,
	parseBashDeclareFunctions,
	parseEnv0Buffer,
	parsePosixAliases,
	parseRawShellDump,
	type RawShellDump,
} from "./dump-parsers";

export const MAX_SNAPSHOT_DUMP_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_NON_INTERACTIVE_PROBE_TIMEOUT_MS = 3_000;

export type ShellProbeResult = Readonly<{
	status: number | null;
	stdout: Buffer;
	timedOut: boolean;
	truncated?: boolean;
}>;

export type ShellProbeRunner = (options: {
	executable: string;
	args: readonly string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	maxBytes: number;
}) => Promise<ShellProbeResult>;

export type BoundedOutputChild = {
	stdout: Readable;
	once(event: "error", listener: (error: Error) => void): unknown;
	once(event: "close", listener: (code: number | null) => void): unknown;
};

/** Collect bounded stdout from a probe child with timeout + optional completion gate. */
export const collectBoundedChildOutput = (
	child: BoundedOutputChild,
	{
		timeoutMs,
		maxBytes,
		onTimeout,
		resolveExitCode,
	}: {
		timeoutMs: number;
		maxBytes: number;
		onTimeout: () => void;
		resolveExitCode?: (code: number | null) => Promise<number | null>;
	},
): Promise<ShellProbeResult> =>
	new Promise((resolve) => {
		if (
			!child?.stdout ||
			typeof child.stdout.on !== "function" ||
			typeof child.once !== "function"
		) {
			resolve({
				status: null,
				stdout: Buffer.alloc(0),
				timedOut: false,
				truncated: false,
			});
			return;
		}
		let settled = false;
		let timedOut = false;
		let truncated = false;
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const finish = (status: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.stdout?.destroy?.();
			resolve({ status, stdout: Buffer.concat(chunks), timedOut, truncated });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			onTimeout();
			finish(null);
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			if (totalBytes >= maxBytes) {
				truncated = true;
				return;
			}
			const remaining = maxBytes - totalBytes;
			if (chunk.length > remaining) {
				truncated = true;
				chunks.push(chunk.subarray(0, remaining));
				totalBytes = maxBytes;
				return;
			}
			chunks.push(chunk);
			totalBytes += chunk.length;
		});
		child.once("error", () => finish(null));
		child.once("close", (code) => {
			if (!resolveExitCode) {
				finish(code);
				return;
			}
			void resolveExitCode(code).then(finish, () => finish(null));
		});
	});

/**
 * Isolated-process-group runner (`detached: true` ~ `setsid`, `stdin: "ignore"`,
 * bounded stdout, process-group SIGKILL and immediate resolve on timeout).
 */
export const defaultShellProbeRunner: ShellProbeRunner = ({
	executable,
	args,
	cwd,
	env,
	timeoutMs,
	maxBytes,
}) => {
	const child = spawn(executable, [...args], {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
	});
	return collectBoundedChildOutput(child, {
		timeoutMs,
		maxBytes,
		onTimeout: () => {
			if (child.pid !== undefined) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					// Process group already exited.
				}
			}
		},
	});
};

const describeProbeFailure = (
	label: string,
	result: ShellProbeResult,
): string =>
	result.timedOut
		? `${label} probe timed out`
		: result.truncated
			? `${label} probe output exceeded 1 MiB limit`
			: `${label} probe failed (status ${String(result.status)})`;

const probeCwd = (): string => {
	const home = os.homedir();
	return home && existsSync(home) ? home : os.tmpdir();
};

export const probeUserShellDump = async ({
	executable,
	kind,
	workspaceRoot,
	timeoutMs = DEFAULT_INTERACTIVE_PROBE_TIMEOUT_MS,
	baseEnv = process.env,
	runner = defaultShellProbeRunner,
}: {
	executable: string;
	kind: DetectedShellKind;
	workspaceRoot?: string;
	timeoutMs?: number;
	baseEnv?: NodeJS.ProcessEnv;
	runner?: ShellProbeRunner;
}): Promise<{ dump?: RawShellDump; diagnostics: string[] }> => {
	const diagnostics: string[] = [];
	const cwd = probeCwd();
	const probeEnv: NodeJS.ProcessEnv = {
		...baseEnv,
		CODELIA_SHELL_SNAPSHOT: "1",
		TERM: "dumb",
	};

	if (kind === "non-posix") {
		const result = await runner({
			executable,
			args: ["-l", "-c", "/usr/bin/env -0"],
			cwd,
			env: probeEnv,
			timeoutMs: Math.min(timeoutMs, DEFAULT_NON_INTERACTIVE_PROBE_TIMEOUT_MS),
			maxBytes: MAX_SNAPSHOT_DUMP_BYTES,
		});
		if (
			result.timedOut ||
			result.truncated ||
			result.status !== 0 ||
			result.stdout.length === 0
		) {
			diagnostics.push(describeProbeFailure("non-posix env", result));
			return { diagnostics };
		}
		return {
			dump: Object.freeze({
				dialect: "non-posix",
				env: Object.freeze(parseEnv0Buffer(result.stdout)),
				builtins: new Set<string>(),
				hooks: new Set<string>(),
				aliases: Object.freeze({}),
				functions: Object.freeze({}),
				diagnostics: Object.freeze([
					"non-POSIX shell detected: harvested env only and falling back to POSIX shell",
				]),
			}),
			diagnostics,
		};
	}

	const nonce = randomBytes(12).toString("hex");
	const script =
		kind === "zsh"
			? buildZshDumpScript(nonce, workspaceRoot)
			: kind === "bash"
				? buildBashDumpScript(nonce)
				: buildPosixDumpScript(nonce);

	const attempts: Array<{
		flags: readonly string[];
		timeout: number;
		label: string;
	}> =
		kind === "posix"
			? [
					{
						flags: ["-l", "-c"],
						timeout: Math.min(
							timeoutMs,
							DEFAULT_NON_INTERACTIVE_PROBE_TIMEOUT_MS,
						),
						label: "login",
					},
				]
			: [
					{
						flags: ["-l", "-i", "-c"],
						timeout: timeoutMs,
						label: "login-interactive",
					},
					{
						flags: ["-l", "-c"],
						timeout: Math.min(
							timeoutMs,
							DEFAULT_NON_INTERACTIVE_PROBE_TIMEOUT_MS,
						),
						label: "login",
					},
				];

	for (const attempt of attempts) {
		const result = await runner({
			executable,
			args: [...attempt.flags, script],
			cwd,
			env: probeEnv,
			timeoutMs: attempt.timeout,
			maxBytes: MAX_SNAPSHOT_DUMP_BYTES,
		});
		if (result.timedOut || result.truncated || result.status !== 0) {
			diagnostics.push(describeProbeFailure(attempt.label, result));
			continue;
		}
		const parsed = parseRawShellDump(result.stdout, nonce, kind);
		if (parsed) {
			if (attempt.label !== "login-interactive" && kind !== "posix") {
				diagnostics.push(`fell back to ${attempt.label} shell probe`);
			}
			return { dump: parsed, diagnostics };
		}
		diagnostics.push(`${attempt.label} probe produced incomplete dump markers`);
	}

	return { diagnostics };
};
