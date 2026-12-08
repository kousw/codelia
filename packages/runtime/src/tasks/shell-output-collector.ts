import {
	appendFileSync,
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	promises as fsp,
	readdirSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ToolOutputCacheStore } from "@codelia/core";

export const DEFAULT_EXCERPT_LINES = 80;
export const MAX_INLINE_OUTPUT_BYTES = 64 * 1024;
/** Stay in memory up to 4 MiB so medium build/test outputs avoid temp-file I/O. */
export const DEFAULT_SPILL_THRESHOLD_BYTES = 4 * 1024 * 1024;
/** Maximum prefix retained on disk before switching to monotonic prefix+tail capping. */
export const DEFAULT_MAX_RETAINED_OUTPUT_BYTES = 64 * 1024 * 1024;

const LIVE_TAIL_BUFFER_BYTES = 256 * 1024;
const ROLLING_SNAPSHOT_PART_BYTES = 512 * 1024;
const MAX_FALLBACK_CACHE_READ_BYTES = 16 * 1024 * 1024;
const SPILL_DIR_PREFIX = "codelia-shell-out-";

const utf8ByteLength = (value: string): number =>
	Buffer.byteLength(value, "utf8");

const truncateUtf8Prefix = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0 || value.length === 0) return "";
	const buf = Buffer.from(value, "utf8");
	if (buf.length <= maxBytes) return value;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end -= 1;
	}
	if (end > 0) {
		let lead = end - 1;
		while (lead > 0 && (buf[lead] & 0xc0) === 0x80) {
			lead -= 1;
		}
		const leadByte = buf[lead];
		const seqLen =
			(leadByte & 0x80) === 0
				? 1
				: (leadByte & 0xe0) === 0xc0
					? 2
					: (leadByte & 0xf0) === 0xe0
						? 3
						: 4;
		if (lead + seqLen > maxBytes) {
			end = lead;
		}
	}
	return buf.subarray(0, end).toString("utf8");
};

const truncateUtf8Suffix = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0 || value.length === 0) return "";
	const buf = Buffer.from(value, "utf8");
	if (buf.length <= maxBytes) return value;
	let start = buf.length - maxBytes;
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start += 1;
	}
	return buf.subarray(start).toString("utf8");
};

const excerptByLines = (value: string): string => {
	const lines = value.split(/\r?\n/);
	if (lines.length <= DEFAULT_EXCERPT_LINES * 2) return value;
	const head = lines.slice(0, DEFAULT_EXCERPT_LINES);
	const tail = lines.slice(lines.length - DEFAULT_EXCERPT_LINES);
	const omitted = lines.length - head.length - tail.length;
	return [...head, `...[${omitted} lines omitted]...`, ...tail].join("\n");
};

const excerptByBytes = (value: string, maxBytes: number): string => {
	if (utf8ByteLength(value) <= maxBytes) return value;
	const marker = "\n...[truncated by size]...\n";
	const markerBytes = utf8ByteLength(marker);
	if (maxBytes <= markerBytes + 2) {
		return truncateUtf8Prefix(value, maxBytes);
	}
	const budget = maxBytes - markerBytes;
	const headBytes = Math.floor(budget / 2);
	const tailBytes = budget - headBytes;
	return `${truncateUtf8Prefix(value, headBytes)}${marker}${truncateUtf8Suffix(value, tailBytes)}`;
};

export const needsInlineTruncation = (value: string): boolean =>
	value.split(/\r?\n/).length > DEFAULT_EXCERPT_LINES * 2 ||
	utf8ByteLength(value) > MAX_INLINE_OUTPUT_BYTES;

export const excerptText = (value: string): string =>
	excerptByBytes(excerptByLines(value), MAX_INLINE_OUTPUT_BYTES);

const countNewlines = (value: string): number => {
	let count = 0;
	for (let index = 0; index < value.length; index += 1) {
		if (value.charCodeAt(index) === 10) count += 1;
	}
	return count;
};

const countDisplayLines = (value: string): number => {
	if (value.length === 0) return 0;
	const newlines = countNewlines(value);
	return value.endsWith("\n") ? newlines : newlines + 1;
};

/** O(1) amortized rolling byte-bounded UTF-8 tail queue. */
class RollingTailQueue {
	private chunks: Array<{ text: string; bytes: number }> = [];
	private headIndex = 0;
	private totalBytes = 0;

	constructor(private readonly maxBytes: number) {}

	reset(): void {
		this.chunks = [];
		this.headIndex = 0;
		this.totalBytes = 0;
	}

