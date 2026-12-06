import { readFile } from "node:fs/promises";
import { defineConfig } from "tsup";

export default defineConfig({
	entry: ["src/index.ts"],
	format: ["esm", "cjs"],
	dts: true,
	clean: true,
	esbuildPlugins: [
		{
			name: "system-prompt-text",
			setup(build) {
				// Bun uses the type attribute. esbuild delegates it to this loader.
				build.onLoad(
					{ filter: /[/\\]prompts[/\\]system\.md$/ },
					async ({ path }) => ({
						contents: await readFile(path, "utf8"),
						loader: "text",
						watchFiles: [path],
					}),
				);
			},
		},
	],
	esbuildOptions(options, { format }) {
		if (format === "cjs") {
			options.define = { ...options.define, "import.meta.url": "__filename" };
		}
	},
});
