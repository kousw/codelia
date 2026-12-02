import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Opt-in real OpenSSH + Docker Linux remote integration tests for Stage 1.
 *
 * Run with:
 *   INTEGRATION=1 CODELIA_TEST_SSH_DOCKER=1 bun test packages/cli/tests/remote-ssh-docker.integration.test.ts
 *
 * Prerequisites:
 *   - Docker daemon running (builds and caches `codelia-test-ssh-remote:v1` once)
 *   - Built TUI binary at `crates/tui/target/debug/codelia-tui` or `release/codelia-tui`
 *     (`cargo build --locked --manifest-path crates/tui/Cargo.toml`)
 */
const ENABLED =
	process.env.INTEGRATION === "1" &&
	process.env.CODELIA_TEST_SSH_DOCKER === "1";

const IMAGE_TAG = "codelia-test-ssh-remote:v1";
const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages/cli/src/index.ts");

const DOCKERFILE = `FROM oven/bun:1-debian
RUN apt-get update && apt-get install -y --no-install-recommends \\
    openssh-server git procps ca-certificates \\
  && rm -rf /var/lib/apt/lists/* \\
  && mkdir -p /run/sshd \\
  && useradd -m -s /bin/bash tester \\
  && printf 'PubkeyAuthentication yes\\nPasswordAuthentication no\\nKbdInteractiveAuthentication no\\nPermitRootLogin no\\nUsePAM no\\n' > /etc/ssh/sshd_config.d/codelia-test.conf \\
  && ssh-keygen -A
EXPOSE 22
CMD ["/usr/sbin/sshd", "-D", "-e"]
`;

type CmdResult = { code: number; stdout: string; stderr: string };

const runCmd = async (
	cmd: string[],
	options: {
		cwd?: string;
		env?: Record<string, string | undefined>;
		stdin?: string;
		timeout?: number;
	} = {},
): Promise<CmdResult> => {
	const child = Bun.spawn(cmd, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdin: options.stdin !== undefined ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: options.timeout ?? 60_000,
	});
	if (options.stdin !== undefined && child.stdin) {
		child.stdin.write(options.stdin);
		child.stdin.end();
	}
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
};

