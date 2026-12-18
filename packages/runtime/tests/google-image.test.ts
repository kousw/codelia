import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseImageGenerationConfig } from "@codelia/config";
import { ImageArtifactStore } from "@codelia/storage";
import { generateImage } from "../src/image-generation/adapter";
import { exportImageBytes } from "../src/image-generation/export";
import {
	generateGoogleImage,
	jsonStringUtf8ByteLength,
	parseGoogleImageInteraction,
} from "../src/image-generation/google";
import { describeRouteCapabilities } from "../src/image-generation/options";
import { validateImageReference } from "../src/image-generation/references";
import { resolveImageRoute } from "../src/image-generation/route";
import { referenceJpeg64, referencePng64 } from "./image-source-fixtures";

test("Google image selection accepts 4K for supported models and rejects Lite above 1K", async () => {
	const config = parseImageGenerationConfig({
		mode: "custom",
		provider: "google",
		model: "gemini-nano-banana-2.1",
		provider_options: {
			google: { image_size: "4K", aspect_ratio: "1:1", output_format: "jpeg" },
		},
	});
	const route = await resolveImageRoute(config, {
		storedKey: async () => "fixture",
		env: () => undefined,
	});
	expect(route).toMatchObject({
		provider: "google",
		model: "gemini-nano-banana-2.1",
		options: { image_size: "4K", aspect_ratio: "1:1", output_format: "jpeg" },
	});
	expect(() =>
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-3.1-flash-lite-image",
			provider_options: { google: { image_size: "2K" } },
		}),
	).toThrow();
	expect(() =>
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-3-pro-image",
			provider_options: { google: { aspect_ratio: "1:8" } },
		}),
	).toThrow();
});

test("Google final output parser preserves every PNG/JPEG and rejects incomplete or malformed images", () => {
	const png = Buffer.from("png bytes").toString("base64");
	const jpeg = Buffer.from("jpeg bytes").toString("base64");
	const raw = {
		status: "completed",
		model: "gemini-nano-banana-2.1",
		steps: [
			{
				type: "thought",
				summary: [{ type: "image", mime_type: "image/png", data: png }],
			},
			{
				type: "model_output",
				content: [
					{ type: "text", text: "two images" },
					{ type: "image", mime_type: "image/png", data: png },
					{ type: "image", mime_type: "image/jpeg", data: jpeg },
				],
			},
		],
	};
	expect(
		parseGoogleImageInteraction(raw).images.map((image) => image.media_type),
	).toEqual(["image/png", "image/jpeg"]);
	expect(() =>
		parseGoogleImageInteraction({ ...raw, status: "failed" }),
	).toThrow("did not complete");
	expect(() =>
		parseGoogleImageInteraction({
			...raw,
			steps: [
				{
					type: "model_output",
					content: [{ type: "image", mime_type: "image/webp", data: png }],
				},
			],
		}),
	).toThrow("unsupported");
});

test("returned JPEG original exports only to a matching new path", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "codelia-google-image-"));
	try {
		const jpeg = Buffer.from(referenceJpeg64, "base64");
		const store = new ImageArtifactStore(root);
		const artifact = await store.save(
			jpeg,
			{
				provider: "google",
				requested_model: "gemini-nano-banana-2.1",
				endpoint: "interactions",
				parent_artifact_ids: [],
			},
			"image/jpeg",
		);
		await expect(
			exportImageBytes(root, "wrong.png", jpeg, artifact.media_type),
		).rejects.toThrow("match");
		const output = await exportImageBytes(
			root,
			"result.jpg",
			jpeg,
			artifact.media_type,
		);
		expect(await readFile(output)).toEqual(jpeg);
		await expect(
			exportImageBytes(root, "result.jpg", jpeg, artifact.media_type),
		).rejects.toThrow("failed");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("official SDK sends stateless 4K request and returns every final image without a live API call", async () => {
	const config = parseImageGenerationConfig({
		mode: "custom",
		provider: "google",
		model: "gemini-nano-banana-2.1",
		provider_options: {
			google: { image_size: "4K", aspect_ratio: "1:1", output_format: "jpeg" },
		},
	});
	const route = await resolveImageRoute(config, {
		storedKey: async () => "fixture",
		env: () => undefined,
	});
	if (!route) throw new Error("missing route");
	let request: Record<string, unknown> | undefined;
	let called = 0;
	const result = await generateImage(
		route,
		"Make two images",
		[],
		undefined,
		async (url, init) => {
			called++;
			expect(url).toContain("generativelanguage.googleapis.com");
			request = init?.body
				? JSON.parse(await new Response(init.body).text())
				: undefined;
			return Response.json({
				id: "fixture-interaction",
				status: "completed",
				model: "gemini-nano-banana-2.1",
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "image", mime_type: "image/jpeg", data: referenceJpeg64 },
							{ type: "image", mime_type: "image/jpeg", data: referenceJpeg64 },
						],
					},
				],
			});
		},
	);
	expect(called).toBe(1);
	expect(request).toMatchObject({
		store: false,
		model: "gemini-nano-banana-2.1",
		response_format: {
			type: "image",
			image_size: "4K",
			aspect_ratio: "1:1",
			mime_type: "image/jpeg",
		},
	});
	expect(result.images).toHaveLength(2);
});

