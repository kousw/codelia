import type { ResponsesProviderConfig } from "@codelia/config";
import {
	type AuthLoginResult,
	type AuthLoginStatusNotify,
	type AuthMethod,
	type AuthProviderStatus,
	type AuthStatusResult,
	type AuthStatusWarning,
	type AuthStorageConflictStrategy,
	type AuthStorageResolveConflictResult,
	RPC_ERROR_CODE,
} from "@codelia/protocol";
import {
	inspectCredentialStorageStatus,
	mcpAuthStoreAdapter,
	providerAuthStoreAdapter,
	resolveCredentialConflict,
	resolveStoragePaths,
} from "@codelia/storage";
import { createOpenAiDeviceCodeSession } from "../auth/openai-device-code";
import {
	createOAuthSession,
	type OpenAiTokenResponse,
	openBrowser,
} from "../auth/openai-oauth";
import {
	configuredApiKeyAuth,
	configuredProviders,
	providerApiKeyEnvName,
	providerAuthMethods,
	readProviderEnvApiKey,
	SUPPORTED_PROVIDERS,
	toStoredOpenAiOAuth,
} from "../auth/resolver";
import {
	type AuthFileV2,
	AuthStore,
	getChatProviderAuth,
	type ProviderAuth,
	setProviderChatAuth,
} from "../auth/store";
import { resolveConfigLayers } from "../config";
import { resolveEnvironmentModelConfig } from "../environment-services";
import { detectInlineMcpConfigSecrets } from "../mcp/config-secret-warnings";
import { runtimeLocalAutoReview } from "../permissions/local-reviewer";
import type { RuntimeState } from "../runtime-state";
import {
	notificationMessage,
	parseRequestParams,
	sendRequestResult,
} from "./protocol";
import { sendError, sendNotificationAsync } from "./transport";
import { requestUiConfirm } from "./ui-requests";

const PROVIDER_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const MAX_API_KEY_LENGTH = 4096;
const MAX_CALLBACK_INPUT_LENGTH = 8192;
const MAX_FAILURE_MESSAGE_LENGTH = 300;

type AuthDeps = { state: RuntimeState; log: (message: string) => void };

type PendingLogin = {
	id: string;
	provider: string;
	method: "oauth" | "device_code";
	settled: boolean;
	stop: (closeConnections?: boolean) => void;
	cleanup?: () => void;
	completeFromInput?: (input: string) => Promise<OpenAiTokenResponse>;
};

const workingDirOf = (state: RuntimeState): string | undefined =>
	state.lastUiContext?.cwd ?? state.runtimeWorkingDir ?? undefined;

const uniqueProviders = (
	providers?: Record<string, ResponsesProviderConfig>,
): string[] => [...new Set(configuredProviders(providers))];

const failureMessage = (error: unknown): string => {
	const text = error instanceof Error ? error.message : String(error);
	return text.length > MAX_FAILURE_MESSAGE_LENGTH
		? `${text.slice(0, MAX_FAILURE_MESSAGE_LENGTH)}…`
		: text;
};

/** True when runtime owns credentials and can run the `auth.*` management family. */
export const supportsAuthManagement = (state: RuntimeState): boolean =>
	state.effectiveEnvironment.auth.model === "runtime-default";

/** Drops cached agents that may hold credentials of `provider`. */
const invalidateForProvider = (state: RuntimeState, provider: string): void => {
	runtimeLocalAutoReview(state).revokeAuth(provider);
	const current =
		state.currentModelProvider ?? state.sessionModelOverride?.provider ?? null;
	if (provider === current || state.cachedAuthProviders.has(provider)) {
		state.requestAgentInvalidation();
	}
};

/** Queued reload-then-merge write so concurrent credential changes survive. */
const saveProviderAuth = async (
	provider: string,
	auth: ProviderAuth,
	signal?: AbortSignal,
): Promise<void> => {
	await new AuthStore().updateV2((file) => {
		setProviderChatAuth(file, provider, auth);
	}, signal);
};

