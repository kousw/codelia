import type {
	DependencyKey,
	Tool,
	ToolContext,
	ToolResult,
} from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import { getSandboxContext, type SandboxContext } from "../sandbox/context";
import { clipLine, textResult } from "./display-helpers";
import {
	getToolSessionContext,
	type ToolSessionContext,
} from "./session-context";
import {
	clearTodosForSession,
	countInProgressTodos,
	getTodoStats,
	getTodosForSession,
	normalizeTodoId,
	normalizeTodoItems,
	pickNextTodo,
	setTodosForSession,
	type TodoItem,
	type TodoItemInput,
} from "./todo-store";

const todoStatusSchema = z.enum(["pending", "in_progress", "completed"]);
const todoPrioritySchema = z.number().int().min(1).max(5);

const todoItemSchema = z.object({
	id: z
		.string()
		.min(1)
		.optional()
		.describe(
			"Stable ID. Omit to generate one; preserve the existing ID when replacing a known item.",
		),
	content: z.string().min(1).describe("Todo item text."),
	status: todoStatusSchema.describe("Todo status."),
	priority: todoPrioritySchema
		.optional()
		.describe("Priority 1(high)-5(low). Default is 3."),
	notes: z.string().optional().describe("Implementation notes."),
	activeForm: z
		.string()
		.optional()
		.describe("In-progress phrasing for UI display."),
});

const todoPatchItemSchema = z.object({
	id: z.string().min(1).describe("Target todo ID."),
	remove: z.boolean().optional().describe("Set true to remove the todo item."),
	content: z
		.string()
		.min(1)
		.optional()
		.describe("New todo text; omit to keep the current value."),
	status: todoStatusSchema
		.optional()
		.describe("New status; omit to keep the current value."),
	priority: todoPrioritySchema
		.optional()
		.describe("New priority; omit to keep the current value."),
	notes: z
		.string()
		.optional()
		.describe("New notes; omit to keep the current value, empty clears."),
	activeForm: z
		.string()
		.optional()
		.describe(
			"New in-progress phrasing; omit to keep the current value, empty clears.",
		),
});

const todoNewInputSchema = z
	.object({
		todos: z
			.array(todoItemSchema)
			.min(1)
			.describe("Full todo list to start or replace the current plan."),
	})
	.strict();

const todoAppendInputSchema = z
	.object({
		todos: z
			.array(todoItemSchema)
			.min(1)
			.describe("Todo items to append to the current plan."),
	})
	.strict();

const todoPatchInputSchema = z
	.object({
		updates: z
			.array(todoPatchItemSchema)
			.min(1)
			.describe("Patch operations for existing todo items."),
	})
	.strict();

const todoClearInputSchema = z.object({}).strict();

type TodoPatchItemInput = z.infer<typeof todoPatchItemSchema>;
const statusSymbol: Record<"pending" | "in_progress" | "completed", string> = {
	pending: "[ ]",
	in_progress: "[>]",
	completed: "[x]",
};

const formatSuccess = (
	mode: "new" | "append" | "patch" | "clear",
	todos: ReadonlyArray<TodoItem>,
): string => {
	const stats = getTodoStats(todos);
	const nextTodo = pickNextTodo(todos);
	const nextHint = nextTodo ? ` Next: [${nextTodo.id}].` : " Next: none.";
	const summary = `Updated todos (${mode}): ${stats.pending} pending, ${stats.inProgress} in progress, ${stats.completed} completed.${nextHint}`;
	if (todos.length === 0) {
		return summary;
	}
	const lines: string[] = [summary, "Todo plan:"];
	for (const [index, todo] of todos.entries()) {
		const label =
			todo.status === "in_progress" && todo.activeForm
				? todo.activeForm
				: todo.content;
		lines.push(
			`${index + 1}. ${statusSymbol[todo.status]} [${todo.id}] (p${todo.priority}) ${label}`,
		);
	}
	lines.push(
		`Summary: ${stats.pending} pending, ${stats.inProgress} in progress, ${stats.completed} completed`,
	);
	lines.push(nextTodo ? `Next: [${nextTodo.id}]` : "Next: none");
	return lines.join("\n");
};

