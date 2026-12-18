import { afterEach, expect, spyOn, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	OPENAI_IMAGE_MODELS,
	parseImageGenerationConfig,
} from "@codelia/config";
import {
	Agent,
	type BaseChatModel,
	type BaseMessage,
	type ChatInvokeInput,
	type SessionRecord,
} from "@codelia/core";
import {
	ImageArtifactStore,
	ImageModelViewUnavailableError,
} from "@codelia/storage";
import {
	generateImage,
	prepareImageGeneration,
} from "../src/image-generation/adapter";
import { ImageCatalog } from "../src/image-generation/catalog";
import { exportImageBytes } from "../src/image-generation/export";
import { type ImageFetch, imageJson } from "../src/image-generation/http";
import { resolveImageRequestOptions } from "../src/image-generation/options";
import { validateImageReference } from "../src/image-generation/references";
import {
	type ImageAuthSource,
	type ImageRoute,
	resolveImageRoute,
} from "../src/image-generation/route";
import { createImageTools } from "../src/image-generation/tools";
import { createToolContext } from "../src/rpc/tool";

const png64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=";
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(
		roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
	);
});
async function store() {
	const root = await mkdtemp(path.join(os.tmpdir(), "codelia-generation-"));
	roots.push(root);
	return new ImageArtifactStore(root);
}
const auth: ImageAuthSource = {
	storedKey: async () => "stored-test-key",
	env: (name) =>
		name === "IMAGE_TEST_KEY" ? "explicit-test-key" : "standard-test-key",
};
const custom = {
	mode: "custom",
	provider: "openai",
	model: OPENAI_IMAGE_MODELS[0],
} as const;
const route: ImageRoute = {
	authMode: "api_key",
	provider: "openai",
	model: OPENAI_IMAGE_MODELS[0],
	apiKey: "fixture-key",
	endpoint: "https://api.openai.com/v1/images/generations",
	options: { quality: "low", size: "1024x1024" },
};
const response = () =>
	Response.json({
		data: [{ b64_json: png64 }],
		usage: { input_tokens: 10, output_tokens: 20 },
	});

test("image inspection returns original pixels with guidance when the view helper is unavailable", async () => {
	const s = await store();
	const metadata = await s.save(Buffer.from(png64, "base64"), {
		provider: "fixture",
		requested_model: "fixture",
		endpoint: "fixture",
		parent_artifact_ids: [],
	});
	const original = await s.modelReference(metadata.artifact_id, true);
	const modelReference = spyOn(s, "modelReference");
	const [inspect] = createImageTools({
		store: s,
		route: null,
		authorize: () => ({ decision: "allow" }),
	});
	const args = JSON.stringify({ artifact_id: metadata.artifact_id });
	try {
		modelReference.mockRejectedValueOnce(new ImageModelViewUnavailableError());
		const result = await inspect.executeRaw(args, createToolContext());
		expect(result).toMatchObject({
			type: "parts",
			parts: [
				{ type: "text" },
				{ type: "image_ref", image_ref: original },
				{ type: "text", text: expect.stringContaining("original=true") },
			],
		});
		modelReference.mockRejectedValueOnce(new Error("Corrupt image model view"));
		await expect(inspect.executeRaw(args, createToolContext())).rejects.toThrow(
			"Corrupt image model view",
		);
	} finally {
		modelReference.mockRestore();
	}
});

test("exclusive custom key precedence, off without auth lookup, and builtin OAuth never crosses into API billing", async () => {
	expect(
		(
			await resolveImageRoute(
				{ ...custom, api_key_env: "IMAGE_TEST_KEY" },
				auth,
			)
		)?.apiKey,
	).toBe("explicit-test-key");
	expect((await resolveImageRoute(custom, auth))?.apiKey).toBe(
		"stored-test-key",
	);
	expect(
		(
			await resolveImageRoute(custom, {
				...auth,
				storedKey: async () => undefined,
			})
		)?.apiKey,
	).toBe("standard-test-key");
	await expect(
		resolveImageRoute(
			{ ...custom, api_key_env: "MISSING" },
			{ ...auth, env: () => undefined },
		),
	).rejects.toThrow("missing_api_key");
	expect(
		await resolveImageRoute(
			{ mode: "off" },
			{
				storedKey: async () => {
					throw Error("must not read");
				},
				env: () => {
					throw Error("must not read");
				},
			},
		),
	).toBeNull();
	await expect(
		resolveImageRoute({ mode: "builtin" }, auth, {
			provider: "openai",
			auth: {
				method: "oauth",
				oauth: {
					access_token: "oauth-fixture",
					refresh_token: "refresh-fixture",
					expires_at: 1,
				},
			},
		}),
	).resolves.toMatchObject({
		authMode: "codex_oauth",
		model: "gpt-image-2",
		endpoint: "https://chatgpt.com/backend-api/codex/images/generations",
	});
	expect(
		(
			await resolveImageRoute(
				{
					mode: "builtin",
					provider_options: { openai: { model: OPENAI_IMAGE_MODELS[1] } },
				},
				{ ...auth, env: () => undefined },
				{
					provider: "openai",
					auth: { method: "api_key", api_key: "chat-key" },
				},
			)
		)?.apiKey,
	).toBe("chat-key");
});

