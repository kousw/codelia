import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import type {
	CodeliaConfig,
	ConfigWriteGroup,
	ConfigWriteScope,
	ExecutionEnvironmentConfig,
	McpServerConfig,
	McpToolDiscoveryConfig,
	McpToolLoadingMode,
	OAuthBrowserMode,
	PermissionsConfig,
	SearchConfig,
	ShellConfig,
	ShellEnvInheritMode,
	ShellMode,
	ShellSnapshotProbe,
	ShellSnapshotSource,
	SkillsConfig,
	SubagentConfig,
	TuiColorScheme,
	TuiImageProtocol,
	WorktreeConfig,
} from "@codelia/config";
import {
	CONFIG_GROUP_DEFAULT_WRITE_SCOPE,
	configRegistry,
	parseConfig,
} from "@codelia/config";
import {
	loadConfig,
	updateImageGenerationConfig,
	updateModelConfig,
	updateTuiConfig,
} from "@codelia/config-loader";
import { getDefaultSystemPrompt } from "@codelia/core";
import {
	isModelReasoningLevel,
	MODEL_REASONING_LEVELS,
	type ModelFastMode,
	type ModelReasoningLevel,
} from "@codelia/shared-types";
import {
	isSameConfigFilePath,
	isTrustedGlobalConfigLocationSync,
	ProjectsPolicyStore,
	StoragePathServiceImpl,
} from "@codelia/storage";
import { isWithin } from "./utils/paths";

const DEFAULT_SYSTEM_PROMPT = "You are a coding assistant.";
const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_TOOL_DISCOVERY_MODE: McpToolLoadingMode = "auto";
const DEFAULT_MCP_EAGER_THRESHOLD = 12;
const DEFAULT_MCP_CATALOG_MAX_ENTRIES = 100;
const DEFAULT_MCP_CATALOG_MAX_BYTES = 16 * 1024;
const DEFAULT_MCP_SEARCH_DEFAULT_LIMIT = 8;
const DEFAULT_MCP_SEARCH_MAX_LIMIT = 20;
const DEFAULT_SKILLS_INITIAL_MAX_ENTRIES = 200;
const DEFAULT_SKILLS_INITIAL_MAX_BYTES = 32 * 1024;
const DEFAULT_SKILLS_SEARCH_DEFAULT_LIMIT = 8;
const DEFAULT_SKILLS_SEARCH_MAX_LIMIT = 50;
const DEFAULT_SEARCH_MODE = "auto";
const DEFAULT_SEARCH_NATIVE_PROVIDERS = ["openai", "anthropic", "xai"] as const;
const DEFAULT_SEARCH_LOCAL_BACKEND = "ddg";
const DEFAULT_SEARCH_BRAVE_API_KEY_ENV = "BRAVE_SEARCH_API_KEY";
const DEFAULT_EXECUTION_ENVIRONMENT_STARTUP_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_EXECUTION_ENVIRONMENT_STARTUP_CHECK_COMMANDS = [
	["rg", "--version"],
] as const;
const DEFAULT_SHELL_MODE: ShellMode = "user-snapshot";
const DEFAULT_SHELL_SNAPSHOT_SOURCE: ShellSnapshotSource = "auto";
const DEFAULT_SHELL_SNAPSHOT_PROBE: ShellSnapshotProbe = "confined";
const DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS = 5_000;
const DEFAULT_SHELL_ENV_INHERIT: ShellEnvInheritMode = "filtered";

export const readEnvValue = (key: string): string | undefined => {
	const value = process.env[key];
	if (!value) return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
};

export const resolveConfigPath = (): string => {
	const envPath = readEnvValue("CODELIA_CONFIG_PATH");
	if (envPath) return path.resolve(envPath);
	const storage = new StoragePathServiceImpl();
	return storage.resolvePaths().configFile;
};

export const SHARED_PROJECT_CONFIG_ERROR =
	"project config shares the global config file in this workspace; use global scope instead";

