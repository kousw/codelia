import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	rmdir,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const STANDALONE_COMPILE_FLAGS = Object.freeze([
	"--compile",
	"--no-compile-autoload-dotenv",
	"--no-compile-autoload-bunfig",
	"--no-compile-autoload-tsconfig",
	"--no-compile-autoload-package-json",
	"--external",
	"better-sqlite3",
]);

const root = fileURLToPath(new URL("../", import.meta.url));
const host = `${process.platform}-${process.arch}`;
const targets = {
	"darwin-arm64": { bun: "bun-darwin-arm64", rust: "aarch64-apple-darwin" },
	"linux-x64": { bun: "bun-linux-x64", rust: "x86_64-unknown-linux-gnu" },
	"linux-x64-baseline": {
		bun: "bun-linux-x64-baseline",
		rust: "x86_64-unknown-linux-gnu",
	},
	"linux-arm64": { bun: "bun-linux-arm64", rust: "aarch64-unknown-linux-gnu" },
};
// Every standalone target includes the MXC launcher.
const companions = [
	{ role: "tui", crate: "tui", binary: "codelia-tui" },
	{ role: "helper", crate: "helper", binary: "codelia-helper" },
	{ role: "mxc", crate: "mxc-launcher", binary: "codelia-mxc-launcher" },
];

