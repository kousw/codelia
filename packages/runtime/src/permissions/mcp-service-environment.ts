import { resolveSandboxHelper } from "../sandbox/helper-binary";
import type { ShellInvocation } from "./shell-analysis";
import type { ShellProtection } from "./shell-backend";

const maxEnvironmentBytes = 32 * 1024;

export function prepareMcpServiceEnvironment(
	invocation: ShellInvocation,
	environment: Readonly<Record<string, string>>,
	protection: ShellProtection,
) {
	if (invocation.kind !== "argv")
		throw new Error("MCP service environment requires direct execution");
	const names = Object.keys(environment).sort();
	if (
		names.some(
			(name) =>
				!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ||
				typeof environment[name] !== "string" ||
				environment[name].includes("\0"),
		)
	)
		throw new Error("Invalid MCP service environment");
	const frame = `${JSON.stringify(environment)}\n`;
	if (Buffer.byteLength(frame) > maxEnvironmentBytes)
		throw new Error("MCP service environment is too large");
	// Keep environment values in the private stdin frame.
	const helper = resolveSandboxHelper(protection);
	if (!helper) throw new Error("sandbox_mcp_service_environment_unavailable");
	return {
		helper,
		frame,
		names,
		invocation: Object.freeze({
			kind: "argv",
			executable: helper.file,
			args: Object.freeze([
				"mcp-env",
				"--",
				invocation.executable,
				...invocation.args,
			]),
		}) satisfies ShellInvocation,
	};
}
