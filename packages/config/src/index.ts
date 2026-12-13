import {
	parseResponsesProviders,
	type ResponsesProviderConfig,
} from "./responses-provider";

export * from "./responses-provider";

import {
	type ImageGenerationConfig,
	parseImageGenerationConfig,
} from "./image-generation";

export * from "./image-generation";

import { type HooksConfig, parseHooksConfig } from "./hooks";

export * from "./hooks";

export type ModelConfig = {
	provider?: string;
	name?: string;
	reasoning?: string;
	verbosity?: string;
	fast?: boolean | "ultrafast";
};

export const SUBAGENT_MAX_CONCURRENT_LIMIT = 16;

export type SubagentConfig = {
	max_concurrent?: number;
	default_profile?: string;
	profiles?: Record<
		string,
		{
			description?: string;
			model: ModelConfig & { name: string };
		}
	>;
};

export type OpenAiExperimentalConfig = {
	websocket_mode?: "off" | "auto" | "on";
};

export type ExperimentalConfig = {
	openai?: OpenAiExperimentalConfig;
};

export type PermissionRule = {
	tool: string;
	command?: string;
	command_glob?: string;
	skill_name?: string;
	mcp_server?: string;
	mcp_tool?: string;
};

export type PermissionsConfig = {
	allow?: PermissionRule[];
	deny?: PermissionRule[];
};

export type McpToolLoadingMode = "auto" | "eager" | "deferred";

export type McpToolDiscoveryConfig = {
	mode?: McpToolLoadingMode;
	eager_threshold?: number;
	catalog?: {
		max_entries?: number;
		max_bytes?: number;
	};
	search?: {
		default_limit?: number;
		max_limit?: number;
	};
};

export type McpServerConfig = {
	transport: "stdio" | "http";
	enabled?: boolean;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	request_timeout_ms?: number;
	tool_loading?: McpToolLoadingMode;
	oauth?: {
		authorization_url?: string;
		token_url?: string;
		registration_url?: string;
		client_id?: string;
		client_secret?: string;
		scope?: string;
	};
};

export type McpConfig = {
	servers: Record<string, McpServerConfig>;
	tool_discovery?: McpToolDiscoveryConfig;
};

export type SkillsConfig = {
	enabled?: boolean;
	initial?: {
		maxEntries?: number;
		maxBytes?: number;
	};
	search?: {
		defaultLimit?: number;
		maxLimit?: number;
	};
};

export type ExecutionEnvironmentStartupChecksMode = "append" | "replace";

export type ExecutionEnvironmentStartupChecksConfig = {
	enabled?: boolean;
	mode?: ExecutionEnvironmentStartupChecksMode;
	commands?: string[][];
	timeout_ms?: number;
};

export type ExecutionEnvironmentConfig = {
	startup_checks?: ExecutionEnvironmentStartupChecksConfig;
};

export type SearchMode = "auto" | "native" | "local";

export type SearchConfig = {
	mode?: SearchMode;
	native?: {
		providers?: string[];
		search_context_size?: "low" | "medium" | "high";
		allowed_domains?: string[];
		user_location?: {
			city?: string;
			country?: string;
			region?: string;
			timezone?: string;
		};
	};
	local?: {
		backend?: "ddg" | "brave";
		brave_api_key_env?: string;
	};
	xai?: {
		x_search?: {
			enabled?: boolean;
			allowed_x_handles?: string[];
			excluded_x_handles?: string[];
			from_date?: string;
			to_date?: string;
			enable_image_understanding?: boolean;
			enable_video_understanding?: boolean;
		};
	};
};

export type TuiColorScheme = "dark" | "light";
export type TuiImageProtocol = "halfblocks" | "kitty";

export type TuiConfig = {
	theme?: string;
	color_scheme?: TuiColorScheme;
	image_protocol?: TuiImageProtocol;
};

export type AuthStorageMode = "auto" | "keyring" | "file";
export type OAuthBrowserMode = "auto" | "manual";

export type AuthConfig = {
	storage?: AuthStorageMode;
	oauth_browser?: OAuthBrowserMode;
};

export type AgentsFileConfig = {
	enabled?: boolean;
};

export type UpdateMode = "auto" | "notify" | "off";

/** Launcher-only self-update settings; read from the global config only. */
export type UpdateConfig = {
	mode?: UpdateMode;
	/** npm dist-tag to follow; inferred from the running version when omitted. */
	channel?: string;
};

const UPDATE_CHANNEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const RESERVED_UPDATE_CHANNEL_PREFIX = "codelia-staging-";

export const isValidUpdateChannel = (value: string): boolean =>
	UPDATE_CHANNEL_PATTERN.test(value) &&
	!value.toLowerCase().startsWith(RESERVED_UPDATE_CHANNEL_PREFIX);

export const parseUpdateMode = (value: unknown): UpdateMode | undefined =>
	value === "auto" || value === "notify" || value === "off" ? value : undefined;

export type WorktreeConfig = {
	include_files?: string[];
	use_worktreeinclude?: boolean;
	setup_command?: string;
};

export type ShellMode = "user-snapshot" | "system-bash";
export type ShellSnapshotSource = "auto" | "inherit" | "login" | "none";
export type ShellSnapshotProbe = "confined" | "user";
export type ShellEnvInheritMode = "filtered" | "core" | "all";

export type ShellSnapshotConfig = {
	source?: ShellSnapshotSource;
	probe?: ShellSnapshotProbe;
	timeout_ms?: number;
};

export type ShellEnvConfig = {
	inherit?: ShellEnvInheritMode;
	allow?: string[];
	deny?: string[];
	set?: Record<string, string>;
};

