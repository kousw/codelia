import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildMcpAuthBinding,
	CODELIA_MCP_AUTH_KEYCHAIN_SERVICE,
	clearStoreAcrossAllLocationsUnlocked,
	type KeychainClient,
	KeychainError,
	keychainAccountForConfigDir,
	McpAuthStore,
	mcpAuthStoreAdapter,
	providerAuthStoreAdapter,
	readAuthStorageState,
	resolveCredentialConflict,
	resolveStoragePaths,
	TaskRegistryStore,
} from "../src";
import { collectRunLogCandidatesAt } from "../src/run-log-files";

const makeTempDir = () =>
	fs.mkdtemp(path.join(os.tmpdir(), "codelia-storage-error-handling-"));

const lockedKeychain = (): KeychainClient => ({
	probe: async () => ({
		available: false,
		reason: "keychain_locked",
		message: "Keychain is locked",
	}),
	get: async () => {
		throw new KeychainError("keychain_locked", "Keychain is locked");
	},
	getSync: () => {
		throw new KeychainError("keychain_locked", "Keychain is locked");
	},
	set: async () => {
		throw new KeychainError("keychain_locked", "Keychain is locked");
	},
	delete: async () => {
		throw new KeychainError("keychain_locked", "Keychain is locked");
	},
});

const memoryKeychain = (
	initial: Record<string, string> = {},
): KeychainClient => {
	const entries = new Map<string, string>(Object.entries(initial));
	const key = (service: string, account: string) => `${service}\0${account}`;
	return {
		probe: async () => ({ available: true }),
		get: async (service, account) => entries.get(key(service, account)) ?? null,
		getSync: (service, account) => entries.get(key(service, account)) ?? null,
		set: async (service, account, secret) => {
			entries.set(key(service, account), secret);
		},
		delete: async (service, account) => entries.delete(key(service, account)),
	};
};

describe("storage silent-catch error handling", () => {
	test("clearStoreAcrossAllLocationsUnlocked fails closed when Keychain is locked and storage-state.json is corrupt", async () => {
		const root = await makeTempDir();
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			await fs.mkdir(paths.credentialsDir, { recursive: true, mode: 0o700 });
			await fs.writeFile(paths.authStateFile, "{corrupt-json", "utf8");

			await expect(
				clearStoreAcrossAllLocationsUnlocked({
					paths,
					adapter: providerAuthStoreAdapter,
					keychain: lockedKeychain(),
				}),
			).rejects.toThrow(/storage-state\.json is unreadable/i);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("resolveCredentialConflict keep_file fails closed when Keychain is locked and storage-state.json is corrupt", async () => {
		const root = await makeTempDir();
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			await fs.mkdir(paths.credentialsDir, { recursive: true, mode: 0o700 });
			await fs.writeFile(paths.authStateFile, "{corrupt-json", "utf8");
			await fs.writeFile(
				paths.authFile,
				JSON.stringify({ version: 2, providers: {} }),
				"utf8",
			);

			await expect(
				resolveCredentialConflict({
					paths,
					strategy: "keep_file",
					stores: ["auth"],
					keychain: lockedKeychain(),
					authAdapter: providerAuthStoreAdapter,
					mcpAdapter: mcpAuthStoreAdapter,
				}),
			).rejects.toThrow(/Cannot remove superseded Keychain entry/i);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("McpAuthStore records keyring active_backend on v1 drop and clears mcp_reauth_required on reauth", async () => {
		const root = await makeTempDir();
		try {
			const paths = resolveStoragePaths({ rootOverride: root });
			await fs.mkdir(paths.credentialsDir, { recursive: true, mode: 0o700 });
			const account = keychainAccountForConfigDir(paths.configDir);
			const keychain = memoryKeychain({
				[`${CODELIA_MCP_AUTH_KEYCHAIN_SERVICE}\0${account}`]: JSON.stringify({
					version: 1,
					servers: {
						legacy: {
							access_token: "tok",
							token_type: "Bearer",
						},
					},
				}),
			});

			const store = new McpAuthStore(paths, {
				storageMode: "keyring",
				keychain,
			});
			const loaded = await store.load();
			expect(loaded.servers).toEqual({});

			const stateAfterDrop = await readAuthStorageState(paths.authStateFile);
			expect(stateAfterDrop?.active_backend).toBe("keyring");
			expect(stateAfterDrop?.mcp_reauth_required).toEqual(["legacy"]);

			// Re-authenticating the server clears mcp_reauth_required via clearReauthenticatedServers.
			await store.update((current) => {
				current.servers.legacy = {
					binding: buildMcpAuthBinding({
						resourceUri: "https://example.com/mcp",
					}),
					tokens: { access_token: "fresh-tok", token_type: "Bearer" },
				};
			});
			const stateAfterReauth = await readAuthStorageState(paths.authStateFile);
			expect(stateAfterReauth?.active_backend).toBe("keyring");
			expect(stateAfterReauth?.mcp_reauth_required).toBeUndefined();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("collectRunLogCandidatesAt treats ENOTDIR as missing and propagates non-ENOENT lstat errors", async () => {
		const root = await makeTempDir();
		try {
			// Regular file at a date directory triggers ENOTDIR -> treated as missing (empty result).
			await fs.mkdir(path.join(root, "2026", "02"), { recursive: true });
			await fs.writeFile(path.join(root, "2026", "02", "08"), "not-a-dir");
			expect(
				await collectRunLogCandidatesAt(root, ["2026/02/08/run-1.jsonl"]),
			).toEqual([]);

			if (process.platform === "win32") return;
			// A symlink loop triggers ELOOP (non-ENOENT/ENOTDIR) on lstat traversal.
			const loopParent = path.join(root, "2026", "02", "09");
			await fs.symlink(loopParent, loopParent);
			await expect(
				collectRunLogCandidatesAt(root, ["2026/02/09/run-1.jsonl"]),
			).rejects.toThrow();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("TaskRegistryStore.get propagates corrupt JSON while list skips corrupt and invalid records with warnings", async () => {
		const root = await makeTempDir();
		try {
			const warnings: string[] = [];
			const store = new TaskRegistryStore(root, {
				onWarning: (msg) => warnings.push(msg),
			});
			const now = "2026-02-08T00:00:00.000Z";
			await store.upsert({
				version: 1,
				task_id: "good-task",
				kind: "shell",
				workspace_mode: "live_workspace",
				state: "completed",
				owner_runtime_id: "runtime-1",
				owner_pid: 12345,
				created_at: now,
				updated_at: now,
				key: "k1",
			});
			await fs.writeFile(
				path.join(root, "corrupt-task.json"),
				"{not-valid-json",
				"utf8",
			);
			await fs.writeFile(
				path.join(root, "invalid-schema.json"),
				JSON.stringify({ version: 1, task_id: 123 }),
				"utf8",
			);

			await expect(store.get("corrupt-task")).rejects.toThrow();
			expect(await store.get("invalid-schema")).toBeNull();
			const listed = await store.list();
			expect(listed.map((t) => t.task_id)).toEqual(["good-task"]);
			expect(warnings.some((w) => w.includes("corrupt-task.json"))).toBe(true);
			expect(warnings.some((w) => w.includes("invalid-schema.json"))).toBe(
				true,
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
