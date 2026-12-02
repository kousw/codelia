import type { Readable } from "node:stream";
import { log } from "../logger";

const logInputError = (error: Error): void => {
	log(`RPC input stream failed: ${error.message}`);
};

// Keep a passive listener across startup handoff and after RPC input detaches.
// It holds no runtime state and is shared by successive readers of the stream.
export function observeRpcInputErrors(input: Readable): void {
	if (!input.listeners("error").includes(logInputError))
		input.on("error", logInputError);
}

export function attachRpcInput(
	input: Readable,
	processMessage: (message: unknown) => void,
	onEnd: (reason: string) => void,
): () => void {
	observeRpcInputErrors(input);
	let buffer = "";
	const onData = (chunk: string) => {
		buffer += chunk;
		for (
			let index = buffer.indexOf("\n");
			index >= 0;
			index = buffer.indexOf("\n")
		) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (!line) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				log("invalid JSON-RPC input");
				continue;
			}
			try {
				processMessage(message);
			} catch (error) {
				log(`JSON-RPC input handler failed: ${String(error)}`);
			}
		}
	};
	const stop = () => {
		input.off("data", onData);
		input.off("end", end);
		input.off("close", close);
		input.off("error", error);
		input.pause();
		buffer = "";
	};
	const finish = (reason: string) => {
		stop();
		onEnd(reason);
	};
	const end = () => finish("stdin.end");
	const close = () => finish("stdin.close");
	const error = () => finish("stdin.error");

	if (input.readableEnded || input.destroyed) {
		end();
	} else {
		input.setEncoding("utf8");
		input.once("end", end);
		input.once("close", close);
		input.once("error", error);
		input.on("data", onData);
		input.resume();
	}
	return stop;
}
