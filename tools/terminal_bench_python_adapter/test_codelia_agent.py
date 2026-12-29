from __future__ import annotations

import enum
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


def _ensure_harbor_stubs() -> None:
    """Provide minimal Harbor base classes when running outside a Harbor venv."""
    try:
        import harbor.agents.base  # noqa: F401
        return
    except ModuleNotFoundError:
        pass

    class BaseAgent:
        def __init__(
            self,
            logs_dir: Path,
            model_name: str | None = None,
            *_args: object,
            **_kwargs: object,
        ) -> None:
            self.logs_dir = logs_dir
            self.model_name = model_name

    class BaseEnvironment:
        pass

    class AgentContext:
        pass

    modules: dict[str, types.ModuleType] = {}
    for name in (
        "harbor",
        "harbor.agents",
        "harbor.agents.base",
        "harbor.environments",
        "harbor.environments.base",
        "harbor.models",
        "harbor.models.agent",
        "harbor.models.agent.context",
    ):
        modules[name] = types.ModuleType(name)

    modules["harbor.agents.base"].BaseAgent = BaseAgent  # type: ignore[attr-defined]
    modules["harbor.environments.base"].BaseEnvironment = BaseEnvironment  # type: ignore[attr-defined]
    modules["harbor.models.agent.context"].AgentContext = AgentContext  # type: ignore[attr-defined]

    for name, module in modules.items():
        sys.modules.setdefault(name, module)


_ensure_harbor_stubs()

from tools.terminal_bench_python_adapter.codelia_agent import CodeliaInstalledAgent


class FakeEnvironmentType(enum.Enum):
    MODAL = "modal"
    PODMAN = "podman"


class FakeEnvironment:
    def __init__(
        self,
        environment_type: object = "docker",
        agent_home: str = "/root",
        agent_owner: str = "0:0",
        home_stdout_override: str | None = None,
        home_return_code: int = 0,
        verify_return_code: int = 0,
        remote_trajectory_json: str | None = None,
    ) -> None:
        self.environment_type = environment_type
        self.agent_home = agent_home
        self.agent_owner = agent_owner
        self.home_stdout_override = home_stdout_override
        self.home_return_code = home_return_code
        self.verify_return_code = verify_return_code
        self.remote_trajectory_json = remote_trajectory_json
        self.exec_calls: list[dict[str, object]] = []
        self.uploads: list[tuple[Path, str]] = []
        self.downloads: list[tuple[str, Path]] = []

    def type(self) -> object:
        return self.environment_type

    async def exec(self, command: str, **kwargs: object) -> SimpleNamespace:
        self.exec_calls.append({"command": command, **kwargs})
        if 'printf "%s\\n%s\\n"' in command:
            stdout = (
                self.home_stdout_override
                if self.home_stdout_override is not None
                else (
                    f"{self.agent_home}\n{self.agent_owner}\n"
                    if self.agent_home or self.agent_owner
                    else ""
                )
            )
            return SimpleNamespace(
                return_code=self.home_return_code,
                stdout=stdout,
                stderr="home probe failed" if self.home_return_code != 0 else "",
            )
        if "test -w /logs/agent" in command:
            return SimpleNamespace(
                return_code=self.verify_return_code,
                stdout="",
                stderr="agent verify failed" if self.verify_return_code != 0 else "",
            )
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def upload_file(self, source: Path, destination: str) -> None:
        self.uploads.append((source, destination))

    async def download_file(self, source_path: str, target_path: Path | str) -> None:
        target = Path(target_path)
        self.downloads.append((source_path, target))
        if self.remote_trajectory_json is None:
            raise FileNotFoundError(source_path)
        target.write_text(self.remote_trajectory_json, encoding="utf-8")


class CodeliaInstalledAgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_run_declares_and_writes_atif_trajectory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent = CodeliaInstalledAgent(logs_dir=Path(tmp))
            environment = FakeEnvironment()
            context = SimpleNamespace(metadata={})

            await agent.run("Create the required output.", environment, context)

        self.assertTrue(agent.SUPPORTS_ATIF)
        self.assertEqual(
            environment.exec_calls[0]["env"]["CODELIA_ATIF_OUT"],
            "/logs/agent/trajectory.json",
        )
        self.assertIn(
            "test -s /logs/agent/trajectory.json",
            environment.exec_calls[0]["command"],
        )
        self.assertEqual(context.metadata["supports_atif"], True)
        self.assertEqual(context.metadata["atif_path"], "/logs/agent/trajectory.json")

    async def test_only_managed_trials_default_to_full_access(self) -> None:
        cases = (
            ("docker", {}, "full-access"),
            ("custom", {}, "workspace-write"),
            ("docker", {"approval_mode": "full-access"}, "workspace-write"),
            ("docker", {"approval_mode": "minimal"}, "readonly"),
            ("docker", {"sandbox_mode": "readonly"}, "readonly"),
            ("docker", {"approval_mode": "minimal", "sandbox_mode": "full-access"}, "full-access"),
        )
        for environment_type, options, expected_mode in cases:
            with self.subTest(environment=environment_type, options=options):
                with tempfile.TemporaryDirectory() as tmp:
                    agent = CodeliaInstalledAgent(logs_dir=Path(tmp), **options)
                    environment = FakeEnvironment(environment_type)
                    context = SimpleNamespace(metadata={})

                    await agent.run("Create the required output.", environment, context)

                command = environment.exec_calls[0]["command"]
                env = environment.exec_calls[0]["env"]
                self.assertIn(f"--sandbox-mode {expected_mode}", command)
                self.assertNotIn("--approval-mode", command)
                self.assertEqual(
                    "--harbor-shell-approval" in command,
                    expected_mode == "full-access",
                )
                self.assertEqual(
                    env.get("CODELIA_HARBOR_SHELL_APPROVAL"),
                    "1" if expected_mode == "full-access" else None,
                )
                self.assertEqual(context.metadata["sandbox_mode_requested"], expected_mode)
                self.assertEqual(context.metadata["approval_mode"], options.get("approval_mode"))

    async def test_unknown_environment_rejects_explicit_full_access(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent = CodeliaInstalledAgent(logs_dir=Path(tmp), sandbox_mode="full-access")
            environment = FakeEnvironment("custom")

            with self.assertRaisesRegex(ValueError, "Harbor-managed trial"):
                await agent.run("Create the required output.", environment, SimpleNamespace(metadata={}))

        self.assertEqual(environment.exec_calls, [])

    async def test_run_forwards_zai_api_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent = CodeliaInstalledAgent(logs_dir=Path(tmp))
            environment = FakeEnvironment()
            context = SimpleNamespace(metadata={})

            with patch.dict("os.environ", {"ZAI_API_KEY": "test-zai-key"}):
                await agent.run("Create the required output.", environment, context)

        self.assertEqual(
            environment.exec_calls[0]["env"]["ZAI_API_KEY"], "test-zai-key"
        )

    async def test_run_forwards_moonshot_api_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent = CodeliaInstalledAgent(logs_dir=Path(tmp))
            environment = FakeEnvironment()
            context = SimpleNamespace(metadata={})

            with patch.dict(
                "os.environ", {"MOONSHOT_API_KEY": "test-moonshot-key"}
            ):
                await agent.run("Create the required output.", environment, context)

        self.assertEqual(
            environment.exec_calls[0]["env"]["MOONSHOT_API_KEY"],
            "test-moonshot-key",
        )

    async def test_run_forwards_only_selected_provider_api_key(self) -> None:
        cases = (
            ("google/gemini-helium", "GEMINI_API_KEY", "test-gemini-key"),
            ("google/gemini-helium", "GOOGLE_API_KEY", "test-google-key"),
            ("deepseek/deepseek-flash", "DEEPSEEK_API_KEY", "test-deepseek-key"),
            ("xai/grok-4", "XAI_API_KEY", "test-xai-key"),
        )
        all_keys = {
            "OPENAI_API_KEY": "test-openai-key",
            "ANTHROPIC_API_KEY": "test-anthropic-key",
            "OPENROUTER_API_KEY": "test-openrouter-key",
            "GOOGLE_API_KEY": "test-google-key",
            "GEMINI_API_KEY": "test-gemini-key",
            "DEEPSEEK_API_KEY": "test-deepseek-key",
            "MOONSHOT_API_KEY": "test-moonshot-key",
            "ZAI_API_KEY": "test-zai-key",
            "XAI_API_KEY": "test-xai-key",
        }
        for model_name, expected_key, expected_value in cases:
            with self.subTest(model=model_name, key=expected_key):
                with tempfile.TemporaryDirectory() as tmp:
                    agent = CodeliaInstalledAgent(
                        logs_dir=Path(tmp),
                        model_name=model_name,
                        reasoning="max",
                    )
                    environment = FakeEnvironment()
                    context = SimpleNamespace(metadata={})

                    with patch.dict("os.environ", all_keys, clear=False):
                        await agent.run("Solve task.", environment, context)

                run_env = environment.exec_calls[-1]["env"]
                self.assertEqual(run_env[expected_key], expected_value)
                self.assertEqual(context.metadata["reasoning"], "max")
                self.assertNotIn("OPENAI_API_KEY", run_env)
                self.assertNotIn("ANTHROPIC_API_KEY", run_env)

    async def test_setup_can_install_uploaded_local_npm_tarballs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            package_file = Path(tmp) / "codelia-cli.tgz"
            package_file.write_text("fake package", encoding="utf-8")
            agent = CodeliaInstalledAgent(
                logs_dir=Path(tmp),
                codelia_npm_package_files=str(package_file),
                system_prompt_file=None,
            )
            environment = FakeEnvironment()

            await agent.setup(environment)

        self.assertIn(
            (package_file, "/root/.codelia-install/codelia-cli.tgz"),
            environment.uploads,
        )
        self.assertEqual(environment.exec_calls[0]["user"], "root")
        self.assertEqual(environment.exec_calls[1]["user"], "root")
        self.assertIn(
            "npm install -g /root/.codelia-install/codelia-cli.tgz",
            environment.exec_calls[1]["command"],
        )
        self.assertIn("/opt/codelia-nvm", environment.exec_calls[0]["command"])
        self.assertIn('"$node_major" -ge 25', environment.exec_calls[0]["command"])
        self.assertNotIn("codelia --version || true", environment.exec_calls[1]["command"])
        self.assertNotIn("chmod a+rwx /logs/agent", environment.exec_calls[0]["command"])
        self.assertIn("test -w /logs/agent", environment.exec_calls[-1]["command"])
        self.assertNotIn("user", environment.exec_calls[-1])

    async def test_setup_uploads_auth_to_agent_home_credentials_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            auth_file = Path(tmp) / "auth.json"
            auth_file.write_text('{"version": 2, "providers": {}}', encoding="utf-8")
            agent = CodeliaInstalledAgent(
                logs_dir=Path(tmp),
                auth_file=str(auth_file),
            )
            environment = FakeEnvironment(
                environment_type=FakeEnvironmentType.MODAL,
                agent_home="/home/agent",
                agent_owner="1000:1000",
            )

            await agent.setup(environment)

        self.assertIn(
            (auth_file, "/home/agent/.codelia/credentials/auth.json"),
            environment.uploads,
        )
        chown_calls = [
            call
            for call in environment.exec_calls
            if "chown 1000:1000 /home/agent/.codelia/credentials/auth.json"
            in str(call["command"])
        ]
        self.assertEqual(len(chown_calls), 1)
        self.assertEqual(chown_calls[0]["user"], "root")
        for call in environment.exec_calls:
            self.assertNotIn("chown -R", str(call["command"]))
        read_checks = [
            call
            for call in environment.exec_calls
            if "test -r /home/agent/.codelia/credentials/auth.json"
            in str(call["command"])
        ]
        self.assertEqual(len(read_checks), 1)
        self.assertNotIn("user", read_checks[0])

    async def test_setup_rejects_missing_auth_file_and_invalid_agent_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_auth = Path(tmp) / "missing-auth.json"
            agent = CodeliaInstalledAgent(
                logs_dir=Path(tmp),
                auth_file=str(missing_auth),
                system_prompt_file=None,
            )
            missing_env = FakeEnvironment()
            with self.assertRaisesRegex(RuntimeError, "Keychain"):
                await agent.setup(missing_env)
            # Fail fast before running any container prep/install commands.
            self.assertEqual(missing_env.exec_calls, [])

            valid_auth = Path(tmp) / "auth.json"
            valid_auth.write_text('{"version": 2, "providers": {}}', encoding="utf-8")
            agent_valid = CodeliaInstalledAgent(
                logs_dir=Path(tmp),
                auth_file=str(valid_auth),
                system_prompt_file=None,
            )
            for env in (
                FakeEnvironment(home_return_code=1),
                FakeEnvironment(agent_home="", agent_owner=""),
                FakeEnvironment(agent_home="relative/home", agent_owner="1000:1000"),
                FakeEnvironment(agent_home="/home/../root", agent_owner="1000:1000"),
                FakeEnvironment(agent_home="/logs", agent_owner="1000:1000"),
                FakeEnvironment(agent_home="/logs/agent", agent_owner="1000:1000"),
                FakeEnvironment(
                    home_stdout_override="banner\n/home/agent\n1000:1000\n"
                ),
                FakeEnvironment(agent_home="/home/agent", agent_owner="bad:owner"),
            ):
                with self.subTest(
                    home=env.agent_home,
                    owner=env.agent_owner,
                    rc=env.home_return_code,
                    raw=env.home_stdout_override,
                ):
                    with self.assertRaises(RuntimeError):
                        await agent_valid.setup(env)
                    self.assertEqual(env.uploads, [])

    async def test_setup_fails_when_agent_verification_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            agent = CodeliaInstalledAgent(
                logs_dir=Path(tmp),
                system_prompt_file=None,
            )
            environment = FakeEnvironment(verify_return_code=1)
            with self.assertRaisesRegex(RuntimeError, "agent user verification failed"):
                await agent.setup(environment)

    async def test_enum_managed_environments_and_pinned_version(self) -> None:
        for env_type in (FakeEnvironmentType.MODAL, FakeEnvironmentType.PODMAN):
            with self.subTest(env_type=env_type):
                with tempfile.TemporaryDirectory() as tmp:
                    agent = CodeliaInstalledAgent(
                        logs_dir=Path(tmp),
                        codelia_npm_version="0.2.0",
                    )
                    environment = FakeEnvironment(environment_type=env_type)
                    context = SimpleNamespace(metadata={})

                    self.assertEqual(agent.version(), "0.2.0")
                    await agent.run("Solve task.", environment, context)

                command = environment.exec_calls[0]["command"]
                env = environment.exec_calls[0]["env"]
                self.assertEqual(env["CODELIA_AUTH_STORAGE"], "file")
                self.assertIn("--sandbox-mode full-access", command)
                self.assertIn("--harbor-shell-approval", command)
                self.assertNotIn("in /app", command)

    async def test_run_and_post_run_populate_token_metrics_from_atif_trajectory(self) -> None:
        sample_trajectory = (
            '{"schema_version":"ATIF-v1.6","final_metrics":{'
            '"total_prompt_tokens":2929349,'
            '"total_cached_tokens":2844148,'
            '"total_completion_tokens":25123,'
            '"total_cost_usd":0.353'
            "}}"
        )
        # 1. Local bind-mounted trajectory.json present in logs_dir
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            (logs_dir / "trajectory.json").write_text(sample_trajectory, encoding="utf-8")
            agent = CodeliaInstalledAgent(logs_dir=logs_dir)
            environment = FakeEnvironment()
            context = SimpleNamespace(
                n_input_tokens=None,
                n_cache_tokens=None,
                n_output_tokens=None,
                cost_usd=None,
                metadata=None,
            )

            await agent.run("Solve task.", environment, context)

            self.assertEqual(context.n_input_tokens, 2929349)
            self.assertEqual(context.n_cache_tokens, 2844148)
            self.assertEqual(context.n_output_tokens, 25123)
            self.assertAlmostEqual(context.cost_usd, 0.353)
            self.assertEqual(environment.downloads, [])

        # 2. Remote sandbox downloads trajectory.json when not bind-mounted locally
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            agent = CodeliaInstalledAgent(logs_dir=logs_dir)
            environment = FakeEnvironment(
                environment_type=FakeEnvironmentType.MODAL,
                remote_trajectory_json=sample_trajectory,
            )
            context = SimpleNamespace(
                n_input_tokens=None,
                n_cache_tokens=None,
                n_output_tokens=None,
                cost_usd=None,
                metadata=None,
            )

            await agent.run("Solve task.", environment, context)

            self.assertEqual(
                environment.downloads,
                [("/logs/agent/trajectory.json", logs_dir / "trajectory.json")],
            )
            self.assertEqual(context.n_input_tokens, 2929349)
            self.assertEqual(context.n_cache_tokens, 2844148)
            self.assertEqual(context.n_output_tokens, 25123)
            self.assertAlmostEqual(context.cost_usd, 0.353)

        # 3. Post-run backfill (e.g. after timeout) reads downloaded trajectory.json
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = Path(tmp)
            (logs_dir / "trajectory.json").write_text(sample_trajectory, encoding="utf-8")
            agent = CodeliaInstalledAgent(logs_dir=logs_dir)
            context = SimpleNamespace(
                n_input_tokens=None,
                n_cache_tokens=None,
                n_output_tokens=None,
                cost_usd=None,
                metadata=None,
            )

            agent.populate_context_post_run(context)

            self.assertEqual(context.n_input_tokens, 2929349)
            self.assertEqual(context.n_cache_tokens, 2844148)
            self.assertEqual(context.n_output_tokens, 25123)
            self.assertAlmostEqual(context.cost_usd, 0.353)


if __name__ == "__main__":
    unittest.main()
