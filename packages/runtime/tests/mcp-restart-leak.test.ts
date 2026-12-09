import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SERVER_NAME, SERVER_VERSION } from "../src/constants";
import type { McpClient } from "../src/mcp/client";
import { McpManager } from "../src/mcp/manager";

const createTempDir = async (prefix: string): Promise<string> =>
	fs.mkdtemp(path.join(os.tmpdir(), prefix));

describe("McpManager.start re-start serialization", () => {
	test("serializes OAuth re-start without leaking connected clients and sends SERVER_NAME/SERVER_VERSION", async () => {
		const tempRoot = await createTempDir("codelia-mcp-restart-");
		const prevConfigPath = process.env.CODELIA_CONFIG_PATH;
		const configDir = path.join(tempRoot, ".codelia");
		await fs.mkdir(configDir, { recursive: true });
		const configPath = path.join(configDir, "config.json");
		await fs.writeFile(
			configPath,
			JSON.stringify({
				version: 1,
				mcp: {
					servers: {
						local_stdio: {
							transport: "stdio",
							command: "echo",
						},
					},
				},
			}),
			"utf8",
		);
		process.env.CODELIA_CONFIG_PATH = configPath;

		let createCount = 0;
		let closeCount = 0;
		let seenClientInfo: unknown = null;
		const manager = new McpManager({
			workingDir: tempRoot,
			log: () => {},
		});
		const managerInternal = manager as unknown as {
			createClient: () => Promise<McpClient>;
		};
		managerInternal.createClient = async () => {
			createCount += 1;
			return {
				request: async (method: string, params?: unknown) => {
					if (method === "initialize") {
						seenClientInfo = (params as { clientInfo?: unknown })?.clientInfo;
						return {
							protocolVersion: "2025-11-25",
							capabilities: { tools: {} },
						};
					}
					if (method === "tools/list") {
						return { tools: [] };
					}
					return {};
				},
				notify: async () => {},
				close: async () => {
					closeCount += 1;
				},
			};
		};

		try {
			await manager.start();
			expect(createCount).toBe(1);
			expect(seenClientInfo).toEqual({
				name: SERVER_NAME,
				version: SERVER_VERSION,
			});

			await manager.start({
				requestOAuthTokens: async () => null,
			});
			expect(createCount).toBe(1);
			expect(closeCount).toBe(0);
			expect(manager.list().servers[0]?.state).toBe("ready");
		} finally {
			await manager.close();
			if (prevConfigPath === undefined) delete process.env.CODELIA_CONFIG_PATH;
			else process.env.CODELIA_CONFIG_PATH = prevConfigPath;
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
		expect(closeCount).toBe(1);
	});
});
