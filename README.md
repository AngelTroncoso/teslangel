---
title: Teslangel OpenPilot Cloud Hub
emoji: 🚗
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

# teslangel — un ángel al volante

Arquitectura compartida 100% gratuita en la nube para ejecutar, simular y visualizar **commaai/openpilot** sin descargar decenas de gigabytes en disco local ni requerir GPU propia.

## Arquitectura compartida en la nube

| Capa | Plataforma gratuita | Rol en la arquitectura | Límites clave |
| :--- | :--- | :--- | :--- |
| **Código y Orquestación** | **GitHub** (`AngelTroncoso/teslangel`, rama `main`) | Almacena el servidor web, scripts de clonado dinámico, notebooks GPU, bridge de MuJoCo y workflows CI/CD (nunca el repo completo de `openpilot`). | Repositorio ligero (< 5 MB) |
| **Registro de Contenedores** | **GHCR** (`ghcr.io/angeltroncoso/teslangel-openpilot:latest`) | Imagen Ubuntu 24.04 compilada automáticamente desde GitHub Actions con `docker/build-push-action`. | `ubuntu-latest` con limpieza de disco previa |
| **Hub Web & Telemetría** | **Hugging Face Spaces** (`AngelGabrielTroncoso/teslangel-openpilot`, `sdk: static`) + **Render/Koyeb Free** (`app/server.py`, puerto `7860`) | HF Static Space publica el portal web en `$0` (HF `cpu-basic` Docker requiere PRO -> `402`); Render/Koyeb Free o un túnel `trycloudflare.com` en Colab/Kaggle ejecutan FastAPI + WebSocket (`/ws/telemetry`, `/api/telemetry`, `/api/cars`). | HF Static gratis; Render/Koyeb 512 MB RAM sin tarjeta |
| **Cómputo GPU & MetaDrive** | **Google Colab** (`notebooks/openpilot_colab_gpu.ipynb`) y **Kaggle** (`angeltroncoso/teslangel-openpilot-metadrive-gpu`) | Clonan `commaai/openpilot` dinámicamente (`--filter=blob:none`), compilan con `scons -u`, ejecutan el puente MetaDrive y emiten telemetría JSON al hub WebSocket (o levantan su propio hub vía `cloudflared`). | Colab: T4 16 GB VRAM · Kaggle: T4/P100 (`/tmp/openpilot` para respetar 20 GB en `/kaggle/working`) |
| **Simulación Física Local** | **MuJoCo Studio Bridge** (`robotics_bridge/`) | Suscriptor WebSocket / UDP (`127.0.0.1:9877`) que traduce la telemetría de OpenPilot (`vEgo`, `aEgo`, `steeringAngleDeg`, `laneCurvature`, `engaged`) a un vehículo articulado de 4 ruedas en `mujoco>=4.0.1`. | Venv aislado fuera de OneDrive (`C:\Users\angel\.venvs\mujoco-studio`) |
| **Portal Web Estático** | **GitHub Pages** (`docs/index.html`) | Consola web gratuita conectada por CORS/WSS a Hugging Face Spaces, Render, Koyeb o túneles `trycloudflare.com`, con lanzadores 1-clic a Colab/Kaggle. | Estático CDN global ($0) |
| **Mirrors Web Docker** | **Render Free** (`render.yaml`) & **Koyeb Free** (`docker/Dockerfile.lite`) | Réplicas ligeras (~220 MB, sin clonado en boot) listas para respaldo 1-clic sin tarjeta de crédito. | 512 MB RAM (sleep por inactividad) |
| **Monitor Keep-Alive** | **GitHub Actions Cron** (`.github/workflows/keepalive-monitor.yml`) | Sondea `/health` cada 6 h en HF Space y mirrors gratuitos para mantener disponibilidad. | 100% gratis en repo público |
| **Desarrollo en la Nube** | **GitHub Codespaces** (`.devcontainer/devcontainer.json`) | Entorno Ubuntu 24.04 con Docker-in-Docker, Python 3.12 y Git LFS listo para compilar o depurar el contenedor. | 120 core-hours/mes |

```text
  [Google Colab / Kaggle GPU] ──(MetaDrive + OpenPilot)──▶ WSS / POST /api/telemetry
                                                                    │
                                                                    ▼
  [GitHub (main)] ──(Actions CI/CD)──▶ [GHCR] & [HF Spaces :7860 (FastAPI + noVNC)]
                                                                    │
                                                                    ▼
                                        [MuJoCo Studio Local Bridge (UDP 9877 / WS)]
```

## Clonado dinámico de `commaai/openpilot`

Para mantener el repositorio rápido y compatible con entornos de disco limitado (Windows OneDrive, Kaggle y HF Spaces), `commaai/openpilot` **no se incluye** dentro de este repositorio; se clona bajo demanda mediante [`scripts/clone_openpilot.sh`](scripts/clone_openpilot.sh):

