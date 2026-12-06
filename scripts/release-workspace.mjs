#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT_DIR = process.cwd();
const PACKAGES_DIR = path.join(ROOT_DIR, "packages");
const RUST_CRATES = ["tui", "helper"];
const RUST_RELEASE_FILES = RUST_CRATES.flatMap((crate) => [
	`crates/${crate}/Cargo.toml`,
	`crates/${crate}/Cargo.lock`,
]);

const [, , versionArg, ...restArgs] = process.argv;
const noPush = restArgs.includes("--no-push");
const allowDirty = restArgs.includes("--allow-dirty");

const usage = () => {
	console.error(
		"Usage: node scripts/release-workspace.mjs <patch|minor|major|x.y.z> [--no-push] [--allow-dirty]",
	);
};

const run = (command, args, options = {}) => {
	const result = spawnSync(command, args, {
		cwd: ROOT_DIR,
		stdio: "inherit",
		...options,
	});
	if (result.status !== 0) {
		throw new Error(`Command failed: ${command} ${args.join(" ")}`);
	}
};

const runCapture = (command, args) => {
	const result = spawnSync(command, args, {
		cwd: ROOT_DIR,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		const stderr = result.stderr ? result.stderr.trim() : "";
		throw new Error(
			`Command failed: ${command} ${args.join(" ")}${stderr ? `\n${stderr}` : ""}`,
		);
	}
	return result.stdout.trim();
};

const getWorkspaceVersion = () => {
	const cliManifestPath = path.join(PACKAGES_DIR, "cli", "package.json");
	const cliPackage = JSON.parse(readFileSync(cliManifestPath, "utf8"));
	if (!cliPackage.version || typeof cliPackage.version !== "string") {
		throw new Error(
			"Failed to detect workspace version from packages/cli/package.json.",
		);
	}
	return cliPackage.version;
};

const ensureCleanWorkingTree = () => {
	const status = runCapture("git", ["status", "--porcelain"]);
	if (!status) return;
	throw new Error(
		"Working tree is not clean. Commit/stash changes first, or rerun with --allow-dirty.",
	);
};

const syncCargoLockVersion = (crate, nextVersion) => {
	const lockPath = path.join(ROOT_DIR, "crates", crate, "Cargo.lock");
	const packageName = `codelia-${crate}`;
	const lockText = readFileSync(lockPath, "utf8");
	const sectionPattern = new RegExp(
		`(\\[\\[package\\]\\][\\r\\n]+name = "${packageName}"[\\r\\n]+version = ")([^"]+)(")`,
		"m",
	);
	const match = lockText.match(sectionPattern);
	if (!match) {
		throw new Error(
			`Failed to locate ${packageName} package entry in ${lockPath}.`,
		);
	}
	const currentVersion = match[2];
	if (currentVersion === nextVersion) {
		return;
	}
	const nextLockText = lockText.replace(sectionPattern, `$1${nextVersion}$3`);
	writeFileSync(lockPath, nextLockText);
};

const main = () => {
	if (!versionArg || versionArg === "-h" || versionArg === "--help") {
		usage();
		process.exit(versionArg ? 0 : 1);
	}

	if (!allowDirty) {
		ensureCleanWorkingTree();
	}

	run("node", ["scripts/bump-workspace-version.mjs", versionArg]);
	run("bun", ["run", "check:versions"]);
	const nextVersion = getWorkspaceVersion();
	for (const crate of RUST_CRATES) {
		syncCargoLockVersion(crate, nextVersion);
	}

	const changedFilesOutput = runCapture("git", [
		"diff",
		"--name-only",
		"--",
		"packages",
		...RUST_RELEASE_FILES,
	]);
	const changedReleaseFiles = changedFilesOutput
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line.endsWith("/package.json") || RUST_RELEASE_FILES.includes(line),
		);

	if (changedReleaseFiles.length === 0) {
		console.log("No release version changes detected. Nothing to commit.");
		return;
	}

	run("git", ["add", "--", ...changedReleaseFiles]);

	run("git", [
		"commit",
		"-m",
		`chore(release): bump workspace to v${nextVersion}`,
	]);

	if (noPush) {
		console.log(
			"Skipped push (--no-push). Release bump commit is ready locally.",
		);
		return;
	}

	run("git", ["push"]);
	console.log(`Release bump complete: v${nextVersion}`);
};

try {
	main();
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`Failed to run release workflow: ${message}`);
	process.exit(1);
}
