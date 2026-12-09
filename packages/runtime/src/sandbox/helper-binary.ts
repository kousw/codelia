import path from "node:path";
import { resolveTrustedHelperBinary } from "@codelia/storage";
import { homeDotDirectory } from "../permissions/home-dot-paths";
import { resourceContainsPath } from "../permissions/resource-paths";
import type { ShellProtection } from "../permissions/shell-backend";

export const resolveSandboxHelper = (protection: ShellProtection) => {
	const helper = resolveTrustedHelperBinary({
		writableDirs: [
			protection.root,
			...protection.writeRoots,
			...(protection.gitWriteRoots ?? []),
			...(process.platform === "darwin" && protection.profile === "development"
				? ["/private/tmp"]
				: []),
		],
		protectedHome: protection.homeDotDirectory,
	});
	if (
		helper &&
		(protection.profile === "full-access" ||
			!protection.protectedPaths.some((entry) =>
				resourceContainsPath(entry, helper.file),
			))
	)
		return helper;
};

export const helperAdditionalWritePaths = (
	protection: ShellProtection,
): readonly string[] => {
	// Resolve without the requested roots too: they could hide the helper that
	// a later invocation with the ordinary workspace policy would use.
	const baseline = resolveSandboxHelper({
		...protection,
		writeRoots: [protection.root],
		homeDotDirectory: homeDotDirectory([protection.root]),
	});
	const selected = resolveSandboxHelper(protection);
	// Reserve the enclosing directory, including any accounted Cargo links.
	return [
		...new Set(
			[baseline, selected].flatMap((helper) =>
				helper
					? [
							path.dirname(helper.file),
							path.dirname(helper.candidate ?? helper.file),
						]
					: [],
			),
		),
	];
};
