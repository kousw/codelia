import type { ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import {
	type HostLookupFn,
	networkPatternCoversTarget,
	normalizeNetworkHostname,
	type ResolvedPublicAddress,
	resolveAndValidatePublicAddresses,
} from "./network-egress";
import { DEFAULT_TLS_SNI_TIMEOUT_MS, peekTlsClientHelloSni } from "./tls-sni";

const DEFAULT_ALLOWED_CONNECT_PORTS: ReadonlySet<number> = new Set([443]);
const DEFAULT_ALLOWED_HTTP_PORTS: ReadonlySet<number> = new Set([80, 443]);
const MAX_CONCURRENT_CONNECTIONS = 64;
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;
const SOCKET_IDLE_TIMEOUT_MS = 120_000;
const MAX_BLOCKED_ATTEMPTS = 20;

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"upgrade",
]);

export type BlockedNetworkAttempt = Readonly<{
	host: string;
	port: number;
	method: string;
	reason:
		| "domain_not_allowed"
		| "domain_denied"
		| "invalid_host"
		| "port_not_allowed"
		| "blocked_private_ip"
		| "host_header_mismatch"
		| "sni_mismatch"
		| "dns_error";
}>;

export type NetworkEgressProxyHandle = Readonly<{
	port: number;
	allowDomains: readonly string[];
	denyDomains: readonly string[];
	getBlockedAttempts: () => readonly BlockedNetworkAttempt[];
	close: () => Promise<void>;
}>;

export type NetworkEgressProxyOptions = {
	allowDomains: readonly string[];
	denyDomains?: readonly string[];
	/** Optional test hook to override host DNS resolution. */
	lookup?: HostLookupFn;
	/** Test-only override for allowed CONNECT ports (production defaults to 443). */
	allowedConnectPorts?: readonly number[];
	/** Test-only override for allowed HTTP ports (production defaults to 80, 443). */
	allowedHttpPorts?: readonly number[];
	/** Test-only override allowing loopback/private resolved IPs. */
	allowPrivateIpsForTesting?: boolean;
	/**
	 * Require a valid TLS ClientHello whose SNI matches the CONNECT target host
	 * before forwarding traffic upstream (default: true). Set to false only in
	 * tests exercising raw non-TLS TCP tunnels.
	 */
	requireTlsSni?: boolean;
	/** Timeout in ms while peeking TLS ClientHello bytes (default: 5s). */
	tlsSniTimeoutMs?: number;
	/** Max concurrent tunnels/requests (default 64). */
	maxConcurrentConnections?: number;
	/** Upstream connect timeout in ms (default 15s). */
	connectTimeoutMs?: number;
};

const parseAuthority = (
	raw: string,
	defaultPort?: number,
): { host: string; port: number } | null => {
	const trimmed = raw.trim();
	if (!trimmed || /[\s/\\@?]/.test(trimmed)) return null;
	if (trimmed.startsWith("[")) return null;
	const colon = trimmed.indexOf(":");
	if (colon === -1) {
		if (defaultPort === undefined) return null;
		return { host: trimmed, port: defaultPort };
	}
	if (trimmed.indexOf(":", colon + 1) !== -1) return null;
	const host = trimmed.slice(0, colon);
	const portText = trimmed.slice(colon + 1);
	if (!/^[1-9]\d{0,4}$/.test(portText)) return null;
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	return { host, port };
};

const stripHopByHopHeaders = (
	rawHeaders: http.IncomingHttpHeaders,
	options: { hostHeader?: string } = {},
): http.OutgoingHttpHeaders => {
	const connectionTokens = new Set(
		String(rawHeaders.connection ?? "")
			.split(",")
			.map((token) => token.trim().toLowerCase())
			.filter(Boolean),
	);
	const out: http.OutgoingHttpHeaders = {};
	for (const [key, value] of Object.entries(rawHeaders)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
		if (options.hostHeader !== undefined && lower === "host") continue;
		out[key] = value;
	}
	if (options.hostHeader !== undefined) {
		out.host = options.hostHeader;
	}
	return out;
};

