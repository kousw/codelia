import dns from "node:dns/promises";
import net from "node:net";
import { normalizeShellNetworkDomainPattern } from "@codelia/config";

export const NETWORK_CEILING_ANY = "*";

export const normalizeNetworkDomainPattern = (raw: string): string | null =>
	normalizeShellNetworkDomainPattern(raw);

/**
 * Normalize and validate an exact public DNS hostname (no wildcard prefix).
 */
export const normalizeNetworkHostname = (raw: string): string | null => {
	const normalized = normalizeNetworkDomainPattern(raw);
	if (!normalized || normalized.startsWith("*.")) return null;
	if (net.isIP(normalized) !== 0) return null;
	return normalized;
};

/**
 * Check whether an allow/deny pattern covers a concrete hostname or narrower
 * domain pattern. Supports:
 * - exact match (`registry.npmjs.org` covers `registry.npmjs.org`)
 * - subdomain wildcard (`*.github.com` covers `api.github.com`, `a.b.github.com`,
 *   `*.api.github.com`, and `*.github.com`, but NOT `github.com` apex)
 * - internal ceiling sentinel `"*"` (when `allowCeilingWildcard` is true)
 */
export const networkPatternCoversTarget = (
	pattern: string,
	target: string,
	options: { allowCeilingWildcard?: boolean } = {},
): boolean => {
	if (options.allowCeilingWildcard && pattern === NETWORK_CEILING_ANY) {
		return normalizeNetworkDomainPattern(target) !== null;
	}
	const normalizedPattern = normalizeNetworkDomainPattern(pattern);
	const normalizedTarget = normalizeNetworkDomainPattern(target);
	if (!normalizedPattern || !normalizedTarget) return false;
	if (normalizedPattern === normalizedTarget) return true;
	if (!normalizedPattern.startsWith("*.")) return false;
	const suffix = normalizedPattern.slice(1); // ".example.com"
	const targetBody = normalizedTarget.startsWith("*.")
		? normalizedTarget.slice(2)
		: normalizedTarget;
	return targetBody.endsWith(suffix) && targetBody.length > suffix.length;
};

/**
 * Return true if any deny pattern covers the given target domain or pattern.
 * When a broader allow pattern (e.g. `*.githubusercontent.com`) coexists with a
 * narrower deny pattern (e.g. `evil.githubusercontent.com`), the deny pattern
 * carves out an exception enforced by the egress proxy rather than invalidating
 * the broader allow pattern.
 */
export const networkTargetCoveredByDeny = (
	target: string,
	denyPatterns: readonly string[],
): boolean =>
	denyPatterns.some((deny) => networkPatternCoversTarget(deny, target));

/**
 * Shared-hosting / multi-tenant suffixes and common two-label public suffixes
 * where a model-requested wildcard (`*.<suffix>`) would grant overly broad
 * egress to attacker-controlled subdomains. User-authored global config entries
 * remain permitted at the operator's discretion.
 */
const DISALLOWED_MODEL_WILDCARD_BASES: ReadonlySet<string> = new Set([
	// Common multi-label public suffixes
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"co.jp",
	"ne.jp",
	"or.jp",
	"go.jp",
	"com.au",
	"net.au",
	"org.au",
	"com.br",
	"co.in",
	"co.kr",
	"com.cn",
	"com.tw",
	"com.hk",
	"com.sg",
	"com.mx",
	"co.nz",
	// Multi-tenant shared hosting / tunneling / object storage bases
	"github.io",
	"gitlab.io",
	"amazonaws.com",
	"s3.amazonaws.com",
	"cloudfront.net",
	"azurewebsites.net",
	"azurefd.net",
	"blob.core.windows.net",
	"herokuapp.com",
	"vercel.app",
	"netlify.app",
	"pages.dev",
	"workers.dev",
	"r2.dev",
	"appspot.com",
	"cloudfunctions.net",
	"web.app",
	"firebaseapp.com",
	"run.app",
	"fly.dev",
	"deno.dev",
	"surge.sh",
	"blogspot.com",
	"onrender.com",
	"railway.app",
	"ngrok.io",
	"ngrok.app",
	"ngrok-free.app",
	"ngrok-free.dev",
	"loca.lt",
	"trycloudflare.com",
]);

/**
 * Return true if a normalized domain pattern is a wildcard targeting a
 * shared-hosting / multi-tenant or common public suffix base.
 */
