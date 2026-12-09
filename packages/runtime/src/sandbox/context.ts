import crypto from "node:crypto";
import {
	type BigIntStats,
	constants,
	promises as fs,
	lstatSync,
	realpathSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type { DependencyKey, ToolContext } from "@codelia/core";
import type { ApprovalMode, SandboxMode } from "@codelia/shared-types";
import { debugLog } from "../logger";
import { gitMetadataPaths } from "../permissions/git-metadata";
import { isHomeWriteReserved } from "../permissions/home-dot-paths";
import { standaloneInstallPaths } from "../permissions/local-shell-installation";
import { resourceContainsPath } from "../permissions/resource-paths";
import {
	canonicalPolicyPaths,
	resolvePolicyPath,
	workspacePathProtection,
} from "../permissions/shell-backend";
import {
	isWorkspaceConfigName,
	workspaceConfigProtection,
} from "../permissions/workspace-config-paths";
import { isWithin } from "../utils/paths";

export class SecurityError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SecurityError";
	}
}

type FileOperand = Readonly<{
	operand: string;
	access: "read" | "write";
	target: string;
	directoryEntry?: true;
}>;

export type MissingFileSelection = FileOperand &
	Readonly<{
		identity: null;
		parent: string;
		parentIdentity: string;
		tail: string;
	}>;

export type ExistingFileSelection = FileOperand &
	Readonly<{
		identity: string;
	}>;

export type FileSelection = ExistingFileSelection | MissingFileSelection;

export type OpenedTargetRejectionReason =
	| "not_regular_file"
	| "identity_mismatch";

/**
 * Identifies a regular file by its inode and content timestamps without
 * `ctimeNs`, so OS-managed metadata/xattr updates (such as macOS
 * `com.apple.provenance` on `open(O_RDWR)`) never cause false rejections.
 */
export const fileIdentity = (info: BigIntStats): string =>
	`${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;

const directoryIdentity = (stat: BigIntStats): string =>
	`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

const canonicalPath = realpathSync.native ?? realpathSync;

