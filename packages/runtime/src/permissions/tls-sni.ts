import type { Duplex } from "node:stream";

export const MAX_TLS_CLIENT_HELLO_BYTES = 16 * 1024;
export const DEFAULT_TLS_SNI_TIMEOUT_MS = 5_000;

const TLS_RECORD_TYPE_HANDSHAKE = 0x16;
const TLS_HANDSHAKE_CLIENT_HELLO = 0x01;
const TLS_EXT_SERVER_NAME = 0x0000;
const TLS_SNI_HOST_NAME_TYPE = 0x00;

export type TlsSniParseResult =
	| { status: "complete"; sni: string | null }
	| { status: "incomplete" }
	| { status: "invalid" };

/**
 * Parse a TLS ClientHello (potentially spanning multiple TLS handshake records
 * such as Go 1.24+ X25519MLKEM768 ClientHello payloads) and extract the SNI
 * host_name extension if present.
 */
export function extractTlsClientHelloSni(buffer: Buffer): TlsSniParseResult {
	if (buffer.length < 5) {
		return { status: "incomplete" };
	}

	const handshakeChunks: Buffer[] = [];
	let handshakeTotal = 0;
	let offset = 0;
	let expectedHandshakeBytes: number | undefined;

	while (offset < buffer.length) {
		if (buffer.length - offset < 5) {
			return { status: "incomplete" };
		}
		const contentType = buffer[offset];
		const major = buffer[offset + 1];
		const minor = buffer[offset + 2];
		const recordLen = buffer.readUInt16BE(offset + 3);
		if (
			contentType !== TLS_RECORD_TYPE_HANDSHAKE ||
			major !== 0x03 ||
			minor > 0x04 ||
			recordLen === 0 ||
			recordLen > 16_384
		) {
			return { status: "invalid" };
		}
		const recordEnd = offset + 5 + recordLen;
		if (recordEnd > buffer.length) {
			return { status: "incomplete" };
		}
		const payload = buffer.subarray(offset + 5, recordEnd);
		handshakeChunks.push(payload);
		handshakeTotal += payload.length;
		offset = recordEnd;

		if (expectedHandshakeBytes === undefined && handshakeTotal >= 4) {
			const header =
				handshakeChunks.length === 1
					? handshakeChunks[0]
					: Buffer.concat(handshakeChunks);
			if (header[0] !== TLS_HANDSHAKE_CLIENT_HELLO) {
				return { status: "invalid" };
			}
			const bodyLen = (header[1] << 16) | (header[2] << 8) | header[3];
			if (bodyLen < 38 || bodyLen > MAX_TLS_CLIENT_HELLO_BYTES) {
				return { status: "invalid" };
			}
			expectedHandshakeBytes = 4 + bodyLen;
		}
		if (
			expectedHandshakeBytes !== undefined &&
			handshakeTotal >= expectedHandshakeBytes
		) {
			break;
		}
		if (handshakeTotal > MAX_TLS_CLIENT_HELLO_BYTES) {
			return { status: "invalid" };
		}
	}

	if (
		expectedHandshakeBytes === undefined ||
		handshakeTotal < expectedHandshakeBytes
	) {
		return { status: "incomplete" };
	}

	const handshake =
		handshakeChunks.length === 1
			? handshakeChunks[0].subarray(0, expectedHandshakeBytes)
			: Buffer.concat(handshakeChunks).subarray(0, expectedHandshakeBytes);
	return parseClientHelloBody(handshake.subarray(4));
}

