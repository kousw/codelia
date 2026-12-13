import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import { createImageSourceAgent } from "../image-generation/source-proxy";
import { isPublicImageAddress } from "../image-generation/source-reader";
import {
	clipLine,
	compactDisplayUrl,
	formatByteSize,
	formatDurationMs,
	jsonResult,
	textResult,
} from "./display-helpers";

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 200_000;
const MAX_MAX_BYTES = 1_000_000;
const MAX_REDIRECT_HOPS = 5;
const ORIGINAL_GLOBAL_FETCH = globalThis.fetch;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type WebfetchHostResolver = (
	hostname: string,
	signal: AbortSignal,
) => Promise<readonly LookupAddress[]>;

export type WebfetchDeps = {
	fetchImpl?: typeof fetch;
	resolveHost?: WebfetchHostResolver;
};

class WebfetchBlockedDestinationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WebfetchBlockedDestinationError";
	}
}

const createAbortError = (message = "webfetch aborted"): Error => {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
};

const isBlockedHostname = (hostname: string): boolean => {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!host) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return true;
	}
	if (isIP(host) !== 0) {
		return !isPublicImageAddress(host);
	}
	return false;
};

const validateStaticPublicUrl = (url: URL): string | null => {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return `Unsupported URL protocol: ${url.protocol}`;
	}
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (isBlockedHostname(host)) {
		return `Blocked private or local URL host: ${url.hostname}`;
	}
	return null;
};

const defaultResolveHost: WebfetchHostResolver = (hostname) =>
	lookup(hostname, { all: true, verbatim: true });

const raceWithAbort = <T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> => {
	if (signal.aborted) {
		return Promise.reject(createAbortError());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(createAbortError());
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
};

/**
 * Validate the DNS answer used by the socket itself on every hop, avoiding
 * check/connect DNS rebinding (TOCTOU) and failing closed on empty/failed DNS.
 */
export function createPublicWebfetchLookup(
	resolveHost: WebfetchHostResolver = defaultResolveHost,
	signal: AbortSignal = new AbortController().signal,
): LookupFunction {
	return (hostname, options, callback) => {
		const normalizedHost = hostname.replace(/^\[|\]$/g, "");
		if (isBlockedHostname(normalizedHost)) {
			callback(
				new WebfetchBlockedDestinationError(
					`Blocked private or local URL host: ${hostname}`,
				),
				"",
			);
			return;
		}
		const ipFamily = isIP(normalizedHost);
		if (ipFamily !== 0) {
			if (!isPublicImageAddress(normalizedHost)) {
				callback(
					new WebfetchBlockedDestinationError(
						`Blocked private or local URL destination: ${hostname}`,
					),
					"",
				);
				return;
			}
			if (options.all) {
				callback(null, [{ address: normalizedHost, family: ipFamily }]);
			} else {
				callback(null, normalizedHost, ipFamily);
			}
			return;
		}

		void raceWithAbort(resolveHost(normalizedHost, signal), signal).then(
			(addresses) => {
				if (
					!addresses.length ||
					addresses.some((entry) => !isPublicImageAddress(entry.address))
				) {
					callback(
						new WebfetchBlockedDestinationError(
							`Blocked private or local URL destination: ${hostname}`,
						),
						"",
					);
					return;
				}
				const family =
					options.family === "IPv4"
						? 4
						: options.family === "IPv6"
							? 6
							: options.family;
				const selected = addresses.filter(
					(entry) => !family || entry.family === family,
				);
				const first = selected[0];
				if (!first) {
					callback(
						new WebfetchBlockedDestinationError(
							`Blocked private or local URL destination: ${hostname}`,
						),
						"",
					);
				} else if (options.all) {
					callback(null, [...selected]);
				} else {
					callback(null, first.address, first.family);
				}
			},
			(error) => {
				const err =
					error instanceof Error
						? error
						: Object.assign(new Error(`DNS lookup failed for ${hostname}`), {
								code: "ENOTFOUND",
							});
				callback(err, "");
			},
		);
	};
}

type HopResponse = {
	status: number;
	ok: boolean;
	url: string;
	getHeader: (name: string) => string | null;
	readBody: (
		maxBytes: number,
	) => Promise<{ buffer: Buffer; truncated: boolean; byteSize: number }>;
	dispose: () => Promise<void>;
};

const readNodeStreamBody = (
	stream: IncomingMessage,
	maxBytes: number,
	signal: AbortSignal,
): Promise<{ buffer: Buffer; truncated: boolean; byteSize: number }> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		let truncated = false;
		let settled = false;

		const cleanup = () => {
			signal.removeEventListener("abort", onAbort);
			stream.removeListener("data", onData);
			stream.removeListener("end", onEnd);
			stream.removeListener("error", onError);
			stream.removeListener("close", onClose);
		};
		const finish = (result: {
			buffer: Buffer;
			truncated: boolean;
			byteSize: number;
		}) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onAbort = () => {
			stream.destroy();
			fail(createAbortError());
		};
		const onData = (chunk: Buffer | string) => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			if (total + buf.length > maxBytes) {
				const remain = maxBytes - total;
				if (remain > 0) {
					chunks.push(buf.subarray(0, remain));
					total += remain;
				}
				truncated = true;
				stream.destroy();
				finish({
					buffer: Buffer.concat(chunks, total),
					truncated: true,
					byteSize: total,
				});
				return;
			}
			chunks.push(buf);
			total += buf.length;
		};
		const onEnd = () => {
			finish({
				buffer: Buffer.concat(chunks, total),
				truncated,
				byteSize: total,
			});
		};
		const onClose = () => {
			if (!settled) {
				finish({
					buffer: Buffer.concat(chunks, total),
					truncated,
					byteSize: total,
				});
			}
		};
		const onError = (error: Error) => {
			fail(error);
		};

		if (signal.aborted) {
			onAbort();
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		stream.on("data", onData);
		stream.once("end", onEnd);
		stream.once("close", onClose);
		stream.once("error", onError);
	});