- `light` (por defecto en Docker/HF Spaces): `GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none https://github.com/commaai/openpilot.git` (~150–300 MB).
- `sim` (recomendado en Colab/Kaggle): `git clone --filter=blob:none --recurse-submodules --also-filter-submodules ...` (en Kaggle usar `--shallow` hacia `/tmp/openpilot`).
- `full`: clonado completo con submódulos y `git lfs pull` (solo en máquinas con >= 15 GB libres).

Variables de entorno soportadas por el contenedor ([`Dockerfile`](Dockerfile) y [`docker/entrypoint.sh`](docker/entrypoint.sh)):

- `PORT` (por defecto `7860`): puerto HTTP/WebSocket expuesto por `uvicorn app.server:app`.
- `OPENPILOT_DIR` (por defecto `/opt/openpilot`): directorio donde reside o se clona `openpilot`.
- `OPENPILOT_CLONE_MODE` (por defecto `light`): modo pasado a `scripts/clone_openpilot.sh`.
- `AUTO_CLONE_ON_START` (`1` por defecto): ejecuta `scripts/clone_openpilot.sh` al arrancar si `${OPENPILOT_DIR}/.git` no existe.
- `ALLOW_RUNTIME_CLONE` (`1` en contenedor): habilita el endpoint `POST /api/clone` desde el dashboard web.
- `ENABLE_NOVNC` (`0` por defecto): si es `1`, inicia `Xvfb`, `x11vnc` y `novnc`/`websockify` en el puerto `6080` con OpenGL por software (`LIBGL_ALWAYS_SOFTWARE=1`).

## Ejecución rápida con Docker / GHCR

```bash
# Ejecutar imagen publicada en GHCR
docker run --rm -p 7860:7860 ghcr.io/angeltroncoso/teslangel-openpilot:latest

# Construcción local ligera (sin clonar openpilot durante el build)
docker build --build-arg CLONE_ON_BUILD=none -t teslangel-openpilot .
docker run --rm -p 7860:7860 -e AUTO_CLONE_ON_START=0 teslangel-openpilot
```

## Despliegue automático (GitHub Actions + Hugging Face)

1. **GHCR** ([`.github/workflows/docker-ghcr.yml`](.github/workflows/docker-ghcr.yml)): en cada `push` a `main`/`master` (o disparo manual), libera espacio en `ubuntu-latest` (elimina `.NET`, `Android SDK`, `GHC`, `CodeQL` y swap), construye la imagen con Buildx y la publica en `ghcr.io/angeltroncoso/teslangel-openpilot:latest` usando `GITHUB_TOKEN`.
2. **Hugging Face Spaces** ([`.github/workflows/sync-huggingface.yml`](.github/workflows/sync-huggingface.yml)): sincroniza automáticamente el portal estático (`docs/index.html` -> `index.html`) hacia `AngelGabrielTroncoso/teslangel-openpilot` (`sdk: static` gratuito) cuando está configurado `secrets.HF_TOKEN` en GitHub.
3. **Kaggle Notebook GPU**: publicado en [`angeltroncoso/teslangel-openpilot-metadrive-gpu`](https://www.kaggle.com/code/angeltroncoso/teslangel-openpilot-metadrive-gpu) desde [`notebooks/openpilot_kaggle_gpu.ipynb`](notebooks/openpilot_kaggle_gpu.ipynb).
4. **GitHub Pages** ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)): publica `docs/index.html` en `https://angeltroncoso.github.io/teslangel/` como portal multi-cloud gratuito.
5. **Render / Koyeb (Backends Docker WebSocket gratuitos sin tarjeta)**: usa [`render.yaml`](render.yaml) (apunta a [`docker/Dockerfile.lite`](docker/Dockerfile.lite)) o la imagen pública `ghcr.io/angeltroncoso/teslangel-openpilot:latest` con `AUTO_CLONE_ON_START=0`.

## Estructura del proyecto

- [`app/`](app/): servidor FastAPI + dashboard web + hub WebSocket (`/health`, `/api/cars`, `/api/clone`, `/api/telemetry`, `/ws/telemetry`).
- [`docker/entrypoint.sh`](docker/entrypoint.sh) y [`Dockerfile`](Dockerfile): contenedor Ubuntu 24.04 compatible con usuario no-root UID `1000` en Hugging Face Spaces.
- [`scripts/`](scripts/): utilidades de clonado dinámico (`clone_openpilot.sh`) e inspección de hardware/disco (`check_openpilot_env.py`).
- [`notebooks/`](notebooks/): cuadernos listos para Google Colab y Kaggle GPU con envío de telemetría en vivo.
- [`robotics_bridge/`](robotics_bridge/): adaptador de telemetría OpenPilot y escena procedural `MjSpec` para MuJoCo Studio.
- [`tests/`](tests/): pruebas unitarias del servidor FastAPI, scripts y adaptador/escena MuJoCo.