export const resolveProjectConfigPath = (workingDir: string): string =>
	path.resolve(workingDir, ".codelia", "config.json");

export const resolveDistinctProjectConfigPath = (
	workingDir?: string,
): string | null => {
	if (!workingDir) return null;
	const projectPath = resolveProjectConfigPath(workingDir);
	return isSameConfigFilePath(resolveConfigPath(), projectPath)
		? null
		: projectPath;
};

const canonicalOrResolved = (target: string): string => {
	try {
		return realpathSync(target);
	} catch {
		return path.resolve(target);
	}
};

/**
 * Returns true when `configPath` lives inside `workingDir` (including when
 * `CODELIA_CONFIG_PATH` points at the workspace's `.codelia/config.json`).
 * Untrusted workspace configs have `hooks` ignored during normal config reads/writes.
 */
export const shouldIgnoreHooksForConfigPath = (
	configPath: string,
	workingDir?: string,
): boolean => {
	if (!workingDir) return false;
	const projectPath = resolveProjectConfigPath(workingDir);
	if (isSameConfigFilePath(configPath, projectPath)) return true;
	const canonicalWork = canonicalOrResolved(workingDir);
	const canonicalConfig = canonicalOrResolved(configPath);
	return (
		isWithin(canonicalWork, canonicalConfig) ||
		isWithin(path.resolve(workingDir), path.resolve(configPath))
	);
};

/** Only a trusted global config may set the title preference. */
export async function resolveAutoSessionTitle(
	workspace: string,
): Promise<boolean> {
	const file = resolveConfigPath();
	if (!isTrustedGlobalConfigLocationSync(workspace, file)) return false;
	const config = await loadConfig(file, { ignoreHooks: true });
	return config?.session?.auto_title ?? true;
}

const loadConfigLayers = async (
	workingDir?: string,
): Promise<{
	globalConfig: CodeliaConfig | null;
	projectConfig: CodeliaConfig | null;
}> => {
	const configPath = resolveConfigPath();
	let globalConfig: CodeliaConfig | null = null;
	try {
		globalConfig = await loadConfig(
			configPath,
			shouldIgnoreHooksForConfigPath(configPath, workingDir)
				? { ignoreHooks: true }
				: undefined,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to load config.json: ${message}`);
	}

	let projectConfig: CodeliaConfig | null = null;
	const projectPath = resolveDistinctProjectConfigPath(workingDir);
	if (projectPath) {
		try {
			projectConfig = await loadConfig(projectPath, { ignoreHooks: true });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Failed to load project config.json: ${message}`);
		}
	}

	return { globalConfig, projectConfig };
};

export const resolveConfigLayers = async (
	workingDir?: string,
): Promise<{
	globalConfig: CodeliaConfig | null;
	projectConfig: CodeliaConfig | null;
}> => loadConfigLayers(workingDir);

export type ResolvedWorktreeConfig = Pick<
	WorktreeConfig,
	"include_files" | "use_worktreeinclude"
> & {
	setup_command?: { command: string; source: "project" | "global" };
	ignoredProjectIncludePolicy?: true;
	untrustedGlobalIncludePolicy?: true;
};

export async function resolveWorktreeConfig(
	workingDir: string,
): Promise<ResolvedWorktreeConfig> {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const source = isTrustedGlobalConfigLocationSync(
		workingDir,
		resolveConfigPath(),
	)
		? "global"
		: "project";
	const global = globalConfig?.worktree;
	const project = projectConfig?.worktree;
	const projectCommand = project?.setup_command;
	const hasIncludes = (config?: WorktreeConfig) =>
		config?.use_worktreeinclude !== undefined ||
		config?.include_files !== undefined;
	const command = projectCommand ?? global?.setup_command;
	let includes: WorktreeConfig | undefined;
	if (source === "global" && hasIncludes(global)) {
		try {
			const text = await new ProjectsPolicyStore().readUserConfig(
				await fs.realpath(workingDir),
				resolveConfigPath(),
			);
			if (text !== undefined)
				includes = parseConfig(JSON.parse(text), "global config").worktree;
		} catch {
			// An unverified file cannot opt the user into copying checkout-local files.
		}
	}
	return {
		include_files: includes?.include_files,
		...(hasIncludes(project) || (source === "project" && hasIncludes(global))
			? { ignoredProjectIncludePolicy: true as const }
			: {}),
		...(source === "global" && hasIncludes(global) && !hasIncludes(includes)
			? { untrustedGlobalIncludePolicy: true as const }
			: {}),
		use_worktreeinclude: includes?.use_worktreeinclude,
		setup_command:
			command === undefined
				? undefined
				: {
						command,
						source: projectCommand === undefined ? source : "project",
					},
	};
}

