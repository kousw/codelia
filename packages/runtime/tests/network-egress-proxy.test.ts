import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import {
	type NetworkEgressProxyHandle,
	startNetworkEgressProxy,
} from "../src/permissions/egress-proxy";
import {
	isBlockedIpAddress,
	networkPatternCoversTarget,
	networkTargetCoveredByDeny,
	normalizeNetworkDomainPattern,
	normalizeNetworkHostname,
	resolveAndValidatePublicHost,
} from "../src/permissions/network-egress";

const sendRawHttp = async (
	port: number,
	requestText: string,
): Promise<string> =>
	new Promise((resolve, reject) => {
		const socket = net.connect({ host: "127.0.0.1", port }, () => {
			socket.write(requestText);
		});
		const chunks: Buffer[] = [];
		socket.on("data", (chunk) =>
			chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
		);
		socket.once("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		socket.once("error", reject);
	});

describe("network-egress domain and IP validation", () => {
	test("normalizes valid domain patterns and rejects unsafe entries", () => {
		expect(normalizeNetworkDomainPattern("Registry.NPMJS.org.")).toBe(
			"registry.npmjs.org",
		);
		expect(normalizeNetworkDomainPattern("*.GitHubUserContent.com")).toBe(
			"*.githubusercontent.com",
		);
		expect(normalizeNetworkHostname("api.github.com.")).toBe("api.github.com");
		expect(normalizeNetworkHostname("*.github.com")).toBeNull();

		for (const invalid of [
			"",
			"*",
			"*.com",
			"com",
			"localhost",
			"foo.localhost",
			"printer.local",
			"metadata.google.internal",
			"127.0.0.1",
			"169.254.169.254",
			"[::1]",
			"::1",
			"https://github.com",
			"github.com:443",
			"github.com/path",
			"user@github.com",
			"a.*.github.com",
			"bad\nexample.com",
		]) {
			expect(normalizeNetworkDomainPattern(invalid)).toBeNull();
		}
	});

	test("matches exact and subdomain wildcard rules without apex or suffix confusion", () => {
		expect(
			networkPatternCoversTarget("registry.npmjs.org", "registry.npmjs.org"),
		).toBe(true);
		expect(
			networkPatternCoversTarget(
				"registry.npmjs.org",
				"sub.registry.npmjs.org",
			),
		).toBe(false);
		expect(
			networkPatternCoversTarget(
				"*.githubusercontent.com",
				"objects.githubusercontent.com",
			),
		).toBe(true);
		expect(
			networkPatternCoversTarget(
				"*.githubusercontent.com",
				"a.b.githubusercontent.com",
			),
		).toBe(true);
		expect(
			networkPatternCoversTarget(
				"*.githubusercontent.com",
				"githubusercontent.com",
			),
		).toBe(false);
		expect(
			networkPatternCoversTarget(
				"*.githubusercontent.com",
				"evilgithubusercontent.com",
			),
		).toBe(false);
		expect(
			networkTargetCoveredByDeny("*.example.com", ["evil.example.com"]),
		).toBe(false);
		expect(
			networkTargetCoveredByDeny("evil.example.com", ["*.example.com"]),
		).toBe(true);
	});

	test("blocks loopback, private, link-local, metadata, CGNAT, and mapped IPv6 addresses", () => {
		for (const blocked of [
			"0.0.0.0",
			"10.0.0.1",
			"100.64.0.1",
			"127.0.0.1",
			"127.255.255.254",
			"169.254.169.254",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"198.18.0.1",
			"224.0.0.1",
			"255.255.255.255",
			"::",
			"::1",
			"::7f00:1",
			"::ffff:127.0.0.1",
			"::ffff:169.254.169.254",
			"::ffff:10.0.0.5",
			"64:ff9b::10.0.0.1",
			"64:ff9b:1::1",
			"2001::1",
			"2001:10::1",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"fe80::1%en0",
			"ff02::1",
			"2001:db8::1",
			"not-an-ip",
		]) {
			expect(isBlockedIpAddress(blocked)).toBe(true);
		}
		for (const allowed of [
			"93.184.216.34",
			"140.82.121.4",
			"1.1.1.1",
			"2606:2800:220:1:248:1893:25c8:1946",
			"::ffff:93.184.216.34",
		]) {
			expect(isBlockedIpAddress(allowed)).toBe(false);
		}
	});

	test("resolveAndValidatePublicHost fails closed if any returned IP is private", async () => {
		await expect(
			resolveAndValidatePublicHost("rebind.example.com", {
				lookup: async () => [
					{ address: "93.184.216.34", family: 4 },
					{ address: "169.254.169.254", family: 4 },
				],
			}),
		).rejects.toThrow("blocked_private_ip");

		const ok = await resolveAndValidatePublicHost("public.example.com", {
			lookup: async () => [{ address: "93.184.216.34", family: 4 }],
		});
		expect(ok).toEqual({ address: "93.184.216.34", family: 4 });
	});
});

describe("startNetworkEgressProxy", () => {
	const closers: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (closers.length > 0) {
			await closers.pop()?.();
		}
	});

	const startUpstreamHttp = async (
		handler: http.RequestListener,
	): Promise<{ port: number }> => {
		const server = http.createServer(handler);
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("bind failed");
		closers.push(
			() => new Promise<void>((resolve) => server.close(() => resolve())),
		);
		return { port: addr.port };
	};

	const trackProxy = (proxy: NetworkEgressProxyHandle) => {
		closers.push(() => proxy.close());
		return proxy;
	};

	test("forwards allowed HTTP requests, preserves 3xx without auto-redirect, and blocks disallowed hosts/headers", async () => {
		const upstream = await startUpstreamHttp((req, res) => {
			if (req.url === "/redirect") {
				res.writeHead(302, {
					Location: "http://evil.example.com/secret",
					Connection: "close",
				});
				res.end();
				return;
			}
			res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
			res.end(`ok:${req.headers.host}:${req.url}`);
		});

		let lookupCount = 0;
		const proxy = trackProxy(
			await startNetworkEgressProxy({
				allowDomains: ["registry.example.com", "*.cdn.example.com"],
				denyDomains: ["blocked.cdn.example.com"],
				allowedHttpPorts: [upstream.port],
				allowPrivateIpsForTesting: true,
				lookup: async (hostname) => {
					lookupCount += 1;
					// Simulate DNS rebinding attempt on second call if proxy re-resolved.
					if (hostname === "registry.example.com") {
						return [{ address: "127.0.0.1", family: 4 }];
					}
					return [{ address: "127.0.0.1", family: 4 }];
				},
			}),
		);

		const allowedRes = await sendRawHttp(
			proxy.port,
			`GET http://registry.example.com:${upstream.port}/pkg HTTP/1.1\r\nHost: registry.example.com:${upstream.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(allowedRes).toContain("200 OK");
		expect(allowedRes).toContain(
			`ok:registry.example.com:${upstream.port}:/pkg`,
		);
		// Single lookup per request (pinned IP connect prevents DNS rebinding).
		expect(lookupCount).toBe(1);

		const redirectRes = await sendRawHttp(
			proxy.port,
			`GET http://registry.example.com:${upstream.port}/redirect HTTP/1.1\r\nHost: registry.example.com:${upstream.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(redirectRes).toContain("302");
		expect(redirectRes).toContain("http://evil.example.com/secret");

		const deniedRes = await sendRawHttp(
			proxy.port,
			`GET http://blocked.cdn.example.com:${upstream.port}/x HTTP/1.1\r\nHost: blocked.cdn.example.com:${upstream.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(deniedRes).toContain("403");

		const unlistedRes = await sendRawHttp(
			proxy.port,
			`GET http://evil.example.com:${upstream.port}/x HTTP/1.1\r\nHost: evil.example.com:${upstream.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(unlistedRes).toContain("403");

		const mismatchRes = await sendRawHttp(
			proxy.port,
			`GET http://registry.example.com:${upstream.port}/pkg HTTP/1.1\r\nHost: evil.example.com:${upstream.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(mismatchRes).toContain("400");

		expect(
			proxy
				.getBlockedAttempts()
				.map((entry) => `${entry.host}:${entry.reason}`),
		).toEqual([
			"blocked.cdn.example.com:domain_denied",
			"evil.example.com:domain_not_allowed",
			"registry.example.com:host_header_mismatch",
		]);
	});

	test("tunnels CONNECT for allowlisted domains and rejects private IP resolution, raw IPs, and disallowed ports", async () => {
		const echoServer = net.createServer((socket) => {
			socket.on("data", (chunk) => {
				const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				socket.write(Buffer.concat([Buffer.from("ECHO:"), buf]));
				socket.end();
			});
		});
		await new Promise<void>((resolve) =>
			echoServer.listen(0, "127.0.0.1", resolve),
		);
		const echoAddr = echoServer.address();
		if (!echoAddr || typeof echoAddr === "string") {
			throw new Error("bind failed");
		}
		closers.push(
			() => new Promise<void>((resolve) => echoServer.close(() => resolve())),
		);

		const proxy = trackProxy(
			await startNetworkEgressProxy({
				allowDomains: ["api.example.com"],
				allowedConnectPorts: [echoAddr.port],
				allowPrivateIpsForTesting: true,
				requireTlsSni: false,
				lookup: async () => [{ address: "127.0.0.1", family: 4 }],
			}),
		);

		const tunnelResult = await new Promise<string>((resolve, reject) => {
			const socket = net.connect(
				{ host: "127.0.0.1", port: proxy.port },
				() => {
					socket.write(
						`CONNECT api.example.com:${echoAddr.port} HTTP/1.1\r\nHost: api.example.com:${echoAddr.port}\r\n\r\n`,
					);
				},
			);
			let established = false;
			let data = "";
			socket.on("data", (chunk) => {
				data += chunk.toString("utf8");
				if (!established && data.includes("\r\n\r\n")) {
					established = true;
					socket.write("ping");
				}
			});
			socket.once("end", () => resolve(data));
			socket.once("error", reject);
		});
		expect(tunnelResult).toContain("200 Connection Established");
		expect(tunnelResult).toContain("ECHO:ping");

		// Raw IP literal rejected.
		const ipRes = await sendRawHttp(
			proxy.port,
			`CONNECT 127.0.0.1:${echoAddr.port} HTTP/1.1\r\nHost: 127.0.0.1:${echoAddr.port}\r\n\r\n`,
		);
		expect(ipRes).toContain("403");

		// Disallowed port rejected.
		const portRes = await sendRawHttp(
			proxy.port,
			"CONNECT api.example.com:22 HTTP/1.1\r\nHost: api.example.com:22\r\n\r\n",
		);
		expect(portRes).toContain("403");

		// Production SSRF check (without allowPrivateIpsForTesting) blocks loopback/metadata resolution.
		const strictProxy = trackProxy(
			await startNetworkEgressProxy({
				allowDomains: ["rebind.example.com"],
				lookup: async () => [{ address: "169.254.169.254", family: 4 }],
			}),
		);
		const ssrfRes = await sendRawHttp(
			strictProxy.port,
			"CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: rebind.example.com:443\r\n\r\n",
		);
		expect(ssrfRes).toContain("403");
		expect(strictProxy.getBlockedAttempts()).toEqual([
			{
				host: "rebind.example.com",
				port: 443,
				method: "CONNECT",
				reason: "blocked_private_ip",
			},
		]);
	});

	test("verifies TLS ClientHello SNI on CONNECT (including fragmented 2 KiB ClientHello) and blocks domain fronting", async () => {
		const buildClientHello = (sni: string | null, padBytes = 0): Buffer => {
			const extensions: Buffer[] = [];
			if (sni !== null) {
				const hostBuf = Buffer.from(sni, "ascii");
				const sniEntry = Buffer.alloc(3 + hostBuf.length);
				sniEntry[0] = 0x00;
				sniEntry.writeUInt16BE(hostBuf.length, 1);
				hostBuf.copy(sniEntry, 3);
				const sniList = Buffer.alloc(2 + sniEntry.length);
				sniList.writeUInt16BE(sniEntry.length, 0);
				sniEntry.copy(sniList, 2);
				const ext = Buffer.alloc(4 + sniList.length);
				ext.writeUInt16BE(0x0000, 0);
				ext.writeUInt16BE(sniList.length, 2);
				sniList.copy(ext, 4);
				extensions.push(ext);
			}
			if (padBytes > 0) {
				const padExt = Buffer.alloc(4 + padBytes);
				padExt.writeUInt16BE(0x0015, 0); // padding extension
				padExt.writeUInt16BE(padBytes, 2);
				extensions.push(padExt);
			}
			const extPayload = Buffer.concat(extensions);
			const body = Buffer.concat([
				Buffer.from([0x03, 0x03]), // TLS 1.2
				Buffer.alloc(32, 0x11), // random
				Buffer.from([0x00]), // session_id len
				Buffer.from([0x00, 0x02, 0x13, 0x01]), // cipher_suites
				Buffer.from([0x01, 0x00]), // compression_methods
				Buffer.from([
					(extPayload.length >> 8) & 0xff,
					extPayload.length & 0xff,
				]),
				extPayload,
			]);
			const handshake = Buffer.alloc(4 + body.length);
			handshake[0] = 0x01; // ClientHello
			handshake[1] = (body.length >> 16) & 0xff;
			handshake[2] = (body.length >> 8) & 0xff;
			handshake[3] = body.length & 0xff;
			body.copy(handshake, 4);
			const record = Buffer.alloc(5 + handshake.length);
			record[0] = 0x16;
			record[1] = 0x03;
			record[2] = 0x01;
			record.writeUInt16BE(handshake.length, 3);
			handshake.copy(record, 5);
			return record;
		};

		let upstreamHits = 0;
		const tlsSink = net.createServer((socket) => {
			upstreamHits += 1;
			socket.once("data", () => {
				socket.write("UPSTREAM_OK");
				socket.end();
			});
		});
		await new Promise<void>((resolve) =>
			tlsSink.listen(0, "127.0.0.1", resolve),
		);
		const sinkAddr = tlsSink.address();
		if (!sinkAddr || typeof sinkAddr === "string")
			throw new Error("bind failed");
		closers.push(
			() => new Promise<void>((resolve) => tlsSink.close(() => resolve())),
		);

		const proxy = trackProxy(
			await startNetworkEgressProxy({
				allowDomains: ["api.example.com"],
				allowedConnectPorts: [sinkAddr.port],
				allowPrivateIpsForTesting: true,
				// requireTlsSni defaults to true!
				lookup: async () => [{ address: "127.0.0.1", family: 4 }],
			}),
		);

		const runConnectWithPayload = async (chunks: Buffer[]): Promise<string> =>
			new Promise((resolve, reject) => {
				const socket = net.connect(
					{ host: "127.0.0.1", port: proxy.port },
					() => {
						socket.write(
							`CONNECT api.example.com:${sinkAddr.port} HTTP/1.1\r\nHost: api.example.com:${sinkAddr.port}\r\n\r\n`,
						);
					},
				);
				let established = false;
				let received = "";
				socket.on("data", (chunk) => {
					received += chunk.toString("utf8");
					if (!established && received.includes("\r\n\r\n")) {
						established = true;
						let idx = 0;
						const sendNext = () => {
							if (idx >= chunks.length) return;
							socket.write(chunks[idx]);
							idx += 1;
							if (idx < chunks.length) setTimeout(sendNext, 10);
						};
						sendNext();
					}
				});
				socket.once("close", () => resolve(received));
				socket.once("error", reject);
			});

		// 1) Matching SNI split across 3 TCP segments (~2 KiB padded ClientHello like Go X25519MLKEM768) succeeds.
		const bigHello = buildClientHello("api.example.com", 2048);
		const okRes = await runConnectWithPayload([
			bigHello.subarray(0, 200),
			bigHello.subarray(200, 1200),
			bigHello.subarray(1200),
		]);
		expect(okRes).toContain("UPSTREAM_OK");
		expect(upstreamHits).toBe(1);

		// 2) Mismatched SNI (domain fronting) is blocked BEFORE dialing upstream.
		const mismatchRes = await runConnectWithPayload([
			buildClientHello("evil.example.com"),
		]);
		expect(mismatchRes).not.toContain("UPSTREAM_OK");
		expect(upstreamHits).toBe(1);

		// 3) Plain non-TLS payload on CONNECT is blocked BEFORE dialing upstream.
		const plainRes = await runConnectWithPayload([
			Buffer.from("GET / HTTP/1.1\r\n\r\n"),
		]);
		expect(plainRes).not.toContain("UPSTREAM_OK");
		expect(upstreamHits).toBe(1);

		expect(proxy.getBlockedAttempts()).toContainEqual({
			host: "api.example.com",
			port: sinkAddr.port,
			method: "CONNECT",
			reason: "sni_mismatch",
		});
	});

	test("falls back to next validated IP address on connect failure and strips hop-by-hop response headers", async () => {
		const upstream = http.createServer((_req, res) => {
			res.writeHead(200, {
				"Content-Type": "text/plain",
				Connection: "keep-alive, x-custom-hop",
				"x-custom-hop": "should-be-stripped",
				"x-safe": "preserved",
			});
			res.end("MULTI_IP_OK");
		});
		await new Promise<void>((resolve) =>
			upstream.listen(0, "127.0.0.1", resolve),
		);
		const addr = upstream.address();
		if (!addr || typeof addr === "string") throw new Error("bind failed");
		closers.push(
			() => new Promise<void>((resolve) => upstream.close(() => resolve())),
		);

		let lookupCalls = 0;
		const proxy = trackProxy(
			await startNetworkEgressProxy({
				allowDomains: ["registry.example.com"],
				allowedHttpPorts: [addr.port],
				allowPrivateIpsForTesting: true,
				lookup: async () => {
					lookupCalls += 1;
					// First IP is unreachable on this port (127.0.0.2 or ::1), second is listening 127.0.0.1.
					return [
						{ address: "::1", family: 6 },
						{ address: "127.0.0.1", family: 4 },
					];
				},
			}),
		);

		const raw = await sendRawHttp(
			proxy.port,
			`GET http://registry.example.com:${addr.port}/ok HTTP/1.1\r\nHost: registry.example.com:${addr.port}\r\nConnection: close\r\n\r\n`,
		);
		expect(raw).toContain("MULTI_IP_OK");
		expect(raw.toLowerCase()).toContain("x-safe: preserved");
		expect(raw.toLowerCase()).not.toContain("x-custom-hop");
		expect(lookupCalls).toBe(1);
	});
});
