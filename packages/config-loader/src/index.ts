import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
	CodeliaConfig,
	McpServerConfig,
	ModelConfig,
	PermissionRule,
	TuiConfig,
} from "@codelia/config";
import {
	CONFIG_VERSION,
	isValidUpdateChannel,
	normalizePermissionRule,
	type ParseConfigOptions,
	parseConfig,
	parseUpdateMode,
	type UpdateConfig,
	type UpdateMode,
} from "@codelia/config";
import { writeFileAtomic } from "@codelia/storage";
import { cosmiconfig } from "cosmiconfig";
import { withConfigFileLock } from "./config-file-lock";

export {
	isValidUpdateChannel,
	parseUpdateMode,
	type UpdateConfig,
	type UpdateMode,
};

const MODULE_NAME = "codelia";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isMissingFileError = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"code" in error &&
	(error as { code?: string }).code === "ENOENT";

const pickDefined = (value: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(value).filter(([, entry]) => entry !== undefined),
	);

const pickString = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const readConfigRaw = async (
	configPath: string,
): Promise<Record<string, unknown> | null> => {
	let raw: string;
	try {
		raw = await readFile(configPath, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse config.json: ${message}`);
	}
	if (!isRecord(parsed)) {
		throw new Error("config.json must be a JSON object");
	}
	return parsed;
};

const ensureVersion = (
	raw: Record<string, unknown>,
	configPath: string,
): number => {
	const version = raw.version ?? CONFIG_VERSION;
	if (version !== CONFIG_VERSION) {
		throw new Error(`${configPath}: unsupported version ${String(version)}`);
	}
	return version as number;
};

const writeConfigRaw = async (
	configPath: string,
	raw: Record<string, unknown>,
): Promise<void> => {
	let targetPath = configPath;
	let existingMode: number | undefined;
	try {
		targetPath = await realpath(configPath);
		const info = await stat(targetPath);
		existingMode = info.mode & 0o777;
	} catch {
		// File does not exist yet (or symlink is dangling); write directly to configPath with default mode.
	}
	await mkdir(path.dirname(targetPath), { recursive: true });
	await writeFileAtomic(
		targetPath,
		`${JSON.stringify(raw, null, 2)}\n`,
		existingMode !== undefined ? { mode: existingMode } : undefined,
	);
};

const getRawMcpServerMap = (
	raw: Record<string, unknown>,
): Record<string, unknown> => {
	if (!isRecord(raw.mcp)) return {};
	const servers = raw.mcp.servers;
	if (!isRecord(servers)) return {};
	return { ...servers };
};

const setRawMcpServerMap = (
	raw: Record<string, unknown>,
	servers: Record<string, unknown>,
): Record<string, unknown> => {
	const next: Record<string, unknown> = { ...raw, version: CONFIG_VERSION };
	if (!Object.keys(servers).length) {
		if (isRecord(next.mcp)) {
			const mcp = { ...next.mcp };
			delete mcp.servers;
			if (Object.keys(mcp).length === 0) {
				delete next.mcp;
			} else {
				next.mcp = mcp;
			}
		}
		return next;
	}
	const currentMcp = isRecord(next.mcp) ? next.mcp : {};
	next.mcp = {
		...currentMcp,
		servers,
	};
	return next;
};

const isSameRule = (entry: unknown, rule: PermissionRule): boolean => {
	if (!isRecord(entry)) return false;
	const tool = pickString(entry.tool);
	if (tool !== rule.tool) return false;
	const command = pickString(entry.command);
	const commandGlob = pickString(entry.command_glob);
	const skillName = pickString(entry.skill_name);
	const mcpServer = pickString(entry.mcp_server);
	const mcpTool = pickString(entry.mcp_tool);
	return (
		command === rule.command &&
		commandGlob === rule.command_glob &&
		skillName === rule.skill_name &&
		mcpServer === rule.mcp_server &&
		mcpTool === rule.mcp_tool
	);
};

export const loadConfig = async (
	configPath: string,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig | null> => {
	const explorer = cosmiconfig(MODULE_NAME);
	let result: { config: unknown; filepath: string } | null = null;
	try {
		result = await explorer.load(configPath);
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
	if (!result?.config) return null;
	return parseConfig(result.config, result.filepath, options);
};

export const updateModelConfig = async (
	configPath: string,
	model: ModelConfig,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const currentModel = isRecord(raw.model) ? raw.model : {};
		const nextModel = {
			...currentModel,
			...pickDefined(model as Record<string, unknown>),
		};
		const nextRaw: Record<string, unknown> = {
			...raw,
			version,
			model: nextModel,
		};
		const parsed = parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return parsed;
	});
};

export const loadMcpServers = async (
	configPath: string,
	options?: ParseConfigOptions,
): Promise<Record<string, McpServerConfig>> => {
	const config = await loadConfig(configPath, options);
	return config?.mcp?.servers ?? {};
};

export const upsertMcpServerConfig = async (
	configPath: string,
	serverId: string,
	server: McpServerConfig,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const servers = getRawMcpServerMap(raw);
		servers[serverId] = server;
		const nextRaw = setRawMcpServerMap({ ...raw, version }, servers);
		const parsed = parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return parsed;
	});
};

export const removeMcpServerConfig = async (
	configPath: string,
	serverId: string,
	options?: ParseConfigOptions,
): Promise<boolean> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = await readConfigRaw(configPath);
		if (!raw) return false;
		const version = ensureVersion(raw, configPath);
		const servers = getRawMcpServerMap(raw);
		if (servers[serverId] === undefined) {
			return false;
		}
		delete servers[serverId];
		const nextRaw = setRawMcpServerMap({ ...raw, version }, servers);
		parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return true;
	});
};

export const setMcpServerEnabled = async (
	configPath: string,
	serverId: string,
	enabled: boolean,
	options?: ParseConfigOptions,
): Promise<boolean> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = await readConfigRaw(configPath);
		if (!raw) return false;
		const version = ensureVersion(raw, configPath);
		const servers = getRawMcpServerMap(raw);
		if (servers[serverId] === undefined) {
			return false;
		}
		const current = isRecord(servers[serverId]) ? { ...servers[serverId] } : {};
		current.enabled = enabled;
		servers[serverId] = current;
		const nextRaw = setRawMcpServerMap({ ...raw, version }, servers);
		parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return true;
	});
};

export const appendPermissionAllowRules = async (
	configPath: string,
	rules: PermissionRule[],
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const permissions = isRecord(raw.permissions) ? raw.permissions : {};
		const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
		for (const rule of rules) {
			if (!allow.some((entry) => isSameRule(entry, rule))) {
				allow.push(rule);
			}
		}
		const nextPermissions: Record<string, unknown> = {
			...permissions,
			allow,
		};
		const nextRaw: Record<string, unknown> = {
			...raw,
			version,
			permissions: nextPermissions,
		};
		const parsed = parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return parsed;
	});
};

export const appendPermissionAllowRule = async (
	configPath: string,
	rule: PermissionRule,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return appendPermissionAllowRules(configPath, [rule], options);
};

export const updateTuiConfig = async (
	configPath: string,
	tui: TuiConfig,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const currentTui = isRecord(raw.tui) ? raw.tui : {};
		const nextTui = {
			...currentTui,
			...pickDefined(tui as Record<string, unknown>),
		};
		const nextRaw: Record<string, unknown> = {
			...raw,
			version,
			tui: nextTui,
		};
		const parsed = parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return parsed;
	});
};

/** Replace the image block, preserving unrelated raw configuration. */
export const updateImageGenerationConfig = async (
	configPath: string,
	image: import("@codelia/config").ImageGenerationConfig,
	options?: ParseConfigOptions,
): Promise<CodeliaConfig> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const nextRaw = { ...raw, version, image_generation: image };
		const parsed = parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return parsed;
	});
};

/**
 * Set (`value` defined) or remove (`undefined`) one leaf at `keyPath`,
 * preserving unrelated raw configuration and pruning emptied parent objects.
 * Returns false when removing a key that is not present (no write).
 */
export const updateConfigValue = async (
	configPath: string,
	keyPath: readonly string[],
	value: string | number | boolean | undefined,
	options?: ParseConfigOptions,
): Promise<boolean> => {
	return withConfigFileLock(configPath, async (configPath) => {
		if (keyPath.length === 0) throw new Error("config key path is empty");
		const raw = (await readConfigRaw(configPath)) ?? {};
		const version = ensureVersion(raw, configPath);
		const nextRaw: Record<string, unknown> = structuredClone(raw);
		nextRaw.version = version;
		const parents: Array<Record<string, unknown>> = [nextRaw];
		let cursor = nextRaw;
		for (const segment of keyPath.slice(0, -1)) {
			const child = cursor[segment];
			if (!isRecord(child)) {
				if (value === undefined) return false;
				if (child !== undefined) {
					throw new Error(`${configPath}: ${segment} must be an object`);
				}
				cursor[segment] = {};
			}
			cursor = cursor[segment] as Record<string, unknown>;
			parents.push(cursor);
		}
		const leaf = keyPath[keyPath.length - 1] as string;
		if (value === undefined) {
			if (!Object.hasOwn(cursor, leaf)) return false;
			delete cursor[leaf];
			for (let index = parents.length - 1; index > 0; index -= 1) {
				const parent = parents[index - 1] as Record<string, unknown>;
				const segment = keyPath[index - 1] as string;
				if (Object.keys(parents[index] as object).length > 0) break;
				delete parent[segment];
			}
		} else {
			cursor[leaf] = value;
		}
		parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return true;
	});
};

/**
 * Remove every `permissions.<kind>` entry structurally equal to `rule`
 * (tool/command/command_glob/skill_name) after `parseConfig` normalization. Emptied lists and an emptied
 * `permissions` object are pruned. Returns the number removed (0: no write).
 */
export const removePermissionRules = async (
	configPath: string,
	kind: "allow" | "deny",
	rule: PermissionRule,
	options?: ParseConfigOptions,
): Promise<number> => {
	return withConfigFileLock(configPath, async (configPath) => {
		const raw = await readConfigRaw(configPath);
		if (!raw || !isRecord(raw.permissions)) return 0;
		const version = ensureVersion(raw, configPath);
		const list = raw.permissions[kind];
		if (!Array.isArray(list)) return 0;
		// Compare parsed forms: listing exposes rules as parseConfig normalizes them.
		const target = normalizePermissionRule(rule);
		if (!target) return 0;
		const kept = list.filter((entry) => {
			const normalized = normalizePermissionRule(entry);
			return !(normalized && isSameRule(normalized, target));
		});
		const removed = list.length - kept.length;
		if (removed === 0) return 0;
		const permissions: Record<string, unknown> = { ...raw.permissions };
		if (kept.length > 0) permissions[kind] = kept;
		else delete permissions[kind];
		const nextRaw: Record<string, unknown> = { ...raw, version };
		if (Object.keys(permissions).length > 0) nextRaw.permissions = permissions;
		else delete nextRaw.permissions;
		parseConfig(nextRaw, configPath, options);
		await writeConfigRaw(configPath, nextRaw);
		return removed;
	});
};
