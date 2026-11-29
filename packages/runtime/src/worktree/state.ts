import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StoragePaths } from "@codelia/core";
import { getProcessIdentity } from "@codelia/storage";
import { z } from "zod";
import { isCommitSha, WorktreeError } from "./git";

const pidSchema = z.number().int().positive().max(0x7fffffff);
const ownerSchema = z.strictObject({
	pid: pidSchema,
	pidIdentity: z.string().optional(),
});

const metadataSchema = z.strictObject({
	version: z.literal(1),
	worktreePath: z.string().refine(path.isAbsolute),
	baseSha: z.string().refine(isCommitSha),
	createdBranch: z
		.string()
		.regex(/^codelia\/[a-zA-Z0-9_-]+-[a-f0-9]{16}$/)
		.nullable(),
	pid: pidSchema.nullable(),
	pidIdentity: z.string().optional(),
	owners: z.array(ownerSchema).optional(),
	provisioning: z.boolean().optional(),
	subagentLease: z.literal(true).optional(),
	removalPending: z.literal(true).optional(),
});

export type WorktreeMetadata = z.infer<typeof metadataSchema>;

const missing = (error: unknown) =>
	(error as NodeJS.ErrnoException).code === "ENOENT";

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

const maxMutationLockAgeMs = 30_000;
export const worktreePidIdentity = (pid: number) =>
	getProcessIdentity(pid, { canonicalEnvironment: true });

type WorktreeOwner = z.infer<typeof ownerSchema>;

export function worktreeOwners(
	entry: WorktreeMetadata,
): readonly WorktreeOwner[] {
	return (
		entry.owners ??
		(entry.pid === null
			? []
			: [{ pid: entry.pid, pidIdentity: entry.pidIdentity }])
	);
}

async function ownerIsLive({
	pid,
	pidIdentity,
}: WorktreeOwner): Promise<boolean> {
	if (!isPidAlive(pid)) return false;
	if (!pidIdentity) return true;
	const identity = await worktreePidIdentity(pid);
	// An unavailable identity cannot establish PID reuse.
	return identity === null ? isPidAlive(pid) : identity === pidIdentity;
}

export async function liveWorktreeOwners(
	entry: WorktreeMetadata,
): Promise<WorktreeOwner[]> {
	const owners = worktreeOwners(entry);
	const live = await Promise.all(owners.map(ownerIsLive));
	return owners.filter((_, index) => live[index]);
}

export function withWorktreeOwners(
	entry: WorktreeMetadata,
	owners: WorktreeOwner[],
): WorktreeMetadata {
	return {
		...entry,
		owners,
		pid: owners[0]?.pid ?? null,
		pidIdentity: owners[0]?.pidIdentity,
	};
}

let selfIdentity: Promise<string | null> | undefined;

export class WorktreeState {
	private readonly directory: string;

	constructor(storage: StoragePaths) {
		this.directory = path.join(storage.root, "worktree-state");
	}

	private file(worktreePath: string): string {
		return path.join(
			this.directory,
			`${createHash("sha256").update(worktreePath).digest("hex")}.json`,
		);
	}

