import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

const repo = fileURLToPath(new URL("../", import.meta.url));
const builder = path.join(repo, "scripts/build-standalone.mjs");
const installer = path.join(repo, "scripts/install.sh");
const host = `${process.platform}-${process.arch}`;
const nativeHosts = ["darwin-arm64", "linux-x64", "linux-arm64"];
const installerHosts = ["darwin-arm64", "linux-x64"];
const { version } = JSON.parse(
	readFileSync(path.join(repo, "packages/cli/package.json"), "utf8"),
);
const exec = promisify(execFile);
const files = [
	"bin/codelia",
	"libexec/codelia-tui",
	"libexec/codelia-helper",
	"libexec/codelia-mxc-launcher",
];
const mxcLicense = "libexec/MXC-LICENSE.md";

function sha256(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function mode(file) {
	return statSync(file).mode & 0o777;
}

function assertArchiveMetadata(archive) {
	const tar = gunzipSync(readFileSync(archive));
	for (let offset = 0; tar[offset] !== 0; ) {
		const header = tar.subarray(offset, offset + 512);
		const size = Number.parseInt(header.toString("ascii", 124, 136), 8);
		assert.ok(Number.isSafeInteger(size), "tar entry size");
		const type = header[156];
		assert.equal(
			Number.parseInt(header.toString("ascii", 108, 116), 8),
			0,
			"archive uid",
		);
		assert.equal(
			Number.parseInt(header.toString("ascii", 116, 124), 8),
			0,
			"archive gid",
		);
		assert.doesNotMatch(header.toString("ascii", 0, 100), /(^|\/)\._/);
		if (type === 120 || type === 103) {
			// PAX records carry archive metadata. Executable payloads can contain
			// the same text without storing any attributes in the tarball.
			const pax = tar.toString("utf8", offset + 512, offset + 512 + size);
			assert.doesNotMatch(
				pax,
				/xattr|com\.apple\.provenance|com\.codelia\.archive-test/,
			);
		}
		offset += 512 + Math.ceil(size / 512) * 512;
	}
}

function temporaryDir(t) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "codelia-standalone-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function mockPath(temp, commands) {
	const directory = path.join(temp, "mock-bin");
	mkdirSync(directory, { recursive: true });
	for (const [name, body] of Object.entries(commands)) {
		writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`, {
			mode: 0o755,
		});
	}
	return `${directory}${path.delimiter}${process.env.PATH}`;
}

test("installer has POSIX shell syntax", () => {
	execFileSync("sh", ["-n", installer]);
});

test("cross-target builds require every companion source", () => {
	const target =
		host === "darwin-arm64" ? "linux-x64-baseline" : "darwin-arm64";
	const sourceFlags = ["--tui-source", "--helper-source", "--mxc-source"];
	for (const missing of sourceFlags) {
		const present = sourceFlags
			.filter((flag) => flag !== missing)
			.flatMap((flag) => [flag, "not-used"]);
		const result = spawnSync(
			process.execPath,
			[builder, "--target", target, ...present],
			{
				encoding: "utf8",
			},
		);
		assert.equal(result.status, 1);
		assert.match(
			result.stderr,
			new RegExp(`Cross-target build .* requires ${missing}`),
		);
	}
});

function binaryHeader(target) {
	const header = Buffer.alloc(64);
	if (target === "darwin-arm64") {
		header.writeUInt32LE(0xfeedfacf, 0);
		header.writeUInt32LE(0x0100000c, 4);
	} else {
		header.writeUInt32BE(0x7f454c46, 0);
		header[4] = 2;
		header[5] = 1;
		header.writeUInt16LE(target === "linux-arm64" ? 183 : 62, 18);
	}
	return header;
}

test("wrong binary formats and CPU architectures are rejected before signing", (t) => {
	const temp = temporaryDir(t);
	for (const [role, target, wrongTarget] of [
		["tui", "darwin-arm64", "linux-x64"],
		["helper", "linux-x64-baseline", "linux-arm64"],
		["mxc", "linux-arm64", "linux-x64"],
	]) {
		const sources = ["tui", "helper", "mxc"].flatMap((name) => {
			const source = path.join(temp, name);
			writeFileSync(source, binaryHeader(role === name ? wrongTarget : target));
			return [`--${name}-source`, source];
		});
		const out = path.join(temp, "assets");
		const result = spawnSync(
			process.execPath,
			[
				builder,
				"--target",
				target,
				"--out-dir",
				out,
				"--sign-cmd",
				"must-not-sign",
				...sources,
			],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 1);
		assert.ok(
			result.stderr.includes(
				`${role} binary does not match the format and CPU architecture for ${target}`,
			),
			result.stderr,
		);
		assert.deepEqual(readdirSync(out), []);
	}
});

test("accepts both Universal Mach-O byte orders and validates the compiled CLI", (t) => {
	const temp = temporaryDir(t);
	const out = path.join(temp, "out");
	const compiled = path.join(temp, "compiled");
	const commands = mockPath(temp, {
		bun: `while [ "$1" != --outfile ]; do shift; done
cp "$COMPILED" "$2"`,
	});
	const thin = binaryHeader("darwin-arm64");
	const companions = ["tui", "helper", "mxc"].flatMap((role, index) => {
		const source = path.join(temp, role);
		const fat = Buffer.alloc(28);
		const write =
			index === 0 ? fat.writeUInt32BE.bind(fat) : fat.writeUInt32LE.bind(fat);
		write(0xcafebabe, 0);
		write(1, 4);
		write(0x0100000c, 8);
		write(fat.length, 16);
		write(thin.length, 20);
		writeFileSync(source, index === 2 ? thin : Buffer.concat([fat, thin]));
		return [`--${role}-source`, source];
	});
	const args = [
		builder,
		"--target",
		"darwin-arm64",
		"--out-dir",
		out,
		...companions,
	];
	const options = {
		encoding: "utf8",
		env: { ...process.env, PATH: commands, COMPILED: compiled },
	};
	writeFileSync(compiled, binaryHeader("linux-x64"));
	const wrong = spawnSync(process.execPath, args, options);
	assert.equal(wrong.status, 1);
	assert.match(wrong.stderr, /codelia binary does not match .* darwin-arm64/);
	assert.deepEqual(readdirSync(out), []);

	writeFileSync(compiled, thin);
	const lock = path.join(out, "SHA256SUMS.lock");
	mkdirSync(lock);
	const stale = spawnSync(process.execPath, args, options);
	assert.equal(stale.status, 1);
	assert.match(
		stale.stderr,
		/SHA256SUMS\.lock.*remove the lock manually and retry/,
	);
	assert.deepEqual(readdirSync(out), ["SHA256SUMS.lock"]);
	rmSync(lock, { recursive: true });
});

test("--no-archive retains only the runnable staging tree", {
	skip: !nativeHosts.includes(host),
}, (t) => {
	const out = temporaryDir(t);
	const target = host === "linux-x64" ? "linux-x64-baseline" : host;
	const output = execFileSync(
		process.execPath,
		[builder, "--target", target, "--out-dir", out, "--no-archive"],
		{
			encoding: "utf8",
			env: { ...process.env, CI: "false", CODELIA_RELEASE_BUILD: "1" },
		},
	);
	const stage = output.trim().split("\n").at(-1);
	assert.deepEqual(readdirSync(out), [path.basename(stage)]);
	const command = path.join(stage, "bin/codelia");
	assert.equal(readlinkSync(command), `../versions/${version}/bin/codelia`);
	assert.equal(
		execFileSync(command, ["--version"], {
			encoding: "utf8",
			cwd: stage,
		}).trim(),
		version,
	);
});

function makeNextRelease(
	temp,
	assets,
	nextVersion,
	sums,
	{ omitted = [], cli = `echo ${nextVersion}` } = {},
) {
	const stage = mkdtempSync(path.join(temp, "fixture-"));
	const versionRoot = path.join(stage, "versions", nextVersion);
	mkdirSync(path.join(versionRoot, "bin"), { recursive: true });
	mkdirSync(path.join(versionRoot, "libexec"));
	for (const name of files.filter((file) => !omitted.includes(file))) {
		writeFileSync(
			path.join(versionRoot, name),
			`#!/bin/sh\n${name === "bin/codelia" ? cli : `echo ${nextVersion}`}\n`,
			{ mode: 0o644 },
		);
	}
	if (!omitted.includes(mxcLicense))
		writeFileSync(path.join(versionRoot, mxcLicense), "Fixture MXC license\n");
	const archiveName = `codelia-v${nextVersion}-${host}.tar.gz`;
	const archive = path.join(assets, archiveName);
	execFileSync("tar", ["-czf", archive, "-C", stage, "versions"]);
	writeFileSync(
		sums,
		`${existsSync(sums) ? readFileSync(sums, "utf8") : ""}${sha256(archive)}  ${archiveName}\n`,
	);
}