test("real tool -> HTTP adapter -> immutable store -> reference history -> next model request -> disk resume", async () => {
	const s = await store();
	const calls: ChatInvokeInput[] = [];
	const wire: { url: string; init?: RequestInit }[] = [];
	let permissionCount = 0;
	const fetcher: ImageFetch = async (url, init) => {
		wire.push({ url, init });
		return response();
	};
	const tools = createImageTools({
		store: s,
		route,
		authorize: () => {
			permissionCount++;
			return { decision: "allow" };
		},
		fetcher,
	});
	const records: SessionRecord[] = [];
	const llm: BaseChatModel = {
		provider: "openai",
		model: "fixture-chat",
		ainvoke: async (input) => {
			calls.push(input);
			return calls.length === 1
				? {
						messages: [
							{
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: "generate-1",
										type: "function",
										function: {
											name: "image_generate",
											arguments: JSON.stringify({
												prompt: "Draw a red square",
											}),
										},
									},
								],
							},
						],
					}
				: {
						messages: [
							{ role: "assistant", content: "Generated and inspected." },
						],
					};
		},
	};
	const agent = new Agent({
		llm,
		tools,
		services: { resolveImage: s.resolve.bind(s) },
		compaction: { enabled: false },
	});
	expect(
		await agent.run("Create an image", {
			session: {
				run_id: "run",
				session_id: "session",
				append: (r) => {
					records.push(r);
				},
			},
		}),
	).toBe("Generated and inspected.");
	expect(permissionCount).toBe(1);
	expect(wire).toHaveLength(1);
	expect(wire[0]?.url).toBe(route.endpoint);
	expect(wire[0]?.init?.redirect).toBe("error");
	expect(JSON.parse(String(wire[0]?.init?.body))).toMatchObject({
		model: route.model,
		n: 1,
		output_format: "png",
		quality: "low",
	});
	expect(JSON.stringify(calls[1]?.messages)).toContain(
		`data:image/png;base64,${png64}`,
	);
	expect(JSON.stringify(agent.getHistoryMessages())).toContain(
		'"type":"image_ref"',
	);
	expect(JSON.stringify(agent.getHistoryMessages())).not.toContain(png64);
	expect(JSON.stringify(records)).not.toContain(png64);
	expect(JSON.stringify(records)).not.toContain("fixture-key");
	const snapshot = path.join(s.root, "history.json");
	await writeFile(snapshot, JSON.stringify(agent.getHistoryMessages()));
	const restored: BaseMessage[] = JSON.parse(await readFile(snapshot, "utf8"));
	const next = new Agent({
		llm,
		tools,
		services: {
			resolveImage: new ImageArtifactStore(s.root).resolve.bind(
				new ImageArtifactStore(s.root),
			),
		},
		compaction: { enabled: false },
	});
	next.replaceHistoryMessages(restored);
	await next.run("Inspect again");
	expect(JSON.stringify(calls.at(-1)?.messages)).toContain(png64);
});

test("direct tool calls cannot bypass permission; provider refusal creates no successful result", async () => {
	const s = await store();
	let count = 0;
	const tool = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "deny", reason: "not approved" }),
		fetcher: async () => {
			count++;
			return response();
		},
	}).find((t) => t.name === "image_generate");
	await expect(
		tool?.executeRaw('{"prompt":"draw"}', createToolContext()),
	).rejects.toThrow();
	expect(count).toBe(0);
	const failing = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "allow" }),
		fetcher: async () =>
			Response.json(
				{ error: { message: "private-provider-secret" } },
				{ status: 401 },
			),
	}).find((t) => t.name === "image_generate");
	await expect(
		failing?.executeRaw('{"prompt":"draw"}', createToolContext()),
	).rejects.toThrow("HTTP 401");
});

test("editing transmits original bytes in multipart and retains exact image model", async () => {
	let form: FormData | undefined;
	await generateImage(
		route,
		"make it blue",
		[validateImageReference(Buffer.from(png64, "base64"))],
		undefined,
		async (url, init) => {
			expect(url).toBe("https://api.openai.com/v1/images/edits");
			expect(init?.body).toBeInstanceOf(FormData);
			form = init?.body as FormData;
			return response();
		},
	);
	expect(form?.get("model")).toBe(route.model);
	const image = form?.get("image[]");
	expect(image).toBeInstanceOf(Blob);
	if (image instanceof Blob)
		expect(Buffer.from(await image.arrayBuffer())).toEqual(
			Buffer.from(png64, "base64"),
		);
});