function run(command, args, options) {
	const result = spawnSync(command, args, { stdio: "inherit", ...options });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${command} failed (${result.signal ?? result.status})`);
	}
}

function git(args) {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		// The developer build ID is optional in source trees without Git metadata.
		return "";
	}
}

function resolveCliBuild() {
	if (process.env.CI === "true" || process.env.CODELIA_RELEASE_BUILD === "1") {
		return "";
	}
	const head = git(["rev-parse", "--short=8", "HEAD"]);
	return head && git(["status", "--porcelain", "--untracked-files=no"])
		? `${head}-dirty`
		: head;
}

async function sha256(file) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

const machArm64 = 0x0100000c;

function isArm64MachO(header) {
	return (
		header.length >= 32 &&
		header.readUInt32LE(0) === 0xfeedfacf &&
		header.readUInt32LE(4) === machArm64
	);
}

async function readHeader(file, size, offset = 0) {
	const buffer = Buffer.alloc(size);
	const { bytesRead } = await file.read(buffer, 0, size, offset);
	return buffer.subarray(0, bytesRead);
}

async function containsArm64MachOSlice(file, header) {
	const magic = header.readUInt32BE(0);
	if (magic !== 0xcafebabe && magic !== 0xbebafeca) return false;
	const readWord = (buffer, offset) =>
		magic === 0xcafebabe
			? buffer.readUInt32BE(offset)
			: buffer.readUInt32LE(offset);
	const count = readWord(header, 4);
	// Each fat_arch entry is 20 bytes, starting after the 8-byte fat header.
	const tableEnd = 8 + count * 20;
	const { size } = await file.stat();
	if (tableEnd > size) return false;
	for (let entry = 8; entry < tableEnd; entry += 20) {
		const arch = await readHeader(file, 20, entry);
		if (arch.length !== 20) return false;
		if (readWord(arch, 0) !== machArm64) continue;
		const offset = readWord(arch, 8);
		const length = readWord(arch, 12);
		if (offset < tableEnd || length < 32 || offset + length > size) continue;
		if (isArm64MachO(await readHeader(file, 32, offset))) return true;
	}
	return false;
}

async function verifyBinary(filePath, target, role) {
	const file = await open(filePath, "r");
	try {
		const header = await readHeader(file, 64);
		const matches =
			target === "darwin-arm64"
				? header.length >= 8 &&
					(isArm64MachO(header) ||
						(await containsArm64MachOSlice(file, header)))
				: header.length >= 64 &&
					header.readUInt32BE(0) === 0x7f454c46 &&
					header[4] === 2 &&
					header[5] === 1 &&
					header.readUInt16LE(18) === (target === "linux-arm64" ? 183 : 62);
		if (!matches) {
			throw new Error(
				`${role} binary does not match the format and CPU architecture for ${target}: ${filePath}`,
			);
		}
	} finally {
		await file.close();
	}
}

async function resolveSources(options, targetName, target) {
	// The baseline variant only changes the Bun target.
	const companionTarget =
		targetName === "linux-x64-baseline" ? "linux-x64" : targetName;
	const crossTarget = companionTarget !== host;
	const missing = companions
		.map(({ role }) => `${role}-source`)
		.filter((arg) => !options[arg]);
	if (crossTarget && missing.length) {
		throw new Error(
			`Cross-target build for ${targetName} (${target.rust}) on ${host} requires ${missing.map((arg) => `--${arg}`).join(", ")}.`,
		);
	}
	return Promise.all(
		companions.map(async ({ role, crate, binary }) => {
			const override = options[`${role}-source`];
			const source = override
				? path.resolve(override)
				: path.join(root, "crates", crate, "target", "release", binary);
			const info = await stat(source, { throwIfNoEntry: false });
			if (!info?.isFile()) {
				const hint = override ? "" : " Run bun run tui:build first.";
				throw new Error(
					`Missing regular file for --${role}-source: ${source}.${hint}`,
				);
			}
			return { role, binary, source };
		}),
	);
}

function tarOptions(env) {
	const version = execFileSync("tar", ["--version"], { encoding: "utf8", env });
	if (version.startsWith("bsdtar ")) {
		return [
			"--no-xattrs",
			"--no-mac-metadata",
			"--no-acls",
			"--no-fflags",
			"--uid",
			"0",
			"--gid",
			"0",
			"--uname",
			"root",
			"--gname",
			"root",
		];
	}
	if (version.startsWith("tar (GNU tar)")) {
		return ["--owner=0", "--group=0", "--numeric-owner"];
	}
	throw new Error("Standalone archives require bsdtar or GNU tar.");
}

async function acquireSumsLock(lock) {
	const retries = 20;
	for (let attempt = 0; ; attempt++) {
		try {
			await mkdir(lock);
			return;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			if (attempt === retries) {
				throw new Error(
					`Timed out waiting for ${lock}. If no build is using it, remove the lock manually and retry.`,
				);
			}
			await delay(100);
		}
	}
}

async function writeArchive(stage, outDir, archiveName) {
	const archive = path.join(stage, archiveName);
	const env = { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" };
	delete env.TAR_OPTIONS;
	run(
		"tar",
		[...tarOptions(env), "-czf", archive, "-C", stage, "bin", "versions"],
		{
			env,
		},
	);
	const digest = await sha256(archive);
	const sumsPath = path.join(outDir, "SHA256SUMS");
	const sumsLock = `${sumsPath}.lock`;
	// Keep parallel builds from dropping another target's checksum entry.
	await acquireSumsLock(sumsLock);
	try {
		const previous = await readFile(sumsPath, "utf8").catch((error) => {
			if (error.code === "ENOENT") return "";
			throw error;
		});
		const entries = new Map();
		for (const line of previous.split("\n")) {
			if (!line.trim()) continue;
			const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
			if (!match) throw new Error(`Invalid checksum entry in ${sumsPath}`);
			entries.set(match[2], match[1].toLowerCase());
		}
		entries.set(archiveName, digest);
		const sums = [...entries.keys()]
			.sort()
			.map((name) => `${entries.get(name)}  ${name}\n`)
			.join("");
		const pendingSums = path.join(stage, "SHA256SUMS");
		const digestName = `${archiveName}.sha256`;
		const pendingDigest = path.join(stage, digestName);
		await writeFile(pendingSums, sums, { mode: 0o644 });
		await writeFile(pendingDigest, `${digest}  ${archiveName}\n`, {
			mode: 0o644,
		});
		const destination = path.join(outDir, archiveName);
		await rename(archive, destination);
		await rename(pendingDigest, path.join(outDir, digestName));
		await rename(pendingSums, sumsPath);
		console.log(destination);
	} finally {
		await rmdir(sumsLock);
	}
}

async function main() {
	process.umask(0o022);
	const { values: options } = parseArgs({
		options: {
			target: { type: "string", default: host },
			"out-dir": {
				type: "string",
				default: path.join(root, "dist/standalone"),
			},
			"tui-source": { type: "string" },
			"helper-source": { type: "string" },
			"mxc-source": { type: "string" },
			"sign-cmd": { type: "string" },
			"no-archive": { type: "boolean" },
		},
	});
	const targetName = options.target;
	if (!Object.hasOwn(targets, targetName)) {
		throw new Error(
			`Unsupported target ${targetName}. Choose ${Object.keys(targets).join(", ")}.`,
		);
	}
	const target = targets[targetName];
	const sources = await resolveSources(options, targetName, target);
	const { version } = JSON.parse(
		await readFile(path.join(root, "packages/cli/package.json"), "utf8"),
	);
	if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
		throw new Error("Expected an X.Y.Z version in packages/cli/package.json");
	}
	const outDir = path.resolve(options["out-dir"]);
	await mkdir(outDir, { recursive: true });
	const name = `codelia-v${version}-${targetName}`;
	const stage = await mkdtemp(path.join(outDir, `${name}.stage-`));
	let keepStage = false;
	try {
		const versionRoot = path.join(stage, "versions", version);
		const bin = path.join(versionRoot, "bin");
		const libexec = path.join(versionRoot, "libexec");
		await mkdir(bin, { recursive: true });
		await mkdir(libexec);
		for (const { role, binary, source } of sources) {
			const destination = path.join(libexec, binary);
			await copyFile(source, destination);
			await verifyBinary(destination, targetName, role);
			await chmod(destination, 0o755);
		}
		const license = path.join(libexec, "MXC-LICENSE.md");
		await copyFile(
			path.join(root, "crates/mxc-launcher/MXC-LICENSE.md"),
			license,
		);
		await chmod(license, 0o644);

		const signCommand = options["sign-cmd"];
		if (signCommand) {
			for (const { role, binary } of sources) {
				const executable = path.join(libexec, binary);
				run(signCommand, [executable, role]);
				await chmod(executable, 0o755);
			}
		}
		const executable = path.join(bin, "codelia");
		const defines = {
			__CODELIA_CLI_VERSION__: version,
			__CODELIA_CLI_BUILD__: resolveCliBuild(),
			__CODELIA_INSTALL_LAYOUT__: "standalone",
			__CODELIA_STANDALONE_TARGET__: targetName,
			__CODELIA_HELPER_SHA256__: await sha256(
				path.join(libexec, "codelia-helper"),
			),
			__CODELIA_MXC_SHA256__: await sha256(
				path.join(libexec, "codelia-mxc-launcher"),
			),
		};
		run(
			"bun",
			[
				"build",
				...STANDALONE_COMPILE_FLAGS,
				...(targetName === host ? [] : [`--target=${target.bun}`]),
				...Object.entries(defines).flatMap(([key, value]) => [
					"--define",
					`${key}=${JSON.stringify(value)}`,
				]),
				"--outfile",
				executable,
				"packages/cli/src/index.ts",
			],
			{ cwd: root },
		);
		await verifyBinary(executable, targetName, "codelia");
		await chmod(executable, 0o755);
		if (signCommand) {
			run(signCommand, [executable, "codelia"]);
			await chmod(executable, 0o755);
		}
		await mkdir(path.join(stage, "bin"));
		await symlink(
			`../versions/${version}/bin/codelia`,
			path.join(stage, "bin/codelia"),
		);
		if (options["no-archive"]) {
			// Retain an installable staging tree for local use.
			await chmod(stage, 0o755);
			keepStage = true;
			console.log(stage);
			return;
		}
		await writeArchive(stage, outDir, `${name}.tar.gz`);
	} finally {
		if (!keepStage) await rm(stage, { recursive: true, force: true });
	}
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	main().catch((error) => {
		console.error(`Failed to build standalone Codelia: ${error.message}`);
		process.exitCode = 1;
	});
}
