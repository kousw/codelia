from __future__ import annotations

import inspect
import json
import math
import os
import re
import shlex
import textwrap
from pathlib import Path, PurePosixPath

from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

DEFAULT_SYSTEM_PROMPT_FILE = Path(__file__).with_name("system_terminal_bench.md")
UID_GID_RE = re.compile(r"^\d+:\d+$")

BENCHMARK_PREFIX = textwrap.dedent(
    """\
    ## What to do during task execution
    You are solving a terminal benchmark task.

    Use the system prompt as your operating policy. The task instructions below define the concrete task.

    ## Task instructions
    """
)


class CodeliaInstalledAgent(BaseAgent):
    """Harbor custom agent that installs/runs Codelia headlessly in trials."""

    SUPPORTS_ATIF: bool = True
    SUPPORTED_REASONING_LEVELS = {"low", "medium", "high", "xhigh", "max"}
    SUPPORTED_EXPERIMENTAL_OPENAI_WEBSOCKET_MODES = {"off", "auto", "on"}
    SHARED_NVM_DIR = "/opt/codelia-nvm"
    ROOT_INSTALL_TMP_DIR = "/root/.codelia-install"
    SYSTEM_PROMPT_UPLOAD_PATH = "/usr/local/share/codelia/system-prompt.md"
    ATIF_LOG_PATH = "/logs/agent/trajectory.json"
    SANDBOX_MODES = {"readonly", "workspace-write", "full-access"}
    LEGACY_SANDBOX_MODES = {
        "minimal": "readonly",
        "trusted": "workspace-write",
        "full-access": "workspace-write",
    }
    PROVIDER_API_KEY_ENV_VARS: dict[str, tuple[str, ...]] = {
        "openai": ("OPENAI_API_KEY",),
        "anthropic": ("ANTHROPIC_API_KEY",),
        "openrouter": ("OPENROUTER_API_KEY",),
        "google": ("GOOGLE_API_KEY", "GEMINI_API_KEY"),
        "deepseek": ("DEEPSEEK_API_KEY",),
        "moonshot": ("MOONSHOT_API_KEY",),
        "zai": ("ZAI_API_KEY",),
        "xai": ("XAI_API_KEY",),
    }
    ALL_PROVIDER_API_KEY_ENV_VARS: tuple[str, ...] = (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENROUTER_API_KEY",
        "GOOGLE_API_KEY",
        "GEMINI_API_KEY",
        "DEEPSEEK_API_KEY",
        "MOONSHOT_API_KEY",
        "ZAI_API_KEY",
        "XAI_API_KEY",
    )
    MANAGED_TRIAL_ENVIRONMENTS = {
        "docker",
        "podman",
        "daytona",
        "e2b",
        "modal",
        "runloop",
        "gke",
        "singularity",
        "openshift",
        "ack",
    }

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        approval_mode: str | None = None,
        reasoning: str | None = None,
        experimental_openai_websocket_mode: str | None = None,
        codelia_npm_package: str = "@codelia/cli",
        codelia_npm_version: str | None = None,
        codelia_npm_package_files: str | list[str] | None = None,
        auth_file: str | None = None,
        system_prompt_file: str | None = None,
        *args,
        sandbox_mode: str | None = None,
        **kwargs,
    ):
        super().__init__(logs_dir=logs_dir, model_name=model_name, *args, **kwargs)
        if approval_mode is not None and approval_mode not in self.LEGACY_SANDBOX_MODES:
            raise ValueError("approval_mode must be one of: minimal|trusted|full-access")
        if sandbox_mode is not None and sandbox_mode not in self.SANDBOX_MODES:
            raise ValueError("sandbox_mode must be one of: readonly|workspace-write|full-access")
        self._approval_mode = approval_mode
        self._sandbox_mode = sandbox_mode
        self._reasoning = self._normalize_reasoning(reasoning)
        self._experimental_openai_websocket_mode = (
            self._normalize_experimental_openai_websocket_mode(
                experimental_openai_websocket_mode
            )
        )
        self._codelia_npm_package = codelia_npm_package
        self._codelia_npm_version = codelia_npm_version
        self._codelia_npm_package_files = self._normalize_package_files(
            codelia_npm_package_files
        )
        self._auth_file = Path(auth_file).expanduser() if auth_file else None
        self._system_prompt_file = (
            Path(system_prompt_file).expanduser()
            if system_prompt_file
            else DEFAULT_SYSTEM_PROMPT_FILE
        )
        self._harbor_job_debug = self._detect_harbor_job_debug()

    @staticmethod
    def name() -> str:
        return "codelia"

    def version(self) -> str | None:
        if self._codelia_npm_version and self._codelia_npm_version.strip():
            return self._codelia_npm_version.strip()
        return None

    @staticmethod
    def _normalize_environment_type(environment: BaseEnvironment) -> str:
        raw = environment.type()
        value = getattr(raw, "value", raw)
        return str(value).strip().lower()

    @staticmethod
    def _exec_accepts_user(environment: BaseEnvironment) -> bool:
        try:
            signature = inspect.signature(environment.exec)
        except (TypeError, ValueError):
            return False
        for param in signature.parameters.values():
            if param.name == "user" or param.kind == inspect.Parameter.VAR_KEYWORD:
                return True
        return False

    async def _exec_as_root(
        self,
        environment: BaseEnvironment,
        command: str,
        env: dict[str, str] | None = None,
    ):
        kwargs: dict[str, object] = {"command": command}
        if env is not None:
            kwargs["env"] = env
        if self._exec_accepts_user(environment):
            kwargs["user"] = "root"
        return await environment.exec(**kwargs)

    def _normalize_reasoning(self, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip().lower()
        if not normalized:
            return None
        if normalized not in self.SUPPORTED_REASONING_LEVELS:
            supported = "|".join(sorted(self.SUPPORTED_REASONING_LEVELS))
            raise ValueError(f"reasoning must be one of: {supported}")
        return normalized

    def _normalize_experimental_openai_websocket_mode(
        self, value: str | None
    ) -> str | None:
        if value is None:
            return None
        normalized = value.strip().lower()
        if not normalized:
            return None
        if normalized not in self.SUPPORTED_EXPERIMENTAL_OPENAI_WEBSOCKET_MODES:
            supported = "|".join(
                sorted(self.SUPPORTED_EXPERIMENTAL_OPENAI_WEBSOCKET_MODES)
            )
            raise ValueError(
                f"experimental_openai_websocket_mode must be one of: {supported}"
            )
        return normalized

    @staticmethod
    def _parse_boolish(value: object) -> bool | None:
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            if value == 1:
                return True
            if value == 0:
                return False
            return None
        if not isinstance(value, str):
            return None
        normalized = value.strip().lower()
        if normalized in {"1", "true", "yes", "on"}:
            return True
        if normalized in {"0", "false", "no", "off"}:
            return False
        return None

    def _detect_harbor_job_debug(self) -> bool:
        search_dirs = [self.logs_dir, *self.logs_dir.parents]
        for directory in search_dirs[:8]:
            config_path = directory / "config.json"
            if not config_path.is_file():
                continue
            try:
                config_data = json.loads(config_path.read_text())
            except Exception:
                continue
            if not isinstance(config_data, dict) or "debug" not in config_data:
                continue
            parsed = self._parse_boolish(config_data.get("debug"))
            return parsed is True
        return False

    def _resolve_model_selector(self) -> tuple[str, str] | None:
        if not self.model_name:
            return None
        if "/" in self.model_name:
            provider, name = self.model_name.split("/", 1)
        else:
            provider, name = "openai", self.model_name
        provider = provider.strip()
        name = name.strip()
        if not provider or not name:
            return None
        return provider, name

    def _npm_spec(self) -> str:
        if self._codelia_npm_version and self._codelia_npm_version.strip():
            return f"{self._codelia_npm_package}@{self._codelia_npm_version.strip()}"
        return self._codelia_npm_package

    def _normalize_package_files(
        self, value: str | list[str] | None
    ) -> list[Path]:
        if value is None:
            return []
        raw_items = value if isinstance(value, list) else value.split(",")
        package_files: list[Path] = []
        for item in raw_items:
            if not isinstance(item, str):
                continue
            normalized = item.strip()
            if normalized:
                package_files.append(Path(normalized).expanduser())
        return package_files

    def _model_config_json(self) -> str | None:
        selector = self._resolve_model_selector()
        if not selector:
            if self._reasoning or self._experimental_openai_websocket_mode:
                raise ValueError(
                    "reasoning and experimental_openai_websocket_mode require model_name"
                )
            return None

        provider, name = selector
        if self._experimental_openai_websocket_mode and provider != "openai":
            raise ValueError(
                "experimental_openai_websocket_mode is only supported for openai provider"
            )

        config: dict[str, object] = {
            "version": 1,
            "model": {
                "provider": provider,
                "name": name,
                **({"reasoning": self._reasoning} if self._reasoning else {}),
            },
        }
        if self._experimental_openai_websocket_mode:
            config["experimental"] = {
                "openai": {
                    "websocket_mode": self._experimental_openai_websocket_mode,
                }
            }
        return f"{json.dumps(config, indent=2)}\n"

    @staticmethod
    def _is_under_harbor_logs(path: PurePosixPath) -> bool:
        return path == PurePosixPath("/logs") or PurePosixPath("/logs") in path.parents

    @classmethod
    def _parse_agent_identity(cls, home_result: object) -> tuple[str, str]:
        return_code = getattr(home_result, "return_code", 1)
        stdout = getattr(home_result, "stdout", "") or ""
        stderr = getattr(home_result, "stderr", "") or ""
        if return_code != 0:
            raise RuntimeError(
                f"failed to resolve agent HOME and uid:gid: {stderr or stdout or 'unknown error'}"
            )
        lines = [line.strip() for line in stdout.splitlines() if line.strip()]
        if len(lines) != 2:
            raise RuntimeError(
                f"failed to resolve agent HOME and uid:gid: expected exactly 2 lines, got {len(lines)}"
            )
        raw_home, agent_owner = lines[0], lines[1]
        if "\x00" in raw_home or "\n" in raw_home:
            raise RuntimeError(f"invalid agent HOME: {raw_home!r}")
        home_path = PurePosixPath(raw_home)
        if not home_path.is_absolute() or ".." in home_path.parts or str(home_path) == "/":
            raise RuntimeError(f"invalid agent HOME path: {raw_home!r}")
        if cls._is_under_harbor_logs(home_path):
            raise RuntimeError(
                f"refusing to place credentials under Harbor logs mount: {raw_home!r}"
            )
        if not UID_GID_RE.fullmatch(agent_owner):
            raise RuntimeError(f"invalid agent uid:gid: {agent_owner!r}")
        return str(home_path), agent_owner

    def _validate_local_upload_files(self) -> None:
        if self._auth_file is not None and not self._auth_file.is_file():
            raise RuntimeError(
                f"auth file not found: {self._auth_file} "
                "(if credentials were migrated to macOS Keychain, create an isolated file profile "
                "with CODELIA_AUTH_STORAGE=file or use provider API key env vars)"
            )
        if self._system_prompt_file is not None and not self._system_prompt_file.is_file():
            raise RuntimeError(
                f"system prompt file not found: {self._system_prompt_file}"
            )
        for package_file in self._codelia_npm_package_files:
            if not package_file.is_file():
                raise RuntimeError(f"npm package file not found: {package_file}")

    async def setup(self, environment: BaseEnvironment) -> None:
        self._validate_local_upload_files()
        nvm_dir = shlex.quote(self.SHARED_NVM_DIR)
        root_tmp_dir = shlex.quote(self.ROOT_INSTALL_TMP_DIR)
        prompt_dir = shlex.quote(str(PurePosixPath(self.SYSTEM_PROMPT_UPLOAD_PATH).parent))
        prep_cmd = (
            "set -euo pipefail\n"
            "if command -v apt-get >/dev/null 2>&1; then\n"
            "  export DEBIAN_FRONTEND=noninteractive\n"
            "  apt-get update && apt-get install -y curl git ca-certificates python3 make g++\n"
            "elif command -v apk >/dev/null 2>&1; then\n"
            "  apk add --no-cache curl git ca-certificates python3 make g++ bash\n"
            "elif command -v dnf >/dev/null 2>&1; then\n"
            "  dnf install -y curl git ca-certificates python3 make gcc-c++\n"
            "elif command -v yum >/dev/null 2>&1; then\n"
            "  yum install -y curl git ca-certificates python3 make gcc-c++\n"
            "elif command -v microdnf >/dev/null 2>&1; then\n"
            "  microdnf install -y curl git ca-certificates python3 make gcc-c++\n"
            "elif ! command -v curl >/dev/null 2>&1 && ! command -v npm >/dev/null 2>&1; then\n"
            "  echo 'unable to install prerequisites (no apt-get/apk/dnf/yum/microdnf)' >&2\n"
            "  exit 1\n"
            "fi\n"
            f"mkdir -p {root_tmp_dir} {prompt_dir} /logs/agent\n"
            f"chmod 700 {root_tmp_dir}\n"
            f"chmod 755 {prompt_dir}\n"
            f"export NVM_DIR={nvm_dir}\n"
            "node_major=\"$(node -p 'process.versions.node.split(\".\")[0]' 2>/dev/null || echo 0)\"\n"
            "node_path=\"$(command -v node 2>/dev/null || true)\"\n"
            "npm_path=\"$(command -v npm 2>/dev/null || true)\"\n"
            "node_shared=1\n"
            "case \"$node_path:$npm_path\" in\n"
            "  /root/*|*:/root/*) node_shared=0 ;;\n"
            "esac\n"
            "if [ \"$node_major\" -lt 22 ] || [ \"$node_major\" -ge 25 ] || [ -z \"$npm_path\" ] || [ \"$node_shared\" -ne 1 ]; then\n"
            "  mkdir -p \"$NVM_DIR\"\n"
            "  if [ ! -s \"$NVM_DIR/nvm.sh\" ]; then\n"
            "    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash\n"
            "  fi\n"
            "  . \"$NVM_DIR/nvm.sh\"\n"
            "  nvm install 22\n"
            "  nvm use 22\n"
            "  chmod -R a+rX \"$NVM_DIR\"\n"
            "fi\n"
            "node -v\n"
            "npm -v\n"
        )
        prep_result = await self._exec_as_root(environment, command=prep_cmd)
        if prep_result.return_code != 0:
            raise RuntimeError(
                f"failed to prepare codelia cli install: {prep_result.stderr or prep_result.stdout or 'unknown error'}"
            )

        npm_specs = [self._npm_spec()]
        uploaded_tarballs: list[str] = []
        if self._codelia_npm_package_files:
            npm_specs = []
            for package_file in self._codelia_npm_package_files:
                if not package_file.exists():
                    raise RuntimeError(f"npm package file not found: {package_file}")
                remote_path = f"{self.ROOT_INSTALL_TMP_DIR}/{package_file.name}"
                await environment.upload_file(package_file, remote_path)
                npm_specs.append(remote_path)
                uploaded_tarballs.append(remote_path)

        cleanup_tarballs = (
            f"rm -rf {root_tmp_dir}\n" if uploaded_tarballs else ""
        )
        install_cmd = (
            "set -euo pipefail\n"
            f"export NVM_DIR={nvm_dir}\n"
            "if [ -s \"$NVM_DIR/nvm.sh\" ]; then . \"$NVM_DIR/nvm.sh\"; nvm use 22 >/dev/null; fi\n"
            f"npm install -g {' '.join(shlex.quote(spec) for spec in npm_specs)}\n"
            "mkdir -p /usr/local/bin\n"
            "NODE_BIN=\"$(command -v node)\"\n"
            "NPM_BIN=\"$(command -v npm)\"\n"
            "CODELIA_BIN=\"$(command -v codelia)\"\n"
            "if [ \"$NODE_BIN\" != \"/usr/local/bin/node\" ]; then ln -sf \"$NODE_BIN\" /usr/local/bin/node; fi\n"
            "if [ \"$NPM_BIN\" != \"/usr/local/bin/npm\" ]; then ln -sf \"$NPM_BIN\" /usr/local/bin/npm; fi\n"
            "if [ \"$CODELIA_BIN\" != \"/usr/local/bin/codelia\" ]; then ln -sf \"$CODELIA_BIN\" /usr/local/bin/codelia; fi\n"
            "if [ -d \"$NVM_DIR\" ]; then chmod -R a+rX \"$NVM_DIR\"; fi\n"
            f"{cleanup_tarballs}"
            "codelia --version\n"
        )
        install_result = await self._exec_as_root(environment, command=install_cmd)
        if install_result.return_code != 0:
            raise RuntimeError(
                f"failed to install codelia cli: {install_result.stderr or install_result.stdout or 'unknown error'}"
            )

        if self._auth_file is not None:
            home_result = await environment.exec(
                command='printf "%s\\n%s\\n" "$HOME" "$(id -u):$(id -g)"'
            )
            agent_home, agent_owner = self._parse_agent_identity(home_result)
            codelia_dir = f"{agent_home}/.codelia"
            credentials_dir = f"{codelia_dir}/credentials"
            remote_auth_path = f"{credentials_dir}/auth.json"
            mkdir_auth_cmd = (
                "set -euo pipefail\n"
                f"for target in {shlex.quote(agent_home)} {shlex.quote(codelia_dir)} "
                f"{shlex.quote(credentials_dir)} {shlex.quote(remote_auth_path)}; do\n"
                "  if [ -L \"$target\" ]; then\n"
                "    echo \"refusing to follow symlink: $target\" >&2\n"
                "    exit 1\n"
                "  fi\n"
                "done\n"
                f"REAL_HOME=\"$(readlink -f {shlex.quote(agent_home)} 2>/dev/null || echo {shlex.quote(agent_home)})\"\n"
                "case \"$REAL_HOME\" in\n"
                "  /logs|/logs/*)\n"
                "    echo \"refusing to place credentials under Harbor logs mount: $REAL_HOME\" >&2\n"
                "    exit 1 ;;\n"
                "esac\n"
                f"if [ ! -d {shlex.quote(codelia_dir)} ]; then\n"
                f"  mkdir -p {shlex.quote(codelia_dir)}\n"
                f"  chown {shlex.quote(agent_owner)} {shlex.quote(codelia_dir)}\n"
                "fi\n"
                f"mkdir -p {shlex.quote(credentials_dir)}\n"
                f"chmod 700 {shlex.quote(credentials_dir)}\n"
                f"chown {shlex.quote(agent_owner)} {shlex.quote(credentials_dir)}\n"
            )
            mkdir_auth_result = await self._exec_as_root(
                environment, command=mkdir_auth_cmd
            )
            if mkdir_auth_result.return_code != 0:
                raise RuntimeError(
                    f"failed to prepare credentials dir: {mkdir_auth_result.stderr or mkdir_auth_result.stdout or 'unknown error'}"
                )
            await environment.upload_file(self._auth_file, remote_auth_path)
            fix_auth_cmd = (
                "set -euo pipefail\n"
                f"if [ -L {shlex.quote(remote_auth_path)} ]; then\n"
                f"  echo 'refusing to chmod/chown symlink auth.json' >&2\n"
                "  exit 1\n"
                "fi\n"
                f"chmod 600 {shlex.quote(remote_auth_path)}\n"
                f"chown {shlex.quote(agent_owner)} {shlex.quote(remote_auth_path)}\n"
            )
            fix_auth_result = await self._exec_as_root(
                environment, command=fix_auth_cmd
            )
            if fix_auth_result.return_code != 0:
                raise RuntimeError(
                    f"failed to set credentials permissions: {fix_auth_result.stderr or fix_auth_result.stdout or 'unknown error'}"
                )
            verify_auth_result = await environment.exec(
                command=f"test -f {shlex.quote(remote_auth_path)} && test -r {shlex.quote(remote_auth_path)}"
            )
            if verify_auth_result.return_code != 0:
                raise RuntimeError(
                    f"agent user cannot read uploaded auth.json at {remote_auth_path}: "
                    f"{verify_auth_result.stderr or verify_auth_result.stdout or 'unknown error'}"
                )

        if self._system_prompt_file:
            if not self._system_prompt_file.exists():
                raise RuntimeError(
                    f"system prompt file not found: {self._system_prompt_file}"
                )
            await environment.upload_file(
                self._system_prompt_file,
                self.SYSTEM_PROMPT_UPLOAD_PATH,
            )
            chmod_prompt_result = await self._exec_as_root(
                environment,
                command=f"chmod 644 {shlex.quote(self.SYSTEM_PROMPT_UPLOAD_PATH)}",
            )
            if chmod_prompt_result.return_code != 0:
                raise RuntimeError(
                    f"failed to set system prompt permissions: {chmod_prompt_result.stderr or chmod_prompt_result.stdout or 'unknown error'}"
                )

        verify_agent_cmd = (
            "set -euo pipefail\n"
            "if ! command -v codelia >/dev/null 2>&1; then\n"
            f"  if [ -s {shlex.quote(self.SHARED_NVM_DIR + '/nvm.sh')} ]; then "
            f"export NVM_DIR={shlex.quote(self.SHARED_NVM_DIR)}; "
            f". {shlex.quote(self.SHARED_NVM_DIR + '/nvm.sh')}; nvm use 22 >/dev/null; fi\n"
            "fi\n"
            "node -v\n"
            "codelia --version\n"
            "test -w /logs/agent\n"
        )
        verify_agent_result = await environment.exec(command=verify_agent_cmd)
        if verify_agent_result.return_code != 0:
            raise RuntimeError(
                f"agent user verification failed (node/codelia/logs): "
                f"{verify_agent_result.stderr or verify_agent_result.stdout or 'unknown error'}"
            )

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        managed_trial = (
            self._normalize_environment_type(environment)
            in self.MANAGED_TRIAL_ENVIRONMENTS
        )
        sandbox_mode = (
            self._sandbox_mode
            or self.LEGACY_SANDBOX_MODES.get(self._approval_mode)
            or ("full-access" if managed_trial else "workspace-write")
        )
        if sandbox_mode == "full-access" and not managed_trial:
            raise ValueError("full-access requires a Harbor-managed trial environment")
        env_vars: dict[str, str] = {
            "CODELIA_LAYOUT": "home",
            "CODELIA_AUTH_STORAGE": "file",
            "CODELIA_BENCHMARK_MODE": "1",
            "CODELIA_ATIF_OUT": self.ATIF_LOG_PATH,
        }
        if sandbox_mode == "full-access":
            env_vars["CODELIA_HARBOR_SHELL_APPROVAL"] = "1"
        if self._harbor_job_debug:
            env_vars["CODELIA_PROMPT_PROGRESS_STDERR"] = "1"
            env_vars["CODELIA_DEBUG"] = "1"
        if self._system_prompt_file:
            env_vars["CODELIA_SYSTEM_PROMPT_PATH"] = self.SYSTEM_PROMPT_UPLOAD_PATH

        effective_instruction = BENCHMARK_PREFIX + instruction

        model_config_json = self._model_config_json()
        config_export_line = ""
        if model_config_json:
            write_config_cmd = (
                "set -euo pipefail\n"
                "umask 077\n"
                "CFG_DIR=\"${HOME:-/tmp}/.codelia\"\n"
                "mkdir -p \"$CFG_DIR\"\n"
                f"cat > \"$CFG_DIR/benchmark-config.json\" <<'JSON'\n{model_config_json}JSON\n"
            )
            write_result = await environment.exec(command=write_config_cmd)
            if write_result.return_code != 0:
                raise RuntimeError(
                    f"failed to write model config: {write_result.stderr or write_result.stdout or 'unknown error'}"
                )
            config_export_line = (
                "export CODELIA_CONFIG_PATH=\"${HOME:-/tmp}/.codelia/benchmark-config.json\"\n"
            )

        selector = self._resolve_model_selector()
        selected_provider = selector[0].lower() if selector else None
        api_key_vars = self.PROVIDER_API_KEY_ENV_VARS.get(
            selected_provider or "", self.ALL_PROVIDER_API_KEY_ENV_VARS
        )
        for key in api_key_vars:
            value = os.environ.get(key)
            if value:
                env_vars[key] = value

        codelia_cmd = (
            f"codelia -p {shlex.quote(effective_instruction)} "
            f"--sandbox-mode {shlex.quote(sandbox_mode)}"
        )
        if sandbox_mode == "full-access":
            codelia_cmd += " --harbor-shell-approval"
        nvm_bootstrap = (
            "if ! command -v codelia >/dev/null 2>&1; then\n"
            f"  if [ -s {shlex.quote(self.SHARED_NVM_DIR + '/nvm.sh')} ]; then "
            f"export NVM_DIR={shlex.quote(self.SHARED_NVM_DIR)}; "
            f". {shlex.quote(self.SHARED_NVM_DIR + '/nvm.sh')}; nvm use 22 >/dev/null; "
            "elif [ -s \"$HOME/.nvm/nvm.sh\" ]; then . \"$HOME/.nvm/nvm.sh\"; nvm use 22 >/dev/null; fi\n"
            "fi\n"
        )
        if self._harbor_job_debug:
            run_cmd = (
                "set -euo pipefail\n"
                f"{config_export_line}"
                f"{nvm_bootstrap}"
                "if ! command -v codelia >/dev/null 2>&1; then\n"
                "  echo 'codelia command not found after setup' >&2\n"
                "  exit 127\n"
                "fi\n"
                f"{codelia_cmd} 2>&1 | while IFS= read -r line || [ -n \"$line\" ]; do "
                "printf '[%s] %s\\n' \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\" \"$line\"; "
                "done | tee /logs/agent/codelia-output.log\n"
                f"test -s {shlex.quote(self.ATIF_LOG_PATH)}\n"
            )
        else:
            run_cmd = (
                "set -euo pipefail\n"
                f"{config_export_line}"
                f"{nvm_bootstrap}"
                "if ! command -v codelia >/dev/null 2>&1; then\n"
                "  echo 'codelia command not found after setup' >&2\n"
                "  exit 127\n"
                "fi\n"
                f"{codelia_cmd} 2>&1 | tee /logs/agent/codelia-output.log\n"
                f"test -s {shlex.quote(self.ATIF_LOG_PATH)}\n"
            )
        run_result = await environment.exec(command=run_cmd, env=env_vars)

        await self._populate_usage_from_trajectory(environment, context)

        context.metadata = {
            "agent": "codelia",
            "approval_mode": self._approval_mode,
            "sandbox_mode_requested": sandbox_mode,
            "model_name": self.model_name,
            "reasoning": self._reasoning,
            "experimental_openai_websocket_mode": self._experimental_openai_websocket_mode,
            "prompt_progress_stderr_enabled": self._harbor_job_debug,
            "log_timestamp_prefix_enabled": self._harbor_job_debug,
            "harbor_debug": self._harbor_job_debug,
            "supports_atif": self.SUPPORTS_ATIF,
            "atif_path": self.ATIF_LOG_PATH,
            "auth_file_uploaded": bool(
                self._auth_file and self._auth_file.exists()
            ),
            "npm_package_files_uploaded": [path.name for path in self._codelia_npm_package_files],
            "system_prompt_file_uploaded": bool(
                self._system_prompt_file and self._system_prompt_file.exists()
            ),
            "return_code": run_result.return_code,
        }

        if run_result.return_code != 0:
            raise RuntimeError(
                f"codelia run failed with exit code {run_result.return_code}: {run_result.stderr or run_result.stdout or 'unknown error'}"
            )

    @staticmethod
    def _as_non_negative_int(value: object) -> int | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if not math.isfinite(value) or value < 0:
            return None
        return int(value)

    @staticmethod
    def _as_non_negative_float(value: object) -> float | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        if not math.isfinite(value) or value < 0:
            return None
        return float(value)

    @classmethod
    def _apply_trajectory_metrics(
        cls,
        context: AgentContext,
        trajectory_path: Path,
    ) -> bool:
        if not trajectory_path.is_file():
            return False
        try:
            payload = json.loads(trajectory_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            # Best-effort telemetry backfill: never mask the trial's primary exit status.
            return False
        if not isinstance(payload, dict):
            return False
        final_metrics = payload.get("final_metrics")
        if not isinstance(final_metrics, dict):
            return False
        applied = False
        prompt_tokens = cls._as_non_negative_int(
            final_metrics.get("total_prompt_tokens")
        )
        if prompt_tokens is not None:
            context.n_input_tokens = prompt_tokens
            applied = True
        cached_tokens = cls._as_non_negative_int(
            final_metrics.get("total_cached_tokens")
        )
        if cached_tokens is not None:
            context.n_cache_tokens = cached_tokens
            applied = True
        completion_tokens = cls._as_non_negative_int(
            final_metrics.get("total_completion_tokens")
        )
        if completion_tokens is not None:
            context.n_output_tokens = completion_tokens
            applied = True
        total_cost_usd = cls._as_non_negative_float(
            final_metrics.get("total_cost_usd")
        )
        if total_cost_usd is not None:
            context.cost_usd = total_cost_usd
            applied = True
        return applied

    async def _populate_usage_from_trajectory(
        self,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        host_trajectory_path = self.logs_dir / "trajectory.json"
        if self._apply_trajectory_metrics(context, host_trajectory_path):
            return
        download_file = getattr(environment, "download_file", None)
        if not callable(download_file):
            return
        try:
            self.logs_dir.mkdir(parents=True, exist_ok=True)
            await download_file(self.ATIF_LOG_PATH, host_trajectory_path)
        except Exception:
            # Best-effort fallback for remote sandboxes (e.g. Modal) before Harbor syncs
            # /logs/agent; Harbor still downloads logs after run() and never fails on missing metrics.
            return
        self._apply_trajectory_metrics(context, host_trajectory_path)

    def populate_context_post_run(self, context: AgentContext) -> None:
        self._apply_trajectory_metrics(context, self.logs_dir / "trajectory.json")
