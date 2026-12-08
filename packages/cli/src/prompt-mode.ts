import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
	InitializeResult,
	ModelListResult,
	ModelSetResult,
	RpcNotification,
	RpcRequest,
	RpcResponse,
	RunMetricsNotify,
	RunStatusNotify,
	RunSummaryNotify,
} from "@codelia/protocol";
import type {
	ModelReasoningLevel,
	RunErrorInfo,
	SandboxMode,
} from "@codelia/shared-types";
import { resolveInstallLayout, selfInvocationEnv } from "@codelia/storage";
import { writeAtifFromSessionJsonl } from "./atif";
import {
	buildJsonSchemaInstruction,
	buildJsonSchemaRepairPrompt,
	extractJsonFromModelOutput,
	type JsonSchemaObject,
	loadJsonSchemaOption,
	validateAgainstJsonSchema,
} from "./json-schema";
import type {
	PromptApprovalPolicy,
	PromptOutputFormat,
} from "./prompt-options";
import {
	createPromptOutputWriter,
	type PromptResultPayload,
	type PromptTerminationReason,
} from "./prompt-output";
import { resolveBundledRuntimeLaunch } from "./tui/launcher";

const MAX_SCHEMA_REPAIR_ATTEMPTS = 2;

const parseShellLikeArgs = (value: string): string[] => {
	const out: string[] = [];
	let current = "";
	let quote: "single" | "double" | null = null;
	let escaping = false;
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (escaping) {
			current += ch;
			escaping = false;
			continue;
		}
		if (ch === "\\" && quote !== "single") {
			escaping = true;
			continue;
		}
		if (quote === "single") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (quote === "double") {
			if (ch === '"') {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'") {
			quote = "single";
			continue;
		}
		if (ch === '"') {
			quote = "double";
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				out.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) {
		out.push(current);
	}
	return out;
};

const toLine = (value: object): string => `${JSON.stringify(value)}\n`;

const envTruthy = (value: string | undefined): boolean => {
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return (
		normalized === "1" ||
		normalized === "true" ||
		normalized === "yes" ||
		normalized === "on"
	);
};

const isRpcResponse = (value: unknown): value is RpcResponse =>
	typeof value === "object" &&
	value !== null &&
	"jsonrpc" in value &&
	"id" in value &&
	!(value as Record<string, unknown>).method;

const isRpcNotification = (value: unknown): value is RpcNotification =>
	typeof value === "object" &&
	value !== null &&
	"jsonrpc" in value &&
	"method" in value &&
	!(value as Record<string, unknown>).id;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const ALLOW_ONCE_ID_RE =
	/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\/allow_once$/u;

const handleHeadlessUiRequest = ({
	value,
	runId,
	harborShellRequested,
	harborShellAllowed,
	approvalPolicy,
	structuredApprovalAvailable,
	onApprovalDecision,
}: {
	value: unknown;
	runId: string | null;
	harborShellRequested: boolean;
	harborShellAllowed: boolean;
	approvalPolicy: PromptApprovalPolicy;
	structuredApprovalAvailable: boolean;
	onApprovalDecision: (entry: {
		request_id: string;
		title: string;
		decision: "allow_once" | "deny";
		reason: string;
	}) => void;
}): RpcResponse | undefined => {
	const request = asRecord(value);
	if (
		request?.jsonrpc !== "2.0" ||
		typeof request.id !== "string" ||
		!/^ui_[1-9]\d*$/u.test(request.id)
	) {
		return undefined;
	}
	const response = { jsonrpc: "2.0" as const, id: request.id };
	switch (request.method) {
		case "ui.confirm.request":
			return { ...response, result: { ok: false } };
		case "ui.prompt.request":
			return { ...response, result: { value: null } };
		case "ui.pick.request": {
			const params = asRecord(request.params);
			const title = typeof params?.title === "string" ? params.title : "";
			const isActiveApproval =
				runId !== null &&
				params?.run_id === runId &&
				params.approval === true &&
				(params.multi === undefined || params.multi === false) &&
				Array.isArray(params.items);

			if (harborShellRequested) {
				const choices =
					harborShellAllowed && isActiveApproval && title === "Approve shell?"
						? (params.items as unknown[])
						: [];
				const once = choices
					.map((item) => asRecord(item)?.id)
					.filter(
						(id): id is string =>
							typeof id === "string" && ALLOW_ONCE_ID_RE.test(id),
					);
				const allow = once.length === 1;
				onApprovalDecision({
					request_id: request.id,
					title,
					decision: allow ? "allow_once" : "deny",
					reason: allow ? "harbor_shell_approval" : "harbor_policy_denied",
				});
				return { ...response, result: { ids: allow ? once : [] } };
			}

			if (approvalPolicy === "approve-once") {
				// Never auto-approve unsandboxed escalations from confined sandboxes,
				// and never select persistent save_* / grant_* rules.
				const isEscalation = params?.escalation === "unsandboxed";
				const choices =
					structuredApprovalAvailable && isActiveApproval && !isEscalation
						? (params.items as unknown[])
						: [];
				const once = choices
					.map((item) => asRecord(item)?.id)
					.filter(
						(id): id is string =>
							typeof id === "string" && ALLOW_ONCE_ID_RE.test(id),
					);
				const allow = once.length === 1;
				onApprovalDecision({
					request_id: request.id,
					title,
					decision: allow ? "allow_once" : "deny",
					reason: isEscalation
						? "unsandboxed_escalation_denied"
						: allow
							? "approval_policy_approve_once"
							: "no_allow_once_choice",
				});
				return { ...response, result: { ids: allow ? once : [] } };
			}

			onApprovalDecision({
				request_id: request.id,
				title,
				decision: "deny",
				reason: "approval_policy_deny",
			});
			return { ...response, result: { ids: [] } };
		}
		default:
			return undefined;
	}
};

export type PromptRunOptions = {
	prompt: string;
	sandboxMode?: SandboxMode;
	harborShellApproval?: boolean;
	outputFormat?: PromptOutputFormat;
	model?: string;
	reasoning?: ModelReasoningLevel;
	cwd?: string;
	resumeSessionId?: string;
	maxTurns?: number;
	maxBudgetUsd?: number;
	jsonSchemaRaw?: string;
	approvalPolicy?: PromptApprovalPolicy;
};

type PromptModeAtifWriteOptions = {
	atifOut: string | undefined;
	sessionLogPath: string | null;
	runId: string | null;
	sandboxModeRequested?: string;
	sandboxModeReported?:
		| NonNullable<InitializeResult["sandbox_mode"]>["value"]
		| null;
};

export const writePromptModeAtif = async ({
	atifOut,
	sessionLogPath,
	runId,
	sandboxModeRequested,
	sandboxModeReported,
}: PromptModeAtifWriteOptions): Promise<"skipped" | "written"> => {
	if (!atifOut) {
		return "skipped";
	}
	if (!sessionLogPath || !runId) {
		throw new Error("CODELIA_ATIF_OUT was set but session log path is missing");
	}
	await writeAtifFromSessionJsonl({
		sessionLogPath,
		runId,
		outPath: atifOut,
		...(sandboxModeRequested
			? {
					extra: {
						sandbox_mode_requested: sandboxModeRequested,
						sandbox_mode: sandboxModeReported ?? null,
					},
				}
			: {}),
	});
	return "written";
};

const resolveModelSelection = (
	rawModel: string,
	knownProviders: readonly string[],
	fallbackProvider: string,
): { provider: string; name: string } => {
	const trimmed = rawModel.trim();
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex > 0) {
		const prefix = trimmed.slice(0, slashIndex);
		const rest = trimmed.slice(slashIndex + 1).trim();
		if (knownProviders.includes(prefix) && rest.length > 0) {
			return { provider: prefix, name: rest };
		}
	}
	return { provider: fallbackProvider, name: trimmed };
};

