import { realpath } from "node:fs/promises";
import { inspectWorktreeLinkage, WorktreeService } from "@codelia/runtime/sdk";
import { resolveStoragePaths } from "@codelia/storage";
import { formatWorktreeError } from "../worktree-errors";

const HELP = [
	"usage: codelia worktree list [--json]",
	"       codelia worktree remove <name|path> [--force]",
	"       codelia worktree prune [--json]",
].join("\n");

export async function runWorktreeCommand(
	args: readonly string[],
	{
		workingDir = process.cwd(),
		storage = resolveStoragePaths(),
		log = console.log,
		error = console.error,
	} = {},
): Promise<number> {
	const [action, ...options] = args;
	if (
		!action ||
		action === "help" ||
		args.some((arg) => arg === "-h" || arg === "--help")
	) {
		log(HELP);
		return 0;
	}
	const invalid = (message: string) => {
		error(`${message}\n${HELP}`);
		return 1;
	};

	const service = new WorktreeService(storage);
	const json = options[0] === "--json";
	try {
		switch (action) {
			case "list": {
				if (options.length > Number(json))
					return invalid("Expected list [--json].");
				const current = inspectWorktreeLinkage(
					workingDir,
					storage,
				).checkoutRoot;
				const entries = (await service.list({ workingDir })).map(
					(entry, index) => ({
						...entry,
						main: index === 0,
						current: entry.worktreePath === current,
					}),
				);
				if (json) {
					log(JSON.stringify(entries));
				} else {
					for (const entry of entries) {
						const head =
							entry.branch ?? (entry.bare ? "(bare)" : "detached HEAD");
						log(
							[
								entry.worktreePath,
								head,
								entry.main && "[main]",
								entry.current && "[current]",
								entry.managed && "[managed]",
								entry.active && `[active pid=${entry.pid}]`,
								entry.locked && "[locked]",
								entry.clean === false && "[dirty]",
								entry.prunable && "[prunable]",
							]
								.filter(Boolean)
								.join(" "),
						);
					}
				}
				return 0;
			}
			case "remove": {
				const force = options.includes("--force");
				const targets = options.filter((arg) => arg !== "--force");
				const [target] = targets;
				if (
					targets.length !== 1 ||
					options.length !== targets.length + Number(force) ||
					!target ||
					target.startsWith("-")
				)
					return invalid("Remove requires one worktree name or path.");
				const cwd = await realpath(workingDir);
				const { removedPath, deletedBranch } = await service.remove({
					workingDir: cwd,
					target,
					force,
					excludePaths: [cwd],
				});
				log(`Removed worktree ${removedPath}`);
				if (deletedBranch) log(`Deleted branch ${deletedBranch}`);
				return 0;
			}
			case "prune": {
				if (options.length > Number(json))
					return invalid("Expected prune [--json].");
				const counts = await service.prune({ workingDir });
				log(
					json
						? JSON.stringify(counts)
						: `Pruned ${counts.prunedStateCount} state files, cleared ${counts.clearedPidCount} stale PIDs, and removed ${counts.removedEmptyContainers} empty directories.`,
				);
				return 0;
			}
			default:
				return invalid(`Unknown worktree command: ${action}`);
		}
	} catch (cause) {
		error(`Worktree ${action} failed: ${formatWorktreeError(cause)}`);
		return 1;
	}
}
