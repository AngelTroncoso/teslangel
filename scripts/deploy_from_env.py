#!/usr/bin/env python3
"""Deploy Teslangel across Hugging Face Spaces, Kaggle, and GitHub using .env."""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
import sys
from typing import Any

import httpx

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_GITHUB_REPO = "AngelTroncoso/teslangel"
DEFAULT_SPACE_NAME = "teslangel-openpilot"


def load_dotenv_file(env_path: Path) -> dict[str, str]:
    """Parse a .env file into a dict without mutating or printing secrets."""
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    for raw_line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in {"'", '"'}:
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def resolve_config(env_path: Path | None = None) -> dict[str, str]:
    """Merge .env file values with process environment (process env takes priority)."""
    path = env_path or (REPO_ROOT / ".env")
    cfg = load_dotenv_file(path)
    for key in (
        "HF_TOKEN",
        "HF_SPACE_ID",
        "HF_SPACE_URL",
        "GITHUB_TOKEN",
        "GITHUB_REPO",
        "KAGGLE_USERNAME",
        "KAGGLE_KEY",
        "RENDER_URL",
        "KOYEB_URL",
    ):
        env_val = os.environ.get(key)
        if env_val is not None and env_val.strip():
            cfg[key] = env_val.strip()

    kaggle_json = Path.home() / ".kaggle" / "kaggle.json"
    if (not cfg.get("KAGGLE_USERNAME") or not cfg.get("KAGGLE_KEY")) and kaggle_json.is_file():
        try:
            kdata = json.loads(kaggle_json.read_text(encoding="utf-8"))
            cfg.setdefault("KAGGLE_USERNAME", str(kdata.get("username", "")).strip())
            cfg.setdefault("KAGGLE_KEY", str(kdata.get("key", "")).strip())
        except (OSError, ValueError):
            pass
    return cfg


def build_kaggle_push_payload(username: str, notebook_path: Path, *, include_new_title: bool = True) -> dict[str, Any]:
    """Build the Kaggle v1 /kernels/push JSON payload for the GPU notebook."""
    nb_text = notebook_path.read_text(encoding="utf-8")
    payload: dict[str, Any] = {
        "slug": f"{username}/teslangel-openpilot-metadrive-gpu",
        "text": nb_text,
        "language": "python",
        "kernelType": "notebook",
        "enableGpu": True,
        "enableInternet": True,
        "isPrivate": False,
        "datasetSources": [],
        "competitionSources": [],
        "kernelSources": [],
    }
    if include_new_title:
        payload["newTitle"] = "Teslangel OpenPilot MetaDrive GPU"
    return payload


def space_id_to_runtime_url(space_id: str, *, sdk: str = "docker") -> str:
    """Convert Hugging Face 'Owner/space-name' to its runtime subdomain URL."""
    owner, name = space_id.split("/", 1)
    slug = f"{owner}-{name}".lower().replace("_", "-").replace(".", "-")
    suffix = "static.hf.space" if sdk == "static" else "hf.space"
    return f"https://{slug}.{suffix}"