export const runPromptMode = async (
	options: PromptRunOptions,
): Promise<number> => {
	const outputFormat: PromptOutputFormat = options.outputFormat ?? "text";
	const approvalPolicy: PromptApprovalPolicy = options.approvalPolicy ?? "deny";
	const emitProgressToStderr = envTruthy(
		process.env.CODELIA_PROMPT_PROGRESS_STDERR,
	);
	const output = createPromptOutputWriter({
		format: outputFormat,
		emitProgressToStderr,
	});
	const atifOut = process.env.CODELIA_ATIF_OUT?.trim();
	const harborShellRequested =
		options.harborShellApproval === true &&
		options.sandboxMode === "full-access" &&
		process.env.CODELIA_HARBOR_SHELL_APPROVAL === "1";
	const wantsStructuredApproval =
		harborShellRequested || approvalPolicy === "approve-once";

	const emitFatalResult = (message: string, exitCode = 1): number => {
		if (outputFormat === "json" || outputFormat === "stream-json") {
			output.emitResult({
				schema_version: 1,
				type: "result",
				status: "error",
				is_error: true,
				exit_code: exitCode,
				session_id: options.resumeSessionId ?? null,
				run_id: null,
				sandbox_mode: {
					requested: options.sandboxMode ?? null,
					applied: null,
				},
				approval_policy: approvalPolicy,
				result: "",
				error: { message },
			});
		} else {
			console.error(`Prompt run failed: ${message}`);
		}
		return exitCode;
	};

	let resolvedCwd: string | undefined;
	if (options.cwd !== undefined) {
		try {
			resolvedCwd = await realpath(options.cwd);
			if (!(await stat(resolvedCwd)).isDirectory()) throw new Error();
		} catch {
			return emitFatalResult(
				`Working directory must be an accessible directory: ${options.cwd}`,
			);
		}
	}

	let jsonSchema: JsonSchemaObject | undefined;
	if (options.jsonSchemaRaw !== undefined) {
		try {
			jsonSchema = await loadJsonSchemaOption(
				options.jsonSchemaRaw,
				resolvedCwd ?? process.cwd(),
			);
		} catch (error) {
			return emitFatalResult(
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	const bundledRuntime = resolveBundledRuntimeLaunch(process.env);
	const runtimeCmd =
		bundledRuntime?.command ??
		process.env.CODELIA_RUNTIME_CMD ??
		process.execPath;
	const runtimeArgs = bundledRuntime
		? [...bundledRuntime.args]
		: parseShellLikeArgs(
				process.env.CODELIA_RUNTIME_ARGS ?? "packages/runtime/src/index.ts",
			);
	if (runtimeArgs.length === 0) {
		runtimeArgs.push("packages/runtime/src/index.ts");
	}
	if (resolvedCwd) {
		runtimeArgs.push("--cwd", resolvedCwd);
	}
	if (options.sandboxMode) {
		runtimeArgs.push("--sandbox-mode", options.sandboxMode);
	}

	const child = spawn(runtimeCmd, runtimeArgs, {
		cwd: resolvedCwd,
		env:
			resolveInstallLayout() === "standalone" ||
			process.versions.bun ||
			/^bun(?:\.exe)?$/i.test(path.basename(runtimeCmd))
				? selfInvocationEnv(process.env)
				: process.env,
		stdio: ["pipe", "pipe", "pipe"],
	});

	let buffer = "";
	let nextRequestSeq = 0;
	let runId: string | null = null;
	let sessionId: string | null = options.resumeSessionId ?? null;
	let reportedSandbox: SandboxMode | null = null;
	let harborShellAllowed = false;
	let structuredApprovalAvailable = false;
	let sessionLogPath: string | null = null;
	let finalText = "";
	let terminalStatus: "completed" | "error" | "cancelled" | null = null;
	let terminalMessage: string | undefined;
	let terminalErrorInfo: RunErrorInfo | undefined;
	let terminationReason: PromptTerminationReason | undefined;
	const telemetryBox: { summary: RunSummaryNotify | null } = { summary: null };
	let resolvedModel:
		| { provider?: string; name?: string; reasoning?: string }
		| undefined;
	let initEmitted = false;
	let activeRunSettler: (() => void) | null = null;
	let atifWritten = false;
	let atifWriteInFlight: Promise<"skipped" | "written"> | null = null;

	const pendingResponses = new Map<
		string,
		{ resolve: (value: RpcResponse) => void; reject: (error: Error) => void }
	>();

	let startupFailure: Error | null = null;
	const failPending = (error: Error): void => {
		if (startupFailure) return;
		startupFailure = error;
		for (const pending of pendingResponses.values()) {
			pending.reject(error);
		}
		pendingResponses.clear();
		activeRunSettler?.();
	};

	const sendMessage = (request: RpcRequest | RpcResponse): void => {
		if (startupFailure) {
			throw startupFailure;
		}
		child.stdin.write(toLine(request));
	};

	const sendRpc = (
		method: string,
		params?: unknown,
		customId?: string,
	): Promise<RpcResponse> => {
		if (startupFailure) {
			return Promise.reject(startupFailure);
		}
		const id = customId ?? `req-${++nextRequestSeq}`;
		const promise = new Promise<RpcResponse>((resolve, reject) => {
			pendingResponses.set(id, { resolve, reject });
		});
		sendMessage({
			jsonrpc: "2.0",
			id,
			method,
			...(params !== undefined ? { params } : {}),
		});
		return promise;
	};

	const writeAtifOnce = async (): Promise<"skipped" | "written"> => {
		if (atifWritten) {
			return "written";
		}
		atifWriteInFlight ??= writePromptModeAtif({
			atifOut,
			sessionLogPath,
			runId,
			sandboxModeRequested: options.sandboxMode,
			sandboxModeReported: reportedSandbox,
		});
		const result = await atifWriteInFlight;
		if (result === "written") {
			atifWritten = true;
		}
		return result;
	};

	const signalNumbers = {
		SIGHUP: 1,
		SIGINT: 2,
		SIGTERM: 15,
	} satisfies Partial<Record<NodeJS.Signals, number>>;
	const handledSignals = Object.keys(signalNumbers) as Array<
		keyof typeof signalNumbers
	>;
	const handleTerminationSignal = (signal: NodeJS.Signals): void => {
		void (async () => {
			try {
				await writeAtifOnce();
			} catch (error) {
				console.error(
					`Failed to write partial ATIF trajectory on ${signal}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			} finally {
				if (!child.killed) {
					child.kill(signal);
				}
				process.exit(
					128 + (signalNumbers[signal as keyof typeof signalNumbers] ?? 1),
				);
			}
		})();
	};
	for (const signal of handledSignals) {
		process.once(signal, handleTerminationSignal);
	}
	const cleanupSignalHandlers = (): void => {
		for (const signal of handledSignals) {
			process.removeListener(signal, handleTerminationSignal);
		}
	};

	const maybeTrackRunLifecycle = (value: unknown): void => {
		if (!isRpcNotification(value)) return;
		if (value.method === "run.status") {
			const params = (value.params ?? {}) as Partial<RunStatusNotify>;
			if (!runId || params.run_id !== runId) return;
			if (
				params.status === "completed" ||
				params.status === "error" ||
				params.status === "cancelled"
			) {
				terminalStatus = params.status;
				terminalMessage = params.message;
				terminalErrorInfo = params.error;
				if (params.error?.code === "budget_exceeded") {
					terminationReason = "budget_exceeded";
				}
				activeRunSettler?.();
			}
			return;
		}
		if (value.method === "run.summary") {
			const params = value.params as RunSummaryNotify | undefined;
			if (params && runId && params.run_id === runId) {
				telemetryBox.summary = params;
			}
			return;
		}
		if (value.method === "run.metrics") {
			const params = value.params as RunMetricsNotify | undefined;
			if (params && runId && params.run_id === runId) {
				output.emitMetrics(params);
			}
			return;
		}
		if (value.method === "run.end") {
			const params = (value.params ?? {}) as {
				run_id?: string;
				final?: string;
			};
			if (!runId || params.run_id !== runId) return;
			if (typeof params.final === "string") {
				finalText = params.final;
			}
			return;
		}
		if (value.method === "agent.event") {
			const params = (value.params ?? {}) as {
				run_id?: string;
				seq?: number;
				event?: {
					type?: string;
					content?: string;
					delta?: string;
					stream_id?: string;
					index?: number;
					termination_reason?: string;
				} & Record<string, unknown>;
			};
			if (!runId || params.run_id !== runId || !params.event) return;
			const event = params.event;
			if (event.type === "text.delta" || event.type === "reasoning.delta") {
				if (
					typeof event.delta === "string" &&
					typeof event.stream_id === "string" &&
					typeof event.index === "number"
				) {
					output.emitDelta({
						kind: event.type === "text.delta" ? "text" : "reasoning",
						delta: event.delta,
						stream_id: event.stream_id,
						index: event.index,
					});
				}
				return;
			}
			if (event.type === "final") {
				if (typeof event.content === "string") {
					finalText = event.content;
				}
				if (
					event.termination_reason === "normal" ||
					event.termination_reason === "max_steps" ||
					event.termination_reason === "permission_denied"
				) {
					terminationReason = event.termination_reason;
				}
			}
			output.emitEvent(runId, params.seq, event);
		}
	};

	child.on("error", (error) => {
		failPending(
			error instanceof Error
				? error
				: new Error(`runtime process error: ${String(error)}`),
		);
	});
	child.on("close", (code, signal) => {
		if (terminalStatus) return;
		failPending(
			new Error(
				`runtime exited before completion (code=${String(code)} signal=${String(signal)})`,
			),
		);
	});
	child.stdin.on("error", (error) => {
		failPending(
			error instanceof Error
				? error
				: new Error(`runtime stdin error: ${String(error)}`),
		);
	});

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line.length > 0) {
				try {
					const parsed = JSON.parse(line) as unknown;
					if (isRpcResponse(parsed)) {
						const idKey = String(parsed.id);
						const pending = pendingResponses.get(idKey);
						if (pending) {
							pendingResponses.delete(idKey);
							if (idKey.startsWith("run-")) {
								const result = asRecord(parsed.result);
								if (typeof result?.run_id === "string") {
									runId = result.run_id;
								}
								if (typeof result?.session_id === "string") {
									sessionId = result.session_id;
								}
								if (idKey === "run-1" && !initEmitted && runId) {
									initEmitted = true;
									output.emitInit({
										session_id: sessionId,
										run_id: runId,
										...(resolvedModel ? { model: resolvedModel } : {}),
										sandbox_mode: {
											requested: options.sandboxMode ?? null,
											applied: reportedSandbox,
										},
										approval_policy: approvalPolicy,
									});
								}
							}
							pending.resolve(parsed);
						}
					}
					if (wantsStructuredApproval) {
						const response = handleHeadlessUiRequest({
							value: parsed,
							runId: terminalStatus ? null : runId,
							harborShellRequested,
							harborShellAllowed,
							approvalPolicy,
							structuredApprovalAvailable,
							onApprovalDecision: (entry) => output.emitApproval(entry),
						});
						if (response) sendMessage(response);
					}
					maybeTrackRunLifecycle(parsed);
				} catch {
					// ignore invalid line
				}
			}
			index = buffer.indexOf("\n");
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		process.stderr.write(chunk);
	});

	let runSequence = 0;
	let structuredOutput: unknown;
	let schemaValidationError: string | undefined;
	const overallStartedAtMs = performance.now();

	const executeOneRun = async (
		text: string,
		overrides: {
			resumeSession?: string;
			maxSteps?: number;
			maxBudgetUsd?: number;
		} = {},
	): Promise<void> => {
		runSequence += 1;
		runId = null;
		finalText = "";
		terminalStatus = null;
		terminalMessage = undefined;
		terminalErrorInfo = undefined;
		terminationReason = undefined;
		telemetryBox.summary = null;

		const runResp = await sendRpc(
			"run.start",
			{
				input: { type: "text", text },
				...(overrides.resumeSession
					? { session_id: overrides.resumeSession }
					: {}),
				...(overrides.maxSteps !== undefined
					? { max_steps: overrides.maxSteps }
					: {}),
				...(overrides.maxBudgetUsd !== undefined
					? { max_budget_usd: overrides.maxBudgetUsd }
					: {}),
			},
			`run-${runSequence}`,
		);
		if (runResp.error) {
			throw new Error(`run.start failed: ${runResp.error.message}`);
		}
		const runResult = asRecord(runResp.result);
		if (typeof runResult?.run_id === "string") {
			runId = runResult.run_id;
		}
		if (typeof runResult?.session_id === "string") {
			sessionId = runResult.session_id;
		}
		if (typeof runResult?.session_log_path === "string") {
			sessionLogPath = runResult.session_log_path;
		}
		if (!runId) {
			throw new Error("run.start did not return run_id");
		}
		if (runSequence === 1 && !initEmitted) {
			initEmitted = true;
			output.emitInit({
				session_id: sessionId,
				run_id: runId,
				...(resolvedModel ? { model: resolvedModel } : {}),
				sandbox_mode: {
					requested: options.sandboxMode ?? null,
					applied: reportedSandbox,
				},
				approval_policy: approvalPolicy,
			});
		}

		await new Promise<void>((resolve, reject) => {
			if (terminalStatus) {
				resolve();
				return;
			}
			if (startupFailure) {
				reject(startupFailure);
				return;
			}
			activeRunSettler = () => {
				activeRunSettler = null;
				if (terminalStatus) {
					resolve();
				} else if (startupFailure) {
					reject(startupFailure);
				}
			};
		});
	};

	try {
		const initResponse = await sendRpc(
			"initialize",
			{
				protocol_version: "0",
				client: { name: "codelia-cli-prompt", version: "0.1.0" },
				ui_capabilities: {
					supports_confirm: false,
					supports_prompt: false,
					supports_pick: wantsStructuredApproval,
					...(wantsStructuredApproval
						? { supports_structured_approval: true }
						: {}),
					...(outputFormat === "stream-json"
						? { supports_text_delta: true }
						: {}),
				},
			},
			"init-1",
		);
		if (initResponse.error) {
			throw new Error(`initialize failed: ${initResponse.error.message}`);
		}

		const init = initResponse.result as InitializeResult | undefined;
		const mode = init?.sandbox_mode?.value;
		reportedSandbox =
			mode === "readonly" ||
			mode === "workspace-write" ||
			mode === "full-access"
				? mode
				: null;
		structuredApprovalAvailable =
			init?.server_capabilities?.supports_structured_approval === true;
		harborShellAllowed =
			harborShellRequested &&
			structuredApprovalAvailable &&
			reportedSandbox === "full-access";

		// Bind resumed session BEFORE any session-scope model.set per protocol invariant.
		if (options.resumeSessionId) {
			const openResponse = await sendRpc("session.open", {
				session_id: options.resumeSessionId,
			});
			if (openResponse.error) {
				throw new Error(`session.open failed: ${openResponse.error.message}`);
			}
			sessionId = options.resumeSessionId;
		}

		if (options.model || options.reasoning) {
			const knownProviders = init?.model_providers ?? [];
			let activeProvider = knownProviders[0] ?? "openai";
			let activeModelName: string | undefined;
			const listResp = await sendRpc("model.list", {});
			if (!listResp.error) {
				const list = listResp.result as ModelListResult | undefined;
				if (list?.provider) activeProvider = list.provider;
				if (list?.current) activeModelName = list.current;
			}
			const selection = options.model
				? resolveModelSelection(options.model, knownProviders, activeProvider)
				: activeModelName
					? { provider: activeProvider, name: activeModelName }
					: null;
			if (!selection) {
				throw new Error(
					"--reasoning requires an active configured model or explicit --model",
				);
			}
			const setResp = await sendRpc("model.set", {
				provider: selection.provider,
				name: selection.name,
				...(options.reasoning ? { reasoning: options.reasoning } : {}),
				scope: "session",
			});
			if (setResp.error) {
				throw new Error(`model.set failed: ${setResp.error.message}`);
			}
			const setResult = setResp.result as ModelSetResult | undefined;
			resolvedModel = {
				provider: setResult?.provider ?? selection.provider,
				name: setResult?.name ?? selection.name,
				...((setResult?.reasoning ?? options.reasoning)
					? { reasoning: setResult?.reasoning ?? options.reasoning }
					: {}),
			};
		}

		const initialPrompt = jsonSchema
			? `${options.prompt}\n\n${buildJsonSchemaInstruction(jsonSchema)}`
			: options.prompt;

		await executeOneRun(initialPrompt, {
			resumeSession: options.resumeSessionId,
			maxSteps: options.maxTurns,
			maxBudgetUsd: options.maxBudgetUsd,
		});

		if (jsonSchema && terminalStatus === "completed") {
			let remainingBudget = options.maxBudgetUsd;
			const updateRemainingBudget = () => {
				if (remainingBudget === undefined) return;
				const spent = telemetryBox.summary?.run?.total_cost_usd;
				if (typeof spent === "number" && Number.isFinite(spent)) {
					remainingBudget = Math.max(0, remainingBudget - spent);
				}
			};
			for (
				let attempt = 0;
				attempt <= MAX_SCHEMA_REPAIR_ATTEMPTS;
				attempt += 1
			) {
				const extracted = extractJsonFromModelOutput(finalText);
				const validationErrors = extracted.ok
					? validateAgainstJsonSchema(extracted.value, jsonSchema)
					: [extracted.error];
				if (extracted.ok && validationErrors.length === 0) {
					structuredOutput = extracted.value;
					finalText = extracted.canonical;
					schemaValidationError = undefined;
					break;
				}
				schemaValidationError = validationErrors.join("; ");
				updateRemainingBudget();
				const canRepair =
					attempt < MAX_SCHEMA_REPAIR_ATTEMPTS &&
					terminationReason !== "max_steps" &&
					(remainingBudget === undefined || remainingBudget > 0);
				if (!canRepair) {
					break;
				}
				await executeOneRun(
					buildJsonSchemaRepairPrompt(jsonSchema, validationErrors),
					{
						resumeSession: sessionId ?? undefined,
						maxSteps: 1,
						...(remainingBudget !== undefined
							? { maxBudgetUsd: remainingBudget }
							: {}),
					},
				);
				if (terminalStatus !== "completed") {
					break;
				}
			}
		}
	} catch (error) {
		cleanupSignalHandlers();
		if (!child.killed) {
			child.kill();
		}
		return emitFatalResult(
			error instanceof Error ? error.message : String(error),
			1,
		);
	} finally {
		if (!child.killed) {
			child.kill();
		}
	}

	const finalSummary = telemetryBox.summary;
	const durationMs =
		finalSummary?.duration_ms ??
		Math.max(0, Math.round(performance.now() - overallStartedAtMs));

	if (terminalStatus === "completed" && !schemaValidationError) {
		try {
			await writeAtifOnce();
		} catch (error) {
			cleanupSignalHandlers();
			return emitFatalResult(
				`Failed to write ATIF trajectory: ${error instanceof Error ? error.message : String(error)}`,
				1,
			);
		}
		cleanupSignalHandlers();
		const payload: PromptResultPayload = {
			schema_version: 1,
			type: "result",
			status: "completed",
			is_error: false,
			exit_code: 0,
			session_id: sessionId,
			run_id: runId,
			...(resolvedModel ? { model: resolvedModel } : {}),
			sandbox_mode: {
				requested: options.sandboxMode ?? null,
				applied: reportedSandbox,
			},
			approval_policy: approvalPolicy,
			result: finalText,
			...(jsonSchema ? { structured_output: structuredOutput } : {}),
			termination_reason: terminationReason ?? "normal",
			duration_ms: durationMs,
			...(finalSummary
				? {
						usage: finalSummary.run,
						cost_usd: finalSummary.run.total_cost_usd ?? null,
						session_usage: finalSummary.session,
					}
				: {}),
		};
		output.emitResult(payload);
		return 0;
	}

	try {
		await writeAtifOnce();
	} catch (error) {
		console.error(
			`Failed to write partial ATIF trajectory: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	cleanupSignalHandlers();

	const isSchemaFailure =
		terminalStatus === "completed" && Boolean(schemaValidationError);
	const exitCode = terminalStatus === "cancelled" ? 130 : 1;
	const errorMessage = isSchemaFailure
		? `Output did not match --json-schema: ${schemaValidationError}`
		: (terminalErrorInfo?.message ?? terminalMessage ?? "Prompt run failed");

	const payload: PromptResultPayload = {
		schema_version: 1,
		type: "result",
		status: isSchemaFailure ? "error" : (terminalStatus ?? "error"),
		is_error: true,
		exit_code: exitCode,
		session_id: sessionId,
		run_id: runId,
		...(resolvedModel ? { model: resolvedModel } : {}),
		sandbox_mode: {
			requested: options.sandboxMode ?? null,
			applied: reportedSandbox,
		},
		approval_policy: approvalPolicy,
		result: finalText,
		termination_reason: isSchemaFailure
			? "schema_validation_failed"
			: terminationReason,
		duration_ms: durationMs,
		...(finalSummary
			? {
					usage: finalSummary.run,
					cost_usd: finalSummary.run.total_cost_usd ?? null,
					session_usage: finalSummary.session,
				}
			: {}),
		error: {
			message: errorMessage,
			...(terminalErrorInfo ? { info: terminalErrorInfo } : {}),
		},
	};
	output.emitResult(payload);
	return exitCode;
};