	push(text: string, bytes: number): void {
		if (bytes === 0 || this.maxBytes <= 0) return;
		if (bytes >= this.maxBytes) {
			const trimmed = truncateUtf8Suffix(text, this.maxBytes);
			const trimmedBytes = utf8ByteLength(trimmed);
			this.chunks = [{ text: trimmed, bytes: trimmedBytes }];
			this.headIndex = 0;
			this.totalBytes = trimmedBytes;
			return;
		}
		this.chunks.push({ text, bytes });
		this.totalBytes += bytes;
		while (
			this.chunks.length - this.headIndex > 1 &&
			this.totalBytes - this.chunks[this.headIndex].bytes >= this.maxBytes
		) {
			this.totalBytes -= this.chunks[this.headIndex].bytes;
			this.headIndex += 1;
		}
		if (this.headIndex > 128 && this.headIndex * 2 >= this.chunks.length) {
			this.chunks = this.chunks.slice(this.headIndex);
			this.headIndex = 0;
		}
	}

	read(limitBytes = this.maxBytes): string {
		if (this.headIndex >= this.chunks.length || limitBytes <= 0) return "";
		const joined = this.chunks
			.slice(this.headIndex)
			.map((chunk) => chunk.text)
			.join("");
		return truncateUtf8Suffix(joined, Math.min(limitBytes, this.maxBytes));
	}
}

export type LiveOutputSnapshot = Readonly<{
	text: string;
	totalBytes: number;
	totalLines: number;
	omittedBytes: number;
	omittedLines: number;
}>;

export type FinalizedStreamOutput = Readonly<{
	inlineText: string;
	truncated: boolean;
	cacheId?: string;
	totalBytes: number;
	totalLines: number;
}>;

type CollectorMode = "memory" | "spilled" | "spilled-capped" | "rolling";

/**
 * Bounded-memory, non-killing output collector for one shell stream:
 * 1. `memory` (<= 4 MiB): fast in-memory capture with zero temp-file I/O.
 * 2. `spilled` (4..64 MiB): streams to a private `0600` file on the cache FS.
 * 3. `spilled-capped` (> 64 MiB): retains the full 64 MiB prefix on disk,
 *    tracks a rolling tail in memory, and appends omission marker + tail on
 *    finalize (monotonic retention — never discards the spilled prefix).
 * 4. `rolling` (disk spill error fallback): bounded in-memory head+tail.
 */
export class StreamOutputCollector {
	private readonly decoder = new StringDecoder("utf8");
	private readonly streamName: "stdout" | "stderr";
	private readonly spillThresholdBytes: number;
	private readonly maxRetainedBytes: number;
	private readonly headCapBytes: number;
	private readonly tailCapBytes: number;
	private readonly tailQueue: RollingTailQueue;
	private readonly ensureSpillDir: () => string;
	private mode: CollectorMode = "memory";
	private chunks: string[] = [];
	private totalBytes = 0;
	private totalNewlines = 0;
	private endsWithNewline = false;
	private headSnapshot = "";
	private headSnapshotBytes = 0;
	private spillPath: string | undefined;
	private spillFd: number | undefined;
	private spilledBytes = 0;
	private spilledNewlines = 0;
	private finalized = false;

	constructor(options: {
		streamName: "stdout" | "stderr";
		spillThresholdBytes?: number;
		maxRetainedBytes?: number;
		ensureSpillDir: () => string;
	}) {
		this.streamName = options.streamName;
		this.maxRetainedBytes = Math.max(
			1,
			Math.trunc(options.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_OUTPUT_BYTES),
		);
		this.spillThresholdBytes = Math.max(
			0,
			Math.min(
				Math.trunc(
					options.spillThresholdBytes ?? DEFAULT_SPILL_THRESHOLD_BYTES,
				),
				this.maxRetainedBytes,
			),
		);
		this.headCapBytes = Math.min(
			ROLLING_SNAPSHOT_PART_BYTES,
			Math.max(1, Math.floor(this.maxRetainedBytes / 2)),
		);
		this.tailCapBytes = Math.max(
			LIVE_TAIL_BUFFER_BYTES,
			Math.min(
				ROLLING_SNAPSHOT_PART_BYTES,
				Math.max(1, this.maxRetainedBytes - this.headCapBytes),
			),
		);
		this.tailQueue = new RollingTailQueue(this.tailCapBytes);
		this.ensureSpillDir = options.ensureSpillDir;
	}

	push(chunk: Buffer): void {
		if (this.finalized || chunk.length === 0) return;
		const text = this.decoder.write(chunk);
		if (text.length === 0) return;
		this.consumeText(text);
	}