test("missing MXC launcher or license leaves both existing links intact", {
	skip: !installerHosts.includes(host),
}, (t) => {
	const temp = temporaryDir(t);
	const sums = path.join(temp, "SHA256SUMS");
	const installDir = path.join(temp, "install");
	const binDir = path.join(temp, "bin");
	const args = [
		installer,
		"--base-url",
		temp,
		"--install-dir",
		installDir,
		"--bin-dir",
		binDir,
		"--target",
		host,
	];
	makeNextRelease(temp, temp, "1.2.3", sums);
	execFileSync("sh", [...args, "--version", "1.2.3"]);
	const command = path.join(binDir, "codelia");
	const versions = path.join(installDir, "versions");
	const publishedVersion = path.join(versions, "1.2.3");
	const currentRelease = readlinkSync(publishedVersion);
	const releaseEntries = readdirSync(path.join(versions, ".releases"));
	for (const omitted of [[files[3]], [mxcLicense], [files[3], mxcLicense]]) {
		rmSync(sums);
		makeNextRelease(temp, temp, "1.2.3", sums, { omitted });
		const result = spawnSync("sh", [...args, "--version", "1.2.3"], {
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.ok(
			result.stderr.includes(
				`missing regular file in codelia-v1.2.3-${host}.tar.gz: ${omitted[0]}`,
			),
			result.stderr,
		);
		assert.equal(
			readlinkSync(command),
			path.join(publishedVersion, "bin/codelia"),
		);
		assert.equal(readlinkSync(publishedVersion), currentRelease);
		assert.deepEqual(
			readdirSync(path.join(versions, ".releases")),
			releaseEntries,
		);
	}
});

test("symlinked release directories are rejected before installation", {
	skip: !installerHosts.includes(host),
}, (t) => {
	const temp = temporaryDir(t);
	const outside = path.join(temp, "outside");
	mkdirSync(outside);
	makeNextRelease(temp, temp, "1.2.3", path.join(temp, "SHA256SUMS"));
	for (const layout of ["versions", "versions/.releases"]) {
		const install = mkdtempSync(path.join(temp, "install-"));
		const link = path.join(install, layout);
		mkdirSync(path.dirname(link), { recursive: true });
		symlinkSync(outside, link);
		const bin = path.join(install, "bin");
		const result = spawnSync(
			"sh",
			[
				installer,
				"--base-url",
				temp,
				"--target",
				host,
				"--version",
				"1.2.3",
				"--install-dir",
				install,
				"--bin-dir",
				bin,
				"--force",
			],
			{ encoding: "utf8" },
		);
		assert.equal(result.status, 1);
		assert.ok(result.stderr.includes(`${link} must be a real directory`));
		assert.equal(readlinkSync(link), outside);
		assert.deepEqual(readdirSync(outside), []);
		assert.ok(!existsSync(bin));
	}
});

test("a failed or incorrect staged --version leaves both installation links intact", {
	skip: !installerHosts.includes(host),
}, (t) => {
	const temp = temporaryDir(t);
	const sums = path.join(temp, "SHA256SUMS");
	const install = path.join(temp, "install");
	const bin = path.join(temp, "bin");
	const args = [
		installer,
		"--base-url",
		temp,
		"--target",
		host,
		"--version",
		"1.2.3",
		"--install-dir",
		install,
		"--bin-dir",
		bin,
	];
	makeNextRelease(temp, temp, "1.2.3", sums, {
		cli: '[ "$*" = "--version" ] || exit 1; echo 1.2.3',
	});
	execFileSync("sh", args);
	const command = path.join(bin, "codelia");
	const versions = path.join(install, "versions");
	const versionLink = path.join(versions, "1.2.3");
	const current = readlinkSync(versionLink);
	const releases = readdirSync(path.join(versions, ".releases"));
	for (const [cli, error] of [
		["exit 42", /staged codelia --version failed for v1.2.3/],
		[
			"echo 0.0.0",
			/staged codelia --version returned '0.0.0', expected '1.2.3'/,
		],
		[
			"echo '1.2.4 (dev deadbeef)'",
			/staged codelia --version returned '1\.2\.4 \(dev deadbeef\)', expected '1\.2\.3'/,
		],
	]) {
		rmSync(sums);
		makeNextRelease(temp, temp, "1.2.3", sums, { cli });
		const result = spawnSync("sh", args, { encoding: "utf8" });
		assert.equal(result.status, 1);
		assert.match(result.stderr, error);
		assert.equal(readlinkSync(command), path.join(versionLink, "bin/codelia"));
		assert.equal(readlinkSync(versionLink), current);
		assert.deepEqual(readdirSync(path.join(versions, ".releases")), releases);
	}
	rmSync(sums);
	makeNextRelease(temp, temp, "1.2.3", sums, {
		cli: `[ "$*" = "--version" ] || exit 1; echo '1.2.3 (dev deadbeef-dirty)'`,
	});
	execFileSync("sh", args);
	assert.equal(
		execFileSync(command, ["--version"], { encoding: "utf8" }).trim(),
		"1.2.3 (dev deadbeef-dirty)",
	);
});

test("an existing non-standalone command requires --force", {
	skip: !installerHosts.includes(host),
}, (t) => {
	const temp = temporaryDir(t);
	const installDir = path.join(temp, "install");
	const binDir = path.join(temp, "bin");
	const command = path.join(binDir, "codelia");
	const original = "#!/bin/sh\necho original\n";
	const args = [
		installer,
		"--base-url",
		temp,
		"--install-dir",
		installDir,
		"--bin-dir",
		binDir,
		"--target",
		host,
		"--version",
		"1.2.3",
	];
	makeNextRelease(temp, temp, "1.2.3", path.join(temp, "SHA256SUMS"));
	mkdirSync(binDir);
	writeFileSync(command, original, { mode: 0o755 });
	const regular = spawnSync("sh", args, { encoding: "utf8" });
	assert.equal(regular.status, 1);
	assert.match(regular.stderr, /Use --force to replace it/);
	assert.equal(readFileSync(command, "utf8"), original);
	assert.ok(!existsSync(installDir));

	const other = path.join(installDir, "other", "codelia");
	mkdirSync(path.dirname(other), { recursive: true });
	mkdirSync(path.join(installDir, "versions"));
	writeFileSync(other, original, { mode: 0o755 });
	rmSync(command);
	const outside = "../install/versions/../other/codelia";
	symlinkSync(outside, command);
	const symlink = spawnSync("sh", args, { encoding: "utf8" });
	assert.equal(symlink.status, 1);
	assert.match(symlink.stderr, /Use --force to replace it/);
	assert.equal(readlinkSync(command), outside);
	assert.equal(readFileSync(other, "utf8"), original);
	assert.deepEqual(readdirSync(path.join(installDir, "versions")), []);
	execFileSync("sh", [...args, "--force"]);
	assert.equal(
		execFileSync(command, ["--version"], { encoding: "utf8" }).trim(),
		"1.2.3",
	);
	assert.equal(readFileSync(other, "utf8"), original);
	rmSync(command);
	symlinkSync("../install/versions/1.2.3/bin/codelia", command);
	execFileSync("sh", args);
	assert.equal(
		readlinkSync(command),
		path.join(installDir, "versions/1.2.3/bin/codelia"),
	);
	rmSync(command);
	writeFileSync(command, original, { mode: 0o755 });
	execFileSync("sh", [...args, "--force"]);
	assert.equal(
		readlinkSync(command),
		path.join(installDir, "versions/1.2.3/bin/codelia"),
	);
});

test("installer verifies the host, glibc, and HTTPS before fetching assets", (t) => {
	const temp = temporaryDir(t);
	const emptyAssets = path.join(temp, "assets");
	mkdirSync(emptyAssets);
	writeFileSync(path.join(emptyAssets, "SHA256SUMS"), "");
	const curlLog = path.join(temp, "curl-args");
	const mock = mockPath(temp, {
		uname: 'case "$1" in -s) echo "$MOCK_OS" ;; -m) echo "$MOCK_ARCH" ;; esac',
		sysctl: 'test "$*" = "-n sysctl.proc_translated" && echo 1',
		getconf: 'printf "%s\\n" "$GETCONF_VERSION"',
		ldd: 'printf "%s\\n" "$LDD_VERSION"; exit "$LDD_STATUS"',
		curl: 'printf "%s\\n" "$@" > "$CURL_LOG"; exit 1',
	});
	const run = (args, env = {}) =>
		spawnSync(
			"sh",
			[
				installer,
				"--install-dir",
				path.join(temp, "install"),
				"--bin-dir",
				path.join(temp, "bin"),
				...args,
			],
			{
				encoding: "utf8",
				env: {
					PATH: mock,
					TMPDIR: temp,
					MOCK_OS: "Linux",
					MOCK_ARCH: "x86_64",
					GETCONF_VERSION: "undefined",
					LDD_VERSION: "unknown libc",
					LDD_STATUS: "0",
					CURL_LOG: curlLog,
					...env,
				},
			},
		);
	const ros = run(["--base-url", emptyAssets], { MOCK_OS: "Darwin" });
	assert.equal(ros.status, 1);
	assert.match(ros.stderr, /SHA256SUMS has no release for darwin-arm64/);
	const mismatch = run(["--target", "darwin-arm64"]);
	assert.equal(mismatch.status, 1);
	assert.match(
		mismatch.stderr,
		/target darwin-arm64 does not match host OS Linux/,
	);
	for (const unsupported of [
		run([], { MOCK_ARCH: "aarch64" }),
		run(["--target", "linux-arm64"]),
		run(["--target", "windows-x64"]),
	]) {
		assert.equal(unsupported.status, 1);
		assert.match(unsupported.stderr, /no standalone release for target/);
	}
	const override = run(
		["--target", "linux-x64-baseline", "--base-url", emptyAssets],
		{ GETCONF_VERSION: "glibc 2.35" },
	);
	assert.equal(override.status, 1);
	assert.match(
		override.stderr,
		/SHA256SUMS has no release for linux-x64-baseline/,
	);
	const musl = run([], { LDD_VERSION: "musl libc", LDD_STATUS: "1" });
	assert.equal(musl.status, 1);
	assert.match(musl.stderr, /This host uses musl/);
	const unknown = run([]);
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /Could not confirm the host libc/);
	for (const old of [
		run([], { GETCONF_VERSION: "glibc 2.9" }),
		run([], { LDD_VERSION: "ldd (Debian GLIBC 2.34-1) 2.34.99" }),
	]) {
		assert.equal(old.status, 1);
		assert.match(old.stderr, /require glibc 2.35 or later. Found glibc 2\./);
	}
	const insecure = run(["--base-url", "http://example.invalid/releases"], {
		GETCONF_VERSION: "glibc 2.39",
	});
	assert.equal(insecure.status, 1);
	assert.match(insecure.stderr, /remote assets require an https:\/\/ URL/);
	assert.ok(!existsSync(curlLog));
	const secure = run(["--base-url", "https://example.invalid/releases"], {
		LDD_VERSION: "ldd (Ubuntu GLIBC 2.39-0ubuntu8) 2.39",
	});
	assert.equal(secure.status, 1);
	assert.match(secure.stderr, /could not download SHA256SUMS/);
	const curlArgs = readFileSync(curlLog, "utf8").trimEnd().split("\n");
	assert.deepEqual(curlArgs.slice(0, 7), [
		"-q",
		"--proto",
		"=https",
		"--proto-redir",
		"=https",
		"--tlsv1.2",
		"-fsSL",
	]);
	assert.equal(
		curlArgs.at(-1),
		"https://example.invalid/releases/latest/download/SHA256SUMS",
	);
});

async function installWhileReadable(args, options, command, releases) {
	const observations = [];
	const timer = setInterval(() => {
		try {
			// stat follows the current link in one lookup during atomic replacement.
			if (!statSync(command).isFile()) observations.push("not a regular file");
		} catch (error) {
			observations.push(error.message);
		}
	}, 1);
	try {
		await exec("sh", [installer, ...args], options);
	} finally {
		clearInterval(timer);
	}
	assert.deepEqual(
		observations,
		[],
		"codelia link remains readable during install",
	);
	assert.ok(realpathSync(command).startsWith(releases));
}

test("builds, signs, verifies, installs and updates a standalone archive", {
	skip: !installerHosts.includes(host),
	timeout: 120_000,
}, async (t) => {
	const temp = temporaryDir(t);
	const assets = path.join(temp, "assets with spaces");
	mkdirSync(assets);
	const sums = path.join(assets, "SHA256SUMS");
	const archiveName = `codelia-v${version}-${host}.tar.gz`;
	const archive = path.join(assets, archiveName);
	const priorEntry = `${"1".repeat(64)}  codelia-v0.0.0-${host}.tar.gz\n`;
	writeFileSync(sums, `${"0".repeat(64)}  ${archiveName}\n${priorEntry}`);
	const signHook = path.join(temp, "sign-hook");
	const signLog = path.join(temp, "sign.log");
	writeFileSync(
		signHook,
		`#!/bin/sh
set -eu
if [ "$2" != codelia ]; then
    test ! -e "$(dirname "$1")/../bin/codelia"
fi
if [ "$2" != codelia ]; then
    if [ "$(uname -s)" = Darwin ]; then
        codesign --force --sign - --identifier "standalone-test-$2-$$" "$1"
        xattr -w com.codelia.archive-test fixture "$1"
    else
        printf '\\n%s\\n' "$2" >> "$1"
    fi
fi
printf '%s\\n' "$2" >> "$SIGN_LOG"
`,
		{ mode: 0o755 },
	);
	const buildOutput = execFileSync(
		process.execPath,
		[builder, "--out-dir", assets, "--sign-cmd", signHook],
		{
			cwd: repo,
			encoding: "utf8",
			env: { ...process.env, CI: "true", SIGN_LOG: signLog },
		},
	);
	assert.ok(buildOutput.includes(archive));
	assert.equal(readFileSync(signLog, "utf8"), "tui\nhelper\nmxc\ncodelia\n");
	const goodSums = `${priorEntry}${sha256(archive)}  ${archiveName}\n`;
	assert.equal(readFileSync(sums, "utf8"), goodSums);
	assert.equal(
		readFileSync(`${archive}.sha256`, "utf8"),
		`${sha256(archive)}  ${archiveName}\n`,
	);
	assert.deepEqual(readdirSync(assets).sort(), [
		"SHA256SUMS",
		archiveName,
		`${archiveName}.sha256`,
	]);
	assertArchiveMetadata(archive);
	const unpacked = path.join(temp, "archive");
	mkdirSync(unpacked);
	execFileSync("tar", ["-xzf", archive, "-C", unpacked]);
	assert.equal(
		readlinkSync(path.join(unpacked, "bin/codelia")),
		`../versions/${version}/bin/codelia`,
	);
	const release = path.join(unpacked, "versions", version);
	const codelia = readFileSync(path.join(release, "bin/codelia"));
	for (const [crate, binary] of [
		["helper", "codelia-helper"],
		["mxc-launcher", "codelia-mxc-launcher"],
	]) {
		const original = sha256(
			path.join(repo, "crates", crate, "target/release", binary),
		);
		const signed = sha256(path.join(release, "libexec", binary));
		assert.notEqual(signed, original);
		assert.ok(
			codelia.includes(signed),
			`compiled Codelia embeds signed ${binary} digest`,
		);
		assert.ok(
			!codelia.includes(original),
			`compiled Codelia excludes unsigned ${binary} digest`,
		);
	}
	for (const file of files)
		t.diagnostic(`${file}: ${statSync(path.join(release, file)).size} bytes`);
	t.diagnostic(`${archiveName}: ${statSync(archive).size} bytes`);

	const home = path.join(temp, "home");
	const binDir = path.join(home, ".local/bin");
	const versions = path.join(home, ".local/share/codelia/versions");
	const versionRoot = path.join(versions, version);
	const releases = path.join(versions, ".releases");
	const command = path.join(binDir, "codelia");
	const options = {
		cwd: temp,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			HOME: home,
			TMPDIR: temp,
			CODELIA_RELEASE_BASE_URL: pathToFileURL(assets).href,
			CODELIA_INSTALL_VERSION: "v0.0.0",
		},
	};
	const explicitVersion = ["--version", `v${version}`, "--target", host];
	// The x64 installer may select the baseline archive on older CPUs.
	const installArgs =
		host === "linux-x64" ? explicitVersion : explicitVersion.slice(0, 2);
	const output = execFileSync("sh", [installer, ...installArgs], options);
	assert.ok(output.includes(`Installed Codelia v${version}`));
	assert.ok(output.includes(`Add ${binDir} to PATH`));
	assert.equal(readlinkSync(command), path.join(versionRoot, "bin/codelia"));
	const oldRealPath = realpathSync(command);
	for (const dir of [
		versionRoot,
		`${versionRoot}/bin`,
		`${versionRoot}/libexec`,
	]) {
		assert.equal(mode(dir), 0o755);
	}
	for (const file of files)
		assert.equal(mode(path.join(versionRoot, file)), 0o755);
	assert.equal(mode(path.join(versionRoot, mxcLicense)), 0o644);
	assert.equal(execFileSync(command, ["--version"], options).trim(), version);
	assert.match(execFileSync(command, ["--help"], options), /usage: codelia/);

	const freshInstall = path.join(temp, "fresh install");
	const freshBin = path.join(temp, "fresh bin");
	const originalReleases = readdirSync(releases);
	for (const [badSums, error] of [
		[`${"0".repeat(64)}  ${archiveName}\n`, /SHA-256 mismatch/],
		[priorEntry, /missing or invalid checksum/],
	]) {
		writeFileSync(sums, badSums);
		const existing = spawnSync("sh", [installer, ...explicitVersion], options);
		assert.equal(existing.status, 1);
		assert.match(existing.stderr, error);
		assert.equal(realpathSync(command), oldRealPath);
		assert.deepEqual(readdirSync(releases), originalReleases);
		const fresh = spawnSync(
			"sh",
			[
				installer,
				...explicitVersion,
				"--install-dir",
				freshInstall,
				"--bin-dir",
				freshBin,
			],
			options,
		);
		assert.equal(fresh.status, 1);
		assert.ok(!existsSync(freshInstall) && !existsSync(freshBin));
	}
	writeFileSync(sums, goodSums);
	const canonicalReleases = `${realpathSync(releases)}/`;
	await installWhileReadable(
		[...explicitVersion, "--base-url", assets],
		options,
		command,
		canonicalReleases,
	);
	const reinstalled = realpathSync(command);
	assert.notEqual(reinstalled, oldRealPath);
	assert.ok(existsSync(oldRealPath));
	assert.equal(readlinkSync(command), path.join(versionRoot, "bin/codelia"));

	const [major, minor, patch] = version.split(".");
	const nextVersion = `${major}.${minor}.${Number(patch) + 1}`;
	makeNextRelease(temp, assets, nextVersion, sums);
	await installWhileReadable(
		["--version", "latest", "--target", host],
		options,
		command,
		canonicalReleases,
	);
	assert.equal(
		readlinkSync(command),
		path.join(versions, nextVersion, "bin/codelia"),
	);
	assert.equal(
		execFileSync(command, ["--version"], options).trim(),
		nextVersion,
	);
	assert.equal(mode(command), 0o755);
	assert.equal(
		realpathSync(path.join(versionRoot, "bin/codelia")),
		reinstalled,
	);
	assert.equal(
		execFileSync(oldRealPath, ["--version"], options).trim(),
		version,
	);
	assert.ok(
		!readdirSync(temp).some((name) => name.startsWith("codelia-install.")),
	);
});

