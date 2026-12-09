import type { HookEventName } from "@codelia/config";
import { resolveConfinedEnvironment } from "../permissions/user-shell/env-filter";

export const HOOK_MAX_STDOUT_BYTES = 64 * 1024;
export const HOOK_MAX_STDERR_BYTES = 16 * 1024;

export type ParsedHookJsonOutput = Readonly<{
	block?: boolean;
	reason?: string;
	stopTurn?: boolean;
	additionalContext?: string;
	ignoredFields?: readonly string[];
}>;

const HOST_ESSENTIAL_ENV_KEYS = [
	"PATH",
	"HOME",
	"TMPDIR",
	"USERPROFILE",
	"SystemRoot",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const captureBoundedStream = (
	stream: NodeJS.ReadableStream,
	maxBytes: number,
): { read: () => { text: string; truncated: boolean } } => {
	const chunks: Buffer[] = [];
	let total = 0;
	let truncated = false;
	stream.on("data", (data: Buffer | string) => {
		const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
		if (truncated) return;
		if (total + chunk.length <= maxBytes) {
			chunks.push(chunk);
			total += chunk.length;
		} else {
			const remaining = maxBytes - total;
			if (remaining > 0) {
				chunks.push(chunk.subarray(0, remaining));
				total += remaining;
			}
			truncated = true;
		}
	});
	return {
		read: () => ({
			text: Buffer.concat(chunks, total).toString("utf8"),
			truncated,
		}),
	};
};

export const buildHookSubprocessEnv = (
	event: HookEventName,
	workspaceRoot: string,
	sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> => {
	const filtered = resolveConfinedEnvironment(sourceEnv, {
		inherit: "filtered",
	});
	const env: Record<string, string> = {
		...filtered.env,
		CODELIA_PROJECT_DIR: workspaceRoot,
		CODELIA_HOOK_EVENT: event,
	};
	for (const key of HOST_ESSENTIAL_ENV_KEYS) {
		const value = sourceEnv[key];
		if (
			typeof value === "string" &&
			value.length > 0 &&
			!value.includes("\0")
		) {
			env[key] = value;
		}
	}
	return env;
};

export const parseHookStdoutJson = (
	rawStdout: string,
): { ok: true; parsed?: ParsedHookJsonOutput } | { ok: false } => {
	const trimmed = rawStdout.trim();
	if (trimmed.length === 0) return { ok: true };
	if (!trimmed.startsWith("{")) return { ok: true };

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { ok: false };
	}
	if (!isRecord(parsed)) return { ok: false };

	const ignoredFields: string[] = [];
	if ("updatedInput" in parsed) ignoredFields.push("updatedInput");

	let block = parsed.decision === "block";
	let reason =
		typeof parsed.reason === "string" && parsed.reason.trim().length > 0
			? parsed.reason.trim()
			: undefined;
	const stopTurn = parsed.continue === false;
	if (stopTurn) {
		block = true;
		if (
			!reason &&
			typeof parsed.stopReason === "string" &&
			parsed.stopReason.trim().length > 0
		) {
			reason = parsed.stopReason.trim();
		}
	}
	let additionalContext =
		typeof parsed.additionalContext === "string" &&
		parsed.additionalContext.trim().length > 0
			? parsed.additionalContext.trim()
			: undefined;

	if (isRecord(parsed.hookSpecificOutput)) {
		const specific = parsed.hookSpecificOutput;
		if ("updatedInput" in specific) {
			ignoredFields.push("hookSpecificOutput.updatedInput");
		}
		if (specific.permissionDecision === "deny") {
			block = true;
			if (
				!reason &&
				typeof specific.permissionDecisionReason === "string" &&
				specific.permissionDecisionReason.trim().length > 0
			) {
				reason = specific.permissionDecisionReason.trim();
			}
		} else if (
			specific.permissionDecision === "allow" ||
			specific.permissionDecision === "ask"
		) {
			ignoredFields.push(
				`hookSpecificOutput.permissionDecision:${specific.permissionDecision}`,
			);
		}
		if (
			!additionalContext &&
			typeof specific.additionalContext === "string" &&
			specific.additionalContext.trim().length > 0
		) {
			additionalContext = specific.additionalContext.trim();
		}
	}

	return {
		ok: true,
		parsed: Object.freeze({
			...(block ? { block: true } : {}),
			...(reason ? { reason } : {}),
			...(stopTurn ? { stopTurn: true } : {}),
			...(additionalContext ? { additionalContext } : {}),
			...(ignoredFields.length > 0
				? { ignoredFields: Object.freeze(ignoredFields) }
				: {}),
		}),
	};
};