test("unsupported explicit PNG is rejected before request; default PNG response is preserved", async () => {
	expect(() =>
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-2.1",
			provider_options: { google: { output_format: "png" } },
		}),
	).toThrow();
	const config = parseImageGenerationConfig({
		mode: "custom",
		provider: "google",
		model: "gemini-nano-banana-2.1",
	});
	const route = await resolveImageRoute(config, {
		storedKey: async () => "fixture",
		env: () => undefined,
	});
	if (!route) throw new Error("missing route");
	let requestedMime: unknown;
	const result = await generateImage(
		route,
		"Draw",
		[],
		undefined,
		async (_url, init) => {
			const request = JSON.parse(await new Response(init?.body).text());
			requestedMime = request.response_format?.mime_type;
			return Response.json({
				status: "completed",
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "image", mime_type: "image/png", data: referencePng64 },
						],
					},
				],
			});
		},
	);
	expect(requestedMime).toBeUndefined();
	expect(result.media_type).toBe("image/png");
});

test("Nano Banana 3 accepts explicit PNG, 8K, extended ratios, transparent background, and hard-mask annotations in 1-based image order", async () => {
	const config = parseImageGenerationConfig({
		mode: "custom",
		provider: "google",
		model: "gemini-nano-banana-3",
		provider_options: {
			google: { image_size: "8K", aspect_ratio: "1:8", output_format: "png" },
		},
	});
	expect(() =>
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-2.1",
			provider_options: { google: { image_size: "8K" } },
		}),
	).toThrow();
	const route = await resolveImageRoute(config, {
		storedKey: async () => "fixture",
		env: () => undefined,
	});
	if (!route) throw new Error("missing route");
	const base = validateImageReference(Buffer.from(referencePng64, "base64"));
	const mask = validateImageReference(Buffer.from(referencePng64, "base64"));
	const extra = validateImageReference(Buffer.from(referenceJpeg64, "base64"));
	let request: Record<string, unknown> | undefined;
	const result = await generateImage(
		route,
		"Replace masked region using style of image 2",
		[base, extra],
		undefined,
		async (_url, init) => {
			request = JSON.parse(await new Response(init?.body).text());
			return Response.json({
				status: "completed",
				model: "gemini-nano-banana-3",
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "image", mime_type: "image/png", data: referencePng64 },
						],
					},
				],
			});
		},
		{ background: "transparent", mask },
	);
	expect(result.media_type).toBe("image/png");
	expect(request).toMatchObject({
		store: false,
		model: "gemini-nano-banana-3",
		response_format: {
			type: "image",
			image_size: "8K",
			aspect_ratio: "1:8",
			mime_type: "image/png",
			background: "transparent",
		},
		input: [
			{
				type: "image",
				mime_type: "image/png",
				data: referencePng64,
				annotations: [{ type: "image_metadata", reference_type: "base_image" }],
			},
			{
				type: "image",
				mime_type: "image/jpeg",
				data: referenceJpeg64,
			},
			{
				type: "image",
				mime_type: "image/png",
				data: referencePng64,
				annotations: [{ type: "image_metadata", reference_type: "mask" }],
			},
			{ type: "text", text: "Replace masked region using style of image 2" },
		],
	});
});

