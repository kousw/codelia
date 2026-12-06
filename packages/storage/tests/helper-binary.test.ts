import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedHelperBinary } from "../src/helper-binary";

const binaryName =
	process.platform === "win32" ? "codelia-helper.exe" : "codelia-helper";
const supported = /^(darwin-(arm64|x64)|linux-(arm64|x64)|win32-x64)$/u.test(
	`${process.platform}-${process.arch}`,
);

function withTrustFixture(run: (root: string) => void): void {
	let parent = realpathSync(os.tmpdir());
	if (process.platform !== "win32") {
		for (let current = parent; ; current = path.dirname(current)) {
			// The default /tmp on Linux is writable by other users.
			if ((statSync(current).mode & 0o022) !== 0) {
				parent = os.homedir();
				break;
			}
			if (path.dirname(current) === current) break;
		}
	}
	const root = realpathSync(mkdtempSync(path.join(parent, ".helper-test-")));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test.skipIf(process.platform === "win32")(
	"helper trust rejects mutable ancestors, aliases and unsafe POSIX file modes",
	() =>
		withTrustFixture((home) => {
			const directory = path.join(home, ".install");
			const file = path.join(directory, "codelia-helper");
			mkdirSync(directory, { mode: 0o700 });
			writeFileSync(file, "helper fixture", { mode: 0o700 });
			const options = { overridePath: file };
			expect(resolveTrustedHelperBinary(options)?.file).toBe(file);
			const { dev, ino } = statSync(home, { bigint: true });
			expect(
				resolveTrustedHelperBinary({
					...options,
					writableDirs: new Set([`${dev}:${ino}`]),
				}),
			).toBeUndefined();
			expect(
				resolveTrustedHelperBinary({
					...options,
					writableDirs: [home],
					protectedHome: home,
				})?.file,
			).toBe(file);
			expect(
				resolveTrustedHelperBinary({
					...options,
					writableDirs: [home, directory],
					protectedHome: home,
				}),
			).toBeUndefined();

			const symlink = path.join(directory, "symbolic-link");
			symlinkSync(file, symlink);
			expect(
				resolveTrustedHelperBinary({ overridePath: symlink }),
			).toBeUndefined();
			const hardlink = path.join(home, "hard-link");
			linkSync(file, hardlink);
			expect(resolveTrustedHelperBinary(options)).toBeUndefined();
			rmSync(hardlink);

			for (const mode of [0o600, 0o722]) {
				chmodSync(file, mode);
				expect(resolveTrustedHelperBinary(options)).toBeUndefined();
			}
			for (const mode of [0o4700, 0o2700]) {
				// Bun can strip set-ID bits. Some temp filesystems refuse setting them.
				const result = spawnSync("/bin/chmod", [mode.toString(8), file], {
					encoding: "utf8",
					env: { LC_ALL: "C" },
				});
				if (result.status !== 0) {
					expect(result.stderr).toContain("Operation not permitted");
					continue;
				}
				expect(statSync(file).mode & 0o7777).toBe(mode);
				expect(resolveTrustedHelperBinary(options)).toBeUndefined();
			}
			chmodSync(file, 0o700);
			chmodSync(directory, 0o720);
			expect(resolveTrustedHelperBinary(options)).toBeUndefined();
		}),
);

test.skipIf(process.platform !== "darwin")(
	"the protected macOS home exception requires the canonical Library spelling",
	() =>
		withTrustFixture((root) => {
			for (const name of ["Library", "library"]) {
				// Separate home fixtures let both real directory spellings be tested
				// on case-insensitive and case-sensitive macOS filesystems.
				const home = path.join(root, name === "Library" ? "upper" : "lower");
				const directory = path.join(home, name);
				mkdirSync(directory, { recursive: true, mode: 0o700 });
				const file = path.join(directory, binaryName);
				writeFileSync(file, "fixture", { mode: 0o700 });
				const result = resolveTrustedHelperBinary({
					overridePath: realpathSync(file),
					writableDirs: [home],
					protectedHome: home,
				});
				expect(result?.file).toBe(name === "Library" ? file : undefined);
			}
		}),
);

test.skipIf(!supported)(
	"standalone requires the embedded SHA-256 and rechecks a changed binary identity",
	() =>
		withTrustFixture((root) => {
			const libexec = path.join(root, "libexec");
			const bin = path.join(root, "bin");
			mkdirSync(libexec);
			mkdirSync(bin);
			const executable = path.join(bin, "codelia");
			const file = path.join(libexec, binaryName);
			const bytes = "trusted fixture";
			writeFileSync(executable, "fixture", { mode: 0o700 });
			writeFileSync(file, bytes, { mode: 0o700 });
			const digest = createHash("sha256").update(bytes).digest("hex");
			const result = execFileSync(
				process.execPath,
				[
					"-e",
					`
						import { writeFileSync } from "node:fs";
						import { pathToFileURL } from "node:url";
						const [source, executable, file, digest] = process.argv.slice(1);
						const { resolveTrustedHelperBinary } = await import(pathToFileURL(source).href);
						process.execPath = executable;
						globalThis.__CODELIA_INSTALL_LAYOUT__ = "standalone";
						const results = [];
						for (const expected of [undefined, "", "g".repeat(64), digest.toUpperCase(), "0".repeat(64), digest]) {
							globalThis.__CODELIA_HELPER_SHA256__ = expected;
							results.push(resolveTrustedHelperBinary({ overridePath: file })?.file ?? null);
						}
						writeFileSync(file, "changed fixture");
						results.push(resolveTrustedHelperBinary()?.file ?? null);
						console.log(JSON.stringify(results));
					`,
					path.resolve(import.meta.dir, "../src/helper-binary.ts"),
					executable,
					file,
					digest,
				],
				{ encoding: "utf8" },
			);
			expect(JSON.parse(result)).toEqual([
				null,
				null,
				null,
				file,
				null,
				file,
				null,
			]);
		}),
);

test.skipIf(!supported || process.platform === "win32")(
	"npm resolution finds a hoisted matching package and rejects a mismatched version or symlinked ancestor",
	() =>
		withTrustFixture((root) => {
			const storage = path.join(
				root,
				"nested",
				"node_modules",
				"@codelia",
				"storage",
			);
			const moduleDir = path.join(storage, "dist");
			const scope = path.join(root, "node_modules", "@codelia");
			const packageName = `tui-${process.platform}-${process.arch}`;
			const platformPackage = path.join(scope, packageName);
			const bin = path.join(platformPackage, "bin");
			mkdirSync(moduleDir, { recursive: true });
			mkdirSync(bin, { recursive: true });
			const module = path.join(moduleDir, "helper-binary.ts");
			for (const name of [
				"helper-binary.ts",
				"binary-integrity.ts",
				"install-layout.ts",
			]) {
				copyFileSync(
					path.resolve(import.meta.dir, "../src", name),
					path.join(moduleDir, name),
				);
			}
			writeFileSync(
				path.join(storage, "package.json"),
				JSON.stringify({ name: "@codelia/storage", version: "1.2.3" }),
			);
			const manifest = path.join(platformPackage, "package.json");
			const writeVersion = (version: string) =>
				writeFileSync(
					manifest,
					JSON.stringify({ name: `@codelia/${packageName}`, version }),
				);
			const file = path.join(bin, binaryName);
			writeFileSync(file, "fixture", { mode: 0o700 });
			writeVersion("1.2.3");
			const probe = () =>
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"-e",
							`import { pathToFileURL } from "node:url";
							const { resolveTrustedHelperBinary } = await import(pathToFileURL(process.argv[1]).href);
							console.log(JSON.stringify(resolveTrustedHelperBinary() ?? null));`,
							module,
						],
						{ encoding: "utf8" },
					),
				);
			expect(probe()).toMatchObject({ file });
			writeVersion("1.2.4");
			expect(probe()).toBeNull();
			writeVersion("1.2.3");
			const actualPackage = path.join(root, "platform-package");
			renameSync(platformPackage, actualPackage);
			symlinkSync(actualPackage, platformPackage, "dir");
			expect(probe()).toMatchObject({
				file: path.join(actualPackage, "bin", binaryName),
				candidate: file,
			});
			const actualScope = path.join(root, "platform-scope");
			renameSync(scope, actualScope);
			symlinkSync(actualScope, scope, "dir");
			expect(probe()).toBeNull();
		}),
);

