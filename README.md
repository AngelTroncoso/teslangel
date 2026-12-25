---
title: Teslangel OpenPilot Cloud Hub
emoji: 🚗
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

<div align="center">

# 🚗 Teslangel — OpenPilot Cloak & Cloud Hub

**Un ángel al volante · Arquitectura cloud `$0/mes` para simular, enmascarar y visualizar `commaai/openpilot` en tiempo real**

![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![OpenPilot Cloak](https://img.shields.io/badge/OpenPilot_Cloak-Cloud_Hub-0EA5E9?style=for-the-badge&logo=icloud&logoColor=white)
![WebSocket Telemetry](https://img.shields.io/badge/WebSocket-60_FPS_Telemetry-10B981?style=for-the-badge&logo=socketdotio&logoColor=white)
![Free Tier](https://img.shields.io/badge/Cost-%240%2Fmes_Vercel_%2B_Render-000000?style=for-the-badge&logo=vercel&logoColor=white)
![Colab & Kaggle](https://img.shields.io/badge/GPU-Colab_T4_%26_Kaggle-F9AB00?style=for-the-badge&logo=googlecolab&logoColor=black)
![MuJoCo Bridge](https://img.shields.io/badge/Physics-MuJoCo_4.x_Bridge-6366F1?style=for-the-badge)
![Tests Passing](https://img.shields.io/badge/Tests-8_Passing-22C55E?style=for-the-badge&logo=checkmarx&logoColor=white)

<br />

<p>
  <img
    src="src/assets/images/teslangel_openpilot_banner_1798165711946.jpg"
    alt="Teslangel OpenPilot Cloak — Cámara Frontal Óptica, Trayectoria ADAS y Entorno Urbano"
    width="100%"
  />
</p>

</div>

---

## Qué es **OpenPilot Cloak** del Hub

**OpenPilot Cloak** es la capa de encapsulamiento y desacoplamiento en la nube de **Teslangel**: mantiene el repositorio y el servidor web en menos de unos pocos megabytes mientras delega el código pesado de `commaai/openpilot` a clonados bajo demanda (`--filter=blob:none`, `GIT_LFS_SKIP_SMUDGE=1`) en GPU efímeras o contenedores aislados.

Al mismo tiempo, el **OpenPilot Cloak Hub** (`server.ts` + `docs/`) actúa como **proxy HTTPS/WSS y cabina de observación unificada**:

- Oculta la complejidad de infraestructura y protege la ingesta de telemetría mediante token `INGEST_TOKEN` (validación en tiempo constante `timingSafeEqual`) y lista blanca explícita de CORS.
- Permite operar el sistema desde un portal estático **Vercel / GitHub Pages** conectado a **Render Free**, **Koyeb**, **Google Colab** o **Kaggle**, sin exponer credenciales en el navegador ni descargar decenas de gigabytes en disco local.

---

## Últimos avances implementados

| Área | Avance | Descripción técnica |
| :--- | :--- | :--- |
| **Cámara Frontal Óptica** | Renderizador 60 FPS sin dependencias ([`docs/js/dashcam-renderer.js`](docs/js/dashcam-renderer.js)) | Reemplaza el estilo arcade por iluminación atmosférica fotográfica, edificios y casas en **perspectiva 3D real**, aceras con solera, asfalto con grano mineral y huellas de rodadura, vehículos con acabados metálicos y luces de freno con reflejo, capó del vehículo ego, limpiaparabrisas en lluvia y viñeta óptica de 120° FOV. |
| **Física, Clima & Seguridad** | Motor cinemático y métricas en vivo ([`docs/js/sim-physics.js`](docs/js/sim-physics.js)) | Controlador bicicleta cinemático (`stepBicycleController`) con límite de confort lateral en curva, presets climáticos (**Despejado** `μ=0.88`, **Lluvia** `μ=0.54`, **Niebla** `μ=0.68`, **Noche** `μ=0.82`), cálculo de **TTC** (*Time-to-Collision*) y barra física de frenado proyectada sobre el asfalto. |
| **Navegación Urbana & Señaléticas** | Ciudad multi-cuadra A → B y Autopista | Grafo curvo con rotonda central, manubrio continuamente visible y suavizado a 60 FPS sin cortes ni apagones en giros, obediencia activa a **PARE**, **Ceda el Paso**, **Zona Escolar 30**, **Semáforo en Rojo**, **Cruce Peatonal** y **Fauna / Venado**. |
| **Replay Determinista (`.json`)** | Grabación y depuración cliente sin BD | Grabador circular en memoria (`createSessionRecorder`) con exportación/importación `.json`, validación de esquemas y *scrubber* cuadro a cuadro + bitácora de decisiones del planificador. |
| **Seguridad & Resiliencia Hub** | Backend Node.js / Express + WS ([`server.ts`](server.ts)) | Autenticación `INGEST_TOKEN` para `POST /api/telemetry`, `/api/demo/*`, `/api/clone` y publishers WebSocket; reconexión con *backoff* exponencial, medición **WS RTT** (`ping/pong`), aviso de *cold-start* en Render Free y polling HTTP automático de respaldo. |
| **Interfaz Limpia** | Filtros desplegables & Diagnóstico colapsable | Controles principales (Play/Detener) siempre accesibles, señaléticas y acciones agrupadas en menús desplegables y panel colapsable de diagnóstico y telemetría. |

---

## Arquitectura compartida 100% gratuita (`$0 / mes`)

```text
  [Google Colab / Kaggle GPU] ──(MetaDrive + OpenPilot Cloak)──▶ WSS / POST /api/telemetry (Bearer INGEST_TOKEN)
                                                                           │
                                                                           ▼
  [GitHub (main)] ──(Vercel / Pages / Actions)──▶ [Teslangel Hub: server.ts (:3000 / :7860) + docs/]
                                                                           │
                                                                           ▼
                                              [MuJoCo Studio Local Bridge (UDP 9877 / WS Subscriber)]
```

| Capa | Plataforma gratuita | Rol en la arquitectura | Configuración |
| :--- | :--- | :--- | :--- |
| **Portal Web Estático** | **Vercel** & **GitHub Pages** | Sirve `docs/` a 60 FPS con CDN global y reescribe `/api/*` y `/health` hacia el hub en Render. | [`vercel.json`](vercel.json) · [`.github/workflows/pages.yml`](.github/workflows/pages.yml) |
| **Hub WebSocket & API** | **Render Free** (Node 22 Docker) | Ejecuta `server.ts` compilado (`dist/server.js`), sirviendo `/` estático, REST API y `/ws/telemetry`. | [`render.yaml`](render.yaml) · [`docker/Dockerfile.lite`](docker/Dockerfile.lite) |
| **Cómputo GPU & MetaDrive** | **Google Colab** & **Kaggle** | Clonan `commaai/openpilot` en modo ligero, compilan con `scons -u` y envían telemetría al hub. | [`notebooks/openpilot_colab_gpu.ipynb`](notebooks/openpilot_colab_gpu.ipynb) · [`notebooks/openpilot_kaggle_gpu.ipynb`](notebooks/openpilot_kaggle_gpu.ipynb) |
| **Simulación Física 3D** | **MuJoCo Studio Bridge** | Suscriptor WebSocket / UDP (`127.0.0.1:9877`) que mueve un vehículo articulado de 4 ruedas en `mujoco>=4.0.1`. | [`robotics_bridge/`](robotics_bridge/) |
| **Contenedor Completo & Keep-Alive** | **GHCR** & **GitHub Actions** | Publica imagen Ubuntu 24.04 en `ghcr.io/angeltroncoso/teslangel-openpilot:latest` y sondea `/health` cada 6 h. | [`.github/workflows/docker-ghcr.yml`](.github/workflows/docker-ghcr.yml) · [`.github/workflows/keepalive-monitor.yml`](.github/workflows/keepalive-monitor.yml) |

---

## Clonado dinámico (`scripts/clone_openpilot.sh`) y variables de entorno

Para mantener el proyecto ágil y compatible con cuotas gratuitas, `commaai/openpilot` se obtiene bajo demanda con [`scripts/clone_openpilot.sh`](scripts/clone_openpilot.sh):

- `light` *(por defecto)*: `GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none https://github.com/commaai/openpilot.git` (~150–300 MB).
- `sim` *(Colab/Kaggle)*: clonado filtrado con submódulos necesarios para MetaDrive/simulación (`/tmp/openpilot` recomendado en Kaggle).
- `full`: árbol completo con `git lfs pull` (solo entornos con >= 15 GB libres).

Variables principales documentadas en [`.env.example`](.env.example):

- `PORT`: puerto HTTP/WS (`3000` en desarrollo local, `7860` en contenedor Docker/Render).
- `INGEST_TOKEN`: token secreto opcional; cuando está definido, protege ingesta REST, control demo/clonado y publishers WebSocket.
- `ALLOWED_ORIGINS` / `PUBLIC_WS_URL`: orígenes CORS permitidos y URL pública WebSocket anunciada en `GET /api/config`.
- `OPENPILOT_DIR`, `OPENPILOT_CLONE_MODE`, `AUTO_CLONE_ON_START`, `ALLOW_RUNTIME_CLONE`: control del ciclo de clonado de OpenPilot Cloak.

---

## Inicio rápido local, pruebas y Docker

```bash
# 1. Instalar dependencias y arrancar el Hub en desarrollo (puerto 3000)
npm install
npm run dev

# 2. Verificación de tipos y suite automatizada (8 tests: seguridad, WS, física, TTC y replay)
npm run lint
npm test

# 3. Compilar y ejecutar en modo producción
npm run build
npm start
```

### Ejecución ligera con Docker (`Dockerfile.lite`)

```bash
docker build -f docker/Dockerfile.lite -t teslangel-openpilot-hub .
docker run --rm -p 7860:7860 -e PORT=7860 -e INGEST_TOKEN=mi-token-seguro teslangel-openpilot-hub
```

---

## Estructura del proyecto

- [`server.ts`](server.ts): Hub Node.js/Express + WebSocket (`createHubServer`, validación de telemetría, auth `INGEST_TOKEN`, CORS y servidor estático de `docs/`).
- [`docs/`](docs/): Portal web estático sin *bundler* (`index.html`, [`js/dashcam-renderer.js`](docs/js/dashcam-renderer.js), [`js/sim-physics.js`](docs/js/sim-physics.js)).
- [`tests/hub.test.ts`](tests/hub.test.ts): Pruebas integrales de seguridad, WebSockets, física vehicular, TTC y validación de sesiones `.json`.
- [`scripts/`](scripts/): Clonado dinámico [`clone_openpilot.sh`](scripts/clone_openpilot.sh) para entornos ligeros y GPU efímeras.
- [`notebooks/`](notebooks/): Cuadernos GPU listos para Google Colab y Kaggle.
- [`robotics_bridge/`](robotics_bridge/): Adaptador UDP/WS y escena `MjSpec` para MuJoCo Studio.
- [`docker/`](docker/), [`render.yaml`](render.yaml), [`vercel.json`](vercel.json): Despliegue gratuito multi-nube.
- [`app/`](app/): Respaldo heredado del servidor Python/FastAPI para entornos Python dedicados.