function parseClientHelloBody(body: Buffer): TlsSniParseResult {
	// client_version (2) + random (32)
	let pos = 34;
	if (pos >= body.length) return { status: "invalid" };

	// session_id
	const sessionIdLen = body[pos];
	pos += 1 + sessionIdLen;
	if (pos + 2 > body.length) return { status: "invalid" };

	// cipher_suites
	const cipherSuitesLen = body.readUInt16BE(pos);
	pos += 2 + cipherSuitesLen;
	if (cipherSuitesLen === 0 || pos + 1 > body.length) {
		return { status: "invalid" };
	}

	// compression_methods
	const compressionLen = body[pos];
	pos += 1 + compressionLen;
	if (compressionLen === 0 || pos > body.length) {
		return { status: "invalid" };
	}

	// No extensions present
	if (pos === body.length) {
		return { status: "complete", sni: null };
	}
	if (pos + 2 > body.length) return { status: "invalid" };

	const extensionsLen = body.readUInt16BE(pos);
	pos += 2;
	const extensionsEnd = pos + extensionsLen;
	if (extensionsEnd > body.length) return { status: "invalid" };

	while (pos + 4 <= extensionsEnd) {
		const extType = body.readUInt16BE(pos);
		const extLen = body.readUInt16BE(pos + 2);
		pos += 4;
		const extEnd = pos + extLen;
		if (extEnd > extensionsEnd) return { status: "invalid" };

		if (extType === TLS_EXT_SERVER_NAME) {
			if (extLen < 2) return { status: "invalid" };
			const listLen = body.readUInt16BE(pos);
			let listPos = pos + 2;
			const listEnd = listPos + listLen;
			if (listEnd > extEnd) return { status: "invalid" };
			while (listPos + 3 <= listEnd) {
				const nameType = body[listPos];
				const nameLen = body.readUInt16BE(listPos + 1);
				listPos += 3;
				if (listPos + nameLen > listEnd) return { status: "invalid" };
				if (nameType === TLS_SNI_HOST_NAME_TYPE && nameLen > 0) {
					const rawName = body.subarray(listPos, listPos + nameLen);
					// Reject non-ASCII or control bytes explicitly; Buffer.toString("ascii")
					// strips the high bit and could alias bytes >= 0x80 onto valid hostnames.
					for (let i = 0; i < rawName.length; i += 1) {
						const byte = rawName[i];
						if (byte < 0x21 || byte > 0x7e) {
							return { status: "invalid" };
						}
					}
					return {
						status: "complete",
						sni: rawName.toString("ascii"),
					};
				}
				listPos += nameLen;
			}
			return { status: "complete", sni: null };
		}
		pos = extEnd;
	}

	return { status: "complete", sni: null };
}

export type PeekClientHelloResult =
	| { ok: true; sni: string | null; buffered: Buffer }
	| { ok: false; reason: "invalid_tls" | "timeout" | "eof" };

/**
 * Peek the initial TLS ClientHello bytes from a CONNECT client socket (handling
 * multi-segment delivery up to `maxBytes`) without consuming them permanently:
 * the returned `buffered` bytes must be forwarded to the upstream socket.
 */
export function peekTlsClientHelloSni(
	socket: Duplex,
	initialHead: Buffer,
	options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<PeekClientHelloResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TLS_SNI_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? MAX_TLS_CLIENT_HELLO_BYTES;

	const chunks: Buffer[] = initialHead.length > 0 ? [initialHead] : [];
	let totalBytes = initialHead.length;

	const tryParse = (): PeekClientHelloResult | undefined => {
		if (totalBytes === 0) return undefined;
		const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
		const parsed = extractTlsClientHelloSni(combined);
		if (parsed.status === "complete") {
			return { ok: true, sni: parsed.sni, buffered: combined };
		}
		if (parsed.status === "invalid" || totalBytes >= maxBytes) {
			return { ok: false, reason: "invalid_tls" };
		}
		return undefined;
	};

	const immediate = tryParse();
	if (immediate) {
		return Promise.resolve(immediate);
	}

	return new Promise<PeekClientHelloResult>((resolve) => {
		let settled = false;
		const finish = (result: PeekClientHelloResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.off("data", onData);
			socket.off("end", onEnd);
			socket.off("close", onEnd);
			socket.off("error", onEnd);
			socket.pause();
			resolve(result);
		};

		const onData = (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			if (buf.length === 0) return;
			chunks.push(buf);
			totalBytes += buf.length;
			const parsed = tryParse();
			if (parsed) {
				finish(parsed);
			}
		};

		const onEnd = () => finish({ ok: false, reason: "eof" });
		const timer = setTimeout(
			() => finish({ ok: false, reason: "timeout" }),
			timeoutMs,
		);

		socket.on("data", onData);
		socket.once("end", onEnd);
		socket.once("close", onEnd);
		socket.once("error", onEnd);
		socket.resume();
	});
}