	readLive(): string {
		return this.readLiveSnapshot().text;
	}

	private totalDisplayLines(): number {
		if (this.totalBytes === 0) return 0;
		return this.endsWithNewline ? this.totalNewlines : this.totalNewlines + 1;
	}

	readLiveSnapshot(): LiveOutputSnapshot {
		const totalLines = this.totalDisplayLines();
		if (this.mode === "memory") {
			return {
				text: this.chunks.join(""),
				totalBytes: this.totalBytes,
				totalLines,
				omittedBytes: 0,
				omittedLines: 0,
			};
		}
		const text = this.tailQueue.read(LIVE_TAIL_BUFFER_BYTES);
		const textBytes = utf8ByteLength(text);
		const omittedBytes = Math.max(0, this.totalBytes - textBytes);
		if (omittedBytes === 0) {
			return {
				text,
				totalBytes: this.totalBytes,
				totalLines,
				omittedBytes: 0,
				omittedLines: 0,
			};
		}
		const textLines = countDisplayLines(text);
		return {
			text,
			totalBytes: this.totalBytes,
			totalLines,
			omittedBytes,
			omittedLines: Math.max(0, totalLines - textLines),
		};
	}

	private recordHeadAndTail(text: string, bytes: number): void {
		if (this.headSnapshotBytes < this.headCapBytes) {
			const remaining = this.headCapBytes - this.headSnapshotBytes;
			const piece =
				bytes <= remaining ? text : truncateUtf8Prefix(text, remaining);
			this.headSnapshot += piece;
			this.headSnapshotBytes += utf8ByteLength(piece);
		}
		this.tailQueue.push(text, bytes);
	}

	private closeSpillFd(): void {
		if (this.spillFd === undefined) return;
		const fd = this.spillFd;
		this.spillFd = undefined;
		try {
			closeSync(fd);
		} catch {
			// Best-effort descriptor close during spill teardown.
		}
	}

	private removeSpillFile(): void {
		this.closeSpillFd();
		if (!this.spillPath) return;
		const filePath = this.spillPath;
		this.spillPath = undefined;
		try {
			unlinkSync(filePath);
		} catch {
			// Best-effort cleanup of temp spill file when tearing down.
		}
	}

	private writeSpillPrefix(text: string, bytes: number): void {
		if (this.spillFd === undefined) return;
		const remaining = this.maxRetainedBytes - this.spilledBytes;
		if (remaining <= 0) {
			this.closeSpillFd();
			this.mode = "spilled-capped";
			return;
		}
		const toWrite =
			bytes <= remaining ? text : truncateUtf8Prefix(text, remaining);
		const writtenBytes = utf8ByteLength(toWrite);
		try {
			if (writtenBytes > 0) {
				writeSync(this.spillFd, toWrite, undefined, "utf8");
				this.spilledBytes += writtenBytes;
				this.spilledNewlines += countNewlines(toWrite);
			}
			if (bytes > remaining || this.spilledBytes >= this.maxRetainedBytes) {
				this.closeSpillFd();
				this.mode = "spilled-capped";
			}
		} catch {
			// Disk spill write failure degrades cleanly to in-memory rolling retention.
			this.removeSpillFile();
			this.mode = "rolling";
		}
	}

	private transitionFromMemoryToSpillOrRolling(newText: string): void {
		const combined = `${this.chunks.join("")}${newText}`;
		const combinedBytes = this.totalBytes;
		this.headSnapshot = "";
		this.headSnapshotBytes = 0;
		this.tailQueue.reset();
		this.recordHeadAndTail(combined, combinedBytes);
		try {
			const dir = this.ensureSpillDir();
			const filePath = path.join(dir, `${this.streamName}.partial`);
			const fd = openSync(filePath, "wx", 0o600);
			this.spillPath = filePath;
			this.spillFd = fd;
			this.spilledBytes = 0;
			this.spilledNewlines = 0;
			this.mode = "spilled";
			this.chunks = [];
			this.writeSpillPrefix(combined, combinedBytes);
		} catch {
			// Disk spill unavailable (e.g. ENOSPC/permissions); degrade cleanly to
			// bounded in-memory rolling retention without killing the child process.
			this.removeSpillFile();
			this.mode = "rolling";
			this.chunks = [];
		}
	}

	private consumeText(text: string): void {
		const bytes = utf8ByteLength(text);
		this.totalBytes += bytes;
		this.totalNewlines += countNewlines(text);
		if (text.length > 0) {
			this.endsWithNewline = text.charCodeAt(text.length - 1) === 10;
		}

		if (this.mode === "memory") {
			if (this.totalBytes <= this.spillThresholdBytes) {
				this.chunks.push(text);
				return;
			}
			this.transitionFromMemoryToSpillOrRolling(text);
			return;
		}

		this.recordHeadAndTail(text, bytes);
		if (this.mode === "spilled") {
			this.writeSpillPrefix(text, bytes);
		}
	}