test("installer updates shell profiles on --modify-path, skips read-only profiles, and prompts on a TTY", {
	skip: !installerHosts.includes(host),
}, (t) => {
	const temp = temporaryDir(t);
	const assets = path.join(temp, "assets");
	mkdirSync(assets);
	makeNextRelease(temp, assets, "1.2.3", path.join(assets, "SHA256SUMS"));

	const home = path.join(temp, "home");
	mkdirSync(home);
	const baseArgs = [
		installer,
		"--base-url",
		assets,
		"--target",
		host,
		"--version",
		"1.2.3",
	];
	const baseEnv = {
		PATH: process.env.PATH,
		HOME: home,
		TMPDIR: temp,
	};

	// --no-modify-path leaves profile untouched and prints a copy-paste shell update command.
	const noModifyOut = execFileSync("sh", [...baseArgs, "--no-modify-path"], {
		encoding: "utf8",
		env: { ...baseEnv, SHELL: "/bin/zsh" },
	});
	const zshrc = path.join(home, ".zshrc");
	assert.ok(!existsSync(zshrc));
	assert.match(
		noModifyOut,
		/echo 'export PATH="\$HOME\/\.local\/bin:\$PATH"' >> ~\/\.zshrc && source ~\/\.zshrc/,
	);

	// --modify-path appends once and is idempotent on rerun.
	const addOut = execFileSync("sh", [...baseArgs, "--modify-path"], {
		encoding: "utf8",
		env: { ...baseEnv, SHELL: "/bin/zsh" },
	});
	assert.match(addOut, /Added .* to PATH in .*\.zshrc/);
	const expectedLine = 'export PATH="$HOME/.local/bin:$PATH"';
	assert.ok(readFileSync(zshrc, "utf8").includes(expectedLine));
	const rerunOut = execFileSync("sh", [...baseArgs, "--modify-path"], {
		encoding: "utf8",
		env: { ...baseEnv, SHELL: "/bin/zsh" },
	});
	assert.match(rerunOut, /PATH entry already exists/);
	assert.equal(readFileSync(zshrc, "utf8").split(expectedLine).length - 1, 1);

	// Fish shell writes fish_add_path into config.fish.
	execFileSync("sh", [...baseArgs, "--modify-path"], {
		encoding: "utf8",
		env: { ...baseEnv, SHELL: "/usr/bin/fish" },
	});
	assert.ok(
		readFileSync(path.join(home, ".config/fish/config.fish"), "utf8").includes(
			'fish_add_path "$HOME/.local/bin"',
		),
	);

	// Read-only profile (e.g., Nix/Home Manager symlink) succeeds without error.
	const roHome = path.join(temp, "ro-home");
	mkdirSync(roHome);
	const roTarget = path.join(temp, "nix-zshrc");
	writeFileSync(roTarget, "# managed by nix\n", { mode: 0o444 });
	symlinkSync(roTarget, path.join(roHome, ".zshrc"));
	const roOut = execFileSync("sh", [...baseArgs, "--modify-path"], {
		encoding: "utf8",
		env: { ...baseEnv, HOME: roHome, SHELL: "/bin/zsh" },
	});
	assert.match(roOut, /is read-only/);
	assert.doesNotMatch(roOut, />>/);
	assert.equal(readFileSync(roTarget, "utf8"), "# managed by nix\n");

	// Interactive TTY prompt updates only when confirmed.
	const ttyHome = path.join(temp, "tty-home");
	mkdirSync(ttyHome);
	const runInPty = (reply) =>
		execFileSync(
			"python3",
			[
				"-c",
				`import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
proc = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = bytearray()
sent = False
deadline = time.monotonic() + 15
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        out.extend(chunk)
        if not sent and b"[y/N]" in out:
            os.write(master, (sys.argv[1] + "\\n").encode())
            sent = True
    if proc.poll() is not None:
        break
os.close(master)
sys.stdout.write(out.decode("utf-8", errors="replace"))
sys.exit(proc.wait())`,
				reply,
				"sh",
				...baseArgs,
			],
			{
				encoding: "utf8",
				env: { ...baseEnv, HOME: ttyHome, SHELL: "/bin/zsh" },
			},
		);
	const declined = runInPty("n");
	assert.match(declined, /\[y\/N\]/);
	assert.ok(!existsSync(path.join(ttyHome, ".zshrc")));
	const accepted = runInPty("y");
	assert.match(accepted, /Added .* to PATH in .*\.zshrc/);
	assert.ok(
		readFileSync(path.join(ttyHome, ".zshrc"), "utf8").includes(expectedLine),
	);
});
