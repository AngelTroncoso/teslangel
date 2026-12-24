#!/usr/bin/env bash
set -euo pipefail

# Dynamic OpenPilot cloner supporting light, sim, and full modes plus optional --setup.
# Designed for disk-constrained environments (HF Spaces 50GB, Colab, Kaggle 20GB, GitHub Actions).

MODE="${OPENPILOT_CLONE_MODE:-light}"
TARGET_DIR="${OPENPILOT_DIR:-}"
REPO_URL="${OPENPILOT_REPO_URL:-https://github.com/commaai/openpilot.git}"
RUN_SETUP=0
DRY_RUN=0
NO_PULL=0
SHALLOW_SIM=0
SKIP_LFS=0
MIN_FREE_GB="${MIN_FREE_GB:-}"

usage() {
  cat <<'EOF'
Usage: clone_openpilot.sh [MODE] [TARGET_DIR] [OPTIONS]

Modes:
  light   (default) Shallow blobless clone without Git LFS smudge (~150-300 MB):
          GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none ...
  sim     Blobless clone with filtered submodules for MetaDrive/simulation:
          git clone --filter=blob:none --recurse-submodules --also-filter-submodules ...
  full    Full submodule clone plus git lfs pull:
          git clone --recurse-submodules ... && git lfs pull

Options:
  --mode <light|sim|full>   Clone mode (overrides OPENPILOT_CLONE_MODE)
  --target, --dir <path>    Target directory (overrides OPENPILOT_DIR; default: ./openpilot)
  --setup                   After clone/update, verify Ubuntu/Linux x86_64 + disk threshold
                            and run tools/op.sh setup + scons -u
  --shallow                 Add --depth 1 in sim/full mode (useful on Kaggle /kaggle/working)
  --skip-lfs                Force GIT_LFS_SKIP_SMUDGE=1 and skip git lfs pull
  --no-pull                 Skip git pull --ff-only if TARGET_DIR is already a git repo
  --min-free-gb <N>         Override minimum free disk threshold in GB
  --dry-run                 Print resolved configuration and commands without modifying disk
  -h, --help                Show this help message
EOF
}

log() {
  printf '[clone_openpilot] %s\n' "$*"
}

err() {
  printf '[clone_openpilot] ERROR: %s\n' "$*" >&2
}

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

positional_idx=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --mode)
      [[ $# -ge 2 ]] || { err "--mode requires a value"; exit 2; }
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    --target|--dir)
      [[ $# -ge 2 ]] || { err "$1 requires a path"; exit 2; }
      TARGET_DIR="$2"
      shift 2
      ;;
    --target=*|--dir=*)
      TARGET_DIR="${1#*=}"
      shift
      ;;
    --setup)
      RUN_SETUP=1
      shift
      ;;
    --shallow)
      SHALLOW_SIM=1
      shift
      ;;
    --skip-lfs)
      SKIP_LFS=1
      shift
      ;;
    --no-pull)
      NO_PULL=1
      shift
      ;;
    --min-free-gb)
      [[ $# -ge 2 ]] || { err "--min-free-gb requires an integer"; exit 2; }
      MIN_FREE_GB="$2"
      shift 2
      ;;
    --min-free-gb=*)
      MIN_FREE_GB="${1#*=}"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --)
      shift
      break
      ;;
    -*)
      err "Unknown option: $1"
      usage >&2
      exit 2
      ;;
    *)
      if [[ "$positional_idx" -eq 0 ]]; then
        MODE="$1"
      elif [[ "$positional_idx" -eq 1 ]]; then
        TARGET_DIR="$1"
      else
        err "Unexpected positional argument: $1"
        exit 2
      fi
      positional_idx=$((positional_idx + 1))
      shift
      ;;
  esac
done

case "$MODE" in
  light|sim|full) ;;
  *)
    err "Invalid mode '$MODE'. Allowed modes: light, sim, full."
    exit 2
    ;;
esac

