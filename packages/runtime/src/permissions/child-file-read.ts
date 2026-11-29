import type { RuntimeState } from "../runtime-state";
import type { SubagentFileReadAdmission } from "../subagents/parent-channel";
import {
	bindChildWorkspace,
	type VerifyWorktreeLease,
} from "./child-workspace";
import { matchToolRule } from "./utils";

/** Read authority is sampled in the owning runtime and rechecked before release. */
export const createChildFileReadAdmission = (
	state: RuntimeState,
	readAuthority: (name: "read" | "read_line", target: string) => boolean,
	verifyWorktreeLease?: VerifyWorktreeLease,
): SubagentFileReadAdmission => {
	const environment = state.effectiveEnvironment;
	return async ({ owner, workspace, operation, rawArgs, signal }) => {
		const binding = bindChildWorkspace(
			state,
			owner,
			workspace,
			verifyWorktreeLease,
		);
		const checkCurrent = () => {
			signal?.throwIfAborted();
			if (state.effectiveEnvironment !== environment || !binding.current())
				throw new Error("Delegated file permission expired");
		};
		checkCurrent();
		const [policy, resources] = await Promise.all([
			binding.policy(),
			binding.resources(),
		]);
		checkCurrent();
		if (
			policy.deny?.some(
				(rule) =>
					matchToolRule(rule, operation, rawArgs) ||
					matchToolRule(rule, "read", rawArgs),
			)
		)
			throw new Error("Delegated file permission denied");
		const released = new Set<string>();
		const permits = (target: string) => {
			const allowed =
				readAuthority("read", target) &&
				(operation !== "read_line" || readAuthority("read_line", target));
			if (allowed) released.add(target);
			return allowed;
		};
		return {
			permits,
			checkCurrent: () => {
				checkCurrent();
				for (const target of released) {
					if (!permits(target))
						throw new Error("Delegated file permission expired");
				}
			},
			protectedPaths: resources.protectedPaths,
		};
	};
};
