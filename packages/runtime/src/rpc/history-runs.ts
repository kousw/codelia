import type { Dirent } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
	readRunLogLines,
	resolveIndexedRunLog,
	resolveStoragePaths,
	type SessionRunEntry,
} from "@codelia/storage";

/** Run-log selection for one session, shared by `session.history` and session-scoped `image.artifact.get`. */
export type SessionRunIndexReader = {
	/** Root that entry `rel_path` values are relative to. */
	readonly sessionsDir: string;
	listSessionRuns: (sessionId: string) => Promise<SessionRunEntry[]>;
};

export type RunFile = {
	path: string;
	run_id: string;
	started_at: string;
};

type RunHeader = {
	type?: string;
	run_id?: string;
	session_id?: string;
	started_at?: string;
};

const parseRunHeader = (headerLine: string): RunHeader | null => {
	try {
		const header = JSON.parse(headerLine) as RunHeader;
		if (!header || typeof header !== "object") return null;
		if (header.type !== "header") return null;
		return header;
	} catch {
		return null;
	}
};

const isMissingPathError = (error: unknown): boolean => {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
};

const readFirstLine = async (filePath: string): Promise<string | null> => {
	for await (const line of readRunLogLines(filePath)) return line;
	return null;
};

const collectRunCandidates = async (
	log: (message: string) => void,
): Promise<Array<{ path: string; mtimeMs: number }>> => {
	const paths = resolveStoragePaths();
	const sessionsDir = paths.sessionsDir;
	let yearEntries: Dirent[];
	try {
		yearEntries = (await fs.readdir(sessionsDir, {
			withFileTypes: true,
			encoding: "utf8",
		})) as Dirent[];
	} catch (error) {
		log(`session run log list error: ${String(error)}`);
		return [];
	}
	const candidates: { path: string; mtimeMs: number }[] = [];
	for (const yearEntry of yearEntries) {
		if (!yearEntry.isDirectory()) continue;
		if (!/^\d{4}$/.test(yearEntry.name)) continue;
		const yearPath = path.join(sessionsDir, yearEntry.name);
		let monthEntries: Dirent[];
		try {
			monthEntries = (await fs.readdir(yearPath, {
				withFileTypes: true,
				encoding: "utf8",
			})) as Dirent[];
		} catch (error) {
			if (!isMissingPathError(error)) {
				log(`session run log scan error (${yearPath}): ${String(error)}`);
			}
			continue;
		}
		for (const monthEntry of monthEntries) {
			if (!monthEntry.isDirectory()) continue;
			if (!/^\d{2}$/.test(monthEntry.name)) continue;
			const monthPath = path.join(yearPath, monthEntry.name);
			let dayEntries: Dirent[];
			try {
				dayEntries = (await fs.readdir(monthPath, {
					withFileTypes: true,
					encoding: "utf8",
				})) as Dirent[];
			} catch (error) {
				if (!isMissingPathError(error)) {
					log(`session run log scan error (${monthPath}): ${String(error)}`);
				}
				continue;
			}
			for (const dayEntry of dayEntries) {
				if (!dayEntry.isDirectory()) continue;
				if (!/^\d{2}$/.test(dayEntry.name)) continue;
				const dayPath = path.join(monthPath, dayEntry.name);
				let files: Dirent[];
				try {
					files = (await fs.readdir(dayPath, {
						withFileTypes: true,
						encoding: "utf8",
					})) as Dirent[];
				} catch (error) {
					if (!isMissingPathError(error)) {
						log(`session run log scan error (${dayPath}): ${String(error)}`);
					}
					continue;
				}
				for (const file of files) {
					if (!file.isFile()) continue;
					if (!/\.jsonl(?:\.gz)?$/.test(file.name)) continue;
					const filePath = path.join(dayPath, file.name);
					try {
						const stat = await fs.stat(filePath);
						candidates.push({ path: filePath, mtimeMs: stat.mtimeMs });
					} catch (error) {
						// Ignore files removed/archived concurrently; log unexpected stat errors.
						if (!isMissingPathError(error)) {
							log(`session run log stat error (${filePath}): ${String(error)}`);
						}
					}
				}
			}
		}
	}
	const plain = new Set(
		candidates
			.filter((entry) => !entry.path.endsWith(".gz"))
			.map((entry) => entry.path),
	);
	return candidates
		.filter(
			(entry) =>
				!entry.path.endsWith(".gz") || !plain.has(entry.path.slice(0, -3)),
		)
		.sort((a, b) => b.mtimeMs - a.mtimeMs);
};