export type ResolvedShellConfig = {
	mode: ShellMode;
	snapshot: {
		source: ShellSnapshotSource;
		probe: ShellSnapshotProbe;
		timeoutMs: number;
	};
	env: {
		inherit: ShellEnvInheritMode;
		allow: readonly string[];
		deny: readonly string[];
		set: Readonly<Record<string, string>>;
	};
	network: {
		allowDomains: readonly string[];
		denyDomains: readonly string[];
	};
	ignoredProjectShellPolicy?: true;
	untrustedGlobalShellPolicy?: true;
};

const hasShellConfig = (config?: ShellConfig): boolean =>
	config !== undefined &&
	(config.mode !== undefined ||
		config.snapshot !== undefined ||
		config.env !== undefined ||
		config.network !== undefined);

const normalizeShellConfig = (
	shell?: ShellConfig,
): Omit<
	ResolvedShellConfig,
	"ignoredProjectShellPolicy" | "untrustedGlobalShellPolicy"
> => ({
	mode: shell?.mode ?? DEFAULT_SHELL_MODE,
	snapshot: {
		source: shell?.snapshot?.source ?? DEFAULT_SHELL_SNAPSHOT_SOURCE,
		probe: shell?.snapshot?.probe ?? DEFAULT_SHELL_SNAPSHOT_PROBE,
		timeoutMs: shell?.snapshot?.timeout_ms ?? DEFAULT_SHELL_SNAPSHOT_TIMEOUT_MS,
	},
	env: {
		inherit: shell?.env?.inherit ?? DEFAULT_SHELL_ENV_INHERIT,
		allow: Object.freeze([...(shell?.env?.allow ?? [])]),
		deny: Object.freeze([...(shell?.env?.deny ?? [])]),
		set: Object.freeze({ ...(shell?.env?.set ?? {}) }),
	},
	network: {
		allowDomains: Object.freeze([...(shell?.network?.allow_domains ?? [])]),
		denyDomains: Object.freeze([...(shell?.network?.deny_domains ?? [])]),
	},
});

/**
 * Resolve user-owned shell execution and environment settings.
 * Project `.codelia/config.json` and global config files located inside the
 * workspace are never trusted to alter shell execution or environment policy.
 */
export async function resolveShellConfig(
	workingDir?: string,
): Promise<ResolvedShellConfig> {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effectiveDir = workingDir ?? process.cwd();
	const globalPath = resolveConfigPath();
	const source = isTrustedGlobalConfigLocationSync(effectiveDir, globalPath)
		? "global"
		: "project";
	const globalShell = globalConfig?.shell;
	const projectShell = projectConfig?.shell;
	let verifiedShell: ShellConfig | undefined;
	if (source === "global" && hasShellConfig(globalShell)) {
		try {
			const text = await new ProjectsPolicyStore().readUserConfig(
				await fs.realpath(effectiveDir),
				globalPath,
			);
			if (text !== undefined) {
				verifiedShell = parseConfig(JSON.parse(text), "global config").shell;
			}
		} catch {
			// An unverified global config cannot alter shell execution or env policy.
		}
	}
	return {
		...normalizeShellConfig(verifiedShell),
		...(hasShellConfig(projectShell) ||
		(source === "project" && hasShellConfig(globalShell))
			? { ignoredProjectShellPolicy: true as const }
			: {}),
		...(source === "global" &&
		hasShellConfig(globalShell) &&
		!hasShellConfig(verifiedShell)
			? { untrustedGlobalShellPolicy: true as const }
			: {}),
	};
}