const requireCmd = async (
	cmd: string[],
	options: Parameters<typeof runCmd>[1] = {},
): Promise<CmdResult> => {
	const result = await runCmd(cmd, options);
	if (result.code !== 0) {
		throw new Error(
			`Command failed (${result.code}): ${cmd.join(" ")}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	}
	return result;
};

const resolvePython3 = async (): Promise<string> => {
	for (const candidate of [
		"/Library/Developer/CommandLineTools/usr/bin/python3",
		"/usr/bin/python3",
		"python3",
	]) {
		const res = await runCmd([candidate, "-c", "import pty, select, termios"], {
			timeout: 5_000,
		}).catch(() => ({ code: 1, stdout: "", stderr: "" }));
		if (res.code === 0) return candidate;
	}
	throw new Error("No working python3 with pty module found");
};

const resolveTuiBinary = async (): Promise<string> => {
	for (const rel of [
		"crates/tui/target/debug/codelia-tui",
		"crates/tui/target/release/codelia-tui",
	]) {
		const full = path.join(REPO_ROOT, rel);
		if (await Bun.file(full).exists()) return full;
	}
	throw new Error(
		"Built codelia-tui binary not found. Run `cargo build --locked --manifest-path crates/tui/Cargo.toml` first.",
	);
};

const ensureDockerImage = async (): Promise<void> => {
	const inspect = await runCmd(["docker", "image", "inspect", IMAGE_TAG], {
		timeout: 10_000,
	});
	if (inspect.code === 0) return;
	const buildDir = await mkdtemp(path.join(tmpdir(), "codelia-ssh-img-"));
	try {
		await writeFile(path.join(buildDir, "Dockerfile"), DOCKERFILE);
		await requireCmd(["docker", "build", "-t", IMAGE_TAG, buildDir], {
			timeout: 180_000,
		});
	} finally {
		await rm(buildDir, { recursive: true, force: true });
	}
};

type RpcReply = {
	id?: string;
	result?: Record<string, unknown>;
	error?: Record<string, unknown>;
};

type RemoteFixture = {
	tempDir: string;
	containerId: string;
	sshPort: number;
	sshConfigPath: string;
	badKnownHostsConfigPath: string;
	sshWrapperDir: string;
	sshPidFile: string;
	managedWorktreePath: string;
	tuiBinary: string;
	python3: string;
};

let fixture: RemoteFixture | undefined;

const waitForRemoteProcessCount = async (
	containerId: string,
	pattern: string,
	expected: number,
	timeoutMs = 8_000,
): Promise<number> => {
	const deadline = Date.now() + timeoutMs;
	let count = -1;
	while (Date.now() < deadline) {
		const res = await runCmd([
			"docker",
			"exec",
			containerId,
			"sh",
			"-c",
			`pgrep -fc '${pattern}' || true`,
		]);
		count = Number.parseInt(res.stdout.trim(), 10) || 0;
		if (count === expected) return count;
		await Bun.sleep(150);
	}
	return count;
};

describe.skipIf(!ENABLED)(
	"real OpenSSH Docker remote runtime integration",
	() => {
		beforeAll(async () => {
			const [tuiBinary, python3] = await Promise.all([
				resolveTuiBinary(),
				resolvePython3(),
				ensureDockerImage(),
			]);

			const tempDir = await mkdtemp(path.join(tmpdir(), "codelia-ssh-e2e-"));
			const keyPath = path.join(tempDir, "id_ed25519");
			await requireCmd([
				"ssh-keygen",
				"-t",
				"ed25519",
				"-N",
				"",
				"-f",
				keyPath,
			]);
			const pubKey = (await Bun.file(`${keyPath}.pub`).text()).trim();

			const started = await requireCmd([
				"docker",
				"run",
				"-d",
				"--rm",
				"-p",
				"127.0.0.1::22",
				"-v",
				`${REPO_ROOT}:/workspace/codelia:ro`,
				IMAGE_TAG,
			]);
			const containerId = started.stdout.trim();

			const portOut = await requireCmd([
				"docker",
				"port",
				containerId,
				"22/tcp",
			]);
			const match = /:(\d+)\s*$/m.exec(portOut.stdout.trim());
			if (!match) {
				throw new Error(
					`Could not determine mapped SSH port: ${portOut.stdout}`,
				);
			}
			const sshPort = Number(match[1]);

			const setupScript = `set -eu
usermod -p '*' tester
install -d -m 700 -o tester -g tester /home/tester/.ssh /home/tester/.codelia
printf '%s\\n' ${JSON.stringify(pubKey)} > /home/tester/.ssh/authorized_keys
chown tester:tester /home/tester/.ssh/authorized_keys
chmod 600 /home/tester/.ssh/authorized_keys

cat <<'EOF' > /usr/local/bin/codelia
#!/bin/sh
export CODELIA_LAYOUT=home
export CODELIA_AUTH_STORAGE=file
export CODELIA_FIXTURE_API_KEY=fixture-remote-key
exec /usr/local/bin/bun /workspace/codelia/packages/cli/src/index.ts "$@"
EOF
chmod 755 /usr/local/bin/codelia

cat <<'EOF' > /home/tester/.codelia/config.json
{
  "version": 1,
  "model": { "provider": "fixture", "name": "mock-model" },
  "providers": {
    "fixture": {
      "type": "responses",
      "base_url": "https://fixture.invalid/v1",
      "api_key_env": "CODELIA_FIXTURE_API_KEY",
      "models": { "mock-model": { "context_window": 131072 } }
    }
  }
}
EOF
chown tester:tester /home/tester/.codelia/config.json

su - tester -c '
  set -eu
  git init -b main /home/tester/repo
  git -C /home/tester/repo config user.email tester@example.test
  git -C /home/tester/repo config user.name Tester
  printf "hello from remote linux\\n" > /home/tester/repo/README.md
  git -C /home/tester/repo add README.md
  git -C /home/tester/repo commit -m "initial commit"
  ln -s /home/tester/repo /home/tester/repo-link
'
`;
			await requireCmd([
				"docker",
				"exec",
				containerId,
				"sh",
				"-c",
				setupScript,
			]);

			// Wait until sshd accepts keyscan and store the host key in a private known_hosts file.
			const knownHostsPath = path.join(tempDir, "known_hosts");
			const emptyKnownHostsPath = path.join(tempDir, "empty_known_hosts");
			await writeFile(emptyKnownHostsPath, "");
			let hostKeyLine = "";
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				const scan = await runCmd([
					"ssh-keyscan",
					"-p",
					String(sshPort),
					"-t",
					"ed25519",
					"127.0.0.1",
				]);
				if (scan.code === 0 && scan.stdout.includes("ssh-ed25519")) {
					hostKeyLine = scan.stdout.trim();
					break;
				}
				await Bun.sleep(200);
			}
			if (!hostKeyLine) {
				throw new Error(
					"Timed out waiting for container sshd to accept connections",
				);
			}
			await writeFile(knownHostsPath, `${hostKeyLine}\n`);

			const sshConfigPath = path.join(tempDir, "ssh_config");
			await writeFile(
				sshConfigPath,
				[
					"Host docker-remote",
					"  HostName 127.0.0.1",
					`  Port ${sshPort}`,
					"  User tester",
					`  IdentityFile ${keyPath}`,
					"  IdentitiesOnly yes",
					`  UserKnownHostsFile ${knownHostsPath}`,
					"  GlobalKnownHostsFile /dev/null",
					"  LogLevel ERROR",
					"",
				].join("\n"),
			);

			const badKnownHostsConfigPath = path.join(tempDir, "ssh_config_unknown");
			await writeFile(
				badKnownHostsConfigPath,
				[
					"Host docker-unknown",
					"  HostName 127.0.0.1",
					`  Port ${sshPort}`,
					"  User tester",
					`  IdentityFile ${keyPath}`,
					"  IdentitiesOnly yes",
					`  UserKnownHostsFile ${emptyKnownHostsPath}`,
					"  GlobalKnownHostsFile /dev/null",
					"",
				].join("\n"),
			);

			const sshWrapperDir = path.join(tempDir, "bin");
			const sshPidFile = path.join(tempDir, "ssh.pid");
			await requireCmd(["mkdir", "-p", sshWrapperDir]);
			const sshWrapper = path.join(sshWrapperDir, "ssh");
			await writeFile(
				sshWrapper,
				`#!/bin/sh
echo $$ > ${JSON.stringify(sshPidFile)}
exec /usr/bin/ssh -F ${JSON.stringify(sshConfigPath)} "$@"
`,
			);
			await chmod(sshWrapper, 0o755);

			// Create a real Codelia-managed worktree over SSH so `/worktree Open` can switch into it.
			const createProc = Bun.spawn(
				[
					"/usr/bin/ssh",
					"-F",
					sshConfigPath,
					"-T",
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=yes",
					"--",
					"docker-remote",
					"codelia runtime stdio --startup-from-stdin",
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30_000 },
			);
			createProc.stdin.write(
				`${[
					JSON.stringify({ type: "runtime.startup", cwd: "/home/tester/repo" }),
					JSON.stringify({
						jsonrpc: "2.0",
						id: "init",
						method: "initialize",
						params: {
							protocol_version: "0",
							client: { name: "docker-ssh-setup", version: "0.0.0" },
							ui_capabilities: { can_open_local_browser: false },
						},
					}),
				].join("\n")}\n`,
			);
			await createProc.stdin.flush();
			const reader = createProc.stdout.getReader();
			const decoder = new TextDecoder();
			let createBuf = "";
			let initDone = false;
			let createWtReply: RpcReply | undefined;
			while (!createWtReply) {
				const { value, done } = await reader.read();
				if (done) break;
				createBuf += decoder.decode(value, { stream: true });
				const lines = createBuf.split("\n");
				createBuf = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim().startsWith("{")) continue;
					const parsed = JSON.parse(line) as RpcReply;
					if (parsed.id === "init" && !initDone) {
						initDone = true;
						createProc.stdin.write(
							`${JSON.stringify({
								jsonrpc: "2.0",
								id: "create-wt",
								method: "worktree.create",
								params: { name: "feat-wt" },
							})}\n`,
						);
						await createProc.stdin.flush();
					} else if (parsed.id === "create-wt") {
						createWtReply = parsed;
					}
				}
			}
			createProc.stdin.end();
			reader.releaseLock();
			const [createCode, createStderr] = await Promise.all([
				createProc.exited,
				new Response(createProc.stderr).text(),
			]);
			const managedWorktreePath = (
				createWtReply?.result?.worktree as { path?: unknown } | undefined
			)?.path;
			if (
				typeof managedWorktreePath !== "string" ||
				!managedWorktreePath.startsWith("/")
			) {
				throw new Error(
					`Failed to create managed remote worktree (exit=${createCode}): ${JSON.stringify(createWtReply)}\nstderr:\n${createStderr}`,
				);
			}

			fixture = {
				tempDir,
				containerId,
				sshPort,
				sshConfigPath,
				badKnownHostsConfigPath,
				sshWrapperDir,
				sshPidFile,
				managedWorktreePath,
				tuiBinary,
				python3,
			};
		}, 200_000);

		afterAll(async () => {
			if (!fixture) return;
			await runCmd(["docker", "rm", "-f", fixture.containerId], {
				timeout: 15_000,
			}).catch(() => undefined);
			await rm(fixture.tempDir, { recursive: true, force: true });
		});

		test("real OpenSSH + codelia runtime stdio: ~/ expansion, canonical root, CLI sandbox, manual OAuth, and clean EOF exit", async () => {
			if (!fixture) throw new Error("fixture not initialized");
			const stdinPayload = [
				JSON.stringify({
					type: "runtime.startup",
					cwd: "~/repo-link",
					sandbox_mode: "readonly",
				}),
				JSON.stringify({
					jsonrpc: "2.0",
					id: "1",
					method: "initialize",
					params: {
						protocol_version: "0",
						client: { name: "docker-ssh-e2e", version: "0.0.0" },
						ui_capabilities: {
							supports_confirm: true,
							supports_prompt: true,
							supports_pick: true,
							can_open_local_browser: false,
						},
					},
				}),
				JSON.stringify({
					jsonrpc: "2.0",
					id: "2",
					method: "worktree.list",
					params: { workspace_only: true },
				}),
				JSON.stringify({
					jsonrpc: "2.0",
					id: "3",
					method: "sandbox.get",
					params: {},
				}),
				JSON.stringify({
					jsonrpc: "2.0",
					id: "4",
					method: "auth.login",
					params: {
						provider: "openai",
						method: "oauth",
						callback: "paste",
						open_browser: true,
					},
				}),
				"",
			].join("\n");

			const res = await requireCmd(
				[
					"/usr/bin/ssh",
					"-F",
					fixture.sshConfigPath,
					"-T",
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=yes",
					"-o",
					"ConnectTimeout=10",
					"--",
					"docker-remote",
					"codelia runtime stdio --startup-from-stdin",
				],
				{ stdin: stdinPayload, timeout: 30_000 },
			);

			const messages = res.stdout
				.split("\n")
				.filter((line) => line.trim().startsWith("{"))
				.map((line) => JSON.parse(line) as RpcReply);

			const byId = new Map(messages.map((msg) => [msg.id, msg]));
			expect(byId.get("1")?.result?.protocol_version).toBe("0");
			expect(
				(
					byId.get("1")?.result?.server_capabilities as
						| { supports_worktree_management?: boolean }
						| undefined
				)?.supports_worktree_management,
			).toBe(true);
			expect(byId.get("2")?.result?.current_workspace_root).toBe(
				"/home/tester/repo",
			);
			expect(byId.get("3")?.result?.effective).toEqual({
				value: "readonly",
				source: "cli",
			});
			expect(byId.get("4")?.result?.status).toBe("pending");
			expect(String(byId.get("4")?.result?.auth_url ?? "")).toContain(
				"https://",
			);

			const remaining = await waitForRemoteProcessCount(
				fixture.containerId,
				"[p]ackages/cli/src/index.ts",
				0,
			);
			expect(remaining).toBe(0);
		}, 40_000);

		test("real OpenSSH fail-closed errors: unknown host key, missing remote directory, and missing remote command", async () => {
			if (!fixture) throw new Error("fixture not initialized");

			// 1. Unknown host key is rejected by StrictHostKeyChecking=yes
			const hostKeyRes = await runCmd(
				[
					"/usr/bin/ssh",
					"-F",
					fixture.badKnownHostsConfigPath,
					"-T",
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=yes",
					"-o",
					"ConnectTimeout=10",
					"--",
					"docker-unknown",
					"codelia runtime stdio --startup-from-stdin",
				],
				{ stdin: "", timeout: 15_000 },
			);
			expect(hostKeyRes.code).not.toBe(0);
			expect(hostKeyRes.stderr.toLowerCase()).toContain(
				"host key verification failed",
			);

			// 2. Non-existent remote working directory fails before starting RPC
			const missingDirRes = await runCmd(
				[
					"/usr/bin/ssh",
					"-F",
					fixture.sshConfigPath,
					"-T",
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=yes",
					"--",
					"docker-remote",
					"codelia runtime stdio --startup-from-stdin",
				],
				{
					stdin: `${JSON.stringify({ type: "runtime.startup", cwd: "/home/tester/does-not-exist" })}\n`,
					timeout: 15_000,
				},
			);
			expect(missingDirRes.code).not.toBe(0);
			expect(missingDirRes.stderr.toLowerCase()).toContain(
				"runtime working directory must be an accessible directory",
			);

			// 3. Missing remote command exits 127 with command-not-found stderr
			const missingCmdRes = await runCmd(
				[
					"/usr/bin/ssh",
					"-F",
					fixture.sshConfigPath,
					"-T",
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=yes",
					"--",
					"docker-remote",
					"codelia-missing-binary runtime stdio --startup-from-stdin",
				],
				{ stdin: "", timeout: 15_000 },
			);
			expect(missingCmdRes.code).toBe(127);
			expect(missingCmdRes.stderr.toLowerCase()).toContain("not found");
		}, 40_000);

		test("real codelia + codelia-tui over OpenSSH PTY: Linux bang shell, SIGKILL disconnect + draft + F5 reconnect, SIGSTOP stall + F5 recovery, and remote /worktree Open", async () => {
			if (!fixture) throw new Error("fixture not initialized");

			const localHome = path.join(fixture.tempDir, "local-home");
			await requireCmd(["mkdir", "-p", localHome]);

			const ptyDriver = `
import fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, time

ROWS, COLS = 40, 160
ESC_RE = re.compile(r"\\x1b(?:\\[([0-?]*[ -/]*[@-~])|\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|[@-Z\\\\-_])")

class MiniScreen:
    def __init__(self, rows, cols):
        self.rows, self.cols = rows, cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.pending = ""

    def feed(self, text: str):
        text = self.pending + text
        self.pending = ""
        i, n = 0, len(text)
        while i < n:
            ch = text[i]
            if ch == "\\x1b":
                m = ESC_RE.match(text, i)
                if not m:
                    if n - i < 32:
                        self.pending = text[i:]
                        break
                    i += 1
                    continue
                csi = m.group(1)
                if csi:
                    final = csi[-1]
                    params = [int(p) if p.isdigit() else 0 for p in csi[:-1].lstrip("?").split(";")]
                    if final in ("H", "f"):
                        self.r = max(0, min(self.rows - 1, (params[0] or 1) - 1))
                        self.c = max(0, min(self.cols - 1, ((params[1] if len(params) > 1 else 1) or 1) - 1))
                    elif final == "A":
                        self.r = max(0, self.r - (params[0] or 1))
                    elif final == "B":
                        self.r = min(self.rows - 1, self.r + (params[0] or 1))
                    elif final == "C":
                        self.c = min(self.cols - 1, self.c + (params[0] or 1))
                    elif final == "D":
                        self.c = max(0, self.c - (params[0] or 1))
                    elif final == "G":
                        self.c = max(0, min(self.cols - 1, (params[0] or 1) - 1))
                    elif final == "J":
                        mode = params[0] if params else 0
                        if mode == 2:
                            self.grid = [[" "] * self.cols for _ in range(self.rows)]
                        elif mode == 0:
                            for col in range(self.c, self.cols):
                                self.grid[self.r][col] = " "
                            for row in range(self.r + 1, self.rows):
                                self.grid[row] = [" "] * self.cols
                    elif final == "K":
                        mode = params[0] if params else 0
                        if mode == 0:
                            for col in range(self.c, self.cols):
                                self.grid[self.r][col] = " "
                        elif mode == 2:
                            self.grid[self.r] = [" "] * self.cols
                i = m.end()
            elif ch == "\\r":
                self.c = 0
                i += 1
            elif ch == "\\n":
                self.r = min(self.rows - 1, self.r + 1)
                i += 1
            elif ch == "\\x08":
                self.c = max(0, self.c - 1)
                i += 1
            elif ord(ch) >= 32:
                if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
                    self.grid[self.r][self.c] = ch
                self.c = min(self.cols - 1, self.c + 1)
                i += 1
            else:
                i += 1

    def render(self) -> str:
        return "\\n".join("".join(row).rstrip() for row in self.grid)

master, slave = pty.openpty()
winsize = struct.pack("HHHH", ROWS, COLS, 0, 0)
fcntl.ioctl(master, termios.TIOCSWINSZ, winsize)
fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)

def attach_ctty():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

cmd = sys.argv[1:]
pid_file = os.environ["TEST_SSH_PID_FILE"]
proc = subprocess.Popen(
    cmd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    close_fds=True,
    preexec_fn=attach_ctty,
)
os.close(slave)
fcntl.ioctl(master, termios.TIOCSWINSZ, winsize)

screen = MiniScreen(ROWS, COLS)

def pump(timeout=0.1):
    r, _, _ = select.select([master], [], [], timeout)
    if r:
        try:
            chunk = os.read(master, 65536)
            if chunk:
                if b"\\x1b[6n" in chunk:
                    os.write(master, b"\\x1b[1;1R")
                screen.feed(chunk.decode("utf-8", "replace"))
                return True
        except OSError:
            return False
    return False

def wait_for(needle, timeout=20.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        text = screen.render()
        if needle in text:
            return text
        if proc.poll() is not None:
            while pump(0.05):
                pass
            text = screen.render()
            if needle in text:
                return text
            raise RuntimeError(f"TUI exited early ({proc.returncode}) while waiting for {needle!r}\\n--- SCREEN ---\\n{text}")
        pump(0.05)
    raise TimeoutError(f"Timed out waiting for {needle!r}\\n--- SCREEN ---\\n{screen.render()}")

def wait_absent(needle, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if needle not in screen.render():
            return
        pump(0.05)
    raise TimeoutError(f"Timed out waiting for {needle!r} to disappear\\n--- SCREEN ---\\n{screen.render()}")

def send(data: bytes):
    os.write(master, data)

def read_ssh_pid(previous=None, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(pid_file):
            raw = open(pid_file).read().strip()
            if raw.isdigit():
                pid = int(raw)
                if pid != previous:
                    return pid
        pump(0.05)
    raise TimeoutError(f"Timed out waiting for new ssh pid (previous={previous})")

def run_bang_and_approve(command: str, expected: str):
    send((command + "\\r").encode())
    wait_for("Allow once", 15.0)
    send(b"\\r")
    wait_absent("Allow once", 15.0)
    wait_for(expected, 15.0)

try:
    # 1. Wait for connected remote status bar
    wait_for("SSH connected", 25.0)
    wait_for("ssh:docker-remote:/home/tester/repo", 10.0)
    ssh_pid_1 = read_ssh_pid()

    # 2. Run !uname -s on remote Linux (also exercises remote shell approval gate)
    run_bang_and_approve("!uname -s", "Linux")

    # 3. Type a composer draft, SIGKILL real ssh, verify disconnect + draft preserved
    send(b"draft-survives-drop")
    wait_for("draft-survives-drop", 10.0)
    os.kill(ssh_pid_1, signal.SIGKILL)
    wait_for("SSH disconnected", 15.0)
    assert "draft-survives-drop" in screen.render(), f"draft missing after disconnect:\\n{screen.render()}"

    # 4. Press F5 to reconnect, clear draft (Ctrl+U), run !pwd
    send(b"\\x1b[15~")
    ssh_pid_2 = read_ssh_pid(previous=ssh_pid_1, timeout=15.0)
    wait_for("SSH connected", 20.0)
    send(b"\\x15")
    wait_absent("draft-survives-drop", 10.0)
    run_bang_and_approve("!pwd", "/home/tester/repo")

    # 5. Simulate half-open / stalled SSH via SIGSTOP while Connected, press F5 to recover
    os.kill(ssh_pid_2, signal.SIGSTOP)
    time.sleep(0.3)
    send(b"\\x1b[15~")
    ssh_pid_3 = read_ssh_pid(previous=ssh_pid_2, timeout=15.0)
    # Resume stalled old ssh so reaper/EOF cleanup completes cleanly
    try:
        os.kill(ssh_pid_2, signal.SIGCONT)
    except ProcessLookupError:
        pass
    wait_for("SSH connected", 20.0)
    run_bang_and_approve("!echo recovered-after-stall", "recovered-after-stall")

    # 6. Open remote /worktree panel and switch to the managed worktree
    wt_path = os.environ["TEST_MANAGED_WORKTREE_PATH"]
    send(b"/worktree\\r")
    wait_for("feat-wt", 15.0)
    send(b"\\x1b[B")  # Down arrow to second worktree (feat-wt)
    time.sleep(0.2)
    send(b"\\r")      # Select worktree -> action menu (Open is default)
    wait_for("Open", 10.0)
    send(b"\\r")      # Confirm Open
    wait_for(f"ssh:docker-remote:{wt_path}", 25.0)
    run_bang_and_approve("!pwd", wt_path)

    # 7. Exit cleanly (Ctrl+C twice)
    send(b"\\x03")
    time.sleep(0.2)
    send(b"\\x03")
    deadline = time.monotonic() + 10.0
    while proc.poll() is None and time.monotonic() < deadline:
        pump(0.1)
    if proc.poll() is None:
        proc.terminate()
        proc.wait(timeout=5)
    print("PTY_E2E_OK")
finally:
    if proc.poll() is None:
        proc.kill()
        proc.wait(timeout=5)
    os.close(master)
`;

			const driverPath = path.join(fixture.tempDir, "pty-driver.py");
			await writeFile(driverPath, ptyDriver);

			const res = await requireCmd(
				[
					fixture.python3,
					driverPath,
					process.execPath,
					CLI_ENTRY,
					"--ssh",
					"docker-remote:~/repo",
					"--sandbox-mode",
					"full-access",
					"--tui-mode",
					"alternate",
				],
				{
					cwd: localHome,
					env: {
						...process.env,
						HOME: localHome,
						USERPROFILE: localHome,
						TERM: "xterm-256color",
						PATH: `${fixture.sshWrapperDir}:${process.env.PATH ?? ""}`,
						CODELIA_LAYOUT: "home",
						CODELIA_AUTH_STORAGE: "file",
						CODELIA_AUTO_UPDATE: "off",
						CODELIA_TUI_CMD: fixture.tuiBinary,
						CODELIA_TUI_ARGS: "",
						CODELIA_CONFIG_PATH: undefined,
						TEST_SSH_PID_FILE: fixture.sshPidFile,
						TEST_MANAGED_WORKTREE_PATH: fixture.managedWorktreePath,
					},
					timeout: 120_000,
				},
			);

			expect(res.stdout).toContain("PTY_E2E_OK");

			// Verify no orphaned codelia runtime process remains inside the remote container
			const remaining = await waitForRemoteProcessCount(
				fixture.containerId,
				"[p]ackages/cli/src/index.ts",
				0,
				10_000,
			);
			expect(remaining).toBe(0);
		}, 130_000);
	},
);
