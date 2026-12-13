import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts", "src/sdk.ts", "src/subagents/child-entry.ts"],
	format: ["esm", "cjs"],
	shims: true,
	// Only src/sdk.ts exposes public runtime types; src/index.ts is an executable
	// entrypoint whose static empty declarations are written after tsup completes.
	dts: {
		entry: ["src/sdk.ts"],
	},
	clean: true,
});
