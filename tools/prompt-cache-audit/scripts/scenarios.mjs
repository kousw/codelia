/**
 * Built-in prompt cache audit scenarios for `run-audit.mjs`.
 * Each scenario selects prompts, resume behavior, and replay expectations
 * against the compact `fixtures/mini-bugfix/` workspace.
 */
export const SCENARIOS = {
	"mini-bugfix": {
		id: "mini-bugfix",
		description:
			"Basic read -> bun test -> edit -> bun test -> follow-up summary loop",
		turn1Prompt: [
			"Inspect src/ledger.ts and src/ledger.test.ts.",
			"Run `bun test` to see the current test failures.",
			"Fix the bugs in src/ledger.ts without modifying src/ledger.test.ts.",
			"Re-run `bun test` to verify all tests pass, then reply briefly.",
		].join(" "),
		turn2Prompt:
			"Reply in one short sentence summarizing the two bugs you fixed.",
		resumeProcess: false,
		resumeChangeCwd: false,
		expectReasoning: true,
	},
	"thinking-parallel": {
		id: "thinking-parallel",
		description:
			"Encourages parallel file reads and deeper reasoning before fixing and verifying",
		turn1Prompt: [
			"Read package.json, src/ledger.ts, and src/ledger.test.ts in parallel in a single turn.",
			"Carefully analyze every edge case in both functions (sign handling, currency normalization, whitespace, empty arrays, and immutability) before editing.",
			"Run `bun test`, fix src/ledger.ts without modifying src/ledger.test.ts, re-run `bun test`, and explain the root cause of each bug.",
		].join(" "),
		turn2Prompt:
			"Compare the two bugs in two concise bullets and state one additional edge-case test you would add.",
		resumeProcess: false,
		resumeChangeCwd: false,
		expectReasoning: true,
	},
	"resume-same": {
		id: "resume-same",
		description:
			"Runs Turn 1, restarts runtime in the same workdir via session.open, then runs Turn 2",
		turn1Prompt: [
			"Inspect src/ledger.ts and src/ledger.test.ts.",
			"Run `bun test` to see the current test failures.",
			"Fix the bugs in src/ledger.ts without modifying src/ledger.test.ts.",
			"Re-run `bun test` to verify all tests pass, then reply briefly.",
		].join(" "),
		turn2Prompt:
			"Reply in one short sentence summarizing the two bugs you fixed.",
		resumeProcess: true,
		resumeChangeCwd: false,
		expectReasoning: true,
	},
	"resume-cwd-diff": {
		id: "resume-cwd-diff",
		description:
			"Runs Turn 1, restarts runtime in a different workdir via session.open, then runs Turn 2 (exposes resume-diff system reminder cache impact)",
		turn1Prompt: [
			"Inspect src/ledger.ts and src/ledger.test.ts.",
			"Run `bun test` to see the current test failures.",
			"Fix the bugs in src/ledger.ts without modifying src/ledger.test.ts.",
			"Re-run `bun test` to verify all tests pass, then reply briefly.",
		].join(" "),
		turn2Prompt:
			"Reply in one short sentence summarizing the two bugs you fixed.",
		resumeProcess: true,
		resumeChangeCwd: true,
		expectReasoning: true,
	},
};

export const resolveScenario = (scenarioId) => {
	const scenario = SCENARIOS[scenarioId];
	if (!scenario) {
		throw new Error(
			`Unknown scenario '${scenarioId}'. Available: ${Object.keys(SCENARIOS).join(", ")}`,
		);
	}
	return scenario;
};
