import { isIPv6 } from "node:net";
import { TUI_VALUE_FLAGS } from "../basic-options";

export type RemoteLaunch = { host: string; cwd: string; command?: string };

const invalidHost = "Invalid --ssh host. Use host, user@host, or [IPv6].";

const isHostComponent = (value: string): boolean =>
	value.length > 0 && !value.startsWith("-") && !/[^A-Za-z0-9_.-]/.test(value);

const remoteTarget = (host: string, cwd = "."): RemoteLaunch => {
	if (!cwd.trim() || /\p{Cc}/u.test(cwd)) {
		throw new Error("Invalid --ssh working directory.");
	}
	return { host, cwd };
};

export const parseRemoteTarget = (value: string): RemoteLaunch => {
	const bracket = /^(?:([^@:[\]]+)@)?\[([^\]]+)\](?::(.*))?$/su.exec(value);
	if (bracket) {
		const [, user, address, cwd] = bracket;
		if (
			address.includes("%") ||
			!isIPv6(address) ||
			(user && !isHostComponent(user))
		) {
			throw new Error(invalidHost);
		}
		return remoteTarget(user ? `${user}@${address}` : address, cwd);
	}
	const hostAndPrefix = value.split("/", 1)[0];
	if (hostAndPrefix.indexOf(":") !== hostAndPrefix.lastIndexOf(":")) {
		throw new Error(
			"Wrap IPv6 addresses in brackets, for example --ssh [2001:db8::1].",
		);
	}
	const separator = value.indexOf(":");
	const host = separator < 0 ? value : value.slice(0, separator);
	const components = host.split("@");
	if (components.length > 2 || !components.every(isHostComponent)) {
		throw new Error(invalidHost);
	}
	return remoteTarget(
		host,
		separator < 0 ? undefined : value.slice(separator + 1),
	);
};

export function parseRemoteLaunchArgs(args: readonly string[]): {
	remote?: RemoteLaunch;
	forwardedArgs: string[];
} {
	const forwardedArgs: string[] = [];
	let remote: RemoteLaunch | undefined;
	let command: string | undefined;
	let incompatible = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") {
			const trailing = args.slice(index);
			for (let t = 1; t < trailing.length; t++) {
				const token = trailing[t];
				const separator = token.indexOf("=");
				const flag = separator < 0 ? token : token.slice(0, separator);
				if (flag === "--ssh" || flag === "--ssh-remote-cmd") {
					throw new Error(`Place ${flag} before --.`);
				}
				if (
					separator < 0 &&
					(TUI_VALUE_FLAGS.has(token) ||
						["-p", "--prompt", "--internal-launch-context"].includes(token))
				) {
					t++;
				}
			}
			forwardedArgs.push(...trailing);
			break;
		}
		const separator = arg.indexOf("=");
		const flag = separator < 0 ? arg : arg.slice(0, separator);
		if (flag === "--ssh" || flag === "--ssh-remote-cmd") {
			const value = separator < 0 ? args[++index] : arg.slice(separator + 1);
			if (!value?.trim() || value === "--" || value.includes("\0")) {
				throw new Error(`${flag} requires a non-empty value without NUL.`);
			}
			if (flag === "--ssh") {
				if (remote) throw new Error("Specify --ssh only once.");
				remote = parseRemoteTarget(value);
			} else {
				if (command !== undefined)
					throw new Error("Specify --ssh-remote-cmd only once.");
				command = value;
			}
			continue;
		}
		forwardedArgs.push(arg);
		incompatible ||= ["-w", "--worktree", "-p", "--prompt"].includes(flag);
		if (
			separator < 0 &&
			(TUI_VALUE_FLAGS.has(arg) ||
				["-p", "--prompt", "--base", "--internal-launch-context"].includes(
					arg,
				)) &&
			index + 1 < args.length
		) {
			forwardedArgs.push(args[++index]);
		}
	}
	if (command !== undefined && !remote) {
		throw new Error("--ssh-remote-cmd requires --ssh.");
	}
	if (remote && incompatible) {
		throw new Error(
			"--ssh cannot be combined with -w/--worktree or -p/--prompt.",
		);
	}
	if (remote && command !== undefined) remote.command = command;
	return { remote, forwardedArgs };
}
