import path from "node:path";
import { fileURLToPath } from "node:url";
import systemPrompt from "./system-prompt.mjs";

const resolvePromptPath = (): string => {
	const moduleLocation = import.meta.url;
	const moduleFilename = moduleLocation.startsWith("file:")
		? fileURLToPath(moduleLocation)
		: moduleLocation;
	return path.resolve(path.dirname(moduleFilename), "../prompts/system.md");
};

const promptPath = resolvePromptPath();

/**
 * @deprecated Prefer `getDefaultSystemPrompt()` which works in bundled and
 * standalone compiled binaries without filesystem access.
 */
export const getDefaultSystemPromptPath = (): string => promptPath;

export const getDefaultSystemPrompt = (): string => systemPrompt;
