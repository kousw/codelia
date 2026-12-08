import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalDispatcher } from "../src/permissions/dispatch";
import { requireLocalShellEvidence } from "../src/permissions/review-evidence";
import { ReviewFailureError } from "../src/permissions/review-failure";
import {
	clipUtf8,
	executeReviewInspection,
	type InspectedBinding,
} from "../src/permissions/review-inspector";
import {
	containsPrivateReviewFileUrl,
	hasDisallowedReviewControls,
	isPrivateReviewFileUrl,
} from "../src/permissions/review-privacy";
import { analyzeShell } from "../src/permissions/shell-analysis";
import { directoryIdentity, fixedBash } from "../src/permissions/shell-backend";

const makeShellReviewRequest = (
	id: string,
	source: string,
	workspace: string,
) => {
	const invocation = fixedBash(source);
	return {
		id,
		owner: "sess-1",
		origin: "parent_agent" as const,
		subject: "shell",
		registration: "builtin.shell/1",
		authorityVersion: "v1",
		intentVersion: "i1",
		connectionGeneration: "c1",
		input: JSON.stringify({
			invocation,
			analysis: analyzeShell(invocation),
			reviewPrivatePaths: [],
			protection: {
				profile: "investigation",
				root: workspace,
				cwd: workspace,
				writeRoots: [],
				stdin: "closed",
			},
		}),
	};
};

describe("Issue #35 regressions", () => {
	test("#35.1 inspection-round review_evidence_credential preserves private_evidence confirmation fallback", async () => {
		let sawPrivacyWithheld = false;
		const dispatcher = new ApprovalDispatcher({
			review: {
				categories: ["local_shell"],
				buildEvidence: async () => ({ command: "echo hello" }),
				review: async () => {
					throw new ReviewFailureError(
						"review_evidence_credential",
						undefined,
						"reviewer_packet",
					);
				},
			},
			confirmation: {
				confirm: async (prompt) => {
					if (prompt.reviewWithheldForPrivacy) {
						sawPrivacyWithheld = true;
					}
					return { requestId: prompt.requestId, choice: "allow_once" };
				},
			},
		});
		const result = await dispatcher.dispatch({
			request: {
				id: "req-inspect-cred",
				owner: "sess-1",
				origin: "parent_agent",
				subject: "shell",
				registration: "shell",
				input: JSON.stringify({ command: "echo hello" }),
				authorityVersion: "v1",
				intentVersion: "i1",
				connectionGeneration: "c1",
			},
			evaluate: () => ({
				valid: true,
				owned: true,
				registered: true,
				enforceable: true,
				profile: "development",
				requested: [],
				ceiling: [],
				granted: [],
				reviewCategory: "local_shell",
			}),
			stillCurrent: () => true,
			preview: () => "echo hello",
			execute: () => "executed",
		});

		expect(sawPrivacyWithheld).toBe(true);
		expect(result).toBe("executed");
	});

	test("#35.2 clipUtf8 never splits UTF-16 surrogate pairs", () => {
		const text = "a😀b😀c";
		for (let limit = 0; limit <= Buffer.byteLength(text, "utf8") + 2; limit++) {
			const clipped = clipUtf8(text, limit);
			expect(Buffer.byteLength(clipped.text, "utf8")).toBeLessThanOrEqual(
				limit,
			);
			for (let i = 0; i < clipped.text.length; i++) {
				const code = clipped.text.charCodeAt(i);
				if (code >= 0xd800 && code <= 0xdbff) {
					const next = clipped.text.charCodeAt(i + 1);
					expect(next).toBeGreaterThanOrEqual(0xdc00);
					expect(next).toBeLessThanOrEqual(0xdfff);
					i += 1;
				} else {
					expect(code < 0xdc00 || code > 0xdfff).toBe(true);
				}
			}
		}
		expect(clipUtf8("a😀", 4)).toEqual({ text: "a", clipped: true });
		expect(clipUtf8("😀😀", 5)).toEqual({ text: "😀", clipped: true });
	});

	test("#35.3 privacy predicate parity rejects U+2028/U+2029 and fails closed on invalid and unparseable file:// URLs", async () => {
		expect(hasDisallowedReviewControls("hello\u2028world")).toBe(true);
		expect(hasDisallowedReviewControls("hello\u2029world")).toBe(true);
		expect(hasDisallowedReviewControls("hello\t\r\nworld")).toBe(false);

		expect(
			isPrivateReviewFileUrl(
				new URL("file://remote-host/etc/passwd"),
				() => false,
			),
		).toBe(true);

		expect(
			containsPrivateReviewFileUrl("see file://[::1/secret.txt", () => false),
		).toBe(true);
		expect(
			containsPrivateReviewFileUrl("see https://example.com/ok", () => false),
		).toBe(false);

		const workspace = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), "codelia-issue35-")),
		);
		const intent = {
			original: "run echo",
			corrections: [],
			earlierGoalSteers: [],
		};
		try {
			expect(() =>
				requireLocalShellEvidence(
					makeShellReviewRequest("req-zl", "echo line1\u2028line2", workspace),
					workspace,
					intent,
				),
			).toThrow("review_evidence_unsupported_characters");

			expect(() =>
				requireLocalShellEvidence(
					makeShellReviewRequest(
						"req-file-url-remote",
						"echo file://remote-host/etc/passwd",
						workspace,
					),
					workspace,
					intent,
				),
			).toThrow("review_evidence_private_path");

			expect(() =>
				requireLocalShellEvidence(
					makeShellReviewRequest(
						"req-file-url-malformed",
						"echo file://[::1/etc/passwd",
						workspace,
					),
					workspace,
					intent,
				),
			).toThrow("review_evidence_private_path");

			// review-inspector also withholds files containing unparseable file:// URLs
			await fs.writeFile(
				path.join(workspace, "notes.txt"),
				"ref file://[::1/etc/passwd\n",
				"utf8",
			);
			const bindings = new Map<string, InspectedBinding>();
			const inspected = await executeReviewInspection(
				{
					kind: "read_file",
					path: "notes.txt",
					start_line: null,
					end_line: null,
					pattern: null,
				},
				{
					workspace,
					workspaceIdentity: directoryIdentity(workspace),
					cwd: workspace,
					privateResources: [],
					privatePathPatterns: [],
					containsCredential: () => false,
				},
				bindings,
			);
			expect(inspected.result.status).toBe("withheld_privacy");
		} finally {
			await fs.rm(workspace, { recursive: true, force: true });
		}
	});
});
