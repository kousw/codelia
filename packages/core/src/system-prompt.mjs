// Keep the Bun import attribute usable from TS consumers targeting ES2022.
import systemPrompt from "../prompts/system.md" with { type: "text" };

export default systemPrompt;
