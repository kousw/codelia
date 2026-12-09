import { createHash } from "node:crypto";
import path from "node:path";
import {
	IMAGE_ARTIFACTS_DIRNAME,
	ImageArtifactStore,
	resolveStoragePaths,
} from "@codelia/storage";

export function createLocalImageStore(
	workspaceRoot: string,
	getSessionId?: () => string | null,
): ImageArtifactStore {
	const scope = createHash("sha256")
		.update(path.resolve(workspaceRoot))
		.digest("hex");
	return new ImageArtifactStore(
		path.join(
			resolveStoragePaths().sessionsDir,
			IMAGE_ARTIFACTS_DIRNAME,
			scope,
		),
		getSessionId,
		{ writableRoots: [path.resolve(workspaceRoot)] },
	);
}
