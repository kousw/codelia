import path from "node:path";
import {
	RPC_ERROR_CODE,
	type SkillsListParams,
	type SkillsListResult,
} from "@codelia/protocol";
import { resolveEnvironmentSkillsConfig } from "../environment-services";
import { runtimeResourceReader } from "../permissions/runtime-resource-policy";
import type { RuntimeState } from "../runtime-state";
import { SkillsResolver } from "../skills";
import { sendRequestResult } from "./protocol";
import { sendError } from "./transport";

export type SkillsHandlersDeps = {
	state: RuntimeState;
	log: (message: string) => void;
};

export const createSkillsHandlers = ({
	state,
	log,
}: SkillsHandlersDeps): {
	handleSkillsList: (id: string, params: SkillsListParams) => Promise<void>;
} => {
	const handleSkillsList = async (
		id: string,
		params: SkillsListParams,
	): Promise<void> => {
		const requestedCwd = params?.cwd ? path.resolve(params.cwd) : undefined;
		const workingDir =
			requestedCwd ??
			state.runtimeWorkingDir ??
			state.lastUiContext?.cwd ??
			process.cwd();
		const forceReload = params?.force_reload ?? false;
		if (!forceReload) {
			const cachedCatalog = state.skillsCatalogByCwd.get(workingDir);
			if (cachedCatalog) {
				sendRequestResult("skills.list", id, {
					skills: cachedCatalog.skills,
					errors: cachedCatalog.errors,
					truncated: cachedCatalog.truncated,
				} satisfies SkillsListResult);
				return;
			}
		}

		await state.withAdmissionLock(async () => {
			if (!forceReload) {
				const cachedCatalog = state.skillsCatalogByCwd.get(workingDir);
				if (cachedCatalog) {
					sendRequestResult("skills.list", id, {
						skills: cachedCatalog.skills,
						errors: cachedCatalog.errors,
						truncated: cachedCatalog.truncated,
					} satisfies SkillsListResult);
					return;
				}
			}

			const canReuseStateResolver =
				!requestedCwd || requestedCwd === state.runtimeWorkingDir;
			let resolver: SkillsResolver | null = canReuseStateResolver
				? state.skillsResolver
				: null;
			if (!resolver) {
				try {
					resolver = await SkillsResolver.create({
						workingDir,
						config: await resolveEnvironmentSkillsConfig(state, workingDir),
						reader: await runtimeResourceReader(state, workingDir),
					});
				} catch (error) {
					sendError(id, {
						code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
						message: `skills resolver init failed: ${String(error)}`,
					});
					return;
				}
				if (canReuseStateResolver) {
					state.skillsResolver = resolver;
					state.runtimeWorkingDir = workingDir;
				}
			}

			try {
				const catalog = await resolver.getCatalog({ forceReload });
				state.updateSkillsSnapshot(workingDir, resolver.getSnapshot(), {
					updateLoadedVersions: canReuseStateResolver,
				});
				const result: SkillsListResult = {
					skills: catalog.skills,
					errors: catalog.errors,
					truncated: catalog.truncated,
				};
				sendRequestResult("skills.list", id, result);
			} catch (error) {
				log(`skills.list error: ${String(error)}`);
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
					message: `skills list failed: ${String(error)}`,
				});
			}
		});
	};

	return { handleSkillsList };
};