const requestPinnedHop = (
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal,
	resolveHost: WebfetchHostResolver,
): Promise<HopResponse> =>
	new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(createAbortError());
			return;
		}
		const agent = createImageSourceAgent(url.protocol);
		const destroyAgent = () => {
			if (agent) agent.destroy();
		};
		const requestOptions: RequestOptions = {
			method: "GET",
			headers,
			lookup: createPublicWebfetchLookup(resolveHost, signal),
			...(agent ? { agent } : {}),
		};
		const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
			url,
			requestOptions,
		);
		let settled = false;
		const cleanup = () => {
			signal.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			req.destroy();
			destroyAgent();
			reject(createAbortError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		req.once("response", (res) => {
			if (settled) {
				res.resume();
				return;
			}
			settled = true;
			cleanup();
			const status = res.statusCode ?? 0;
			resolve({
				status,
				ok: status >= 200 && status < 300,
				url: url.toString(),
				getHeader: (name) => {
					const value = res.headers[name.toLowerCase()];
					if (Array.isArray(value)) return value.join(", ");
					return typeof value === "string" ? value : null;
				},
				readBody: async (maxBytes) => {
					try {
						return await readNodeStreamBody(res, maxBytes, signal);
					} finally {
						destroyAgent();
					}
				},
				dispose: async () => {
					res.resume();
					res.destroy();
					destroyAgent();
				},
			});
		});
		req.once("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			destroyAgent();
			reject(error);
		});
		req.end();
	});

const requestFetchHop = async (
	fetchImpl: typeof fetch,
	url: URL,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<HopResponse> => {
	const response = await fetchImpl(url, {
		redirect: "manual",
		signal,
		headers,
	});
	return {
		status: response.status,
		ok: response.ok,
		url: response.url || url.toString(),
		getHeader: (name) => response.headers.get(name),
		readBody: (maxBytes) => readResponseBody(response, maxBytes),
		dispose: async () => {
			try {
				await response.body?.cancel();
			} catch {
				// Ignore body cancel errors on redirect cleanup.
			}
		},
	};
};

type OutputFormat = "markdown" | "text" | "html";
type WebfetchErrorKind =
	| "timeout"
	| "dns_error"
	| "tls_error"
	| "connection_refused"
	| "connection_reset"
	| "network_error";

const TLS_ERROR_CODES = new Set([
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
]);

const normalizeWhitespace = (value: string): string =>
	value
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

const decodeHtmlEntities = (value: string): string =>
	value
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");

const htmlToText = (html: string): string => {
	const withoutScripts = html
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "");
	const withBreaks = withoutScripts
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(
			/<\/(p|div|section|article|header|footer|main|aside|nav|tr|table|ul|ol|li|h[1-6])>/gi,
			"\n",
		)
		.replace(/<(li)[^>]*>/gi, "- ");
	const stripped = withBreaks.replace(/<[^>]+>/g, " ");
	return normalizeWhitespace(decodeHtmlEntities(stripped));
};

