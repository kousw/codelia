import path from "node:path";
import type { TrustedHelperBinary } from "@codelia/storage";
import type { ShellInvocation } from "../permissions/shell-analysis";
import type { FileSelection, MissingFileSelection } from "./context";

export type FixedFileMutationPaths = Readonly<{
	directories: readonly string[];
	destination?: string;
	source?: string;
}>;

export type DirectoryMutation =
	| Readonly<{
			kind: "create";
			destination: MissingFileSelection;
			content: string | Uint8Array;
			mode?: number;
	  }>
	| Readonly<{ kind: "delete"; source: FileSelection }>
	| Readonly<{
			kind: "move";
			source: FileSelection;
			destination: MissingFileSelection;
			content: string | Uint8Array;
			mode?: number;
	  }>;

const fixedMutationPaths = (
	source: FileSelection | undefined,
	destination: MissingFileSelection | undefined,
): FixedFileMutationPaths => {
	const directories: string[] = [];
	if (destination) {
		let current = destination.parent;
		for (const segment of destination.tail.split(path.sep).slice(0, -1)) {
			current = path.join(current, segment);
			directories.push(current);
		}
	}
	return {
		directories,
		source: source?.target,
		destination: destination?.target,
	};
};

export const fixedFileMutation = (
	helper: TrustedHelperBinary,
	mutation: DirectoryMutation,
) => {
	const source = mutation.kind === "create" ? undefined : mutation.source;
	const destination =
		mutation.kind === "delete" ? undefined : mutation.destination;
	const invocation: Extract<ShellInvocation, { kind: "argv" }> = Object.freeze({
		kind: "argv",
		executable: helper.file,
		args: Object.freeze([
			"file-mutation",
			"--",
			mutation.kind,
			source?.target ?? "",
			destination?.target ?? "",
			source?.identity ?? "",
			String((mutation.kind === "delete" ? undefined : mutation.mode) ?? 0o666),
			destination?.parent ?? "",
			destination?.parentIdentity ?? "",
			destination?.tail ?? "",
		]),
	});
	return { invocation, paths: fixedMutationPaths(source, destination) };
};
