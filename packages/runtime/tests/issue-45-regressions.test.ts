import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@codelia/core";
import type { McpClient } from "../src/mcp/client";
import { createMcpToolAdapter } from "../src/mcp/tooling";
import { SkillsResolver } from "../src/skills/resolver";
import { createSearchTool } from "../src/tools/search";
import {
	createPublicWebfetchLookup,
	createWebfetchTool,
} from "../src/tools/webfetch";

const createToolCtx = (signal?: AbortSignal): ToolContext => ({
	deps: Object.create(null),
	resolve: async (key) => key.create(),
	signal,
	now: () => new Date(),
});

const createTempDir = async (prefix: string): Promise<string> =>
	fs.mkdtemp(path.join(os.tmpdir(), prefix));

describe("Issue #45 regressions", () => {
	test("#45.1 SkillsResolver discovers symlinked skill dirs/files, preserves skill.dir for symlinked SKILL.md, resists cycles, and bounds depth", async () => {
		const tempRoot = await createTempDir("codelia-skills-symlink-");
		const workspace = path.join(tempRoot, "workspace");
		const externalDir = path.join(tempRoot, "external-skills", "linked-skill");
		const externalDocDir = path.join(tempRoot, "shared-manifests");
		const skillsRoot = path.join(workspace, ".agents", "skills");
		await fs.mkdir(skillsRoot, { recursive: true });
		await fs.mkdir(externalDir, { recursive: true });
		await fs.mkdir(externalDocDir, { recursive: true });

		await fs.writeFile(
			path.join(externalDir, "SKILL.md"),
			"---\nname: linked-skill\ndescription: Symlinked folder skill\n---\n# Linked\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(externalDocDir, "standalone.md"),
			"---\nname: file-linked\ndescription: Symlinked file skill\n---\n# File Linked\n",
			"utf8",
		);
		await fs.writeFile(
			path.join(externalDocDir, "unrelated-secret.txt"),
			"not part of file-linked skill",
			"utf8",
		);

		// Symlinked directory
		await fs.symlink(externalDir, path.join(skillsRoot, "linked-skill"));
		// Real directory with symlinked SKILL.md + local helper script
		const fileLinkedDir = path.join(skillsRoot, "file-linked");
		await fs.mkdir(fileLinkedDir, { recursive: true });
		await fs.writeFile(path.join(fileLinkedDir, "helper.sh"), "echo ok\n");
		await fs.symlink(
			path.join(externalDocDir, "standalone.md"),
			path.join(fileLinkedDir, "SKILL.md"),
		);
		// Symlink cycle pointing back to skillsRoot
		await fs.symlink(skillsRoot, path.join(skillsRoot, "cycle-back"));

		// Deeply nested skill beyond MAX_SKILL_TREE_DEPTH (16) should be ignored cleanly
		let deepDir = skillsRoot;
		for (let i = 0; i < 18; i += 1) {
			deepDir = path.join(deepDir, `d${i}`);
		}
		const tooDeepSkillDir = path.join(deepDir, "too-deep");
		await fs.mkdir(tooDeepSkillDir, { recursive: true });
		await fs.writeFile(
			path.join(tooDeepSkillDir, "SKILL.md"),
			"---\nname: too-deep\ndescription: Too deep\n---\n# Deep\n",
			"utf8",
		);

		try {
			await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
			const homeDir = path.join(tempRoot, "home");
			await fs.mkdir(homeDir, { recursive: true });
			const resolver = await SkillsResolver.create({
				workingDir: workspace,
				config: {
					enabled: true,
					initial: { maxEntries: 200, maxBytes: 32_768 },
					search: { defaultLimit: 8, maxLimit: 20 },
				},
				markers: [".git"],
				env: { ...process.env, HOME: homeDir },
			});
			const catalog = await resolver.getCatalog();
			const names = catalog.skills.map((s) => s.name).sort();
			expect(names).toEqual(["file-linked", "linked-skill"]);

			// Symlinked SKILL.md keeps the discovered skill directory as skill.dir
			const fileLinked = catalog.skills.find((s) => s.name === "file-linked");
			expect(fileLinked?.dir).toBe(await fs.realpath(fileLinkedDir));
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});

	test("#45.2a webfetch blocks literal private/IPv6-mapped IPs, DNS-resolved private IPs, empty/failed DNS, redirect targets, and aborts during DNS", async () => {
		// 1. Literal private / loopback / metadata / IPv6-mapped IPv4 addresses
		const tool = createWebfetchTool();
		for (const blockedUrl of [
			"http://127.0.0.1:8080/secret",
			"http://[::1]/secret",
			"http://[::ffff:127.0.0.1]/secret",
			"http://169.254.169.254/latest/meta-data/",
			"http://10.0.0.1/internal",
			"http://localhost:3000/",
			"http://service.internal/health",
		]) {
			const res = await tool.executeRaw(
				JSON.stringify({ url: blockedUrl }),
				createToolCtx(),
			);
			expect(res.type).toBe("text");
			expect(res.type === "text" && res.text).toContain("Blocked");
		}

		// 2. Pinned socket lookup blocks hostname resolving to private IP or IPv6-mapped loopback
		const lookupPrivate = createPublicWebfetchLookup(async () => [
			{ address: "127.0.0.1", family: 4 },
		]);
		await expect(
			new Promise((resolve, reject) =>
				lookupPrivate("rebind.example", {}, (err, address) =>
					err ? reject(err) : resolve(address),
				),
			),
		).rejects.toThrow("Blocked");

		const lookupV6Mapped = createPublicWebfetchLookup(async () => [
			{ address: "::ffff:127.0.0.1", family: 6 },
		]);
		await expect(
			new Promise((resolve, reject) =>
				lookupV6Mapped("v6mapped.example", {}, (err, address) =>
					err ? reject(err) : resolve(address),
				),
			),
		).rejects.toThrow("Blocked");

		// 3. Pinned lookup fails closed on empty DNS answer or DNS error
		const lookupEmpty = createPublicWebfetchLookup(async () => []);
		await expect(
			new Promise((resolve, reject) =>
				lookupEmpty("empty.example", {}, (err, address) =>
					err ? reject(err) : resolve(address),
				),
			),
		).rejects.toThrow("Blocked");

		const lookupError = createPublicWebfetchLookup(async () => {
			throw Object.assign(new Error("getaddrinfo ENOTFOUND"), {
				code: "ENOTFOUND",
			});
		});
		await expect(
			new Promise((resolve, reject) =>
				lookupError("missing.example", {}, (err, address) =>
					err ? reject(err) : resolve(address),
				),
			),
		).rejects.toThrow("ENOTFOUND");

		// 4. End-to-end tool with injected resolveHost returning private IP returns Blocked message
		const pinnedPrivateTool = createWebfetchTool({
			resolveHost: async () => [{ address: "169.254.169.254", family: 4 }],
		});
		const dnsBlockedRes = await pinnedPrivateTool.executeRaw(
			JSON.stringify({ url: "http://metadata-alias.example/" }),
			createToolCtx(),
		);
		expect(dnsBlockedRes.type).toBe("text");
		expect(dnsBlockedRes.type === "text" && dnsBlockedRes.text).toContain(
			"Blocked",
		);

		// 5. Caller abort cancels a slow DNS resolution immediately (throws AbortError)
		const slowDnsTool = createWebfetchTool({
			resolveHost: () => new Promise(() => {}),
		});
		const dnsAbort = new AbortController();
		setTimeout(() => dnsAbort.abort("cancelled-during-dns"), 20);
		await expect(
			slowDnsTool.executeRaw(
				JSON.stringify({ url: "http://slow-dns.example/", timeout_ms: 5000 }),
				createToolCtx(dnsAbort.signal),
			),
		).rejects.toMatchObject({ name: "AbortError" });

		// 6. Redirect to private IP is blocked and intermediate redirect body is cancelled
		let redirectBodyCancelled = false;
		const redirectTool = createWebfetchTool({
			fetchImpl: (async () => {
				const stream = new ReadableStream({
					cancel() {
						redirectBodyCancelled = true;
					},
				});
				return new Response(stream, {
					status: 302,
					headers: { location: "http://127.0.0.1/admin" },
				});
			}) as unknown as typeof fetch,
		});
		const redirRes = await redirectTool.executeRaw(
			JSON.stringify({ url: "https://public.example/start" }),
			createToolCtx(),
		);
		expect(redirRes.type).toBe("text");
		expect(redirRes.type === "text" && redirRes.text).toContain("Blocked");
		expect(redirectBodyCancelled).toBe(true);
	});

	test("#45.2b search honors caller AbortSignal and bounded timeout", async () => {
		const originalFetch = globalThis.fetch;
		try {
			globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
				return await new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					});
				});
			}) as unknown as typeof fetch;

			const searchTool = createSearchTool({
				defaultBackend: "ddg",
				braveApiKeyEnv: "BRAVE_API_KEY",
				timeoutMs: 30,
			});

			// Caller abort propagates AbortError
			const callerAbort = new AbortController();
			setTimeout(() => callerAbort.abort(), 10);
			await expect(
				searchTool.executeRaw(
					JSON.stringify({ query: "codelia" }),
					createToolCtx(callerAbort.signal),
				),
			).rejects.toMatchObject({ name: "AbortError" });

			// Internal timeout returns clean timeout error text
			const timeoutRes = await searchTool.executeRaw(
				JSON.stringify({ query: "codelia" }),
				createToolCtx(),
			);
			expect(timeoutRes.type).toBe("text");
			expect(timeoutRes.type === "text" && timeoutRes.text).toContain(
				"timed out",
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("#45.3 MCP tool adapter preserves valid multimodal parts, validates base64, and enforces aggregate binary budgets", async () => {
		const validPng = Buffer.from("fake-png-bytes").toString("base64");
		const validPdf = Buffer.from("%PDF-1.4\n").toString("base64");
		const fakeClient: McpClient = {
			request: async () => ({
				content: [
					{ type: "text", text: "Screenshot captured" },
					{ type: "image", data: validPng, mimeType: "image/png" },
					{ type: "audio", data: "AAAA", mimeType: "audio/mpeg" },
					{
						type: "resource",
						resource: {
							uri: "file:///report.pdf",
							mimeType: "application/pdf",
							blob: validPdf,
						},
					},
					// Invalid base64 must be omitted safely rather than breaking provider requests
					{
						type: "image",
						data: "!!!not-valid-base64!!!",
						mimeType: "image/png",
					},
				],
			}),
			notify: async () => {},
			close: async () => {},
		};
		const adapter = createMcpToolAdapter({
			serverId: "browser",
			tool: { name: "capture", description: "Capture page" },
			config: {
				id: "browser",
				source: "project",
				transport: "stdio",
				command: "echo",
				args: [],
				enabled: true,
				request_timeout_ms: 5000,
			},
			client: fakeClient,
			describeError: (err) => String(err),
		});
		const result = await adapter.executeRaw("{}", createToolCtx());
		expect(result.type).toBe("parts");
		if (result.type !== "parts") throw new Error("expected parts");
		expect(result.parts).toEqual([
			{ type: "text", text: "Screenshot captured" },
			{
				type: "image_url",
				image_url: {
					url: `data:image/png;base64,${validPng}`,
					media_type: "image/png",
				},
			},
			{ type: "text", text: "[MCP audio: audio/mpeg, 3 bytes]" },
			{
				type: "document",
				source: { data: validPdf, media_type: "application/pdf" },
			},
			{ type: "text", text: expect.stringContaining("[MCP image omitted:") },
		]);

		// Aggregate part cap (max 4 binary parts per result) omits 5th+ binary item
		const manyClient: McpClient = {
			request: async () => ({
				content: Array.from({ length: 6 }, () => ({
					type: "image",
					data: validPng,
					mimeType: "image/png",
				})),
			}),
			notify: async () => {},
			close: async () => {},
		};
		const manyAdapter = createMcpToolAdapter({
			serverId: "browser",
			tool: { name: "burst", description: "Burst screenshots" },
			config: {
				id: "browser",
				source: "project",
				transport: "stdio",
				command: "echo",
				args: [],
				enabled: true,
				request_timeout_ms: 5000,
			},
			client: manyClient,
			describeError: (err) => String(err),
		});
		const burstResult = await manyAdapter.executeRaw("{}", createToolCtx());
		expect(burstResult.type).toBe("parts");
		if (burstResult.type !== "parts") throw new Error("expected parts");
		const imageParts = burstResult.parts.filter((p) => p.type === "image_url");
		const omittedParts = burstResult.parts.filter(
			(p) => p.type === "text" && p.text.includes("[MCP image omitted:"),
		);
		expect(imageParts).toHaveLength(4);
		expect(omittedParts).toHaveLength(2);
	});
});
