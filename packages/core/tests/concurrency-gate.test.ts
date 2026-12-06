import { describe, expect, test } from "bun:test";
import { ConcurrencyGate } from "../src/agent/concurrency-gate";

describe("ConcurrencyGate", () => {
	test("enforces overall and per-group caps while letting other groups proceed", () => {
		const gate = new ConcurrencyGate(3, new Map([["shell", 1]]));
		const ac = new AbortController();
		const acquired: number[] = [];

		gate.schedule(
			0,
			"shell",
			ac.signal,
			() => acquired.push(0),
			() => {},
		);
		gate.schedule(
			1,
			"shell",
			ac.signal,
			() => acquired.push(1),
			() => {},
		);
		gate.schedule(
			2,
			undefined,
			ac.signal,
			() => acquired.push(2),
			() => {},
		);
		gate.schedule(
			3,
			undefined,
			ac.signal,
			() => acquired.push(3),
			() => {},
		);
		gate.schedule(
			4,
			undefined,
			ac.signal,
			() => acquired.push(4),
			() => {},
		);

		// 0 (shell) + 2, 3 (no group) run; 1 waits on shell cap, 4 waits on overall cap.
		expect(acquired).toEqual([0, 2, 3]);

		gate.release(undefined); // frees overall slot, shell still at cap 1 -> 4 runs
		expect(acquired).toEqual([0, 2, 3, 4]);

		gate.release("shell"); // frees shell slot -> 1 runs
		expect(acquired).toEqual([0, 2, 3, 4, 1]);
	});

	test("cancels queued waiters on signal abort and ignores redundant release calls", () => {
		const gate = new ConcurrencyGate(1);
		const ac0 = new AbortController();
		const ac1 = new AbortController();
		const events: string[] = [];

		gate.schedule(
			0,
			undefined,
			ac0.signal,
			() => events.push("acq:0"),
			() => events.push("cancel:0"),
		);
		gate.schedule(
			1,
			undefined,
			ac1.signal,
			() => events.push("acq:1"),
			() => events.push("cancel:1"),
		);
		expect(events).toEqual(["acq:0"]);

		ac1.abort();
		expect(events).toEqual(["acq:0", "cancel:1"]);

		gate.release();
		gate.release(); // redundant release must not go negative
		const ac2 = new AbortController();
		gate.schedule(
			2,
			undefined,
			ac2.signal,
			() => events.push("acq:2"),
			() => events.push("cancel:2"),
		);
		expect(events).toEqual(["acq:0", "cancel:1", "acq:2"]);
	});

	test("cancelAfter cancels queued waiters with index > stopIndex without affecting earlier ones", () => {
		const gate = new ConcurrencyGate(1);
		const ac = new AbortController();
		const events: string[] = [];

		gate.schedule(
			0,
			undefined,
			ac.signal,
			() => events.push("acq:0"),
			() => {},
		);
		gate.schedule(
			1,
			undefined,
			ac.signal,
			() => events.push("acq:1"),
			() => events.push("cancel:1"),
		);
		gate.schedule(
			2,
			undefined,
			ac.signal,
			() => events.push("acq:2"),
			() => events.push("cancel:2"),
		);

		gate.cancelAfter(1);
		expect(events).toEqual(["acq:0", "cancel:2"]);

		gate.release();
		expect(events).toEqual(["acq:0", "cancel:2", "acq:1"]);
	});
});