test.each(["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])(
	"selects %s for public generation and editing without changing routes",
	async (model) => {
		const config = parseImageGenerationConfig({
			mode: "custom",
			provider: "openai",
			model,
		});
		const selected = await resolveImageRoute(config, auth);
		if (selected?.authMode !== "api_key")
			throw new Error("Expected public API route");
		const original = Buffer.from(png64, "base64");
		for (const references of [[], [validateImageReference(original)]]) {
			let calls = 0;
			const result = await generateImage(
				selected,
				"draw",
				references,
				undefined,
				async (url, init) => {
					calls++;
					expect(new Headers(init?.headers).get("Authorization")).toBe(
						"Bearer stored-test-key",
					);
					if (references.length) {
						expect(url).toBe("https://api.openai.com/v1/images/edits");
						const form = init?.body as FormData;
						expect(form.get("model")).toBe(model);
						expect(form.get("output_format")).toBe("png");
						const image = form.get("image[]");
						expect(image).toBeInstanceOf(Blob);
						if (image instanceof Blob)
							expect(Buffer.from(await image.arrayBuffer())).toEqual(original);
					} else {
						expect(url).toBe("https://api.openai.com/v1/images/generations");
						expect(JSON.parse(String(init?.body))).toMatchObject({
							model,
							output_format: "png",
							n: 1,
						});
					}
					return response();
				},
			);
			expect(calls).toBe(1);
			expect(result.bytes).toEqual(original);
		}
	},
);

const endpoint = {
	provider_tag: "pinned",
	supported_parameters: {
		output_format: { type: "enum", values: ["png"] },
		quality: { type: "enum", values: ["low"] },
		input_references: { type: "range", min: 0, max: 2 },
	},
};
test("OpenRouter verifies endpoint-specific options, pins endpoint, and never retries paid calls", async () => {
	const urls: string[] = [];
	const r: ImageRoute = {
		...route,
		provider: "openrouter",
		model: "owner/image",
		endpoint: "pinned",
		options: { quality: "low" },
	};
	const fetcher: ImageFetch = async (url, init) => {
		urls.push(url);
		if (url.endsWith("/endpoints"))
			return Response.json({ endpoints: [endpoint] });
		expect(JSON.parse(String(init?.body)).provider).toEqual({
			only: ["pinned"],
			allow_fallbacks: false,
		});
		return response();
	};
	await generateImage(r, "draw", [], undefined, fetcher);
	expect(urls).toHaveLength(2);
	urls.length = 0;
	await expect(
		generateImage(
			{ ...r, options: { quality: "high" } },
			"draw",
			[],
			undefined,
			fetcher,
		),
	).rejects.toThrow("quality");
	expect(urls).toHaveLength(1);
	await expect(
		generateImage(
			{ ...r, endpoint: "different" },
			"draw",
			[],
			undefined,
			fetcher,
		),
	).rejects.toThrow("unavailable");
});

test("discovery only lists image output and caches metadata without paid requests", async () => {
	let count = 0;
	const catalog = new ImageCatalog(async (url) => {
		count++;
		expect(url).toEndWith("/images/models");
		return Response.json({
			data: [
				{
					id: "owner/image",
					name: "Image",
					architecture: { output_modalities: ["image"] },
				},
				{
					id: "owner/text",
					name: "Text",
					architecture: { output_modalities: ["text"] },
				},
			],
		});
	});
	expect((await catalog.list()).models).toEqual([
		{ id: "owner/image", name: "Image" },
	]);
	await catalog.list();
	expect(count).toBe(1);
});

test("HTTP response bounds, cancellation, malformed data, and safe transport errors", async () => {
	await expect(
		imageJson(
			"https://api.openai.com/v1/images/generations",
			{},
			async () => new Response("a".repeat(30)),
			10,
		),
	).rejects.toThrow("size limit");
	await expect(
		imageJson("https://api.openai.com/v1/images/generations", {}, async () => {
			throw new Error("secret-key-and-body");
		}),
	).rejects.toThrow("transport");
	await expect(
		generateImage(route, "draw", [], undefined, async () =>
			Response.json({ data: [{ url: "https://untrusted/image" }] }),
		),
	).rejects.toThrow("no complete");
	const controller = new AbortController();
	controller.abort();
	let called = false;
	await expect(
		generateImage(route, "draw", [], controller.signal, async () => {
			called = true;
			return response();
		}),
	).rejects.toThrow();
	expect(called).toBe(false);
});

test("OpenRouter omits unadvertised format, uses original references and never adds fallback", async () => {
	let paidCalls = 0;
	await generateImage(
		{
			...route,
			provider: "openrouter",
			model: "owner/image",
			endpoint: "pinned",
			options: {},
		},
		"edit",
		[validateImageReference(Buffer.from(png64, "base64"))],
		undefined,
		async (url, init) => {
			if (url.endsWith("/endpoints"))
				return Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: {
								input_references: { type: "range", min: 0, max: 2 },
							},
						},
					],
				});
			paidCalls++;
			const body = JSON.parse(String(init?.body));
			expect(body.output_format).toBeUndefined();
			expect(body.n).toBeUndefined();
			expect(body.provider).toEqual({
				only: ["pinned"],
				allow_fallbacks: false,
			});
			expect(body.input_references[0].image_url.url).toBe(
				`data:image/png;base64,${png64}`,
			);
			return response();
		},
	);
	expect(paidCalls).toBe(1);
});

test("stalled response readers terminate on timeout and caller cancellation", async () => {
	let cancelled = 0;
	const fetcher: ImageFetch = async () =>
		new Response(
			new ReadableStream({
				cancel() {
					cancelled++;
				},
			}),
		);
	await expect(
		imageJson(route.endpoint, {}, fetcher, 1024, 20),
	).rejects.toThrow("timed out");
	const controller = new AbortController();
	const request = imageJson(
		route.endpoint,
		{ signal: controller.signal },
		fetcher,
	);
	setTimeout(() => controller.abort(), 20);
	await expect(request).rejects.toThrow("cancelled");
	expect(cancelled).toBe(2);
});

test("OpenRouter rejects endpoints requiring multiple images before a paid call", async () => {
	let calls = 0;
	await expect(
		generateImage(
			{
				...route,
				provider: "openrouter",
				model: "owner/image",
				endpoint: "pinned",
				options: {},
			},
			"draw",
			[],
			undefined,
			async (url) => {
				calls++;
				expect(url).toEndWith("/endpoints");
				return Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: { n: { type: "range", min: 2, max: 4 } },
						},
					],
				});
			},
		),
	).rejects.toThrow("single image");
	expect(calls).toBe(1);
});