if [[ -z "$TARGET_DIR" ]]; then
  if [[ -f /.dockerenv ]] || [[ -n "${SPACE_ID:-}" ]]; then
    TARGET_DIR="/opt/openpilot"
  else
    TARGET_DIR="./openpilot"
  fi
fi

if [[ -z "$MIN_FREE_GB" ]]; then
  case "$MODE" in
    light) MIN_FREE_GB=1 ;;
    sim)   MIN_FREE_GB=5 ;;
    full)  MIN_FREE_GB=15 ;;
  esac
fi

if [[ "$RUN_SETUP" -eq 1 ]] && [[ "$MIN_FREE_GB" -lt 10 ]]; then
  MIN_FREE_GB=10
fi

if ! [[ "$MIN_FREE_GB" =~ ^[0-9]+$ ]]; then
  err "--min-free-gb must be a non-negative integer, got '$MIN_FREE_GB'"
  exit 2
fi

resolve_existing_probe_dir() {
  local path="$1"
  while [[ ! -e "$path" ]]; do
    local parent
    parent="$(dirname "$path")"
    if [[ "$parent" == "$path" ]]; then
      break
    fi
    path="$parent"
  done
  if [[ -d "$path" ]]; then
    printf '%s\n' "$path"
  else
    dirname "$path"
  fi
}

check_disk_space() {
  local probe_dir="$1"
  local required_gb="$2"
  local avail_kb
  avail_kb="$(df -Pk "$probe_dir" | awk 'NR==2 {print $4}')"
  if [[ -z "$avail_kb" ]] || ! [[ "$avail_kb" =~ ^[0-9]+$ ]]; then
    err "Could not determine free disk space via df -Pk for '$probe_dir'"
    exit 1
  fi
  local required_kb=$((required_gb * 1024 * 1024))
  local avail_gb
  avail_gb="$(awk -v kb="$avail_kb" 'BEGIN { printf "%.2f", kb / 1048576 }')"
  log "Disk check on '$probe_dir': ${avail_gb} GB free (minimum required: ${required_gb} GB)"
  if [[ "$avail_kb" -lt "$required_kb" ]]; then
    err "Insufficient free disk space (${avail_gb} GB < ${required_gb} GB required for mode '$MODE')."
    exit 1
  fi
}

command -v git >/dev/null 2>&1 || { err "'git' is required but not installed."; exit 1; }

PROBE_DIR="$(resolve_existing_probe_dir "$TARGET_DIR")"
log "Mode=$MODE Target=$TARGET_DIR Repo=$REPO_URL Setup=$RUN_SETUP DryRun=$DRY_RUN"
check_disk_space "$PROBE_DIR" "$MIN_FREE_GB"

if [[ -d "$TARGET_DIR/.git" ]]; then
  log "Existing OpenPilot git repository detected at '$TARGET_DIR'."
  if [[ "$NO_PULL" -eq 1 ]]; then
    log "Skipping update because --no-pull was specified."
  elif [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] Would check upstream tracking branch and run: git -C '$TARGET_DIR' pull --ff-only"
    if [[ "$MODE" == "full" ]] && [[ "$SKIP_LFS" -eq 0 ]]; then
      log "[dry-run] Would run: git -C '$TARGET_DIR' lfs pull"
    fi
  else
    if git -C "$TARGET_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
      run_cmd git -C "$TARGET_DIR" pull --ff-only
    else
      log "Repository has no upstream tracking branch (detached or shallow); skipping pull cleanly."
    fi
    if [[ "$MODE" == "full" ]] && [[ "$SKIP_LFS" -eq 0 ]]; then
      if git lfs version >/dev/null 2>&1; then
        run_cmd git -C "$TARGET_DIR" lfs pull
      else
        err "git-lfs is required for mode 'full' when --skip-lfs is not set."
        exit 1
      fi
    fi
  fi
