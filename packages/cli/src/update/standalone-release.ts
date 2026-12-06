import { createHash } from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type FetchLike, readBoundedText } from "./registry";
import { compareVersions, isValidVersion } from "./semver";

export const DEFAULT_STANDALONE_RELEASE_BASE_URL =
	"https://github.com/kousw/codelia/releases";
export const STANDALONE_SUPPORTED_TARGETS = [
	"darwin-arm64",
	"linux-x64",
	"linux-x64-baseline",
] as const;
export type StandaloneTarget = (typeof STANDALONE_SUPPORTED_TARGETS)[number];

const CHECK_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_CHECKSUMS_BYTES = 256 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

declare const __CODELIA_STANDALONE_TARGET__: string | undefined;

export type StandaloneReleaseSource =
	| {
			kind: "https";
			baseUrl: string;
			githubReleases: boolean;
			normalizedId: string;
	  }
	| { kind: "local"; dir: string; normalizedId: string };

export type StandaloneChecksumEntry = {
	version: string;
	archiveName: string;
	sha256: string;
};

const isSupportedTarget = (value: string): value is StandaloneTarget =>
	(STANDALONE_SUPPORTED_TARGETS as readonly string[]).includes(value);

export const resolveStandaloneTarget = (
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): StandaloneTarget | null => {
	if (typeof __CODELIA_STANDALONE_TARGET__ === "string") {
		const defined = __CODELIA_STANDALONE_TARGET__.trim();
		return isSupportedTarget(defined) ? defined : null;
	}
	if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
	if (platform === "linux" && arch === "x64") {
		try {
			return /(?:^|\s)avx2(?:\s|$)/.test(
				fsSync.readFileSync("/proc/cpuinfo", "utf8"),
			)
				? "linux-x64"
				: "linux-x64-baseline";
		} catch {
			return "linux-x64-baseline";
		}
	}
	return null;
};

const assertHttpsUrl = (raw: string, label: string): URL => {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid ${label}`);
	}
	if (parsed.protocol !== "https:") {
		throw new Error(`${label} must use https`);
	}
	if (parsed.username || parsed.password) {
		throw new Error(`${label} must not include embedded credentials`);
	}
	return parsed;
};

/** Resolves `CODELIA_RELEASE_BASE_URL` (HTTPS URL, `file://`, or local dir, matching `install.sh`). */
export const resolveStandaloneReleaseSource = (
	env: NodeJS.ProcessEnv = process.env,
): StandaloneReleaseSource => {
	const candidate =
		(env.CODELIA_RELEASE_BASE_URL ?? "").trim() ||
		DEFAULT_STANDALONE_RELEASE_BASE_URL;
	if (candidate.startsWith("https://")) {
		const parsed = assertHttpsUrl(candidate, "standalone release base URL");
		const pathname = parsed.pathname.replace(/\/+$/, "");
		const baseUrl = `${parsed.origin}${pathname}`;
		return {
			kind: "https",
			baseUrl,
			githubReleases: pathname.endsWith("/releases"),
			normalizedId: baseUrl,
		};
	}
	if (candidate.startsWith("file://")) {
		const dir = path.resolve(fileURLToPath(candidate));
		return { kind: "local", dir, normalizedId: `file://${dir}` };
	}
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
		throw new Error("Remote standalone release assets require an https:// URL");
	}
	if (!path.isAbsolute(candidate)) {
		throw new Error(
			"Local standalone release base path must be an absolute path",
		);
	}
	const dir = path.resolve(candidate);
	return { kind: "local", dir, normalizedId: `file://${dir}` };
};

export const computeStandaloneSourceId = (
	source: StandaloneReleaseSource,
	target: StandaloneTarget,
): string =>
	createHash("sha256")
		.update(`standalone:${target}:${source.normalizedId}`)
		.digest("hex");

export const buildStandaloneArchiveName = (
	version: string,
	target: StandaloneTarget,
): string => `codelia-v${version}-${target}.tar.gz`;

