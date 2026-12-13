import { describe, expect, test } from "bun:test";
import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeReviewInspection } from "../src/permissions/review-inspector";
import { directoryIdentity } from "../src/permissions/shell-backend";
import { buildResumeDiff } from "../src/rpc/resume-context";
import { SkillsResolver } from "../src/skills/resolver";

const makeTempDir = () =>
	fs.mkdtemp(path.join(os.tmpdir(), "codelia-runtime-error-handling-"));

const DEFAULT_SKILLS_CONFIG = {
	enabled: true,
	initial: { maxEntries: 200, maxBytes: 32 * 1024 },
	search: { defaultLimit: 8, maxLimit: 20 },
};

describe("runtime silent-catch error handling", () => {
	test("buildResumeDiff distinguishes missing vs unreadable skill files", async () => {
		if (process.platform === "win32") return;
		const root = await makeTempDir();
		try {
			const missingPath = path.join(root, "missing-skill", "SKILL.md");
			const loopPath = path.join(root, "loop-skill.md");
			await fs.symlink(loopPath, loopPath);

			const diff = await buildResumeDiff(
				{
					codelia_resume_context: {
						schema_version: 1,
						workspace_root: root,
						loaded_skills: [
							{ path: missingPath, mtime_ms: 1000 },
							{ path: loopPath, mtime_ms: 1000 },
						],
					},
				},
				{
					lastUiContext: null,
					agentsResolver: null,
					skillsResolver: null,
					mcpCatalogDigest: null,
					runtimeWorkingDir: root,
					runtimeSandboxRoot: root,
					approvalMode: null,
					currentModelProvider: null,
					currentModelName: null,
					systemPrompt: null,
				},
			);

			expect(diff?.summary).toContain(
				`Loaded skill file missing since save: ${missingPath}`,
			);
			expect(diff?.summary).toContain(
				`Loaded skill file unreadable since save: ${loopPath}`,
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("SkillsResolver records and deduplicates non-ENOENT readdir failures in catalog.errors", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const root = await makeTempDir();
		const blockedDir = path.join(root, ".agents", "skills", "blocked-skill");
		try {
			await fs.writeFile(path.join(root, ".git"), "", "utf8");
			await fs.mkdir(blockedDir, { recursive: true });
			const canonicalBlockedDir = realpathSync(blockedDir);
			await fs.chmod(blockedDir, 0o000);

			// Set HOME === root so repo skills dir and user skills dir overlap and test deduplication.
			const resolver = await SkillsResolver.create({
				workingDir: root,
				config: DEFAULT_SKILLS_CONFIG,
				env: { HOME: root },
			});
			const catalog = await resolver.getCatalog();
			const matching = catalog.errors.filter(
				(entry) =>
					(entry.path === canonicalBlockedDir || entry.path === blockedDir) &&
					entry.message.includes("readdir failed:"),
			);
			expect(matching).toHaveLength(1);
		} finally {
			await fs.chmod(blockedDir, 0o700).catch(() => undefined);
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("review-inspector grep marks results truncated when an existing subdirectory is unreadable", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		const root = await makeTempDir();
		const canonicalRoot = realpathSync(root);
		const unreadableSubdir = path.join(canonicalRoot, "locked");
		try {
			await fs.writeFile(
				path.join(canonicalRoot, "visible.txt"),
				"hello needle\n",
				"utf8",
			);
			await fs.mkdir(unreadableSubdir, { recursive: true });
			await fs.chmod(unreadableSubdir, 0o000);

			const ctx = {
				workspace: canonicalRoot,
				workspaceIdentity: directoryIdentity(canonicalRoot),
				cwd: canonicalRoot,
				privateResources: [],
				privatePathPatterns: [],
				containsCredential: () => false,
			};

			const { result: rootGrep } = await executeReviewInspection(
				{
					kind: "grep",
					path: ".",
					start_line: null,
					end_line: null,
					pattern: "needle",
				},
				ctx,
				new Map(),
			);
			expect(rootGrep.status).toBe("ok");
			expect(rootGrep.truncated).toBe(true);
		} finally {
			await fs.chmod(unreadableSubdir, 0o700).catch(() => undefined);
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
