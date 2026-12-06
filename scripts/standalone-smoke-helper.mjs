import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
} from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { withRuntime } from "./standalone-smoke-runtime.mjs";
import { runProcess } from "./standalone-test-process.mjs";

const directoryIdentity = (target) => {
	const info = lstatSync(target, { bigint: true });
	return [info.dev, info.ino, info.birthtimeNs].join(":");
};

const sourceIdentity = (target) => {
	const info = lstatSync(target, { bigint: true });
	return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
};

export async function checkHelper(helper, options, version) {
	const run = (args, input, expected) =>
		runProcess(helper, args, options, input, expected);
	assert.equal(
		(await run(["--version"])).stdout.toString().trim(),
		`codelia-helper ${version}`,
	);

	const dir = options.cwd;
	const stored = path.join(dir, "helper-source");
	const moved = path.join(dir, "helper-destination");
	const parent = directoryIdentity(dir);
	const content = Buffer.from([0, 0x7f, 0xff, 0x0a]);
	await run(
		[
			"file-mutation",
			"--",
			"create",
			"",
			stored,
			"",
			"384",
			dir,
			parent,
			"helper-source",
		],
		content,
	);
	assert.deepEqual(readFileSync(stored), content);
	assert.equal(lstatSync(stored).mode & 0o777, 0o600);
	await run(
		[
			"file-mutation",
			"--",
			"move",
			stored,
			moved,
			sourceIdentity(stored),
			"384",
			dir,
			parent,
			"helper-destination",
		],
		content,
	);
	assert.ok(!existsSync(stored));
	assert.deepEqual(readFileSync(moved), content);
	await run([
		"file-mutation",
		"--",
		"delete",
		moved,
		"",
		sourceIdentity(moved),
		"384",
		"",
		"",
		"",
	]);
	assert.ok(!existsSync(moved));

	// A symlink in the destination path must not be traversed, even when its
	// target is inside this disposable workspace.
	symlinkSync(dir, stored);
	const protectedFile = path.join(dir, "helper-protected");
	const blocked = await run(
		[
			"file-mutation",
			"--",
			"create",
			"",
			path.join(stored, "helper-protected"),
			"",
			"384",
			dir,
			parent,
			"helper-source/helper-protected",
		],
		content,
		1,
	);
	assert.equal(blocked.stdout.length, 0);
	assert.match(
		blocked.stderr.toString(),
		/ELOOP|ENOTDIR|unsafe_path|path_changed/,
	);
	assert.ok(!existsSync(protectedFile));
	assert.ok(lstatSync(stored).isSymbolicLink());

	const injected = await run(
		[
			"mcp-env",
			"--",
			"/bin/sh",
			"-c",
			'printf "%s\\n" "$HELPER_SMOKE_VALUE"; exec /bin/cat',
		],
		Buffer.concat([
			Buffer.from('{"HELPER_SMOKE_VALUE":"fixture value"}\n'),
			content,
		]),
	);
	assert.deepEqual(
		injected.stdout,
		Buffer.concat([Buffer.from("fixture value\n"), content]),
	);
	assert.equal(injected.stderr.length, 0);

	const opaque = fixturePng(255);
	const jpeg = await run(["image-model-view"], opaque);
	assert.equal(jpeg.stderr.length, 0);
	assert.ok(jpeg.stdout.length < opaque.length);
	assert.deepEqual(
		[...jpegSegment(jpeg.stdout, 0xc0).subarray(0, 6)],
		[8, 0, 64, 0, 64, 3],
	);
	const sof = jpegSegment(jpeg.stdout, 0xc0);
	assert.deepEqual(
		[sof[7], sof[10], sof[13]],
		[0x11, 0x11, 0x11],
		"JPEG uses 4:4:4",
	);
	// Standard luminance quantization table scaled to quality 90, in zig-zag order.
	assert.deepEqual(
		[...jpegSegment(jpeg.stdout, 0xdb).subarray(0, 9)],
		[0, 3, 2, 2, 3, 2, 2, 3, 3],
	);

	const alpha = await run(["image-model-view"], fixturePng(254), 2);
	assert.equal(alpha.stdout.length, 0);
	assert.equal(alpha.stderr.length, 0);
	const corrupt = await run(["image-model-view"], opaque.subarray(0, 20), 1);
	assert.equal(corrupt.stdout.length, 0);
	assert.ok(corrupt.stderr.length > 0);
}

function pngChunk(type, data) {
	const payload = Buffer.concat([Buffer.from(type), data]);
	let crc = 0xffffffff;
	for (const byte of payload) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++)
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
	return Buffer.concat([length, payload, checksum]);
}

function fixturePng(alpha) {
	const size = 64;
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size);
	header.writeUInt32BE(size, 4);
	header[8] = 8;
	header[9] = 6;
	const pixels = Buffer.alloc(size * (1 + size * 4));
	const color = Buffer.from([25, 100, 240, alpha]);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++)
			color.copy(pixels, y * (1 + size * 4) + 1 + x * 4);
	}
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(pixels, { level: 0 })),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

