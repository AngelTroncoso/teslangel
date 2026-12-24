"""Comprehensive unittest suite for Teslangel app/server.py and scripts/."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from app.server import create_app, scan_opendbc_cars  # noqa: E402
from scripts.check_openpilot_env import collect_env_info  # noqa: E402


def _find_bash() -> str | None:
    found = shutil.which("bash")
    if found:
        return found
    for candidate in (
        Path(r"C:\Program Files\Git\bin\bash.exe"),
        Path(r"C:\Program Files\Git\usr\bin\bash.exe"),
    ):
        if candidate.is_file():
            return str(candidate)
    return None


class TestAppServer(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.temp_path = Path(self.temp_dir.name)
        self.missing_op_dir = self.temp_path / "missing_openpilot"
        self.env_patch = patch.dict(
            os.environ,
            {
                "OPENPILOT_DIR": str(self.missing_op_dir),
                "ALLOW_RUNTIME_CLONE": "0",
            },
            clear=False,
        )
        self.env_patch.start()
        self.app = create_app()
        self.client = self.enterContext(TestClient(self.app))

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.temp_dir.cleanup()

    def test_health_endpoint(self) -> None:
        resp = self.client.get("/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data["status"], "ok")
        self.assertFalse(data["openpilot_present"])
        self.assertIn("free_gb", data["disk"])
        self.assertIn("total_gb", data["ram"])
        self.assertIn("websocket_clients", data)
        self.assertEqual(data["websocket_clients"], 0)
        self.assertFalse(data["clone_state"]["allow_runtime_clone"])

    def test_dashboard_html_is_offline_self_contained(self) -> None:
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 200)
        self.assertIn("text/html", resp.headers["content-type"])
        html = resp.text
        self.assertIn("Teslangel OpenPilot Cloud Hub", html)
        self.assertIn("Simulate Demo Telemetry", html)
        self.assertIn("/ws/telemetry", html)
        self.assertIn("MuJoCo", html)
        # Ensure zero external CDN script/stylesheet links that break offline/HF iframe
        self.assertNotIn("<script src=\"http", html.lower())
        self.assertNotIn("<link rel=\"stylesheet\" href=\"http", html.lower())

    def test_api_cars_when_not_cloned(self) -> None:
        resp = self.client.get("/api/cars")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data["cloned"])
        self.assertEqual(data["brands_count"], 0)
        self.assertEqual(data["models_count"], 0)
        self.assertEqual(data["brands"], {})

    def test_api_cars_with_mocked_opendbc(self) -> None:
        mock_op = self.temp_path / "openpilot_mock"
        (mock_op / ".git").mkdir(parents=True)
        toyota_dir = mock_op / "opendbc" / "car" / "toyota"
        tesla_dir = mock_op / "opendbc" / "car" / "tesla"
        dbc_dir = mock_op / "opendbc" / "dbc"
        toyota_dir.mkdir(parents=True)
        tesla_dir.mkdir(parents=True)
        dbc_dir.mkdir(parents=True)

        (toyota_dir / "values.py").write_text(
            'class CAR:\n'
            '  COROLLA_TSS2 = PlatformConfig([CarDocs("Toyota Corolla 2020-24")])\n'
            '  RAV4_HYBRID = PlatformConfig([CarDocs("Toyota RAV4 Hybrid 2021")])\n',
            encoding="utf-8",
        )
        (tesla_dir / "values.py").write_text(
            'class CAR:\n'
            '  TESLA_MODEL_3 = PlatformConfig([CarDocs("Tesla Model 3 2019-23")])\n'
            '  TESLA_MODEL_Y = "TESLA MODEL Y"\n',
            encoding="utf-8",
        )
        (dbc_dir / "hyundai_kia_generic.dbc").write_text("VERSION \"\"\n", encoding="utf-8")

        with patch.dict(os.environ, {"OPENPILOT_DIR": str(mock_op)}):
            resp = self.client.get("/api/cars")
            self.assertEqual(resp.status_code, 200)
            data = resp.json()
            self.assertTrue(data["cloned"])
            self.assertTrue(data["opendbc_present"])
            self.assertEqual(data["total_brands"], 3)
            self.assertEqual(data["total_models"], 5)
            self.assertIn("Toyota Corolla 2020-24", data["brands"]["toyota"])
            self.assertIn("Tesla Model 3 2019-23", data["brands"]["tesla"])
            self.assertIn("hyundai", data["brands"])

            filtered = self.client.get("/api/cars", params={"brand": "toyota", "q": "rav4"}).json()
            self.assertEqual(filtered["brands_count"], 1)
            self.assertEqual(filtered["brands"]["toyota"], ["Toyota RAV4 Hybrid 2021"])

        direct = scan_opendbc_cars(mock_op)
        self.assertTrue(direct["opendbc_present"])

    def test_post_telemetry_and_validation(self) -> None:
        bad = self.client.post("/api/telemetry", json={"vEgo": 999.0})
        self.assertEqual(bad.status_code, 422)

        ok_payload = {
            "vEgo": 26.5,
            "aEgo": 0.4,
            "steeringAngleDeg": -7.25,
            "laneCurvature": 0.0012,
            "engaged": True,
            "source": "colab-t4",
        }
        resp = self.client.post("/api/telemetry", json=ok_payload)
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["telemetry"]["source"], "colab-t4")

        latest = self.client.get("/api/telemetry/latest").json()
        self.assertEqual(latest["total_ingested"], 1)
        self.assertAlmostEqual(latest["latest"]["vEgo"], 26.5)

    def test_websocket_telemetry_pubsub_and_rest_broadcast(self) -> None:
        with self.client.websocket_connect("/ws/telemetry?role=subscriber") as sub_ws:
            health_during = self.client.get("/health").json()
            self.assertEqual(health_during["websocket_clients"], 1)
            self.assertEqual(health_during["subscribers_count"], 1)

            with self.client.websocket_connect("/ws/telemetry?role=publisher") as pub_ws:
                frame = {
                    "vEgo": 22.0,
                    "aEgo": 0.1,
                    "steeringAngleDeg": 4.5,
                    "laneCurvature": 0.0008,
                    "engaged": True,
                    "source": "kaggle-gpu",
                }
                pub_ws.send_json(frame)
                received = sub_ws.receive_json()
                self.assertEqual(received["source"], "kaggle-gpu")
                self.assertAlmostEqual(received["vEgo"], 22.0)
                self.assertAlmostEqual(received["steeringAngleDeg"], 4.5)

            # REST /api/telemetry must also broadcast to active subscribers
            rest_resp = self.client.post(
                "/api/telemetry",
                json={
                    "vEgo": 18.2,
                    "aEgo": -0.3,
                    "steeringAngleDeg": -2.0,
                    "laneCurvature": -0.0004,
                    "engaged": False,
                    "source": "rest-bridge",
                },
            )
            self.assertEqual(rest_resp.status_code, 200)
            received_rest = sub_ws.receive_json()
            self.assertEqual(received_rest["source"], "rest-bridge")
            self.assertFalse(received_rest["engaged"])

            # Ping/pong check
            sub_ws.send_json({"type": "ping"})
            pong = sub_ws.receive_json()
            self.assertEqual(pong["type"], "pong")

        health_after = self.client.get("/health").json()
        self.assertEqual(health_after["websocket_clients"], 0)

    def test_demo_telemetry_endpoint(self) -> None:
        with self.client.websocket_connect("/ws/telemetry?role=subscriber") as sub_ws:
            resp = self.client.post("/api/demo/start", json={"steps": 2, "interval_ms": 20, "source": "unit-demo"})
            self.assertEqual(resp.status_code, 202)
            first = sub_ws.receive_json()
            second = sub_ws.receive_json()
            self.assertEqual(first["source"], "unit-demo")
            self.assertEqual(second["source"], "unit-demo")
            stop_resp = self.client.post("/api/demo/stop")
            self.assertEqual(stop_resp.status_code, 200)

    def test_clone_endpoint_permissions_and_execution(self) -> None:
        # Disabled by default when ALLOW_RUNTIME_CLONE=0
        denied = self.client.post("/api/clone", json={"mode": "light"})
        self.assertEqual(denied.status_code, 403)

        with patch.dict(os.environ, {"ALLOW_RUNTIME_CLONE": "1"}):
            bad_mode = self.client.post("/api/clone", json={"mode": "full"})
            self.assertEqual(bad_mode.status_code, 422)

            mock_proc = AsyncMock()
            mock_proc.stdout.readline = AsyncMock(side_effect=[b"[clone_openpilot] mock ok\n", b""])
            mock_proc.wait = AsyncMock(return_value=0)
            mock_proc.returncode = 0

            with patch("app.server.find_bash_executable", return_value="/bin/bash"):
                with patch("asyncio.create_subprocess_exec", new=AsyncMock(return_value=mock_proc)) as mock_exec:
                    accepted = self.client.post("/api/clone", json={"mode": "sim", "no_pull": True})
                    self.assertEqual(accepted.status_code, 202)
                    self.assertTrue(accepted.json()["accepted"])
                    self.assertEqual(accepted.json()["mode"], "sim")
                    mock_exec.assert_called_once()


class TestScripts(unittest.TestCase):
    def test_check_openpilot_env_module_and_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mock_op = Path(tmp) / "op"
            (mock_op / ".git").mkdir(parents=True)
            (mock_op / "opendbc" / "car").mkdir(parents=True)
            (mock_op / "opendbc" / "car" / "toyota").mkdir()

            info = collect_env_info(mock_op)
            self.assertIn(info["arch"], {"x86_64", "aarch64"})
            self.assertGreater(info["ram_gb"], 0)
            self.assertGreaterEqual(info["free_disk_gb"], 0)
            self.assertTrue(info["openpilot"]["present"])
            self.assertTrue(info["openpilot"]["has_opendbc"])

            proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "scripts" / "check_openpilot_env.py"), "--openpilot-dir", str(mock_op)],
                capture_output=True,
                text=True,
                check=True,
            )
            parsed = json.loads(proc.stdout)
            self.assertEqual(parsed["os"], info["os"])
            self.assertTrue(parsed["openpilot"]["present"])

    def test_clone_openpilot_sh_lf_syntax_and_modes(self) -> None:
        script_path = REPO_ROOT / "scripts" / "clone_openpilot.sh"
        raw_bytes = script_path.read_bytes()
        self.assertNotIn(b"\r\n", raw_bytes, "clone_openpilot.sh must use LF line endings only")

        script_text = raw_bytes.decode("utf-8")
        self.assertTrue(script_text.startswith("#!/usr/bin/env bash\n"))
        self.assertIn("set -euo pipefail", script_text)
        self.assertIn("GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none", script_text)
        self.assertIn("--filter=blob:none --recurse-submodules --also-filter-submodules", script_text)
        self.assertIn("--recurse-submodules", script_text)
        self.assertIn("lfs pull", script_text)
        self.assertIn("pull --ff-only", script_text)
        self.assertIn("tools/op.sh setup", script_text)
        self.assertIn("scons -u", script_text)
        self.assertIn("df -Pk", script_text)

        bash_bin = _find_bash()
        bash_usable = False
        if bash_bin:
            probe = subprocess.run([bash_bin, "-c", "true"], capture_output=True, text=True)
            bash_usable = probe.returncode == 0
        if not bash_usable:
            # Windows AppContainer sandboxes block MSYS2 msys-2.0.dll (\BaseNamedObjects);
            # static LF + command contract checks above still ran, and live bash runs on Linux/unsandboxed hosts.
            return

        # 1. Syntax check
        syntax = subprocess.run([bash_bin, "-n", str(script_path)], capture_output=True, text=True)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        # 2. Help check
        help_res = subprocess.run([bash_bin, str(script_path), "--help"], capture_output=True, text=True)
        self.assertEqual(help_res.returncode, 0, help_res.stderr)
        self.assertIn("Modes:", help_res.stdout)

        # 3. Invalid mode rejected
        bad_res = subprocess.run([bash_bin, str(script_path), "--mode", "invalid"], capture_output=True, text=True)
        self.assertNotEqual(bad_res.returncode, 0)

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "op_target"
            # Pass POSIX-friendly path on Windows Git Bash or standard path on Linux
            target_arg = target.as_posix()

            light_dry = subprocess.run(
                [bash_bin, str(script_path), "--mode", "light", "--target", target_arg, "--min-free-gb", "0", "--dry-run"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(light_dry.returncode, 0, light_dry.stderr)
            self.assertIn("GIT_LFS_SKIP_SMUDGE=1", light_dry.stdout)
            self.assertIn("--depth 1", light_dry.stdout)
            self.assertIn("--filter=blob:none", light_dry.stdout)

            sim_dry = subprocess.run(
                [bash_bin, str(script_path), "--mode", "sim", "--target", target_arg, "--min-free-gb", "0", "--dry-run"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(sim_dry.returncode, 0, sim_dry.stderr)
            self.assertIn("--recurse-submodules", sim_dry.stdout)
            self.assertIn("--also-filter-submodules", sim_dry.stdout)

            full_dry = subprocess.run(
                [bash_bin, str(script_path), "--mode", "full", "--target", target_arg, "--min-free-gb", "0", "--dry-run"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(full_dry.returncode, 0, full_dry.stderr)
            self.assertIn("--recurse-submodules", full_dry.stdout)
            self.assertIn("lfs pull", full_dry.stdout)

            # Existing .git repo handling with --no-pull
            (target / ".git").mkdir(parents=True)
            existing_res = subprocess.run(
                [bash_bin, str(script_path), "--mode", "light", "--target", target_arg, "--min-free-gb", "0", "--no-pull"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(existing_res.returncode, 0, existing_res.stderr)
            self.assertIn("Existing OpenPilot git repository", existing_res.stdout)


class TestDeploymentArtifacts(unittest.TestCase):
    def test_cors_headers_enabled_for_static_portals(self) -> None:
        with patch.dict(os.environ, {"OPENPILOT_DIR": str(Path(tempfile.gettempdir()) / "nonexistent_op")}):
            client = TestClient(create_app())
            resp = client.get("/health", headers={"Origin": "https://angeltroncoso.github.io"})
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.headers.get("access-control-allow-origin"), "*")

    def test_notebooks_valid_json_and_python_syntax(self) -> None:
        import ast

        for name in ("openpilot_colab_gpu.ipynb", "openpilot_kaggle_gpu.ipynb"):
            nb_path = REPO_ROOT / "notebooks" / name
            self.assertTrue(nb_path.is_file(), f"Missing notebook: {nb_path}")
            raw_bytes = nb_path.read_bytes()
            self.assertNotIn(b"\r\n", raw_bytes, f"{name} must use LF line endings")
            nb = json.loads(raw_bytes.decode("utf-8"))
            self.assertEqual(nb.get("nbformat"), 4)
            code_cells = [c for c in nb.get("cells", []) if c.get("cell_type") == "code"]
            self.assertGreaterEqual(len(code_cells), 5)
            for idx, cell in enumerate(code_cells):
                src = "".join(cell.get("source", []))
                compile(src, f"{name}:cell_{idx}", "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)

    def test_static_portal_and_robotics_bridge_cli(self) -> None:
        portal_path = REPO_ROOT / "docs" / "index.html"
        self.assertTrue(portal_path.is_file())
        portal_html = portal_path.read_text(encoding="utf-8")
        self.assertNotIn('<script src="http', portal_html.lower())
        self.assertNotIn('<link rel="stylesheet" href="http', portal_html.lower())
        self.assertIn("openpilot_colab_gpu.ipynb", portal_html)
        self.assertIn("openpilot_kaggle_gpu.ipynb", portal_html)

        from robotics_bridge.openpilot_telemetry_adapter import _parse_host_port

        self.assertEqual(_parse_host_port("127.0.0.1:9877", "127.0.0.1", 9877), ("127.0.0.1", 9877))
        self.assertEqual(_parse_host_port("localhost", "127.0.0.1", 9877), ("localhost", 9877))

    def test_deploy_from_env_parsing_and_kaggle_payload(self) -> None:
        from scripts.deploy_from_env import (
            build_kaggle_push_payload,
            load_dotenv_file,
            space_id_to_runtime_url,
        )

        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                "# comment\nHF_TOKEN='tok_example'\nHF_SPACE_ID=\"AngelGabrielTroncoso/teslangel-openpilot\"\nEMPTY=\n",
                encoding="utf-8",
            )
            parsed = load_dotenv_file(env_file)
            self.assertEqual(parsed["HF_TOKEN"], "tok_example")
            self.assertEqual(parsed["HF_SPACE_ID"], "AngelGabrielTroncoso/teslangel-openpilot")
            self.assertEqual(parsed["EMPTY"], "")

        self.assertEqual(
            space_id_to_runtime_url("AngelGabrielTroncoso/teslangel-openpilot"),
            "https://angelgabrieltroncoso-teslangel-openpilot.hf.space",
        )
        self.assertEqual(
            space_id_to_runtime_url("AngelGabrielTroncoso/teslangel-openpilot", sdk="static"),
            "https://angelgabrieltroncoso-teslangel-openpilot.static.hf.space",
        )
        payload = build_kaggle_push_payload("testuser", REPO_ROOT / "notebooks" / "openpilot_kaggle_gpu.ipynb")
        self.assertEqual(payload["slug"], "testuser/teslangel-openpilot-metadrive-gpu")
        self.assertTrue(payload["enableGpu"])
        self.assertTrue(payload["enableInternet"])
        self.assertEqual(payload["kernelType"], "notebook")

        from scripts.deploy_from_env import deploy_kaggle

        mock_resp = unittest.mock.MagicMock(status_code=200)
        mock_resp.json.return_value = {"url": "https://www.kaggle.com/code/testuser/teslangel-openpilot-metadrive-gpu", "versionNumber": 2}
        with patch("httpx.post", return_value=mock_resp) as mock_post:
            res = deploy_kaggle({"KAGGLE_USERNAME": "testuser", "KAGGLE_KEY": "KGAT_exampletoken"})
            self.assertEqual(res["status"], "deployed")
            self.assertEqual(mock_post.call_args.kwargs["headers"]["Authorization"], "Bearer KGAT_exampletoken")


if __name__ == "__main__":
    unittest.main()
