export type McpServerNotification = {
	method: string;
	params?: unknown;
};

export type McpRequestOptions = {
	timeoutMs: number;
	signal?: AbortSignal;
};

export type McpClient = {
	request(
		method: string,
		params: unknown,
		options: McpRequestOptions,
	): Promise<unknown>;
	notify(method: string, params: unknown): Promise<void>;
	close(): Promise<void>;
};

export {
	type HttpClientOptions,
	HttpMcpClient,
	isMcpHttpAuthError,
	isMcpHttpSessionExpiredError,
	McpHttpError,
} from "./http-client";
export { type StdioClientOptions, StdioMcpClient } from "./stdio-client";