export const createAuthManagementHandlers = ({ state, log }: AuthDeps) => {
	let pending: PendingLogin | null = null;
	let loginSeq = 0;
	let loginAdmissionClosed = false;

	const rejectUnsupported = (id: string): boolean => {
		if (supportsAuthManagement(state)) return false;
		sendError(id, {
			code: RPC_ERROR_CODE.INVALID_PARAMS,
			message: "auth is host-owned",
		});
		return true;
	};

	const notifyLogin = (
		login: PendingLogin,
		status: AuthLoginStatusNotify["status"],
		message?: string,
	): void => {
		const params: AuthLoginStatusNotify = {
			login_id: login.id,
			provider: login.provider,
			method: login.method,
			status,
			...(message ? { message } : {}),
		};
		void sendNotificationAsync(
			state,
			notificationMessage("auth.login.status", params),
		);
	};

	const settle = (login: PendingLogin, closeConnections = false): boolean => {
		if (login.settled) return false;
		login.settled = true;
		login.cleanup?.();
		login.cleanup = undefined;
		if (pending === login) pending = null;
		try {
			login.stop(closeConnections);
		} catch {
			log("auth callback cleanup failed");
		}
		return true;
	};

	const finishLogin = async (
		login: PendingLogin,
		tokens: OpenAiTokenResponse,
	): Promise<void> => {
		// Claim the login before persisting so a concurrent cancel cannot report
		// success while the credential is still written.
		if (!settle(login)) return;
		try {
			await saveProviderAuth(
				login.provider,
				{
					method: "oauth",
					oauth: toStoredOpenAiOAuth(tokens),
				},
				state.connection.inputSignal,
			);
		} catch {
			notifyLogin(login, "failed", "saving credentials failed");
			return;
		}
		invalidateForProvider(state, login.provider);
		notifyLogin(login, "completed");
		log(
			`auth.login completed provider=${login.provider} method=${login.method}`,
		);
	};

	const failLogin = (login: PendingLogin, error: unknown): void => {
		if (!settle(login)) return;
		notifyLogin(login, "failed", failureMessage(error));
		log(`auth.login failed provider=${login.provider} method=${login.method}`);
	};

	const resolveProviders = async () => {
		const config = await resolveEnvironmentModelConfig(
			state,
			workingDirOf(state),
		);
		return { config, providers: uniqueProviders(config.providers) };
	};

	const handleStatus = async (id: string, raw: unknown): Promise<void> => {
		if (rejectUnsupported(id)) return;
		const parsed = parseRequestParams("auth.status", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const requested = params?.provider;
		if (
			requested !== undefined &&
			(typeof requested !== "string" || !PROVIDER_NAME_PATTERN.test(requested))
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "invalid provider name",
			});
			return;
		}
		try {
			const { config, providers } = await resolveProviders();
			if (requested !== undefined && !providers.includes(requested)) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: `unknown provider: ${requested}`,
				});
				return;
			}
			let auth: AuthFileV2 = { version: 2, providers: {} };
			const storageStatus = await inspectCredentialStorageStatus({
				paths: resolveStoragePaths(),
				authAdapter: providerAuthStoreAdapter,
				mcpAdapter: mcpAuthStoreAdapter,
				onReadableAuth: (document) => {
					auth = document;
				},
			});
			const warnings: AuthStatusWarning[] = [];
			if (storageStatus.unreadableStores.length > 0) {
				warnings.push({
					code: "storage_unreadable",
					message:
						"Credential storage could not be read. Check file permissions and the saved document format.",
					targets: storageStatus.unreadableStores,
				});
			}
			if (storageStatus.conflictStores.length > 0) {
				warnings.push({
					code: "storage_conflict",
					message:
						"Conflicting credentials exist in multiple storage locations. Resolve the conflict before signing in or running.",
					targets: storageStatus.conflictStores,
				});
			}
			if (storageStatus.mcpReauthRequired.length > 0) {
				warnings.push({
					code: "mcp_reauth_required",
					message:
						"Legacy unbound MCP OAuth tokens were dropped during migration and require re-authentication.",
					targets: storageStatus.mcpReauthRequired,
				});
			}
			const configLayers = await resolveConfigLayers(workingDirOf(state)).catch(
				(error) => {
					// Keep auth.status diagnostic even when config.json cannot be parsed.
					log(
						`auth.status: config layer inspection failed; skipping inline MCP secret check: ${String(error)}`,
					);
					return { globalConfig: null, projectConfig: null };
				},
			);
			const inlineSecretServers = [
				...new Set([
					...detectInlineMcpConfigSecrets(
						configLayers.globalConfig?.mcp?.servers,
					).map((f) => f.serverId),
					...detectInlineMcpConfigSecrets(
						configLayers.projectConfig?.mcp?.servers,
					).map((f) => f.serverId),
				]),
			].sort();
			if (inlineSecretServers.length > 0) {
				warnings.push({
					code: "inline_mcp_config_secrets",
					message:
						"Inline MCP secrets in config.json remain readable by confined agents; move them out of config.json when possible.",
					targets: inlineSecretServers,
				});
			}

			if (storageStatus.keychainIssue) {
				const messages = {
					keychain_access_denied:
						"Keychain access requires authorization. Run codelia auth authorize-keychain in a terminal.",
					keychain_locked:
						"Unlock the login Keychain to access stored credentials.",
					keychain_unavailable: "The credential Keychain is unavailable.",
				};
				warnings.push({
					code: storageStatus.keychainIssue,
					message: messages[storageStatus.keychainIssue],
				});
			}
			const active =
				state.currentModelProvider ??
				state.sessionModelOverride?.provider ??
				config.provider ??
				"openai";
			const builtin = new Set<string>(SUPPORTED_PROVIDERS);
			const entries: AuthProviderStatus[] = providers
				.filter((provider) => requested === undefined || provider === requested)
				.map((provider) => {
					const saved = getChatProviderAuth(auth, provider);
					const envName = providerApiKeyEnvName(provider, config.providers);
					return {
						provider,
						kind:
							config.providers && Object.hasOwn(config.providers, provider)
								? "config"
								: builtin.has(provider)
									? "builtin"
									: "config",
						methods: providerAuthMethods(provider, config.providers),
						saved: saved
							? saved.method === "oauth"
								? { method: "oauth", expires_at: saved.oauth.expires_at }
								: { method: "api_key" }
							: null,
						env: envName
							? {
									name: envName,
									present: Boolean(
										readProviderEnvApiKey(provider, config.providers),
									),
								}
							: null,
						active: provider === active,
					};
				});
			const result: AuthStatusResult = {
				providers: entries,
				...(pending
					? {
							pending_login: {
								login_id: pending.id,
								provider: pending.provider,
								method: pending.method,
							},
						}
					: {}),
				storage: {
					configured: storageStatus.configured,
					active: storageStatus.active,
					state: storageStatus.state,
					...(storageStatus.fallbackReason
						? { fallback_reason: storageStatus.fallbackReason }
						: {}),
				},
				...(warnings.length > 0 ? { warnings } : {}),
			};
			sendRequestResult("auth.status", id, result);
		} catch {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: "auth status failed",
			});
		}
	};

	const handleLogin = async (id: string, raw: unknown): Promise<void> => {
		if (rejectUnsupported(id)) return;
		if (state.activeRunId) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_BUSY,
				message: "runtime busy",
			});
			return;
		}
		const parsed = parseRequestParams("auth.login", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const provider = params?.provider;
		const method = params?.method as AuthMethod | undefined;
		if (typeof provider !== "string" || !PROVIDER_NAME_PATTERN.test(provider)) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "invalid provider name",
			});
			return;
		}
		let providers: string[];
		let providerConfigs: Record<string, ResponsesProviderConfig> | undefined;
		try {
			const resolved = await resolveProviders();
			providers = resolved.providers;
			providerConfigs = resolved.config.providers;
		} catch {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: "auth login failed",
			});
			return;
		}
		if (loginAdmissionClosed || state.connection.isInputClosed) {
			sendError(id, {
				code: RPC_ERROR_CODE.USER_CANCELLED,
				message: "client disconnected",
			});
			return;
		}
		if (!providers.includes(provider)) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: `unknown provider: ${provider}`,
			});
			return;
		}
		if (
			!method ||
			!providerAuthMethods(provider, providerConfigs).includes(method)
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: `unsupported auth method for ${provider}`,
			});
			return;
		}
		if (method === "api_key") {
			const raw = (params as { api_key?: unknown }).api_key;
			const apiKey = typeof raw === "string" ? raw.trim() : "";
			if (!apiKey || apiKey.length > MAX_API_KEY_LENGTH || /\s/.test(apiKey)) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "api_key must be a non-empty single-line string",
				});
				return;
			}
			let saved: "saved" | "busy" | "cancelled";
			try {
				// Recheck idleness under the admission lock so no run starts mid-write.
				saved = await state.withAdmissionLock(async () => {
					if (loginAdmissionClosed || state.connection.isInputClosed)
						return "cancelled" as const;
					if (state.activeRunId) return "busy" as const;
					await saveProviderAuth(
						provider,
						configuredApiKeyAuth(provider, apiKey),
						state.connection.inputSignal,
					);
					invalidateForProvider(state, provider);
					return "saved" as const;
				});
			} catch {
				if (loginAdmissionClosed || state.connection.isInputClosed) {
					sendError(id, {
						code: RPC_ERROR_CODE.USER_CANCELLED,
						message: "login cancelled",
					});
					return;
				}
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
					message: "saving credentials failed",
				});
				return;
			}
			if (saved === "busy") {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_BUSY,
					message: "runtime busy",
				});
				return;
			}
			if (saved === "cancelled") {
				sendError(id, {
					code: RPC_ERROR_CODE.USER_CANCELLED,
					message: "login cancelled",
				});
				return;
			}
			sendRequestResult("auth.login", id, {
				status: "completed",
				provider,
				method: "api_key",
			} satisfies AuthLoginResult);
			log(`auth.login completed provider=${provider} method=api_key`);
			return;
		}
		if (pending) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_BUSY,
				message: "another login is pending",
			});
			return;
		}
		const typed = params as { callback?: unknown; open_browser?: unknown };
		if (
			typed.callback !== undefined &&
			typed.callback !== "loopback" &&
			typed.callback !== "paste"
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "callback must be loopback or paste",
			});
			return;
		}
		const openInBrowser = typed.open_browser === true;
		const connectionSignal = state.connection.inputSignal;
		if (loginAdmissionClosed || connectionSignal.aborted) {
			sendError(id, {
				code: RPC_ERROR_CODE.USER_CANCELLED,
				message: "client disconnected",
			});
			return;
		}
		loginSeq += 1;
		const abort = new AbortController();
		// Reserve the single pending slot before any await so concurrent requests
		// cannot both start a login; session hooks are attached once it exists.
		const login: PendingLogin = {
			id: `login-${Date.now().toString(36)}-${loginSeq}`,
			provider,
			method,
			settled: false,
			stop: () => abort.abort(),
		};
		const onDisconnect = () => {
			settle(login, true);
		};
		connectionSignal.addEventListener("abort", onDisconnect, { once: true });
		login.cleanup = () => {
			connectionSignal.removeEventListener("abort", onDisconnect);
		};
		pending = login;
		/** True when the login was cancelled while its session was being created. */
		const cancelledDuringSetup = (stop: PendingLogin["stop"]): boolean => {
			if (!login.settled) {
				login.stop = stop;
				return false;
			}
			stop(true);
			sendError(id, {
				code: RPC_ERROR_CODE.USER_CANCELLED,
				message: "login cancelled",
			});
			return true;
		};
		try {
			if (method === "oauth") {
				const session = await createOAuthSession({
					callbackMode: typed.callback === "paste" ? "paste" : "server",
					signal: abort.signal,
				});
				if (
					cancelledDuringSetup((closeConnections) => {
						abort.abort();
						session.stop(closeConnections);
					})
				)
					return;
				login.completeFromInput = session.completeFromInput;
				sendRequestResult("auth.login", id, {
					status: "pending",
					login_id: login.id,
					provider,
					method,
					auth_url: session.authUrl,
				} satisfies AuthLoginResult);
				if (openInBrowser && state.canOpenLocalBrowser !== false)
					openBrowser(session.authUrl);
				if (typed.callback !== "paste") {
					session.waitForTokens().then(
						(tokens) => finishLogin(login, tokens),
						(error) => failLogin(login, error),
					);
				}
			} else {
				const session = await createOpenAiDeviceCodeSession(abort.signal);
				if (cancelledDuringSetup(() => abort.abort())) return;
				sendRequestResult("auth.login", id, {
					status: "pending",
					login_id: login.id,
					provider,
					method: "device_code",
					verification_url: session.verificationUrl,
					user_code: session.userCode,
				} satisfies AuthLoginResult);
				if (openInBrowser && state.canOpenLocalBrowser !== false)
					openBrowser(session.verificationUrl);
				session.complete(abort.signal).then(
					(tokens) => finishLogin(login, tokens),
					(error) => failLogin(login, error),
				);
			}
			log(`auth.login pending provider=${provider} method=${method}`);
		} catch (error) {
			const cancelled = login.settled;
			settle(login);
			if (cancelled) {
				sendError(id, {
					code: RPC_ERROR_CODE.USER_CANCELLED,
					message: "login cancelled",
				});
				return;
			}
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: `auth login failed: ${failureMessage(error)}`,
			});
		}
	};

	const handleLoginComplete = async (
		id: string,
		raw: unknown,
	): Promise<void> => {
		if (rejectUnsupported(id)) return;
		const parsed = parseRequestParams("auth.login.complete", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const login = pending;
		if (!login || login.id !== params?.login_id) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "no matching pending login",
			});
			return;
		}
		const input = params?.callback_input;
		if (
			!login.completeFromInput ||
			typeof input !== "string" ||
			!input.trim() ||
			input.length > MAX_CALLBACK_INPUT_LENGTH
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "callback_input is required for a pending OAuth login",
			});
			return;
		}
		let completion: Promise<OpenAiTokenResponse>;
		try {
			completion = login.completeFromInput(input.trim());
		} catch {
			// Unparseable input or state mismatch: keep the login pending for a retry.
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "invalid OAuth callback input",
			});
			return;
		}
		sendRequestResult("auth.login.complete", id, { ok: true });
		completion.then(
			(tokens) => finishLogin(login, tokens),
			(error) => failLogin(login, error),
		);
	};

	const handleLoginCancel = async (id: string, raw: unknown): Promise<void> => {
		if (rejectUnsupported(id)) return;
		const parsed = parseRequestParams("auth.login.cancel", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const login = pending;
		if (!login || login.id !== params?.login_id) {
			sendRequestResult("auth.login.cancel", id, { cancelled: false });
			return;
		}
		settle(login, true);
		sendRequestResult("auth.login.cancel", id, { cancelled: true });
		notifyLogin(login, "cancelled");
		log(`auth.login cancelled provider=${login.provider}`);
	};

	const handleResolveConflict = async (
		id: string,
		raw: unknown,
	): Promise<void> => {
		if (rejectUnsupported(id)) return;
		if (state.activeRunId) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_BUSY,
				message: "runtime busy",
			});
			return;
		}
		const parsed = parseRequestParams("auth.storage.resolve_conflict", raw);
		if (!parsed.ok) return sendError(id, parsed.error);
		const params = parsed.params;
		const strategy = params?.strategy;
		const validStrategies = new Set<AuthStorageConflictStrategy>([
			"keep_keyring",
			"keep_file",
			"keep_legacy",
			"clear_all",
		]);
		if (
			typeof strategy !== "string" ||
			!validStrategies.has(strategy as AuthStorageConflictStrategy)
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message:
					"strategy must be one of keep_keyring, keep_file, keep_legacy, or clear_all",
			});
			return;
		}
		let stores: Array<"auth" | "mcp_auth"> = ["auth", "mcp_auth"];
		if (params?.stores !== undefined) {
			if (
				!Array.isArray(params.stores) ||
				params.stores.length === 0 ||
				!params.stores.every((s) => s === "auth" || s === "mcp_auth")
			) {
				sendError(id, {
					code: RPC_ERROR_CODE.INVALID_PARAMS,
					message: "stores must be a non-empty array of 'auth' or 'mcp_auth'",
				});
				return;
			}
			stores = [...new Set(params.stores)];
		}
		if (
			params?.confirmed !== undefined &&
			typeof params.confirmed !== "boolean"
		) {
			sendError(id, {
				code: RPC_ERROR_CODE.INVALID_PARAMS,
				message: "confirmed must be a boolean",
			});
			return;
		}
		const preconfirmed = params?.confirmed === true;
		if (!preconfirmed && !state.uiCapabilities?.supports_confirm) {
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: "UI confirmation is required to resolve credential conflicts",
			});
			return;
		}
		if (!preconfirmed) {
			const confirm = await requestUiConfirm(state, {
				title: "Resolve credential storage conflict",
				message: `Apply '${strategy}' to ${stores.join(", ")} credential store(s)? Competing copies will be removed.`,
				confirm_label: "Apply",
				cancel_label: "Cancel",
				danger_level: "danger",
				allow_remember: false,
				allow_reason: false,
			});
			if (!confirm?.ok) {
				sendRequestResult("auth.storage.resolve_conflict", id, {
					ok: false,
					resolved_stores: [],
					cancelled: true,
				} satisfies AuthStorageResolveConflictResult);
				return;
			}
		}
		try {
			const resolved = await state.withAdmissionLock(async () => {
				if (state.activeRunId) {
					throw new Error("runtime busy");
				}
				return resolveCredentialConflict({
					paths: resolveStoragePaths(),
					authAdapter: providerAuthStoreAdapter,
					mcpAdapter: mcpAuthStoreAdapter,
					strategy: strategy as AuthStorageConflictStrategy,
					stores,
				});
			});
			runtimeLocalAutoReview(state).revokeAuth();
			state.requestAgentInvalidation();
			sendRequestResult("auth.storage.resolve_conflict", id, {
				ok: true,
				active: resolved.active,
				resolved_stores: resolved.resolvedStores,
			} satisfies AuthStorageResolveConflictResult);
			log(
				`auth.storage.resolve_conflict strategy=${strategy} stores=${resolved.resolvedStores.join(",")} active=${resolved.active}`,
			);
		} catch (error) {
			if (error instanceof Error && error.message === "runtime busy") {
				sendError(id, {
					code: RPC_ERROR_CODE.RUNTIME_BUSY,
					message: "runtime busy",
				});
				return;
			}
			sendError(id, {
				code: RPC_ERROR_CODE.RUNTIME_INTERNAL,
				message: `failed to resolve credential conflict: ${failureMessage(error)}`,
			});
		}
	};

	const loginRequests = new Set<Promise<void>>();
	return {
		handleStatus,
		handleLogin: async (id: string, raw: unknown) => {
			const request = handleLogin(id, raw);
			loginRequests.add(request);
			try {
				await request;
			} finally {
				loginRequests.delete(request);
			}
		},
		cancelPendingLogin: async () => {
			loginAdmissionClosed = true;
			if (pending) settle(pending, true);
			await Promise.allSettled(loginRequests);
		},
		handleLoginComplete,
		handleLoginCancel,
		handleResolveConflict,
	};
};