export const resolveImageGenerationConfig = async (
	workingDir?: string,
): Promise<import("@codelia/config").ImageGenerationConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	return (
		configRegistry.resolve([globalConfig, projectConfig]).image_generation ?? {
			mode: "off",
		}
	);
};

export const updateImageGeneration = async (
	workingDir: string | undefined,
	image: import("@codelia/config").ImageGenerationConfig,
): Promise<WriteTarget> => {
	const effectiveWorkingDir = workingDir ?? process.cwd();
	const target = await resolveWriteTarget(
		effectiveWorkingDir,
		"image_generation",
	);
	await updateImageGenerationConfig(
		target.path,
		image,
		shouldIgnoreHooksForConfigPath(target.path, effectiveWorkingDir)
			? { ignoreHooks: true }
			: undefined,
	);
	return target;
};

export type ResolvedModelConfig = {
	providers?: import("@codelia/config").CodeliaConfig["providers"];
	provider?: string;
	name?: string;
	reasoning?: string;
	verbosity?: string;
	fast?: ModelFastMode;
	experimental?: {
		openai?: {
			websocket_mode?: "off" | "auto" | "on";
		};
	};
};

export const resolveModelConfig = async (
	workingDir?: string,
): Promise<ResolvedModelConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return {
		providers: effective.providers,
		provider: effective.model?.provider,
		name: effective.model?.name,
		reasoning: effective.model?.reasoning,
		verbosity: effective.model?.verbosity,
		fast: effective.model?.fast,
		experimental: effective.experimental,
	};
};

export const resolveSubagentConfig = async (
	workingDir?: string,
): Promise<SubagentConfig | undefined> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	return configRegistry.resolve([globalConfig, projectConfig]).subagent;
};

export const resolveTuiConfig = async (
	workingDir?: string,
): Promise<{
	theme?: string;
	color_scheme?: TuiColorScheme;
	image_protocol?: TuiImageProtocol;
}> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return {
		...(effective.tui?.theme ? { theme: effective.tui.theme } : {}),
		...(effective.tui?.color_scheme
			? { color_scheme: effective.tui.color_scheme }
			: {}),
		...(effective.tui?.image_protocol
			? { image_protocol: effective.tui.image_protocol }
			: {}),
	};
};

export const resolveAgentsEnabled = async (
	workingDir?: string,
): Promise<boolean> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return effective.agents?.enabled ?? true;
};

export const resolveAuthOAuthBrowser = async (
	workingDir?: string,
): Promise<OAuthBrowserMode | undefined> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return effective.auth?.oauth_browser;
};

export const resolvePermissionsConfig = async (
	workingDir?: string,
): Promise<PermissionsConfig | undefined> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return effective.permissions;
};

export type ResolvedSkillsConfig = {
	enabled: boolean;
	initial: {
		maxEntries: number;
		maxBytes: number;
	};
	search: {
		defaultLimit: number;
		maxLimit: number;
	};
};

const resolveSkillsLimit = (
	value: number | undefined,
	fallback: number,
): number => {
	if (!value || !Number.isFinite(value) || value <= 0) {
		return fallback;
	}
	return Math.max(1, Math.trunc(value));
};