	private buildSpilledOrRollingInlineExcerpt(): string {
		const tailLimit =
			this.mode === "rolling"
				? Math.min(
						this.tailCapBytes,
						Math.max(1, this.maxRetainedBytes - this.headSnapshotBytes),
					)
				: this.tailCapBytes;
		const tailSource = this.tailQueue.read(tailLimit);
		const headLines = this.headSnapshot
			.split(/\r?\n/)
			.slice(0, DEFAULT_EXCERPT_LINES);
		const tailLines = tailSource.split(/\r?\n/).slice(-DEFAULT_EXCERPT_LINES);
		const headPart = headLines.join("\n");
		const tailPart = tailLines.join("\n");
		const marker =
			this.mode === "spilled"
				? `\n...[truncated; ${this.totalBytes} bytes total; full output saved to cache]...\n`
				: `\n...[truncated; ${this.totalBytes} bytes total, retained prefix+tail within ${this.maxRetainedBytes} byte spill cap]...\n`;
		const markerBytes = utf8ByteLength(marker);
		const budget = Math.max(0, MAX_INLINE_OUTPUT_BYTES - markerBytes);
		const headBudget = Math.floor(budget / 2);
		const tailBudget = budget - headBudget;
		return `${truncateUtf8Prefix(headPart, headBudget)}${marker}${truncateUtf8Suffix(tailPart, tailBudget)}`;
	}

	private buildRollingCacheSnapshot(): string {
		const tailLimit = Math.min(
			ROLLING_SNAPSHOT_PART_BYTES,
			Math.max(1, this.maxRetainedBytes - this.headSnapshotBytes),
		);
		const retainedTail = this.tailQueue.read(tailLimit);
		const retainedTailBytes = utf8ByteLength(retainedTail);
		const omittedBytes = Math.max(
			0,
			this.totalBytes - this.headSnapshotBytes - retainedTailBytes,
		);
		if (omittedBytes <= 0) {
			return `${this.headSnapshot}${retainedTail}`;
		}
		return `${this.headSnapshot}\n...[output exceeded retained cap of ${this.maxRetainedBytes} bytes; ${omittedBytes} bytes omitted from middle of ${this.totalBytes} bytes total]...\n${retainedTail}`;
	}

	/**
	 * When a spilled stream exceeded `maxRetainedBytes`, append the omission
	 * marker and rolling tail to the retained prefix file so cache retention is
	 * monotonic (first 64 MiB + omission note + last 512 KiB).
	 */
	private appendCappedTailToSpillFile(): { bytes: number; lines: number } {
		const cappedTailLimit = Math.min(
			ROLLING_SNAPSHOT_PART_BYTES,
			Math.max(1, Math.floor(this.maxRetainedBytes / 4)),
		);
		const retainedTail = this.tailQueue.read(cappedTailLimit);
		const retainedTailBytes = utf8ByteLength(retainedTail);
		const omittedBytes = Math.max(
			0,
			this.totalBytes - this.spilledBytes - retainedTailBytes,
		);
		const suffix =
			omittedBytes > 0
				? `\n...[output exceeded retained cap of ${this.maxRetainedBytes} bytes; ${omittedBytes} bytes omitted from middle of ${this.totalBytes} bytes total]...\n${retainedTail}`
				: retainedTailBytes > 0 && this.totalBytes > this.spilledBytes
					? truncateUtf8Suffix(
							retainedTail,
							this.totalBytes - this.spilledBytes,
						)
					: "";
		if (suffix.length > 0 && this.spillPath) {
			appendFileSync(this.spillPath, suffix, "utf8");
			const suffixBytes = utf8ByteLength(suffix);
			const suffixNewlines = countNewlines(suffix);
			this.spilledBytes += suffixBytes;
			this.spilledNewlines += suffixNewlines;
		}
		return {
			bytes: this.spilledBytes,
			lines: this.spilledBytes === 0 ? 0 : this.spilledNewlines + 1,
		};
	}

