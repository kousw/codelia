import { describe, expect, test } from "bun:test";
import {
	CONFIG_GROUP_DEFAULT_WRITE_SCOPE,
	CONFIG_VERSION,
	ConfigRegistry,
	parseConfig,
} from "../src/index";

describe("@codelia/config", () => {
	test("write scope policy covers all top-level config groups", () => {
		expect(CONFIG_GROUP_DEFAULT_WRITE_SCOPE).toEqual({
			session: "global",
			model: "global",
			providers: "global",
			auth: "global",
			subagent: "global",
			experimental: "global",
			permissions: "project",
			mcp: "project",
			agents: "project",
			skills: "project",
			execution_environment: "project",
			search: "project",
			image_generation: "global",
			tui: "global",
			update: "global",
			worktree: "global",
			shell: "global",
			hooks: "global",
		});
	});

	test("session titles preserve explicit booleans and leave missing settings unset", () => {
		for (const auto_title of [true, false, "true", 1, undefined]) {
			const config = parseConfig(
				{ version: 1, session: { auto_title } },
				"config",
			);
			expect(config.session?.auto_title).toBe(
				typeof auto_title === "boolean" ? auto_title : undefined,
			);
		}
	});

	test("parseConfig validates auth.storage", () => {
		for (const storage of ["auto", "keyring", "file"] as const) {
			const parsed = parseConfig(
				{ version: CONFIG_VERSION, auth: { storage } },
				"test.json",
			);
			expect(parsed.auth).toEqual({ storage });
		}
		expect(() =>
			parseConfig(
				{ version: CONFIG_VERSION, auth: { storage: "invalid" } },
				"test.json",
			),
		).toThrow();
	});

	test("parseConfig returns model fields", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				model: {
					provider: "openai",
					name: "gpt-5.2-codex",
					reasoning: "medium",
					verbosity: "low",
					fast: true,
				},
			},
			"test.json",
		);

		expect(parsed).toEqual({
			version: CONFIG_VERSION,
			model: {
				provider: "openai",
				name: "gpt-5.2-codex",
				reasoning: "medium",
				verbosity: "low",
				fast: true,
			},
		});
	});

	test("parseConfig returns experimental openai fields", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				experimental: {
					openai: {
						websocket_mode: "auto",
					},
				},
			},
			"test.json",
		);

		expect(parsed.experimental).toEqual({
			openai: {
				websocket_mode: "auto",
			},
		});
	});

	test("parseConfig returns permissions rules", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				permissions: {
					allow: [
						{ tool: "read" },
						{ tool: "bash", command: "rg" },
						{ tool: "skill_load", skill_name: "repo-review" },
					],
					deny: [{ tool: "bash", command_glob: "rm *" }],
				},
			},
			"test.json",
		);

		expect(parsed.permissions).toEqual({
			allow: [
				{ tool: "read" },
				{ tool: "bash", command: "rg" },
				{ tool: "skill_load", skill_name: "repo-review" },
			],
			deny: [{ tool: "bash", command_glob: "rm *" }],
		});
	});

	test("parseConfig ignores invalid skill_name in permission rules", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				permissions: {
					allow: [{ tool: "skill_load", skill_name: "Repo Review" }],
				},
			},
			"test.json",
		);

		expect(parsed.permissions?.allow).toEqual([{ tool: "skill_load" }]);
	});

	test("parseConfig parses valid mcp_server/mcp_tool rules and rejects rules with invalid MCP fields", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				permissions: {
					allow: [
						{ tool: "mcp", mcp_server: "github" },
						{ tool: "mcp", mcp_server: "github", mcp_tool: "list_*" },
						{ tool: "mcp", mcp_server: "bad server!" },
						{ tool: "mcp", mcp_server: "github", mcp_tool: "with space" },
					],
					deny: [
						{ tool: "mcp", mcp_server: "prod-db", mcp_tool: "drop_*" },
						{ tool: "mcp_*" },
					],
				},
			},
			"test.json",
		);

		expect(parsed.permissions).toEqual({
			allow: [
				{ tool: "mcp", mcp_server: "github" },
				{ tool: "mcp", mcp_server: "github", mcp_tool: "list_*" },
			],
			deny: [
				{ tool: "mcp", mcp_server: "prod-db", mcp_tool: "drop_*" },
				{ tool: "mcp_*" },
			],
		});
	});

	test("parseConfig returns mcp server config", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				mcp: {
					servers: {
						remote: {
							transport: "http",
							url: "https://example.com/mcp",
							headers: { "X-Workspace": "codelia" },
							request_timeout_ms: 45000,
							oauth: {
								authorization_url: "https://example.com/oauth/authorize",
								token_url: "https://example.com/oauth/token",
								registration_url: "https://example.com/oauth/register",
								client_id: "codelia-dev",
							},
						},
						local: {
							transport: "stdio",
							command: "npx",
							args: ["-y", "@modelcontextprotocol/server-filesystem"],
						},
					},
				},
			},
			"test.json",
		);

		expect(parsed.mcp).toEqual({
			servers: {
				remote: {
					transport: "http",
					url: "https://example.com/mcp",
					headers: { "X-Workspace": "codelia" },
					request_timeout_ms: 45000,
					oauth: {
						authorization_url: "https://example.com/oauth/authorize",
						token_url: "https://example.com/oauth/token",
						registration_url: "https://example.com/oauth/register",
						client_id: "codelia-dev",
					},
				},
				local: {
					transport: "stdio",
					command: "npx",
					args: ["-y", "@modelcontextprotocol/server-filesystem"],
				},
			},
		});
	});

	test("parseConfig ignores MCP servers with invalid server id", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				mcp: {
					servers: {
						remote_1: {
							transport: "http",
							url: "https://example.com/mcp",
						},
						"invalid id": {
							transport: "http",
							url: "https://example.com/invalid-space",
						},
						"": {
							transport: "stdio",
							command: "npx",
						},
					},
				},
			},
			"test.json",
		);

		expect(parsed.mcp).toEqual({
			servers: {
				remote_1: {
					transport: "http",
					url: "https://example.com/mcp",
				},
			},
		});
	});

	test("parseConfig ignores MCP servers with id longer than 64 chars", () => {
		const longId = "a".repeat(65);
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				mcp: {
					servers: {
						[longId]: {
							transport: "http",
							url: "https://example.com/mcp",
						},
						ok: {
							transport: "stdio",
							command: "npx",
						},
					},
				},
			},
			"test.json",
		);

		expect(parsed.mcp).toEqual({
			servers: {
				ok: {
					transport: "stdio",
					command: "npx",
				},
			},
		});
	});

	test("parseConfig and ConfigRegistry merge mcp.tool_discovery and per-server tool_loading", () => {
		const globalLayer = parseConfig(
			{
				version: CONFIG_VERSION,
				mcp: {
					tool_discovery: {
						mode: "auto",
						eager_threshold: 12,
						catalog: { max_entries: 100, max_bytes: 16384 },
						search: { default_limit: 8, max_limit: 30 },
					},
					servers: {
						github: {
							transport: "http",
							url: "https://example.com/github",
							tool_loading: "deferred",
						},
					},
				},
			},
			"global.json",
		);
		const projectLayer = parseConfig(
			{
				version: CONFIG_VERSION,
				mcp: {
					tool_discovery: {
						eager_threshold: 0,
						search: { default_limit: 5 },
					},
				},
			},
			"project.json",
		);

		const registry = new ConfigRegistry();
		const merged = registry.resolve([globalLayer, projectLayer]);
		expect(merged.mcp).toEqual({
			servers: {
				github: {
					transport: "http",
					url: "https://example.com/github",
					tool_loading: "deferred",
				},
			},
			tool_discovery: {
				mode: "auto",
				eager_threshold: 0,
				catalog: { max_entries: 100, max_bytes: 16384 },
				search: { default_limit: 5, max_limit: 30 },
			},
		});
	});

	test("parseConfig rejects non-object config values", () => {
		const cases: Array<{ label: string; value: unknown }> = [
			{ label: "null", value: null },
			{ label: "array", value: [] },
			{ label: "string", value: "nope" },
		];

		for (const testCase of cases) {
			expect(() => parseConfig(testCase.value, "test.json")).toThrow(
				"config must be an object",
			);
		}
	});

	test("parseConfig throws on unsupported version", () => {
		expect(() => parseConfig({ version: 2 }, "test.json")).toThrow(
			"unsupported version",
		);
	});

	test("parseConfig ignores non-string model fields", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				model: {
					provider: 123,
					name: true,
					reasoning: { mode: "high" },
					verbosity: ["medium"],
				},
			},
			"test.json",
		);

		expect(parsed).toEqual({
			version: CONFIG_VERSION,
			model: {
				provider: undefined,
				name: undefined,
				reasoning: undefined,
				verbosity: undefined,
			},
		});
	});

	test("parseConfig returns skills config", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				skills: {
					enabled: false,
					initial: {
						maxEntries: 100,
						maxBytes: 16 * 1024,
					},
					search: {
						defaultLimit: 5,
						maxLimit: 25,
					},
				},
			},
			"test.json",
		);

		expect(parsed.skills).toEqual({
			enabled: false,
			initial: {
				maxEntries: 100,
				maxBytes: 16 * 1024,
			},
			search: {
				defaultLimit: 5,
				maxLimit: 25,
			},
		});
	});

	test("parseConfig ignores invalid skills values", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				skills: {
					enabled: "yes",
					initial: {
						maxEntries: -1,
						maxBytes: 0,
					},
					search: {
						defaultLimit: 0,
						maxLimit: 1.5,
					},
				},
			},
			"test.json",
		);

		expect(parsed.skills).toBeUndefined();
	});

	test("parseConfig returns execution_environment config", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				execution_environment: {
					startup_checks: {
						enabled: false,
						mode: "replace",
						commands: [
							["python3", "--version"],
							["rg", "--version"],
						],
						timeout_ms: 2500,
					},
				},
			},
			"test.json",
		);

		expect(parsed.execution_environment).toEqual({
			startup_checks: {
				enabled: false,
				mode: "replace",
				commands: [
					["python3", "--version"],
					["rg", "--version"],
				],
				timeout_ms: 2500,
			},
		});
	});

	test("parseConfig ignores invalid execution_environment values", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				execution_environment: {
					startup_checks: {
						enabled: "yes",
						mode: "merge",
						commands: ["python --version", ["", "  "]],
						timeout_ms: 0,
					},
				},
			},
			"test.json",
		);

		expect(parsed.execution_environment).toBeUndefined();
	});

	test("parseConfig returns tui config", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				tui: {
					theme: "ocean",
				},
			},
			"test.json",
		);

		expect(parsed.tui).toEqual({
			theme: "ocean",
		});
	});

	test("parseConfig returns search config", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				search: {
					mode: "auto",
					native: {
						providers: ["openai", "anthropic"],
						search_context_size: "high",
						allowed_domains: ["example.com"],
						user_location: {
							country: "US",
							timezone: "America/Los_Angeles",
						},
					},
					local: {
						backend: "brave",
						brave_api_key_env: "BRAVE_KEY",
					},
					xai: {
						x_search: {
							enabled: true,
							allowed_x_handles: ["@xai", "openai"],
							from_date: "2026-01-01",
							to_date: "2026-07-19",
							enable_image_understanding: true,
							enable_video_understanding: false,
						},
					},
				},
			},
			"test.json",
		);

		expect(parsed.search).toEqual({
			mode: "auto",
			native: {
				providers: ["openai", "anthropic"],
				search_context_size: "high",
				allowed_domains: ["example.com"],
				user_location: {
					country: "US",
					timezone: "America/Los_Angeles",
				},
			},
			local: {
				backend: "brave",
				brave_api_key_env: "BRAVE_KEY",
			},
			xai: {
				x_search: {
					enabled: true,
					allowed_x_handles: ["@xai", "openai"],
					from_date: "2026-01-01",
					to_date: "2026-07-19",
					enable_image_understanding: true,
					enable_video_understanding: false,
				},
			},
		});
	});

	test("parseConfig ignores invalid search values", () => {
		const parsed = parseConfig(
			{
				version: CONFIG_VERSION,
				search: {
					mode: "hybrid",
					native: {
						search_context_size: "max",
						providers: ["openai", 1],
					},
					local: {
						backend: "google",
						brave_api_key_env: 123,
					},
				},
			},
			"test.json",
		);

		expect(parsed.search).toEqual({
			native: {
				providers: ["openai"],
			},
		});
	});

	test("ConfigRegistry merges defaults with overrides", () => {
		const registry = new ConfigRegistry();
		registry.registerDefaults({
			model: {
				provider: "openai",
				name: "default",
				reasoning: "low",
				verbosity: "medium",
			},
			experimental: {
				openai: {
					websocket_mode: "off",
				},
			},
			permissions: {
				allow: [{ tool: "read" }],
			},
			mcp: {
				servers: {
					defaultServer: {
						transport: "http",
						url: "https://default.example.com/mcp",
						enabled: true,
					},
				},
			},
			skills: {
				enabled: true,
				initial: {
					maxEntries: 200,
				},
				search: {
					defaultLimit: 8,
				},
			},
			execution_environment: {
				startup_checks: {
					enabled: true,
					commands: [["rg", "--version"]],
					timeout_ms: 1200,
				},
			},
			search: {
				mode: "auto",
				native: {
					providers: ["openai", "anthropic"],
				},
			},
			tui: {
				theme: "codelia",
			},
		});

		const effective = registry.resolve([
			{
				model: {
					name: "override",
					verbosity: "high",
				},
				experimental: {
					openai: {
						websocket_mode: "auto",
					},
				},
				permissions: {
					allow: [{ tool: "bash", command: "rg" }],
					deny: [{ tool: "bash", command: "rm" }],
				},
				mcp: {
					servers: {
						defaultServer: {
							transport: "http",
							url: "https://project.example.com/mcp",
							enabled: false,
						},
						localServer: {
							transport: "stdio",
							command: "npx",
						},
					},
				},
				skills: {
					initial: {
						maxBytes: 65536,
					},
					search: {
						maxLimit: 40,
					},
				},
				execution_environment: {
					startup_checks: {
						mode: "append",
						commands: [["python3", "--version"]],
					},
				},
				search: {
					mode: "native",
					native: {
						providers: ["openai"],
					},
					local: {
						backend: "ddg",
					},
				},
				tui: {
					theme: "ocean",
				},
			},
		]);

		expect(effective.model).toEqual({
			provider: "openai",
			name: "override",
			reasoning: "low",
			verbosity: "high",
		});
		expect(effective.experimental).toEqual({
			openai: {
				websocket_mode: "auto",
			},
		});
		expect(effective.permissions).toEqual({
			allow: [{ tool: "read" }, { tool: "bash", command: "rg" }],
			deny: [{ tool: "bash", command: "rm" }],
		});
		expect(effective.mcp).toEqual({
			servers: {
				defaultServer: {
					transport: "http",
					url: "https://project.example.com/mcp",
					enabled: false,
				},
				localServer: {
					transport: "stdio",
					command: "npx",
				},
			},
		});
		expect(effective.skills).toEqual({
			enabled: true,
			initial: {
				maxEntries: 200,
				maxBytes: 65536,
			},
			search: {
				defaultLimit: 8,
				maxLimit: 40,
			},
		});
		expect(effective.execution_environment).toEqual({
			startup_checks: {
				enabled: true,
				mode: "append",
				commands: [
					["rg", "--version"],
					["python3", "--version"],
				],
				timeout_ms: 1200,
			},
		});
		expect(effective.search).toEqual({
			mode: "native",
			native: {
				providers: ["openai"],
			},
			local: {
				backend: "ddg",
			},
		});
		expect(effective.tui).toEqual({
			theme: "ocean",
		});
	});
});