test.skipIf(!supported || process.platform === "win32")(
	"workspace cargo resolution accounts for Build Dir Layout v2 hard links and rejects outside links",
	() =>
		withTrustFixture((root) => {
			const storage = path.join(root, "packages", "storage");
			const moduleDir = path.join(storage, "src");
			const releaseDir = path.join(
				root,
				"crates",
				"helper",
				"target",
				"release",
			);
			const layoutV2Out = path.join(
				root,
				"crates",
				"helper",
				"target",
				"build",
				"unit-abc",
				"out",
			);
			mkdirSync(moduleDir, { recursive: true });
			mkdirSync(releaseDir, { recursive: true });
			mkdirSync(layoutV2Out, { recursive: true });
			for (const name of [
				"helper-binary.ts",
				"binary-integrity.ts",
				"install-layout.ts",
			]) {
				copyFileSync(
					path.resolve(import.meta.dir, "../src", name),
					path.join(moduleDir, name),
				);
			}
			writeFileSync(
				path.join(storage, "package.json"),
				JSON.stringify({ name: "@codelia/storage", version: "1.2.3" }),
			);
			const file = path.join(releaseDir, binaryName);
			writeFileSync(file, "helper fixture", { mode: 0o700 });
			linkSync(file, path.join(layoutV2Out, "codelia_helper-deadbeef"));
			const module = path.join(moduleDir, "helper-binary.ts");
			const probe = (writableDirs: string[] = []) =>
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"-e",
							`import { pathToFileURL } from "node:url";
							const { resolveTrustedHelperBinary } = await import(pathToFileURL(process.argv[1]).href);
							const writableDirs = JSON.parse(process.argv[2]);
							console.log(JSON.stringify(resolveTrustedHelperBinary({ writableDirs }) ?? null));`,
							module,
							JSON.stringify(writableDirs),
						],
						{ encoding: "utf8" },
					),
				);
			expect(probe()).toMatchObject({ file });
			expect(probe([layoutV2Out])).toBeNull();
			const outsideLink = path.join(root, "outside-alias");
			linkSync(file, outsideLink);
			expect(probe()).toBeNull();
			rmSync(outsideLink);
			expect(probe()).toMatchObject({ file });
		}),
);