def deploy_huggingface(cfg: dict[str, str], *, dry_run: bool = False) -> dict[str, Any]:
    """Create and upload the Hugging Face Space (Docker for PRO, free Static portal otherwise)."""
    token = cfg.get("HF_TOKEN", "").strip()
    if not token:
        return {"status": "skipped", "reason": "HF_TOKEN not set"}

    import tempfile
    from huggingface_hub import HfApi  # type: ignore
    from huggingface_hub.errors import HfHubHTTPError  # type: ignore

    api = HfApi(token=token)
    who = api.whoami()
    hf_user = str(who.get("name", "")).strip() or "AngelGabrielTroncoso"
    is_pro = bool(who.get("isPro", False))
    space_id = cfg.get("HF_SPACE_ID", "").strip() or f"{hf_user}/{DEFAULT_SPACE_NAME}"
    if "/" not in space_id:
        space_id = f"{hf_user}/{space_id}"

    if dry_run:
        sdk_guess = "docker" if is_pro else "static"
        return {
            "status": "dry-run",
            "sdk": sdk_guess,
            "hf_user": hf_user,
            "space_id": space_id,
            "space_url": f"https://huggingface.co/spaces/{space_id}",
            "runtime_url": space_id_to_runtime_url(space_id, sdk=sdk_guess),
        }

    ignore = [
        ".git",
        ".git/*",
        ".env",
        ".env.*",
        "__pycache__",
        "__pycache__/*",
        "**/__pycache__/*",
        ".venv",
        ".venv/*",
        "venv",
        "venv/*",
        "*.pyc",
        ".pytest_cache",
        ".pytest_cache/*",
        "openpilot",
        "openpilot/*",
    ]

    use_docker = is_pro
    note = None
    if use_docker:
        try:
            api.create_repo(
                repo_id=space_id,
                repo_type="space",
                space_sdk="docker",
                exist_ok=True,
                private=False,
            )
            api.upload_folder(
                folder_path=str(REPO_ROOT),
                repo_id=space_id,
                repo_type="space",
                ignore_patterns=ignore,
                commit_message="Deploy Teslangel OpenPilot Cloud Hub (Docker)",
            )
            sdk_used = "docker"
        except HfHubHTTPError as exc:
            if exc.response is None or exc.response.status_code != 402:
                raise
            use_docker = False

    if not use_docker:
        # Free accounts without HF PRO have cpu-basic limit=0 on Docker/Gradio; Static Spaces are 100% free.
        api.create_repo(
            repo_id=space_id,
            repo_type="space",
            space_sdk="static",
            exist_ok=True,
            private=False,
        )
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            static_readme = (
                "---\n"
                "title: Teslangel OpenPilot Cloud Hub\n"
                "emoji: 🚗\n"
                "colorFrom: blue\n"
                "colorTo: indigo\n"
                "sdk: static\n"
                "app_file: index.html\n"
                "pinned: false\n"
                "---\n\n"
                "# Teslangel OpenPilot Cloud Portal (Static Space)\n\n"
                "Portal web gratuito en Hugging Face Spaces conectado a Render/Koyeb Free, "
                "Google Colab T4, Kaggle GPU y MuJoCo Studio.\n"
            )
            (tmp_dir / "README.md").write_text(static_readme, encoding="utf-8", newline="\n")
            (tmp_dir / "index.html").write_text(
                (REPO_ROOT / "docs" / "index.html").read_text(encoding="utf-8"),
                encoding="utf-8",
                newline="\n",
            )
            api.upload_folder(
                folder_path=str(tmp_dir),
                repo_id=space_id,
                repo_type="space",
                delete_patterns=["*"],
                commit_message="Deploy Teslangel static multi-cloud portal (HF free tier)",
            )
        sdk_used = "static"
        note = "HF account is free tier (cpu-basic limit=0 for new Docker Spaces); deployed active Static Space portal."

    res: dict[str, Any] = {
        "status": "deployed",
        "sdk": sdk_used,
        "hf_user": hf_user,
        "space_id": space_id,
        "space_url": f"https://huggingface.co/spaces/{space_id}",
        "runtime_url": space_id_to_runtime_url(space_id, sdk=sdk_used),
    }
    if note:
        res["note"] = note
    return res


def deploy_kaggle(cfg: dict[str, str], *, dry_run: bool = False) -> dict[str, Any]:
    """Push notebooks/openpilot_kaggle_gpu.ipynb to Kaggle via v1 REST API."""
    username = cfg.get("KAGGLE_USERNAME", "").strip()
    key = cfg.get("KAGGLE_KEY", "").strip()
    if not username or not key:
        return {"status": "skipped", "reason": "KAGGLE_USERNAME / KAGGLE_KEY not set"}

    nb_path = REPO_ROOT / "notebooks" / "openpilot_kaggle_gpu.ipynb"
    payload = build_kaggle_push_payload(username, nb_path, include_new_title=False)
    if dry_run:
        return {"status": "dry-run", "slug": payload["slug"]}

    request_kwargs: dict[str, Any] = {"timeout": 30.0}
    if key.startswith("KGAT_"):
        request_kwargs["headers"] = {"Authorization": f"Bearer {key}"}
    else:
        request_kwargs["auth"] = (username, key)

    resp = httpx.post("https://www.kaggle.com/api/v1/kernels/push", json=payload, **request_kwargs)
    if resp.status_code in (400, 404):
        payload_create = build_kaggle_push_payload(username, nb_path, include_new_title=True)
        resp = httpx.post("https://www.kaggle.com/api/v1/kernels/push", json=payload_create, **request_kwargs)

    if resp.status_code >= 400:
        return {"status": "error", "http_status": resp.status_code, "detail": resp.text[:400]}
    body = resp.json()
    return {
        "status": "deployed",
        "slug": payload["slug"],
        "url": body.get("url") or f"https://www.kaggle.com/code/{payload['slug']}",
        "versionNumber": body.get("versionNumber"),
    }


def _upsert_github_variable(
    client: httpx.Client,
    repo: str,
    name: str,
    value: str,
) -> str:
    patch_resp = client.patch(
        f"https://api.github.com/repos/{repo}/actions/variables/{name}",
        json={"name": name, "value": value},
    )
    if patch_resp.status_code in (200, 204):
        return "updated"
    if patch_resp.status_code == 404:
        post_resp = client.post(
            f"https://api.github.com/repos/{repo}/actions/variables",
            json={"name": name, "value": value},
        )
        return "created" if post_resp.status_code in (201, 204) else f"error:{post_resp.status_code}"
    return f"error:{patch_resp.status_code}"