const withPatchApplied = (
	currentTodos: ReadonlyArray<TodoItem>,
	updates: ReadonlyArray<TodoPatchItemInput>,
): { todos: TodoItem[]; error?: string } => {
	const normalizedUpdates = updates.map((update) => ({
		...update,
		id: normalizeTodoId(update.id),
	}));
	const currentIds = new Set(currentTodos.map((todo) => todo.id));
	const missingIds = normalizedUpdates
		.map((update) => update.id)
		.filter((id) => !currentIds.has(id));
	if (missingIds.length > 0) {
		const knownIds = currentTodos.map((todo) => todo.id);
		return {
			todos: [...currentTodos],
			error: `Patch failed: unknown todo id(s): ${Array.from(new Set(missingIds)).join(", ")}. Existing id(s): ${knownIds.length ? knownIds.join(", ") : "(none)"}. Run todo_read to inspect the current plan before patching.`,
		};
	}

	let nextInputs: TodoItemInput[] = currentTodos.map((todo) => ({ ...todo }));
	for (const update of normalizedUpdates) {
		const index = nextInputs.findIndex((todo) => todo.id === update.id);
		if (index < 0) continue;
		if (update.remove) {
			nextInputs = [
				...nextInputs.slice(0, index),
				...nextInputs.slice(index + 1),
			];
			continue;
		}
		const previous = nextInputs[index];
		nextInputs[index] = {
			...previous,
			content: update.content !== undefined ? update.content : previous.content,
			status: update.status !== undefined ? update.status : previous.status,
			priority:
				update.priority !== undefined ? update.priority : previous.priority,
			notes: update.notes !== undefined ? update.notes : previous.notes,
			activeForm:
				update.activeForm !== undefined
					? update.activeForm
					: previous.activeForm,
		};
	}
	return { todos: normalizeTodoItems(nextInputs) };
};