	async finalize(options: {
		taskId: string;
		toolName: string;
		outputCache: ToolOutputCacheStore;
	}): Promise<FinalizedStreamOutput> {
		if (!this.finalized) {
			this.finalized = true;
			const trailing = this.decoder.end();
			if (trailing.length > 0) {
				this.consumeText(trailing);
			}
			this.closeSpillFd();
		}

		const totalLines = this.totalDisplayLines();
		const toolCallId = `${options.taskId}_${this.streamName}`;

		if (this.mode === "memory") {
			const raw = this.chunks.join("");
			const truncated = needsInlineTruncation(raw);
			const inlineText = truncated ? excerptText(raw) : raw;
			let cacheId: string | undefined;
			if (truncated && raw.length > 0) {
				try {
					const saved = await options.outputCache.save({
						tool_call_id: toolCallId,
						tool_name: options.toolName,
						content: raw,
					});
					cacheId = saved.id;
				} catch {
					// Cache save failure falls back to inline excerpt without failing task.
				}
			}
			return {
				inlineText,
				truncated,
				...(cacheId ? { cacheId } : {}),
				totalBytes: this.totalBytes,
				totalLines,
			};
		}

		const inlineText = this.buildSpilledOrRollingInlineExcerpt();
		let cacheId: string | undefined;
		if (this.totalBytes > 0) {
			try {
				if (
					(this.mode === "spilled" || this.mode === "spilled-capped") &&
					this.spillPath
				) {
					const finalStats =
						this.mode === "spilled-capped"
							? this.appendCappedTailToSpillFile()
							: { bytes: this.spilledBytes, lines: totalLines };
					if (typeof options.outputCache.saveFile === "function") {
						const saved = await options.outputCache.saveFile({
							tool_call_id: toolCallId,
							tool_name: options.toolName,
							file_path: this.spillPath,
							byte_size: finalStats.bytes,
							line_count: finalStats.lines,
						});
						cacheId = saved.id;
					} else if (finalStats.bytes <= MAX_FALLBACK_CACHE_READ_BYTES) {
						const content = await fsp.readFile(this.spillPath, "utf8");
						const saved = await options.outputCache.save({
							tool_call_id: toolCallId,
							tool_name: options.toolName,
							content,
						});
						cacheId = saved.id;
					} else {
						const saved = await options.outputCache.save({
							tool_call_id: toolCallId,
							tool_name: options.toolName,
							content: this.buildRollingCacheSnapshot(),
						});
						cacheId = saved.id;
					}
				} else {
					const saved = await options.outputCache.save({
						tool_call_id: toolCallId,
						tool_name: options.toolName,
						content: this.buildRollingCacheSnapshot(),
					});
					cacheId = saved.id;
				}
			} catch {
				// Cache save failure falls back to inline excerpt without failing task.
			}
		}

		return {
			inlineText,
			truncated: true,
			...(cacheId ? { cacheId } : {}),
			totalBytes: this.totalBytes,
			totalLines,
		};
	}

	cleanup(): void {
		this.removeSpillFile();
	}
}

const sweptParents = new Set<string>();

const isProcessAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/**
 * Best-effort startup sweep of orphaned spill directories left behind by a
 * crashed runtime process (`SIGKILL` / power loss) under the same spill root.
 */
export const sweepOrphanedSpillDirectories = (parentDir: string): void => {
	try {
		const entries = readdirSync(parentDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isDirectory() || !entry.name.startsWith(SPILL_DIR_PREFIX)) {
				continue;
			}
			const match = /^codelia-shell-out-(\d+)-/u.exec(entry.name);
			if (!match) continue;
			const pid = Number(match[1]);
			if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
			if (isProcessAlive(pid)) continue;
			try {
				rmSync(path.join(parentDir, entry.name), {
					recursive: true,
					force: true,
				});
			} catch {
				// Best-effort orphan spill directory removal.
			}
		}
	} catch {
		// Parent directory may not exist yet or be unreadable; safe to skip sweep.
	}
};

export class ShellSpillDirectory {
	private dir: string | undefined;

	constructor(private readonly preferredParentDir?: string) {}

	ensure(): string {
		if (!this.dir) {
			const parentDir = this.preferredParentDir ?? os.tmpdir();
			if (this.preferredParentDir) {
				mkdirSync(parentDir, { recursive: true, mode: 0o700 });
				if (!sweptParents.has(parentDir)) {
					sweptParents.add(parentDir);
					sweepOrphanedSpillDirectories(parentDir);
				}
			}
			this.dir = mkdtempSync(
				path.join(parentDir, `${SPILL_DIR_PREFIX}${process.pid}-`),
			);
		}
		return this.dir;
	}

	cleanup(): void {
		if (!this.dir) return;
		const target = this.dir;
		this.dir = undefined;
		try {
			rmSync(target, { recursive: true, force: true });
		} catch {
			// Only this task's private temp spill directory is cleaned up here.
		}
	}
}
