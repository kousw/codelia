import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	bunIsolationArgs,
	resolveBunEmptyConfigPath,
	selfInvocationEnv,
} from "../src/install-layout";

const storagePackageRoot = path.resolve(import.meta.dir, "..");
const expectedEmptyConfig = path.join(storagePackageRoot, "bunfig.empty.toml");

test("Bun self-invocation filters every BUN_ key without mutating the parent environment", () => {
	const env = {
		BUN_OPTIONS: "--fixture",
		BUN_BE_BUN: "1",
		BUN_CONFIG_VERBOSE_FETCH: "1",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "/fixture",
		BUN_FUTURE_OPTION: "",
		OTHER_BUN_OPTION: "preserved",
	};
	const original = { ...env };
	expect(selfInvocationEnv(env)).toEqual({ OTHER_BUN_OPTION: "preserved" });
	expect(env).toEqual(original);
});

describe("bunIsolationArgs", () => {
	test("returns --no-env-file and packaged bunfig.empty.toml for Bun executables", () => {
		expect(resolveBunEmptyConfigPath()).toBe(expectedEmptyConfig);
		expect(bunIsolationArgs(process.execPath)).toEqual([
			"--no-env-file",
			`--config=${expectedEmptyConfig}`,
		]);
		expect(bunIsolationArgs("/custom/bin/bun")).toEqual([
			"--no-env-file",
			`--config=${expectedEmptyConfig}`,
		]);
	});

	test("returns no isolation flags for Node or standalone layouts", () => {
		expect(bunIsolationArgs("/usr/bin/node")).toEqual([]);

		const globals = globalThis as typeof globalThis & {
			__CODELIA_INSTALL_LAYOUT__?: string;
		};
		const previous = globals.__CODELIA_INSTALL_LAYOUT__;
		try {
			globals.__CODELIA_INSTALL_LAYOUT__ = "standalone";
			expect(bunIsolationArgs(process.execPath)).toEqual([]);
		} finally {
			globals.__CODELIA_INSTALL_LAYOUT__ = previous;
		}
	});

	test("fails closed when bunfig.empty.toml is missing", () => {
		const tempDir = mkdtempSync(path.join(os.tmpdir(), "codelia-no-bunfig-"));
		try {
			expect(() => resolveBunEmptyConfigPath(tempDir)).toThrow(
				/Missing required Bun isolation config file/,
			);
			expect(() =>
				bunIsolationArgs(process.execPath, { packageRoot: tempDir }),
			).toThrow(/Missing required Bun isolation config file/);
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