test("Nano Banana 3 transparent background implies PNG and rejects JPEG conflicts, bad masks, and unsupported Google models before request", async () => {
	const nb3Default = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const nb3Jpeg = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
			provider_options: { google: { output_format: "jpeg" } },
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const nb21 = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-2.1",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	if (!nb3Default || !nb3Jpeg || !nb21) throw new Error("missing route");
	let calls = 0;
	const neverCalled = async () => {
		calls++;
		throw new Error("must not send HTTP request");
	};
	const pngRef = validateImageReference(Buffer.from(referencePng64, "base64"));
	const jpegRef = validateImageReference(
		Buffer.from(referenceJpeg64, "base64"),
	);
	const differentSizePngBytes = Buffer.from(referencePng64, "base64");
	differentSizePngBytes.writeUInt32BE(3, 16);
	const differentSizePng = validateImageReference(differentSizePngBytes);

	await expect(
		generateImage(nb3Jpeg, "sticker", [], undefined, neverCalled, {
			background: "transparent",
		}),
	).rejects.toThrow("JPEG");
	await expect(
		generateImage(nb21, "sticker", [], undefined, neverCalled, {
			background: "transparent",
		}),
	).rejects.toThrow("does not support the background option");
	await expect(
		generateImage(nb21, "edit", [pngRef], undefined, neverCalled, {
			mask: pngRef,
		}),
	).rejects.toThrow("does not support mask editing");
	await expect(
		generateImage(nb3Default, "edit", [], undefined, neverCalled, {
			mask: pngRef,
		}),
	).rejects.toThrow("at least one base image");
	await expect(
		generateImage(nb3Default, "edit", [pngRef], undefined, neverCalled, {
			mask: jpegRef,
		}),
	).rejects.toThrow("lossless PNG");
	await expect(
		generateImage(nb3Default, "edit", [pngRef], undefined, neverCalled, {
			mask: differentSizePng,
		}),
	).rejects.toThrow("dimensions");
	expect(calls).toBe(0);

	let sentFormat: unknown;
	await expect(
		generateImage(
			nb3Default,
			"sticker",
			[],
			undefined,
			async (_url, init) => {
				sentFormat = JSON.parse(
					await new Response(init?.body).text(),
				).response_format;
				return Response.json({
					status: "completed",
					steps: [
						{
							type: "model_output",
							content: [
								{
									type: "image",
									mime_type: "image/jpeg",
									data: referenceJpeg64,
								},
							],
						},
					],
				});
			},
			{ background: "transparent" },
		),
	).rejects.toThrow("different from the requested format");
	expect(sentFormat).toMatchObject({
		type: "image",
		mime_type: "image/png",
		background: "transparent",
	});
});

test("Google output parser allows up to 8 layers and rejects 9", () => {
	const make = (count: number) => ({
		status: "completed",
		model: "gemini-nano-banana-3",
		steps: [
			{
				type: "model_output",
				content: Array.from({ length: count }, () => ({
					type: "image",
					mime_type: "image/png",
					data: referencePng64,
				})),
			},
		],
	});
	expect(parseGoogleImageInteraction(make(6)).images).toHaveLength(6);
	expect(parseGoogleImageInteraction(make(8)).images).toHaveLength(8);
	expect(() => parseGoogleImageInteraction(make(9))).toThrow("too many");
});

test("Google hard mask honors EXIF orientation, enforces 14-image total cap including mask, and honors timeout even with caller signal", async () => {
	const route = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	if (!route) throw new Error("missing route");

	// Build a 3x2 stored JPEG with EXIF Orientation=6 (displayed 2x3).
	const rawJpeg = Buffer.from(referenceJpeg64, "base64");
	const sof0 = rawJpeg.indexOf(Buffer.from([0xff, 0xc0]));
	if (sof0 < 0) throw new Error("missing SOF0 marker");
	rawJpeg.writeUInt16BE(2, sof0 + 5); // height = 2
	rawJpeg.writeUInt16BE(3, sof0 + 7); // width = 3
	const exifApp1 = Buffer.from([
		0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d,
		0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	]);
	const rotatedBaseBytes = Buffer.concat([
		rawJpeg.subarray(0, 2),
		exifApp1,
		rawJpeg.subarray(2),
	]);
	const rotatedBase = validateImageReference(rotatedBaseBytes);
	const portraitMaskBytes = Buffer.from(referencePng64, "base64");
	portraitMaskBytes.writeUInt32BE(2, 16); // width = 2
	portraitMaskBytes.writeUInt32BE(3, 20); // height = 3
	const portraitMask = validateImageReference(portraitMaskBytes);
	const landscapeMaskBytes = Buffer.from(referencePng64, "base64");
	landscapeMaskBytes.writeUInt32BE(3, 16); // width = 3
	landscapeMaskBytes.writeUInt32BE(2, 20); // height = 2
	const landscapeMask = validateImageReference(landscapeMaskBytes);

	let calls = 0;
	const ok = await generateImage(
		route,
		"edit rotated photo",
		[rotatedBase],
		undefined,
		async () => {
			calls++;
			return Response.json({
				status: "completed",
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "image", mime_type: "image/png", data: referencePng64 },
						],
					},
				],
			});
		},
		{ mask: portraitMask },
	);
	expect(ok.media_type).toBe("image/png");
	expect(calls).toBe(1);

	await expect(
		generateImage(
			route,
			"wrong mask orientation",
			[rotatedBase],
			undefined,
			async () => {
				calls++;
				throw new Error("must not send");
			},
			{ mask: landscapeMask },
		),
	).rejects.toThrow("dimensions");

	// 14 base/reference images + 1 mask = 15 > 14 must fail before request.
	const pngRef = validateImageReference(Buffer.from(referencePng64, "base64"));
	await expect(
		generateImage(
			route,
			"too many with mask",
			Array.from({ length: 14 }, () => pngRef),
			undefined,
			async () => {
				calls++;
				throw new Error("must not send");
			},
			{ mask: pngRef },
		),
	).rejects.toThrow("including mask");
	expect(calls).toBe(1);

	// Timeout must still fire when caller passes a live AbortSignal.
	const caller = new AbortController();
	let observedSignalAborted = false;
	await expect(
		generateImage(
			route,
			"slow layer decomposition",
			[],
			caller.signal,
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						observedSignalAborted = true;
						reject(new DOMException("aborted", "AbortError"));
					});
				}),
			{ timeoutMs: 25 },
		),
	).rejects.toThrow("timed out");
	expect(observedSignalAborted).toBe(true);
	expect(caller.signal.aborted).toBe(false);
});

