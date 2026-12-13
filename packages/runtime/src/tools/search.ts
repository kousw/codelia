import type { Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import { clipLine, jsonResult, textResult } from "./display-helpers";

type SearchBackend = "ddg" | "brave";

type SearchResultEntry = {
	title: string;
	url: string;
	snippet: string;
	source: SearchBackend;
};

export type SearchToolOptions = {
	defaultBackend: SearchBackend;
	braveApiKeyEnv: string;
	timeoutMs?: number;
};

const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;

const createSearchAbortError = (message = "search aborted"): Error => {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
};

const createSearchSignal = (
	parentSignal: AbortSignal | undefined,
	timeoutMs: number,
): {
	signal: AbortSignal;
	isTimedOut: () => boolean;
	cleanup: () => void;
} => {
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const onAbort = (): void => {
		controller.abort(parentSignal?.reason);
	};
	parentSignal?.addEventListener("abort", onAbort, { once: true });
	if (parentSignal?.aborted) {
		onAbort();
	}
	return {
		signal: controller.signal,
		isTimedOut: () => timedOut,
		cleanup: () => {
			clearTimeout(timeout);
			parentSignal?.removeEventListener("abort", onAbort);
		},
	};
};

const normalizeDomain = (value: string): string =>
	value.trim().toLowerCase().replace(/\.+$/, "");

const shouldKeepUrl = (url: string, allowedDomains: string[]): boolean => {
	if (!allowedDomains.length) return true;
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		return allowedDomains.some((domain) => {
			const normalized = normalizeDomain(domain);
			return host === normalized || host.endsWith(`.${normalized}`);
		});
	} catch {
		return false;
	}
};

const normalizeEntries = (
	entries: SearchResultEntry[],
	allowedDomains: string[],
	maxResults: number,
): SearchResultEntry[] => {
	return entries
		.filter((entry) => shouldKeepUrl(entry.url, allowedDomains))
		.slice(0, maxResults);
};

const parseDdg = (payload: unknown): SearchResultEntry[] => {
	const results: SearchResultEntry[] = [];
	if (!payload || typeof payload !== "object") {
		return results;
	}
	const record = payload as Record<string, unknown>;
	const related = Array.isArray(record.RelatedTopics)
		? record.RelatedTopics
		: [];
	for (const topic of related) {
		if (!topic || typeof topic !== "object") {
			continue;
		}
		const typed = topic as Record<string, unknown>;
		if (Array.isArray(typed.Topics)) {
			for (const child of typed.Topics) {
				if (!child || typeof child !== "object") continue;
				const row = child as Record<string, unknown>;
				const text = typeof row.Text === "string" ? row.Text : "";
				const url = typeof row.FirstURL === "string" ? row.FirstURL : "";
				if (!text || !url) continue;
				results.push({
					title: text.split(" - ")[0] ?? text,
					url,
					snippet: text,
					source: "ddg",
				});
			}
			continue;
		}
		const text = typeof typed.Text === "string" ? typed.Text : "";
		const url = typeof typed.FirstURL === "string" ? typed.FirstURL : "";
		if (!text || !url) continue;
		results.push({
			title: text.split(" - ")[0] ?? text,
			url,
			snippet: text,
			source: "ddg",
		});
	}
	return results;
};

const parseBrave = (payload: unknown): SearchResultEntry[] => {
	const results: SearchResultEntry[] = [];
	if (!payload || typeof payload !== "object") {
		return results;
	}
	const record = payload as Record<string, unknown>;
	const web = record.web;
	if (!web || typeof web !== "object") {
		return results;
	}
	const rows = Array.isArray((web as Record<string, unknown>).results)
		? ((web as Record<string, unknown>).results as unknown[])
		: [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const typed = row as Record<string, unknown>;
		const title = typeof typed.title === "string" ? typed.title : "";
		const url = typeof typed.url === "string" ? typed.url : "";
		const snippet =
			typeof typed.description === "string" ? typed.description : "";
		if (!title || !url) continue;
		results.push({
			title,
			url,
			snippet,
			source: "brave",
		});
	}
	return results;
};

