import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	assertPackedTypesPresent,
	collectDeclaredTypeFiles,
} from "./package-exports-types.mjs";

const rootDir = path.resolve(import.meta.dir, "..");
const writeEmptyDtsScript = path.join(rootDir, "scripts/write-empty-dts.mjs");

test("collectDeclaredTypeFiles extracts top-level and nested export types", () => {
	const declared = collectDeclaredTypeFiles({
		types: "./dist/index.d.ts",
		exports: {
			".": {
				types: "./dist/index.d.ts",
				import: "./dist/index.js",
				require: "./dist/index.cjs",
			},
			"./sdk": {
				import: {
					types: "./dist/sdk.d.ts",
					default: "./dist/sdk.js",
				},
				require: {
					types: "./dist/sdk.d.cts",
					default: "./dist/sdk.cjs",
				},
			},
		},
	});
	expect(declared).toEqual([
		"dist/index.d.ts",
		"dist/sdk.d.cts",
		"dist/sdk.d.ts",
	]);
});

test("assertPackedTypesPresent passes when all declared types exist and fails when missing", () => {
	const pkg = {
		name: "@codelia/runtime",
		types: "./dist/index.d.ts",
		exports: {
			".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
			"./sdk": { types: "./dist/sdk.d.ts", import: "./dist/sdk.js" },
		},
	};

	expect(() =>
		assertPackedTypesPresent("@codelia/runtime", pkg, [
			{ path: "dist/index.d.ts" },
			{ path: "dist/sdk.d.ts" },
			{ path: "dist/index.js" },
		]),
	).not.toThrow();

	expect(() =>
		assertPackedTypesPresent("@codelia/runtime", pkg, [
			{ path: "dist/sdk.d.ts" },
		]),
	).toThrow(/dist\/index\.d\.ts/);
});

test("write-empty-dts writes both .d.ts and .d.cts declarations", () => {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-empty-dts-"));
	try {
		execFileSync(process.execPath, [writeEmptyDtsScript, "dist/index"], {
			cwd: tempDir,
			stdio: "pipe",
		});
		expect(readFileSync(path.join(tempDir, "dist/index.d.ts"), "utf8")).toBe(
			"export {};\n",
		);
		expect(readFileSync(path.join(tempDir, "dist/index.d.cts"), "utf8")).toBe(
			"export {};\n",
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("write-empty-dts exits non-zero when called with no targets or option flags", () => {
	for (const args of [[], ["--watch"]]) {
		let exitStatus = 0;
		try {
			execFileSync(process.execPath, [writeEmptyDtsScript, ...args], {
				cwd: rootDir,
				stdio: "pipe",
			});
		} catch (error) {
			exitStatus = error.status ?? 1;
		}
		expect(exitStatus).toBe(1);
	}
});

test("static empty-dts entrypoints have no export statements", () => {
	for (const relPath of [
		"packages/cli/src/index.ts",
		"packages/runtime/src/index.ts",
	]) {
		const source = readFileSync(path.join(rootDir, relPath), "utf8");
		expect(source).not.toMatch(/^\s*export\b/m);
	}
});
