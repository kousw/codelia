import { execFile, spawn } from "node:child_process";
import {
	accessSync,
	constants,
	lstatSync,
	readlinkSync,
	realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorktreeErrorData } from "@codelia/protocol";
import { resolveStoragePaths } from "@codelia/storage";

import { isWithin } from "../utils/paths";
import { collectGitCallbackKeys } from "./git-config";
import { inspectWorktreeLinkage } from "./identity";

const exec = promisify(execFile);

export class WorktreeError extends Error {
	constructor(
		readonly code: WorktreeErrorData["reason"],
		message: string = code,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "WorktreeError";
	}
}

export function worktreeErrorReason(
	error: unknown,
): WorktreeErrorData["reason"] {
	return error instanceof WorktreeError
		? error.code
		: "worktree_operation_failed";
}

export class AmbiguousWorktreeTargetError extends WorktreeError {
	constructor(readonly matchingTargets: string[]) {
		super(
			"ambiguous_worktree_target",
			`Multiple managed worktrees match. Use an exact target: ${matchingTargets.join(", ")}.`,
		);
	}
}

const hardenedOptions = [
	"-c",
	`core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
	"-c",
	"core.fsmonitor=false",
	"-c",
	"submodule.recurse=false",
	"-c",
	"core.pager=cat",
	"-c",
	"credential.helper=",
	"-c",
	"protocol.allow=never",
	"-c",
	"maintenance.auto=false",
	"-c",
	"gc.auto=0",
];

function trustedLookupPath(
	candidate: string,
	forbidden: readonly string[],
): string | undefined {
	const uid = process.geteuid?.();
	let current = path.parse(candidate).root;
	let parts = candidate.slice(current.length).split(path.sep);
	let links = 0;
	while (parts.length) {
		const part = parts.shift();
		if (!part || part === ".") continue;
		const target = path.join(current, part);
		if (forbidden.some((root) => isWithin(root, target))) return;
		const info = lstatSync(target);
		if (uid !== undefined && info.uid !== 0 && info.uid !== uid) return;
		if (info.isSymbolicLink()) {
			if (++links > 40) return;
			const link = readlinkSync(target);
			if (path.isAbsolute(link)) current = path.parse(link).root;
			parts = [
				...(path.isAbsolute(link) ? link.slice(current.length) : link).split(
					path.sep,
				),
				...parts,
			];
		} else {
			if (uid !== undefined && (info.mode & 0o022) !== 0) return;
			current = target;
		}
	}
	return current;
}

function gitLaunch(forbidden: readonly string[]): {
	executable: string;
	env: NodeJS.ProcessEnv;
} {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
	);
	const searchPath = (process.env.PATH ?? "")
		.split(path.delimiter)
		.map((entry) =>
			process.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry,
		)
		.filter(path.isAbsolute)
		.flatMap((entry) => {
			try {
				const directory = trustedLookupPath(entry, forbidden);
				return directory && lstatSync(directory).isDirectory()
					? [directory]
					: [];
			} catch {
				// Missing or inaccessible PATH entries cannot select Git.
				return [];
			}
		});
	// A checkout or writable PATH component cannot select the host executable.
	let executable: string | undefined;
	for (const directory of searchPath) {
		try {
			const candidate = trustedLookupPath(
				path.join(directory, process.platform === "win32" ? "git.exe" : "git"),
				forbidden,
			);
			if (!candidate || !lstatSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			executable = candidate;
			break;
		} catch {
			// Try the next verified PATH directory if this one has no executable Git.
		}
	}
	if (!executable) throw new WorktreeError("git_unavailable");
	return {
		executable,
		env: {
			...env,
			LC_ALL: "C",
			PATH: searchPath.join(path.delimiter),
			GIT_TERMINAL_PROMPT: "0",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
			GIT_OPTIONAL_LOCKS: "0",
			GIT_NO_LAZY_FETCH: "1",
			GIT_ALLOW_PROTOCOL: "",
		},
	};
}

async function run(
	executable: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	options: string[],
	args: readonly string[],
	okCodes: readonly number[],
	stdin?: string,
): Promise<{ stdout: string; code: number }> {
	try {
		const process = exec(
			executable,
			["--no-pager", ...hardenedOptions, ...options, ...args],
			{ cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
		);
		if (stdin !== undefined) {
			// Git may reject the request before it consumes its input.
			process.child.stdin?.on("error", () => undefined);
			process.child.stdin?.end(stdin);
		}
		const { stdout } = await process;
		return { stdout, code: 0 };
	} catch (error) {
		const { code, stdout, stderr } = error as {
			code?: number;
			stdout?: string;
			stderr?: string;
		};
		if (typeof code === "number" && okCodes.includes(code))
			return { stdout: stdout ?? "", code };
		if (code === 128 && /^fatal: not a git repository\b/m.test(stderr ?? ""))
			throw new WorktreeError("not_git_repo");
		throw new WorktreeError(
			"git_failed",
			`Git ${args[0]} failed for this worktree.`,
		);
	}
}

async function prepareWorktreeGit(
	cwd: string,
	additionalConfigDirectories: readonly string[],
	excludedDirectories: readonly string[],
) {
	const directories = [cwd, ...additionalConfigDirectories];
	const storage = resolveStoragePaths();
	const configFiles = new Set<string>();
	const forbidden = new Set(
		[
			os.tmpdir(),
			storage.worktreesDir,
			...directories,
			...excludedDirectories,
		].map((directory) => path.resolve(directory)),
	);
	for (const directory of directories) {
		const { checkoutRoot, candidateParentRoot, commonDir, gitDir } =
			inspectWorktreeLinkage(directory, storage);
		if (checkoutRoot) forbidden.add(checkoutRoot);
		if (candidateParentRoot) forbidden.add(candidateParentRoot);
		if (commonDir) {
			configFiles.add(path.join(commonDir, "config"));
			configFiles.add(path.join(gitDir ?? commonDir, "config.worktree"));
		} else if (
			lstatSync(path.join(directory, "HEAD"), {
				throwIfNoEntry: false,
			})?.isFile()
		) {
			configFiles.add(path.join(directory, "config"));
			configFiles.add(path.join(directory, "config.worktree"));
		}
	}
	for (const directory of forbidden) {
		try {
			forbidden.add(realpathSync(directory));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const { executable, env } = gitLaunch([...forbidden]);
	let keys: string[];
	try {
		keys = await collectGitCallbackKeys(
			[...configFiles],
			async (file, includes) => {
				const query = includes
					? ["--type=path", "--get-regexp", "^include(if[.].*)?[.]path$"]
					: ["--list", "--name-only"];
				const { stdout } = await run(
					executable,
					cwd,
					env,
					[],
					["config", "--file", file, "--no-includes", "--null", ...query],
					includes ? [1] : [],
				);
				return stdout;
			},
		);
	} catch (error) {
		throw new WorktreeError(
			"git_callback_config",
			"Could not verify Git callback configuration.",
			{ cause: error },
		);
	}
	// --name-only keeps subsection names containing newlines in a single NUL field.
	for (const directory of directories) {
		const { stdout } = await run(
			executable,
			directory,
			env,
			[],
			["config", "--list", "--name-only", "--null"],
			[],
		);
		for (const key of stdout.split("\0")) keys.push(key);
	}
	const filters = new Set<string>();
	const hooks = new Set<string>();
	for (const key of keys) {
		const match = /^(filter|hook)\.(.+)\.[a-z][a-z0-9-]*$/s.exec(key);
		if (!match) continue;
		const [, section, name] = match;
		if (/[=\r\n]/.test(name))
			throw new WorktreeError(
				"git_callback_config",
				"Unsupported Git hook or filter name.",
			);
		(section === "filter" ? filters : hooks).add(name);
	}
	const overrides = [...filters].flatMap((name) => [
		"-c",
		`filter.${name}.smudge=`,
		"-c",
		`filter.${name}.clean=`,
		"-c",
		`filter.${name}.process=`,
		"-c",
		`filter.${name}.required=false`,
	]);
	// Git also supports named hooks defined in config, independently of core.hooksPath.
	for (const name of hooks) overrides.push("-c", `hook.${name}.enabled=false`);
	return { executable, env, overrides };
}

export async function runWorktreeGit(
	cwd: string,
	args: readonly string[],
	okCodes: readonly number[] = [],
	additionalConfigDirectories: readonly string[] = [],
	options: { stdin?: string; excludedDirectories?: readonly string[] } = {},
): Promise<{ stdout: string; code: number }> {
	const { executable, env, overrides } = await prepareWorktreeGit(
		cwd,
		additionalConfigDirectories,
		options.excludedDirectories ?? [],
	);
	return run(executable, cwd, env, overrides, args, okCodes, options.stdin);
}

/** Stream NUL-delimited Git listings, bounding buffered output independently of tree size. */
export async function* scanWorktreeGit(
	cwd: string,
	args: readonly string[],
	excludedDirectories: readonly string[] = [],
) {
	const { executable, env, overrides } = await prepareWorktreeGit(
		cwd,
		[],
		excludedDirectories,
	);
	const child = spawn(
		executable,
		["--no-pager", ...hardenedOptions, ...overrides, ...args],
		{
			cwd,
			env,
			windowsHide: true,
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	const done = new Promise<boolean>((resolve) => {
		child.once("error", () => resolve(false));
		child.once("close", (code) => resolve(code === 0));
	});
	try {
		let pending = "";
		for await (const chunk of child.stdout.setEncoding("utf8")) {
			const records = (pending + chunk).split("\0");
			pending = records.pop() ?? "";
			for (const record of records) {
				// Path names must round-trip through UTF-8 before copying.
				if (record && !record.includes("\uFFFD")) yield record;
			}
		}
		if (pending || !(await done)) throw new WorktreeError("git_failed");
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
}

export const isCommitSha = (value: unknown): value is string =>
	typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

export async function resolveCommit(
	cwd: string,
	ref = "HEAD",
	options?: { excludedDirectories?: readonly string[] },
): Promise<string> {
	const { stdout } = await runWorktreeGit(
		cwd,
		["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
		[],
		[],
		options,
	);
	const sha = stdout.trim();
	if (!isCommitSha(sha)) throw new WorktreeError("invalid_commit");
	return sha;
}