function jpegSegment(jpeg, marker) {
	assert.equal(jpeg.readUInt16BE(0), 0xffd8);
	for (let offset = 2; offset + 4 <= jpeg.length; ) {
		assert.equal(jpeg[offset], 0xff);
		assert.notEqual(jpeg[offset + 1], 0xda, "marker must precede JPEG scan");
		const length = jpeg.readUInt16BE(offset + 2);
		assert.ok(length >= 2 && offset + 2 + length <= jpeg.length);
		if (jpeg[offset + 1] === marker)
			return jpeg.subarray(offset + 4, offset + 2 + length);
		offset += 2 + length;
	}
	throw new Error(`JPEG marker missing: ${marker}`);
}

function launcherDigest(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function linuxMxcFailureContext(launcher, cloned) {
	if (process.platform !== "linux") return "";
	const ancestors = [];
	for (
		let current = path.dirname(launcher);
		;
		current = path.dirname(current)
	) {
		const info = lstatSync(current, { throwIfNoEntry: false });
		ancestors.push(
			`${current}:${info ? `${info.uid}:${(info.mode & 0o7777).toString(8)}` : "missing"}`,
		);
		if (path.dirname(current) === current) break;
	}
	const tools = [
		"/usr/bin/bwrap",
		"/bin/bwrap",
		"/usr/bin/sh",
		"/bin/sh",
		"/usr/bin/bash",
		"/bin/bash",
	].map((candidate) => {
		try {
			const real = realpathSync(candidate);
			const info = statSync(real);
			return `${candidate}->${real}:${info.uid}:${(info.mode & 0o7777).toString(8)}`;
		} catch (error) {
			return `${candidate}:${error.code ?? error.message}`;
		}
	});
	const cleanProbe = spawnSync(launcher, ["--probe-v4", "/usr/bin/bwrap"], {
		cwd: "/tmp",
		env: {},
		encoding: "utf8",
		timeout: 6_000,
		killSignal: "SIGKILL",
	});
	const mountinfo = readFileSync("/proc/self/mountinfo", "utf8");
	return JSON.stringify(
		{
			cloned,
			ancestors,
			tools,
			cleanProbe: {
				status: cleanProbe.status,
				signal: cleanProbe.signal,
				stderr: cleanProbe.stderr?.trim(),
			},
			mountinfo,
		},
		null,
		2,
	);
}

export async function checkMxc(versionRoot, options, temp, requireMxc) {
	const copiedRoot = path.join(temp, "copied-install");
	const copiedVersions = path.join(copiedRoot, "versions");
	const cloned = path.join(copiedVersions, "smoke");
	mkdirSync(copiedVersions, { recursive: true, mode: 0o755 });
	chmodSync(copiedRoot, 0o755);
	chmodSync(copiedVersions, 0o755);
	cpSync(versionRoot, cloned, { recursive: true });
	for (const dir of [
		cloned,
		path.join(cloned, "bin"),
		path.join(cloned, "libexec"),
	])
		chmodSync(dir, 0o755);
	const executable = path.join(cloned, "bin", "codelia");
	const launcher = path.join(cloned, "libexec", "codelia-mxc-launcher");
	const originalDigest = launcherDigest(launcher);
	const embedded = readFileSync(executable);
	assert.ok(embedded.includes(originalDigest), "MXC digest is embedded");

	const probe = spawnSync(launcher, ["--probe-v4"], {
		...options,
		encoding: "utf8",
		timeout: 15_000,
		killSignal: "SIGKILL",
	});
	if (probe.error) throw probe.error;
	if (probe.status !== 0) {
		const detail = probe.stderr.trim();
		const reason = `--probe-v4 failed (${probe.signal ?? probe.status})${detail ? `: ${detail}` : ""}`;
		if (requireMxc) throw new Error(reason);
		return { skip: reason };
	}

	const shellOptions = {
		...options,
		env: { ...options.env, CODELIA_MAC_SHELL_BACKEND: "mxc" },
	};
	const echo = () =>
		withRuntime(executable, shellOptions, async (rpc) => {
			const init = await rpc.call("initialize");
			assert.equal(init.sandbox_mode?.value, "workspace-write");
			return rpc.request("shell.exec", {
				command: "echo smoke-mxc",
				timeout_seconds: 5,
			});
		});
	const original = await echo();
	assert.equal(
		original.result?.exit_code,
		0,
		`${JSON.stringify(original)}\n${linuxMxcFailureContext(launcher, cloned)}`,
	);
	assert.equal(original.result.stdout.trim(), "smoke-mxc");

	// Keep the altered copy executable, so signature or loader errors cannot
	// explain a rejection by Codelia.
	if (process.platform === "darwin") {
		await runProcess(
			"/usr/bin/codesign",
			[
				"--force",
				"--sign",
				"-",
				"--identifier",
				"codelia-mxc-smoke-copy",
				launcher,
			],
			options,
		);
	} else {
		appendFileSync(launcher, "\nstandalone smoke digest mismatch\n");
	}
	assert.notEqual(launcherDigest(launcher), originalDigest);
	await runProcess(launcher, ["--probe-v4"], options);
	const rejected = await echo();
	assert.match(
		rejected.error?.message ?? JSON.stringify(rejected),
		/(?:^|: )sandbox_unavailable$/,
	);
}