test("image export is permission-gated, immutable, and bounded to real workspace directories", async () => {
	const s = await store();
	const outside = await store();
	const bytes = Buffer.from(png64, "base64");
	const m = await s.save(bytes, {
		provider: route.provider,
		requested_model: route.model,
		endpoint: route.endpoint,
		parent_artifact_ids: [],
	});
	const exportImage = (p: string, b: Buffer) => exportImageBytes(s.root, p, b);
	const denied = createImageTools({
		store: s,
		route: null,
		authorize: () => ({ decision: "deny" }),
		exportImage,
	}).find((t) => t.name === "image_export");
	const args = JSON.stringify({
		artifact_id: m.artifact_id,
		output_path: "result.png",
	});
	await expect(denied?.executeRaw(args, createToolContext())).rejects.toThrow();
	const allowed = createImageTools({
		store: s,
		route: null,
		authorize: () => ({ decision: "allow" }),
		exportImage,
	}).find((t) => t.name === "image_export");
	await allowed?.executeRaw(args, createToolContext());
	expect(await readFile(path.join(s.root, "result.png"))).toEqual(bytes);
	await expect(exportImage("result.png", bytes)).rejects.toThrow("new file");
	await expect(
		exportImage(path.join(outside.root, "escape.png"), bytes),
	).rejects.toThrow();
	await symlink(outside.root, path.join(s.root, "escape"));
	await expect(exportImage("escape/result.png", bytes)).rejects.toThrow();
	await mkdir(path.join(s.root, "..valid"));
	await exportImage("..valid/result.png", bytes);
	expect((await s.read(m.artifact_id)).bytes).toEqual(bytes);
});

test("model-view preparation failure preserves the charged saved original without another generation", async () => {
	const s = await store();
	s.modelReference = async () => {
		throw Error("view encoder unavailable");
	};
	let paid = 0;
	const generate = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "allow" }),
		fetcher: async () => {
			paid++;
			return response();
		},
	}).find((t) => t.name === "image_generate");
	if (!generate) throw Error("missing generation tool");
	const result = await generate.executeRaw(
		JSON.stringify({ prompt: "red square" }),
		createToolContext(),
	);
	expect(paid).toBe(1);
	expect(JSON.stringify(result)).toContain(
		"Generation succeeded and the original is saved",
	);
	const id = /codelia-image-[a-f0-9-]{36}/.exec(JSON.stringify(result))?.[0];
	if (!id) throw Error("missing saved artifact id");
	expect((await s.read(id)).bytes.toString("base64")).toBe(png64);
});

