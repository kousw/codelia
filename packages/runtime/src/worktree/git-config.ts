import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import path from "node:path";

export const resolveGitPath = (directory: string, target: string): string =>
	path.isAbsolute(target) ? target : `${directory}${path.sep}${target}`;

export function readGitMetadata(
	file: string,
	limit: number,
): string | undefined {
	const info = lstatSync(file, { throwIfNoEntry: false });
	if (!info?.isFile() || info.size > limit) return undefined;
	const descriptor = openSync(
		file,
		constants.O_RDONLY |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0),
	);
	try {
		const opened = fstatSync(descriptor);
		if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino)
			return;
		const data = Buffer.alloc(info.size + 1);
		let offset = 0;
		while (offset < data.length) {
			const count = readSync(
				descriptor,
				data,
				offset,
				data.length - offset,
				null,
			);
			if (!count) return data.toString("utf8", 0, offset);
			offset += count;
		}
	} finally {
		closeSync(descriptor);
	}
}

/** Includes and syntax we cannot assess locally convey no permissive authority. */
export function hasStandardGitConfig(
	file: string,
	gitDir: string,
	workspace: string,
	shared = false,
): boolean {
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return true;
	const contents = readGitMetadata(file, 256 * 1024);
	if (contents === undefined) return false;
	let sectionName = "";
	let worktreeOverride = false;
	let worktreeConfigEnabled = false;
	for (const raw of contents.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || /^[#;]/.test(line)) continue;
		if (line.endsWith("\\") || line.includes("\0")) return false;
		if (line.startsWith("[")) {
			const section =
				/^\[([a-z0-9-]+)(?:\.[^\]]+|\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(?:[#;].*)?$/i.exec(
					line,
				);
			if (!section || /^include(?:if)?$/i.test(section[1])) return false;
			sectionName = section[1].toLowerCase();
			continue;
		}
		if (sectionName !== "core" && sectionName !== "extensions") continue;
		const entry = /^([a-z][a-z0-9-]*)\s*(?:=\s*(.*))?$/i.exec(line);
		if (!entry) return false;
		const key = entry[1].toLowerCase();
		const value = entry[2]
			?.split(/\s*[#;]/, 1)[0]
			.trim()
			.replace(/^"(.*)"$/, "$1");
		if (sectionName === "extensions") {
			if (key === "worktreeconfig" && !/^(false|no|off|0)$/i.test(value ?? ""))
				worktreeConfigEnabled = true;
			continue;
		}
		if (key === "bare" && !/^(false|no|off|0)$/i.test(value ?? ""))
			return false;
		if (key === "worktree") {
			const target =
				value && !/["\\]/.test(value) && resolveGitPath(gitDir, value);
			if (!target) return false;
			try {
				if (realpathSync(target) !== workspace) return false;
			} catch {
				return false;
			}
			worktreeOverride = true;
		}
	}
	// With the extension enabled, a shared core.worktree also redirects linked checkouts.
	return !(shared && worktreeConfigEnabled && worktreeOverride);
}

export function hasStandardPrimaryGitConfig(
	commonDir: string,
	parent: string,
): boolean {
	return (
		hasStandardGitConfig(
			path.join(commonDir, "config"),
			commonDir,
			parent,
			true,
		) &&
		hasStandardGitConfig(
			path.join(commonDir, "config.worktree"),
			commonDir,
			parent,
		)
	);
}

/** A nonstandard repository can identify a primary checkout for restrictions. */
export function readCoreWorktree(commonDir: string): string | undefined {
	const config = readGitMetadata(path.join(commonDir, "config"), 256 * 1024);
	let core = false;
	let worktree: string | undefined;
	for (const raw of config?.split(/\r?\n/) ?? []) {
		const line = raw.trim();
		if (line.startsWith("[")) core = /^\[core\]\s*(?:[#;].*)?$/i.test(line);
		if (!core) continue;
		const entry =
			/^worktree\s*=\s*(?:"([^"\\]+)"|([^#;"\\]+?))\s*(?:[#;].*)?$/i.exec(line);
		const value = entry?.[1] ?? entry?.[2];
		if (value) worktree = value;
	}
	if (!worktree) return;
	try {
		return realpathSync(resolveGitPath(commonDir, worktree));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return path.resolve(commonDir, worktree);
	}
}

/** Read config includes without evaluating their condition against the current checkout. */
export async function collectGitCallbackKeys(
	files: readonly string[],
	read: (file: string, includes: boolean) => Promise<string>,
): Promise<string[]> {
	const visited = new Set<string>();
	const keys: string[] = [];
	const visit = async (file: string): Promise<void> => {
		if (visited.has(file)) return;
		const info = statSync(file, { throwIfNoEntry: false });
		if (!info) return;
		if (!info.isFile() || info.size > 256 * 1024 || visited.size >= 128)
			throw new Error("git_callback_config");
		visited.add(file);
		for (const key of (await read(file, false)).split("\0")) keys.push(key);
		for (const include of (await read(file, true))
			.split("\0")
			.filter(Boolean)) {
			const fields = include.split("\n");
			if (fields.length !== 2 || !fields[1])
				throw new Error("git_callback_config");
			// Git has already expanded home and installation-prefix paths via --type=path.
			await visit(path.resolve(path.dirname(file), fields[1]));
		}
	};
	for (const file of files) await visit(file);
	return keys;
}
