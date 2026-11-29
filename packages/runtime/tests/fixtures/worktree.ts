import { spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveStoragePaths } from "@codelia/storage";
import { WorktreeService } from "../../src/worktree/service";

export function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
		{
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		},
	).trim();
}

export async function initRepo(root: string): Promise<string> {
	await mkdir(root, { recursive: true });
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "Worktree test");
	git(root, "config", "user.email", "worktree@example.invalid");
	git(root, "config", "commit.gpgsign", "false");
	await writeFile(path.join(root, "tracked.txt"), "original\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "initial");
	return git(root, "rev-parse", "HEAD");
}

export async function withWorktreeFixture(
	run: (fixture: {
		base: string;
		parent: string;
		baseSha: string;
		storage: ReturnType<typeof resolveStoragePaths>;
		service: WorktreeService;
	}) => Promise<void>,
	getStorage?: (base: string) => ReturnType<typeof resolveStoragePaths>,
): Promise<void> {
	const base = await realpath(
		await mkdtemp(path.join(os.tmpdir(), "codelia-worktree-")),
	);
	try {
		const parent = path.join(base, "parent");
		const baseSha = await initRepo(parent);
		const storage =
			getStorage?.(base) ??
			resolveStoragePaths({ rootOverride: path.join(base, "settings") });
		await run({
			base,
			parent,
			baseSha,
			storage,
			service: new WorktreeService(storage),
		});
	} finally {
		await rm(base, { recursive: true, force: true });
	}
}

export async function withWorktreeEnv<T>(
	values: NodeJS.ProcessEnv,
	run: () => Promise<T>,
): Promise<T> {
	const home = values.HOME
		? spyOn(os, "homedir").mockReturnValue(values.HOME)
		: undefined;
	const previous = new Map(
		Object.keys(values).map((key) => [key, process.env[key]]),
	);
	const apply = (key: string, value?: string) => {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	};
	for (const [key, value] of Object.entries(values)) apply(key, value);
	try {
		return await run();
	} finally {
		for (const [key, value] of previous) apply(key, value);
		home?.mockRestore();
	}
}
