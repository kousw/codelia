import type { ToolOutputRef } from "../../types/llm";

export type ToolOutputCacheRecord = {
	tool_call_id: string;
	tool_name: string;
	content: string;
	is_error?: boolean;
};

export type ToolOutputCacheReadOptions = {
	offset?: number;
	limit?: number;
};

export type ToolOutputCacheReadLineOptions = {
	line_number: number;
	char_offset?: number;
	char_limit?: number;
};

export type ToolOutputCacheSearchOptions = {
	pattern: string;
	regex?: boolean;
	before?: number;
	after?: number;
	max_matches?: number;
};

export type ToolOutputCacheFileRecord = {
	tool_call_id: string;
	tool_name: string;
	file_path: string;
	byte_size: number;
	line_count: number;
	is_error?: boolean;
};

export type ToolOutputCacheStore = {
	save: (
		record: ToolOutputCacheRecord,
	) => Promise<ToolOutputRef> | ToolOutputRef;
	saveFile?: (
		record: ToolOutputCacheFileRecord,
	) => Promise<ToolOutputRef> | ToolOutputRef;
	/**
	 * Optional directory on the same filesystem as the cache store where callers
	 * can stage private spill files for atomic same-FS `saveFile` rename.
	 */
	getSpillParentDir?: () => string;
	read?: (
		refId: string,
		options?: ToolOutputCacheReadOptions,
	) => Promise<string> | string;
	readLine?: (
		refId: string,
		options: ToolOutputCacheReadLineOptions,
	) => Promise<string> | string;
	grep?: (
		refId: string,
		options: ToolOutputCacheSearchOptions,
	) => Promise<string> | string;
};
