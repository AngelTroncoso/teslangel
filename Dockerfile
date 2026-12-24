FROM ubuntu:24.04

ARG CLONE_ON_BUILD=light

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:${PATH}" \
    VIRTUAL_ENV="/opt/venv" \
    HOME="/home/user" \
    OPENPILOT_DIR="/opt/openpilot" \
    OPENPILOT_CLONE_MODE="light" \
    AUTO_CLONE_ON_START="1" \
    ALLOW_RUNTIME_CLONE="1" \
    LIBGL_ALWAYS_SOFTWARE="1" \
    PORT="7860" \
    ENABLE_NOVNC="0" \
    NOVNC_PORT="6080" \
    VNC_PORT="5900" \
    DISPLAY=":99"

RUN apt-get update && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        curl \
        git \
        git-lfs \
        libegl1 \
        libgl1 \
        libglib2.0-0 \
        libglx-mesa0 \
        mesa-utils \
        novnc \
        procps \
        python3 \
        python3-pip \
        python3-venv \
        websockify \
        x11vnc \
        xvfb \
    && git lfs install --system \
    && rm -rf /var/lib/apt/lists/*

# Ensure UID/GID 1000 user "user" exists (Ubuntu 24.04 ships with UID 1000 "ubuntu")
RUN set -eux; \
    if getent group 1000 >/dev/null 2>&1; then \
        existing_group="$(getent group 1000 | cut -d: -f1)"; \
        if [ "$existing_group" != "user" ]; then \
            groupmod -n user "$existing_group"; \
        fi; \
    else \
        groupadd -g 1000 user; \
    fi; \
    if id -u 1000 >/dev/null 2>&1; then \
        existing_user="$(id -nu 1000)"; \
        if [ "$existing_user" != "user" ]; then \
            usermod -l user -d /home/user -m "$existing_user"; \
        fi; \
    else \
        useradd -m -u 1000 -g 1000 -s /bin/bash user; \
    fi; \
    mkdir -p /home/user; \
    chown -R 1000:1000 /home/user

WORKDIR /app

COPY app/requirements.txt /app/app/requirements.txt

RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip setuptools wheel \
    && /opt/venv/bin/pip install --no-cache-dir uv \
    && /opt/venv/bin/uv pip install --no-cache --python /opt/venv/bin/python -r /app/app/requirements.txt \
    && rm -rf /root/.cache

COPY app/ /app/app/
COPY scripts/ /app/scripts/
COPY docker/ /app/docker/

RUN chmod +x /app/scripts/clone_openpilot.sh /app/docker/entrypoint.sh \
    && mkdir -p /opt/openpilot \
    && if [ "${CLONE_ON_BUILD}" != "none" ] && [ "${CLONE_ON_BUILD}" != "0" ] && [ "${CLONE_ON_BUILD}" != "false" ] && [ -n "${CLONE_ON_BUILD}" ]; then \
         /app/scripts/clone_openpilot.sh --mode "${CLONE_ON_BUILD}" --target /opt/openpilot; \
       fi \
    && rm -rf /tmp/* /var/tmp/* /root/.cache \
    && chown -R 1000:1000 /app /opt/openpilot /opt/venv /home/user

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT:-7860}/health" || exit 1

USER user

ENTRYPOINT ["/app/docker/entrypoint.sh"]