const collectSessionRuns = async (
	sessionId: string,
	maxRuns: number,
	log: (message: string) => void,
): Promise<RunFile[]> => {
	const candidates = await collectRunCandidates(log);
	const runs: RunFile[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		const canonical = candidate.path.replace(/\.gz$/, "");
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		if (runs.length >= maxRuns) break;
		let headerLine: string | null = null;
		try {
			headerLine = await readFirstLine(candidate.path);
		} catch (error) {
			// Skip unreadable/corrupt logs so older valid runs can still fill max_runs.
			if (!isMissingPathError(error)) {
				log(
					`session run log header read error (${candidate.path}): ${String(error)}`,
				);
			}
			continue;
		}
		if (!headerLine) continue;
		const header = parseRunHeader(headerLine);
		if (!header) continue;
		if (header.session_id !== sessionId) continue;
		const runId = header.run_id ?? path.basename(canonical, ".jsonl");
		const startedAt =
			header.started_at ?? new Date(candidate.mtimeMs).toISOString();
		runs.push({
			path: candidate.path,
			run_id: runId,
			started_at: startedAt,
		});
	}
	runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
	return runs;
};

/**
 * Index-backed selection: newest indexed runs whose log (plain or `.gz`)
 * still exists and whose header is readable and names the session (as the
 * legacy selector required). Only the selected logs are opened.
 */
const collectIndexedSessionRuns = async (
	runIndex: SessionRunIndexReader,
	sessionId: string,
	maxRuns: number,
	log: (message: string) => void,
): Promise<RunFile[]> => {
	const runs: RunFile[] = [];
	for (const entry of await runIndex.listSessionRuns(sessionId)) {
		if (runs.length >= maxRuns) break;
		const resolved = resolveIndexedRunLog(runIndex.sessionsDir, entry.rel_path);
		if (!resolved) continue;
		// Unreadable (permissions, corrupt gzip) or replaced logs do not consume
		// max_runs; older logs fill their place, as with the legacy scan.
		let header: RunHeader | null = null;
		try {
			const line = await readFirstLine(resolved);
			header = line ? parseRunHeader(line) : null;
		} catch (error) {
			if (!isMissingPathError(error)) {
				log(
					`session run log header read error (${resolved}): ${String(error)}`,
				);
			}
			continue;
		}
		if (header?.session_id !== sessionId) continue;
		runs.push({
			path: resolved,
			run_id: entry.run_id,
			started_at: entry.started_at,
		});
	}
	runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
	return runs;
};
/**
 * Selects a session's run logs (oldest first, newest `maxRuns`): the state.db
 * run index when available, falling back to the legacy header scan when the
 * index is absent or fails.
 */
export const createSessionRunCollector =
	({
		runIndex,
		log,
	}: {
		runIndex?: SessionRunIndexReader;
		log: (message: string) => void;
	}) =>
	async (sessionId: string, maxRuns: number): Promise<RunFile[]> => {
		if (runIndex) {
			try {
				return await collectIndexedSessionRuns(
					runIndex,
					sessionId,
					maxRuns,
					log,
				);
			} catch (error) {
				log(`session run index error: ${String(error)}`);
			}
		}
		return collectSessionRuns(sessionId, maxRuns, log);
	};