test("generic background and mask options work on OpenAI public API, track mask artifact lineage, and reject unsupported routes before charging", async () => {
	const s = await store();
	const bytes = Buffer.from(png64, "base64");
	const baseArtifact = await s.save(bytes, {
		provider: route.provider,
		requested_model: route.model,
		endpoint: route.endpoint,
		parent_artifact_ids: [],
	});
	const maskArtifact = await s.save(bytes, {
		provider: route.provider,
		requested_model: route.model,
		endpoint: route.endpoint,
		parent_artifact_ids: [],
	});
	const requests: Array<{ url: string; body: BodyInit | null | undefined }> =
		[];
	const generate = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "allow" }),
		fetcher: async (url, init) => {
			requests.push({ url, body: init?.body });
			return response();
		},
	}).find((t) => t.name === "image_generate");
	if (!generate) throw Error("missing generation tool");

	// Text-only generation with background=transparent sends JSON background field.
	await generate.executeRaw(
		JSON.stringify({ prompt: "badge", background: "transparent" }),
		createToolContext(),
	);
	expect(requests[0]?.url).toBe("https://api.openai.com/v1/images/generations");
	expect(JSON.parse(String(requests[0]?.body))).toMatchObject({
		background: "transparent",
		output_format: "png",
	});

	// Masked edit sends multipart form with background and mask PNG and records both artifacts in lineage.
	const editResult = await generate.executeRaw(
		JSON.stringify({
			prompt: "replace center",
			images: [{ type: "artifact", artifact_id: baseArtifact.artifact_id }],
			mask: { type: "artifact", artifact_id: maskArtifact.artifact_id },
			background: "opaque",
		}),
		createToolContext(),
	);
	expect(requests[1]?.url).toBe("https://api.openai.com/v1/images/edits");
	const form = requests[1]?.body as FormData;
	expect(form.get("background")).toBe("opaque");
	const sentMask = form.get("mask");
	if (!(sentMask instanceof Blob)) throw Error("missing mask blob");
	expect(sentMask.type).toBe("image/png");
	expect(Buffer.from(await sentMask.arrayBuffer())).toEqual(bytes);
	const savedId = /codelia-image-[a-f0-9-]{36}/.exec(
		JSON.stringify(editResult),
	)?.[0];
	if (!savedId) throw Error("missing saved edit artifact");
	const savedMeta = (await s.read(savedId)).metadata;
	if (savedMeta.kind === "attachment")
		throw Error("expected generated metadata");
	expect(savedMeta.parent_artifact_ids).toEqual([
		baseArtifact.artifact_id,
		maskArtifact.artifact_id,
	]);

	// Schema rejects mask without base image.
	await expect(
		Promise.resolve().then(() =>
			generate.executeRaw(
				JSON.stringify({
					prompt: "mask only",
					mask: { type: "artifact", artifact_id: maskArtifact.artifact_id },
				}),
				createToolContext(),
			),
		),
	).rejects.toThrow("mask requires at least one base image");

	// OpenAI requires mask strictly less than 4 MiB, lossless PNG, and matching dimensions.
	const maxAllowedMask = Buffer.concat([
		bytes,
		Buffer.alloc(4 * 1024 * 1024 - 1 - bytes.length),
	]);
	let allowedCalls = 0;
	await generateImage(
		route,
		"edit max mask",
		[validateImageReference(bytes)],
		undefined,
		async () => {
			allowedCalls++;
			return response();
		},
		{ mask: validateImageReference(maxAllowedMask) },
	);
	expect(allowedCalls).toBe(1);

	const exact4MiBMask = Buffer.concat([
		bytes,
		Buffer.alloc(4 * 1024 * 1024 - bytes.length),
	]);
	const oversizedMask = Buffer.concat([
		bytes,
		Buffer.alloc(4 * 1024 * 1024 + 1 - bytes.length),
	]);
	const mismatchedPng = Buffer.from(png64, "base64");
	mismatchedPng.writeUInt32BE(3, 16);
	const jpegBytes = Buffer.from(
		"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDDooor9OPgD//Z",
		"base64",
	);
	let charged = 0;
	for (const [maskBytes, expectedError] of [
		[exact4MiBMask, "less than 4 MiB"],
		[oversizedMask, "less than 4 MiB"],
		[mismatchedPng, "dimensions"],
		[jpegBytes, "lossless PNG"],
	] as const) {
		await expect(
			generateImage(
				route,
				"edit",
				[validateImageReference(bytes)],
				undefined,
				async () => {
					charged++;
					return response();
				},
				{ mask: validateImageReference(maskBytes) },
			),
		).rejects.toThrow(expectedError);
	}

	// Unsupported routes (Codex OAuth / OpenRouter) reject background and mask before reading sources or charging.
	const codexRoute: ImageRoute = {
		authMode: "codex_oauth",
		provider: "openai",
		model: "gpt-image-2",
		endpoint: "https://chatgpt.com/backend-api/codex/images/generations",
		options: {},
		getAccessToken: async () => ({ token: "oauth-token" }),
	};
	const openRouterRoute: ImageRoute = {
		authMode: "api_key",
		provider: "openrouter",
		model: "owner/model",
		apiKey: "fixture-key",
		endpoint: "provider-a",
		options: {},
	};
	let sourceReads = 0;
	const storeReadSpy = spyOn(s, "read");
	try {
		for (const unsupported of [codexRoute, openRouterRoute]) {
			const unsupportedTool = createImageTools({
				store: s,
				route: unsupported,
				authorize: () => ({ decision: "allow" }),
				readSource: async () => {
					sourceReads++;
					return bytes;
				},
				fetcher: async () => {
					charged++;
					return response();
				},
			}).find((t) => t.name === "image_generate");
			if (!unsupportedTool) throw Error("missing unsupported tool");
			await expect(
				unsupportedTool.executeRaw(
					JSON.stringify({
						prompt: "draw",
						images: [{ type: "file", file_path: "base.png" }],
						background: "transparent",
					}),
					createToolContext(),
				),
			).rejects.toThrow("does not support the background option");
			await expect(
				unsupportedTool.executeRaw(
					JSON.stringify({
						prompt: "edit",
						images: [
							{ type: "artifact", artifact_id: baseArtifact.artifact_id },
						],
						mask: { type: "file", file_path: "mask.png" },
					}),
					createToolContext(),
				),
			).rejects.toThrow("does not support mask editing");
		}
		expect(sourceReads).toBe(0);
		expect(storeReadSpy).not.toHaveBeenCalled();
	} finally {
		storeReadSpy.mockRestore();
	}
	expect(charged).toBe(0);
});

test("high-resolution 8K outputs are saved immutably as output-only without attaching inline model image_ref", async () => {
	const s = await store();
	const modelRefSpy = spyOn(s, "modelReference");
	// Build a valid 8192x8192 JPEG (tiny file size, 67.1 MP).
	const rawJpeg = Buffer.from(
		"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDDooor9OPgD//Z",
		"base64",
	);
	const sof0 = rawJpeg.indexOf(Buffer.from([0xff, 0xc0]));
	if (sof0 < 0) throw Error("missing SOF0");
	rawJpeg.writeUInt16BE(8192, sof0 + 5);
	rawJpeg.writeUInt16BE(8192, sof0 + 7);
	const jpeg8k64 = rawJpeg.toString("base64");
	const googleRoute: ImageRoute = {
		authMode: "api_key",
		provider: "google",
		model: "gemini-nano-banana-3",
		apiKey: "fixture-key",
		endpoint: "https://generativelanguage.googleapis.com/v1beta/interactions",
		options: { image_size: "8K", output_format: "jpeg" },
	};
	const tools = createImageTools({
		store: s,
		route: googleRoute,
		authorize: () => ({ decision: "allow" }),
		fetcher: async () =>
			Response.json({
				status: "completed",
				model: "gemini-nano-banana-3",
				steps: [
					{
						type: "model_output",
						content: [
							{ type: "image", mime_type: "image/jpeg", data: jpeg8k64 },
						],
					},
				],
			}),
	});
	const inspect = tools.find((t) => t.name === "image_inspect");
	const generate = tools.find((t) => t.name === "image_generate");
	if (!inspect || !generate) throw Error("missing image tools");
	try {
		const genResult = await generate.executeRaw(
			JSON.stringify({ prompt: "8K poster" }),
			createToolContext(),
		);
		if (genResult.type !== "parts") throw Error("expected parts");
		expect(genResult.parts.some((p) => p.type === "image_ref")).toBe(false);
		const genText = JSON.stringify(genResult.parts);
		expect(genText).toContain("Output-only artifact");
		expect(genText).toContain("8192x8192");
		const id = /codelia-image-[a-f0-9-]{36}/.exec(genText)?.[0];
		if (!id) throw Error("missing saved 8K artifact id");
		expect((await s.read(id)).bytes).toEqual(rawJpeg);

		const inspectResult = await inspect.executeRaw(
			JSON.stringify({ artifact_id: id }),
			createToolContext(),
		);
		if (inspectResult.type !== "parts") throw Error("expected parts");
		expect(inspectResult.parts.some((p) => p.type === "image_ref")).toBe(false);
		expect(JSON.stringify(inspectResult.parts)).toContain(
			"Output-only artifact",
		);
		expect(modelRefSpy).not.toHaveBeenCalled();
	} finally {
		modelRefSpy.mockRestore();
	}
});

