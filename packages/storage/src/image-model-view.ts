import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
	type ImageArtifactMetadata,
	type ImageModelView,
	isImageModelView,
} from "@codelia/shared-types";
import { imageSize } from "image-size";
import { resolveTrustedHelperBinary } from "./helper-binary";
import { imageHash, readImageFileBounded } from "./image-files";

const VERSION = "jpeg-q90-444-v1";
const MAX_VIEW_BYTES = 128 * 1024 * 1024;
const VIEW_TIMEOUT_MS = 30_000;
const directory = (root: string) => path.join(root, VERSION);
const errorCode = (error: unknown): unknown =>
	error && typeof error === "object" && "code" in error
		? error.code
		: undefined;

export class ImageModelViewUnavailableError extends Error {
	constructor(cause?: unknown) {
		super(
			"A trusted codelia-helper binary is required to prepare an image model view",
			{ cause },
		);
		this.name = "ImageModelViewUnavailableError";
	}
}

function convertImage(
	file: string,
	bytes: Buffer,
	timeoutMs = VIEW_TIMEOUT_MS,
): Promise<Buffer | undefined> {
	return new Promise((resolve, reject) => {
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(file, ["image-model-view"], {
				env: {},
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			reject(new ImageModelViewUnavailableError(error));
			return;
		}
		const chunks: Buffer[] = [];
		let length = 0;
		let failure: Error | undefined;
		const stop = (error: Error) => {
			if (failure) return;
			failure = error;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(
			() => stop(new Error("Image model view helper timed out")),
			timeoutMs,
		);
		child.stderr.resume();
		child.stdout.on("data", (chunk: Buffer) => {
			if (failure) return;
			length += chunk.length;
			if (length > MAX_VIEW_BYTES) {
				stop(new Error("Image model view helper exceeded the output limit"));
				return;
			}
			chunks.push(chunk);
		});
		child.once("error", (error) => {
			if (child.pid === undefined)
				failure = new ImageModelViewUnavailableError(error);
			else failure ??= error;
		});
		child.stdin.on("error", (error: NodeJS.ErrnoException) => {
			// A helper that exits early can close its input before the write ends.
			if (error.code !== "EPIPE") stop(error);
		});
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			if (failure) reject(failure);
			else if (code === 0) resolve(Buffer.concat(chunks, length));
			else if (code === 2) resolve(undefined);
			else
				reject(
					new Error(`Image model view helper exited with ${signal ?? code}`),
				);
		});
		child.stdin.end(bytes);
	});
}

/** Reads only persisted bytes; never rebuilds or falls back during history replay. */
export async function readModelView(
	root: string,
	original: ImageArtifactMetadata,
	expected?: ImageModelView,
): Promise<{ view: ImageModelView; bytes: Buffer }> {
	if (expected !== undefined && !isImageModelView(expected))
		throw new Error("Invalid image model view");
	const dir = directory(root);
	if (!(await lstat(dir)).isDirectory())
		throw new Error("Invalid model view directory");
	const record = JSON.parse(
		(
			await readImageFileBounded(path.join(dir, "metadata.json"), 4096)
		).toString(),
	);
	if (
		!record ||
		record.original_sha256 !== original.sha256 ||
		!isImageModelView(record.view)
	)
		throw new Error("Invalid model view metadata");
	const view: ImageModelView = record.view;
	if (
		expected &&
		(view.sha256 !== expected.sha256 || view.byte_size !== expected.byte_size)
	)
		throw new Error("Image model view reference mismatch");
	const bytes = await readImageFileBounded(
		path.join(dir, "view.jpg"),
		MAX_VIEW_BYTES,
	);
	const dims = imageSize(bytes);
	if (
		bytes[0] !== 0xff ||
		bytes[1] !== 0xd8 ||
		dims.type !== "jpg" ||
		dims.width !== original.width ||
		dims.height !== original.height ||
		bytes.length !== view.byte_size ||
		imageHash(bytes) !== view.sha256
	)
		throw new Error("Corrupt image model view");
	return { view, bytes };
}

/** Only new admissions call this. Attachments, transparency and small images stay original. */
export async function prepareModelView(
	root: string,
	original: ImageArtifactMetadata,
	bytes: Buffer,
	resolveHelper = resolveTrustedHelperBinary,
	timeoutMs = VIEW_TIMEOUT_MS,
): Promise<ImageModelView | undefined> {
	if (
		original.kind === "attachment" ||
		bytes.length < 256 * 1024 ||
		(original.media_type !== "image/png" &&
			original.media_type !== "image/jpeg")
	)
		return undefined;
	let exists = true;
	try {
		await lstat(directory(root));
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		exists = false;
	}
	if (exists) return (await readModelView(root, original)).view;
	const helper = resolveHelper();
	if (!helper) throw new ImageModelViewUnavailableError();
	const jpeg = await convertImage(helper.file, bytes, timeoutMs);
	if (jpeg === undefined) return undefined;
	if (jpeg.length >= bytes.length || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
		throw new Error("Invalid JPEG output from image model view helper");
	const dims = imageSize(jpeg);
	if (
		dims.type !== "jpg" ||
		dims.width !== original.width ||
		dims.height !== original.height
	)
		throw new Error("Unexpected JPEG dimensions from image model view helper");
	const view: ImageModelView = {
		version: VERSION,
		media_type: "image/jpeg",
		sha256: imageHash(jpeg),
		byte_size: jpeg.length,
	};
	const temporary = path.join(root, `.model-view-${randomUUID()}`);
	await mkdir(temporary, { mode: 0o700 });
	try {
		await writeFile(path.join(temporary, "view.jpg"), jpeg, {
			flag: "wx",
			mode: 0o600,
		});
		await writeFile(
			path.join(temporary, "metadata.json"),
			JSON.stringify({ original_sha256: original.sha256, view }),
			{ flag: "wx", mode: 0o600 },
		);
		try {
			await rename(temporary, directory(root));
		} catch (error) {
			if (!["EEXIST", "ENOTEMPTY"].includes(String(errorCode(error))))
				throw error;
			// Another admission won; both callers use the already persisted representation.
		}
		return (await readModelView(root, original)).view;
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
