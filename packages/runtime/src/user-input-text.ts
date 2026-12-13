import type { RunInput } from "@codelia/protocol";
import { z } from "zod";

const shellResultOpen = "<shell_result>\n";
const shellResultClose = "\n</shell_result>";
const shellResultFrame = z.object({
	id: z.string(),
	command_preview: z.string(),
});

/** Accept only leading frames in the wire format produced by the TUI. */
const stripTuiShellResults = (input: string): string | undefined => {
	let offset = 0;
	while (input.startsWith(shellResultOpen, offset)) {
		const start = offset + shellResultOpen.length;
		const end = input.indexOf("\n", start);
		if (end < 0 || !input.startsWith(shellResultClose, end)) return undefined;
		const payload = input.slice(start, end);
		if (/[<>\r]/u.test(payload)) return undefined;
		try {
			if (!shellResultFrame.safeParse(JSON.parse(payload)).success)
				return undefined;
		} catch {
			return undefined;
		}
		offset = end + shellResultClose.length;
		if (input.startsWith("\n\n", offset)) return input.slice(offset + 2);
		if (!input.startsWith(`\n${shellResultOpen}`, offset)) return undefined;
		offset++;
	}
	return input;
};

/** Extract the original text without resolving image or file attachments. */
export const userInputText = (
	input: RunInput,
	options: { tuiShellPrefix?: boolean } = {},
): string | undefined => {
	const raw =
		input.type === "text"
			? input.text
			: input.parts
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("\n");
	return options.tuiShellPrefix ? stripTuiShellResults(raw) : raw;
};
