import {
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWithin } from "../../utils/paths";
import { mxcLifecycle } from "../mxc-launcher";
import {
	type ProtectedShellBackend,
	runtimeProtectedCredentialPaths,
	type ShellProtection,
	selectProtectedShellBackend,
	supportsProtectedShell,
} from "../shell-backend";
import {
	collectBoundedChildOutput,
	defaultShellProbeRunner,
	type ShellProbeRunner,
} from "./dumper";
import { resolveConfinedEnvironment } from "./env-filter";
import { registerLaunchEnvironment } from "./launch-env-store";
import { type DryRunTester, defaultDryRunTester } from "./sanitizer";
import { cleanShellOptions } from "./system-shell";

const resolveSafeProbeRoot = (): string => {
	const home = os.homedir();
	if (home && existsSync(home)) {
		try {
			return realpathSync(home);
		} catch {
			// Fall through to tmpdir if home cannot be canonicalized.
		}
	}
	return realpathSync(os.tmpdir());
};

/**
 * True when the workspace contains the user's home directory, in which case
 * even an explicit `probe: "user"` opt-in must stay confined.
 */
export const workspaceContainsHome = (
	workspaceRoot?: string,
	home = os.homedir(),
): boolean => {
	if (!workspaceRoot || !home) return false;
	try {
		return isWithin(realpathSync(workspaceRoot), realpathSync(home));
	} catch {
		return isWithin(path.resolve(workspaceRoot), path.resolve(home));
	}
};

type ConfinedProbeContext = Readonly<{
	backend: ProtectedShellBackend;
	baseProtection: ShellProtection;
}>;

const buildConfinedProbeContext = ({
	backend,
	extraProtectedPaths = [],
}: {
	backend?: ProtectedShellBackend;
	extraProtectedPaths?: readonly string[];
}): { context?: ConfinedProbeContext; reason?: string } => {
	const selected =
		backend ??
		selectProtectedShellBackend({
			allowStandard: true,
			macBackend:
				process.env.CODELIA_MAC_SHELL_BACKEND === "mxc" ? "mxc" : "seatbelt",
			linuxBackend:
				process.env.CODELIA_LINUX_SHELL_BACKEND === "gvisor" ? "gvisor" : "mxc",
		});
	if (!selected) {
		return { reason: "no confined sandbox backend available on this host" };
	}

	const probeRoot = resolveSafeProbeRoot();
	let protectedPaths: string[];
	try {
		protectedPaths = [
			...new Set([
				...runtimeProtectedCredentialPaths(undefined, {
					prepare: false,
				}).filter((entry) => existsSync(entry)),
				...extraProtectedPaths.filter((entry) => existsSync(entry)),
			]),
		];
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			reason: `failed to resolve protected paths for confined probe: ${message}`,
		};
	}

	const baseProtection: ShellProtection = Object.freeze({
		profile: "investigation",
		root: probeRoot,
		cwd: probeRoot,
		writeRoots: Object.freeze([]),
		protectedPaths: Object.freeze(protectedPaths),
		stdin: "closed",
		binPaths: Object.freeze(["/usr/bin", "/bin"]),
	});

	if (!supportsProtectedShell(selected, baseProtection)) {
		return {
			reason: "confined sandbox backend declined readonly probe protection",
		};
	}

	return {
		context: Object.freeze({ backend: selected, baseProtection }),
	};
};

const terminateProbeChild = (
	child: ReturnType<ProtectedShellBackend["launch"]>,
): void => {
	const lifecycle = mxcLifecycle(child);
	if (lifecycle) {
		lifecycle.revoke();
		return;
	}
	if (child.pid !== undefined) {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {
				// Child already exited.
			}
		}
	}
};

