import type { Readable } from "node:stream";
import {
	MODEL_REASONING_LEVELS,
	type ModelReasoningLevel,
	parseSandboxMode,
	type SandboxMode,
} from "@codelia/shared-types";

export type PromptOutputFormat = "text" | "json" | "stream-json";
export type PromptApprovalPolicy = "deny" | "approve-once";

export type ParsedPromptCliOptions = {
	inlinePrompt?: string;
	explicitStdin: boolean;
	outputFormat: PromptOutputFormat;
	model?: string;
	reasoning?: ModelReasoningLevel;
	cwd?: string;
	resumeSessionId?: string;
	maxTurns?: number;
	maxBudgetUsd?: number;
	jsonSchemaRaw?: string;
	sandboxMode?: SandboxMode;
	approvalPolicy: PromptApprovalPolicy;
	harborShellApproval: boolean;
};

const VALID_OUTPUT_FORMATS: readonly PromptOutputFormat[] = [
	"text",
	"json",
	"stream-json",
];

const VALID_APPROVAL_POLICIES: readonly PromptApprovalPolicy[] = [
	"deny",
	"approve-once",
];

const DEFAULT_MAX_STDIN_BYTES = 10 * 1024 * 1024;

const readOptionValue = (
	args: readonly string[],
	index: number,
	flag: string,
	inlineValue: string | undefined,
): { value: string; nextIndex: number } => {
	if (inlineValue !== undefined) {
		return { value: inlineValue, nextIndex: index };
	}
	const next = args[index + 1];
	if (next === undefined || next === "--") {
		throw new Error(`${flag} requires a value`);
	}
	return { value: next, nextIndex: index + 1 };
};

