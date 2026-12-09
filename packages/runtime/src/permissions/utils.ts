import type { PermissionRule } from "@codelia/config";

const REGEX_SPECIAL_CHARS = new Set([
	"\\",
	"^",
	"$",
	"+",
	"?",
	".",
	"(",
	")",
	"|",
	"{",
	"}",
	"[",
	"]",
]);
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const globToRegExp = (pattern: string): RegExp => {
	let escaped = "";
	for (const char of pattern) {
		switch (char) {
			case "*":
				escaped += ".*";
				break;
			case "?":
				escaped += ".";
				break;
			default:
				escaped += REGEX_SPECIAL_CHARS.has(char) ? `\\${char}` : char;
		}
	}
	return new RegExp(`^${escaped}$`);
};

const matchCommandPrefix = (segment: string, ruleCommand: string): boolean => {
	const normalizedRule = normalizeCommand(ruleCommand);
	if (!normalizedRule) return false;
	const ruleTokens = normalizedRule.split(" ");
	const segmentTokens = segment.split(" ");
	if (segmentTokens.length < ruleTokens.length) {
		return false;
	}
	for (let index = 0; index < ruleTokens.length; index += 1) {
		if (segmentTokens[index] !== ruleTokens[index]) {
			return false;
		}
	}
	return true;
};

export const matchCommandGlob = (segment: string, pattern: string): boolean =>
	globToRegExp(pattern).test(segment);

const ruleHasBashConstraint = (rule: PermissionRule): boolean =>
	Boolean(rule.command || rule.command_glob);

const ruleHasSkillConstraint = (rule: PermissionRule): boolean =>
	typeof rule.skill_name === "string" && rule.skill_name.length > 0;

const ruleHasMcpConstraint = (rule: PermissionRule): boolean =>
	(typeof rule.mcp_server === "string" && rule.mcp_server.length > 0) ||
	(typeof rule.mcp_tool === "string" && rule.mcp_tool.length > 0);

const toMcpSlug = (value: string): string => {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return slug || "tool";
};

export type McpPermissionContext = Readonly<{
	serverId: string;
	toolName: string;
}>;

export type MatchToolRuleMode = "allow" | "deny";

export const parseRawArgsForPrompt = (
	rawArgs: string,
): Record<string, unknown> | null => {
	try {
		const parsed = JSON.parse(rawArgs) as unknown;
		return typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
};

const normalizeSkillName = (value: string): string | null => {
	const normalized = value.trim().toLowerCase();
	if (!normalized || !SKILL_NAME_PATTERN.test(normalized)) {
		return null;
	}
	return normalized;
};

const extractSkillNameFromPath = (value: string): string | null => {
	const trimmed = value.trim();
	if (!trimmed) return null;
	const normalizedPath = trimmed.replaceAll("\\", "/");
	const segments = normalizedPath
		.split("/")
		.filter((segment) => segment.length > 0);
	if (!segments.length) return null;
	const last = segments[segments.length - 1];
	if (last.toLowerCase() === "skill.md" && segments.length > 1) {
		return normalizeSkillName(segments[segments.length - 2]);
	}
	return normalizeSkillName(last);
};

const extractSkillLoadName = (rawArgs: string): string | null => {
	const parsed = parseRawArgsForPrompt(rawArgs);
	if (!parsed) return null;
	const skillPath = parsed.path;
	if (typeof skillPath === "string" && skillPath.trim()) {
		return extractSkillNameFromPath(skillPath);
	}
	return typeof parsed.name === "string"
		? normalizeSkillName(parsed.name)
		: null;
};

const matchSkillLoadRule = (rule: PermissionRule, rawArgs: string): boolean => {
	if (rule.tool !== "skill_load") return false;
	if (ruleHasBashConstraint(rule)) return false;
	if (!ruleHasSkillConstraint(rule)) return true;
	const requested = extractSkillLoadName(rawArgs);
	const configured =
		typeof rule.skill_name === "string"
			? normalizeSkillName(rule.skill_name)
			: null;
	return requested !== null && configured !== null && requested === configured;
};

const matchMcpToolRule = (
	rule: PermissionRule,
	toolName: string,
	mcpContext: McpPermissionContext | undefined,
	mode: MatchToolRuleMode,
): boolean => {
	if (!mcpContext) return false;
	if (ruleHasBashConstraint(rule) || ruleHasSkillConstraint(rule)) return false;

	// Structured server-scoped rule: { tool: "mcp", mcp_server: "<id>", mcp_tool?: "<name-or-glob>" }
	if (rule.tool === "mcp") {
		if (!rule.mcp_server) {
			// Bare { tool: "mcp" } fails closed for allow, and conservatively blocks all MCP tools for deny.
			return mode === "deny" && !rule.mcp_tool;
		}
		if (rule.mcp_server !== mcpContext.serverId) {
			return false;
		}
		if (!rule.mcp_tool) return true;
		return globToRegExp(rule.mcp_tool).test(mcpContext.toolName);
	}

	// Non-structured mcp_* shorthands are disallowed on allow (use structured mcp_server/mcp_tool rules)
	// and matched conservatively on deny so users cannot fail-open when blocking MCP tools.
	if (
		mode === "deny" &&
		rule.tool.startsWith("mcp_") &&
		!ruleHasMcpConstraint(rule)
	) {
		if (rule.tool === "mcp_*") return true;
		const candidates = [
			toolName,
			`mcp_${mcpContext.serverId}_${mcpContext.toolName}`,
			`mcp_${toMcpSlug(mcpContext.serverId)}_${toMcpSlug(mcpContext.toolName)}`,
		];
		if (rule.tool.includes("*") || rule.tool.includes("?")) {
			const matcher = globToRegExp(rule.tool);
			return candidates.some((candidate) => matcher.test(candidate));
		}
		return candidates.includes(rule.tool);
	}

	return false;
};

export const matchToolRule = (
	rule: PermissionRule,
	toolName: string,
	rawArgs: string,
	mcpContext?: McpPermissionContext,
	options?: { mode?: MatchToolRuleMode },
): boolean => {
	const mode = options?.mode ?? "deny";
	if (matchMcpToolRule(rule, toolName, mcpContext, mode)) {
		return true;
	}
	if (rule.tool !== toolName) return false;
	if (toolName === "skill_load") {
		return matchSkillLoadRule(rule, rawArgs);
	}
	return (
		!ruleHasBashConstraint(rule) &&
		!ruleHasSkillConstraint(rule) &&
		!ruleHasMcpConstraint(rule)
	);
};

const normalizeCommand = (value: string): string =>
	value.trim().replace(/\s+/g, " ");

export const isShellPermissionRule = (rule: PermissionRule): boolean =>
	(rule.tool === "shell" || rule.tool === "bash") &&
	!ruleHasSkillConstraint(rule) &&
	!ruleHasMcpConstraint(rule);

export const matchBashRule = (
	rule: PermissionRule,
	segment: string,
): boolean => {
	if (!isShellPermissionRule(rule)) return false;
	const normalizedSegment = normalizeCommand(segment);
	if (!normalizedSegment) return false;
	if (!rule.command && !rule.command_glob) return true;
	if (rule.command && !matchCommandPrefix(normalizedSegment, rule.command)) {
		return false;
	}
	if (
		rule.command_glob &&
		!matchCommandGlob(normalizedSegment, rule.command_glob)
	) {
		return false;
	}
	return true;
};