test("Google rejects >100 MB inline requests before encoding and cancels non-OK error bodies", async () => {
	const route = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	if (!route) throw new Error("missing route");

	// One 76 MiB reference encodes to >101 MB base64 (>100 MB Google inline cap).
	const basePng = Buffer.from(referencePng64, "base64");
	const largeRefBytes = Buffer.alloc(76 * 1024 * 1024);
	basePng.copy(largeRefBytes);
	const largeRef = validateImageReference(largeRefBytes);
	let calls = 0;
	await expect(
		generateImage(route, "edit", [largeRef], undefined, async () => {
			calls++;
			throw new Error("must not send");
		}),
	).rejects.toThrow("100 MB");
	expect(calls).toBe(0);

	// Non-OK HTTP response cancels the body stream instead of buffering error text.
	let cancelled = false;
	let pulled = 0;
	const hugeErrorStream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulled++;
			controller.enqueue(new Uint8Array(1024));
		},
		cancel() {
			cancelled = true;
		},
	});
	await expect(
		generateImage(
			route,
			"draw",
			[],
			undefined,
			async () => new Response(hugeErrorStream, { status: 500 }),
		),
	).rejects.toThrow("HTTP 500");
	expect(cancelled).toBe(true);
	expect(pulled).toBeLessThanOrEqual(1);
});

test("jsonStringUtf8ByteLength matches JSON.stringify and rejects heavily escaped prompts exceeding 100 MB before request", async () => {
	const samples = [
		"",
		"hello world",
		'quote"slash\\newline\ntab\tbackspace\bform\fcr\rctrl\u0000\u001f',
		"café naïve",
		"日本語テキスト",
		"emoji 🎨🚀",
		"lone high \ud800 and low \udc00 surrogates",
		"\ud800\ud800\udc00\ud800",
	];
	for (const sample of samples) {
		expect(jsonStringUtf8ByteLength(sample)).toBe(
			Buffer.byteLength(JSON.stringify(sample), "utf8"),
		);
	}

	const route = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	if (!route) throw new Error("missing route");

	// 17M raw NUL bytes expand 6x to 102 MB once JSON-escaped (\u0000),
	// exceeding Google's 100 MB inline payload cap even though raw UTF-8 is 17 MB.
	const escapedPrompt = "\u0000".repeat(17_000_000);
	let calls = 0;
	await expect(
		generateImage(route, escapedPrompt, [], undefined, async () => {
			calls++;
			throw new Error("must not send");
		}),
	).rejects.toThrow("100 MB");
	expect(calls).toBe(0);
});