const htmlToMarkdown = (html: string): string => {
	const withoutScripts = html
		.replace(/<script[\s\S]*?<\/script>/gi, "")
		.replace(/<style[\s\S]*?<\/style>/gi, "")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "");
	const linked = withoutScripts.replace(
		/<a\s+[^>]*href=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi,
		(_match, _quote, href: string, text: string) => {
			const label = htmlToText(text) || href;
			return `[${label}](${href})`;
		},
	);
	const headed = linked
		.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, (_m, text: string) => {
			return `# ${htmlToText(text)}\n\n`;
		})
		.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, (_m, text: string) => {
			return `## ${htmlToText(text)}\n\n`;
		})
		.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, (_m, text: string) => {
			return `### ${htmlToText(text)}\n\n`;
		})
		.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, text: string) => {
			return `- ${htmlToText(text)}\n`;
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(
			/<\/(p|div|section|article|header|footer|main|aside|nav|ul|ol)>/gi,
			"\n\n",
		);
	return normalizeWhitespace(
		decodeHtmlEntities(headed.replace(/<[^>]+>/g, " ")),
	);
};

const isTextualContentType = (contentType: string): boolean => {
	const normalized = contentType.toLowerCase();
	if (!normalized) return true;
	if (normalized.startsWith("text/")) return true;
	if (normalized.includes("json")) return true;
	if (normalized.includes("xml")) return true;
	if (normalized.includes("javascript")) return true;
	if (normalized.includes("xhtml")) return true;
	if (normalized.includes("svg")) return true;
	if (normalized.includes("markdown")) return true;
	if (normalized.includes("yaml")) return true;
	if (normalized.includes("x-www-form-urlencoded")) return true;
	return false;
};

const looksBinaryBuffer = (buffer: Buffer): boolean => {
	if (buffer.length === 0) return false;
	let suspicious = 0;
	const sample = Math.min(buffer.length, 512);
	for (let index = 0; index < sample; index += 1) {
		const byte = buffer[index] ?? 0;
		if (byte === 0) {
			return true;
		}
		const isControl =
			byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13;
		if (isControl) {
			suspicious += 1;
		}
	}
	return suspicious / sample > 0.1;
};

const readResponseBody = async (
	response: Response,
	maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean; byteSize: number }> => {
	const contentLength = Number(response.headers.get("content-length"));
	if (!response.body) {
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.byteLength <= maxBytes) {
			return { buffer, truncated: false, byteSize: buffer.byteLength };
		}
		const truncated = buffer.subarray(0, maxBytes);
		return {
			buffer: truncated,
			truncated: true,
			byteSize: Number.isFinite(contentLength)
				? contentLength
				: buffer.byteLength,
		};
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		if (!value) continue;
		if (total + value.byteLength > maxBytes) {
			const remaining = maxBytes - total;
			if (remaining > 0) {
				chunks.push(value.slice(0, remaining));
				total += remaining;
			}
			truncated = true;
			await reader.cancel();
			break;
		}
		chunks.push(value);
		total += value.byteLength;
	}
	const combined = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
	return {
		buffer: combined,
		truncated,
		byteSize:
			Number.isFinite(contentLength) && contentLength > total
				? contentLength
				: total,
	};
};

const looksLikeHtml = (contentType: string, text: string): boolean =>
	contentType.includes("text/html") || /<html[\s>]|<!doctype html/i.test(text);