export const isDisallowedModelWildcard = (pattern: string): boolean => {
	const normalized = normalizeNetworkDomainPattern(pattern);
	if (!normalized?.startsWith("*.")) return false;
	const base = normalized.slice(2);
	if (DISALLOWED_MODEL_WILDCARD_BASES.has(base)) return true;
	// Regional AWS S3 / service endpoints (e.g. `*.s3.us-east-1.amazonaws.com`).
	if (base.endsWith(".amazonaws.com")) return true;
	return false;
};

export type ShellNetworkPolicyEvaluation = Readonly<{
	configuredAllowDomains: readonly string[];
	configuredDenyDomains: readonly string[];
	requestedDomains: readonly string[];
	effectiveAllowDomains: readonly string[];
	invalidRequestedDomains: boolean;
	disallowedWildcardRequested: boolean;
	deniedRequestedDomains: boolean;
	hasWildcardRequest: boolean;
	hasAdditionalNetwork: boolean;
}>;

/**
 * Evaluate requested per-command `network_allow_domains` against verified
 * user-owned global `shell.network` policy.
 *
 * Security invariants:
 * - Global `allow_domains` are NEVER implicitly attached to commands that did
 *   not explicitly request `network_allow_domains` (prevents breaking
 *   unsupported backends and prevents ambient network exposure on offline runs).
 * - Pre-approved bypass of additional-network review/confirmation applies only
 *   when `allowPreApprovedBypass` is true (non-opaque, non-humanOnly,
 *   non-destructive, non-wildcard request).
 */
export const evaluateShellNetworkRequest = (input: {
	rawRequestedDomains: readonly string[] | undefined;
	shellNetworkPolicy?: Readonly<{
		allowDomains?: readonly string[];
		denyDomains?: readonly string[];
	}>;
	sandboxMode: "readonly" | "workspace-write" | "full-access";
	escalated: boolean;
	operatorProbe: boolean;
	origin: string;
	allowPreApprovedBypass: boolean;
}): ShellNetworkPolicyEvaluation => {
	const rawRequested =
		input.sandboxMode === "full-access" || input.escalated
			? []
			: (input.rawRequestedDomains ?? []);
	let invalidRequestedDomains = false;
	let disallowedWildcardRequested = false;
	const requestedDomains: string[] = [];

	for (const rawDomain of rawRequested) {
		const normalized = normalizeNetworkDomainPattern(rawDomain);
		if (!normalized) {
			invalidRequestedDomains = true;
			continue;
		}
		if (isDisallowedModelWildcard(normalized)) {
			disallowedWildcardRequested = true;
			continue;
		}
		if (!requestedDomains.includes(normalized)) {
			requestedDomains.push(normalized);
		}
	}
	requestedDomains.sort();

	const configuredDenyDomains = Object.freeze(
		[
			...new Set(
				(input.shellNetworkPolicy?.denyDomains ?? [])
					.map((entry) => normalizeNetworkDomainPattern(entry))
					.filter((entry): entry is string => entry !== null),
			),
		].sort(),
	);

	const canUseConfiguredAllow =
		input.sandboxMode !== "full-access" &&
		!input.escalated &&
		!input.operatorProbe &&
		input.origin !== "child_agent";

	const configuredAllowDomains = Object.freeze(
		canUseConfiguredAllow
			? [
					...new Set(
						(input.shellNetworkPolicy?.allowDomains ?? [])
							.map((entry) => normalizeNetworkDomainPattern(entry))
							.filter(
								(entry): entry is string =>
									entry !== null &&
									!networkTargetCoveredByDeny(entry, configuredDenyDomains),
							),
					),
				].sort()
			: [],
	);

	const deniedRequestedDomains = requestedDomains.some((domain) =>
		networkTargetCoveredByDeny(domain, configuredDenyDomains),
	);
	const hasWildcardRequest = requestedDomains.some((domain) =>
		domain.startsWith("*."),
	);

	// Effective allowlist is populated strictly from explicit per-command
	// requests (never ambiently attached to offline commands).
	const effectiveAllowDomains = Object.freeze(
		input.sandboxMode === "full-access" ||
			input.escalated ||
			input.operatorProbe
			? []
			: requestedDomains.filter(
					(domain) =>
						!networkTargetCoveredByDeny(domain, configuredDenyDomains),
				),
	);

	const allCoveredByConfiguredAllow =
		requestedDomains.length > 0 &&
		requestedDomains.every((domain) =>
			configuredAllowDomains.some((allowed) =>
				networkPatternCoversTarget(allowed, domain),
			),
		);

	const preApproved =
		allCoveredByConfiguredAllow &&
		input.allowPreApprovedBypass &&
		!hasWildcardRequest;

	const hasAdditionalNetwork = requestedDomains.length > 0 && !preApproved;

	return Object.freeze({
		configuredAllowDomains,
		configuredDenyDomains,
		requestedDomains: Object.freeze(requestedDomains),
		effectiveAllowDomains,
		invalidRequestedDomains,
		disallowedWildcardRequested,
		deniedRequestedDomains,
		hasWildcardRequest,
		hasAdditionalNetwork,
	});
};

