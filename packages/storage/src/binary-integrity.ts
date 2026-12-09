import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fstatSync,
	openSync,
	readFileSync,
} from "node:fs";

const digestCache = new Map<string, boolean>();
const MAX_DIGEST_CACHE_ENTRIES = 32;

export const binaryFileIdentity = (info: BigIntStats): string =>
	`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.uid}:${info.mode}`;

export const normalizeBinarySha256 = (value: unknown): string | undefined =>
	typeof value === "string" &&
	value.length === 64 &&
	/^[0-9a-f]+$/iu.test(value)
		? value.toLowerCase()
		: undefined;

export const matchesBinarySha256 = (
	file: string,
	identity: string,
	expected: string,
): boolean => {
	const key = `${identity}:${expected}`;
	const cached = digestCache.get(key);
	if (cached !== undefined) return cached;
	const fd = openSync(file, "r");
	let matches: boolean;
	try {
		if (binaryFileIdentity(fstatSync(fd, { bigint: true })) !== identity)
			return false;
		matches =
			createHash("sha256").update(readFileSync(fd)).digest("hex") === expected;
		if (binaryFileIdentity(fstatSync(fd, { bigint: true })) !== identity)
			return false;
	} finally {
		closeSync(fd);
	}
	if (digestCache.size >= MAX_DIGEST_CACHE_ENTRIES) {
		const oldest = digestCache.keys().next().value;
		if (oldest !== undefined) digestCache.delete(oldest);
	}
	digestCache.set(key, matches);
	return matches;
};