test("per-call aspect_ratio, resolution, and provider_options work across OpenAI and OpenRouter and report actionable supported options on rejection", async () => {
	const s = await store();
	const bytes = Buffer.from(png64, "base64");
	const baseArtifact = await s.save(bytes, {
		provider: route.provider,
		requested_model: route.model,
		endpoint: route.endpoint,
		parent_artifact_ids: [],
	});

	// OpenAI public API: exact aspect_ratio mapping and provider_options.openai override configured defaults.
	const openAiBodies: Array<Record<string, unknown> | FormData> = [];
	let sourceReads = 0;
	const openAiTool = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "allow" }),
		readSource: async () => {
			sourceReads++;
			return bytes;
		},
		fetcher: async (_url, init) => {
			openAiBodies.push(
				init?.body instanceof FormData
					? init.body
					: (JSON.parse(String(init?.body)) as Record<string, unknown>),
			);
			return response();
		},
	}).find((t) => t.name === "image_generate");
	if (!openAiTool) throw Error("missing image_generate tool");
	if (!("description" in openAiTool.definition))
		throw Error("expected function tool");

	expect(openAiTool.definition.description).toContain(
		"aspect_ratio (auto, 1:1, 3:2, 2:3)",
	);
	expect(openAiTool.definition.description).toContain(
		"Configured defaults: quality=low, size=1024x1024",
	);
	expect(
		openAiTool.formatCallDisplay?.({
			prompt: "hero banner",
			aspect_ratio: "3:2",
			background: "transparent",
			provider_options: { openai: { quality: "high" } },
		}),
	).toMatchObject({
		label: "ImageGenerate",
		badges: ["3:2", "quality:high", "transparent"],
	});

	await openAiTool.executeRaw(
		JSON.stringify({
			prompt: "landscape",
			aspect_ratio: "3:2",
			provider_options: { openai: { quality: "high" } },
		}),
		createToolContext(),
	);
	expect(openAiBodies[0]).toMatchObject({
		size: "1536x1024",
		quality: "high",
	});

	await openAiTool.executeRaw(
		JSON.stringify({
			prompt: "portrait edit",
			images: [{ type: "artifact", artifact_id: baseArtifact.artifact_id }],
			aspect_ratio: "2:3",
		}),
		createToolContext(),
	);
	expect(openAiBodies[1]).toBeInstanceOf(FormData);
	expect((openAiBodies[1] as FormData).get("size")).toBe("1024x1536");
	expect((openAiBodies[1] as FormData).get("quality")).toBe("low");

	// Invalid OpenAI options reject before reading sources or sending HTTP requests.
	await expect(
		openAiTool.executeRaw(
			JSON.stringify({
				prompt: "bad ratio",
				images: [{ type: "file", file_path: "ref.png" }],
				aspect_ratio: "16:9",
			}),
			createToolContext(),
		),
	).rejects.toThrow("Supported aspect_ratio values: auto, 1:1");
	await expect(
		openAiTool.executeRaw(
			JSON.stringify({
				prompt: "bad res",
				images: [{ type: "file", file_path: "ref.png" }],
				resolution: "4K",
			}),
			createToolContext(),
		),
	).rejects.toThrow("does not support tiered resolution");
	await expect(
		openAiTool.executeRaw(
			JSON.stringify({
				prompt: "conflict",
				aspect_ratio: "1:1",
				provider_options: { openai: { size: "1536x1024" } },
			}),
			createToolContext(),
		),
	).rejects.toThrow("Conflicting aspect_ratio");
	await expect(
		openAiTool.executeRaw(
			JSON.stringify({
				prompt: "foreign",
				provider_options: { google: { image_size: "2K" } },
			}),
			createToolContext(),
		),
	).rejects.toThrow("provider_options.google is not valid");
	expect(sourceReads).toBe(0);
	expect(openAiBodies).toHaveLength(2);

	// OpenRouter: per-call options validated against pinned endpoint; errors list endpoint's supported values.
	const orRoute: ImageRoute = {
		authMode: "api_key",
		provider: "openrouter",
		model: "owner/image",
		apiKey: "fixture-key",
		endpoint: "pinned",
		options: { aspect_ratio: "1:1", quality: "low" },
	};
	const orEndpoint = {
		provider_tag: "pinned",
		supported_parameters: {
			output_format: { type: "enum", values: ["png"] },
			aspect_ratio: { type: "enum", values: ["1:1", "16:9"] },
			resolution: { type: "enum", values: ["1K", "2K"] },
			quality: { type: "enum", values: ["low", "high"] },
		},
	};
	const orRequests: Array<{ url: string; body?: Record<string, unknown> }> = [];
	const orTool = createImageTools({
		store: s,
		route: orRoute,
		authorize: () => ({ decision: "allow" }),
		fetcher: async (url, init) => {
			if (url.endsWith("/endpoints")) {
				orRequests.push({ url });
				return Response.json({ endpoints: [orEndpoint] });
			}
			orRequests.push({
				url,
				body: JSON.parse(String(init?.body)) as Record<string, unknown>,
			});
			return response();
		},
	}).find((t) => t.name === "image_generate");
	if (!orTool) throw Error("missing OpenRouter image_generate tool");
	if (!("description" in orTool.definition))
		throw Error("expected function tool");
	expect(orTool.definition.description).toContain('pinned endpoint "pinned"');

	// Foreign namespace rejects before even fetching endpoint catalog.
	await expect(
		orTool.executeRaw(
			JSON.stringify({
				prompt: "foreign",
				provider_options: { google: { image_size: "1K" } },
			}),
			createToolContext(),
		),
	).rejects.toThrow("provider_options.google is not valid");
	expect(orRequests).toHaveLength(0);

	// Unsupported per-call value rejects before paid request and reports endpoint's valid options.
	await expect(
		orTool.executeRaw(
			JSON.stringify({
				prompt: "4k",
				resolution: "4K",
			}),
			createToolContext(),
		),
	).rejects.toThrow(
		"Supported endpoint options: aspect_ratio: 1:1, 16:9; resolution: 1K, 2K; quality: low, high.",
	);
	expect(orRequests).toHaveLength(1);

	// Valid per-call override with aspect_ratio="auto" clears configured "1:1" when endpoint lacks "auto".
	await orTool.executeRaw(
		JSON.stringify({
			prompt: "auto ratio 2k",
			aspect_ratio: "auto",
			resolution: "2K",
			provider_options: { openrouter: { quality: "high" } },
		}),
		createToolContext(),
	);
	const sent = orRequests.at(-1)?.body;
	expect(sent).toMatchObject({
		resolution: "2K",
		quality: "high",
	});
	expect(sent?.aspect_ratio).toBeUndefined();
});