export type ShellNetworkConfig = {
	allow_domains?: string[];
	deny_domains?: string[];
};

/** User-only shell execution settings; read from verified global config only. */
export type ShellConfig = {
	mode?: ShellMode;
	snapshot?: ShellSnapshotConfig;
	env?: ShellEnvConfig;
	network?: ShellNetworkConfig;
};

export type CodeliaConfig = {
	session?: { auto_title?: boolean };
	providers?: Record<string, ResponsesProviderConfig>;
	image_generation?: ImageGenerationConfig;
	version: number;
	auth?: AuthConfig;
	model?: ModelConfig;
	subagent?: SubagentConfig;
	experimental?: ExperimentalConfig;
	permissions?: PermissionsConfig;
	mcp?: McpConfig;
	agents?: AgentsFileConfig;
	skills?: SkillsConfig;
	execution_environment?: ExecutionEnvironmentConfig;
	search?: SearchConfig;
	tui?: TuiConfig;
	update?: UpdateConfig;
	worktree?: WorktreeConfig;
	shell?: ShellConfig;
	hooks?: HooksConfig;
};

export type ConfigWriteScope = "global" | "project";

export type ConfigWriteGroup = Exclude<keyof CodeliaConfig, "version">;

export const CONFIG_GROUP_DEFAULT_WRITE_SCOPE: Record<
	ConfigWriteGroup,
	ConfigWriteScope
> = {
	session: "global",
	auth: "global",
	model: "global",
	providers: "global",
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
};

export const CONFIG_VERSION = 1;
const MCP_SERVER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const pickString = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const pickBoolean = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;

const pickNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const pickPositiveInt = (value: unknown): number | undefined => {
	const num = pickNumber(value);
	if (num === undefined) return undefined;
	if (!Number.isInteger(num) || num <= 0) return undefined;
	return num;
};

const pickNonNegativeInt = (value: unknown): number | undefined => {
	const num = pickNumber(value);
	if (num === undefined) return undefined;
	if (!Number.isInteger(num) || num < 0) return undefined;
	return num;
};

const parseMcpToolLoadingMode = (
	value: unknown,
): McpToolLoadingMode | undefined =>
	value === "auto" || value === "eager" || value === "deferred"
		? value
		: undefined;

const pickStringArray = (value: unknown): string[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const values = value.filter(
		(entry): entry is string => typeof entry === "string",
	);
	return values.length ? values : undefined;
};

const pickCommandArray = (value: unknown): string[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const values = value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return values.length ? values : undefined;
};

const pickCommandMatrix = (value: unknown): string[][] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const commands = value
		.map((entry) => pickCommandArray(entry))
		.filter((entry): entry is string[] => Array.isArray(entry));
	return commands.length ? commands : undefined;
};

const pickStringRecord = (
	value: unknown,
): Record<string, string> | undefined => {
	if (!isRecord(value)) return undefined;
	const entries = Object.entries(value).filter(
		([, entry]) => typeof entry === "string",
	) as Array<[string, string]>;
	if (!entries.length) return undefined;
	return Object.fromEntries(entries);
};

const parsePermissionRule = (value: unknown): PermissionRule | null => {
	if (!isRecord(value)) return null;
	const tool = pickString(value.tool);
	if (!tool) return null;
	const command = pickString(value.command);
	const commandGlob = pickString(value.command_glob);
	const rawSkillName = pickString(value.skill_name)?.trim().toLowerCase();
	const skillName =
		rawSkillName && SKILL_NAME_PATTERN.test(rawSkillName)
			? rawSkillName
			: undefined;
	const hasMcpServer =
		Object.hasOwn(value, "mcp_server") && value.mcp_server !== undefined;
	const rawMcpServer = pickString(value.mcp_server)?.trim();
	const mcpServer =
		rawMcpServer && MCP_SERVER_ID_PATTERN.test(rawMcpServer)
			? rawMcpServer
			: undefined;
	if (hasMcpServer && !mcpServer) return null;

	const hasMcpTool =
		Object.hasOwn(value, "mcp_tool") && value.mcp_tool !== undefined;
	const rawMcpTool = pickString(value.mcp_tool)?.trim();
	const mcpTool =
		rawMcpTool && rawMcpTool.length <= 128 && !/\s/.test(rawMcpTool)
			? rawMcpTool
			: undefined;
	if (hasMcpTool && !mcpTool) return null;
	return {
		tool,
		...(command ? { command } : {}),
		...(commandGlob ? { command_glob: commandGlob } : {}),
		...(skillName ? { skill_name: skillName } : {}),
		...(mcpServer ? { mcp_server: mcpServer } : {}),
		...(mcpTool ? { mcp_tool: mcpTool } : {}),
	};
};

/** Normalizes one rule exactly as `parseConfig` does (null when invalid). */
export const normalizePermissionRule = (
	value: unknown,
): PermissionRule | null => parsePermissionRule(value);

const parsePermissionRules = (value: unknown): PermissionRule[] | undefined => {
	if (!Array.isArray(value)) return undefined;
	const rules = value
		.map((entry) => parsePermissionRule(entry))
		.filter((entry): entry is PermissionRule => !!entry);
	return rules.length ? rules : undefined;
};

