# Notebooks GPU Gratuitos — Teslangel OpenPilot + MetaDrive

Esta carpeta contiene los notebooks listos para ejecutar **commaai/openpilot** y el simulador **MetaDrive** con GPU gratuita en la nube y enviar telemetría en tiempo real hacia tu **Hugging Face Space** (`app/server.py`) y tu puente local **MuJoCo Studio** (`robotics_bridge`).

---

## 1. Google Colab (NVIDIA T4 16 GB VRAM)

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/AngelTroncoso/teslangel/blob/main/notebooks/openpilot_colab_gpu.ipynb)

- **Enlace directo**: `https://colab.research.google.com/github/AngelTroncoso/teslangel/blob/main/notebooks/openpilot_colab_gpu.ipynb`
- **Archivo**: [`openpilot_colab_gpu.ipynb`](openpilot_colab_gpu.ipynb)
- **Flujo incluido**:
  1. Verificación de `nvidia-smi`, RAM y disco disponible en `/content`.
  2. Clonación de `AngelTroncoso/teslangel` y ejecución de `scripts/clone_openpilot.sh --mode sim` (`--filter=blob:none --recurse-submodules --also-filter-submodules`).
  3. Instalación con `tools/op.sh setup`, activación de `.venv` y compilación `scons -u -j$(nproc)`.
  4. Prueba del puente MetaDrive con `python tools/sim/tests/test_metadrive_bridge.py` bajo `Xvfb`.
  5. Lanzamiento offscreen de `tools/sim/launch_openpilot.sh` + `tools/sim/run_bridge.py`, túnel opcional con `cloudflared`, y streaming WebSocket/HTTP hacia `HF_SPACE_URL`.

---

## 2. Kaggle Notebooks (NVIDIA T4 / P100 GPU)

- **Notebook publicado**: [`https://www.kaggle.com/code/angeltroncoso/teslangel-openpilot-metadrive-gpu`](https://www.kaggle.com/code/angeltroncoso/teslangel-openpilot-metadrive-gpu)
- **Archivo fuente**: [`openpilot_kaggle_gpu.ipynb`](openpilot_kaggle_gpu.ipynb)
- **Cómo importarlo en Kaggle**:
  1. Entra a [kaggle.com/code](https://www.kaggle.com/code) y haz clic en **New Notebook**.
  2. En el menú superior elige **File → Import Notebook**.
  3. Selecciona la pestaña **GitHub**, busca el repositorio `AngelTroncoso/teslangel` (rama `main`) y elige `notebooks/openpilot_kaggle_gpu.ipynb` (o sube el `.ipynb` descargado).
  4. En el panel derecho (**Notebook Settings**):
     - **Accelerator**: selecciona **GPU T4 x2** o **GPU P100**.
     - **Internet**: cámbialo a **ON**.

---

## 3. Advertencias de Disco y GPU (Colab vs Kaggle)

| Entorno | GPU Gratuita | Límite de Disco / Cuota | Estrategia aplicada en el notebook |
| :--- | :--- | :--- | :--- |
| **Google Colab** | NVIDIA T4 (16 GB VRAM) | ~78–112 GB efímeros en `/content`; desconexión por inactividad | Clonación `sim` blobless en `/content/openpilot` + `Xvfb :99` |
| **Kaggle Notebooks** | T4 x2 (16 GB) o P100 (16 GB) | `/kaggle/working` limitado a **~20 GB** persistentes por sesión | Clonación en `/tmp/openpilot` con `--mode sim --shallow --skip-lfs` (`--depth 1` + `GIT_LFS_SKIP_SMUDGE=1`) y `git lfs pull` selectivo solo para modelos de simulación (`selfdrive/modeld/models/*`, `selfdrive/locationd/models/*`, `tools/sim/*`, `*.onnx`, `*.pkl`) |

### Notas importantes
- **Tiempo de setup**: la primera ejecución de `tools/op.sh setup` y `scons -u -j$(nproc)` tarda aproximadamente **10–15 minutos**; evita cerrar la pestaña mientras compila.
- **Compatibilidad de OS**: `tools/op.sh setup` está optimizado para Ubuntu x86_64. El notebook verifica `/etc/os-release` y `scripts/check_openpilot_env.py` al inicio.
- **No uses `/kaggle/working` para artefactos pesados**: en Kaggle, mantener `teslangel` (<10 MB) en `/kaggle/working` y `openpilot` + logs en `/tmp` evita superar el límite de 20 GB.

---

## 4. Cómo enlazar `HF_SPACE_URL` para compartir telemetría en vivo

El servidor central en Hugging Face Spaces (`app/server.py`, puerto `7860`) actúa como hub WebSocket/REST entre el notebook GPU en la nube y **MuJoCo Studio** en tu PC local:

```text
Colab / Kaggle GPU (OpenPilot + MetaDrive)
   │  wss://<tu-espacio>.hf.space/ws/telemetry?role=publisher
   │  (o POST https://<tu-espacio>.hf.space/api/telemetry)
   ▼
Hugging Face Space (FastAPI Hub + Dashboard web en /)
   │  wss://<tu-espacio>.hf.space/ws/telemetry?role=subscriber
   ▼
PC Local Windows — MuJoCo Studio (robotics_bridge)
```

### Pasos para conectarlo
1. **En el notebook (Colab o Kaggle)**, ve a la celda de **Streaming de telemetría** y verifica la variable (apunta por defecto a Render Free, o a `TESLANGEL_TUNNEL_URL` si activaste `ENABLE_CLOUDFLARED = True`):
   ```python
   HF_SPACE_URL = "https://teslangel-openpilot-hub.onrender.com"
   ```
   El notebook convierte automáticamente `https://` a `wss://` y publica tramas JSON con el formato:
   ```json
   {
     "vEgo": 24.5,
     "aEgo": 0.42,
     "steeringAngleDeg": -11.3,
     "laneCurvature": -0.0021,
     "engaged": true,
     "leadDistance": 35.0,
     "source": "colab-t4",
     "timestamp": 1735000000.0
   }
   ```
2. **En tu navegador**: abre `https://<tu-usuario>-<tu-space>.hf.space` para ver la telemetría en vivo y las gráficas en el dashboard.
3. **En tu PC local (MuJoCo Studio)**: inicia `robotics_bridge` apuntando `WS_URL` / `WebSocketTelemetryReceiver` a:
   ```text
   wss://<tu-usuario>-<tu-space>.hf.space/ws/telemetry?role=subscriber
   ```
   (o usa el túnel opcional `cloudflared` del notebook si deseas conectar directamente sin pasar por Hugging Face Space).
