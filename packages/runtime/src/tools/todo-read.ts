import type { DependencyKey, Tool } from "@codelia/core";
import { defineTool } from "@codelia/core";
import { z } from "zod";
import { getSandboxContext, type SandboxContext } from "../sandbox/context";
import { textResult } from "./display-helpers";
import {
	getToolSessionContext,
	type ToolSessionContext,
} from "./session-context";
import {
	countInProgressTodos,
	getTodoStats,
	getTodosForSession,
	pickNextTodo,
} from "./todo-store";

const statusSymbol: Record<"pending" | "in_progress" | "completed", string> = {
	pending: "[ ]",
	in_progress: "[>]",
	completed: "[x]",
};

export const createTodoReadTool = (
	sandboxKey: DependencyKey<SandboxContext>,
	sessionContextKey?: DependencyKey<ToolSessionContext>,
): Tool =>
	defineTool({
		name: "todo_read",
		description:
			"Read the in-session todo plan with execution order and next step.",
		input: z.object({}),
		formatCallDisplay: () => ({
			label: "TODO",
			summary: "Read plan",
			category: "todo",
		}),
		execute: async (_input, ctx) => {
			const sandbox = await getSandboxContext(ctx, sandboxKey);
			const sessionContext = sessionContextKey
				? await getToolSessionContext(ctx, sessionContextKey)
				: null;
			const todoSessionId =
				sessionContext?.sessionId && sessionContext.sessionId.length > 0
					? sessionContext.sessionId
					: sandbox.sessionId;
			const todos = getTodosForSession(todoSessionId);
			if (!todos.length) {
				return textResult("Todo list is empty", {
					kind: "todo",
					summary: "Todo list is empty",
					operation: "read",
					items: [],
					stats: { pending: 0, in_progress: 0, completed: 0 },
				});
			}
			const displayedTodos = [...todos];
			const lines: string[] = ["Todo plan:"];
			for (const [index, todo] of displayedTodos.entries()) {
				const label =
					todo.status === "in_progress" && todo.activeForm
						? todo.activeForm
						: todo.content;
				lines.push(
					`${index + 1}. ${statusSymbol[todo.status]} [${todo.id}] (p${todo.priority}) ${label}`,
				);
			}
			const stats = getTodoStats(displayedTodos);
			const nextTodo = pickNextTodo(displayedTodos);
			lines.push(
				`Summary: ${stats.pending} pending, ${stats.inProgress} in progress, ${stats.completed} completed`,
			);
			if (nextTodo) {
				lines.push(`Next: [${nextTodo.id}]`);
			} else {
				lines.push("Next: none");
			}
			const inProgressCount = countInProgressTodos(displayedTodos);
			const warning =
				inProgressCount > 1
					? `${inProgressCount} items are in_progress (expected at most 1).`
					: undefined;
			if (warning) {
				lines.push(`Warning: ${warning}`);
			}
			const summary = `${stats.pending} pending, ${stats.inProgress} in progress, ${stats.completed} completed`;
			return textResult(lines.join("\n"), {
				kind: "todo",
				summary,
				operation: "read",
				items: displayedTodos.map((todo) => ({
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
				...(warning ? { warning } : {}),
			});
		},
	});
