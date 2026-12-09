import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildHookSubprocessEnv,
	clipUtf8,
	executeHookCommand,
	HOOK_MAX_FEEDBACK_PER_HOOK_BYTES,
	HOOK_MAX_FEEDBACK_TOTAL_BYTES,
	HOOK_MAX_STDIN_BYTES,
	HookRunner,
	MAX_INFLIGHT_NOTIFICATIONS,
	type ResolvedHookHandler,
	sanitizeFeedbackText,
	serializeHookPayload,
} from "../src/hooks";

const makeScript = async (
	dir: string,
	name: string,
	body: string,
): Promise<string> => {
	const file = path.join(dir, name);
	await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	return file;
};

describe("runtime hooks executor & runner", () => {
	let tempRoot: string;
	let workspaceDir: string;
	let binDir: string;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		tempRoot = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), "codelia-hooks-exec-")),
		);
		const fakeHome = path.join(tempRoot, "home");
		workspaceDir = path.join(tempRoot, "workspace");
		binDir = path.join(tempRoot, "hooks-bin");
		await fs.mkdir(fakeHome, { recursive: true, mode: 0o700 });
		await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(binDir, { recursive: true, mode: 0o700 });
		savedEnv = {
			HOME: process.env.HOME,
			XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
			XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
			XDG_DATA_HOME: process.env.XDG_DATA_HOME,
			CODELIA_CONFIG_PATH: process.env.CODELIA_CONFIG_PATH,
		};
		process.env.HOME = fakeHome;
		process.env.XDG_CONFIG_HOME = path.join(fakeHome, ".config");
		process.env.XDG_CACHE_HOME = path.join(fakeHome, ".cache");
		process.env.XDG_DATA_HOME = path.join(fakeHome, ".local", "share");
		delete process.env.CODELIA_CONFIG_PATH;
	});

	afterEach(async () => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	test("buildHookSubprocessEnv strips secrets and loader hooks while injecting hook metadata", () => {
		const env = buildHookSubprocessEnv("PreToolUse", workspaceDir, {
			PATH: "/usr/bin:/bin",
			HOME: "/Users/example",
			OPENAI_API_KEY: "sk-live-secret-1234567890",
			ANTHROPIC_API_KEY: "sk-ant-secret-1234567890",
			CUSTOM_TOKEN: "tok-secret",
			BASH_ENV: "/tmp/evil.sh",
			LD_PRELOAD: "/tmp/evil.so",
			CODELIA_DEBUG: "all",
			SAFE_VAR: "hello",
		});
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.CUSTOM_TOKEN).toBeUndefined();
		expect(env.BASH_ENV).toBeUndefined();
		expect(env.LD_PRELOAD).toBeUndefined();
		expect(env.CODELIA_DEBUG).toBeUndefined();
		expect(env.SAFE_VAR).toBe("hello");
		expect(env.CODELIA_PROJECT_DIR).toBe(workspaceDir);
		expect(env.CODELIA_HOOK_EVENT).toBe("PreToolUse");
		expect(env.PATH).toBe("/usr/bin:/bin");
	});

	test("executeHookCommand handles exit 0, JSON block/allow-ignored, exit 2, errors, timeout, and stdout cap", async () => {
		const allowScript = await makeScript(binDir, "allow.sh", "cat >/dev/null");
		const jsonBlockScript = await makeScript(
			binDir,
			"json-block.sh",
			`cat >/dev/null\nprintf '%s' '{"decision":"block","reason":"no force push","continue":false}'`,
		);
		const allowIgnoredScript = await makeScript(
			binDir,
			"allow-ignored.sh",
			`cat >/dev/null\nprintf '%s' '{"updatedInput":{"x":1},"hookSpecificOutput":{"permissionDecision":"allow"}}'`,
		);
		const exit2Script = await makeScript(
			binDir,
			"exit2.sh",
			`cat >/dev/null\necho "blocked via stderr" >&2\nexit 2`,
		);
		const badJsonScript = await makeScript(
			binDir,
			"bad-json.sh",
			`cat >/dev/null\nprintf '{not json'`,
		);
		const hugeStdoutScript = await makeScript(
			binDir,
			"huge.sh",
			`cat >/dev/null\nhead -c 70000 /dev/zero | tr '\\0' 'a'`,
		);
		const slowScript = await makeScript(
			binDir,
			"slow.sh",
			`cat >/dev/null\nsleep 5`,
		);

		const run = (command: string, timeoutMs = 5_000) =>
			executeHookCommand({
				handler: {
					event: "PreToolUse",
					command,
					timeoutMs,
					onError: "ignore",
				},
				stdinJson: JSON.stringify({ hook_event_name: "PreToolUse" }),
				workspaceRoot: workspaceDir,
			});

		expect((await run(allowScript)).kind).toBe("allow");
		// Inline shell commands work directly via the clean platform shell.
		expect(
			(
				await run(
					`cat >/dev/null && printf '%s' '{"additionalContext":"inline ok"}'`,
				)
			).kind,
		).toBe("allow");

		const jsonBlock = await run(jsonBlockScript);
		expect(jsonBlock.kind).toBe("block");
		if (jsonBlock.kind === "block") {
			expect(jsonBlock.reason).toBe("no force push");
			expect(jsonBlock.stopTurn).toBe(true);
		}

		const allowIgnored = await run(allowIgnoredScript);
		expect(allowIgnored.kind).toBe("allow");
		if (allowIgnored.kind === "allow") {
			expect(allowIgnored.parsed?.ignoredFields).toEqual([
				"updatedInput",
				"hookSpecificOutput.permissionDecision:allow",
			]);
		}

		const exit2 = await run(exit2Script);
		expect(exit2.kind).toBe("block");
		if (exit2.kind === "block") {
			expect(exit2.reason).toBe("blocked via stderr");
			expect(exit2.stopTurn).toBe(false);
		}

		expect(await run(badJsonScript)).toMatchObject({
			kind: "error",
			code: "invalid_json_stdout",
		});
		expect(await run(hugeStdoutScript)).toMatchObject({
			kind: "error",
			code: "stdout_exceeded_limit",
		});
		expect(await run(slowScript, 150)).toMatchObject({
			kind: "error",
			code: "timeout",
		});
	});

	test("serializeHookPayload compacts large tool_input while keeping valid JSON and path metadata", () => {
		const bigWrite = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "PreToolUse",
			tool_name: "write",
			tool_input: {
				file_path: "src/big.ts",
				content: "x".repeat(200_000),
			},
		});
		expect(bigWrite.ok).toBe(true);
		if (bigWrite.ok) {
			expect(Buffer.byteLength(bigWrite.json, "utf8")).toBeLessThanOrEqual(
				HOOK_MAX_STDIN_BYTES,
			);
			const parsed = JSON.parse(bigWrite.json) as Record<string, unknown>;
			expect(parsed.tool_input_truncated).toBe(true);
			expect((parsed.tool_input as Record<string, unknown>).file_path).toBe(
				"src/big.ts",
			);
		}

		// Still enforces hard cap when payload cannot fit even after compaction.
		const uncompactable = serializeHookPayload(
			{
				schema_version: 1,
				hook_event_name: "Stop",
				outcome: "a".repeat(2_000),
			},
			512,
		);
		expect(uncompactable).toEqual({
			ok: false,
			code: "stdin_payload_too_large",
		});
	});

	test("HookRunner enforces on_error deny/ignore, redacts credentials in feedback, and short-circuits", async () => {
		const calls: string[] = [];
		const warnings: string[] = [];
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			warn: (msg) => warnings.push(msg),
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "shell",
							command: "first",
							timeoutMs: 1_000,
							onError: "deny",
						},
						{
							event: "PreToolUse",
							matcher: "shell",
							command: "second",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
					PostToolUse: [
						{
							event: "PostToolUse",
							matcher: "edit",
							command: "fmt",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
					Stop: [
						{
							event: "Stop",
							command: "on-stop",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				calls.push(opts.handler.command);
				if (opts.handler.command === "first") {
					return { kind: "error", durationMs: 5, code: "timeout" };
				}
				if (opts.handler.command === "fmt") {
					return {
						kind: "allow",
						durationMs: 3,
						parsed: {
							additionalContext: "OPENAI_API_KEY=sk-secret-value-1234567890",
						},
					};
				}
				if (opts.handler.command === "on-stop") {
					return {
						kind: "block",
						durationMs: 2,
						reason: "try to block stop",
						stopTurn: false,
					};
				}
				return { kind: "allow", durationMs: 1 };
			},
		});

		expect(runner.hasHooksForTool("shell")).toBe(true);
		expect(runner.hasHooksForTool("edit")).toBe(true);
		expect(runner.hasHooksForTool("read")).toBe(false);

		const pre = await runner.beforeTool({
			toolUseId: "u1",
			toolName: "shell",
			toolKind: "builtin",
			actor: "parent",
			rawArgs: JSON.stringify({ command: "echo hi" }),
			sandboxMode: "workspace-write",
			sessionId: "s1",
			runId: "r1",
		});
		expect(pre.blocked).toBe(true);
		if (pre.blocked) {
			expect(pre.reason).toContain("timeout");
		}
		expect(calls).toEqual(["first"]); // short-circuited before "second"

		const post = await runner.afterTool({
			toolUseId: "u2",
			toolName: "edit",
			toolKind: "builtin",
			actor: "parent",
			rawArgs: JSON.stringify({ file_path: "a.ts" }),
			toolResponse: "ok",
			isError: false,
			durationMs: 10,
			sandboxMode: "workspace-write",
			sessionId: "s1",
			runId: "r1",
		});
		expect(post.feedback).toBe(
			"[hook:PostToolUse] [redacted: potential credential material]",
		);

		await runner.runStop(
			{
				outcome: "completed",
				terminationReason: "normal",
				sandboxMode: "workspace-write",
				sessionId: "s1",
				runId: "r1",
			},
			{ awaitCompletion: true },
		);
		expect(warnings.some((w) => w.includes("observe-only"))).toBe(true);
	});

	test("PreToolUse continue:false alone blocks the tool and stops the turn", async () => {
		const stopOnlyScript = await makeScript(
			binDir,
			"stop-only.sh",
			`cat >/dev/null\nprintf '%s' '{"continue":false,"stopReason":"halt now"}'`,
		);
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "shell",
							command: stopOnlyScript,
							timeoutMs: 5_000,
							onError: "ignore",
						},
					],
				},
			},
		});
		const pre = await runner.beforeTool({
			toolUseId: "u-stop",
			toolName: "shell",
			toolKind: "builtin",
			actor: "parent",
			rawArgs: JSON.stringify({ command: "echo hi" }),
			sandboxMode: "workspace-write",
			sessionId: "s1",
			runId: "r1",
		});
		expect(pre).toEqual({
			blocked: true,
			reason: "[hook:PreToolUse] halt now",
			stopTurn: true,
		});
	});

	test("serializeHookPayload preserves all array elements and deep keys while compacting only oversized strings", () => {
		// Build an array with 80 items (>64) where the last item carries a sensitive path,
		// plus a deeply nested (>8 levels) object and a huge string leaf.
		const edits = Array.from({ length: 80 }, (_, idx) => ({
			file_path: idx === 79 ? ".env.production" : `src/file-${idx}.ts`,
			patch: idx === 0 ? "z".repeat(200_000) : "small",
		}));
		const deep = {
			l1: {
				l2: {
					l3: {
						l4: {
							l5: {
								l6: {
									l7: {
										l8: {
											l9: {
												l10: { target_path: "/etc/secret-target" },
											},
										},
									},
								},
							},
						},
					},
				},
			},
		};
		const serialized = serializeHookPayload({
			schema_version: 1,
			hook_event_name: "PreToolUse",
			tool_name: "apply_patch",
			tool_input: { edits, deep },
		});
		expect(serialized.ok).toBe(true);
		if (serialized.ok) {
			expect(Buffer.byteLength(serialized.json, "utf8")).toBeLessThanOrEqual(
				HOOK_MAX_STDIN_BYTES,
			);
			const parsed = JSON.parse(serialized.json) as {
				tool_input_truncated?: boolean;
				tool_input: {
					edits: Array<{ file_path: string; patch: string }>;
					deep: {
						l1: {
							l2: {
								l3: {
									l4: {
										l5: {
											l6: {
												l7: {
													l8: {
														l9: { l10: { target_path: string } };
													};
												};
											};
										};
									};
								};
							};
						};
					};
				};
			};
			expect(parsed.tool_input_truncated).toBe(true);
			expect(parsed.tool_input.edits).toHaveLength(80);
			expect(parsed.tool_input.edits[79]?.file_path).toBe(".env.production");
			expect(
				parsed.tool_input.deep.l1.l2.l3.l4.l5.l6.l7.l8.l9.l10.target_path,
			).toBe("/etc/secret-target");
		}
	});

	test("PostToolUse continues running later handlers after 8 KiB feedback cap and enforces 4 KiB per-hook cap including prefix", async () => {
		const executed: string[] = [];
		const makeHandler = (cmd: string): ResolvedHookHandler => ({
			event: "PostToolUse",
			matcher: "edit",
			command: cmd,
			timeoutMs: 1_000,
			onError: "ignore",
		});
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PostToolUse: [
						makeHandler("h1"),
						makeHandler("h2"),
						makeHandler("h3"),
						makeHandler("formatter-after-cap"),
					],
				},
			},
			execute: async (opts) => {
				executed.push(opts.handler.command);
				if (opts.handler.command === "formatter-after-cap") {
					return { kind: "allow", durationMs: 1 };
				}
				return {
					kind: "allow",
					durationMs: 1,
					parsed: {
						additionalContext: `${opts.handler.command}:${"a".repeat(6_000)}`,
					},
				};
			},
		});

		const post = await runner.afterTool({
			toolUseId: "u-post-cap",
			toolName: "edit",
			toolKind: "builtin",
			actor: "parent",
			rawArgs: JSON.stringify({ file_path: "a.ts" }),
			toolResponse: "ok",
			isError: false,
			durationMs: 5,
			sandboxMode: "workspace-write",
			sessionId: "s1",
			runId: "r1",
		});
		// All 4 handlers ran even though total feedback filled after h1+h2.
		expect(executed).toEqual(["h1", "h2", "h3", "formatter-after-cap"]);
		expect(post.feedback).toBeDefined();
		const lines = (post.feedback ?? "").split("\n");
		for (const line of lines) {
			expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(
				HOOK_MAX_FEEDBACK_PER_HOOK_BYTES,
			);
		}
		expect(Buffer.byteLength(post.feedback ?? "", "utf8")).toBeLessThanOrEqual(
			HOOK_MAX_FEEDBACK_TOTAL_BYTES,
		);
	});

	test("Notification redacts credentials in title/fallback, enforces concurrency cap, warns on block, and drains", async () => {
		const warnings: string[] = [];
		const payloads: Array<Record<string, unknown>> = [];
		const gates: Array<() => void> = [];
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			warn: (msg) => warnings.push(msg),
			config: {
				hasEnabledHooks: true,
				hooks: {
					Notification: [
						{
							event: "Notification",
							matcher: "*",
							command: "notify",
							timeoutMs: 1_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				const payload = JSON.parse(opts.stdinJson) as Record<string, unknown>;
				payloads.push(payload);
				if (payload.notification_type === "permission_prompt") {
					await new Promise<void>((resolve) => {
						gates.push(resolve);
					});
				}
				return {
					kind: "block",
					durationMs: 1,
					reason: "ignored block",
					stopTurn: false,
				};
			},
		});

		// Credential in title + empty message must both be redacted (not fall back to raw title).
		await runner.emitNotification(
			{
				notificationType: "run_error",
				title: "Error OPENAI_API_KEY=sk-live-secret-1234567890",
				message: "   ",
				sandboxMode: "workspace-write",
				sessionId: "s1",
				runId: "r1",
			},
			{ awaitCompletion: true },
		);
		expect(payloads[0]?.title).toBe(
			"[redacted: potential credential material]",
		);
		expect(payloads[0]?.message).toBe(
			"[redacted: potential credential material]",
		);
		expect(
			warnings.some((w) => w.includes("Notification blocking is observe-only")),
		).toBe(true);

		// Concurrency cap: fire MAX_INFLIGHT_NOTIFICATIONS + 2 background notifications; only cap execute.
		for (let i = 0; i < MAX_INFLIGHT_NOTIFICATIONS + 2; i += 1) {
			void runner.emitNotification({
				notificationType: "permission_prompt",
				title: `Prompt ${i}`,
				message: `Allow ${i}`,
				sandboxMode: "workspace-write",
				sessionId: "s1",
				runId: "r1",
			});
		}
		// Let microtasks enter execute().
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(gates).toHaveLength(MAX_INFLIGHT_NOTIFICATIONS);

		// Release all gated notifications and ensure drain() waits cleanly.
		let drained = false;
		const drainPromise = runner.drain(5_000).then(() => {
			drained = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drained).toBe(false);
		for (const release of gates) release();
		await drainPromise;
		expect(drained).toBe(true);
	});

	test("clipUtf8 preserves complete multi-byte characters at boundary and never emits replacement chars", () => {
		// "あ" is 3 UTF-8 bytes; "あああああああ" is 21 bytes; suffix "...[truncated]" is 14 bytes.
		// At 20 bytes budget, 20 - 14 = 6 bytes fits "ああ" completely without corruption.
		const exact = clipUtf8("あああああああ", 20);
		expect(exact).toBe("ああ...[truncated]");
		expect(exact.includes("\uFFFD")).toBe(false);
		expect(Buffer.byteLength(exact, "utf8")).toBeLessThanOrEqual(20);

		// At 19 bytes (budget 5 bytes), second "あ" doesn't fit -> cleanly trimmed to "あ".
		const partial = clipUtf8("あああああああ", 19);
		expect(partial).toBe("あ...[truncated]");
		expect(partial.includes("\uFFFD")).toBe(false);

		// When maxBytes <= suffixBytes (e.g. 5 bytes), cleanly trims to "あ" (3 bytes).
		const tiny = clipUtf8("あああああああ", 5);
		expect(tiny).toBe("あ");
		expect(tiny.includes("\uFFFD")).toBe(false);
	});

	test("awaitCompletion enforces maxWaitMs hard cap even when executor ignores abort, and aborts before launch", async () => {
		let releaseSlow: (() => void) | undefined;
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					Stop: [
						{
							event: "Stop",
							command: "stubborn",
							timeoutMs: 5_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async () => {
				// Deliberately ignore abort signal to verify awaitBounded hard timeout.
				await new Promise<void>((resolve) => {
					releaseSlow = resolve;
				});
				return { kind: "allow", durationMs: 200 };
			},
		});

		const started = performance.now();
		await runner.runStop(
			{
				outcome: "completed",
				terminationReason: "normal",
				sandboxMode: "workspace-write",
				sessionId: "s1",
				runId: "r1",
			},
			{ awaitCompletion: true, maxWaitMs: 25 },
		);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(150);
		releaseSlow?.();
		await runner.drain(1_000);

		// Already-aborted signal short-circuits before spawning.
		const abortCtrl = new AbortController();
		abortCtrl.abort();
		const abortedOutcome = await executeHookCommand({
			handler: {
				event: "PreToolUse",
				command: "sleep 5",
				timeoutMs: 5_000,
				onError: "ignore",
			},
			stdinJson: "{}",
			workspaceRoot: workspaceDir,
			signal: abortCtrl.signal,
		});
		expect(abortedOutcome).toMatchObject({ kind: "error", code: "aborted" });
	});

	test("executor settles promptly even when a background descendant keeps stdio open, and drain() aborts timed-out hooks", async () => {
		const started = performance.now();
		const bgOutcome = await executeHookCommand({
			handler: {
				event: "Notification",
				command: "cat >/dev/null; sleep 3 & exit 0",
				timeoutMs: 5_000,
				onError: "ignore",
			},
			stdinJson: "{}",
			workspaceRoot: workspaceDir,
		});
		const elapsed = performance.now() - started;
		expect(bgOutcome.kind).toBe("allow");
		expect(elapsed).toBeLessThan(1_000);

		// drain() timeout aborts still-running background observer hooks.
		let sawAbort = false;
		const drainRunner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					Stop: [
						{
							event: "Stop",
							command: "slow-stop",
							timeoutMs: 10_000,
							onError: "ignore",
						},
					],
				},
			},
			execute: async (opts) => {
				await new Promise<void>((resolve) => {
					opts.signal?.addEventListener(
						"abort",
						() => {
							sawAbort = true;
							resolve();
						},
						{ once: true },
					);
				});
				return { kind: "error", durationMs: 10, code: "aborted" };
			},
		});
		await drainRunner.runStop({
			outcome: "completed",
			terminationReason: "normal",
			sandboxMode: "workspace-write",
			sessionId: "s1",
			runId: "r1",
		});
		await drainRunner.drain(25);
		expect(sawAbort).toBe(true);
	});

	test("PreToolUse abort throws abort error instead of permission block, and sanitizeFeedbackText strips C1/bidi controls", async () => {
		const runner = new HookRunner({
			workspaceRoot: workspaceDir,
			config: {
				hasEnabledHooks: true,
				hooks: {
					PreToolUse: [
						{
							event: "PreToolUse",
							matcher: "shell",
							command: "slow",
							timeoutMs: 5_000,
							onError: "deny",
						},
					],
				},
			},
			execute: async (opts) => {
				if (opts.signal?.aborted) {
					return { kind: "error", durationMs: 0, code: "aborted" };
				}
				return { kind: "allow", durationMs: 1 };
			},
		});
		const controller = new AbortController();
		controller.abort();
		await expect(
			runner.beforeTool(
				{
					toolUseId: "u-abort",
					toolName: "shell",
					toolKind: "builtin",
					actor: "parent",
					rawArgs: "{}",
					sandboxMode: "workspace-write",
					sessionId: "s1",
					runId: "r1",
				},
				controller.signal,
			),
		).rejects.toThrow();

		const cleaned = sanitizeFeedbackText(
			"hello\u009b31m\u202eworld\u2066!\u0007",
			256,
		);
		expect(cleaned).toBe("hello31mworld!");
	});
});