const parseIpv4Octets = (
	ip: string,
): [number, number, number, number] | null => {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
		const value = Number(part);
		if (!Number.isInteger(value) || value < 0 || value > 255) return null;
		nums.push(value);
	}
	return [nums[0], nums[1], nums[2], nums[3]];
};

export const isBlockedIpv4 = (ip: string): boolean => {
	const octets = parseIpv4Octets(ip);
	if (!octets) return true;
	const [a, b, c] = octets;
	// 0.0.0.0/8 (current network / unspecified)
	if (a === 0) return true;
	// 10.0.0.0/8 (RFC 1918 private)
	if (a === 10) return true;
	// 100.64.0.0/10 (RFC 6598 CGNAT / Tailscale / cloud internal)
	if (a === 100 && b >= 64 && b <= 127) return true;
	// 127.0.0.0/8 (loopback)
	if (a === 127) return true;
	// 169.254.0.0/16 (link-local + cloud metadata 169.254.169.254)
	if (a === 169 && b === 254) return true;
	// 172.16.0.0/12 (RFC 1918 private)
	if (a === 172 && b >= 16 && b <= 31) return true;
	// 192.0.0.0/24 (IETF protocol assignments)
	if (a === 192 && b === 0 && c === 0) return true;
	// 192.0.2.0/24 (TEST-NET-1)
	if (a === 192 && b === 0 && c === 2) return true;
	// 192.88.99.0/24 (6to4 relay anycast, deprecated)
	if (a === 192 && b === 88 && c === 99) return true;
	// 192.168.0.0/16 (RFC 1918 private)
	if (a === 192 && b === 168) return true;
	// 198.18.0.0/15 (benchmarking)
	if (a === 198 && (b === 18 || b === 19)) return true;
	// 198.51.100.0/24 (TEST-NET-2)
	if (a === 198 && b === 51 && c === 100) return true;
	// 203.0.113.0/24 (TEST-NET-3)
	if (a === 203 && b === 0 && c === 113) return true;
	// 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved + 255.255.255.255)
	if (a >= 224) return true;
	return false;
};

const expandIpv6Groups = (raw: string): number[] | null => {
	// Strip zone index (e.g. %en0) — link-local with zone is always blocked anyway.
	const ip = raw.split("%")[0]?.toLowerCase() ?? "";
	if (!ip || net.isIPv6(ip) === false) return null;
	// Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
	let normalized = ip;
	const lastColon = ip.lastIndexOf(":");
	if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
		const ipv4 = parseIpv4Octets(ip.slice(lastColon + 1));
		if (!ipv4) return null;
		const hi = ((ipv4[0] << 8) | ipv4[1]).toString(16);
		const lo = ((ipv4[2] << 8) | ipv4[3]).toString(16);
		normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
	}
	const halves = normalized.split("::");
	if (halves.length > 2) return null;
	const parsePart = (part: string): number[] | null => {
		if (!part) return [];
		const out: number[] = [];
		for (const segment of part.split(":")) {
			if (!/^[0-9a-f]{1,4}$/.test(segment)) return null;
			out.push(Number.parseInt(segment, 16));
		}
		return out;
	};
	const left = parsePart(halves[0] ?? "");
	const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
	if (!left || !right) return null;
	if (halves.length === 1) {
		return left.length === 8 ? left : null;
	}
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
};

