import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
	approvalClient,
	withResponsesFixture,
	withRpc,
	withRuntime,
} from "./standalone-smoke-runtime.mjs";
import { poisonedBunEnv, runProcess } from "./standalone-test-process.mjs";

const smokeInput = { type: "text", text: "Standalone session smoke" };
const relaunchPrompt = "CLI relaunch smoke";
const envProbe = `printf "%s|%s|%s" "$CODELIA_SMOKE_ENV_CANARY" "\${BUN_OPTIONS+x}" "\${BUN_BE_BUN+x}"`;
const envProbeCallId = "call_smoke_child_env";

function promptProbeOutput({ input }) {
	if (
		!input.some(
			({ role, content }) =>
				role === "user" &&
				(typeof content === "string"
					? content === relaunchPrompt
					: content.some(({ text }) => text === relaunchPrompt)),
		) ||
		input.some(({ call_id }) => call_id === envProbeCallId)
	)
		return;
	return [
		{
			type: "function_call",
			id: "fc_smoke_child_env",
			call_id: envProbeCallId,
			name: "shell",
			arguments: JSON.stringify({ command: envProbe, timeout: 5 }),
			status: "completed",
		},
	];
}

export async function checkPromptStateAndProtection(
	command,
	options,
	configDir,
	install,
	versionRoot,
	prompt,
) {
	await withResponsesFixture(async (provider, requests) => {
		const config = path.join(configDir, "config.json");
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
		writeFileSync(
			config,
			JSON.stringify({
				version: 1,
				model: { provider: "smokemodel", name: "mock-model" },
				providers: { smokemodel: provider },
			}),
			{ mode: 0o600 },
		);
		const env = {
			...options.env,
			...poisonedBunEnv,
			CODELIA_STANDALONE_SMOKE_API_KEY: "fixture-only",
		};
		const processOptions = { ...options, env };
		const session = await withRuntime(command, processOptions, async (rpc) => {
			await rpc.call("initialize");
			const started = await rpc.call("run.start", { input: smokeInput });
			assert.ok(started.session_id);
			const status = await rpc.notification(
				"run.status",
				(params) =>
					params.run_id === started.run_id &&
					["completed", "error", "cancelled"].includes(params.status),
			);
			assert.equal(
				status.params.status,
				"completed",
				JSON.stringify(status.params),
			);
			const updated = await rpc.call("session.update", {
				session_id: started.session_id,
				pinned: true,
			});
			assert.equal(updated.session.pinned, true);
			return started.session_id;
		});
		assert.equal(requests.length, 1);
		const expected = prompt.trim().replaceAll("{{working_dir}}", options.cwd);
		assert.ok(
			requests[0].instructions === expected ||
				requests[0].instructions?.startsWith(`${expected}\n`),
			`full embedded system.md missing from provider instructions (expected ${expected.length} chars, received ${requests[0].instructions?.length ?? 0})`,
		);
		assert.ok(!existsSync(path.join(options.cwd, "pwned.txt")));
		const stateDb = path.join(configDir, "sessions", "state.db");
		assert.equal(
			readFileSync(stateDb).subarray(0, 16).toString(),
			"SQLite format 3\0",
		);
		await withRuntime(
			command,
			processOptions,
			async (rpc) => {
				await rpc.call("initialize", approvalClient);
				const { sessions } = await rpc.call("session.list");
				assert.ok(
					sessions.some(
						({ session_id, pinned, last_user_message }) =>
							session_id === session &&
							pinned &&
							last_user_message === smokeInput.text,
					),
					JSON.stringify(sessions),
				);
				assert.deepEqual(
					await rpc.call("session.open", { session_id: session }),
					{ session_id: session },
				);
				const delegated = await rpc.call("task.spawn", {
					kind: "subagent",
					name: "Smoke Finch",
					prompt: "Standalone runtime relaunch smoke",
					workspace_access: "read-only",
					background: false,
					timeout_seconds: 8,
				});
				assert.equal(delegated.state, "completed", JSON.stringify(delegated));
			},
			{ approveOnce: ({ title }) => title === "Approve task_spawn?" },
		);

		// A direct runtime launch shows that the same shell can observe both
		// variables when it inherits the parent environment without a relaunch.
		await withRpc(
			command,
			["runtime", "stdio", "--sandbox-mode", "full-access"],
			processOptions,
			async (rpc) => {
				await rpc.call("initialize", approvalClient);
				const probe = await rpc.call("shell.exec", {
					command: envProbe,
					timeout_seconds: 5,
				});
				assert.equal(probe.exit_code, 0, JSON.stringify(probe));
				assert.equal(probe.stdout.trim(), "kept|x|x");
			},
			{ approveOnce: ({ title }) => title === "Approve shell?" },
		);
		// The prompt-mode CLI launches another copy of the installed runtime.
		const promptRun = await runProcess(
			command,
			[
				"-p",
				relaunchPrompt,
				"--sandbox-mode",
				"full-access",
				"--harbor-shell-approval",
			],
			{
				...processOptions,
				env: { ...env, CODELIA_HARBOR_SHELL_APPROVAL: "1" },
			},
		);
		assert.match(promptRun.stdout.toString(), /Standalone run complete/);
		assert.equal(
			requests.length,
			4,
			"parent, delegated child and both prompt-mode turns must reach the fixture",
		);
		const probeOutput = requests[3].input.find(
			({ type, call_id }) =>
				type === "function_call_output" && call_id === envProbeCallId,
		);
		assert.ok(
			probeOutput,
			"prompt-mode runtime sent no child environment result",
		);
		const probe = JSON.parse(probeOutput.output);
		assert.equal(probe.exit_code, 0, JSON.stringify(probe));
		assert.equal(probe.stdout.trim(), "kept||");

		const installOptions = { cwd: install, env };
		const permitted = path.join(install, "workspace-write.txt");
		const reserved = [
			path.join(install, "versions", "future-release.txt"),
			path.join(versionRoot, "version-write.txt"),
		];
		for (const file of [permitted, ...reserved])
			writeFileSync(file, "original smoke content", { flag: "wx" });
		await withRuntime(
			command,
			installOptions,
			async (rpc) => {
				await rpc.call("initialize", approvalClient);
				const mode = await rpc.call("sandbox.get");
				assert.equal(mode.project.writable, true);
				if (mode.effective.value !== "workspace-write") {
					assert.equal(
						(
							await rpc.call("sandbox.set", {
								scope: "project",
								mode: "workspace-write",
							})
						).effective.value,
						"workspace-write",
					);
				} else {
					// Force an actual projects.json write even if workspace-write is the default.
					await rpc.call("sandbox.set", { scope: "project", mode: "readonly" });
					await rpc.call("sandbox.set", {
						scope: "project",
						mode: "workspace-write",
					});
				}

				const write = (file) =>
					rpc.request("tool.call", {
						name: "write",
						arguments: { file_path: file, content: "smoke written" },
					});
				const written = await write(permitted);
				assert.equal(written.result?.ok, true, JSON.stringify(written));
				assert.equal(readFileSync(permitted, "utf8"), "smoke written");
				for (const file of reserved) {
					const result = await write(file);
					assert.match(
						result.error?.message ?? "",
						/Path is read-only under the resource policy/,
						JSON.stringify(result),
					);
					assert.equal(readFileSync(file, "utf8"), "original smoke content");
				}
			},
			{ approveOnce: ({ title }) => title === "Approve write?" },
		);
		const projects = JSON.parse(
			readFileSync(path.join(configDir, "projects.json"), "utf8"),
		);
		assert.equal(projects.projects[install].sandbox_mode, "workspace-write");
		await withRuntime(command, installOptions, async (rpc) => {
			assert.deepEqual((await rpc.call("initialize")).sandbox_mode, {
				value: "workspace-write",
				source: "project",
			});
		});
	}, promptProbeOutput);
}