def deploy_github(cfg: dict[str, str], *, dry_run: bool = False) -> dict[str, Any]:
    """Enable GitHub Pages (Actions), upsert Actions vars/secrets, and dispatch workflows."""
    token = cfg.get("GITHUB_TOKEN", "").strip()
    if not token:
        return {"status": "skipped", "reason": "GITHUB_TOKEN not set"}

    repo = cfg.get("GITHUB_REPO", "").strip() or DEFAULT_GITHUB_REPO
    space_id = cfg.get("HF_SPACE_ID", "").strip() or f"AngelGabrielTroncoso/{DEFAULT_SPACE_NAME}"
    space_url = cfg.get("HF_SPACE_URL", "").strip() or space_id_to_runtime_url(space_id)

    if dry_run:
        return {"status": "dry-run", "repo": repo, "space_id": space_id, "space_url": space_url}

    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    result: dict[str, Any] = {"status": "configured", "repo": repo, "variables": {}, "workflows": {}}

    with httpx.Client(headers=headers, timeout=20.0) as client:
        pages_resp = client.post(
            f"https://api.github.com/repos/{repo}/pages",
            json={"build_type": "workflow"},
        )
        if pages_resp.status_code in (201, 204):
            result["pages"] = "enabled"
        elif pages_resp.status_code == 409:
            client.put(
                f"https://api.github.com/repos/{repo}/pages",
                json={"build_type": "workflow"},
            )
            result["pages"] = "already_enabled"
        else:
            result["pages"] = f"error:{pages_resp.status_code}:{pages_resp.text[:200]}"

        vars_to_set = {"HF_SPACE_ID": space_id, "HF_SPACE_URL": space_url}
        for opt_var in ("RENDER_URL", "KOYEB_URL"):
            if cfg.get(opt_var, "").strip():
                vars_to_set[opt_var] = cfg[opt_var].strip()

        for vname, vval in vars_to_set.items():
            result["variables"][vname] = _upsert_github_variable(client, repo, vname, vval)

        hf_token = cfg.get("HF_TOKEN", "").strip()
        if hf_token:
            try:
                from nacl import encoding, public  # type: ignore

                pk_resp = client.get(f"https://api.github.com/repos/{repo}/actions/secrets/public-key")
                if pk_resp.status_code == 200:
                    pk_data = pk_resp.json()
                    pub_key = public.PublicKey(pk_data["key"].encode("utf-8"), encoding.Base64Encoder())
                    sealed = public.SealedBox(pub_key).encrypt(hf_token.encode("utf-8"))
                    sec_resp = client.put(
                        f"https://api.github.com/repos/{repo}/actions/secrets/HF_TOKEN",
                        json={
                            "encrypted_value": base64.b64encode(sealed).decode("utf-8"),
                            "key_id": pk_data["key_id"],
                        },
                    )
                    result["hf_token_secret"] = "uploaded" if sec_resp.status_code in (201, 204) else f"error:{sec_resp.status_code}"
                else:
                    result["hf_token_secret"] = f"error_pubkey:{pk_resp.status_code}"
            except ImportError:
                result["hf_token_secret"] = "skipped_missing_pynacl"

        for wf in ("pages.yml", "sync-huggingface.yml", "keepalive-monitor.yml"):
            if wf == "sync-huggingface.yml" and result.get("hf_token_secret") != "uploaded":
                continue
            disp = client.post(
                f"https://api.github.com/repos/{repo}/actions/workflows/{wf}/dispatches",
                json={"ref": "main"},
            )
            result["workflows"][wf] = "dispatched" if disp.status_code == 204 else f"http:{disp.status_code}"

    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Deploy Teslangel free cloud stack using .env")
    parser.add_argument("--env-file", default=str(REPO_ROOT / ".env"), help="Path to .env file")
    parser.add_argument(
        "--only",
        choices=("all", "huggingface", "kaggle", "github"),
        default="all",
        help="Target platform subset",
    )
    parser.add_argument("--dry-run", action="store_true", help="Resolve targets without uploading")
    args = parser.parse_args(argv)

    cfg = resolve_config(Path(args.env_file))
    summary: dict[str, Any] = {}

    if args.only in ("all", "huggingface"):
        summary["huggingface"] = deploy_huggingface(cfg, dry_run=args.dry_run)
        if summary["huggingface"].get("space_id"):
            cfg["HF_SPACE_ID"] = summary["huggingface"]["space_id"]
            cfg["HF_SPACE_URL"] = summary["huggingface"]["runtime_url"]

    if args.only in ("all", "kaggle"):
        summary["kaggle"] = deploy_kaggle(cfg, dry_run=args.dry_run)

    if args.only in ("all", "github"):
        summary["github"] = deploy_github(cfg, dry_run=args.dry_run)

    json.dump(summary, sys.stdout, indent=2, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
