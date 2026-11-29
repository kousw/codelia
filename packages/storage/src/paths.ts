import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
	ResolveStorageOptions,
	StorageLayout,
	StoragePaths,
} from "@codelia/core";

const DEFAULT_ROOT_DIR = ".codelia";
const LAYOUT_ENV = "CODELIA_LAYOUT";
const XDG_DIR_NAME = "codelia";
const CONFIG_FILENAME = "config.json";
const CREDENTIALS_DIRNAME = "credentials";
const AUTH_FILENAME = "auth.json";
const MCP_AUTH_FILENAME = "mcp-auth.json";
const AUTH_STATE_FILENAME = "storage-state.json";
const PROJECTS_FILENAME = "projects.json";
const CACHE_DIRNAME = "cache";
const TOOL_OUTPUT_CACHE_DIRNAME = "tool-output";
const SESSIONS_DIRNAME = "sessions";
const LOGS_DIRNAME = "logs";

export function resolveStoragePaths(
	options: ResolveStorageOptions = {},
): StoragePaths {
	if (options.rootOverride) {
		return buildHomeLayout(path.resolve(options.rootOverride));
	}
	const layoutValue = options.layout ?? process.env[LAYOUT_ENV];
	const layout = normalizeLayout(layoutValue);
	if (layout === "xdg") {
		return buildXdgLayout();
	}
	return buildHomeLayout(defaultHomeRoot());
}

export async function ensureStorageDirs(paths: StoragePaths): Promise<void> {
	await Promise.all([
		mkdir(paths.configDir, { recursive: true }),
		mkdir(paths.cacheDir, { recursive: true }),
		mkdir(paths.toolOutputCacheDir, { recursive: true }),
		mkdir(paths.sessionsDir, { recursive: true }),
		mkdir(paths.logsDir, { recursive: true }),
	]);
}

export function resolveDefaultHomeConfigDir(
	home = os.homedir(),
	layoutValue = process.env[LAYOUT_ENV],
): string {
	const layout = normalizeLayout(layoutValue);
	return layout === "xdg"
		? path.join(home, ".config", XDG_DIR_NAME)
		: path.join(home, DEFAULT_ROOT_DIR);
}

function normalizeLayout(value?: string): StorageLayout {
	if (value && value.toLowerCase() === "xdg") return "xdg";
	return "home";
}

function defaultHomeRoot(): string {
	return path.join(os.homedir(), DEFAULT_ROOT_DIR);
}

function buildHomeLayout(root: string): StoragePaths {
	const configDir = root;
	const credentialsDir = path.join(configDir, CREDENTIALS_DIRNAME);
	return {
		root,
		worktreesDir: path.join(
			path.dirname(root),
			`${path.basename(root)}-worktrees`,
		),
		configDir,
		configFile: path.join(configDir, CONFIG_FILENAME),
		credentialsDir,
		authFile: path.join(credentialsDir, AUTH_FILENAME),
		mcpAuthFile: path.join(credentialsDir, MCP_AUTH_FILENAME),
		legacyAuthFile: path.join(configDir, AUTH_FILENAME),
		legacyMcpAuthFile: path.join(configDir, MCP_AUTH_FILENAME),
		authStateFile: path.join(credentialsDir, AUTH_STATE_FILENAME),
		projectsFile: path.join(configDir, PROJECTS_FILENAME),
		cacheDir: path.join(root, CACHE_DIRNAME),
		toolOutputCacheDir: path.join(
			root,
			CACHE_DIRNAME,
			TOOL_OUTPUT_CACHE_DIRNAME,
		),
		sessionsDir: path.join(root, SESSIONS_DIRNAME),
		logsDir: path.join(root, LOGS_DIRNAME),
	};
}

function buildXdgLayout(): StoragePaths {
	const home = os.homedir();
	const xdgRoot = (value: string | undefined, ...fallback: string[]) =>
		value && path.isAbsolute(value) ? value : path.join(home, ...fallback);
	const configRoot = xdgRoot(process.env.XDG_CONFIG_HOME, ".config");
	const cacheRoot = xdgRoot(process.env.XDG_CACHE_HOME, ".cache");
	const stateRoot = xdgRoot(process.env.XDG_STATE_HOME, ".local", "state");
	const dataRoot = xdgRoot(process.env.XDG_DATA_HOME, ".local", "share");
	const configDir = path.join(configRoot, XDG_DIR_NAME);
	const credentialsDir = path.join(configDir, CREDENTIALS_DIRNAME);
	const cacheDir = path.join(cacheRoot, XDG_DIR_NAME);
	const stateDir = path.join(stateRoot, XDG_DIR_NAME);
	return {
		root: stateDir,
		worktreesDir: path.join(dataRoot, XDG_DIR_NAME, "worktrees"),
		configDir,
		configFile: path.join(configDir, CONFIG_FILENAME),
		credentialsDir,
		authFile: path.join(credentialsDir, AUTH_FILENAME),
		mcpAuthFile: path.join(credentialsDir, MCP_AUTH_FILENAME),
		legacyAuthFile: path.join(configDir, AUTH_FILENAME),
		legacyMcpAuthFile: path.join(configDir, MCP_AUTH_FILENAME),
		authStateFile: path.join(credentialsDir, AUTH_STATE_FILENAME),
		projectsFile: path.join(configDir, PROJECTS_FILENAME),
		cacheDir,
		toolOutputCacheDir: path.join(cacheDir, TOOL_OUTPUT_CACHE_DIRNAME),
		sessionsDir: path.join(stateDir, SESSIONS_DIRNAME),
		logsDir: path.join(stateDir, LOGS_DIRNAME),
	};
}