const extractCharset = (contentType: string): string | null => {
	const match = /charset\s*=\s*("?)([^;"\s]+)\1/i.exec(contentType);
	if (!match) return null;
	const charset = match[2]?.trim();
	return charset ? charset : null;
};

const decodeBuffer = (buffer: Buffer, contentType: string): string => {
	const charset = extractCharset(contentType);
	if (charset) {
		try {
			return new TextDecoder(charset).decode(buffer);
		} catch {
			// Fall through to UTF-8 when the label is unsupported.
		}
	}
	return buffer.toString("utf8");
};

const extractTitle = (html: string): string | undefined => {
	const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
	if (!match) return undefined;
	const title = htmlToText(match[1] ?? "");
	return title || undefined;
};

const describeUnknownError = (error: unknown): string => {
	if (error instanceof Error && error.message) {
		return error.message;
	}
	return String(error);
};

const extractNestedCode = (error: unknown): string | null => {
	if (!error || typeof error !== "object") return null;
	const direct = (error as { code?: unknown }).code;
	if (typeof direct === "string" && direct.trim().length > 0) {
		return direct.trim();
	}
	const cause = (error as { cause?: unknown }).cause;
	if (!cause || typeof cause !== "object") return null;
	const causeCode = (cause as { code?: unknown }).code;
	if (typeof causeCode === "string" && causeCode.trim().length > 0) {
		return causeCode.trim();
	}
	return null;
};

const extractNestedMessage = (error: unknown): string | null => {
	if (!error || typeof error !== "object") return null;
	const cause = (error as { cause?: unknown }).cause;
	if (!cause || typeof cause !== "object") return null;
	const causeMessage = (cause as { message?: unknown }).message;
	if (typeof causeMessage === "string" && causeMessage.trim().length > 0) {
		return causeMessage.trim();
	}
	return null;
};

const compactFetchErrorDetail = (options: {
	kind: WebfetchErrorKind;
	rawMessage: string;
	code: string | null;
	causeMessage: string | null;
}): string => {
	const genericMessage =
		options.rawMessage.trim().length === 0 ||
		options.rawMessage.trim().toLowerCase() === "fetch failed";
	const causeText =
		options.causeMessage &&
		options.causeMessage.toLowerCase() !== "fetch failed"
			? options.causeMessage
			: null;
	const primary = !genericMessage
		? options.rawMessage.trim()
		: (causeText ??
			(options.kind === "tls_error"
				? "certificate validation failed"
				: options.kind === "dns_error"
					? "dns lookup failed"
					: options.kind === "connection_refused"
						? "connection refused"
						: options.kind === "connection_reset"
							? "connection reset"
							: "network request failed"));
	return options.code ? `${primary} (code=${options.code})` : primary;
};

const classifyFetchError = (
	error: unknown,
	timeoutMs: number,
): { kind: WebfetchErrorKind; detail: string } => {
	if ((error as Error | undefined)?.name === "AbortError") {
		return {
			kind: "timeout",
			detail: `timed out after ${timeoutMs}ms`,
		};
	}

	const rawMessage = describeUnknownError(error);
	const message = rawMessage.toLowerCase();
	const code = extractNestedCode(error)?.toUpperCase() ?? null;
	const causeMessage = extractNestedMessage(error);

	if (
		code === "ENOTFOUND" ||
		code === "EAI_AGAIN" ||
		message.includes("getaddrinfo") ||
		message.includes("dns")
	) {
		return {
			kind: "dns_error",
			detail: compactFetchErrorDetail({
				kind: "dns_error",
				rawMessage,
				code,
				causeMessage,
			}),
		};
	}
	if (code === "ECONNREFUSED" || message.includes("connection refused")) {
		return {
			kind: "connection_refused",
			detail: compactFetchErrorDetail({
				kind: "connection_refused",
				rawMessage,
				code,
				causeMessage,
			}),
		};
	}
	if (
		code === "ECONNRESET" ||
		code === "EPIPE" ||
		message.includes("socket hang up") ||
		message.includes("connection reset")
	) {
		return {
			kind: "connection_reset",
			detail: compactFetchErrorDetail({
				kind: "connection_reset",
				rawMessage,
				code,
				causeMessage,
			}),
		};
	}
	if (
		(code?.startsWith("CERT_") ?? false) ||
		(code?.startsWith("ERR_TLS_") ?? false) ||
		(code !== null && TLS_ERROR_CODES.has(code)) ||
		(code?.startsWith("ERR_SSL_") ?? false) ||
		message.includes("tls") ||
		message.includes("certificate") ||
		message.includes("ssl")
	) {
		return {
			kind: "tls_error",
			detail: compactFetchErrorDetail({
				kind: "tls_error",
				rawMessage,
				code,
				causeMessage,
			}),
		};
	}
	return {
		kind: "network_error",
		detail: compactFetchErrorDetail({
			kind: "network_error",
			rawMessage,
			code,
			causeMessage,
		}),
	};
};

