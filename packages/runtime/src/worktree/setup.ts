import { realpath } from "node:fs/promises";
import type { StoragePaths } from "@codelia/core";
import { resolveStoragePaths } from "@codelia/storage";
import type { ResolvedWorktreeConfig } from "../config";
import {
	policyFileRevision,
	resolveWorkspaceProtectedPaths,
} from "../permissions/runtime-resource-policy";
import {
	type ProtectedShellBackend,
	platformShellSource,
	type ShellChild,
	type ShellProtection,
	shellBinPaths,
	supportsProtectedShell,
	workspacePathProtection,
} from "../permissions/shell-backend";
import { terminateChild } from "../tasks/shell-executor";
import { resolveCommit, WorktreeError } from "./git";
import { inspectWorktreeLinkage } from "./identity";

export { copyWorktreeIncludes } from "./includes";

type SetupConsent = Readonly<{
	command: string;
	baseSha: string;
	worktreeRoot: string;
	source: "project" | "global";
}>;

type SetupDecision = "cancel" | "run_confined" | "run_host";
type ConfirmSetup = (
	request: SetupConsent,
	signal?: AbortSignal,
) => Promise<SetupDecision> | SetupDecision;
type SetupOutput = { stdoutTail: string; stderrTail: string };
type SetupOutcome =
	| { status: "skipped" | "cancelled" }
	| ({ status: "cancelled" } & SetupOutput)
	| ({
			status: "completed";
			exitCode: number | null;
			signal: NodeJS.Signals | null;
	  } & SetupOutput);

const outputLimit = 32 * 1024;

function captureTail(stream: ShellChild["stdout"]): () => string {
	let tail = Buffer.alloc(0);
	stream.on("data", (data: Buffer | string) => {
		const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
		tail =
			chunk.length >= outputLimit
				? Buffer.from(chunk.subarray(-outputLimit))
				: Buffer.concat([
						tail.subarray(
							Math.max(0, tail.length + chunk.length - outputLimit),
						),
						chunk,
					]);
	});
	return () => tail.toString("utf8");
}

function waitForSetup(
	child: ShellChild,
	signal?: AbortSignal,
): Promise<SetupOutcome> {
	const stdout = captureTail(child.stdout);
	const stderr = captureTail(child.stderr);
	return new Promise((resolve, reject) => {
		const abort = () => terminateChild(child, "SIGKILL");
		child.once("error", () => {
			signal?.removeEventListener("abort", abort);
			reject(new WorktreeError("worktree_setup_launch_failed"));
		});
		child.once("close", (exitCode, childSignal) => {
			signal?.removeEventListener("abort", abort);
			const output = { stdoutTail: stdout(), stderrTail: stderr() };
			resolve(
				signal?.aborted
					? { status: "cancelled", ...output }
					: { status: "completed", exitCode, signal: childSignal, ...output },
			);
		});
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}

async function requestDecision(
	request: SetupConsent,
	confirm: ConfirmSetup,
	signal?: AbortSignal,
): Promise<SetupDecision> {
	if (!signal) return confirm(request);
	if (signal.aborted) return "cancel";
	let abort = () => {};
	try {
		const cancelled = new Promise<SetupDecision>((resolve) => {
			abort = () => resolve("cancel");
			signal.addEventListener("abort", abort, { once: true });
		});
		return await Promise.race([cancelled, confirm(request, signal)]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

export async function runWorktreeSetupCommand({
	worktreeRoot,
	baseSha,
	setupCommand,
	confirm,
	backend,
	hostEscalationBackend,
	allowHostEscalation = false,
	shellPath,
	signal,
	readLocalPolicy,
	storage = resolveStoragePaths(),
	hostProtectedPaths,
	hostReadOnlyPaths = [],
}: {
	worktreeRoot: string;
	baseSha: string;
	setupCommand?: ResolvedWorktreeConfig["setup_command"];
	confirm: ConfirmSetup;
	hostEscalationBackend?: ProtectedShellBackend;
	allowHostEscalation?: boolean;
	shellPath?: string;
	signal?: AbortSignal;
	readLocalPolicy?: boolean;
	backend?: ProtectedShellBackend | null;
	storage?: StoragePaths;
	hostProtectedPaths?: readonly string[];
	hostReadOnlyPaths?: readonly string[];
}): Promise<SetupOutcome> {
	if (!setupCommand) return { status: "skipped" };
	if (signal?.aborted) return { status: "cancelled" };
	const root = await realpath(worktreeRoot);
	const revision = inspectWorktreeLinkage(worktreeRoot, storage).revision;
	const verify = async () => {
		if (
			!revision ||
			(await resolveCommit(root, undefined, {
				excludedDirectories: [storage.worktreesDir],
			})) !== baseSha ||
			inspectWorktreeLinkage(worktreeRoot, storage).revision !== revision
		)
			throw new WorktreeError("worktree_setup_checkout_changed");
	};
	await verify();
	const request: SetupConsent = Object.freeze({
		command: setupCommand.command,
		source: setupCommand.source,
		worktreeRoot: root,
		baseSha,
	});
	const decision = await requestDecision(request, confirm, signal);
	if (
		signal?.aborted ||
		(decision !== "run_confined" && decision !== "run_host")
	)
		return { status: "cancelled" };

	const host = decision === "run_host";
	if (
		host &&
		(!allowHostEscalation ||
			!hostEscalationBackend ||
			hostProtectedPaths?.length)
	)
		throw new WorktreeError("worktree_setup_host_escalation_disallowed");
	const selected = host ? hostEscalationBackend : backend;
	if (!selected) throw new WorktreeError("worktree_setup_sandbox_unavailable");
	const invocation = platformShellSource(request.command);
	const common = {
		root,
		cwd: root,
		stdin: "closed" as const,
		binPaths: shellBinPaths(shellPath),
	};
	const currentPolicyRevision = () =>
		host || readLocalPolicy === false
			? undefined
			: policyFileRevision(storage.projectsFile);
	const policyRevision = currentPolicyRevision();
	const protection: ShellProtection = host
		? { ...common, profile: "full-access", writeRoots: [], protectedPaths: [] }
		: {
				...common,
				profile: "development",
				writeRoots: [root],
				...workspacePathProtection(
					root,
					await resolveWorkspaceProtectedPaths(root, {
						storage,
						hostProtectedPaths,
						readLocalPolicy,
					}),
					[],
					"workspace-write",
					false,
					hostReadOnlyPaths,
					{ storage },
				),
			};
	await verify();
	if (signal?.aborted) return { status: "cancelled" };
	if (currentPolicyRevision() !== policyRevision)
		throw new WorktreeError("worktree_setup_policy_changed");
	if (!supportsProtectedShell(selected, protection, invocation))
		throw new WorktreeError("worktree_setup_sandbox_unavailable");
	let child: ShellChild;
	try {
		child = selected.launch(invocation, protection);
	} catch {
		throw new WorktreeError("worktree_setup_launch_failed");
	}
	return waitForSetup(child, signal);
}
