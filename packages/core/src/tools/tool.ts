import type { ToolCallDisplay, ToolResultDisplay } from "@codelia/shared-types";
import type { ZodSchema } from "zod";
import type {
	ToolDefinition,
	ToolMessage,
	ToolResult,
	ToolReturn,
} from "../types/llm";
import type { ToolContext } from "./context";

export type DefineToolOptions<
	TInput,
	TResult extends ToolReturn = ToolReturn,
> = {
	name: string;
	description: string;
	/** Optional transcript/diagnostic substitute for sensitive model-facing results. */
	displayResult?: string;
	/** Optional structured UI display builder for tool_call events. */
	formatCallDisplay?: (args: Record<string, unknown>) => ToolCallDisplay;
	/** Optional structured UI display builder when validation or execution throws. */
	formatErrorDisplay?: (
		error: unknown,
		rawArgsJson: string,
	) => ToolResultDisplay | undefined;
	input: ZodSchema<TInput>;
	execute: (input: TInput, ctx: ToolContext) => Promise<TResult> | TResult;
};

export type Tool = {
	name: string;
	description: string;
	displayResult?: string;
	formatCallDisplay?: (args: Record<string, unknown>) => ToolCallDisplay;
	formatErrorDisplay?: (
		error: unknown,
		rawArgsJson: string,
	) => ToolResultDisplay | undefined;
	definition: ToolDefinition; // parameters は JSON Schema
	/** Validate arguments without executing the tool. */
	validateRaw?: (rawArgsJson: string) => void;
	executeRaw: (rawArgsJson: string, ctx: ToolContext) => Promise<ToolResult>;
};

export type ToolExecution = {
	message: ToolMessage;
	/** Structured UI display for ToolResultEvent (never sent to LLM). */
	display?: ToolResultDisplay;
	/** UI-only error flag when the tool returned normally without ToolMessage.is_error. */
	displayIsError?: boolean;
	done?: boolean;
	finalMessage?: string;
	approvalWaitMs?: number;
	execDurationMs?: number;
};