export const createWebfetchTool = (deps: WebfetchDeps = {}): Tool =>
	defineTool({
		name: "webfetch",
		description:
			"Fetch an HTTP(S) URL and return bounded normalized markdown/text/html for textual content, not binary downloads.",
		input: z.object({
			url: z.string().min(1).describe("HTTP(S) URL to fetch."),
			output_format: z
				.enum(["markdown", "text", "html"])
				.optional()
				.describe("Normalized output format. Default markdown."),
			timeout_ms: z
				.number()
				.int()
				.positive()
				.max(MAX_TIMEOUT_MS)
				.optional()
				.describe(
					`Fetch timeout in ms. Default ${DEFAULT_TIMEOUT_MS}, Max ${MAX_TIMEOUT_MS}.`,
				),
			max_bytes: z
				.number()
				.int()
				.positive()
				.max(MAX_MAX_BYTES)
				.optional()
				.describe(
					`Max response bytes to keep. Default ${DEFAULT_MAX_BYTES}, Max ${MAX_MAX_BYTES}.`,
				),
		}),
		formatCallDisplay: (args) => {
			const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
			const target = rawUrl ? compactDisplayUrl(rawUrl) : "(no url)";
			return {
				label: "WebFetch",
				summary: target,
				target_kind: "url",
				target,
				category: "web",
			};
		},
		execute: async (input, ctx) => {
			const safeInputUrl = compactDisplayUrl(input.url) || "(invalid url)";
			const errorResult = (message: string, displaySummary?: string) =>
				textResult(
					message,
					{
						kind: "webfetch",
						summary: clipLine(displaySummary ?? message, 200),
						url: safeInputUrl,
					},
					true,
				);

			if (ctx.signal?.aborted) {
				throw createAbortError();
			}
			let url: URL;
			try {
				url = new URL(input.url);
			} catch {
				return errorResult(
					`Invalid URL: ${input.url}`,
					safeInputUrl === "(invalid url)"
						? "Invalid URL"
						: `Invalid URL: ${safeInputUrl}`,
				);
			}
			const initialBlock = validateStaticPublicUrl(url);
			if (initialBlock) {
				return errorResult(
					initialBlock,
					initialBlock.startsWith("Unsupported URL protocol:")
						? "Unsupported URL protocol"
						: initialBlock,
				);
			}

			const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
			const maxBytes = input.max_bytes ?? DEFAULT_MAX_BYTES;
			const outputFormat: OutputFormat = input.output_format ?? "markdown";
			const startedAt = Date.now();
			const controller = new AbortController();
			let timedOut = false;
			const timeout = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, timeoutMs);
			const onCallerAbort = (): void => {
				controller.abort(ctx.signal?.reason);
			};
			ctx.signal?.addEventListener("abort", onCallerAbort, { once: true });
			if (ctx.signal?.aborted) {
				onCallerAbort();
			}

			const resolveHost = deps.resolveHost ?? defaultResolveHost;
			const explicitFetch =
				deps.fetchImpl ??
				(!deps.resolveHost && globalThis.fetch !== ORIGINAL_GLOBAL_FETCH
					? globalThis.fetch
					: undefined);

			try {
				const headers = {
					Accept:
						outputFormat === "html"
							? "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8"
							: "text/html,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.7",
				};
				let currentUrl = url;
				let response: HopResponse | null = null;
				for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
					response = explicitFetch
						? await requestFetchHop(
								explicitFetch,
								currentUrl,
								headers,
								controller.signal,
							)
						: await requestPinnedHop(
								currentUrl,
								headers,
								controller.signal,
								resolveHost,
							);
					const location = response.getHeader("location");
					if (!REDIRECT_STATUSES.has(response.status) || !location) {
						break;
					}
					await response.dispose();
					if (hop === MAX_REDIRECT_HOPS) {
						return errorResult(
							`Too many redirects fetching URL: ${input.url}`,
							`Too many redirects: ${safeInputUrl}`,
						);
					}
					let nextUrl: URL;
					try {
						nextUrl = new URL(location, currentUrl);
					} catch {
						const safeLocation = compactDisplayUrl(location) || "(invalid url)";
						return errorResult(
							`Invalid redirect URL: ${location}`,
							safeLocation === "(invalid url)" ||
								safeLocation === "(unsupported url)"
								? "Invalid redirect URL"
								: `Invalid redirect URL: ${safeLocation}`,
						);
					}
					const redirectBlock = validateStaticPublicUrl(nextUrl);
					if (redirectBlock) {
						return errorResult(
							redirectBlock,
							redirectBlock.startsWith("Unsupported URL protocol:")
								? "Unsupported redirect URL protocol"
								: redirectBlock,
						);
					}
					currentUrl = nextUrl;
				}
				if (!response) {
					return errorResult(
						`Error fetching URL [network_error]: empty response`,
					);
				}
				const contentType = response.getHeader("content-type") ?? "";
				const normalizedContentType = contentType.toLowerCase();
				if (contentType && !isTextualContentType(normalizedContentType)) {
					await response.dispose();
					return errorResult(
						`Unsupported content-type for webfetch: ${contentType.split(";")[0]}`,
					);
				}
				const body = await response.readBody(maxBytes);
				if (!contentType && looksBinaryBuffer(body.buffer)) {
					return errorResult(
						"Unsupported content-type for webfetch: binary response",
					);
				}
				const rawText = decodeBuffer(body.buffer, contentType);
				const isHtml = looksLikeHtml(normalizedContentType, rawText);
				let content = rawText;
				if (outputFormat === "html") {
					content = rawText;
				} else if (isHtml) {
					content =
						outputFormat === "text"
							? htmlToText(rawText)
							: htmlToMarkdown(rawText);
				} else {
					content = normalizeWhitespace(rawText);
				}
				const durationMs = Math.max(0, Date.now() - startedAt);
				const finalUrl = response.url || currentUrl.toString();
				const title = isHtml ? (extractTitle(rawText) ?? null) : null;
				const displayUrl = compactDisplayUrl(finalUrl);
				const metaParts = [
					String(response.status),
					formatByteSize(body.byteSize),
					formatDurationMs(durationMs),
					...(body.truncated ? ["truncated"] : []),
				];

				return jsonResult(
					{
						url: input.url,
						final_url: finalUrl,
						status: response.status,
						ok: response.ok,
						content_type: contentType || null,
						output_format: outputFormat,
						title,
						content,
						truncated: body.truncated,
						byte_size: body.byteSize,
						duration_ms: durationMs,
					},
					{
						kind: "webfetch",
						summary: clipLine(`${displayUrl} (${metaParts.join(", ")})`, 200),
						url: displayUrl,
						status: response.status,
						byte_size: body.byteSize,
						duration_ms: durationMs,
						...(body.truncated ? { truncated: true } : {}),
						...(title ? { title: clipLine(title, 120) } : {}),
					},
					!response.ok,
				);
			} catch (error) {
				if (error instanceof WebfetchBlockedDestinationError) {
					return errorResult(error.message);
				}
				if (!timedOut && ctx.signal?.aborted) {
					throw createAbortError();
				}
				const classified = classifyFetchError(error, timeoutMs);
				return errorResult(
					`Error fetching URL [${classified.kind}]: ${classified.detail}`,
				);
			} finally {
				clearTimeout(timeout);
				ctx.signal?.removeEventListener("abort", onCallerAbort);
			}
		},
	});
