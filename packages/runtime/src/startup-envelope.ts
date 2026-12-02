import type { Readable } from "node:stream";
import { SandboxModeSchema } from "@codelia/shared-types";
import { z } from "zod";
import { observeRpcInputErrors } from "./rpc/input";

const MAX_STARTUP_BYTES = 64 * 1024;

const StartupEnvelopeSchema = z.strictObject({
	type: z.literal("runtime.startup"),
	cwd: z
		.string()
		.refine((value) => value.trim().length > 0 && !value.includes("\0")),
	sandbox_mode: SandboxModeSchema.optional(),
});

export type RuntimeStartupEnvelope = z.infer<typeof StartupEnvelopeSchema>;

/** Read the first LF-terminated JSON record, leaving later RPC bytes untouched. */
export function readStartupEnvelopeFromStream(
	input: Readable,
): Promise<RuntimeStartupEnvelope> {
	observeRpcInputErrors(input);
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let length = 0;
		const detach = () => {
			input.off("readable", read);
			input.off("end", end);
			input.off("close", end);
			input.off("error", error);
		};
		const fail = (message: string) => {
			detach();
			reject(new Error(message));
		};
		const end = () =>
			fail("Expected a newline-terminated runtime startup envelope");
		const error = () => fail("Could not read runtime startup envelope");
		const read = () => {
			for (
				let chunk: unknown = input.read();
				chunk !== null;
				chunk = input.read()
			) {
				if (!Buffer.isBuffer(chunk) && typeof chunk !== "string") {
					error();
					return;
				}
				const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
				const index = bytes.indexOf(0x0a);
				const lineBytes = index < 0 ? bytes : bytes.subarray(0, index);
				length += lineBytes.length;
				if (length > MAX_STARTUP_BYTES) {
					fail("Runtime startup envelope exceeds 64 KiB");
					return;
				}
				chunks.push(lineBytes);
				if (index < 0) continue;
				try {
					const line = new TextDecoder("utf-8", {
						fatal: true,
						ignoreBOM: true,
					}).decode(Buffer.concat(chunks, length));
					const parsed = StartupEnvelopeSchema.parse(JSON.parse(line));
					detach();
					const remainder = bytes.subarray(index + 1);
					if (remainder.length) input.unshift(remainder);
					resolve(parsed);
				} catch {
					fail("Invalid runtime startup envelope");
				}
				return;
			}
		};

		if (input.readableEnded || input.destroyed) {
			end();
			return;
		}
		input.on("readable", read);
		input.once("end", end);
		input.once("close", end);
		input.once("error", error);
	});
}
