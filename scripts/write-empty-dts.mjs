#!/usr/bin/env node

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const EMPTY_DECLARATION = "export {};\n";

const targets = process.argv.slice(2).filter((arg) => arg.trim().length > 0);
if (targets.length === 0) {
	console.error(
		"Usage: node scripts/write-empty-dts.mjs <base-path> [<base-path> ...]",
	);
	process.exit(1);
}

for (const target of targets) {
	if (target.startsWith("-")) {
		console.error(`Unexpected option argument: ${target}`);
		process.exit(1);
	}
	const basePath = path.resolve(target);
	await mkdir(path.dirname(basePath), { recursive: true });
	await Promise.all([
		writeFile(`${basePath}.d.ts`, EMPTY_DECLARATION, "utf8"),
		writeFile(`${basePath}.d.cts`, EMPTY_DECLARATION, "utf8"),
	]);
}