export const resolveChecksumsAssetLocation = (
	source: StandaloneReleaseSource,
	version?: string,
): string =>
	source.kind === "local"
		? path.join(source.dir, "SHA256SUMS")
		: source.githubReleases
			? `${source.baseUrl}/${version ? `download/v${version}` : "latest/download"}/SHA256SUMS`
			: `${source.baseUrl}/SHA256SUMS`;

export const resolveArchiveAssetLocation = (
	source: StandaloneReleaseSource,
	version: string,
	target: StandaloneTarget,
): string => {
	const name = buildStandaloneArchiveName(version, target);
	if (source.kind === "local") return path.join(source.dir, name);
	return source.githubReleases
		? `${source.baseUrl}/download/v${version}/${name}`
		: `${source.baseUrl}/${name}`;
};

export const parseStandaloneChecksums = (
	raw: string,
	target: StandaloneTarget,
): Map<string, StandaloneChecksumEntry> => {
	const entries = new Map<string, StandaloneChecksumEntry>();
	const rejected = new Set<string>();
	const suffix = `-${target}.tar.gz`;
	for (const line of raw.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/);
		if (parts.length !== 2) continue;
		const [digest, archiveName] = parts;
		if (!archiveName.startsWith("codelia-v") || !archiveName.endsWith(suffix)) {
			continue;
		}
		const version = archiveName.slice("codelia-v".length, -suffix.length);
		if (!/^\d+\.\d+\.\d+$/.test(version) || !isValidVersion(version)) continue;
		if (rejected.has(archiveName)) continue;
		if (entries.has(archiveName) || !/^[0-9a-fA-F]{64}$/.test(digest)) {
			entries.delete(archiveName);
			rejected.add(archiveName);
			continue;
		}
		entries.set(archiveName, {
			version,
			archiveName,
			sha256: digest.toLowerCase(),
		});
	}
	return entries;
};

const withHttpsResponse = async <T>(
	options: {
		url: string;
		accept: string;
		fetchImpl?: FetchLike;
		signal?: AbortSignal;
		timeoutMs: number;
	},
	consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> => {
	const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs);
	const onAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		let current = assertHttpsUrl(
			options.url,
			"standalone release URL",
		).toString();
		for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
			const response = await fetchImpl(current, {
				method: "GET",
				headers: { accept: options.accept },
				redirect: "manual",
				signal: controller.signal,
			});
			if (!REDIRECT_STATUSES.has(response.status)) {
				if (!response.ok) {
					throw new Error(`Release server returned HTTP ${response.status}`);
				}
				return await consume(response, controller.signal);
			}
			const location = response.headers.get("location");
			if (!location) {
				throw new Error(
					`Release redirect HTTP ${response.status} missing location`,
				);
			}
			if (hops === MAX_REDIRECTS) {
				throw new Error("Release download exceeded maximum redirects");
			}
			current = assertHttpsUrl(
				new URL(location, current).toString(),
				"release redirect URL",
			).toString();
		}
		throw new Error("Release download exceeded maximum redirects");
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
};

