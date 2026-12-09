import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ImageArtifactRef } from "@codelia/shared-types";
import { ImageArtifactStore, ImageModelViewUnavailableError } from "../src";
import { resolveTrustedHelperBinary } from "../src/helper-binary";
import { prepareModelView } from "../src/image-model-view";
import { fixturePng } from "./fixtures/png";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});
const fixture = async (transparent = false) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "codelia-model-view-"));
	roots.push(root);
	let seed = 17;
	let first = true;
	const bytes = fixturePng(512, 512, (pixels, i) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		pixels[i] = seed & 255;
		pixels[i + 1] = (seed >>> 8) & 255;
		pixels[i + 2] = (seed >>> 16) & 255;
		pixels[i + 3] = transparent && first ? 0 : 255;
		first = false;
	});
	const store = new ImageArtifactStore(root);
	const metadata = await store.save(bytes, {
		provider: "fixture",
		requested_model: "fixture",
		endpoint: "fixture",
		parent_artifact_ids: [],
	});
	return {
		store,
		metadata,
		bytes,
		artifactDir: path.join(root, metadata.artifact_id),
	};
};

const baselineJpegFrame = (jpeg: Buffer): Buffer => {
	for (let offset = 2; offset + 4 <= jpeg.length; ) {
		if (jpeg[offset] !== 0xff || jpeg[offset + 1] === 0xda) break;
		const length = jpeg.readUInt16BE(offset + 2);
		if (length < 2 || offset + 2 + length > jpeg.length) break;
		if (jpeg[offset + 1] === 0xc0)
			return jpeg.subarray(offset + 4, offset + 2 + length);
		offset += 2 + length;
	}
	throw new Error("Expected a baseline JPEG frame");
};

test("an eligible generated image reports an unavailable helper", async () => {
	const { store, metadata, bytes } = await fixture();
	await expect(
		prepareModelView(
			path.join(store.root, metadata.artifact_id),
			metadata,
			bytes,
			() => undefined,
		),
	).rejects.toBeInstanceOf(ImageModelViewUnavailableError);
});

test("an image helper that cannot spawn reports typed unavailability", async () => {
	const { artifactDir, metadata, bytes } = await fixture();
	const file = path.join(artifactDir, "missing-helper");
	const convert = () =>
		prepareModelView(artifactDir, metadata, bytes, () => ({
			file,
			identity: "fixture",
		}));
	await expect(convert()).rejects.toBeInstanceOf(
		ImageModelViewUnavailableError,
	);
	if (process.platform !== "win32") {
		await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
		await expect(convert()).rejects.toBeInstanceOf(
			ImageModelViewUnavailableError,
		);
	}
});

test.skipIf(process.platform === "win32").each([1, 2])(
	"a started image helper can fail conversion or decline it (exit %i)",
	async (code) => {
		const { artifactDir, metadata, bytes } = await fixture();
		const file = path.join(artifactDir, "fixture-helper");
		await writeFile(file, `#!/bin/sh\n/bin/cat >/dev/null\nexit ${code}\n`, {
			mode: 0o700,
		});
		const result = prepareModelView(artifactDir, metadata, bytes, () => ({
			file,
			identity: "fixture",
		}));
		if (code === 2) expect(await result).toBeUndefined();
		else
			await expect(result).rejects.toThrow(
				"Image model view helper exited with 1",
			);
	},
);

test.skipIf(process.platform === "win32")(
	"a timed-out helper is killed even when it ignores SIGTERM",
	async () => {
		const { artifactDir, metadata, bytes } = await fixture();
		const file = path.join(artifactDir, "fixture-helper");
		const pidFile = `${file}.pid`;
		await writeFile(
			file,
			'#!/bin/sh\ntrap "" TERM\nprintf "%s" "$$" > "$0.pid"\nexec /bin/sleep 30\n',
			{ mode: 0o700 },
		);
		await expect(
			prepareModelView(
				artifactDir,
				metadata,
				bytes,
				() => ({
					file,
					identity: "fixture",
				}),
				1_000,
			),
		).rejects.toThrow("Image model view helper timed out");
		const pid = Number(await readFile(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid, 0)).toThrow();
	},
	20_000,
);