test("subagent profiles merge by name, replacing model settings without altering the parent model", () => {
	const registry = new ConfigRegistry();
	const global = parseConfig(
		{
			version: 1,
			model: { provider: "openai", name: "parent" },
			subagent: {
				max_concurrent: 12,
				default_profile: "research",
				profiles: {
					research: {
						description: "Investigation",
						model: {
							provider: "openrouter",
							name: "vendor/research",
							fast: true,
						},
					},
					review: { model: { provider: "anthropic", name: "reviewer" } },
				},
			},
		},
		"global",
	);
	const project = parseConfig(
		{
			version: 1,
			subagent: {
				default_profile: "review",
				profiles: {
					research: {
						description: "Project research",
						model: { provider: "xai", name: "custom-model" },
					},
				},
			},
		},
		"project",
	);
	const resolved = registry.resolve([global, project]);
	expect(resolved.subagent?.max_concurrent).toBe(12);
	const concurrencyOverride = parseConfig(
		{ version: 1, subagent: { max_concurrent: 2 } },
		"project",
	);
	const overridden = registry.resolve([global, project, concurrencyOverride]);
	expect(overridden.subagent).toEqual({
		...resolved.subagent,
		max_concurrent: 2,
	});
	expect(resolved.model).toEqual(global.model);
	expect(resolved.subagent?.default_profile).toBe("review");
	expect(resolved.subagent?.profiles?.research).toEqual(
		project.subagent?.profiles?.research,
	);
	expect(resolved.subagent?.profiles?.research.model.fast).toBeUndefined();
	expect(resolved.subagent?.profiles?.review).toEqual(
		global.subagent?.profiles?.review,
	);
	expect(() =>
		parseConfig(
			{ version: 1, subagent: { profiles: { broken: { model: {} } } } },
			"bad",
		),
	).toThrow("model.name");
});

