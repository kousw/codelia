import type { SupportedShellDialect } from "./types";

const MAX_ZSH_AUTOLOAD_RESOLVE = 64;

export type RawShellDump = Readonly<{
	dialect: SupportedShellDialect | "non-posix";
	env: Readonly<Record<string, string>>;
	builtins: ReadonlySet<string>;
	hooks: ReadonlySet<string>;
	aliases: Readonly<Record<string, string>>;
	functions: Readonly<Record<string, { body: string; sourceFile?: string }>>;
	diagnostics: readonly string[];
}>;

const posixSingleQuote = (value: string): string =>
	`'${value.replaceAll("'", "'\\''")}'`;

export const buildZshDumpScript = (
	nonce: string,
	workspaceRoot?: string,
): string => {
	const mark = (name: string) => `__CODELIA_SNAP_${nonce}_${name}__`;
	const wsGuard = workspaceRoot
		? [
				`__c_ws=${posixSingleQuote(workspaceRoot)}`,
				`__c_ro_fpath=()`,
				`for __c_fp in $fpath; do`,
				`  case "$__c_fp" in "$__c_ws"|"$__c_ws"/*) continue ;; esac`,
				`  __c_ro_fpath+=("$__c_fp")`,
				`done`,
				`fpath=($__c_ro_fpath)`,
			]
		: [];
	return [
		`\\builtin emulate -LR zsh`,
		`\\builtin zmodload zsh/parameter 2>/dev/null || \\builtin true`,
		`\\builtin zmodload zsh/zleparameter 2>/dev/null || \\builtin true`,
		...wsGuard,
		// Collect actual completion/widget function names (values of $_comps and user:* widgets),
		// NOT command-name keys of $_comps.
		`\\builtin typeset -A __c_skip_hooks`,
		`for __c_h in \${precmd_functions[@]} \${preexec_functions[@]} \${chpwd_functions[@]} \${periodic_functions[@]} \${zshexit_functions[@]} \${zshaddhistory_functions[@]} \${(v)_comps}; do`,
		`  [[ -n "$__c_h" ]] && __c_skip_hooks[$__c_h]=1`,
		`done`,
		`for __c_w in \${(v)widgets}; do`,
		`  case "$__c_w" in user:*) __c_skip_hooks[\${__c_w#user:}]=1 ;; esac`,
		`done`,
		// Eagerly resolve only non-completion, non-underscore-stub autoload functions up to a strict cap
		// so compinit environments (~1000 completion stubs) stay fast and bounded.
		`\\builtin typeset -i __c_loaded=0`,
		`for __c_fn in \${(k)functions}; do`,
		`  (( __c_loaded >= ${MAX_ZSH_AUTOLOAD_RESOLVE} )) && \\builtin break`,
		`  [[ -n "\${__c_skip_hooks[$__c_fn]}" || "$__c_fn" == _* ]] && \\builtin continue`,
		`  case "\${functions[$__c_fn]}" in`,
		`    *'builtin autoload'*)`,
		`      \\builtin autoload +X -- "$__c_fn" 2>/dev/null && (( __c_loaded++ )) || \\builtin true`,
		`      ;;`,
		`  esac`,
		`done`,
		`\\builtin printf '%s\\n' '${mark("ENV0_START")}'`,
		`if [[ -x /usr/bin/env ]]; then /usr/bin/env -0; else \\command env -0; fi`,
		`\\builtin printf '\\n%s\\n' '${mark("ENV0_END")}'`,
		`\\builtin printf '%s\\n' '${mark("BUILTINS_START")}'`,
		`\\builtin print -r -l -- \${(k)builtins} \${(k)dis_builtins} \${(k)reswords} 2>/dev/null || \\builtin true`,
		`\\builtin printf '%s\\n' '${mark("BUILTINS_END")}'`,
		`\\builtin printf '%s\\n' '${mark("HOOKS_START")}'`,
		`\\builtin print -r -l -- \${(k)__c_skip_hooks} 2>/dev/null || \\builtin true`,
		`\\builtin printf '%s\\n' '${mark("HOOKS_END")}'`,
		`\\builtin printf '%s\\n' '${mark("ALIASES_START")}'`,
		`for __c_al in \${(k)aliases}; do`,
		`  \\builtin printf '%s\\0%s\\0' "$__c_al" "\${aliases[$__c_al]}"`,
		`done`,
		`\\builtin printf '\\n%s\\n' '${mark("ALIASES_END")}'`,
		`\\builtin printf '%s\\n' '${mark("FUNCTIONS_START")}'`,
		`for __c_fn in \${(k)functions}; do`,
		`  [[ -n "\${__c_skip_hooks[$__c_fn]}" ]] && \\builtin continue`,
		`  case "\${functions[$__c_fn]}" in *'builtin autoload'*) \\builtin continue ;; esac`,
		`  \\builtin printf '%s\\0%s\\0%s\\0' "$__c_fn" "\${functions_source[$__c_fn]:-}" "\${functions[$__c_fn]}"`,
		`done`,
		`\\builtin printf '\\n%s\\n' '${mark("FUNCTIONS_END")}'`,
	].join("\n");
};