	private async checkDirectory(create: boolean): Promise<boolean> {
		if (create)
			await fs.mkdir(this.directory, { mode: 0o700, recursive: true });
		const info = await fs.lstat(this.directory).catch((error: unknown) => {
			if (!missing(error)) throw error;
			return undefined;
		});
		if (!info) return false;
		const uid = process.geteuid?.();
		if (
			!info.isDirectory() ||
			(uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
		) {
			throw new WorktreeError("unsafe_worktree_state");
		}
		return true;
	}

	private async readFile(file: string): Promise<WorktreeMetadata | undefined> {
		try {
			const info = await fs.lstat(file);
			const uid = process.geteuid?.();
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				info.size > 16 * 1024 ||
				(uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
			)
				throw new WorktreeError("unsafe_worktree_state");
			const entry = metadataSchema.parse(
				JSON.parse(await fs.readFile(file, "utf8")),
			);
			if (
				this.file(entry.worktreePath) !== file ||
				(entry.createdBranch &&
					entry.createdBranch !==
						`codelia/${path.basename(entry.worktreePath)}`)
			)
				throw new WorktreeError("invalid_worktree_state");
			return entry;
		} catch (error) {
			if (!missing(error)) throw error;
			return undefined;
		}
	}

	async read(worktreePath: string): Promise<WorktreeMetadata | undefined> {
		if (!(await this.checkDirectory(false))) return undefined;
		return this.readFile(this.file(worktreePath));
	}

	async list(): Promise<WorktreeMetadata[]> {
		if (!(await this.checkDirectory(false))) return [];
		const files = (await fs.readdir(this.directory)).filter((file) =>
			/^[a-f0-9]{64}\.json$/.test(file),
		);
		const entries = await Promise.all(
			files.map((file) => this.readFile(path.join(this.directory, file))),
		);
		return entries.filter((entry) => entry !== undefined);
	}

	async write(entry: WorktreeMetadata): Promise<void> {
		const safe = metadataSchema.parse(entry);
		await this.checkDirectory(true);
		const file = this.file(safe.worktreePath);
		const temp = `${file}.${randomUUID()}.tmp`;
		try {
			await fs.writeFile(temp, `${JSON.stringify(safe)}\n`, {
				flag: "wx",
				mode: 0o600,
				flush: true,
			});
			await fs.chmod(temp, 0o600);
			await fs.rename(temp, file);
		} catch (error) {
			// Keep the original publish error if temporary cleanup also fails.
			await fs.unlink(temp).catch(() => undefined);
			throw error;
		}
	}

	async delete(worktreePath: string): Promise<void> {
		await fs.unlink(this.file(worktreePath)).catch((error: unknown) => {
			if (!missing(error)) throw error;
		});
	}

	/** This lock covers only short state updates and filesystem reservations. */
	withLock<T>(action: () => Promise<T>): Promise<T> {
		return this.lock("mutation.lock", action, maxMutationLockAgeMs);
	}

	/** Keep lifecycle operations on one checkout from racing without blocking other checkouts. */
	withCheckoutLock<T>(
		worktreePath: string,
		action: () => Promise<T>,
	): Promise<T> {
		return this.lock(`${path.basename(this.file(worktreePath))}.lock`, action);
	}

	/** Serialize mutating Git ref/worktree commands against one repository's commonDir. */
	withRepoLock<T>(commonDir: string, action: () => Promise<T>): Promise<T> {
		const hash = createHash("sha256").update(commonDir).digest("hex");
		return this.lock(`repo-${hash}.lock`, action, maxMutationLockAgeMs);
	}

	private async lock<T>(
		name: string,
		action: () => Promise<T>,
		maxAgeMs?: number,
	): Promise<T> {
		await this.checkDirectory(true);
		const lock = path.join(this.directory, name);
		const owner = `${process.pid}-${randomUUID()}`;
		const staging = path.join(this.directory, owner);
		await fs.mkdir(staging, { mode: 0o700 });
		try {
			selfIdentity ??= worktreePidIdentity(process.pid);
			const identity = await selfIdentity;
			await fs.writeFile(
				path.join(staging, owner),
				JSON.stringify({ createdAt: Date.now(), identity }),
				{ mode: 0o600, flag: "wx" },
			);
			const deadline = Date.now() + 5000;
			for (;;) {
				try {
					await fs.rename(staging, lock);
					break;
				} catch (error) {
					if (
						!["EEXIST", "ENOTEMPTY", "EPERM"].includes(
							(error as NodeJS.ErrnoException).code ?? "",
						)
					)
						throw error;
					await this.clearDeadLock(lock, maxAgeMs);
					if (Date.now() >= deadline)
						throw new WorktreeError("worktree_state_busy");
					await delay(25);
				}
			}
			try {
				return await action();
			} finally {
				await this.releaseLock(lock, owner);
			}
		} finally {
			// A successful rename consumed staging. Cleanup must preserve an earlier error.
			await fs
				.rm(staging, { recursive: true, force: true })
				.catch(() => undefined);
		}
	}

	private async clearDeadLock(lock: string, maxAgeMs?: number): Promise<void> {
		const owners = await fs.readdir(lock).catch((error: unknown) => {
			if (!missing(error)) throw error;
			return [];
		});
		if (owners.length !== 1) return;
		const [owner] = owners;
		const pidText = /^([1-9][0-9]{0,9})-[a-f0-9-]{36}$/.exec(owner)?.[1];
		if (!pidText) return;
		const pid = Number(pidText);
		if (pid > 0x7fffffff) return;
		if (!isPidAlive(pid)) {
			await this.releaseLock(lock, owner);
			return;
		}
		const marker = path.join(lock, owner);
		try {
			const info = await fs.lstat(marker);
			if (!info.isFile() || info.size > 1024) return;
			const payload = (await fs.readFile(marker, "utf8")).trim();
			const record = payload ? JSON.parse(payload) : undefined;
			const createdAt =
				typeof record?.createdAt === "number" ? record.createdAt : info.mtimeMs;
			const expired =
				maxAgeMs !== undefined && Date.now() - createdAt > maxAgeMs;
			const identity =
				typeof record?.identity === "string"
					? await worktreePidIdentity(pid)
					: null;
			if (expired || (identity && identity !== record.identity))
				await this.releaseLock(lock, owner);
		} catch (error) {
			if (!missing(error) && !(error instanceof SyntaxError)) throw error;
		}
	}

	private async releaseLock(lock: string, owner: string): Promise<void> {
		try {
			// An owner name never repeats, so a stale reaper cannot unlink a newer owner.
			await fs.unlink(path.join(lock, owner));
			await fs.rmdir(lock);
		} catch (error) {
			// Another runtime can remove the dead owner or replace the resulting empty lock.
			if (
				!missing(error) &&
				(error as NodeJS.ErrnoException).code !== "ENOTEMPTY"
			)
				throw error;
		}
	}
}