export const parsePromptCliArgs = (
	args: readonly string[],
): ParsedPromptCliOptions => {
	let inlinePrompt: string | undefined;
	let explicitStdin = false;
	let sawPromptFlag = false;
	let outputFormat: PromptOutputFormat = "text";
	let model: string | undefined;
	let reasoning: ModelReasoningLevel | undefined;
	let cwd: string | undefined;
	let resumeSessionId: string | undefined;
	let maxTurns: number | undefined;
	let maxBudgetUsd: number | undefined;
	let jsonSchemaRaw: string | undefined;
	let sandboxMode: SandboxMode | undefined;
	let approvalPolicy: PromptApprovalPolicy = "deny";
	let harborShellApproval = false;

	for (let i = 0; i < args.length; i += 1) {
		const current = args[i];
		if (current === "--") {
			break;
		}
		if (
			current === "-p" ||
			current === "--prompt" ||
			current.startsWith("--prompt=")
		) {
			sawPromptFlag = true;
			if (current.startsWith("--prompt=")) {
				const value = current.slice("--prompt=".length);
				if (value === "" || value === "-") {
					explicitStdin = true;
				} else {
					inlinePrompt = value;
				}
				continue;
			}
			const next = args[i + 1];
			if (next === undefined || next === "--") {
				explicitStdin = true;
				continue;
			}
			if (next === "-") {
				explicitStdin = true;
				i += 1;
				continue;
			}
			// Preserve security invariant: the token immediately following -p/--prompt
			// is consumed as prompt text so arbitrary prompt strings starting with --
			// cannot accidentally activate flags like --sandbox-mode or --harbor-shell-approval.
			inlinePrompt = next;
			i += 1;
			continue;
		}
		if (current === "--harbor-shell-approval") {
			harborShellApproval = true;
			continue;
		}
		const eqIndex = current.indexOf("=");
		const flag = eqIndex >= 0 ? current.slice(0, eqIndex) : current;
		const inlineValue = eqIndex >= 0 ? current.slice(eqIndex + 1) : undefined;

		switch (flag) {
			case "--output-format": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const trimmed = value.trim() as PromptOutputFormat;
				if (!VALID_OUTPUT_FORMATS.includes(trimmed)) {
					throw new Error(
						`Invalid --output-format (expected ${VALID_OUTPUT_FORMATS.join("|")})`,
					);
				}
				outputFormat = trimmed;
				continue;
			}
			case "--sandbox-mode": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const parsed = parseSandboxMode(value.trim());
				if (!parsed) {
					throw new Error(
						"Invalid --sandbox-mode (expected readonly|workspace-write|full-access)",
					);
				}
				sandboxMode = parsed;
				continue;
			}
			case "--approval-policy": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const trimmed = value.trim() as PromptApprovalPolicy;
				if (!VALID_APPROVAL_POLICIES.includes(trimmed)) {
					throw new Error(
						`Invalid --approval-policy (expected ${VALID_APPROVAL_POLICIES.join("|")})`,
					);
				}
				approvalPolicy = trimmed;
				continue;
			}
			case "--model": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const trimmed = value.trim();
				if (!trimmed) throw new Error("--model requires a non-empty value");
				model = trimmed;
				continue;
			}
			case "--reasoning": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const trimmed = value.trim().toLowerCase() as ModelReasoningLevel;
				if (!(MODEL_REASONING_LEVELS as readonly string[]).includes(trimmed)) {
					throw new Error(
						`Invalid --reasoning (expected ${MODEL_REASONING_LEVELS.join("|")})`,
					);
				}
				reasoning = trimmed;
				continue;
			}
			case "--cwd": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				if (!value.trim()) throw new Error("--cwd requires a non-empty path");
				cwd = value;
				continue;
			}
			case "-r":
			case "--resume": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const trimmed = value.trim();
				if (!trimmed || trimmed.startsWith("-")) {
					throw new Error(
						"--resume requires a session_id in headless -p/--prompt mode",
					);
				}
				resumeSessionId = trimmed;
				continue;
			}
			case "--max-turns": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const parsed = Number(value.trim());
				if (!Number.isInteger(parsed) || parsed < 1) {
					throw new Error("--max-turns must be a positive integer");
				}
				maxTurns = parsed;
				continue;
			}
			case "--max-budget-usd": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				const parsed = Number(value.trim());
				if (!Number.isFinite(parsed) || parsed <= 0) {
					throw new Error("--max-budget-usd must be a positive number");
				}
				maxBudgetUsd = parsed;
				continue;
			}
			case "--json-schema": {
				const { value, nextIndex } = readOptionValue(
					args,
					i,
					flag,
					inlineValue,
				);
				i = nextIndex;
				if (!value.trim()) {
					throw new Error("--json-schema requires a JSON object or @file path");
				}
				jsonSchemaRaw = value;
				continue;
			}
			default:
				throw new Error(`Unknown headless prompt option: ${current}`);
		}
	}

	if (!sawPromptFlag) {
		throw new Error("Prompt mode requires -p/--prompt");
	}

	return {
		...(inlinePrompt !== undefined ? { inlinePrompt } : {}),
		explicitStdin,
		outputFormat,
		...(model ? { model } : {}),
		...(reasoning ? { reasoning } : {}),
		...(cwd ? { cwd } : {}),
		...(resumeSessionId ? { resumeSessionId } : {}),
		...(maxTurns !== undefined ? { maxTurns } : {}),
		...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
		...(jsonSchemaRaw !== undefined ? { jsonSchemaRaw } : {}),
		...(sandboxMode ? { sandboxMode } : {}),
		approvalPolicy,
		harborShellApproval,
	};
};

export const readPipedStdin = async (
	stream: Readable = process.stdin,
	options: { isTTY?: boolean; maxBytes?: number } = {},
): Promise<string> => {
	const isTTY =
		options.isTTY ?? Boolean((stream as Readable & { isTTY?: boolean }).isTTY);
	if (isTTY || stream.readableEnded || stream.destroyed) {
		return "";
	}
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_STDIN_BYTES;
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	for await (const chunk of stream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		totalBytes += buf.length;
		if (totalBytes > maxBytes) {
			throw new Error(
				`Piped stdin exceeds maximum allowed size (${maxBytes} bytes)`,
			);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks).toString("utf8");
};

export const combinePromptAndStdin = (
	inlinePrompt: string | undefined,
	stdinText: string,
): string => {
	const trimmedInline = inlinePrompt?.trim() ?? "";
	const trimmedStdin = stdinText.trim();
	if (!trimmedInline && !trimmedStdin) {
		throw new Error("Prompt is required via -p/--prompt or stdin");
	}
	if (!trimmedInline) {
		return trimmedStdin;
	}
	if (!trimmedStdin) {
		return trimmedInline;
	}
	return `${trimmedInline}\n\n${trimmedStdin}`;
};