const parseMcpServerConfig = (value: unknown): McpServerConfig | null => {
	if (!isRecord(value)) return null;
	const transport =
		value.transport === "http" || value.transport === "stdio"
			? value.transport
			: undefined;
	if (!transport) return null;
	const enabled = pickBoolean(value.enabled);
	const requestTimeoutMs = pickNumber(value.request_timeout_ms);
	const toolLoading = parseMcpToolLoadingMode(value.tool_loading);
	const oauth = isRecord(value.oauth)
		? {
				...(pickString(value.oauth.authorization_url)
					? { authorization_url: pickString(value.oauth.authorization_url) }
					: {}),
				...(pickString(value.oauth.token_url)
					? { token_url: pickString(value.oauth.token_url) }
					: {}),
				...(pickString(value.oauth.registration_url)
					? { registration_url: pickString(value.oauth.registration_url) }
					: {}),
				...(pickString(value.oauth.client_id)
					? { client_id: pickString(value.oauth.client_id) }
					: {}),
				...(pickString(value.oauth.client_secret)
					? { client_secret: pickString(value.oauth.client_secret) }
					: {}),
				...(pickString(value.oauth.scope)
					? { scope: pickString(value.oauth.scope) }
					: {}),
			}
		: undefined;

	if (transport === "http") {
		const url = pickString(value.url);
		if (!url) return null;
		return {
			transport: "http",
			...(enabled !== undefined ? { enabled } : {}),
			url,
			...(pickStringRecord(value.headers)
				? { headers: pickStringRecord(value.headers) }
				: {}),
			...(pickStringRecord(value.env)
				? { env: pickStringRecord(value.env) }
				: {}),
			...(requestTimeoutMs !== undefined
				? { request_timeout_ms: requestTimeoutMs }
				: {}),
			...(toolLoading ? { tool_loading: toolLoading } : {}),
			...(oauth && Object.keys(oauth).length ? { oauth } : {}),
		};
	}

	const command = pickString(value.command);
	if (!command) return null;
	return {
		transport: "stdio",
		...(enabled !== undefined ? { enabled } : {}),
		command,
		...(pickStringArray(value.args)
			? { args: pickStringArray(value.args) }
			: {}),
		...(pickString(value.cwd) ? { cwd: pickString(value.cwd) } : {}),
		...(pickStringRecord(value.env)
			? { env: pickStringRecord(value.env) }
			: {}),
		...(requestTimeoutMs !== undefined
			? { request_timeout_ms: requestTimeoutMs }
			: {}),
		...(toolLoading ? { tool_loading: toolLoading } : {}),
		...(oauth && Object.keys(oauth).length ? { oauth } : {}),
	};
};

const parseMcpToolDiscoveryConfig = (
	value: unknown,
): McpToolDiscoveryConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const mode = parseMcpToolLoadingMode(value.mode);
	const eagerThreshold = pickNonNegativeInt(value.eager_threshold);
	const catalog = isRecord(value.catalog)
		? {
				...(pickPositiveInt(value.catalog.max_entries) !== undefined
					? { max_entries: pickPositiveInt(value.catalog.max_entries) }
					: {}),
				...(pickPositiveInt(value.catalog.max_bytes) !== undefined
					? { max_bytes: pickPositiveInt(value.catalog.max_bytes) }
					: {}),
			}
		: undefined;
	const search = isRecord(value.search)
		? {
				...(pickPositiveInt(value.search.default_limit) !== undefined
					? { default_limit: pickPositiveInt(value.search.default_limit) }
					: {}),
				...(pickPositiveInt(value.search.max_limit) !== undefined
					? { max_limit: pickPositiveInt(value.search.max_limit) }
					: {}),
			}
		: undefined;
	const result: McpToolDiscoveryConfig = {
		...(mode ? { mode } : {}),
		...(eagerThreshold !== undefined
			? { eager_threshold: eagerThreshold }
			: {}),
		...(catalog && Object.keys(catalog).length > 0 ? { catalog } : {}),
		...(search && Object.keys(search).length > 0 ? { search } : {}),
	};
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseMcpConfig = (value: unknown): McpConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const servers: Record<string, McpServerConfig> = {};
	if (isRecord(value.servers)) {
		for (const [serverId, serverValue] of Object.entries(value.servers)) {
			if (!MCP_SERVER_ID_PATTERN.test(serverId)) {
				continue;
			}
			const parsed = parseMcpServerConfig(serverValue);
			if (parsed) {
				servers[serverId] = parsed;
			}
		}
	}
	const toolDiscovery = parseMcpToolDiscoveryConfig(value.tool_discovery);
	if (!Object.keys(servers).length && !toolDiscovery) return undefined;
	return {
		servers,
		...(toolDiscovery ? { tool_discovery: toolDiscovery } : {}),
	};
};