test("subagent concurrency rejects invalid values instead of silently using a default", () => {
	for (const max_concurrent of [0, -1, 1.5, 17, "8", null, Infinity, NaN]) {
		expect(() =>
			parseConfig({ version: 1, subagent: { max_concurrent } }, "test"),
		).toThrow("subagent.max_concurrent");
	}
	for (const max_concurrent of [1, 16]) {
		expect(
			parseConfig({ version: 1, subagent: { max_concurrent } }, "test").subagent
				?.max_concurrent,
		).toBe(max_concurrent);
	}
});

test.each([true, false, "ultrafast"] as const)(
	"preserves explicit fast selection %s in config and profiles",
	(fast) => {
		const parsed = parseConfig(
			{
				version: 1,
				model: { fast },
				subagent: {
					profiles: { speed: { model: { name: "gpt-6-astra", fast } } },
				},
			},
			"test.json",
		);
		expect(parsed.model?.fast).toBe(fast);
		expect(parsed.subagent?.profiles?.speed.model.fast).toBe(fast);
	},
);

test("rejects invalid explicit speed values", () => {
	expect(() =>
		parseConfig({ version: 1, model: { fast: "ultra" } }, "test.json"),
	).toThrow("model.fast must be");
});

test("parseConfig validates user-only shell config schema", () => {
	const parsed = parseConfig(
		{
			version: CONFIG_VERSION,
			shell: {
				mode: "user-snapshot",
				snapshot: {
					source: "login",
					probe: "confined",
					timeout_ms: 4000,
				},
				env: {
					inherit: "filtered",
					allow: ["CUSTOM_API_KEY"],
					deny: ["NOISY_VAR"],
					set: { CUSTOM_CACHE: "/tmp/cache" },
				},
			},
		},
		"test.json",
	);
	expect(parsed.shell).toEqual({
		mode: "user-snapshot",
		snapshot: {
			source: "login",
			probe: "confined",
			timeout_ms: 4000,
		},
		env: {
			inherit: "filtered",
			allow: ["CUSTOM_API_KEY"],
			deny: ["NOISY_VAR"],
			set: { CUSTOM_CACHE: "/tmp/cache" },
		},
	});

	expect(() =>
		parseConfig({ version: 1, shell: { mode: "fish" } }, "test.json"),
	).toThrow("shell.mode");
	expect(() =>
		parseConfig(
			{ version: 1, shell: { snapshot: { probe: "invalid" } } },
			"test.json",
		),
	).toThrow("shell.snapshot.probe");
	expect(() =>
		parseConfig(
			{ version: 1, shell: { env: { allow: ["BAD-KEY"] } } },
			"test.json",
		),
	).toThrow("shell.env.allow");
	expect(() =>
		parseConfig(
			{ version: 1, shell: { env: { set: { OK: "bad\0val" } } } },
			"test.json",
		),
	).toThrow("NUL");

	const withNetwork = parseConfig(
		{
			version: 1,
			shell: {
				network: {
					allow_domains: [
						"Registry.NPMJS.org.",
						"*.GitHubUserContent.com",
						"registry.npmjs.org",
					],
					deny_domains: ["evil.example.com"],
				},
			},
		},
		"test.json",
	);
	expect(withNetwork.shell?.network).toEqual({
		allow_domains: ["registry.npmjs.org", "*.githubusercontent.com"],
		deny_domains: ["evil.example.com"],
	});

	for (const badDomain of [
		"localhost",
		"127.0.0.1",
		"169.254.169.254",
		"*",
		"*.com",
		"https://github.com",
		"github.com:443",
		"foo.local",
		"metadata.google.internal",
	]) {
		expect(() =>
			parseConfig(
				{ version: 1, shell: { network: { allow_domains: [badDomain] } } },
				"test.json",
			),
		).toThrow("shell.network.allow_domains");
	}
});