const normalizeSkillsConfig = (
	value: SkillsConfig | undefined,
): ResolvedSkillsConfig => {
	const maxEntries = resolveSkillsLimit(
		value?.initial?.maxEntries,
		DEFAULT_SKILLS_INITIAL_MAX_ENTRIES,
	);
	const maxBytes = resolveSkillsLimit(
		value?.initial?.maxBytes,
		DEFAULT_SKILLS_INITIAL_MAX_BYTES,
	);
	const defaultLimit = resolveSkillsLimit(
		value?.search?.defaultLimit,
		DEFAULT_SKILLS_SEARCH_DEFAULT_LIMIT,
	);
	const maxLimitCandidate = resolveSkillsLimit(
		value?.search?.maxLimit,
		DEFAULT_SKILLS_SEARCH_MAX_LIMIT,
	);
	const maxLimit = Math.max(defaultLimit, maxLimitCandidate);
	return {
		enabled: value?.enabled !== false,
		initial: {
			maxEntries,
			maxBytes,
		},
		search: {
			defaultLimit,
			maxLimit,
		},
	};
};

export const resolveSkillsConfig = async (
	workingDir?: string,
): Promise<ResolvedSkillsConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return normalizeSkillsConfig(effective.skills);
};

export type ResolvedExecutionEnvironmentConfig = {
	startupChecks: {
		enabled: boolean;
		commands: string[][];
		timeoutMs: number;
	};
};

const normalizeExecutionEnvironmentConfig = (
	value: ExecutionEnvironmentConfig | undefined,
): ResolvedExecutionEnvironmentConfig => {
	const startupChecks = value?.startup_checks;
	const enabled = startupChecks?.enabled !== false;
	const timeoutMs = resolveSkillsLimit(
		startupChecks?.timeout_ms,
		DEFAULT_EXECUTION_ENVIRONMENT_STARTUP_CHECK_TIMEOUT_MS,
	);
	const mode = startupChecks?.mode === "replace" ? "replace" : "append";
	const configuredCommands = (startupChecks?.commands ?? [])
		.map((command) =>
			command.map((part) => part.trim()).filter((part) => part.length > 0),
		)
		.filter((command) => command.length > 0);
	const baseCommands =
		mode === "replace"
			? configuredCommands
			: [
					...DEFAULT_EXECUTION_ENVIRONMENT_STARTUP_CHECK_COMMANDS.map(
						(command) => [...command],
					),
					...configuredCommands,
				];
	const commands = Array.from(
		new Map(
			baseCommands.map((command) => [command.join("\0"), command]),
		).values(),
	);
	return {
		startupChecks: {
			enabled,
			commands,
			timeoutMs,
		},
	};
};

export const resolveExecutionEnvironmentConfig = async (
	workingDir?: string,
): Promise<ResolvedExecutionEnvironmentConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return normalizeExecutionEnvironmentConfig(effective.execution_environment);
};

export type ResolvedSearchConfig = {
	mode: "auto" | "native" | "local";
	native: {
		providers: string[];
		searchContextSize?: "low" | "medium" | "high";
		allowedDomains?: string[];
		userLocation?: {
			city?: string;
			country?: string;
			region?: string;
			timezone?: string;
		};
	};
	local: {
		backend: "ddg" | "brave";
		braveApiKeyEnv: string;
	};
	xai: {
		xSearch: {
			enabled: boolean;
			allowedXHandles?: string[];
			excludedXHandles?: string[];
			fromDate?: string;
			toDate?: string;
			enableImageUnderstanding?: boolean;
			enableVideoUnderstanding?: boolean;
		};
	};
};

const normalizeXHandles = (
	values: string[] | undefined,
): string[] | undefined => {
	const normalized = values
		?.map((entry) => entry.trim().replace(/^@/, ""))
		.filter((entry) => entry.length > 0);
	return normalized?.length ? Array.from(new Set(normalized)) : undefined;
};