export const buildBashDumpScript = (nonce: string): string => {
	const mark = (name: string) => `__CODELIA_SNAP_${nonce}_${name}__`;
	// Entering POSIX mode via variable assignment avoids being hijacked by a user-defined `set` function.
	// Use builtin `while read` and NUL-delimited per-function `declare -f` (no external `sed`, no heredoc `}` mis-splits).
	return [
		`POSIXLY_CORRECT=1`,
		`unset -f builtin command printf unset enable compgen alias declare read 2>/dev/null || true`,
		`\\builtin printf '%s\\n' '${mark("ENV0_START")}'`,
		`if [ -x /usr/bin/env ]; then /usr/bin/env -0; else \\command env -0; fi`,
		`\\builtin printf '\\n%s\\n' '${mark("ENV0_END")}'`,
		`\\builtin printf '%s\\n' '${mark("BUILTINS_START")}'`,
		`\\builtin enable -a 2>/dev/null | while IFS= \\builtin read -r __c_line; do __c_line="\${__c_line#enable -n }"; __c_line="\${__c_line#enable }"; \\builtin printf '%s\\n' "$__c_line"; done`,
		`\\builtin compgen -k 2>/dev/null || true`,
		`\\builtin printf '%s\\n' '${mark("BUILTINS_END")}'`,
		`\\builtin printf '%s\\n' '${mark("ALIASES_START")}'`,
		`\\builtin alias -p 2>/dev/null || true`,
		`\\builtin printf '%s\\n' '${mark("ALIASES_END")}'`,
		`\\builtin printf '%s\\n' '${mark("FUNCTIONS_START")}'`,
		`while IFS= \\builtin read -r __c_fn; do`,
		`  [ -z "$__c_fn" ] && continue`,
		`  __c_def="$(\\builtin declare -f -- "$__c_fn" 2>/dev/null)" || continue`,
		`  \\builtin printf '%s\\0%s\\0' "$__c_fn" "$__c_def"`,
		`done <<__CODELIA_FNS_${nonce}__`,
		`$(\\builtin compgen -A function 2>/dev/null || true)`,
		`__CODELIA_FNS_${nonce}__`,
		`\\builtin printf '\\n%s\\n' '${mark("FUNCTIONS_END")}'`,
	].join("\n");
};

export const buildPosixDumpScript = (nonce: string): string => {
	const mark = (name: string) => `__CODELIA_SNAP_${nonce}_${name}__`;
	return [
		`printf '%s\\n' '${mark("ENV0_START")}'`,
		`if [ -x /usr/bin/env ]; then /usr/bin/env -0; else env -0; fi`,
		`printf '\\n%s\\n' '${mark("ENV0_END")}'`,
		`printf '%s\\n' '${mark("ALIASES_START")}'`,
		`alias 2>/dev/null || true`,
		`printf '%s\\n' '${mark("ALIASES_END")}'`,
	].join("\n");
};

const extractSection = (
	raw: Buffer,
	nonce: string,
	name: string,
): Buffer | undefined => {
	const startMarker = Buffer.from(`__CODELIA_SNAP_${nonce}_${name}_START__\n`);
	const endMarker = Buffer.from(`__CODELIA_SNAP_${nonce}_${name}_END__`);
	const startIdx = raw.indexOf(startMarker);
	if (startIdx === -1) return undefined;
	const bodyStart = startIdx + startMarker.length;
	const endIdx = raw.indexOf(endMarker, bodyStart);
	if (endIdx === -1) return undefined;
	return raw.subarray(bodyStart, endIdx);
};

export const parseEnv0Buffer = (buf: Buffer): Record<string, string> => {
	const env: Record<string, string> = {};
	let offset = 0;
	while (offset < buf.length) {
		const nul = buf.indexOf(0, offset);
		const end = nul === -1 ? buf.length : nul;
		const entry = buf.subarray(offset, end).toString("utf8");
		const eq = entry.indexOf("=");
		if (eq > 0) {
			const key = entry.slice(0, eq);
			const value = entry.slice(eq + 1);
			if (key !== "CODELIA_SHELL_SNAPSHOT") env[key] = value;
		}
		if (nul === -1) break;
		offset = nul + 1;
	}
	return env;
};

