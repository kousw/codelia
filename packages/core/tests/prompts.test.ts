import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDefaultSystemPrompt } from "../src/index";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const expected = readFileSync(
	path.join(packageRoot, "prompts/system.md"),
	"utf8",
);

test("Bun loads the exact system prompt from the SDK source", () => {
	expect(getDefaultSystemPrompt()).toBe(expected);
});

test("the package build embeds the exact prompt for Node ESM and CJS", () => {
	const output = mkdtempSync(path.join(tmpdir(), "codelia-prompt-tsup-"));
	try {
		// Build the prompt module with the package's config so this test can run
		// on a clean checkout without building other workspace packages first.
		execFileSync(
			process.execPath,
			["run", "build", "src/prompts.ts", "--out-dir", output],
			{ cwd: packageRoot, stdio: "pipe" },
		);
		writeFileSync(path.join(output, "package.json"), '{"type":"module"}');
		const esm = pathToFileURL(path.join(output, "prompts.js")).href;
		const cjs = path.join(output, "prompts.cjs");
		expect(
			execFileSync(
				"node",
				[
					"--input-type=module",
					"-e",
					"const { getDefaultSystemPrompt } = await import(process.argv[1]); process.stdout.write(getDefaultSystemPrompt());",
					esm,
				],
				{ cwd: output, encoding: "utf8" },
			),
		).toBe(expected);
		expect(
			execFileSync(
				"node",
				[
					"--input-type=commonjs",
					"-e",
					"const { getDefaultSystemPrompt } = require(process.argv[1]); process.stdout.write(getDefaultSystemPrompt());",
					cjs,
				],
				{ cwd: output, encoding: "utf8" },
			),
		).toBe(expected);
	} finally {
		rmSync(output, { recursive: true, force: true });
	}
}, 30_000);

test("a compiled Bun executable prints the exact prompt from an isolated directory", () => {
	const output = mkdtempSync(path.join(tmpdir(), "codelia-prompt-compile-"));
	try {
		const executable = path.join(
			output,
			process.platform === "win32" ? "prompt.exe" : "prompt",
		);
		execFileSync(
			process.execPath,
			[
				"build",
				"--compile",
				"--outfile",
				executable,
				"tests/fixtures/get-system-prompt.ts",
			],
			{ cwd: packageRoot, stdio: "pipe" },
		);
		expect(
			execFileSync(executable, [], { cwd: output, encoding: "utf8" }),
		).toBe(expected);
	} finally {
		rmSync(output, { recursive: true, force: true });
	}
}, 30_000);