const normalizeSearchConfig = (
	value: SearchConfig | undefined,
): ResolvedSearchConfig => {
	const mode =
		value?.mode === "auto" ||
		value?.mode === "native" ||
		value?.mode === "local"
			? value.mode
			: DEFAULT_SEARCH_MODE;
	const providersRaw = value?.native?.providers ?? [
		...DEFAULT_SEARCH_NATIVE_PROVIDERS,
	];
	const providers = Array.from(
		new Set(
			providersRaw
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0),
		),
	);
	const searchContextSize = value?.native?.search_context_size;
	const allowedDomains = value?.native?.allowed_domains?.length
		? value.native.allowed_domains
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0)
		: undefined;
	const userLocation = value?.native?.user_location
		? {
				...(value.native.user_location.city
					? { city: value.native.user_location.city }
					: {}),
				...(value.native.user_location.country
					? { country: value.native.user_location.country }
					: {}),
				...(value.native.user_location.region
					? { region: value.native.user_location.region }
					: {}),
				...(value.native.user_location.timezone
					? { timezone: value.native.user_location.timezone }
					: {}),
			}
		: undefined;
	const backend =
		value?.local?.backend === "ddg" || value?.local?.backend === "brave"
			? value.local.backend
			: DEFAULT_SEARCH_LOCAL_BACKEND;
	const braveApiKeyEnv =
		value?.local?.brave_api_key_env?.trim() || DEFAULT_SEARCH_BRAVE_API_KEY_ENV;
	const xSearch = value?.xai?.x_search;
	const allowedXHandles = normalizeXHandles(xSearch?.allowed_x_handles);
	const excludedXHandles = normalizeXHandles(xSearch?.excluded_x_handles);
	const fromDate = xSearch?.from_date?.trim();
	const toDate = xSearch?.to_date?.trim();
	return {
		mode,
		native: {
			providers: providers.length
				? providers
				: [...DEFAULT_SEARCH_NATIVE_PROVIDERS],
			...(searchContextSize ? { searchContextSize } : {}),
			...(allowedDomains?.length ? { allowedDomains } : {}),
			...(userLocation && Object.keys(userLocation).length
				? { userLocation }
				: {}),
		},
		local: {
			backend,
			braveApiKeyEnv,
		},
		xai: {
			xSearch: {
				enabled: xSearch?.enabled === true,
				...(allowedXHandles ? { allowedXHandles } : {}),
				...(excludedXHandles ? { excludedXHandles } : {}),
				...(fromDate ? { fromDate } : {}),
				...(toDate ? { toDate } : {}),
				...(typeof xSearch?.enable_image_understanding === "boolean"
					? { enableImageUnderstanding: xSearch.enable_image_understanding }
					: {}),
				...(typeof xSearch?.enable_video_understanding === "boolean"
					? { enableVideoUnderstanding: xSearch.enable_video_understanding }
					: {}),
			},
		},
	};
};

export const resolveSearchConfig = async (
	workingDir?: string,
): Promise<ResolvedSearchConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return normalizeSearchConfig(effective.search);
};

export type ResolvedMcpToolDiscoveryConfig = {
	mode: McpToolLoadingMode;
	eagerThreshold: number;
	catalog: {
		maxEntries: number;
		maxBytes: number;
	};
	search: {
		defaultLimit: number;
		maxLimit: number;
	};
};

export const normalizeMcpToolDiscoveryConfig = (
	value: McpToolDiscoveryConfig | undefined,
): ResolvedMcpToolDiscoveryConfig => {
	const mode =
		value?.mode === "auto" ||
		value?.mode === "eager" ||
		value?.mode === "deferred"
			? value.mode
			: DEFAULT_MCP_TOOL_DISCOVERY_MODE;
	const rawThreshold = value?.eager_threshold;
	const eagerThreshold =
		typeof rawThreshold === "number" &&
		Number.isFinite(rawThreshold) &&
		rawThreshold >= 0
			? Math.trunc(rawThreshold)
			: DEFAULT_MCP_EAGER_THRESHOLD;
	const maxEntries = resolveSkillsLimit(
		value?.catalog?.max_entries,
		DEFAULT_MCP_CATALOG_MAX_ENTRIES,
	);
	const maxBytes = resolveSkillsLimit(
		value?.catalog?.max_bytes,
		DEFAULT_MCP_CATALOG_MAX_BYTES,
	);
	const maxLimit = resolveSkillsLimit(
		value?.search?.max_limit,
		DEFAULT_MCP_SEARCH_MAX_LIMIT,
	);
	const defaultLimit = Math.min(
		resolveSkillsLimit(
			value?.search?.default_limit,
			DEFAULT_MCP_SEARCH_DEFAULT_LIMIT,
		),
		maxLimit,
	);
	return {
		mode,
		eagerThreshold,
		catalog: { maxEntries, maxBytes },
		search: { defaultLimit, maxLimit },
	};
};