const writeRawHttpError = (
	socket: Duplex,
	statusCode: number,
	statusText: string,
	message: string,
): void => {
	if (socket.destroyed || !socket.writable) return;
	const body = `${message}\n`;
	try {
		socket.end(
			`HTTP/1.1 ${statusCode} ${statusText}\r\n` +
				"Content-Type: text/plain; charset=utf-8\r\n" +
				`Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
				"Connection: close\r\n\r\n" +
				body,
		);
	} catch {
		socket.destroy();
	}
};

/**
 * Connect sequentially across validated public IP addresses (IPv4-first) so a
 * single unreachable A/AAAA record falls back to the next validated address
 * without re-querying DNS (preserving anti-DNS-rebinding pinning).
 */
const connectToValidatedAddresses = async (
	addresses: readonly ResolvedPublicAddress[],
	port: number,
	timeoutMs: number,
	trackSocket: (socket: net.Socket | Duplex) => void,
	isAborted: () => boolean,
): Promise<net.Socket> => {
	let lastError: Error = new Error("upstream_connect_failed");
	const perAttemptTimeout = Math.max(
		1_000,
		Math.floor(timeoutMs / Math.max(1, addresses.length)),
	);

	for (const addr of addresses) {
		if (isAborted()) {
			throw new Error("proxy_aborted");
		}
		try {
			const socket = await new Promise<net.Socket>((resolve, reject) => {
				const sock = net.connect({
					host: addr.address,
					port,
					family: addr.family,
				});
				trackSocket(sock);
				const timer = setTimeout(() => {
					sock.destroy(new Error("upstream_connect_timeout"));
				}, perAttemptTimeout);
				const onConnect = () => {
					clearTimeout(timer);
					sock.off("error", onError);
					resolve(sock);
				};
				const onError = (err: Error) => {
					clearTimeout(timer);
					sock.off("connect", onConnect);
					sock.destroy();
					reject(err);
				};
				sock.once("connect", onConnect);
				sock.once("error", onError);
			});
			return socket;
		} catch (error) {
			lastError =
				error instanceof Error ? error : new Error("upstream_connect_failed");
		}
	}
	throw lastError;
};

type PolicyCheckResult =
	| { ok: true; hostname: string; port: number }
	| {
			ok: false;
			status: number;
			reason: BlockedNetworkAttempt["reason"];
			message: string;
	  };

export async function startNetworkEgressProxy(
	options: NetworkEgressProxyOptions,
): Promise<NetworkEgressProxyHandle> {
	const allowDomains = Object.freeze([...new Set(options.allowDomains)].sort());
	const denyDomains = Object.freeze(
		[...new Set(options.denyDomains ?? [])].sort(),
	);
	const allowedConnectPorts = options.allowedConnectPorts
		? new Set(options.allowedConnectPorts)
		: DEFAULT_ALLOWED_CONNECT_PORTS;
	const allowedHttpPorts = options.allowedHttpPorts
		? new Set(options.allowedHttpPorts)
		: DEFAULT_ALLOWED_HTTP_PORTS;
	const requireTlsSni = options.requireTlsSni ?? true;
	const tlsSniTimeoutMs = options.tlsSniTimeoutMs ?? DEFAULT_TLS_SNI_TIMEOUT_MS;
	const maxConnections =
		options.maxConcurrentConnections ?? MAX_CONCURRENT_CONNECTIONS;
	const connectTimeoutMs =
		options.connectTimeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS;

	const blockedAttempts: BlockedNetworkAttempt[] = [];
	const blockedKeys = new Set<string>();
	const activeSockets = new Set<net.Socket | Duplex>();
	let activeCount = 0;
	let closed = false;

	const recordBlocked = (attempt: BlockedNetworkAttempt): void => {
		const key = `${attempt.host}:${attempt.port}:${attempt.reason}`;
		if (blockedKeys.has(key)) return;
		if (blockedAttempts.length >= MAX_BLOCKED_ATTEMPTS) return;
		blockedKeys.add(key);
		blockedAttempts.push(Object.freeze(attempt));
	};

	const trackSocket = (socket: net.Socket | Duplex): void => {
		activeSockets.add(socket);
		const untrack = () => {
			activeSockets.delete(socket);
		};
		socket.once("close", untrack);
		socket.once("error", untrack);
	};

	const checkTargetPolicy = (
		rawHost: string,
		port: number,
		method: string,
		allowedPorts: ReadonlySet<number>,
	): PolicyCheckResult => {
		const hostname = normalizeNetworkHostname(rawHost);
		if (!hostname) {
			recordBlocked({
				host: "<invalid>",
				port,
				method,
				reason: "invalid_host",
			});
			return {
				ok: false,
				status: 403,
				reason: "invalid_host",
				message: "Blocked by sandbox egress proxy: invalid or non-DNS host",
			};
		}
		if (!allowedPorts.has(port)) {
			recordBlocked({
				host: hostname,
				port,
				method,
				reason: "port_not_allowed",
			});
			return {
				ok: false,
				status: 403,
				reason: "port_not_allowed",
				message: `Blocked by sandbox egress proxy: port ${port} is not allowed`,
			};
		}
		if (
			denyDomains.some((pattern) =>
				networkPatternCoversTarget(pattern, hostname),
			)
		) {
			recordBlocked({
				host: hostname,
				port,
				method,
				reason: "domain_denied",
			});
			return {
				ok: false,
				status: 403,
				reason: "domain_denied",
				message: `Blocked by sandbox egress proxy: domain "${hostname}" is denied`,
			};
		}
		if (
			!allowDomains.some((pattern) =>
				networkPatternCoversTarget(pattern, hostname),
			)
		) {
			recordBlocked({
				host: hostname,
				port,
				method,
				reason: "domain_not_allowed",
			});
			return {
				ok: false,
				status: 403,
				reason: "domain_not_allowed",
				message: `Blocked by sandbox egress proxy: domain "${hostname}" is not in the allowlist`,
			};
		}
		return { ok: true, hostname, port };
	};

	const handleHttpForward = (
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): void => {
		if (closed) {
			res.writeHead(503, { Connection: "close" });
			res.end("Proxy shutting down\n");
			return;
		}
		if (activeCount >= maxConnections) {
			res.writeHead(429, { Connection: "close" });
			res.end("Too many concurrent proxy requests\n");
			return;
		}
		activeCount += 1;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			activeCount = Math.max(0, activeCount - 1);
		};
		res.once("close", release);
		res.once("finish", release);

		const method = req.method ?? "GET";
		let targetUrl: URL;
		try {
			targetUrl = new URL(req.url ?? "");
		} catch {
			res.writeHead(400, { Connection: "close" });
			res.end("Proxy requires an absolute http:// URL\n");
			return;
		}
		if (
			targetUrl.protocol !== "http:" ||
			targetUrl.username ||
			targetUrl.password
		) {
			res.writeHead(403, { Connection: "close" });
			res.end(
				"Blocked by sandbox egress proxy: unsupported scheme or credentials\n",
			);
			return;
		}
		const port = targetUrl.port ? Number(targetUrl.port) : 80;
		const check = checkTargetPolicy(
			targetUrl.hostname,
			port,
			method,
			allowedHttpPorts,
		);
		if (!check.ok) {
			res.writeHead(check.status, {
				"Content-Type": "text/plain; charset=utf-8",
				Connection: "close",
			});
			res.end(`${check.message}\n`);
			return;
		}
		const hostHeader = req.headers.host;
		if (hostHeader !== undefined) {
			const parsedHost = parseAuthority(hostHeader, 80);
			const normalizedHeaderHost = parsedHost
				? normalizeNetworkHostname(parsedHost.host)
				: null;
			if (
				!parsedHost ||
				normalizedHeaderHost !== check.hostname ||
				parsedHost.port !== check.port
			) {
				recordBlocked({
					host: check.hostname,
					port: check.port,
					method,
					reason: "host_header_mismatch",
				});
				res.writeHead(400, { Connection: "close" });
				res.end("Blocked by sandbox egress proxy: Host header mismatch\n");
				return;
			}
		}

		void resolveAndValidatePublicAddresses(check.hostname, {
			lookup: options.lookup,
			allowPrivateIpsForTesting: options.allowPrivateIpsForTesting,
		})
			.then(async (addresses) => {
				if (closed || res.writableEnded || req.destroyed) return;
				const upstreamSocket = await connectToValidatedAddresses(
					addresses,
					check.port,
					connectTimeoutMs,
					trackSocket,
					() => closed || res.writableEnded || req.destroyed,
				);
				upstreamSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
					upstreamSocket.destroy();
				});
				const canonicalHostHeader =
					check.port === 80
						? check.hostname
						: `${check.hostname}:${check.port}`;
				const upstreamReq = http.request(
					{
						createConnection: () => upstreamSocket,
						host: check.hostname,
						port: check.port,
						method,
						path: `${targetUrl.pathname}${targetUrl.search}`,
						headers: stripHopByHopHeaders(req.headers, {
							hostHeader: canonicalHostHeader,
						}),
					},
					(upstreamRes) => {
						// Never follow 3xx redirects internally and strip hop-by-hop headers.
						res.writeHead(
							upstreamRes.statusCode ?? 502,
							upstreamRes.statusMessage,
							stripHopByHopHeaders(upstreamRes.headers),
						);
						upstreamRes.pipe(res);
					},
				);
				upstreamReq.on("timeout", () => {
					upstreamReq.destroy(new Error("upstream_timeout"));
				});
				upstreamReq.on("error", () => {
					if (!res.headersSent) {
						res.writeHead(502, { Connection: "close" });
						res.end("Bad gateway\n");
					} else {
						res.destroy();
					}
				});
				req.on("aborted", () => upstreamReq.destroy());
				req.pipe(upstreamReq);
			})
			.catch((error: unknown) => {
				const message = error instanceof Error ? error.message : "";
				if (message === "proxy_aborted") return;
				const isPrivate = message === "blocked_private_ip";
				if (
					isPrivate ||
					message === "dns_resolution_empty" ||
					message === "dns_invalid_address_family" ||
					!message.startsWith("upstream_")
				) {
					recordBlocked({
						host: check.hostname,
						port: check.port,
						method,
						reason: isPrivate ? "blocked_private_ip" : "dns_error",
					});
				}
				if (!res.headersSent) {
					res.writeHead(isPrivate ? 403 : 502, {
						"Content-Type": "text/plain; charset=utf-8",
						Connection: "close",
					});
					res.end(
						isPrivate
							? "Blocked by sandbox egress proxy: destination resolved to a non-public IP address\n"
							: "Sandbox egress proxy could not reach destination host\n",
					);
				}
			});
	};

	const handleConnectTunnel = (
		req: http.IncomingMessage,
		clientSocket: Duplex,
		head: Buffer,
	): void => {
		trackSocket(clientSocket);
		if (clientSocket instanceof net.Socket) {
			clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
				clientSocket.destroy();
			});
		}
		if (closed) {
			writeRawHttpError(
				clientSocket,
				503,
				"Service Unavailable",
				"Proxy shutting down",
			);
			return;
		}
		if (activeCount >= maxConnections) {
			writeRawHttpError(
				clientSocket,
				429,
				"Too Many Requests",
				"Too many concurrent proxy tunnels",
			);
			return;
		}
		activeCount += 1;
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			activeCount = Math.max(0, activeCount - 1);
		};
		clientSocket.once("close", release);

		const authority = parseAuthority(req.url ?? "");
		if (!authority) {
			recordBlocked({
				host: "<invalid>",
				port: 0,
				method: "CONNECT",
				reason: "invalid_host",
			});
			writeRawHttpError(
				clientSocket,
				400,
				"Bad Request",
				"Malformed CONNECT authority",
			);
			return;
		}
		const check = checkTargetPolicy(
			authority.host,
			authority.port,
			"CONNECT",
			allowedConnectPorts,
		);
		if (!check.ok) {
			writeRawHttpError(clientSocket, check.status, "Forbidden", check.message);
			return;
		}

		void (async () => {
			let addresses: readonly ResolvedPublicAddress[];
			try {
				addresses = await resolveAndValidatePublicAddresses(check.hostname, {
					lookup: options.lookup,
					allowPrivateIpsForTesting: options.allowPrivateIpsForTesting,
				});
			} catch (error) {
				const isPrivate =
					error instanceof Error && error.message === "blocked_private_ip";
				recordBlocked({
					host: check.hostname,
					port: check.port,
					method: "CONNECT",
					reason: isPrivate ? "blocked_private_ip" : "dns_error",
				});
				writeRawHttpError(
					clientSocket,
					isPrivate ? 403 : 502,
					isPrivate ? "Forbidden" : "Bad Gateway",
					isPrivate
						? "Blocked by sandbox egress proxy: destination resolved to a non-public IP address"
						: "Sandbox egress proxy could not resolve destination host",
				);
				return;
			}
			if (closed || clientSocket.destroyed) return;

			let initialForwardBytes = head;
			if (requireTlsSni) {
				// Acknowledge CONNECT first so the client sends its TLS ClientHello,
				// then verify SNI matches the CONNECT authority BEFORE dialing upstream.
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				const peek = await peekTlsClientHelloSni(clientSocket, head, {
					timeoutMs: tlsSniTimeoutMs,
				});
				if (closed || clientSocket.destroyed) return;
				const normalizedSni =
					peek.ok && peek.sni ? normalizeNetworkHostname(peek.sni) : null;
				if (!peek.ok || normalizedSni !== check.hostname) {
					recordBlocked({
						host: check.hostname,
						port: check.port,
						method: "CONNECT",
						reason: "sni_mismatch",
					});
					clientSocket.destroy();
					return;
				}
				initialForwardBytes = peek.buffered;
			}

			let upstream: net.Socket;
			try {
				upstream = await connectToValidatedAddresses(
					addresses,
					check.port,
					connectTimeoutMs,
					trackSocket,
					() => closed || clientSocket.destroyed,
				);
			} catch {
				if (!requireTlsSni) {
					writeRawHttpError(
						clientSocket,
						502,
						"Bad Gateway",
						"Could not connect to upstream host",
					);
				} else {
					clientSocket.destroy();
				}
				return;
			}
			if (closed || clientSocket.destroyed) {
				upstream.destroy();
				return;
			}

			upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
				upstream.destroy();
			});
			upstream.once("error", () => clientSocket.destroy());
			clientSocket.once("error", () => upstream.destroy());
			clientSocket.once("close", () => upstream.destroy());

			if (!requireTlsSni) {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			}
			if (initialForwardBytes.length > 0) {
				upstream.write(initialForwardBytes);
			}
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
			clientSocket.resume();
		})();
	};

	const server = http.createServer(handleHttpForward);
	server.on("connect", handleConnectTunnel);
	server.on("clientError", (_error, socket) => {
		writeRawHttpError(socket, 400, "Bad Request", "Malformed proxy request");
	});

	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, "127.0.0.1");
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("network_egress_proxy_bind_failed");
	}

	let closePromise: Promise<void> | undefined;
	const close = (): Promise<void> => {
		if (closePromise) return closePromise;
		closed = true;
		for (const socket of activeSockets) {
			socket.destroy();
		}
		activeSockets.clear();
		server.closeAllConnections?.();
		closePromise = new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
		return closePromise;
	};

	return Object.freeze({
		port: address.port,
		allowDomains,
		denyDomains,
		getBlockedAttempts: () => Object.freeze([...blockedAttempts]),
		close,
	});
}

const childProxies = new WeakMap<ChildProcess, NetworkEgressProxyHandle>();

export const attachNetworkEgressProxy = (
	child: ChildProcess,
	proxy: NetworkEgressProxyHandle,
): boolean => {
	childProxies.set(child, proxy);
	if (typeof child.once !== "function") {
		return false;
	}
	const release = () => {
		// Best-effort cleanup of this launch's ephemeral proxy after child exit.
		void proxy.close().catch(() => undefined);
	};
	child.once("close", release);
	child.once("error", release);
	return true;
};

export const getNetworkEgressProxy = (
	child: ChildProcess,
): NetworkEgressProxyHandle | undefined => childProxies.get(child);