test("image conversion does not launch the helper from the active workspace", async () => {
	const { store, metadata } = await fixture();
	const helper = resolveTrustedHelperBinary();
	if (!helper) throw new Error("Expected the built helper");
	const workspace = path.resolve(import.meta.dir, "../../..");
	expect(path.relative(workspace, helper.file)).toStartWith(
		`crates${path.sep}`,
	);
	const localStore = new ImageArtifactStore(store.root, undefined, {
		writableRoots: [workspace],
	});
	await expect(
		localStore.modelReference(metadata.artifact_id),
	).rejects.toBeInstanceOf(ImageModelViewUnavailableError);
	expect(await localStore.modelReference(metadata.artifact_id, true)).toEqual(
		await store.modelReference(metadata.artifact_id, true),
	);
});

test("new model views reduce transfer bytes while old references and originals survive unchanged", async () => {
	const { store, metadata, bytes } = await fixture();
	const originalMetadata = await readFile(
		path.join(store.root, metadata.artifact_id, "metadata.json"),
	);
	const oldInput = await store.resolve(metadata);
	const [ref, concurrent] = await Promise.all([
		store.modelReference(metadata.artifact_id),
		store.modelReference(metadata.artifact_id),
	]);
	expect(ref).toEqual(concurrent);
	expect(ref.model_view?.media_type).toBe("image/jpeg");
	expect(ref.model_view?.byte_size).toBeLessThan(bytes.length);
	const input = await store.resolve(ref);
	expect(input.image_url.media_type).toBe("image/jpeg");
	expect(await store.resolve(metadata)).toEqual(oldInput);
	expect((await store.read(metadata.artifact_id)).bytes).toEqual(bytes);
	expect(
		await readFile(
			path.join(store.root, metadata.artifact_id, "metadata.json"),
		),
	).toEqual(originalMetadata);
	const persisted: ImageArtifactRef = JSON.parse(JSON.stringify(ref));
	const reopened = new ImageArtifactStore(store.root);
	expect(await reopened.resolve(persisted)).toEqual(input);
	expect(await reopened.modelReference(metadata.artifact_id)).toEqual(ref);
	expect(
		await reopened.resolve(
			await reopened.modelReference(metadata.artifact_id, true),
		),
	).toEqual(oldInput);
	const jpeg = Buffer.from(input.image_url.url.split(",")[1] ?? "", "base64");
	const frame = baselineJpegFrame(jpeg);
	expect(frame.readUInt16BE(1)).toBe(512);
	expect(frame.readUInt16BE(3)).toBe(512);
	expect(frame[5]).toBe(3);
	expect([frame[7], frame[10], frame[13]]).toEqual([0x11, 0x11, 0x11]);
});

test("attachments and transparent generated images retain exact original input", async () => {
	const opaque = await fixture();
	const attached = await opaque.store.saveAttachment(opaque.bytes, "image/png");
	expect(
		(await opaque.store.modelReference(attached.artifact_id)).model_view,
	).toBeUndefined();
	const transparent = await fixture(true);
	const ref = await transparent.store.modelReference(
		transparent.metadata.artifact_id,
	);
	expect(ref.model_view).toBeUndefined();
	expect((await transparent.store.resolve(ref)).image_url.url).toBe(
		`data:image/png;base64,${transparent.bytes.toString("base64")}`,
	);
});

test("missing, corrupt, symlinked or mismatched admitted views never rebuild or fall back", async () => {
	const { store, metadata } = await fixture();
	const ref = await store.modelReference(metadata.artifact_id);
	const view = ref.model_view;
	if (!view) throw Error("expected JPEG view");
	await expect(
		store.resolve({ ...ref, model_view: { ...view, sha256: "0".repeat(64) } }),
	).rejects.toThrow("mismatch");
	await expect(
		store.resolve({
			...ref,
			model_view: { ...view, version: "../../escape" },
		} as unknown as ImageArtifactRef),
	).rejects.toThrow("Invalid");
	await expect(
		store.resolve({ ...ref, model_view: null } as unknown as ImageArtifactRef),
	).rejects.toThrow("Invalid");
	const file = path.join(store.root, ref.artifact_id, view.version, "view.jpg");
	await writeFile(file, "corrupt");
	await expect(store.resolve(ref)).rejects.toThrow();
	await rm(file);
	await expect(store.resolve(ref)).rejects.toThrow();
	await symlink(path.join(store.root, ref.artifact_id, "original.png"), file);
	await expect(store.resolve(ref)).rejects.toThrow();
	expect((await store.resolve(metadata)).image_url.media_type).toBe(
		"image/png",
	);
});
