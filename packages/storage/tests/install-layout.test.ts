import { expect, test } from "bun:test";
import { selfInvocationEnv } from "../src/install-layout";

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