const resolveTodoSessionId = async (
	ctx: ToolContext,
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Promise<string> => {
	const sandbox = await getSandboxContext(ctx, sandboxKey);
	const sessionContext = sessionContextKey
		? await getToolSessionContext(ctx, sessionContextKey)
		: null;
	return sessionContext?.sessionId && sessionContext.sessionId.length > 0
		? sessionContext.sessionId
		: sandbox.sessionId;
};

const applyTodoMutation = (
	sessionId: string,
	input:
		| { mode: "new"; todos: ReadonlyArray<TodoItemInput> }
		| { mode: "append"; todos: ReadonlyArray<TodoItemInput> }
		| { mode: "patch"; updates: ReadonlyArray<TodoPatchItemInput> }
		| { mode: "clear" },
	outputMode: "new" | "append" | "patch" | "clear",
): ToolResult => {
	const currentTodos = getTodosForSession(sessionId);
	let nextTodos: TodoItem[] = [];

	if (input.mode === "patch") {
		const patched = withPatchApplied(currentTodos, input.updates);
		if (patched.error) {
			return textResult(
				patched.error,
				{
					kind: "todo",
					summary: "Patch failed",
					operation: outputMode,
					error_detail: clipLine(patched.error, 240),
				},
				true,
			);
		}
		nextTodos = patched.todos;
	} else if (input.mode === "append") {
		nextTodos = normalizeTodoItems([...currentTodos, ...input.todos]);
	} else if (input.mode === "clear") {
		nextTodos = [];
	} else {
		nextTodos = normalizeTodoItems(input.todos);
	}

	const inProgressCount = countInProgressTodos(nextTodos);
	if (inProgressCount > 1) {
		const inProgressIds = nextTodos
			.filter((todo) => todo.status === "in_progress")
			.map((todo) => todo.id);
		const errorText = `Invalid todo state: ${inProgressCount} items are in_progress (${inProgressIds.join(", ")}). Keep at most one item in_progress so tasks can be handled one-by-one.`;
		return textResult(
			errorText,
			{
				kind: "todo",
				summary: "Invalid todo state",
				operation: outputMode,
				error_detail: clipLine(errorText, 240),
			},
			true,
		);
	}

	if (nextTodos.length === 0) {
		clearTodosForSession(sessionId);
	} else {
		setTodosForSession(sessionId, nextTodos);
	}
	const stats = getTodoStats(nextTodos);
	const nextTodo = pickNextTodo(nextTodos);
	const summary =
		outputMode === "clear"
			? "Cleared todo list"
			: `Updated (${outputMode}): ${stats.pending} pending, ${stats.inProgress} in progress, ${stats.completed} completed`;
	return textResult(formatSuccess(outputMode, nextTodos), {
		kind: "todo",
		summary,
		operation: outputMode,
		items: nextTodos.map((todo) => ({
			id: todo.id,
			content: todo.content,
			...(todo.activeForm ? { active_form: todo.activeForm } : {}),
			status: todo.status,
			priority: todo.priority,
		})),
		stats: {
			pending: stats.pending,
			in_progress: stats.inProgress,
			completed: stats.completed,
		},
		...(nextTodo ? { next_id: nextTodo.id } : {}),
	});
};

const formatTodoMutationCallDisplay = (
	operation: "new" | "append" | "patch" | "clear",
	args: Record<string, unknown>,
) => {
	const count =
		operation === "patch"
			? Array.isArray(args.updates)
				? args.updates.length
				: 0
			: Array.isArray(args.todos)
				? args.todos.length
				: 0;
	const summary =
		operation === "patch"
			? `Patch ${count} task(s)`
			: operation === "append"
				? `Append ${count} task(s)`
				: operation === "clear"
					? "Clear tasks"
					: `Set ${count} task(s)`;
	return {
		label: "TODO",
		summary,
		category: "todo" as const,
	};
};

const createTodoMutationTool = <TInput>(
	name: string,
	operation: "new" | "append" | "patch" | "clear",
	description: string,
	input: z.ZodType<TInput>,
	executeMutation: (sessionId: string, input: TInput) => ToolResult,
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	defineTool({
		name,
		description,
		input,
		formatCallDisplay: (args) => formatTodoMutationCallDisplay(operation, args),
		formatErrorDisplay: (error) => {
			const message = error instanceof Error ? error.message : String(error);
			const isValidationError =
				message.startsWith("Invalid tool arguments") ||
				message.startsWith("Tool input validation failed");
			return {
				kind: "todo",
				summary: isValidationError ? "Invalid todo input" : "Todo error",
				operation,
				error_detail: clipLine(message, 240),
			};
		},
		execute: async (parsedInput, ctx) => {
			const sessionId = await resolveTodoSessionId(
				ctx,
				sandboxKey,
				sessionContextKey,
			);
			return executeMutation(sessionId, parsedInput);
		},
	});

export const createTodoNewTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	createTodoMutationTool(
		"todo_new",
		"new",
		"Start or replace the in-session todo plan with a full task list.",
		todoNewInputSchema,
		(sessionId, input) =>
			applyTodoMutation(sessionId, { mode: "new", todos: input.todos }, "new"),
		sandboxKey,
		sessionContextKey,
	);

export const createTodoAppendTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	createTodoMutationTool(
		"todo_append",
		"append",
		"Append newly discovered tasks to the in-session todo plan.",
		todoAppendInputSchema,
		(sessionId, input) =>
			applyTodoMutation(
				sessionId,
				{ mode: "append", todos: input.todos },
				"append",
			),
		sandboxKey,
		sessionContextKey,
	);

export const createTodoPatchTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	createTodoMutationTool(
		"todo_patch",
		"patch",
		"Update or remove todo items in the in-session plan by stable ID.",
		todoPatchInputSchema,
		(sessionId, input) =>
			applyTodoMutation(
				sessionId,
				{ mode: "patch", updates: input.updates },
				"patch",
			),
		sandboxKey,
		sessionContextKey,
	);

export const createTodoClearTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	createTodoMutationTool(
		"todo_clear",
		"clear",
		"Clear the in-session todo plan.",
		todoClearInputSchema,
		(sessionId) => applyTodoMutation(sessionId, { mode: "clear" }, "clear"),
		sandboxKey,
		sessionContextKey,
	);
