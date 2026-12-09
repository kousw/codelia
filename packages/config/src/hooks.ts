export const HOOK_EVENT_NAMES = [
	"PreToolUse",
	"PostToolUse",
	"Stop",
	"Notification",
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];
export type HookErrorPolicy = "ignore" | "deny";

export type CommandHookConfig = {
	type: "command";
	command: string;
	enabled?: boolean;
	timeout_ms?: number;
	on_error?: HookErrorPolicy;
};

export type HookMatcherGroup = {
	matcher?: string;
	hooks: CommandHookConfig[];
};

/** User-only lifecycle hook settings; read from verified global config only. */
export type HooksConfig = Partial<Record<HookEventName, HookMatcherGroup[]>>;

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MIN_HOOK_TIMEOUT_MS = 100;
export const MAX_HOOK_TIMEOUT_MS = 120_000;
export const MAX_HOOK_MATCHER_LENGTH = 256;
export const MAX_HOOK_MATCHER_ALTERNATIVES = 32;
export const MAX_HOOK_GROUPS_PER_EVENT = 32;
export const MAX_HOOK_HANDLERS_PER_GROUP = 16;

const HOOK_EVENT_SET: ReadonlySet<string> = new Set(HOOK_EVENT_NAMES);
const GROUP_ALLOWED_KEYS: ReadonlySet<string> = new Set(["matcher", "hooks"]);
const HANDLER_ALLOWED_KEYS: ReadonlySet<string> = new Set([
	"type",
	"command",
	"enabled",
	"timeout_ms",
	"on_error",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const hasControlChars = (value: string): boolean => {
	for (const char of value) {
		const code = char.charCodeAt(0);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
};

/** Linear-time full-string glob matcher supporting `*` wildcard only. */
const matchGlobSegment = (pattern: string, value: string): boolean => {
	let p = 0;
	let v = 0;
	let starIdx = -1;
	let matchIdx = 0;
	while (v < value.length) {
		if (p < pattern.length && pattern[p] === value[v]) {
			p += 1;
			v += 1;
		} else if (p < pattern.length && pattern[p] === "*") {
			starIdx = p;
			matchIdx = v;
			p += 1;
		} else if (starIdx !== -1) {
			p = starIdx + 1;
			matchIdx += 1;
			v = matchIdx;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === "*") {
		p += 1;
	}
	return p === pattern.length;
};

/**
 * Match a hook target (tool name or notification type) against a glob+`|` matcher.
 * Omitted, empty, or `*` matches every target. Otherwise splits on `|` and performs
 * full-string literal matching with `*` wildcards (no regular expressions).
 */
export const matchesHookMatcher = (
	matcher: string | undefined,
	target: string,
): boolean => {
	if (matcher === undefined || matcher === "" || matcher === "*") return true;
	const parts = matcher.split("|");
	for (const part of parts) {
		if (part.length > 0 && matchGlobSegment(part, target)) return true;
	}
	return false;
};

const parseMatcher = (
	value: unknown,
	event: HookEventName,
	field: string,
	source: string,
): string | undefined => {
	if (value === undefined) return undefined;
	if (event === "Stop") {
		throw new Error(`${source}: ${field} is not supported on Stop hooks`);
	}
	if (typeof value !== "string") {
		throw new Error(`${source}: ${field} must be a string`);
	}
	if (value.length === 0) {
		return "";
	}
	if (value.length > MAX_HOOK_MATCHER_LENGTH) {
		throw new Error(
			`${source}: ${field} must be at most ${MAX_HOOK_MATCHER_LENGTH} characters`,
		);
	}
	if (hasControlChars(value)) {
		throw new Error(`${source}: ${field} must not contain control characters`);
	}
	const parts = value.split("|");
	if (parts.length > MAX_HOOK_MATCHER_ALTERNATIVES) {
		throw new Error(
			`${source}: ${field} must have at most ${MAX_HOOK_MATCHER_ALTERNATIVES} alternatives`,
		);
	}
	if (parts.some((part) => part.length === 0 || part.trim() !== part)) {
		throw new Error(
			`${source}: ${field} alternatives must be non-empty without surrounding whitespace`,
		);
	}
	return value;
};

const parseCommandHook = (
	value: unknown,
	event: HookEventName,
	field: string,
	source: string,
): CommandHookConfig => {
	if (!isRecord(value)) {
		throw new Error(`${source}: ${field} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!HANDLER_ALLOWED_KEYS.has(key)) {
			throw new Error(`${source}: ${field} has unsupported key "${key}"`);
		}
	}
	if (value.type !== "command") {
		throw new Error(`${source}: ${field}.type must be "command"`);
	}
	if (
		typeof value.command !== "string" ||
		value.command.trim().length === 0 ||
		value.command.includes("\0")
	) {
		throw new Error(
			`${source}: ${field}.command must be a non-empty string without NUL bytes`,
		);
	}
	let enabled: boolean | undefined;
	if (value.enabled !== undefined) {
		if (typeof value.enabled !== "boolean") {
			throw new Error(`${source}: ${field}.enabled must be boolean`);
		}
		enabled = value.enabled;
	}
	let timeoutMs: number | undefined;
	if (value.timeout_ms !== undefined) {
		if (
			typeof value.timeout_ms !== "number" ||
			!Number.isInteger(value.timeout_ms) ||
			value.timeout_ms < MIN_HOOK_TIMEOUT_MS ||
			value.timeout_ms > MAX_HOOK_TIMEOUT_MS
		) {
			throw new Error(
				`${source}: ${field}.timeout_ms must be an integer between ${MIN_HOOK_TIMEOUT_MS} and ${MAX_HOOK_TIMEOUT_MS}`,
			);
		}
		timeoutMs = value.timeout_ms;
	}
	let onError: HookErrorPolicy | undefined;
	if (value.on_error !== undefined) {
		if (value.on_error !== "ignore" && value.on_error !== "deny") {
			throw new Error(
				`${source}: ${field}.on_error must be "ignore" or "deny"`,
			);
		}
		if (value.on_error === "deny" && event !== "PreToolUse") {
			throw new Error(
				`${source}: ${field}.on_error "deny" is only supported on PreToolUse hooks`,
			);
		}
		onError = value.on_error;
	}
	return {
		type: "command",
		command: value.command,
		...(enabled !== undefined ? { enabled } : {}),
		...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
		...(onError !== undefined ? { on_error: onError } : {}),
	};
};

const parseHookMatcherGroup = (
	value: unknown,
	event: HookEventName,
	index: number,
	source: string,
): HookMatcherGroup => {
	const field = `hooks.${event}[${index}]`;
	if (!isRecord(value)) {
		throw new Error(`${source}: ${field} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!GROUP_ALLOWED_KEYS.has(key)) {
			throw new Error(`${source}: ${field} has unsupported key "${key}"`);
		}
	}
	const matcher = parseMatcher(
		value.matcher,
		event,
		`${field}.matcher`,
		source,
	);
	if (!Array.isArray(value.hooks) || value.hooks.length === 0) {
		throw new Error(`${source}: ${field}.hooks must be a non-empty array`);
	}
	if (value.hooks.length > MAX_HOOK_HANDLERS_PER_GROUP) {
		throw new Error(
			`${source}: ${field}.hooks must have at most ${MAX_HOOK_HANDLERS_PER_GROUP} entries`,
		);
	}
	const hooks = value.hooks.map((entry, hookIndex) =>
		parseCommandHook(entry, event, `${field}.hooks[${hookIndex}]`, source),
	);
	return {
		...(matcher !== undefined ? { matcher } : {}),
		hooks,
	};
};

export const parseHooksConfig = (
	value: unknown,
	source: string,
): HooksConfig => {
	if (!isRecord(value)) {
		throw new Error(`${source}: hooks must be an object`);
	}
	const result: HooksConfig = {};
	for (const [key, rawGroups] of Object.entries(value)) {
		if (!HOOK_EVENT_SET.has(key)) {
			throw new Error(
				`${source}: hooks.${key} is not a supported event (${HOOK_EVENT_NAMES.join(", ")})`,
			);
		}
		const event = key as HookEventName;
		if (!Array.isArray(rawGroups)) {
			throw new Error(`${source}: hooks.${event} must be an array`);
		}
		if (rawGroups.length > MAX_HOOK_GROUPS_PER_EVENT) {
			throw new Error(
				`${source}: hooks.${event} must have at most ${MAX_HOOK_GROUPS_PER_EVENT} matcher groups`,
			);
		}
		if (rawGroups.length > 0) {
			result[event] = rawGroups.map((entry, index) =>
				parseHookMatcherGroup(entry, event, index, source),
			);
		}
	}
	return result;
};