const selectMissingFile = (entry: FileOperand): MissingFileSelection => {
	let parent = path.dirname(entry.target);
	for (;;) {
		try {
			const stat = lstatSync(parent, { bigint: true });
			if (!stat.isDirectory() || canonicalPath(parent) !== parent)
				throw new SecurityError("Expected a canonical parent directory");
			return Object.freeze({
				...entry,
				identity: null,
				parent,
				parentIdentity: directoryIdentity(stat),
				tail: path.relative(parent, entry.target),
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const ancestor = path.dirname(parent);
			if (ancestor === parent) throw error;
			parent = ancestor;
		}
	}
};

export const missingDestinationCurrent = (
	selection: MissingFileSelection,
): boolean => {
	try {
		const segments = selection.tail.split(path.sep);
		if (
			segments.some(
				(segment) =>
					!segment ||
					segment === "." ||
					segment === ".." ||
					(process.platform === "win32" &&
						(segment.includes("/") || segment.includes(":"))),
			) ||
			path.join(selection.parent, selection.tail) !== selection.target ||
			!directoryBindingCurrent(selection)
		)
			return false;
		let current = selection.parent;
		// Existing intermediate directories must be ordinary children of the
		// approved ancestor. An earlier operation in the same patch may create them.
		for (const [index, segment] of segments.entries()) {
			current = path.join(current, segment);
			const stat = lstatSync(current);
			if (index === segments.length - 1 || !stat.isDirectory()) return false;
		}
		return false;
	} catch (error) {
		// Missing components below the approved ancestor are expected.
		return (
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			directoryBindingCurrent(selection)
		);
	}
};

const directoryBindingCurrent = (selection: MissingFileSelection): boolean => {
	try {
		const stat = lstatSync(selection.parent, { bigint: true });
		return (
			stat.isDirectory() &&
			directoryIdentity(stat) === selection.parentIdentity &&
			canonicalPath(selection.parent) === selection.parent
		);
	} catch {
		return false;
	}
};

type SandboxContextInit = {
	sandboxMode?: SandboxMode;
	rootDir: string;
	workingDir: string;
	sessionId: string;
	approvalMode: ApprovalMode;
	protectedPaths?: readonly string[];
	readOnlyPaths?: readonly string[];
	homeDotDirectory?: string;
	selections?: ReadonlyMap<string, FileSelection>;
};

export class SandboxContext {
	readonly sandboxMode?: SandboxMode;
	readonly rootDir: string;
	readonly workingDir: string;
	readonly sessionId: string;
	readonly approvalMode: ApprovalMode;
	private readonly protectedPaths?: readonly string[];
	private readonly homeDotDirectory?: string;
	private readonly readOnlyPaths: readonly string[];
	private readonly selections?: ReadonlyMap<string, FileSelection>;

	private constructor(init: SandboxContextInit) {
		this.rootDir = init.rootDir;
		this.sandboxMode = init.sandboxMode;
		this.workingDir = init.workingDir;
		this.sessionId = init.sessionId;
		this.approvalMode = init.approvalMode;
		this.protectedPaths = init.protectedPaths;
		this.homeDotDirectory = init.homeDotDirectory;
		this.readOnlyPaths = init.readOnlyPaths ?? [];
		this.selections = init.selections;
	}

	static async create(
		rootDir?: string,
		options: {
			approvalMode?: ApprovalMode;
			sandboxMode?: SandboxMode;
			sessionId?: string;
			protectResources?: boolean;
			requireExistingRoot?: boolean;
			extraProtectedPaths?: readonly string[];
			extraReadOnlyPaths?: readonly string[];
		} = {},
	): Promise<SandboxContext> {
		const sessionId = options.sessionId ?? crypto.randomUUID().slice(0, 8);
		const root = rootDir ? path.resolve(rootDir) : process.cwd();
		if (options.sandboxMode !== "readonly" && !options.requireExistingRoot)
			await fs.mkdir(root, { recursive: true });
		const directory = options.protectResources ? canonicalPath(root) : root;
		return new SandboxContext({
			rootDir: directory,
			workingDir: directory,
			...(options.protectResources
				? workspacePathProtection(
						directory,
						options.extraProtectedPaths,
						[],
						options.sandboxMode,
						options.extraReadOnlyPaths,
						{ recheckHomeLinksOnWrite: true },
					)
				: {}),
			sessionId,
			approvalMode: options.approvalMode ?? "minimal",
			sandboxMode: options.sandboxMode,
		});
	}

	resolvePath(targetPath: string, access: "read" | "write" = "write"): string {
		if (access === "write" && this.sandboxMode === "readonly")
			throw new SecurityError("Sandbox mode is readonly");
		const resolved = path.isAbsolute(targetPath)
			? path.resolve(targetPath)
			: path.resolve(this.workingDir, targetPath);
		if (this.protectedPaths) return this.resolveProtectedPath(resolved, access);
		if (this.approvalMode === "full-access") {
			return resolved;
		}
		if (isWithin(this.rootDir, resolved)) {
			return resolved;
		}
		throw new SecurityError(
			`Path escapes sandbox: ${targetPath} -> ${resolved}`,
		);
	}
	get hasResourceProtection(): boolean {
		return this.protectedPaths !== undefined;
	}

	selectFile(
		operand: string,
		access: FileSelection["access"],
		directoryEntry = false,
	): FileSelection {
		const target = this.resolvePath(operand, access);
		if (directoryEntry) {
			const lexical = path.resolve(this.workingDir, operand);
			const name = path.join(
				resolvePolicyPath(path.dirname(lexical)),
				path.basename(lexical),
			);
			if (
				target !== name ||
				lstatSync(name, { throwIfNoEntry: false })?.isSymbolicLink()
			)
				throw new SecurityError(
					"Patch deletion and move require a regular directory entry without a symbolic link",
				);
		}
		const entry = {
			operand,
			access,
			target,
			...(directoryEntry ? { directoryEntry: true as const } : {}),
		};
		try {
			const info = lstatSync(target, { bigint: true });
			if (!info.isFile())
				throw new SecurityError("Expected a regular file for this operation");
			return Object.freeze({
				...entry,
				identity: fileIdentity(info),
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return selectMissingFile(entry);
		}
	}

	bindFiles(files: readonly FileSelection[]): SandboxContext {
		return new SandboxContext({
			rootDir: this.rootDir,
			workingDir: this.workingDir,
			sessionId: this.sessionId,
			approvalMode: this.approvalMode,
			sandboxMode: this.sandboxMode,
			protectedPaths: this.protectedPaths,
			homeDotDirectory: this.homeDotDirectory,
			readOnlyPaths: this.readOnlyPaths,
			selections: new Map(files.map((file) => [file.operand, file])),
		});
	}

	fileBindingsCurrent(): boolean {
		try {
			for (const entry of this.selections?.values() ?? [])
				this.checkSelected(entry.operand, entry.access);
			return true;
		} catch {
			return false;
		}
	}

	async withSelectedFile<T>(
		operand: string,
		access: FileSelection["access"],
		mode: "read" | "update",
		callback: (handle: FileHandle) => Promise<T>,
	): Promise<T> {
		if (mode === "update" && access !== "write")
			throw new SecurityError("A write binding is required for file updates");
		const selected = this.checkSelected(operand, access);
		if (selected.identity === null) {
			if (mode === "update")
				throw new SecurityError("sandbox_write_creation_unavailable");
			const error = new Error("File not found") as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		}
		const flags =
			(mode === "read" ? constants.O_RDONLY : constants.O_RDWR) |
			(constants.O_NOFOLLOW ?? 0) |
			(constants.O_NONBLOCK ?? 0);
		const rejectOpenedTarget = (reason: OpenedTargetRejectionReason): never => {
			debugLog(
				`sandbox.opened_target_rejected reason=${reason} mode=${mode} access=${access}`,
			);
			const detail =
				reason === "identity_mismatch"
					? "file changed after approval; re-read and retry"
					: "target is not a regular file";
			throw new SecurityError(
				`Opened file does not match approved target (${reason}): ${detail}`,
			);
		};
		const handle = await fs.open(selected.target, flags);
		try {
			const opened = await handle.stat({ bigint: true });
			if (!opened.isFile()) rejectOpenedTarget("not_regular_file");
			if (fileIdentity(opened) !== selected.identity)
				rejectOpenedTarget("identity_mismatch");
			if (
				mode === "update" &&
				this.hasResourceProtection &&
				this.sandboxMode !== "full-access"
			)
				this.assertWritableInstallationPath(selected.target);
			return await callback(handle);
		} finally {
			await handle.close();
		}
	}

	readSelectedFile(
		operand: string,
		access: FileSelection["access"] = "read",
	): Promise<Buffer> {
		return this.withSelectedFile(operand, access, "read", async (handle) => {
			const before = await handle.stat({ bigint: true });
			const bytes = await handle.readFile();
			if (
				fileIdentity(await handle.stat({ bigint: true })) !==
				fileIdentity(before)
			)
				throw new SecurityError("File changed during read");
			return bytes;
		});
	}

	supportsDirectoryMutation(): boolean {
		return this.sandboxMode !== "readonly";
	}

	private checkSelected(
		operand: string,
		access: FileSelection["access"],
		directoryEntry = false,
	): FileSelection {
		const binding = this.selections?.get(operand);
		const current = this.selectFile(
			operand,
			access,
			directoryEntry || binding?.directoryEntry,
		);
		const selected = binding ?? current;
		if (
			selected.access !== access ||
			current.target !== selected.target ||
			current.identity !== selected.identity ||
			(selected.identity === null && !missingDestinationCurrent(selected))
		)
			throw new SecurityError("File selection changed after approval");
		return selected;
	}

	async writeSelectedFile(
		operand: string,
		value: string,
		signal?: AbortSignal,
	): Promise<void> {
		const selected = this.checkSelected(operand, "write");
		if (selected.identity === null) {
			signal?.throwIfAborted();
			await fs.mkdir(path.dirname(selected.target), { recursive: true });
			signal?.throwIfAborted();
			await fs.writeFile(selected.target, value, { flag: "wx" });
			return;
		}
		return this.withSelectedFile(operand, "write", "update", async (handle) => {
			signal?.throwIfAborted();
			const bytes = Buffer.from(value);
			await handle.writeFile(bytes);
			await handle.truncate(bytes.length);
		});
	}

	async createSelectedFile(
		operand: string,
		value: Uint8Array,
		mode: number,
		signal?: AbortSignal,
	): Promise<void> {
		const selected = this.checkSelected(operand, "write");
		if (selected.identity !== null)
			throw new SecurityError("Destination exists");
		signal?.throwIfAborted();
		await fs.mkdir(path.dirname(selected.target), { recursive: true });
		signal?.throwIfAborted();
		await fs.writeFile(selected.target, value, { flag: "wx", mode });
		await fs.chmod(selected.target, mode);
	}

	async deleteSelectedFile(
		operand: string,
		signal?: AbortSignal,
	): Promise<void> {
		const source = this.checkSelected(operand, "write", true);
		signal?.throwIfAborted();
		await fs.unlink(source.target);
	}

	async moveSelectedFile(
		operand: string,
		target: string,
		content: string,
		mode?: number,
		signal?: AbortSignal,
	): Promise<void> {
		const destination = this.checkSelected(target, "write", true);
		if (destination.identity !== null)
			throw new SecurityError("Move destination exists");
		const source = this.checkSelected(operand, "write", true);
		if (source.identity === null) {
			const error = new Error("File not found") as NodeJS.ErrnoException;
			error.code = "ENOENT";
			throw error;
		}
		signal?.throwIfAborted();
		await fs.mkdir(path.dirname(destination.target), { recursive: true });
		signal?.throwIfAborted();
		const flags =
			constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			(constants.O_NOFOLLOW ?? 0);
		const handle = await fs.open(destination.target, flags, mode ?? 0o666);
		let closed = false;
		try {
			await handle.writeFile(content, "utf8");
			await handle.close();
			closed = true;
			if (mode !== undefined) {
				await fs.chmod(destination.target, mode);
			}
			signal?.throwIfAborted();
			const currentSource = lstatSync(source.target, { bigint: true });
			if (
				!currentSource.isFile() ||
				fileIdentity(currentSource) !== source.identity
			)
				throw new SecurityError("File selection changed after approval");
			await fs.unlink(source.target);
		} catch (error) {
			if (!closed) {
				// Best-effort close before rollback unlink preserves the original write/abort error.
				await handle.close().catch(() => {});
			}
			// Best-effort rollback of the newly created destination preserves the original write/unlink/abort error.
			await fs.unlink(destination.target).catch(() => {});
			throw error;
		}
	}

	private writeProtection(target: string): readonly string[] {
		const { readOnlyPaths } = gitMetadataPaths(
			this.rootDir,
			path.dirname(target),
		);
		const projectConfig = workspaceConfigProtection(this.rootDir);
		return [
			...standaloneInstallPaths(),
			...readOnlyPaths,
			...this.readOnlyPaths,
			...projectConfig.readOnlyPaths,
		];
	}

	private assertWritableInstallationPath(target: string): void {
		if (
			standaloneInstallPaths().some((root) =>
				resourceContainsPath(root, target),
			)
		)
			throw new SecurityError("Path is read-only under the resource policy");
	}

	private resolveProtectedPath(
		resolved: string,
		access: "read" | "write",
	): string {
		const fullAccess = this.sandboxMode === "full-access";
		const protectedPaths = canonicalPolicyPaths(this.protectedPaths ?? []);
		const rejectProtected = (value: string) => {
			if (protectedPaths.some((entry) => resourceContainsPath(entry, value))) {
				throw new SecurityError("Path is protected by the resource policy");
			}
		};
		const rejectWrite = (value: string) => {
			if (access !== "write" || fullAccess) return;
			if (!isWithin(this.rootDir, value))
				throw new SecurityError("Write path escapes the workspace");
			if (
				(this.homeDotDirectory &&
					isHomeWriteReserved(this.homeDotDirectory, value)) ||
				isWorkspaceConfigName(this.rootDir, value) ||
				this.writeProtection(value).some((entry) =>
					resourceContainsPath(entry, value),
				)
			)
				throw new SecurityError("Path is read-only under the resource policy");
		};
		rejectProtected(resolved);
		rejectWrite(resolved);
		let probe = resolved;
		for (;;) {
			try {
				const actual = canonicalPath(probe);
				const target = path.resolve(actual, path.relative(probe, resolved));
				rejectProtected(target);
				if (target !== resolved) rejectWrite(target);
				if (probe === resolved) {
					const stat = lstatSync(target);
					if (!stat.isFile() && !stat.isDirectory())
						throw new SecurityError("Unsupported file type");
				}
				return target;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				const ancestor = path.dirname(probe);
				if (ancestor === probe) throw error;
				// A dangling symlink is an existing directory entry and must not be
				// treated as an ordinary missing filename.
				try {
					if (lstatSync(probe).isSymbolicLink())
						throw new SecurityError("Path contains a dangling symlink");
				} catch (entryError) {
					if ((entryError as NodeJS.ErrnoException).code !== "ENOENT")
						throw entryError;
				}
				probe = ancestor;
			}
		}
	}
}

export const createSandboxKey = (
	ctx: SandboxContext | (() => Promise<SandboxContext>),
): DependencyKey<SandboxContext> => ({
	id: "sandbox-context",
	create: typeof ctx === "function" ? ctx : () => ctx,
});

export const getSandboxContext = async (
	ctx: ToolContext,
	key: DependencyKey<SandboxContext>,
): Promise<SandboxContext> => ctx.resolve(key);