const splitNulChunks = (buf: Buffer): string[] => {
	const parts: string[] = [];
	let offset = 0;
	while (offset < buf.length) {
		const nul = buf.indexOf(0, offset);
		if (nul === -1) break;
		parts.push(buf.subarray(offset, nul).toString("utf8"));
		offset = nul + 1;
	}
	return parts;
};

const parseNulPairs = (buf: Buffer): Record<string, string> => {
	const result: Record<string, string> = {};
	const parts = splitNulChunks(buf);
	for (let i = 0; i + 1 < parts.length; i += 2) {
		if (parts[i]) result[parts[i]] = parts[i + 1];
	}
	return result;
};

const parseNulTriples = (
	buf: Buffer,
): Record<string, { body: string; sourceFile?: string }> => {
	const result: Record<string, { body: string; sourceFile?: string }> = {};
	const parts = splitNulChunks(buf);
	for (let i = 0; i + 2 < parts.length; i += 3) {
		const name = parts[i];
		const sourceFile = parts[i + 1]?.trim() || undefined;
		if (name) {
			result[name] = {
				body: parts[i + 2],
				...(sourceFile ? { sourceFile } : {}),
			};
		}
	}
	return result;
};

export const parsePosixAliases = (text: string): Record<string, string> => {
	const aliases: Record<string, string> = {};
	for (const line of text.split(/\r?\n/u)) {
		const match = /^(?:alias\s+(?:--\s+)?)?([A-Za-z0-9_.-]+)=(.*)$/u.exec(line);
		if (!match) continue;
		const trimmed = match[2].trim();
		aliases[match[1]] =
			trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2
				? trimmed.slice(1, -1).replaceAll("'\\''", "'")
				: trimmed;
	}
	return aliases;
};

/** Parse NUL-delimited or line-delimited Bash `declare -f` output. */
export const parseBashDeclareFunctions = (
	raw: Buffer | string,
): Record<string, { body: string }> => {
	if (Buffer.isBuffer(raw) && raw.includes(0)) {
		const pairs = parseNulPairs(raw);
		const result: Record<string, { body: string }> = {};
		for (const [name, body] of Object.entries(pairs)) {
			if (body.trim()) result[name] = { body };
		}
		return result;
	}
	const text = typeof raw === "string" ? raw : raw.toString("utf8");
	const result: Record<string, { body: string }> = {};
	let currentName: string | undefined;
	let currentLines: string[] = [];
	for (const line of text.split(/\r?\n/u)) {
		if (!currentName) {
			const header = /^([^\s()]+)\s*\(\)\s*$/u.exec(line);
			if (header) {
				currentName = header[1];
				currentLines = [line];
			}
			continue;
		}
		currentLines.push(line);
		if (line === "}") {
			result[currentName] = { body: currentLines.join("\n") };
			currentName = undefined;
			currentLines = [];
		}
	}
	return result;
};

export const parseRawShellDump = (
	raw: Buffer,
	nonce: string,
	dialect: SupportedShellDialect,
): RawShellDump | undefined => {
	const envBuf = extractSection(raw, nonce, "ENV0");
	if (!envBuf) return undefined;
	const env = parseEnv0Buffer(envBuf);
	const readLines = (name: string): Set<string> => {
		const set = new Set<string>();
		const buf = extractSection(raw, nonce, name);
		if (!buf) return set;
		for (const line of buf.toString("utf8").split(/\r?\n/u)) {
			const trimmed = line.trim();
			if (trimmed) set.add(trimmed);
		}
		return set;
	};
	const builtins = readLines("BUILTINS");
	const hooks = readLines("HOOKS");
	const aliasesBuf = extractSection(raw, nonce, "ALIASES");
	const functionsBuf = extractSection(raw, nonce, "FUNCTIONS");

	let aliases: Record<string, string> = {};
	let functions: Record<string, { body: string; sourceFile?: string }> = {};
	if (dialect === "zsh") {
		if (aliasesBuf) aliases = parseNulPairs(aliasesBuf);
		if (functionsBuf) functions = parseNulTriples(functionsBuf);
	} else if (dialect === "bash") {
		if (aliasesBuf) aliases = parsePosixAliases(aliasesBuf.toString("utf8"));
		if (functionsBuf) functions = parseBashDeclareFunctions(functionsBuf);
	} else if (aliasesBuf) {
		aliases = parsePosixAliases(aliasesBuf.toString("utf8"));
	}

	return Object.freeze({
		dialect,
		env: Object.freeze(env),
		builtins,
		hooks,
		aliases: Object.freeze(aliases),
		functions: Object.freeze(functions),
		diagnostics: Object.freeze([]),
	});
};