test("Google per-call aspect_ratio, resolution, and provider_options override defaults and reject unsupported values before request", async () => {
	const nb3Bare = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const nb3WithDefaults = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-3",
			provider_options: {
				google: {
					image_size: "2K",
					aspect_ratio: "1:1",
					output_format: "jpeg",
				},
			},
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const lite = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-3.1-flash-lite-image",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const pro = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-3-pro-image",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	const nb21 = await resolveImageRoute(
		parseImageGenerationConfig({
			mode: "custom",
			provider: "google",
			model: "gemini-nano-banana-2.1",
		}),
		{ storedKey: async () => "fixture", env: () => undefined },
	);
	if (!nb3Bare || !nb3WithDefaults || !lite || !pro || !nb21)
		throw new Error("missing route");

	const sentFormats: Array<Record<string, unknown>> = [];
	const okFetch =
		(mime: "image/png" | "image/jpeg" = "image/png") =>
		async (_url: string, init?: RequestInit) => {
			const body = JSON.parse(await new Response(init?.body).text());
			sentFormats.push(body.response_format);
			return Response.json({
				status: "completed",
				model: body.model,
				steps: [
					{
						type: "model_output",
						content: [
							{
								type: "image",
								mime_type: mime,
								data: mime === "image/png" ? referencePng64 : referenceJpeg64,
							},
						],
					},
				],
			});
		};

	// Bare config: defaults to 1K with no aspect_ratio or mime_type.
	await generateImage(nb3Bare, "default", [], undefined, okFetch("image/png"));
	expect(sentFormats[0]).toEqual({ type: "image", image_size: "1K" });

	// Per-call resolution, aspect_ratio, and output_format on bare config.
	await generateImage(nb3Bare, "banner", [], undefined, okFetch("image/png"), {
		resolution: "4K",
		aspect_ratio: "16:9",
		provider_options: { google: { output_format: "png" } },
	});
	expect(sentFormats[1]).toEqual({
		type: "image",
		image_size: "4K",
		aspect_ratio: "16:9",
		mime_type: "image/png",
	});

	// Per-call aspect_ratio="auto" clears configured aspect_ratio default,
	// and per-call output_format="png" overrides configured "jpeg" for transparent background.
	await generateImage(
		nb3WithDefaults,
		"transparent sticker",
		[],
		undefined,
		okFetch("image/png"),
		{
			aspect_ratio: "auto",
			resolution: "8K",
			background: "transparent",
			provider_options: { google: { output_format: "png" } },
		},
	);
	expect(sentFormats[2]).toEqual({
		type: "image",
		image_size: "8K",
		mime_type: "image/png",
		background: "transparent",
	});

	// All invalid combinations reject before sending any HTTP request and report valid options.
	let badCalls = 0;
	const neverFetch = async () => {
		badCalls++;
		throw new Error("must not send");
	};
	await expect(
		generateImage(lite, "draw", [], undefined, neverFetch, {
			resolution: "2K",
		}),
	).rejects.toThrow("Supported resolutions: 1K");
	await expect(
		generateImage(pro, "draw", [], undefined, neverFetch, {
			aspect_ratio: "1:8",
		}),
	).rejects.toThrow("Supported aspect_ratio values: auto, 1:1");
	await expect(
		generateImage(nb21, "draw", [], undefined, neverFetch, {
			resolution: "8K",
		}),
	).rejects.toThrow("Supported resolutions: 1K, 2K, 4K");
	await expect(
		generateImage(nb21, "draw", [], undefined, neverFetch, {
			provider_options: { google: { output_format: "png" } },
		}),
	).rejects.toThrow("Supported explicit formats: jpeg");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			provider_options: { openai: { quality: "high" } },
		}),
	).rejects.toThrow("provider_options.openai is not valid");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			resolution: "2K",
			provider_options: { google: { image_size: "4K" } },
		}),
	).rejects.toThrow("Conflicting resolution");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			aspect_ratio: "16:9",
			provider_options: { google: { aspect_ratio: "1:1" } },
		}),
	).rejects.toThrow("Conflicting aspect_ratio");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			aspect_ratio: "auto",
			provider_options: { google: { aspect_ratio: "16:9" } },
		}),
	).rejects.toThrow("Conflicting aspect_ratio");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			resolution: "512",
		}),
	).rejects.toThrow("Supported resolutions: 1K, 2K, 4K, 8K");
	await expect(
		generateImage(nb3Bare, "draw", [], undefined, neverFetch, {
			background: "transparent",
			provider_options: { google: { output_format: "jpeg" } },
		}),
	).rejects.toThrow("Transparent background cannot be combined with JPEG");
	await expect(
		generateImage(nb3WithDefaults, "draw", [], undefined, neverFetch, {
			background: "transparent",
		}),
	).rejects.toThrow('provider_options.google.output_format="png"');
	if (pro.provider !== "google") throw new Error("expected google route");
	await expect(
		generateGoogleImage(pro, "direct bad ratio", [], undefined, neverFetch, {
			resolvedOptions: { image_size: "1K", aspect_ratio: "1:8" },
		}),
	).rejects.toThrow('does not support aspect_ratio "1:8"');
	expect(describeRouteCapabilities(nb3WithDefaults)).toContain(
		"resolution (1K, 2K, 4K, 8K; default 2K)",
	);
	expect(badCalls).toBe(0);
});
