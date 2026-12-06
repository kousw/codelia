import assert from "node:assert/strict";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, updateConfigValue } from "@codelia/config-loader";
import {
	authLockPathFor,
	openSqlite,
	ProjectsPolicyStore,
	resolveStoragePaths,
	SessionStateStoreImpl,
	withAuthStoreLock,
} from "@codelia/storage";
import { mutateUpdateState, readUpdateState } from "../../src/update/state";

const [operation, root, id] = process.argv.slice(2);
const paths = resolveStoragePaths({ rootOverride: path.join(root, "data") });
const stateDb = path.join(paths.sessionsDir, "state.db");
const walCrashDb = path.join(root, "wal-crash.db");
const workspace = path.join(root, "workspace");
const update = path.join(paths.cacheDir, "update", "state.json");

const configUpdates = [
	[["auth", "storage"], "file"],
	[["update", "mode"], "off"],
	[["update", "channel"], "next"],
	[["tui", "theme"], "ocean"],
] as const;

switch (operation) {
	case "session-write":
	case "session-crash": {
		const store = new SessionStateStoreImpl({ paths });
		const updatedAt = new Date(0).toISOString();
		await store.save({
			schema_version: 1,
			session_id: id,
			run_id: `run-${id}`,
			updated_at: updatedAt,
			messages: [{ role: "user", content: id }],
		});
		await store.recordSessionRun({
			session_id: id,
			run_id: `run-${id}`,
			rel_path: `${id}.jsonl`,
			started_at: updatedAt,
		});
		if (operation === "session-crash") {
			console.log("committed");
			await Bun.stdin.text();
		}
		break;
	}
	case "session-read": {
		const store = new SessionStateStoreImpl({ paths });
		assert.deepEqual((await store.load(id))?.messages, [
			{ role: "user", content: id },
		]);
		assert.deepEqual(
			(await store.listSessionRuns(id)).map(({ run_id, rel_path }) => [
				run_id,
				rel_path,
			]),
			[[`run-${id}`, `${id}.jsonl`]],
		);
		break;
	}
	case "session-snapshot": {
		const db = await openSqlite(stateDb);
		try {
			assert.equal(
				db.get<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode,
				"wal",
			);
			db.exec("BEGIN");
			const count = () =>
				db.get<{ count: number }>("SELECT count(*) AS count FROM session_runs")
					?.count;
			assert.equal(count(), 1);
			console.log("snapshot");
			await Bun.stdin.text();
			assert.equal(
				count(),
				1,
				"reader must keep the original snapshot during commits",
			);
			db.exec("COMMIT");
			assert.equal(
				count(),
				Number(id),
				"reader must see committed runs after ending the snapshot",
			);
			assert.equal(
				db.get<{ integrity_check: string }>("PRAGMA integrity_check")
					?.integrity_check,
				"ok",
			);
		} finally {
			db.close();
		}
		break;
	}
	case "wal-crash": {
		const db = await openSqlite(walCrashDb);
		try {
			assert.equal(
				db.get<{ journal_mode: string }>("PRAGMA journal_mode=WAL")
					?.journal_mode,
				"wal",
			);
			db.exec(
				"PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=1; PRAGMA cache_spill=1",
			);
			db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, payload BLOB)");
			db.exec("BEGIN IMMEDIATE; INSERT INTO entries (id) VALUES (1); COMMIT");
			console.log((await stat(`${walCrashDb}-wal`)).size);
			// A large row and a one-page cache force uncommitted pages into the WAL.
			db.exec(
				"BEGIN IMMEDIATE; INSERT INTO entries VALUES (2, zeroblob(262144))",
			);
			console.log("uncommitted");
			await Bun.stdin.text();
			throw new Error(
				"Expected the WAL writer to be killed with its transaction open",
			);
		} finally {
			db.close();
		}
	}
	case "wal-recover": {
		const db = await openSqlite(walCrashDb);
		try {
			assert.deepEqual(db.all("PRAGMA integrity_check"), [
				{ integrity_check: "ok" },
			]);
			assert.deepEqual(db.all("SELECT id FROM entries ORDER BY id"), [
				{ id: 1 },
			]);
		} finally {
			db.close();
		}
		break;
	}
	case "auth": {
		const guard = path.join(root, "auth-critical-section");
		const log = path.join(root, "auth-updates.json");
		await withAuthStoreLock(authLockPathFor(paths.credentialsDir), async () => {
			await writeFile(guard, id, { flag: "wx" });
			try {
				const entries: string[] = JSON.parse(await readFile(log, "utf8"));
				await delay(40);
				await writeFile(log, JSON.stringify([...entries, id]));
			} finally {
				await unlink(guard);
			}
		});
		break;
	}
	case "project": {
		const store = new ProjectsPolicyStore(paths);
		assert.equal(
			await store.updateRememberedTool(workspace, `smoke_${id}`, true, () =>
				Bun.sleepSync(25),
			),
			true,
		);
		break;
	}
	case "project-read": {
		const store = new ProjectsPolicyStore(paths);
		const policy = (await store.load())?.projects?.[workspace];
		assert.deepEqual(
			policy?.remembered_tool_allows?.map(({ tool }) => tool).sort(),
			Array.from({ length: Number(id) }, (_, index) => `smoke_${index}`),
		);
		break;
	}
	case "config-hold": {
		await mkdir(paths.configDir, { recursive: true });
		const db = await openSqlite(`${paths.configFile}.lock.sqlite`);
		try {
			db.exec("BEGIN IMMEDIATE");
			console.log("locked");
			await Bun.stdin.text();
			db.exec("ROLLBACK");
		} finally {
			db.close();
		}
		break;
	}
	case "config": {
		const [key, value] = configUpdates[Number(id)];
		console.log("updating");
		assert.equal(await updateConfigValue(paths.configFile, key, value), true);
		break;
	}
	case "config-read": {
		const config = await loadConfig(paths.configFile);
		assert.equal(config?.auth?.storage, "file");
		assert.deepEqual(config?.update, { mode: "off", channel: "next" });
		assert.equal(config?.tui?.theme, "ocean");
		break;
	}
	case "update":
		await mutateUpdateState(update, (previous) => {
			Bun.sleepSync(25);
			return {
				...previous,
				last_check_at: new Date(
					Date.parse(previous.last_check_at ?? new Date(0).toISOString()) + 1,
				).toISOString(),
			};
		});
		break;
	case "update-read":
		assert.deepEqual(await readUpdateState(update), {
			version: 1,
			last_check_at: new Date(Number(id)).toISOString(),
		});
		break;
	case "init":
		await mkdir(workspace);
		await writeFile(path.join(root, "auth-updates.json"), "[]");
		break;
	default:
		throw new Error(`Unknown SQLite fixture operation: ${operation}`);
}
