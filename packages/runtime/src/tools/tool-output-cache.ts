import type { Tool, ToolOutputCacheStore } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import { clipLine, textResult } from "./display-helpers";

export const createToolOutputCacheTool = (store: ToolOutputCacheStore): Tool =>
	defineTool({
		name: "tool_output_cache",
		description: "Read cached tool output by ref_id.",
		input: z.object({
			ref_id: z.string().describe("Tool output reference ID."),
			offset: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("Optional 0-based line offset."),
			limit: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Optional max number of lines to return."),
		}),
		formatCallDisplay: (args) => {
			const refId = typeof args.ref_id === "string" ? args.ref_id.trim() : "";
			return {
				label: "ToolOutputCache",
				...(refId
					? {
							summary: clipLine(refId, 120),
							target: clipLine(refId, 120),
							target_kind: "artifact" as const,
						}
					: {}),
				category: "read",
			};
		},
		execute: async (input) => {
			if (!store.read) {
				const msg = "tool_output_cache is unavailable.";
				return textResult(msg, { kind: "generic", summary: msg }, true);
			}
			try {
				const content = await store.read(input.ref_id, {
					offset: input.offset,
					limit: input.limit,
				});
				const lines = content ? content.split(/\r?\n/).length : 0;
				return textResult(content, {
					kind: "generic",
					summary: `Read ${lines} cached line${lines === 1 ? "" : "s"}`,
				});
			} catch (error) {
				const msg = `Error reading tool output cache: ${String(error)}`;
				return textResult(
					msg,
					{ kind: "generic", summary: clipLine(msg, 200) },
					true,
				);
			}
		},
	});

export const createToolOutputCacheLineTool = (
	store: ToolOutputCacheStore,
): Tool =>
	defineTool({
		name: "tool_output_cache_line",
		description:
			"Read a single cached output line segment by line number and char offset.",
		input: z.object({
			ref_id: z.string().describe("Tool output reference ID."),
			line_number: z
				.number()
				.int()
				.positive()
				.describe("1-based line number to read."),
			char_offset: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("0-based start character in the target line. Default 0."),
			char_limit: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Max chars to return."),
		}),
		formatCallDisplay: (args) => {
			const refId = typeof args.ref_id === "string" ? args.ref_id.trim() : "";
			const line =
				typeof args.line_number === "number" ? `:${args.line_number}` : "";
			return {
				label: "ToolOutputCacheLine",
				...(refId
					? {
							summary: clipLine(`${refId}${line}`, 120),
							target: clipLine(refId, 120),
							target_kind: "artifact" as const,
						}
					: {}),
				category: "read",
			};
		},
		execute: async (input) => {
			if (!store.readLine) {
				const msg = "tool_output_cache_line is unavailable.";
				return textResult(msg, { kind: "generic", summary: msg }, true);
			}
			try {
				const content = await store.readLine(input.ref_id, {
					line_number: input.line_number,
					char_offset: input.char_offset,
					char_limit: input.char_limit,
				});
				return textResult(content, {
					kind: "generic",
					summary: `Read cached line ${input.line_number}`,
				});
			} catch (error) {
				const msg = `Error reading cache line: ${String(error)}`;
				return textResult(
					msg,
					{ kind: "generic", summary: clipLine(msg, 200) },
					true,
				);
			}
		},
	});

export const createToolOutputCacheGrepTool = (
	store: ToolOutputCacheStore,
): Tool =>
	defineTool({
		name: "tool_output_cache_grep",
		description: "Search cached tool output by ref_id.",
		input: z.object({
			ref_id: z.string().describe("Tool output reference ID."),
			pattern: z.string().describe("Text or regex pattern to search for."),
			regex: z
				.boolean()
				.optional()
				.describe("Interpret pattern as regex when true. Default false."),
			before: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("Context lines before each match. Default 0."),
			after: z
				.number()
				.int()
				.nonnegative()
				.optional()
				.describe("Context lines after each match. Default 0."),
			max_matches: z
				.number()
				.int()
				.positive()
				.optional()
				.describe("Maximum number of matches to return."),
		}),
		formatCallDisplay: (args) => {
			const pattern =
				typeof args.pattern === "string" ? args.pattern.trim() : "";
			return {
				label: "ToolOutputCacheGrep",
				...(pattern
					? {
							summary: clipLine(pattern, 160),
							target: clipLine(pattern, 160),
							target_kind: "query" as const,
						}
					: {}),
				category: "read",
			};
		},
		execute: async (input) => {
			if (!store.grep) {
				const msg = "tool_output_cache_grep is unavailable.";
				return textResult(msg, { kind: "generic", summary: msg }, true);
			}
			try {
				const content = await store.grep(input.ref_id, {
					pattern: input.pattern,
					regex: input.regex,
					before: input.before,
					after: input.after,
					max_matches: input.max_matches,
				});
				const trimmed = content.trim();
				const summary = trimmed.startsWith("No matches")
					? `No matches for "${clipLine(input.pattern, 80)}"`
					: `Searched cached output for "${clipLine(input.pattern, 80)}"`;
				return textResult(content, {
					kind: "generic",
					summary,
				});
			} catch (error) {
				const msg = `Error searching tool output cache: ${String(error)}`;
				return textResult(
					msg,
					{ kind: "generic", summary: clipLine(msg, 200) },
					true,
				);
			}
		},
	});