const runConfinedProcess = (
	ctx: ConfinedProbeContext,
	{
		executable,
		args,
		cwd,
		env,
		timeoutMs,
		maxBytes,
	}: Parameters<ShellProbeRunner>[0],
): ReturnType<ShellProbeRunner> => {
	const resolvedEnv = resolveConfinedEnvironment(env, {
		inherit: "core",
		allow: ["CODELIA_SHELL_SNAPSHOT"],
		set: { CODELIA_SHELL_SNAPSHOT: "1", TERM: "dumb" },
	});
	const launchEnvId = registerLaunchEnvironment(resolvedEnv);
	const protection: ShellProtection = Object.freeze({
		...ctx.baseProtection,
		cwd: existsSync(cwd) ? realpathSync(cwd) : ctx.baseProtection.root,
		envDigest: resolvedEnv.digest,
		launchEnvId,
	});

	let child: ReturnType<ProtectedShellBackend["launch"]>;
	try {
		child = ctx.backend.launch(
			Object.freeze({
				kind: "argv",
				executable,
				args: Object.freeze([...args]),
			}),
			protection,
		);
	} catch {
		return Promise.resolve({
			status: null,
			stdout: Buffer.alloc(0),
			timedOut: false,
			truncated: false,
		});
	}

	const lifecycle = mxcLifecycle(child);
	return collectBoundedChildOutput(child, {
		timeoutMs,
		maxBytes,
		onTimeout: () => terminateProbeChild(child),
		resolveExitCode: lifecycle
			? async (code) => ((await lifecycle.completed) === "clean" ? code : null)
			: undefined,
	});
};

/**
 * Create a confined readonly dry-run tester using the exact same sandbox
 * backend and `protected_paths` as the startup probe so untrusted snapshot
 * definitions are never sourced directly on the host.
 */
const createConfinedDryRunTester =
	(ctx: ConfinedProbeContext): DryRunTester =>
	async (shellExecutable, dialect, script) => {
		const dir = realpathSync(
			mkdtempSync(path.join(os.tmpdir(), "codelia-snap-check-")),
		);
		try {
			const file = path.join(dir, "snap.sh");
			writeFileSync(file, script, { flag: "wx", mode: 0o600 });
			const options = cleanShellOptions(dialect);
			const result = await runConfinedProcess(ctx, {
				executable: shellExecutable,
				args: [...options, '. "$1" && true', "_", file],
				cwd: dir,
				env: { PATH: "/usr/bin:/bin" },
				timeoutMs: 2_000,
				maxBytes: 16 * 1024,
			});
			return !result.timedOut && result.status === 0;
		} catch {
			return false;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

export const selectProbeExecution = ({
	probe,
	workspaceRoot,
	extraProtectedPaths,
	explicitRunner,
	explicitDryRun,
	backend,
}: {
	probe: "confined" | "user";
	workspaceRoot?: string;
	extraProtectedPaths?: readonly string[];
	explicitRunner?: ShellProbeRunner;
	explicitDryRun?: DryRunTester;
	backend?: ProtectedShellBackend;
}): {
	runner?: ShellProbeRunner;
	dryRun?: DryRunTester;
	effectiveProbe: "confined" | "user";
	reason?: string;
} => {
	const mustConfine = probe !== "user" || workspaceContainsHome(workspaceRoot);
	if (explicitRunner) {
		if (!mustConfine) {
			return {
				runner: explicitRunner,
				dryRun: explicitDryRun ?? defaultDryRunTester,
				effectiveProbe: "user",
			};
		}
		if (explicitDryRun) {
			return {
				runner: explicitRunner,
				dryRun: explicitDryRun,
				effectiveProbe: "confined",
			};
		}
		const { context } = buildConfinedProbeContext({
			backend,
			extraProtectedPaths,
		});
		return {
			runner: explicitRunner,
			dryRun: context ? createConfinedDryRunTester(context) : undefined,
			effectiveProbe: "confined",
		};
	}
	if (!mustConfine) {
		return {
			runner: defaultShellProbeRunner,
			dryRun: explicitDryRun ?? defaultDryRunTester,
			effectiveProbe: "user",
		};
	}
	const { context, reason } = buildConfinedProbeContext({
		backend,
		extraProtectedPaths,
	});
	if (!context) {
		return {
			runner: undefined,
			dryRun: undefined,
			effectiveProbe: "confined",
			reason:
				reason ??
				"confined probe backend unavailable; refusing unconfined probe",
		};
	}
	return {
		runner: (options) => runConfinedProcess(context, options),
		dryRun: explicitDryRun ?? createConfinedDryRunTester(context),
		effectiveProbe: "confined",
	};
};
