import {
	closeSync,
	mkdtempSync,
	openSync,
	promises as fsp,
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
export const DEFAULT_SPILL_THRESHOLD_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_RETAINED_OUTPUT_BYTES = 64 * 1024 * 1024;

const LIVE_TAIL_BUFFER_BYTES = 256 * 1024;
const ROLLING_SNAPSHOT_PART_BYTES = 512 * 1024;
const MAX_FALLBACK_CACHE_READ_BYTES = 16 * 1024 * 1024;

const utf8ByteLength = (value: string): number =>
	Buffer.byteLength(value, "utf8");

const truncateUtf8Prefix = (value: string, maxBytes: number): string => {
	if (maxBytes <= 0 || value.length === 0) return "";
	const buf = Buffer.from(value, "utf8");
	if (buf.length <= maxBytes) return value;
	let end = maxBytes;
	// Back up past any UTF-8 continuation bytes (10xxxxxx) to the lead byte.
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end -= 1;
	}
	// Verify the sequence starting at the previous lead byte fits within maxBytes.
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
	// Advance past any UTF-8 continuation bytes (10xxxxxx) so we start at a character boundary.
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

export type FinalizedStreamOutput = Readonly<{
	inlineText: string;
	truncated: boolean;
	cacheId?: string;
	totalBytes: number;
	totalLines: number;
}>;

type CollectorMode = "memory" | "spilled" | "rolling";

/**
 * Bounded-memory, non-killing output collector for one shell stream (stdout or
 * stderr). Keeps small outputs in memory, spills large outputs streamingly to a
 * private temporary file, and transitions to bounded head+tail rolling
 * retention if output exceeds `maxRetainedBytes` or disk spill fails.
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
	private headSnapshot = "";
	private headSnapshotBytes = 0;
	private spillPath: string | undefined;
	private spillFd: number | undefined;
	private spilledBytes = 0;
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
		if (this.mode === "memory") {
			return this.chunks.join("");
		}
		return this.tailQueue.read(LIVE_TAIL_BUFFER_BYTES);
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
			// Best-effort cleanup of temp spill file when switching to rolling mode.
		}
	}

	private enterRollingFromMemory(currentText: string): void {
		this.mode = "rolling";
		this.chunks = [];
		this.headSnapshot = "";
		this.headSnapshotBytes = 0;
		this.tailQueue.reset();
		this.recordHeadAndTail(currentText, utf8ByteLength(currentText));
	}

	private transitionFromMemoryToSpillOrRolling(newText: string): void {
		const combined = `${this.chunks.join("")}${newText}`;
		if (this.totalBytes > this.maxRetainedBytes) {
			this.enterRollingFromMemory(combined);
			return;
		}
		this.headSnapshot = "";
		this.headSnapshotBytes = 0;
		this.tailQueue.reset();
		this.recordHeadAndTail(combined, this.totalBytes);
		try {
			const dir = this.ensureSpillDir();
			const filePath = path.join(dir, `${this.streamName}.txt`);
			const fd = openSync(filePath, "wx", 0o600);
			this.spillPath = filePath;
			this.spillFd = fd;
			writeSync(fd, combined, undefined, "utf8");
			this.spilledBytes = this.totalBytes;
			this.mode = "spilled";
			this.chunks = [];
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
			if (this.totalBytes > this.maxRetainedBytes) {
				this.removeSpillFile();
				this.mode = "rolling";
				return;
			}
			if (this.spillFd !== undefined) {
				try {
					writeSync(this.spillFd, text, undefined, "utf8");
					this.spilledBytes += bytes;
				} catch {
					// Spill write failure degrades to rolling retention without killing child.
					this.removeSpillFile();
					this.mode = "rolling";
				}
			}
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
			this.mode === "rolling"
				? `\n...[truncated; ${this.totalBytes} bytes total, retained head+tail within ${this.maxRetainedBytes} byte cap]...\n`
				: `\n...[truncated; ${this.totalBytes} bytes total; full output saved to cache]...\n`;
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

		const totalLines = this.totalBytes === 0 ? 0 : this.totalNewlines + 1;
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
				if (this.mode === "spilled" && this.spillPath) {
					if (typeof options.outputCache.saveFile === "function") {
						const saved = await options.outputCache.saveFile({
							tool_call_id: toolCallId,
							tool_name: options.toolName,
							file_path: this.spillPath,
							byte_size: this.spilledBytes,
							line_count: totalLines,
						});
						cacheId = saved.id;
					} else if (this.spilledBytes <= MAX_FALLBACK_CACHE_READ_BYTES) {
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

export class ShellSpillDirectory {
	private dir: string | undefined;

	ensure(): string {
		if (!this.dir) {
			this.dir = mkdtempSync(path.join(os.tmpdir(), "codelia-shell-out-"));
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
