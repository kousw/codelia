import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSystemPrompt } from "../src/config";

const workingDir = path.resolve("prompt-test-workspace");
const overrideKey = "CODELIA_SYSTEM_PROMPT_PATH";

async function withPromptPath(
	promptPath: string | undefined,
	verify: () => Promise<void>,
) {
	const previous = process.env[overrideKey];
	if (promptPath === undefined) delete process.env[overrideKey];
	else process.env[overrideKey] = promptPath;
	try {
		await verify();
	} finally {
		if (previous === undefined) delete process.env[overrideKey];
		else process.env[overrideKey] = previous;
	}
}

test("runtime uses the embedded default and substitutes the working directory", async () => {
	const original = await readFile(
		new URL("../../core/prompts/system.md", import.meta.url),
		"utf8",
	);
	await withPromptPath(undefined, async () => {
		expect(await loadSystemPrompt(workingDir)).toBe(
			original.trim().replaceAll("{{working_dir}}", workingDir),
		);
	});
});

test("runtime honors custom prompts and preserves existing empty and missing override behavior", async () => {
	const dir = await mkdtemp(path.join(tmpdir(), "codelia-custom-prompt-"));
	const filename = path.join(dir, "system.md");
	try {
		await withPromptPath(filename, async () => {
			const fallback = `You are a coding assistant.\nWorking directory: ${workingDir}`;
			expect(await loadSystemPrompt(workingDir)).toBe(fallback);
			await writeFile(filename, "\n   \t");
			expect(await loadSystemPrompt(workingDir)).toBe(fallback);
			await writeFile(filename, "\nCustom prompt\n");
			expect(await loadSystemPrompt(workingDir)).toBe(
				`Custom prompt\n\nWorking directory: ${workingDir}`,
			);
			await writeFile(filename, "\nCustom {{working_dir}} {{working_dir}}\n");
			expect(await loadSystemPrompt(workingDir)).toBe(
				`Custom ${workingDir} ${workingDir}`,
			);
		});
		// Non-ENOENT errors (e.g. EISDIR when pointing at a directory) must propagate.
		await withPromptPath(dir, async () => {
			await expect(loadSystemPrompt(workingDir)).rejects.toThrow();
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