elif [[ -e "$TARGET_DIR" ]]; then
  if [[ -d "$TARGET_DIR" ]] && [[ -z "$(ls -A "$TARGET_DIR" 2>/dev/null)" ]]; then
    log "Target directory '$TARGET_DIR' exists and is empty; proceeding with clone."
  else
    err "Target path '$TARGET_DIR' already exists and is not an empty dir or git repository."
    exit 1
  fi
fi

if [[ ! -d "$TARGET_DIR/.git" ]]; then
  PARENT_DIR="$(dirname "$TARGET_DIR")"
  if [[ ! -d "$PARENT_DIR" ]]; then
    run_cmd mkdir -p "$PARENT_DIR"
  fi

  case "$MODE" in
    light)
      if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '[dry-run] GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none %q %q\n' "$REPO_URL" "$TARGET_DIR"
      else
        GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none "$REPO_URL" "$TARGET_DIR"
      fi
      ;;
    sim)
      clone_args=(git clone --filter=blob:none --recurse-submodules --also-filter-submodules)
      if [[ "$SHALLOW_SIM" -eq 1 ]]; then
        clone_args+=(--depth 1)
      fi
      clone_args+=("$REPO_URL" "$TARGET_DIR")
      if [[ "$SKIP_LFS" -eq 1 ]]; then
        if [[ "$DRY_RUN" -eq 1 ]]; then
          printf '[dry-run] GIT_LFS_SKIP_SMUDGE=1'
          printf ' %q' "${clone_args[@]}"
          printf '\n'
        else
          GIT_LFS_SKIP_SMUDGE=1 "${clone_args[@]}"
        fi
      else
        run_cmd "${clone_args[@]}"
      fi
      ;;
    full)
      if [[ "$SKIP_LFS" -eq 0 ]] && [[ "$DRY_RUN" -eq 0 ]]; then
        git lfs version >/dev/null 2>&1 || { err "git-lfs is required for mode 'full'."; exit 1; }
      fi
      clone_args=(git clone --recurse-submodules)
      if [[ "$SHALLOW_SIM" -eq 1 ]]; then
        clone_args+=(--depth 1)
      fi
      clone_args+=("$REPO_URL" "$TARGET_DIR")
      run_cmd "${clone_args[@]}"
      if [[ "$SKIP_LFS" -eq 0 ]]; then
        run_cmd git -C "$TARGET_DIR" lfs pull
      fi
      ;;
  esac
fi

if [[ "$RUN_SETUP" -eq 1 ]]; then
  host_os="$(uname -s)"
  host_arch="$(uname -m)"
  if [[ "$host_os" != "Linux" ]] || [[ "$host_arch" != "x86_64" ]]; then
    err "--setup requires Linux x86_64 (Ubuntu recommended). Detected: ${host_os}/${host_arch}"
    exit 1
  fi
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    if [[ "${ID:-}" != "ubuntu" ]] && [[ "${ID:-}" != "debian" ]]; then
      log "Warning: OpenPilot tools/op.sh setup is tested on Ubuntu; detected ID='${ID:-unknown}'."
    fi
  fi
  check_disk_space "$PROBE_DIR" "$MIN_FREE_GB"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "[dry-run] (cd '$TARGET_DIR' && bash tools/op.sh setup && [activate .venv] && scons -u -j\$(nproc))"
  else
    [[ -f "$TARGET_DIR/tools/op.sh" ]] || { err "Missing '$TARGET_DIR/tools/op.sh'; cannot run --setup."; exit 1; }
    (
      cd "$TARGET_DIR"
      bash tools/op.sh setup
      if [[ -f ".venv/bin/activate" ]]; then
        # Virtualenv activate scripts can reference unset vars under set -u.
        set +u
        # shellcheck disable=SC1091
        source ".venv/bin/activate"
        set -u
      fi
      scons -u -j"$(nproc 2>/dev/null || echo 2)"
    )
  fi
fi

log "Completed mode '$MODE' for '$TARGET_DIR'."