const groupsToIpv4 = (hi: number, lo: number): string =>
	`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

export const isBlockedIpv6 = (raw: string): boolean => {
	// Any scoped IPv6 address (with %zone) is link-local / interface-local.
	if (raw.includes("%")) return true;
	const groups = expandIpv6Groups(raw);
	if (!groups) return true;
	const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
	// ::/96 (deprecated IPv4-compatible IPv6, including ::/128 and ::1/128)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return true;
	}
	// ::ffff:0:0/96 (IPv4-mapped IPv6)
	if (
		g0 === 0 &&
		g1 === 0 &&
		g2 === 0 &&
		g3 === 0 &&
		g4 === 0 &&
		g5 === 0xffff
	) {
		return isBlockedIpv4(groupsToIpv4(g6, g7));
	}
	// ::ffff:0:0:0/96 (IPv4-translated)
	if (
		g0 === 0 &&
		g1 === 0 &&
		g2 === 0 &&
		g3 === 0 &&
		g4 === 0xffff &&
		g5 === 0
	) {
		return isBlockedIpv4(groupsToIpv4(g6, g7));
	}
	// 64:ff9b::/96 (well-known NAT64) and 64:ff9b:1::/48 (local-use NAT64)
	if (g0 === 0x0064 && g1 === 0xff9b) {
		if (g2 === 1) return true;
		if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
			return isBlockedIpv4(groupsToIpv4(g6, g7));
		}
	}
	// 100::/64 (discard-only)
	if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
	// 2001::/32 (Teredo), 2001:10::/28 (ORCHID), and 2001:db8::/32 (documentation)
	if (
		g0 === 0x2001 &&
		(g1 === 0x0000 || (g1 & 0xfff0) === 0x0010 || g1 === 0x0db8)
	) {
		return true;
	}
	// 2002::/16 (6to4 — check embedded IPv4)
	if (g0 === 0x2002) {
		return isBlockedIpv4(groupsToIpv4(g1, g2));
	}
	// fc00::/7 (unique local addresses)
	if ((g0 & 0xfe00) === 0xfc00) return true;
	// fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
	if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
	// ff00::/8 (multicast)
	if ((g0 & 0xff00) === 0xff00) return true;
	return false;
};

/**
 * Return true if an IP address belongs to loopback, private, link-local,
 * metadata, CGNAT, multicast, reserved, or unparseable ranges.
 */
export const isBlockedIpAddress = (ip: string): boolean => {
	const trimmed = ip.trim();
	const version = net.isIP(trimmed.split("%")[0] ?? "");
	if (version === 4) return isBlockedIpv4(trimmed);
	if (version === 6) return isBlockedIpv6(trimmed);
	return true;
};

export type ResolvedPublicAddress = Readonly<{
	address: string;
	family: 4 | 6;
}>;

export type HostLookupFn = (
	hostname: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultHostLookup: HostLookupFn = async (hostname) =>
	dns.lookup(hostname, { all: true, verbatim: true });

/**
 * Resolve a hostname on the host and ensure EVERY returned IP address is
 * public (not loopback/private/link-local/metadata/reserved). Returns all
 * validated addresses ordered IPv4-first so callers can fall back across
 * multi-homed records while still pinning TCP connects to validated IPs.
 */
export const resolveAndValidatePublicAddresses = async (
	hostname: string,
	options: {
		lookup?: HostLookupFn;
		/** Test-only override; never exposed in production configuration. */
		allowPrivateIpsForTesting?: boolean;
	} = {},
): Promise<readonly ResolvedPublicAddress[]> => {
	const lookup = options.lookup ?? defaultHostLookup;
	const records = await lookup(hostname);
	if (!records || records.length === 0) {
		throw new Error("dns_resolution_empty");
	}
	const seen = new Set<string>();
	const ipv4: ResolvedPublicAddress[] = [];
	const ipv6: ResolvedPublicAddress[] = [];
	for (const record of records) {
		const family = record.family === 6 ? 6 : record.family === 4 ? 4 : null;
		if (!family) throw new Error("dns_invalid_address_family");
		if (
			!options.allowPrivateIpsForTesting &&
			isBlockedIpAddress(record.address)
		) {
			throw new Error("blocked_private_ip");
		}
		const key = `${family}:${record.address}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const entry = Object.freeze({ address: record.address, family });
		if (family === 4) ipv4.push(entry);
		else ipv6.push(entry);
	}
	const ordered = [...ipv4, ...ipv6];
	if (ordered.length === 0) throw new Error("dns_resolution_empty");
	return Object.freeze(ordered);
};

export const resolveAndValidatePublicHost = async (
	hostname: string,
	options: {
		lookup?: HostLookupFn;
		/** Test-only override; never exposed in production configuration. */
		allowPrivateIpsForTesting?: boolean;
	} = {},
): Promise<ResolvedPublicAddress> => {
	const addresses = await resolveAndValidatePublicAddresses(hostname, options);
	return addresses[0];
};

/** Proxy env keys controlled by the runtime when scoped egress proxy is active. */
export const MANAGED_PROXY_ENV_KEYS: ReadonlySet<string> = new Set([
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"FTP_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"ftp_proxy",
	"no_proxy",
]);

export const buildLoopbackProxyEnv = (
	port: number,
): Readonly<Record<string, string>> => {
	const url = `http://127.0.0.1:${port}`;
	return Object.freeze({
		HTTP_PROXY: url,
		HTTPS_PROXY: url,
		ALL_PROXY: url,
		http_proxy: url,
		https_proxy: url,
		all_proxy: url,
	});
};
