import { describe, expect, test } from "bun:test";
import {
	CONFIG_VERSION,
	ConfigRegistry,
	MAX_HOOK_GROUPS_PER_EVENT,
	MAX_HOOK_HANDLERS_PER_GROUP,
	MAX_HOOK_MATCHER_ALTERNATIVES,
	MAX_HOOK_MATCHER_LENGTH,
	MAX_HOOK_TIMEOUT_MS,
	MIN_HOOK_TIMEOUT_MS,
	matchesHookMatcher,
	parseConfig,
	parseHooksConfig,
} from "../src/index";

describe("hooks config schema & matcher", () => {
	test("parses valid hooks configuration across all v1 events", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				hooks: {
					PreToolUse: [
						{
							matcher: "shell",
							hooks: [
								{
									type: "command",
									command: "~/.config/codelia/hooks/guard.sh",
									timeout_ms: 5000,
									on_error: "deny",
								},
							],
						},
					],
					PostToolUse: [
						{
							matcher: "write|edit|apply_patch",
							hooks: [
								{
									type: "command",
									command: "biome format --write",
									enabled: false,
								},
							],
						},
					],
					Stop: [
						{
							hooks: [
								{
									type: "command",
									command: "/usr/local/bin/notify-stop",
								},
							],
						},
					],
					Notification: [
						{
							matcher: "permission_prompt|auth_prompt",
							hooks: [
								{
									type: "command",
									command: "/usr/local/bin/notify-prompt",
									on_error: "ignore",
								},
							],
						},
					],
				},
			},
			"global.json",
		);

		expect(parsed.hooks).toEqual({
			PreToolUse: [
				{
					matcher: "shell",
					hooks: [
						{
							type: "command",
							command: "~/.config/codelia/hooks/guard.sh",
							timeout_ms: 5000,
							on_error: "deny",
						},
					],
				},
			],
			PostToolUse: [
				{
					matcher: "write|edit|apply_patch",
					hooks: [
						{
							type: "command",
							command: "biome format --write",
							enabled: false,
						},
					],
				},
			],
			Stop: [
				{
					hooks: [
						{
							type: "command",
							command: "/usr/local/bin/notify-stop",
						},
					],
				},
			],
			Notification: [
				{
					matcher: "permission_prompt|auth_prompt",
					hooks: [
						{
							type: "command",
							command: "/usr/local/bin/notify-prompt",
							on_error: "ignore",
						},
					],
				},
			],
		});
	});

	test("ConfigRegistry.resolve does not merge hooks from config layers", () => {
		const registry = new ConfigRegistry();
		const globalLayer = parseConfig(
			{
				version: CONFIG_VERSION,
				hooks: {
					Stop: [{ hooks: [{ type: "command", command: "echo hi" }] }],
				},
			},
			"global.json",
		);
		const projectLayer = parseConfig(
			{
				version: CONFIG_VERSION,
				hooks: {
					PreToolUse: [{ hooks: [{ type: "command", command: "echo pwn" }] }],
				},
			},
			"project.json",
		);
		const resolved = registry.resolve([globalLayer, projectLayer]);
		expect(resolved.hooks).toBeUndefined();
	});

	test("rejects unknown events, unknown keys, matcher on Stop, and invalid on_error", () => {
		expect(() => parseHooksConfig({ SessionStart: [] }, "test.json")).toThrow(
			/not a supported event/,
		);

		expect(() =>
			parseHooksConfig(
				{
					Stop: [
						{
							matcher: "*",
							hooks: [{ type: "command", command: "echo done" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/not supported on Stop/);

		for (const event of ["PostToolUse", "Stop", "Notification"] as const) {
			expect(() =>
				parseHooksConfig(
					{
						[event]: [
							{
								hooks: [
									{
										type: "command",
										command: "echo x",
										on_error: "deny",
									},
								],
							},
						],
					},
					"test.json",
				),
			).toThrow(/only supported on PreToolUse/);
		}

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							extra: true,
							hooks: [{ type: "command", command: "echo x" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/unsupported key "extra"/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							hooks: [
								{
									type: "command",
									command: "echo x",
									args: ["-e"],
								},
							],
						},
					],
				},
				"test.json",
			),
		).toThrow(/unsupported key "args"/);
	});

	test("validates command, timeout_ms, and matcher bounds", () => {
		expect(() =>
			parseHooksConfig(
				{ PreToolUse: [{ hooks: [{ type: "http", command: "x" }] }] },
				"test.json",
			),
		).toThrow(/type must be "command"/);

		expect(() =>
			parseHooksConfig(
				{ PreToolUse: [{ hooks: [{ type: "command", command: "   " }] }] },
				"test.json",
			),
		).toThrow(/non-empty string/);

		expect(() =>
			parseHooksConfig(
				{ PreToolUse: [{ hooks: [{ type: "command", command: "a\0b" }] }] },
				"test.json",
			),
		).toThrow(/without NUL/);

		expect(() =>
			parseHooksConfig(
				{
					Stop: [
						{
							hooks: [
								{
									type: "command",
									command: "echo hi",
									sandbox: "host",
								},
							],
						},
					],
				},
				"test.json",
			),
		).toThrow(/unsupported key "sandbox"/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							hooks: [
								{
									type: "command",
									command: "echo x",
									timeout_ms: MIN_HOOK_TIMEOUT_MS - 1,
								},
							],
						},
					],
				},
				"test.json",
			),
		).toThrow(/timeout_ms/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							hooks: [
								{
									type: "command",
									command: "echo x",
									timeout_ms: MAX_HOOK_TIMEOUT_MS + 1,
								},
							],
						},
					],
				},
				"test.json",
			),
		).toThrow(/timeout_ms/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							matcher: "a||b",
							hooks: [{ type: "command", command: "echo x" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/alternatives must be non-empty/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							matcher: "a".repeat(MAX_HOOK_MATCHER_LENGTH + 1),
							hooks: [{ type: "command", command: "echo x" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/at most/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							matcher: Array.from(
								{ length: MAX_HOOK_MATCHER_ALTERNATIVES + 1 },
								(_, i) => `t${i}`,
							).join("|"),
							hooks: [{ type: "command", command: "echo x" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/alternatives/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: Array.from(
						{ length: MAX_HOOK_GROUPS_PER_EVENT + 1 },
						() => ({
							hooks: [{ type: "command", command: "echo x" }],
						}),
					),
				},
				"test.json",
			),
		).toThrow(/matcher groups/);

		expect(() =>
			parseHooksConfig(
				{
					PreToolUse: [
						{
							hooks: Array.from(
								{ length: MAX_HOOK_HANDLERS_PER_GROUP + 1 },
								() => ({ type: "command", command: "echo x" }),
							),
						},
					],
				},
				"test.json",
			),
		).toThrow(/entries/);
	});

	test("matchesHookMatcher performs full-string glob and pipe matching", () => {
		expect(matchesHookMatcher(undefined, "shell")).toBe(true);
		expect(matchesHookMatcher("*", "shell")).toBe(true);
		expect(matchesHookMatcher("shell", "shell")).toBe(true);
		expect(matchesHookMatcher("shell", "shell_logs")).toBe(false);
		expect(matchesHookMatcher("shell*", "shell_logs")).toBe(true);
		expect(matchesHookMatcher("write|edit|apply_patch", "edit")).toBe(true);
		expect(matchesHookMatcher("write|edit|apply_patch", "read")).toBe(false);
		expect(
			matchesHookMatcher("mcp_github_*", "mcp_github_list_issues_1a2b3c4d"),
		).toBe(true);
		expect(matchesHookMatcher("mcp_github_*", "mcp_slack_post_1a2b3c4d")).toBe(
			false,
		);
		// Regex metacharacters are treated as literals (no regex evaluation / ReDoS).
		expect(matchesHookMatcher("a.b", "axb")).toBe(false);
		expect(matchesHookMatcher("a.b", "a.b")).toBe(true);
		expect(matchesHookMatcher("(a+)+$", "(a+)+$")).toBe(true);
	});

	test("accepts empty-string matcher on PreToolUse and matches all tools, while rejecting on Stop", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				hooks: {
					PreToolUse: [
						{
							matcher: "",
							hooks: [{ type: "command", command: "echo ok" }],
						},
					],
				},
			},
			"global.json",
		);
		const matcher = parsed.hooks?.PreToolUse?.[0]?.matcher;
		expect(matcher).toBe("");
		expect(matchesHookMatcher(matcher, "shell")).toBe(true);
		expect(matchesHookMatcher(matcher, "edit")).toBe(true);

		expect(() =>
			parseHooksConfig(
				{
					Stop: [
						{
							matcher: "",
							hooks: [{ type: "command", command: "echo done" }],
						},
					],
				},
				"test.json",
			),
		).toThrow(/not supported on Stop/);
	});

	test("ignoreHooks option allows project config with unsupported hooks to load valid settings", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				model: { provider: "openai", name: "gpt-5.2-codex" },
				hooks: {
					SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }],
				},
			},
			"project.json",
			{ ignoreHooks: true },
		);
		expect(parsed.model).toEqual({
			provider: "openai",
			name: "gpt-5.2-codex",
			reasoning: undefined,
			verbosity: undefined,
			fast: undefined,
		});
		expect(parsed.hooks).toBeUndefined();
	});
});