test("review edge cases: post-prepare drift, OpenAI prototype/auto/badge guards, and OpenRouter boolean/control-char handling", async () => {
	const s = await store();
	const openAiTool = createImageTools({
		store: s,
		route,
		authorize: () => ({ decision: "allow" }),
		fetcher: async () => response(),
	}).find((t) => t.name === "image_generate");
	if (!openAiTool) throw Error("missing image_generate tool");

	// formatCallDisplay ignores malformed/control-char/foreign values and avoids duplicate OpenAI size+ratio chips.
	expect(
		openAiTool.formatCallDisplay?.({
			prompt: "clean chips",
			aspect_ratio: "1:1",
			resolution: "999K\nINJECTED",
			background: "bogus\x1b[31m",
			provider_options: {
				openai: { size: "1024x1024", quality: "high" },
				google: { output_format: "png", image_size: "8K" },
			},
		}),
	).toMatchObject({
		label: "ImageGenerate",
		badges: ["1024x1024", "quality:high"],
	});

	// Direct non-Zod callers cannot hit Object.prototype or bypass OpenAI allowlists.
	expect(() =>
		resolveImageRequestOptions(route, { aspect_ratio: "toString" }),
	).toThrow("Supported aspect_ratio values");
	expect(() =>
		resolveImageRequestOptions(route, {
			provider_options: {
				openai: { size: "9999x9999" as "auto" },
			},
		}),
	).toThrow("Supported size values");
	expect(() =>
		resolveImageRequestOptions(route, {
			provider_options: {
				openai: { quality: "ultra" as "high" },
			},
		}),
	).toThrow("Supported quality values");
	expect(() =>
		resolveImageRequestOptions(route, {
			provider_options: {
				unknown_vendor: { foo: "bar" },
			} as unknown as Record<string, never>,
		}),
	).toThrow("provider_options.unknown_vendor is not valid");

	// OpenAI aspect_ratio="auto" overrides configured static size="1024x1024",
	// and matching aspect_ratio="1:1" + size="1024x1024" succeeds.
	expect(
		resolveImageRequestOptions(route, { aspect_ratio: "auto" }).options,
	).toMatchObject({ size: "auto", quality: "low" });
	expect(
		resolveImageRequestOptions(route, {
			aspect_ratio: "1:1",
			provider_options: { openai: { size: "1024x1024" } },
		}).options,
	).toMatchObject({ size: "1024x1024", quality: "low" });

	// Post-prepare option drift is rejected before any paid call.
	let driftCalls = 0;
	const prepared = await prepareImageGeneration(
		route,
		0,
		undefined,
		async () => {
			driftCalls++;
			return response();
		},
		{ aspect_ratio: "1:1" },
	);
	await expect(prepared("draw", [], { aspect_ratio: "3:2" })).rejects.toThrow(
		"options changed after preparation",
	);
	expect(driftCalls).toBe(0);

	// OpenRouter: conflict rejects before /endpoints fetch; boolean aspect_ratio omits generic "auto";
	// enum ["auto"] sends "auto"; empty configurable params and control chars in enum values are safe.
	const orRoute: ImageRoute = {
		authMode: "api_key",
		provider: "openrouter",
		model: "owner/image",
		apiKey: "fixture-key",
		endpoint: "pinned",
		options: { aspect_ratio: "1:1" },
	};
	let endpointFetches = 0;
	await expect(
		generateImage(
			orRoute,
			"conflict",
			[],
			undefined,
			async () => {
				endpointFetches++;
				return response();
			},
			{
				resolution: "1K",
				provider_options: { openrouter: { resolution: "2K" } },
			},
		),
	).rejects.toThrow("Conflicting resolution");
	expect(endpointFetches).toBe(0);

	let booleanSentBody: Record<string, unknown> | undefined;
	await generateImage(
		orRoute,
		"boolean auto",
		[],
		undefined,
		async (url, init) => {
			if (url.endsWith("/endpoints")) {
				return Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: { aspect_ratio: { type: "boolean" } },
						},
					],
				});
			}
			booleanSentBody = JSON.parse(String(init?.body)) as Record<
				string,
				unknown
			>;
			return response();
		},
		{ aspect_ratio: "auto" },
	);
	expect(booleanSentBody?.aspect_ratio).toBeUndefined();

	let enumAutoSentBody: Record<string, unknown> | undefined;
	await generateImage(
		orRoute,
		"enum auto",
		[],
		undefined,
		async (url, init) => {
			if (url.endsWith("/endpoints")) {
				return Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: {
								aspect_ratio: { type: "enum", values: ["auto", "1:1"] },
							},
						},
					],
				});
			}
			enumAutoSentBody = JSON.parse(String(init?.body)) as Record<
				string,
				unknown
			>;
			return response();
		},
		{ aspect_ratio: "auto" },
	);
	expect(enumAutoSentBody?.aspect_ratio).toBe("auto");

	await expect(
		generateImage(
			{ ...orRoute, options: {} },
			"no options",
			[],
			undefined,
			async () =>
				Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: {
								output_format: { type: "enum", values: ["png"] },
							},
						},
					],
				}),
			{ resolution: "2K" },
		),
	).rejects.toThrow("advertises no configurable");

	let errMessage = "";
	try {
		await generateImage(
			{ ...orRoute, options: {} },
			"ctrl chars",
			[],
			undefined,
			async () =>
				Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: {
								resolution: { type: "enum", values: ["1K\x1b\u009b\n2"] },
							},
						},
					],
				}),
			{ resolution: "4K" },
		);
	} catch (error) {
		errMessage = error instanceof Error ? error.message : String(error);
	}
	expect(errMessage).toContain("resolution: 1K2");
	expect(errMessage).not.toContain("\x1b");
	expect(errMessage).not.toContain("\u009b");
	expect(errMessage).not.toContain("\n");

	// OpenRouter provider_options.openrouter.aspect_ratio="auto" matches top-level "auto"
	// (omits aspect_ratio when endpoint does not list "auto" in an enum).
	let nestedAutoSentBody: Record<string, unknown> | undefined;
	await generateImage(
		orRoute,
		"nested auto",
		[],
		undefined,
		async (url, init) => {
			if (url.endsWith("/endpoints")) {
				return Response.json({
					endpoints: [
						{
							provider_tag: "pinned",
							supported_parameters: { aspect_ratio: { type: "boolean" } },
						},
					],
				});
			}
			nestedAutoSentBody = JSON.parse(String(init?.body)) as Record<
				string,
				unknown
			>;
			return response();
		},
		{ provider_options: { openrouter: { aspect_ratio: "auto" } } },
	);
	expect(nestedAutoSentBody?.aspect_ratio).toBeUndefined();

	// Non-Zod direct callers cannot bypass OpenRouter allowlists on boolean endpoints.
	expect(() =>
		resolveImageRequestOptions(orRoute, {
			resolution: "99K\u009b" as "1K",
		}),
	).toThrow("Supported resolution values");
	expect(() =>
		resolveImageRequestOptions(orRoute, {
			provider_options: { openrouter: { quality: "ultra" as "high" } },
		}),
	).toThrow("Supported quality values");
	expect(() =>
		resolveImageRequestOptions(orRoute, {
			provider_options: { openrouter: { aspect_ratio: "bad\u009bratio" } },
		}),
	).toThrow("Use 'auto' or an aspect ratio");

	// Approval preview keeps compact per-call options before long images/mask/prompt.
	let approvalRaw = "";
	const approvalTool = createImageTools({
		store: s,
		route,
		authorize: (_call, raw) => {
			approvalRaw = raw;
			return { decision: "deny", reason: "preview_check" };
		},
		fetcher: async () => response(),
	}).find((t) => t.name === "image_generate");
	if (!approvalTool) throw Error("missing image_generate tool");
	const longUrl = `https://example.com/${"a".repeat(7000)}.png`;
	await expect(
		approvalTool.executeRaw(
			JSON.stringify({
				prompt: "long prompt",
				images: [{ type: "url", url: longUrl }],
				aspect_ratio: "1:1",
				background: "transparent",
				mask: {
					type: "url",
					url: `https://example.com/${"m".repeat(1500)}.png`,
				},
				provider_options: { openai: { size: "1024x1024", quality: "high" } },
			}),
			createToolContext(),
		),
	).rejects.toThrow("preview_check");
	const previewSlice = approvalRaw.slice(0, 8192);
	expect(previewSlice).toContain('"aspect_ratio":"1:1"');
	expect(previewSlice).toContain('"background":"transparent"');
	expect(previewSlice).toContain('"quality":"high"');
	expect(previewSlice.indexOf('"provider_options"')).toBeLessThan(
		previewSlice.indexOf('"images"'),
	);
});
