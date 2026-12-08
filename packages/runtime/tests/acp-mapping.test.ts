import { describe, expect, test } from "bun:test";
import {
	buildAcpModeState,
	buildAcpModelState,
	createAcpEventProjector,
	extractToolLocations,
	formatToolTitle,
	inferAcpToolKind,
	mapAcpPermissionOutcomeToConfirmResult,
	mapAcpPermissionOutcomeToPickResult,
	mapAcpPromptToRunInput,
	mapRunTerminationToStopReason,
	mapUiConfirmToAcpPermission,
	mapUiPickToAcpPermission,
	parseModelSelectionId,
} from "../src/acp/mapping";

describe("ACP mapping", () => {
	test("maps text, image, resource, and resource_link blocks to RunInput", () => {
		expect(
			mapAcpPromptToRunInput([
				{ type: "text", text: "Hello" },
				{ type: "text", text: "World" },
			]),
		).toEqual({ type: "text", text: "Hello\nWorld" });

		const multimodal = mapAcpPromptToRunInput([
			{ type: "text", text: "Inspect this" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{
				type: "resource",
				resource: { uri: "file:///a.ts", text: "export const x = 1;" },
			},
			{
				type: "resource_link",
				uri: "file:///b.ts",
				name: "b.ts",
				description: "helper",
			},
		]);
		expect(multimodal.type).toBe("parts");
		if (multimodal.type === "parts") {
			expect(multimodal.parts).toHaveLength(4);
			expect(multimodal.parts[1]).toEqual({
				type: "image_url",
				image_url: {
					url: "data:image/png;base64,AAAA",
					media_type: "image/png",
				},
			});
			expect(multimodal.parts[2]).toEqual({
				type: "text",
				text: "[Resource: file:///a.ts]\nexport const x = 1;",
			});
			expect(multimodal.parts[3]).toEqual({
				type: "text",
				text: "[Resource link: b.ts (file:///b.ts) — helper]",
			});
		}

		expect(() => mapAcpPromptToRunInput([])).toThrow();
	});

	test("maps tool kinds, locations, and titles", () => {
		expect(inferAcpToolKind("read")).toBe("read");
		expect(inferAcpToolKind("edit")).toBe("edit");
		expect(inferAcpToolKind("shell")).toBe("execute");
		expect(inferAcpToolKind("grep_search")).toBe("search");
		expect(inferAcpToolKind("webfetch")).toBe("fetch");
		expect(inferAcpToolKind("unknown_tool")).toBe("other");

		expect(
			extractToolLocations("read_line", {
				file_path: "/repo/a.ts",
				offset: 12,
			}),
		).toEqual([{ path: "/repo/a.ts", line: 12 }]);
		expect(formatToolTitle("shell", undefined, { command: "bun test" })).toBe(
			"shell: bun test",
		);
	});

	test("maps ui.pick.request and ui.confirm.request to ACP permission dialogs fail-closed", () => {
		const { request, validOptionIds } = mapUiPickToAcpPermission(
			{
				title: "Approve shell?",
				message: "Command: bun test",
				approval: true,
				items: [
					{ id: "req-1/allow_once", label: "Run once" },
					{ id: "req-1/setup_allowance", label: "Always allow…" },
					{
						id: "req-1/save_project",
						label: "Save for workspace",
						detail: "bun test",
					},
					{ id: "req-1/deny_continue", label: "Skip" },
					{ id: "req-1/deny_stop", label: "Deny and stop turn" },
				],
			},
			"tc-1",
		);
		expect(request.toolCall.kind).toBe("execute");
		expect(request.options.map((opt) => opt.kind)).toEqual([
			"allow_once",
			"allow_always",
			"reject_once",
			"reject_always",
		]);
		expect(validOptionIds.has("req-1/setup_allowance")).toBe(false);

		expect(
			mapAcpPermissionOutcomeToPickResult(
				{ outcome: { outcome: "selected", optionId: "req-1/allow_once" } },
				validOptionIds,
			),
		).toEqual({ ids: ["req-1/allow_once"] });
		expect(
			mapAcpPermissionOutcomeToPickResult(
				{ outcome: { outcome: "selected", optionId: "forged-id" } },
				validOptionIds,
			),
		).toEqual({ ids: [] });
		expect(
			mapAcpPermissionOutcomeToPickResult(
				{ outcome: { outcome: "cancelled" } },
				validOptionIds,
			),
		).toEqual({ ids: [] });

		const confirm = mapUiConfirmToAcpPermission(
			{ title: "Proceed?", message: "Dangerous change" },
			"tc-2",
		);
		expect(confirm.options).toHaveLength(2);
		expect(
			mapAcpPermissionOutcomeToConfirmResult({
				outcome: { outcome: "selected", optionId: "allow" },
			}),
		).toEqual({ ok: true });
		expect(
			mapAcpPermissionOutcomeToConfirmResult({
				outcome: { outcome: "cancelled" },
			}),
		).toEqual({ ok: false });
	});

	test("deduplicates streamed deltas against authoritative text/final and replays history", () => {
		const projector = createAcpEventProjector();

		expect(
			projector.project({
				type: "text.delta",
				delta: "Hel",
				stream_id: "s1",
				index: 0,
			}),
		).toEqual([
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Hel" },
			},
		]);
		expect(
			projector.project({
				type: "text.delta",
				delta: "lo",
				stream_id: "s1",
				index: 0,
			}),
		).toEqual([
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "lo" },
			},
		]);
		// Authoritative final after deltas must not duplicate streamed text.
		expect(projector.project({ type: "final", content: "Hello" })).toEqual([]);

		// Non-delta step emits authoritative text/final normally.
		projector.resetTurn();
		expect(
			projector.project({ type: "final", content: "Direct reply" }),
		).toEqual([
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Direct reply" },
			},
		]);

		// Replayed history projects user_message_chunk and agent_message_chunk.
		expect(
			projector.project(
				{ type: "hidden_user_message", content: "User asked" },
				{ replayed: true, seq: -1 },
			),
		).toEqual([
			{
				sessionUpdate: "user_message_chunk",
				content: { type: "text", text: "User asked" },
			},
		]);
	});

	test("maps mode/model metadata and stop reasons", () => {
		const modes = buildAcpModeState(undefined, "readonly");
		expect(modes?.currentModeId).toBe("readonly");
		expect(modes?.availableModes.map((m) => m.id)).toEqual([
			"readonly",
			"workspace-write",
			"full-access",
		]);

		const models = buildAcpModelState({
			provider: "openai",
			models: ["gpt-5"],
			current: "gpt-5",
		});
		expect(models?.currentModelId).toBe("openai/gpt-5");

		expect(
			parseModelSelectionId(
				"openrouter/anthropic/claude-sonnet-4",
				["openai", "openrouter"],
				"openai",
			),
		).toEqual({
			provider: "openrouter",
			name: "anthropic/claude-sonnet-4",
		});
		expect(
			parseModelSelectionId(
				"anthropic/claude-sonnet-4",
				["openai", "openrouter"],
				"openrouter",
			),
		).toEqual({
			provider: "openrouter",
			name: "anthropic/claude-sonnet-4",
		});

		expect(mapRunTerminationToStopReason("completed", "max_steps")).toBe(
			"max_turn_requests",
		);
		expect(
			mapRunTerminationToStopReason("completed", "permission_denied"),
		).toBe("refusal");
		expect(mapRunTerminationToStopReason("cancelled")).toBe("cancelled");
		expect(mapRunTerminationToStopReason("completed")).toBe("end_turn");
	});
});