export const fetchStandaloneChecksumsText = async (options: {
	source: StandaloneReleaseSource;
	version?: string;
	fetchImpl?: FetchLike;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<string> => {
	const location = resolveChecksumsAssetLocation(
		options.source,
		options.version,
	);
	if (options.source.kind === "local") {
		if (options.signal?.aborted) throw new Error("Aborted");
		const info = await fs.stat(location);
		if (!info.isFile()) throw new Error("SHA256SUMS is not a regular file");
		if (info.size > MAX_CHECKSUMS_BYTES) {
			throw new Error("SHA256SUMS exceeded maximum allowed size");
		}
		return fs.readFile(location, "utf8");
	}
	return withHttpsResponse(
		{
			url: location,
			accept: "text/plain",
			fetchImpl: options.fetchImpl,
			signal: options.signal,
			timeoutMs: options.timeoutMs ?? CHECK_TIMEOUT_MS,
		},
		(response, signal) =>
			readBoundedText(response, MAX_CHECKSUMS_BYTES, "SHA256SUMS", signal),
	);
};

export const fetchLatestStandaloneRelease = async (options: {
	source: StandaloneReleaseSource;
	target: StandaloneTarget;
	fetchImpl?: FetchLike;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<StandaloneChecksumEntry> => {
	const raw = await fetchStandaloneChecksumsText(options);
	let latest: StandaloneChecksumEntry | null = null;
	for (const entry of parseStandaloneChecksums(raw, options.target).values()) {
		if (!latest || compareVersions(entry.version, latest.version) === 1) {
			latest = entry;
		}
	}
	if (!latest) {
		throw new Error(`SHA256SUMS has no valid release for ${options.target}`);
	}
	return latest;
};

export const downloadStandaloneArchive = async (options: {
	source: StandaloneReleaseSource;
	version: string;
	target: StandaloneTarget;
	expectedSha256: string;
	destination: string;
	fetchImpl?: FetchLike;
	signal?: AbortSignal;
	timeoutMs?: number;
}): Promise<void> => {
	const location = resolveArchiveAssetLocation(
		options.source,
		options.version,
		options.target,
	);
	const archiveName = buildStandaloneArchiveName(
		options.version,
		options.target,
	);
	const hash = createHash("sha256");

	if (options.source.kind === "local") {
		const info = await fs.stat(location);
		if (!info.isFile()) throw new Error(`${archiveName} is not a regular file`);
		if (info.size > MAX_ARCHIVE_BYTES) {
			throw new Error(`${archiveName} exceeded maximum allowed size`);
		}
		const handle = await fs.open(options.destination, "w", 0o600);
		try {
			for await (const chunk of fsSync.createReadStream(location)) {
				const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				hash.update(buf);
				await handle.write(buf);
			}
		} finally {
			await handle.close();
		}
	} else {
		await withHttpsResponse(
			{
				url: location,
				accept: "application/octet-stream",
				fetchImpl: options.fetchImpl,
				signal: options.signal,
				timeoutMs: options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
			},
			async (response, signal) => {
				const declared = Number.parseInt(
					response.headers.get("content-length") ?? "",
					10,
				);
				if (Number.isFinite(declared) && declared > MAX_ARCHIVE_BYTES) {
					throw new Error(`${archiveName} exceeded maximum allowed size`);
				}
				const handle = await fs.open(options.destination, "w", 0o600);
				try {
					if (!response.body) {
						if (signal.aborted) {
							throw new Error(`${archiveName} download aborted`);
						}
						const buf = Buffer.from(await response.arrayBuffer());
						if (signal.aborted) {
							throw new Error(`${archiveName} download aborted`);
						}
						if (buf.byteLength > MAX_ARCHIVE_BYTES) {
							throw new Error(`${archiveName} exceeded maximum allowed size`);
						}
						hash.update(buf);
						await handle.write(buf);
						return;
					}
					let total = 0;
					const reader = response.body.getReader();
					const onAbort = () => {
						void reader.cancel().catch(() => {
							// Best-effort stream cancellation on timeout/abort.
						});
					};
					signal.addEventListener("abort", onAbort, { once: true });
					try {
						for (;;) {
							if (signal.aborted) {
								throw new Error(`${archiveName} download aborted`);
							}
							const { done, value } = await reader.read();
							if (signal.aborted) {
								throw new Error(`${archiveName} download aborted`);
							}
							if (done) break;
							if (!value) continue;
							total += value.byteLength;
							if (total > MAX_ARCHIVE_BYTES) {
								await reader.cancel();
								throw new Error(`${archiveName} exceeded maximum allowed size`);
							}
							hash.update(value);
							await handle.write(value);
						}
					} finally {
						signal.removeEventListener("abort", onAbort);
						reader.releaseLock();
					}
				} finally {
					await handle.close();
				}
			},
		);
	}

	if (hash.digest("hex") !== options.expectedSha256.toLowerCase()) {
		throw new Error(`SHA-256 mismatch for ${archiveName}`);
	}
};