const parseSkillsConfig = (value: unknown): SkillsConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const enabled = pickBoolean(value.enabled);
	const initial = isRecord(value.initial)
		? {
				...(pickPositiveInt(value.initial.maxEntries) !== undefined
					? { maxEntries: pickPositiveInt(value.initial.maxEntries) }
					: {}),
				...(pickPositiveInt(value.initial.maxBytes) !== undefined
					? { maxBytes: pickPositiveInt(value.initial.maxBytes) }
					: {}),
			}
		: undefined;
	const search = isRecord(value.search)
		? {
				...(pickPositiveInt(value.search.defaultLimit) !== undefined
					? { defaultLimit: pickPositiveInt(value.search.defaultLimit) }
					: {}),
				...(pickPositiveInt(value.search.maxLimit) !== undefined
					? { maxLimit: pickPositiveInt(value.search.maxLimit) }
					: {}),
			}
		: undefined;
	const result: SkillsConfig = {};
	if (enabled !== undefined) {
		result.enabled = enabled;
	}
	if (initial && Object.keys(initial).length > 0) {
		result.initial = initial;
	}
	if (search && Object.keys(search).length > 0) {
		result.search = search;
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseExecutionEnvironmentConfig = (
	value: unknown,
): ExecutionEnvironmentConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const startupChecks = (() => {
		if (!isRecord(value.startup_checks)) return undefined;
		const enabled = pickBoolean(value.startup_checks.enabled);
		const mode =
			value.startup_checks.mode === "append" ||
			value.startup_checks.mode === "replace"
				? value.startup_checks.mode
				: undefined;
		const commands = pickCommandMatrix(value.startup_checks.commands);
		const timeoutMs = pickPositiveInt(value.startup_checks.timeout_ms);
		const result: ExecutionEnvironmentStartupChecksConfig = {};
		if (enabled !== undefined) {
			result.enabled = enabled;
		}
		if (mode !== undefined) {
			result.mode = mode;
		}
		if (commands) {
			result.commands = commands;
		}
		if (timeoutMs !== undefined) {
			result.timeout_ms = timeoutMs;
		}
		return Object.keys(result).length > 0 ? result : undefined;
	})();
	const result: ExecutionEnvironmentConfig = {};
	if (startupChecks && Object.keys(startupChecks).length > 0) {
		result.startup_checks = startupChecks;
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseSearchMode = (value: unknown): SearchMode | undefined => {
	if (value !== "auto" && value !== "native" && value !== "local") {
		return undefined;
	}
	return value;
};

const parseExperimentalConfig = (
	value: unknown,
): ExperimentalConfig | undefined => {
	if (!isRecord(value)) return undefined;
	let openai: OpenAiExperimentalConfig | undefined;
	if (isRecord(value.openai)) {
		const websocketMode =
			value.openai.websocket_mode === "off" ||
			value.openai.websocket_mode === "auto" ||
			value.openai.websocket_mode === "on"
				? value.openai.websocket_mode
				: undefined;
		if (websocketMode) {
			openai = { websocket_mode: websocketMode };
		}
	}
	if (!openai) return undefined;
	return { openai };
};

const parseSearchConfig = (value: unknown): SearchConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const mode = parseSearchMode(value.mode);
	let native: SearchConfig["native"] | undefined;
	if (isRecord(value.native)) {
		const candidate: NonNullable<SearchConfig["native"]> = {};
		const providers = pickStringArray(value.native.providers);
		if (providers) {
			candidate.providers = providers;
		}
		if (
			value.native.search_context_size === "low" ||
			value.native.search_context_size === "medium" ||
			value.native.search_context_size === "high"
		) {
			candidate.search_context_size = value.native.search_context_size;
		}
		const allowedDomains = pickStringArray(value.native.allowed_domains);
		if (allowedDomains) {
			candidate.allowed_domains = allowedDomains;
		}
		if (isRecord(value.native.user_location)) {
			const userLocation: NonNullable<
				NonNullable<SearchConfig["native"]>["user_location"]
			> = {};
			const city = pickString(value.native.user_location.city);
			if (city) userLocation.city = city;
			const country = pickString(value.native.user_location.country);
			if (country) userLocation.country = country;
			const region = pickString(value.native.user_location.region);
			if (region) userLocation.region = region;
			const timezone = pickString(value.native.user_location.timezone);
			if (timezone) userLocation.timezone = timezone;
			if (Object.keys(userLocation).length > 0) {
				candidate.user_location = userLocation;
			}
		}
		if (Object.keys(candidate).length > 0) {
			native = candidate;
		}
	}
	let local: SearchConfig["local"] | undefined;
	if (isRecord(value.local)) {
		const candidate: NonNullable<SearchConfig["local"]> = {};
		if (value.local.backend === "ddg" || value.local.backend === "brave") {
			candidate.backend = value.local.backend;
		}
		const braveKeyEnv = pickString(value.local.brave_api_key_env);
		if (braveKeyEnv) {
			candidate.brave_api_key_env = braveKeyEnv;
		}
		if (Object.keys(candidate).length > 0) {
			local = candidate;
		}
	}
	let xai: SearchConfig["xai"] | undefined;
	if (isRecord(value.xai) && isRecord(value.xai.x_search)) {
		const candidate: NonNullable<NonNullable<SearchConfig["xai"]>["x_search"]> =
			{};
		if (typeof value.xai.x_search.enabled === "boolean") {
			candidate.enabled = value.xai.x_search.enabled;
		}
		const allowedXHandles = pickStringArray(
			value.xai.x_search.allowed_x_handles,
		);
		if (allowedXHandles) candidate.allowed_x_handles = allowedXHandles;
		const excludedXHandles = pickStringArray(
			value.xai.x_search.excluded_x_handles,
		);
		if (excludedXHandles) candidate.excluded_x_handles = excludedXHandles;
		const fromDate = pickString(value.xai.x_search.from_date);
		if (fromDate) candidate.from_date = fromDate;
		const toDate = pickString(value.xai.x_search.to_date);
		if (toDate) candidate.to_date = toDate;
		if (typeof value.xai.x_search.enable_image_understanding === "boolean") {
			candidate.enable_image_understanding =
				value.xai.x_search.enable_image_understanding;
		}
		if (typeof value.xai.x_search.enable_video_understanding === "boolean") {
			candidate.enable_video_understanding =
				value.xai.x_search.enable_video_understanding;
		}
		if (Object.keys(candidate).length > 0) {
			xai = { x_search: candidate };
		}
	}
	const result: SearchConfig = {};
	if (mode) {
		result.mode = mode;
	}
	if (native && Object.keys(native).length > 0) {
		result.native = native;
	}
	if (local && Object.keys(local).length > 0) {
		result.local = local;
	}
	if (xai) {
		result.xai = xai;
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseModelFastMode = (value: unknown): ModelConfig["fast"] => {
	if (
		value === undefined ||
		typeof value === "boolean" ||
		value === "ultrafast"
	)
		return value;
	throw new Error('model.fast must be true, false, or "ultrafast"');
};

const parseModelConfig = (value: unknown): ModelConfig | undefined =>
	isRecord(value)
		? {
				provider: pickString(value.provider),
				name: pickString(value.name),
				reasoning: pickString(value.reasoning),
				verbosity: pickString(value.verbosity),
				fast: parseModelFastMode(value.fast),
			}
		: undefined;

const parseSubagentConfig = (
	value: unknown,
	source: string,
): SubagentConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const maxConcurrent = value.max_concurrent;
	if (
		maxConcurrent !== undefined &&
		(typeof maxConcurrent !== "number" ||
			!Number.isInteger(maxConcurrent) ||
			maxConcurrent < 1 ||
			maxConcurrent > SUBAGENT_MAX_CONCURRENT_LIMIT)
	) {
		throw new Error(
			`${source}: subagent.max_concurrent must be an integer from 1 to ${SUBAGENT_MAX_CONCURRENT_LIMIT}`,
		);
	}
	const profiles = isRecord(value.profiles)
		? Object.fromEntries(
				Object.entries(value.profiles).map(([name, profile]) => {
					const model = isRecord(profile)
						? parseModelConfig(profile.model)
						: undefined;
					if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || !model?.name) {
						throw new Error(
							`${source}: subagent profile ${name} requires a valid profile name and model.name`,
						);
					}
					return [
						name,
						{
							description: isRecord(profile)
								? pickString(profile.description)
								: undefined,
							model: { ...model, name: model.name },
						},
					];
				}),
			)
		: undefined;
	return {
		max_concurrent: maxConcurrent,
		default_profile: pickString(value.default_profile),
		profiles,
	};
};

const parseAuthConfig = (
	value: unknown,
	source: string,
): AuthConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const result: AuthConfig = {};
	if (value.storage !== undefined) {
		const storage = value.storage;
		if (storage === "auto" || storage === "keyring" || storage === "file") {
			result.storage = storage;
		} else {
			throw new Error(
				`${source}: auth.storage must be "auto", "keyring", or "file"`,
			);
		}
	}
	if (value.oauth_browser !== undefined) {
		const browser = value.oauth_browser;
		if (browser === "auto" || browser === "manual") {
			result.oauth_browser = browser;
		} else {
			throw new Error(
				`${source}: auth.oauth_browser must be "auto" or "manual"`,
			);
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseTuiConfig = (
	value: unknown,
	source: string,
): TuiConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const result: TuiConfig = {};
	const theme = pickString(value.theme);
	if (theme) result.theme = theme;
	if (value.color_scheme !== undefined) {
		if (value.color_scheme === "dark" || value.color_scheme === "light") {
			result.color_scheme = value.color_scheme;
		} else {
			throw new Error(`${source}: tui.color_scheme must be "dark" or "light"`);
		}
	}
	if (value.image_protocol !== undefined) {
		if (
			value.image_protocol === "halfblocks" ||
			value.image_protocol === "kitty"
		) {
			result.image_protocol = value.image_protocol;
		} else {
			throw new Error(
				`${source}: tui.image_protocol must be "halfblocks" or "kitty"`,
			);
		}
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

const parseAgentsConfig = (value: unknown): AgentsFileConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const enabled = pickBoolean(value.enabled);
	return enabled !== undefined ? { enabled } : undefined;
};

const parseUpdateConfig = (
	value: unknown,
	source: string,
): UpdateConfig | undefined => {
	if (!isRecord(value)) return undefined;
	const result: UpdateConfig = {};
	if (value.mode !== undefined) {
		const mode = parseUpdateMode(value.mode);
		if (!mode) {
			throw new Error(
				`${source}: update.mode must be "auto", "notify", or "off"`,
			);
		}
		result.mode = mode;
	}
	if (value.channel !== undefined) {
		if (
			typeof value.channel !== "string" ||
			!isValidUpdateChannel(value.channel)
		) {
			throw new Error(`${source}: update.channel must be an npm dist-tag name`);
		}
		result.channel = value.channel;
	}
	return Object.keys(result).length > 0 ? result : undefined;
};

function parseWorktreeConfig(value: unknown, source: string): WorktreeConfig {
	if (!isRecord(value))
		throw new Error(`${source}: worktree must be an object`);
	const { include_files, use_worktreeinclude, setup_command } = value;
	const config: WorktreeConfig = {};
	if (include_files !== undefined) {
		if (
			!Array.isArray(include_files) ||
			include_files.some(
				(entry) =>
					typeof entry !== "string" || !entry.trim() || /[\r\n\0]/.test(entry),
			)
		)
			throw new Error(
				`${source}: worktree.include_files must contain nonempty single-line patterns`,
			);
		config.include_files = include_files;
	}
	if (use_worktreeinclude !== undefined) {
		if (typeof use_worktreeinclude !== "boolean")
			throw new Error(
				`${source}: worktree.use_worktreeinclude must be boolean`,
			);
		config.use_worktreeinclude = use_worktreeinclude;
	}
	if (setup_command !== undefined) {
		if (
			typeof setup_command !== "string" ||
			!setup_command.trim() ||
			setup_command.includes("\0")
		)
			throw new Error(
				`${source}: worktree.setup_command must be a nonempty command`,
			);
		config.setup_command = setup_command;
	}
	return config;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SHELL_SNAPSHOT_TIMEOUT_MS = 30_000;

function parseShellEnvKeyList(
	value: unknown,
	field: string,
	source: string,
): string[] {
	if (!Array.isArray(value))
		throw new Error(`${source}: ${field} must be an array of env names`);
	const result: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || !ENV_KEY_PATTERN.test(entry)) {
			throw new Error(
				`${source}: ${field} entries must be valid env names ([A-Za-z_][A-Za-z0-9_]*)`,
			);
		}
		result.push(entry);
	}
	return result;
}

const SHELL_DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_LOCAL_DOMAIN_SUFFIXES = [".localhost", ".local", ".internal"];

/**
 * Normalize and strictly validate a domain pattern for confined network egress.
 * Accepts exact ASCII DNS hostnames (`registry.npmjs.org`) and subdomain
 * wildcards (`*.githubusercontent.com`), requiring at least two domain labels
 * and rejecting IP literals, localhost, `.local`, `.internal`, ports, schemes,
 * and control characters.
 */
export const normalizeShellNetworkDomainPattern = (
	raw: string,
): string | null => {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || trimmed.length > 253) return null;
	if (/[/?#@:\s\\]/.test(trimmed)) return null;
	for (const ch of trimmed) {
		if (ch < " " || ch === "\x7f") return null;
	}
	const wildcard = trimmed.startsWith("*.");
	const body = (wildcard ? trimmed.slice(2) : trimmed).replace(/\.$/, "");
	if (!body || body.length > 253 || body.includes("*")) return null;
	if (
		body === "localhost" ||
		RESERVED_LOCAL_DOMAIN_SUFFIXES.some((suffix) => body.endsWith(suffix))
	) {
		return null;
	}
	const labels = body.split(".");
	// Require at least two labels (e.g. example.com or *.example.com) so bare
	// wildcards or single-label TLDs cannot be configured.
	if (labels.length < 2) return null;
	if (labels.some((label) => !SHELL_DOMAIN_LABEL_PATTERN.test(label))) {
		return null;
	}
	// Reject numeric-only final label (catches decimal/octal IPv4 literals).
	if (/^\d+$/.test(labels[labels.length - 1] ?? "")) return null;
	return wildcard ? `*.${body}` : body;
};

function parseShellNetworkDomainList(
	value: unknown,
	field: string,
	source: string,
): string[] {
	if (!Array.isArray(value)) {
		throw new Error(`${source}: ${field} must be an array of domain patterns`);
	}
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") {
			throw new Error(`${source}: ${field} entries must be domain strings`);
		}
		const normalized = normalizeShellNetworkDomainPattern(entry);
		if (!normalized) {
			throw new Error(
				`${source}: ${field} entry "${entry}" must be a valid public domain or *.domain pattern`,
			);
		}
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
}

function parseShellConfig(value: unknown, source: string): ShellConfig {
	if (!isRecord(value)) throw new Error(`${source}: shell must be an object`);
	const config: ShellConfig = {};
	if (value.mode !== undefined) {
		if (value.mode !== "user-snapshot" && value.mode !== "system-bash") {
			throw new Error(
				`${source}: shell.mode must be "user-snapshot" or "system-bash"`,
			);
		}
		config.mode = value.mode;
	}
	if (value.snapshot !== undefined) {
		if (!isRecord(value.snapshot))
			throw new Error(`${source}: shell.snapshot must be an object`);
		const snapshot: ShellSnapshotConfig = {};
		if (value.snapshot.source !== undefined) {
			if (
				value.snapshot.source !== "auto" &&
				value.snapshot.source !== "inherit" &&
				value.snapshot.source !== "login" &&
				value.snapshot.source !== "none"
			) {
				throw new Error(
					`${source}: shell.snapshot.source must be "auto", "inherit", "login", or "none"`,
				);
			}
			snapshot.source = value.snapshot.source;
		}
		if (value.snapshot.probe !== undefined) {
			if (
				value.snapshot.probe !== "confined" &&
				value.snapshot.probe !== "user"
			) {
				throw new Error(
					`${source}: shell.snapshot.probe must be "confined" or "user"`,
				);
			}
			snapshot.probe = value.snapshot.probe;
		}
		if (value.snapshot.timeout_ms !== undefined) {
			const timeout = pickPositiveInt(value.snapshot.timeout_ms);
			if (timeout === undefined || timeout > MAX_SHELL_SNAPSHOT_TIMEOUT_MS) {
				throw new Error(
					`${source}: shell.snapshot.timeout_ms must be an integer between 1 and ${MAX_SHELL_SNAPSHOT_TIMEOUT_MS}`,
				);
			}
			snapshot.timeout_ms = timeout;
		}
		config.snapshot = snapshot;
	}
	if (value.env !== undefined) {
		if (!isRecord(value.env))
			throw new Error(`${source}: shell.env must be an object`);
		const env: ShellEnvConfig = {};
		if (value.env.inherit !== undefined) {
			if (
				value.env.inherit !== "filtered" &&
				value.env.inherit !== "core" &&
				value.env.inherit !== "all"
			) {
				throw new Error(
					`${source}: shell.env.inherit must be "filtered", "core", or "all"`,
				);
			}
			env.inherit = value.env.inherit;
		}
		if (value.env.allow !== undefined) {
			env.allow = parseShellEnvKeyList(
				value.env.allow,
				"shell.env.allow",
				source,
			);
		}
		if (value.env.deny !== undefined) {
			env.deny = parseShellEnvKeyList(value.env.deny, "shell.env.deny", source);
		}
		if (value.env.set !== undefined) {
			if (!isRecord(value.env.set))
				throw new Error(`${source}: shell.env.set must be an object`);
			const set: Record<string, string> = {};
			for (const [key, entry] of Object.entries(value.env.set)) {
				if (!ENV_KEY_PATTERN.test(key)) {
					throw new Error(
						`${source}: shell.env.set key "${key}" must be a valid env name`,
					);
				}
				if (typeof entry !== "string" || entry.includes("\0")) {
					throw new Error(
						`${source}: shell.env.set.${key} must be a string without NUL bytes`,
					);
				}
				set[key] = entry;
			}
			env.set = set;
		}
		config.env = env;
	}
	if (value.network !== undefined) {
		if (!isRecord(value.network))
			throw new Error(`${source}: shell.network must be an object`);
		const network: ShellNetworkConfig = {};
		if (value.network.allow_domains !== undefined) {
			network.allow_domains = parseShellNetworkDomainList(
				value.network.allow_domains,
				"shell.network.allow_domains",
				source,
			);
		}
		if (value.network.deny_domains !== undefined) {
			network.deny_domains = parseShellNetworkDomainList(
				value.network.deny_domains,
				"shell.network.deny_domains",
				source,
			);
		}
		config.network = network;
	}
	return config;
}

export type ParseConfigOptions = {
	/** Skip strict hooks validation when reading untrusted project layers where hooks are ignored. */
	ignoreHooks?: boolean;
};

export const parseConfig = (
	value: unknown,
	sourceLabel: string,
	options?: ParseConfigOptions,
): CodeliaConfig => {
	if (!isRecord(value)) {
		throw new Error(`${sourceLabel}: config must be an object`);
	}
	const version = value.version;
	if (version !== CONFIG_VERSION) {
		throw new Error(`${sourceLabel}: unsupported version ${String(version)}`);
	}
	const auth = parseAuthConfig(value.auth, sourceLabel);
	const update = parseUpdateConfig(value.update, sourceLabel);
	const model = parseModelConfig(value.model);
	const subagent = parseSubagentConfig(value.subagent, sourceLabel);
	const permissionsValue = value.permissions;
	const permissions = isRecord(permissionsValue)
		? {
				allow: parsePermissionRules(permissionsValue.allow),
				deny: parsePermissionRules(permissionsValue.deny),
			}
		: undefined;
	const hasPermissions =
		permissions && (permissions.allow || permissions.deny)
			? permissions
			: undefined;
	const mcp = parseMcpConfig(value.mcp);
	const agents = parseAgentsConfig(value.agents);
	const skills = parseSkillsConfig(value.skills);
	const executionEnvironment = parseExecutionEnvironmentConfig(
		value.execution_environment,
	);
	const experimental = parseExperimentalConfig(value.experimental);
	const search = parseSearchConfig(value.search);
	const tui = parseTuiConfig(value.tui, sourceLabel);
	const result: CodeliaConfig = { version, model };
	if (isRecord(value.session) && typeof value.session.auto_title === "boolean")
		result.session = { auto_title: value.session.auto_title };
	if (auth) result.auth = auth;
	if (value.providers !== undefined)
		result.providers = parseResponsesProviders(value.providers, sourceLabel);
	if (value.image_generation !== undefined)
		result.image_generation = parseImageGenerationConfig(
			value.image_generation,
		);
	if (subagent) result.subagent = subagent;
	if (hasPermissions) {
		result.permissions = hasPermissions;
	}
	if (mcp) {
		result.mcp = mcp;
	}
	if (agents) {
		result.agents = agents;
	}
	if (skills) {
		result.skills = skills;
	}
	if (executionEnvironment) {
		result.execution_environment = executionEnvironment;
	}
	if (experimental) {
		result.experimental = experimental;
	}
	if (search) {
		result.search = search;
	}
	if (tui) {
		result.tui = tui;
	}
	if (update) result.update = update;
	if (value.worktree !== undefined)
		result.worktree = parseWorktreeConfig(value.worktree, sourceLabel);
	if (value.shell !== undefined)
		result.shell = parseShellConfig(value.shell, sourceLabel);
	if (value.hooks !== undefined && !options?.ignoreHooks)
		result.hooks = parseHooksConfig(value.hooks, sourceLabel);
	return result;
};

type ConfigLayer = {
	auth?: AuthConfig;
	providers?: Record<string, ResponsesProviderConfig>;
	image_generation?: ImageGenerationConfig;
	model?: ModelConfig;
	subagent?: SubagentConfig;
	experimental?: ExperimentalConfig;
	permissions?: PermissionsConfig;
	mcp?: McpConfig;
	agents?: AgentsFileConfig;
	skills?: SkillsConfig;
	execution_environment?: ExecutionEnvironmentConfig;
	search?: SearchConfig;
	tui?: TuiConfig;
	update?: UpdateConfig;
	worktree?: WorktreeConfig;
	shell?: ShellConfig;
	hooks?: HooksConfig;
};

export class ConfigRegistry {
	private readonly defaults: ConfigLayer[] = [];

	registerDefaults(layer: ConfigLayer): void {
		this.defaults.push(layer);
	}

	resolve(layers: Array<ConfigLayer | null | undefined>): CodeliaConfig {
		const merged: CodeliaConfig = { version: CONFIG_VERSION };
		for (const layer of [...this.defaults, ...layers]) {
			if (layer?.auth) {
				merged.auth = { ...(merged.auth ?? {}), ...layer.auth };
			}
			if (layer?.providers)
				merged.providers = { ...merged.providers, ...layer.providers };
			if (layer?.model) {
				merged.model = { ...merged.model, ...layer.model };
			}
			if (layer?.subagent) {
				merged.subagent = {
					max_concurrent:
						layer.subagent.max_concurrent ?? merged.subagent?.max_concurrent,
					default_profile:
						layer.subagent.default_profile ?? merged.subagent?.default_profile,
					profiles: {
						...merged.subagent?.profiles,
						...layer.subagent.profiles,
					},
				};
			}
			if (layer?.image_generation)
				merged.image_generation = structuredClone(layer.image_generation);
			if (layer?.experimental) {
				const nextExperimental = layer.experimental;
				merged.experimental ??= {};
				if (nextExperimental.openai) {
					merged.experimental.openai = {
						...(merged.experimental.openai ?? {}),
						...nextExperimental.openai,
					};
				}
			}
			if (layer?.permissions) {
				const nextAllow = layer.permissions.allow ?? [];
				const nextDeny = layer.permissions.deny ?? [];
				if (nextAllow.length > 0 || nextDeny.length > 0) {
					merged.permissions ??= {};
					if (nextAllow.length > 0) {
						merged.permissions.allow = [
							...(merged.permissions.allow ?? []),
							...nextAllow,
						];
					}
					if (nextDeny.length > 0) {
						merged.permissions.deny = [
							...(merged.permissions.deny ?? []),
							...nextDeny,
						];
					}
				}
			}
			if (layer?.mcp) {
				const nextDiscovery = layer.mcp.tool_discovery;
				const prevDiscovery = merged.mcp?.tool_discovery;
				const mergedDiscovery: McpToolDiscoveryConfig | undefined =
					prevDiscovery || nextDiscovery
						? {
								...(prevDiscovery ?? {}),
								...(nextDiscovery ?? {}),
								...(prevDiscovery?.catalog || nextDiscovery?.catalog
									? {
											catalog: {
												...(prevDiscovery?.catalog ?? {}),
												...(nextDiscovery?.catalog ?? {}),
											},
										}
									: {}),
								...(prevDiscovery?.search || nextDiscovery?.search
									? {
											search: {
												...(prevDiscovery?.search ?? {}),
												...(nextDiscovery?.search ?? {}),
											},
										}
									: {}),
							}
						: undefined;
				merged.mcp = {
					servers: {
						...(merged.mcp?.servers ?? {}),
						...(layer.mcp.servers ?? {}),
					},
					...(mergedDiscovery ? { tool_discovery: mergedDiscovery } : {}),
				};
			}
			if (layer?.agents) {
				merged.agents = { ...(merged.agents ?? {}), ...layer.agents };
			}
			if (layer?.skills) {
				const nextSkills = layer.skills;
				merged.skills ??= {};
				if (nextSkills.enabled !== undefined) {
					merged.skills.enabled = nextSkills.enabled;
				}
				if (nextSkills.initial) {
					merged.skills.initial = {
						...(merged.skills.initial ?? {}),
						...nextSkills.initial,
					};
				}
				if (nextSkills.search) {
					merged.skills.search = {
						...(merged.skills.search ?? {}),
						...nextSkills.search,
					};
				}
			}
			if (layer?.execution_environment) {
				const nextExecutionEnvironment = layer.execution_environment;
				merged.execution_environment ??= {};
				if (nextExecutionEnvironment.startup_checks) {
					const nextStartupChecks = nextExecutionEnvironment.startup_checks;
					merged.execution_environment.startup_checks ??= {};
					if (nextStartupChecks.enabled !== undefined) {
						merged.execution_environment.startup_checks.enabled =
							nextStartupChecks.enabled;
					}
					if (nextStartupChecks.mode !== undefined) {
						merged.execution_environment.startup_checks.mode =
							nextStartupChecks.mode;
					}
					if (nextStartupChecks.timeout_ms !== undefined) {
						merged.execution_environment.startup_checks.timeout_ms =
							nextStartupChecks.timeout_ms;
					}
					if (nextStartupChecks.commands) {
						merged.execution_environment.startup_checks.commands =
							nextStartupChecks.mode === "append"
								? [
										...(merged.execution_environment.startup_checks.commands ??
											[]),
										...nextStartupChecks.commands,
									]
								: nextStartupChecks.commands;
					}
				}
			}
			if (layer?.search) {
				const nextSearch = layer.search;
				merged.search ??= {};
				if (nextSearch.mode !== undefined) {
					merged.search.mode = nextSearch.mode;
				}
				if (nextSearch.native) {
					merged.search.native = {
						...(merged.search.native ?? {}),
						...nextSearch.native,
					};
				}
				if (nextSearch.local) {
					merged.search.local = {
						...(merged.search.local ?? {}),
						...nextSearch.local,
					};
				}
				if (nextSearch.xai) {
					merged.search.xai ??= {};
					if (nextSearch.xai.x_search) {
						merged.search.xai.x_search = {
							...(merged.search.xai.x_search ?? {}),
							...nextSearch.xai.x_search,
						};
					}
				}
			}
			if (layer?.tui) {
				merged.tui = {
					...(merged.tui ?? {}),
					...layer.tui,
				};
			}
			if (layer?.update) {
				merged.update = { ...(merged.update ?? {}), ...layer.update };
			}
			if (layer?.worktree)
				merged.worktree = {
					...merged.worktree,
					...structuredClone(layer.worktree),
				};
		}
		return merged;
	}
}

export const configRegistry: ConfigRegistry = new ConfigRegistry();
