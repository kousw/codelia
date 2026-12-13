import {
	type Agent,
	type ChatInvokeUsage,
	estimateUsageCostUsd,
	type SessionStateStore,
} from "@codelia/core";
import type { RunInput } from "@codelia/protocol";
import { resolveAutoSessionTitle } from "./config";
import { userInputText } from "./user-input-text";

const TITLE_TIMEOUT_MS = 30_000;

type TitleRequest = {
	agent: Pick<Agent, "generateSessionTitle" | "getModelCost">;
	input: RunInput;
	workspace: string;
	sessionId: string;
	store: SessionStateStore;
	signal: AbortSignal;
	metered: boolean;
	onUsage: (call: {
		usage: ChatInvokeUsage;
		model: string;
		cost_usd: number | null;
	}) => void;
	log: (message: string) => void;
};

function displayTitle(text: string): string {
	const line = text
		.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
		.replace(/\s+/gu, " ")
		.trimStart();
	return line.match(/^.{0,72}/u)?.[0].trimEnd() ?? "";
}

async function generate(
	request: TitleRequest,
	signal: AbortSignal,
): Promise<void> {
	const { store, sessionId, agent } = request;
	if (
		!store.replaceTitle ||
		!(await resolveAutoSessionTitle(request.workspace))
	)
		return;
	const prompt = userInputText(request.input, { tuiShellPrefix: true });
	if (!prompt) return;
	const preview = displayTitle(prompt);
	if (!preview || signal.aborted) return;
	if (!(await store.replaceTitle(sessionId, null, preview)) || signal.aborted)
		return;

	const { title, usage } = await agent.generateSessionTitle(prompt, signal);
	if (signal.aborted) return;
	if (usage)
		request.onUsage({
			usage,
			model: usage.model,
			cost_usd: request.metered
				? estimateUsageCostUsd(usage, agent.getModelCost())
				: null,
		});
	const formatted = displayTitle(title);
	if (formatted && formatted !== preview)
		await store.replaceTitle(sessionId, preview, formatted);
}

/** One owner per bound session. The title may outlive its originating run. */
export class SessionTitleJob {
	private controller?: AbortController;

	start(request: TitleRequest): void {
		this.cancel();
		const controller = new AbortController();
		this.controller = controller;
		const signal = AbortSignal.any([
			controller.signal,
			request.signal,
			AbortSignal.timeout(TITLE_TIMEOUT_MS),
		]);
		void generate(request, signal)
			.catch(() => {
				// Optional metadata cannot fail the turn. Never log provider payloads.
				if (!signal.aborted)
					request.log("Session title unavailable; keeping the prompt preview.");
			})
			.finally(() => {
				if (this.controller === controller) this.controller = undefined;
			});
	}

	cancel(): void {
		this.controller?.abort();
		this.controller = undefined;
	}
}