const runDdgSearch = async (
	query: string,
	maxResults: number,
	allowedDomains: string[],
	signal?: AbortSignal,
): Promise<SearchResultEntry[]> => {
	const url = new URL("https://api.duckduckgo.com/");
	url.searchParams.set("q", query);
	url.searchParams.set("format", "json");
	url.searchParams.set("no_html", "1");
	url.searchParams.set("skip_disambig", "1");
	const response = await fetch(url, { signal });
	if (!response.ok) {
		throw new Error(`ddg request failed: status=${response.status}`);
	}
	const payload = (await response.json()) as unknown;
	const parsed = parseDdg(payload);
	return normalizeEntries(parsed, allowedDomains, maxResults);
};

const runBraveSearch = async (
	query: string,
	maxResults: number,
	allowedDomains: string[],
	apiKey: string,
	signal?: AbortSignal,
): Promise<SearchResultEntry[]> => {
	const url = new URL("https://api.search.brave.com/res/v1/web/search");
	url.searchParams.set("q", query);
	url.searchParams.set("count", String(maxResults));
	const response = await fetch(url, {
		signal,
		headers: {
			Accept: "application/json",
			"X-Subscription-Token": apiKey,
		},
	});
	if (!response.ok) {
		throw new Error(`brave request failed: status=${response.status}`);
	}
	const payload = (await response.json()) as unknown;
	const parsed = parseBrave(payload);
	return normalizeEntries(parsed, allowedDomains, maxResults);
};

export const createSearchTool = (options: SearchToolOptions): Tool =>
	defineTool({
		name: "search",
		description: "Search the web and return concise source candidates.",
		input: z.object({
			query: z.string().min(1).describe("Search query."),
			max_results: z
				.number()
				.int()
				.min(1)
				.max(20)
				.optional()
				.describe("Max results. Default 5."),
			backend: z
				.enum(["ddg", "brave"])
				.optional()
				.describe("Search backend. Default comes from config."),
			allowed_domains: z
				.array(z.string().min(1))
				.optional()
				.describe("Optional allowlist of domains."),
		}),
		formatCallDisplay: (args) => {
			const query = typeof args.query === "string" ? args.query.trim() : "";
			return {
				label: "Search",
				...(query
					? {
							summary: clipLine(query, 160),
							target: clipLine(query, 160),
							target_kind: "query" as const,
						}
					: {}),
				category: "web",
			};
		},
		execute: async (input, ctx) => {
			if (ctx.signal?.aborted) {
				throw createSearchAbortError();
			}
			const backend = input.backend ?? options.defaultBackend;
			const maxResults = input.max_results ?? 5;
			const allowedDomains =
				input.allowed_domains
					?.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0) ?? [];
			const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
			const requestSignal = createSearchSignal(ctx.signal, timeoutMs);
			try {
				let results: SearchResultEntry[];
				if (backend === "ddg") {
					results = await runDdgSearch(
						input.query,
						maxResults,
						allowedDomains,
						requestSignal.signal,
					);
				} else {
					const apiKey = process.env[options.braveApiKeyEnv]?.trim();
					if (!apiKey) {
						const message = `Missing ${options.braveApiKeyEnv} for brave backend.`;
						return textResult(
							message,
							{
								kind: "web_search",
								summary: clipLine(message, 200),
								search_kind: "web",
								queries: [clipLine(input.query, 160)],
								backend,
								status: "error",
							},
							true,
						);
					}
					results = await runBraveSearch(
						input.query,
						maxResults,
						allowedDomains,
						apiKey,
						requestSignal.signal,
					);
				}
				const queryClip = clipLine(input.query, 160);
				return jsonResult(
					{
						query: input.query,
						backend,
						count: results.length,
						results,
					},
					{
						kind: "web_search",
						summary: `${queryClip} (${results.length} result${results.length === 1 ? "" : "s"})`,
						search_kind: "web",
						queries: [queryClip],
						sources_count: results.length,
						backend,
						status: "completed",
					},
				);
			} catch (error) {
				if (!requestSignal.isTimedOut() && ctx.signal?.aborted) {
					throw createSearchAbortError();
				}
				const message = requestSignal.isTimedOut()
					? `Error running search: timed out after ${timeoutMs}ms`
					: `Error running search: ${String(error)}`;
				return textResult(
					message,
					{
						kind: "web_search",
						summary: clipLine(message, 200),
						search_kind: "web",
						queries: [clipLine(input.query, 160)],
						backend,
						status: "error",
					},
					true,
				);
			} finally {
				requestSignal.cleanup();
			}
		},
	});