export const resolveMcpToolDiscoveryConfig = async (
	workingDir?: string,
): Promise<ResolvedMcpToolDiscoveryConfig> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	const effective = configRegistry.resolve([globalConfig, projectConfig]);
	return normalizeMcpToolDiscoveryConfig(effective.mcp?.tool_discovery);
};

export type ResolvedMcpServerConfig = McpServerConfig & {
	id: string;
	source: "project" | "global";
	enabled: boolean;
	request_timeout_ms: number;
};

const normalizeMcpTimeoutMs = (value: unknown): number => {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return DEFAULT_MCP_REQUEST_TIMEOUT_MS;
	}
	return Math.round(value);
};

export const resolveMcpServers = async (
	workingDir?: string,
): Promise<ResolvedMcpServerConfig[]> => {
	const { globalConfig, projectConfig } = await loadConfigLayers(workingDir);
	// Deduplicating a shared global/project config file must not elevate a
	// checkout-local config (e.g. CODELIA_CONFIG_PATH pointing inside a repo)
	// to trusted global MCP provenance.
	const globalSource: "global" | "project" =
		workingDir &&
		!isTrustedGlobalConfigLocationSync(workingDir, resolveConfigPath())
			? "project"
			: "global";
	const globalServers = globalConfig?.mcp?.servers ?? {};
	const projectServers = projectConfig?.mcp?.servers ?? {};
	const allIds = new Set<string>([
		...Object.keys(globalServers),
		...Object.keys(projectServers),
	]);
	const resolved: ResolvedMcpServerConfig[] = [];
	for (const id of allIds) {
		const project = projectServers[id];
		const global = globalServers[id];
		const server = project ?? global;
		if (!server) continue;
		resolved.push({
			...server,
			id,
			source: project ? "project" : globalSource,
			enabled: server.enabled !== false,
			request_timeout_ms: normalizeMcpTimeoutMs(server.request_timeout_ms),
		});
	}
	return resolved.sort((left, right) => left.id.localeCompare(right.id));
};

export type WriteScope = "global" | "project";

export type WriteTarget = {
	scope: WriteScope;
	path: string;
};

const hasDefinedGroup = (
	group: ConfigWriteGroup,
	value: CodeliaConfig | null | undefined,
): boolean => {
	switch (group) {
		case "image_generation":
			return value?.image_generation !== undefined;
		case "model":
			return (
				typeof value?.model?.name === "string" &&
				value.model.name.trim().length > 0
			);
		case "permissions":
			return (
				Array.isArray(value?.permissions?.allow) ||
				Array.isArray(value?.permissions?.deny)
			);
		case "tui":
			return (
				(typeof value?.tui?.theme === "string" &&
					value.tui.theme.trim().length > 0) ||
				value?.tui?.color_scheme !== undefined ||
				value?.tui?.image_protocol !== undefined
			);
		default:
			return false;
	}
};

const resolveWriteTarget = async (
	workingDir: string,
	group: ConfigWriteGroup,
): Promise<WriteTarget> => {
	const globalPath = resolveConfigPath();
	const projectPath = resolveDistinctProjectConfigPath(workingDir);
	const [globalConfig, projectConfig] = await Promise.all([
		loadConfig(
			globalPath,
			shouldIgnoreHooksForConfigPath(globalPath, workingDir)
				? { ignoreHooks: true }
				: undefined,
		),
		projectPath
			? loadConfig(projectPath, { ignoreHooks: true })
			: Promise.resolve(null),
	]);

	if (projectPath && hasDefinedGroup(group, projectConfig)) {
		return { scope: "project", path: projectPath };
	}
	if (hasDefinedGroup(group, globalConfig)) {
		return { scope: "global", path: globalPath };
	}
	const defaultScope: ConfigWriteScope =
		CONFIG_GROUP_DEFAULT_WRITE_SCOPE[group];
	return defaultScope === "project" && projectPath
		? { scope: "project", path: projectPath }
		: { scope: "global", path: globalPath };
};

export const updateModel = async (
	workingDir: string,
	model: {
		provider: string;
		name: string;
		reasoning?: ModelReasoningLevel;
		fast?: ModelFastMode;
	},
): Promise<WriteTarget> => {
	const target = await resolveWriteTarget(workingDir, "model");
	await updateModelConfig(
		target.path,
		model,
		shouldIgnoreHooksForConfigPath(target.path, workingDir)
			? { ignoreHooks: true }
			: undefined,
	);
	return target;
};

export const updateTuiTheme = async (
	workingDir: string,
	theme: string,
): Promise<WriteTarget> => {
	const target = await resolveWriteTarget(workingDir, "tui");
	await updateTuiConfig(
		target.path,
		{ theme },
		shouldIgnoreHooksForConfigPath(target.path, workingDir)
			? { ignoreHooks: true }
			: undefined,
	);
	return target;
};

export const normalizeModelLevel = (value: string) =>
	value.trim().toLowerCase();

export const resolveReasoningEffort = (
	value?: string,
): ModelReasoningLevel | undefined => {
	return resolveModelLevelOption(value, "model.reasoning", {
		allowXhigh: true,
	});
};

export const resolveTextVerbosity = (
	value?: string,
): "low" | "medium" | "high" | undefined => {
	return resolveModelLevelOption(value, "model.verbosity", {
		allowXhigh: false,
	});
};

function resolveModelLevelOption(
	value: string | undefined,
	fieldName: "model.reasoning" | "model.verbosity",
	options: { allowXhigh: true },
): ModelReasoningLevel | undefined;
function resolveModelLevelOption(
	value: string | undefined,
	fieldName: "model.reasoning" | "model.verbosity",
	options: { allowXhigh: false },
): "low" | "medium" | "high" | undefined;
function resolveModelLevelOption(
	value: string | undefined,
	fieldName: "model.reasoning" | "model.verbosity",
	options: { allowXhigh: boolean },
): ModelReasoningLevel | undefined {
	if (!value) return undefined;
	const normalized = normalizeModelLevel(value);
	if (
		normalized === "low" ||
		normalized === "medium" ||
		normalized === "high"
	) {
		return normalized;
	}
	if (options.allowXhigh && isModelReasoningLevel(normalized)) {
		return normalized;
	}
	const expected = options.allowXhigh
		? MODEL_REASONING_LEVELS.join("|")
		: "low|medium|high";
	throw new Error(`Invalid ${fieldName}: ${value}. Expected ${expected}.`);
}

export const loadSystemPrompt = async (workingDir: string): Promise<string> => {
	const overridePath = process.env.CODELIA_SYSTEM_PROMPT_PATH;
	let prompt: string;
	if (overridePath) {
		try {
			prompt = (await fs.readFile(path.resolve(overridePath), "utf8")).trim();
		} catch (error) {
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
				// Preserve legacy fallback when CODELIA_SYSTEM_PROMPT_PATH points to a missing file.
				prompt = "";
			} else {
				throw error;
			}
		}
		if (!prompt) {
			return `${DEFAULT_SYSTEM_PROMPT}\nWorking directory: ${workingDir}`;
		}
	} else {
		prompt = getDefaultSystemPrompt().trim();
	}
	return prompt.includes("{{working_dir}}")
		? prompt.replaceAll("{{working_dir}}", workingDir)
		: `${prompt}\n\nWorking directory: ${workingDir}`;
};
