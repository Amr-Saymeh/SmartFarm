#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$*" >&2; exit 1; }

wokwi_url='https://wokwi.com/projects/482788826730855425'
printf '  Wokwi ESP32         %s\n' "$wokwi_url"
printf '  ThingSpeak channel  https://thingspeak.mathworks.com/channels/3611600\n'

services_only=false
case ${1:-} in
    --services-only) services_only=true; shift ;;
    --help|-h)
        printf 'Usage: bash Start-SmartFarm-Linux.sh [--services-only]\nFetches missing game files once and starts the farm services. Use --services-only to skip game downloads.\nLaunch Game/IOT_Project.exe separately with a Windows game runner. Press Ctrl+C to stop the services.\n'
        exit 0 ;;
esac
(( $# == 0 )) || fail 'Usage: bash Start-SmartFarm-Linux.sh [--services-only]'

[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || fail 'This launcher needs x86-64 Linux.'
(( EUID != 0 )) || fail 'Run the launcher as your desktop user.'
(( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )) || fail 'Bash 5.1 or newer is required.'

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
farm=$root/Services
[[ -f "$farm/scripts/Prepare-Farm-Linux.mjs" ]] || farm=$root/SmartFarm
[[ -f "$farm/scripts/Prepare-Farm-Linux.mjs" ]] || fail 'Extract the complete SmartFarm package before running the launcher.'
gateway_port=${SMARTFARM_LINUX_GATEWAY_PORT:-18880}
broker_port=${SMARTFARM_LINUX_BROKER_PORT:-18883}
monitor_port=${SMARTFARM_LINUX_MONITOR_PORT:-18881}
gateway_url=http://127.0.0.1:$gateway_port
monitor_url=http://127.0.0.1:$monitor_port

export PATH="$PATH:/usr/sbin:/sbin"
missing=()
for tool in node curl flock sha256sum; do command -v "$tool" >/dev/null 2>&1 || missing+=("$tool"); done
(( ${#missing[@]} == 0 )) || fail "Missing Linux tools ${missing[*]}. Install them using your distribution's packages."
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || fail 'Node.js 22 or newer is required.'

install_mosquitto() {
    local -a install elevate
    if command -v apt-get >/dev/null; then
        install=(apt-get install -y mosquitto)
    elif command -v pacman >/dev/null; then
        install=(pacman -S --needed --noconfirm mosquitto)
    elif command -v dnf >/dev/null; then
        install=(dnf install -y mosquitto)
    elif command -v zypper >/dev/null; then
        install=(zypper --non-interactive install mosquitto)
    elif command -v apk >/dev/null; then
        install=(apk add mosquitto)
    else
        fail 'Install the Mosquitto package for your Linux distribution and run the launcher again.'
    fi

    if command -v sudo >/dev/null; then
        elevate=(sudo)
    elif command -v doas >/dev/null; then
        elevate=(doas)
    else
        fail "Ask an administrator to run '${install[*]}' once, then run the launcher again."
    fi

    printf 'Installing Mosquitto from your Linux distribution. This is a one-time setup.\n'
    if ! "${elevate[@]}" "${install[@]}"; then
        if [[ ${install[0]} != apt-get ]] || \
            ! "${elevate[@]}" apt-get update || \
            ! "${elevate[@]}" "${install[@]}"; then
            fail 'Mosquitto installation did not finish. See the package manager output above.'
        fi
    fi
    command -v mosquitto >/dev/null && command -v mosquitto_passwd >/dev/null ||
        fail 'The Mosquitto package must provide both mosquitto and mosquitto_passwd.'
}

umask 077
runtime=${SMARTFARM_LINUX_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/smartfarm}
mkdir -p -- "$runtime"
runtime=$(cd -- "$runtime" && pwd -P)
permissions=$(stat -c %a -- "$runtime")
[[ -O $runtime ]] && (( (8#$permissions & 0777) == 0700 )) || fail "Use a private directory with permissions 700 for the Linux state at $runtime."
logs=$runtime/logs
mkdir -p -- "$logs"
exec {session_lock}>"$runtime/launch.lock"
flock -n "$session_lock" || fail 'Smart Farm is already running in this terminal session’s data directory.'

if ! command -v mosquitto >/dev/null || ! command -v mosquitto_passwd >/dev/null; then
    install_mosquitto
fi

bundled_host=$farm/firmware/portable-linux/controller_host
local_host=$farm/firmware/build/native-linux/controller_host
if [[ -f $bundled_host ]]; then
    (cd -- "$(dirname -- "$bundled_host")" && sha256sum -c SHA256SUMS.txt >/dev/null) || fail 'The packaged Linux controller checksum failed.'
    [[ -x $bundled_host ]] || chmod u+x -- "$bundled_host"
elif [[ ! -x $local_host ]]; then
    fail 'The Linux controller is missing. Extract the full package or run SmartFarm/firmware/Build-Native-Linux.sh.'
fi

node "$farm/scripts/Prepare-Farm-Linux.mjs" "$runtime" "$gateway_port" "$broker_port" "$monitor_port"
lock_hash=$(sha256sum -- "$farm/gateway/package-lock.json")
lock_hash=${lock_hash%% *}
modules=$farm/gateway/node_modules
matching_lock=false
for marker in "$modules/.smartfarm-linux-lock" "$modules/.smartfarm-bundled-lock"; do
    if [[ -f $marker ]]; then
        installed_hash=$(head -n 1 -- "$marker")
        if [[ ${installed_hash%$'\r'} == "$lock_hash" ]]; then matching_lock=true; break; fi
    fi
done
dependencies_resolve() {
    (cd -- "$farm/gateway" && node -e '
        const path = require("node:path");
        const bundle = path.join(process.cwd(), "node_modules") + path.sep;
        for (const name of ["node-red", "mqtt", "express", "@flowfuse/node-red-dashboard/package.json"]) {
            if (!require.resolve(name).startsWith(bundle)) process.exit(1);
        }' >/dev/null 2>&1)
}
if [[ $matching_lock == false ]] || ! dependencies_resolve; then
    command -v npm >/dev/null || fail 'Install npm to set up the missing gateway dependencies.'
    printf 'Preparing the pinned Node-RED and MQTT dependencies.\n'
    (cd -- "$farm/gateway" && npm ci --no-audit --no-fund --prefer-offline)
    dependencies_resolve || fail 'The Node-RED or MQTT dependencies are incomplete after setup.'
    printf '%s\n' "$lock_hash" >"$modules/.smartfarm-linux-lock"
fi

# Install missing release assets beside the packaged game, never in the source tree.
fetch_game_file() (
    local file="$root/Game/IOT_Project/$1" bytes=$2 digest=$3 tmp
    local release=https://github.com/Amr-Saymeh/SmartFarm/releases/download/game-v1
    if [[ -f $file ]]; then
        [[ $(stat -c %s -- "$file") == "$bytes" ]] || fail "Unexpected file size. Move $file aside and retry."
        return 0
    fi
    mkdir -p -- "${file%/*}"
    tmp=$(mktemp -- "${file%/*}/.smartfarm-download-XXXXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    printf 'Downloading %s from GitHub Releases (%s bytes).\n' "${file##*/}" "$bytes"
    curl --disable --proto '=https' --proto-redir '=https' -fL --retry 2 --connect-timeout 20 \
        --speed-limit 1024 --speed-time 90 --progress-bar -o "$tmp" "$release/${file##*/}" ||
        fail "Download failed. Retry or use --services-only to skip game files."
    [[ $(stat -c %s -- "$tmp") == "$bytes" && $(sha256sum < "$tmp") == "$digest "* ]] ||
        fail "Verification failed for ${file##*/}. Retry the launcher."
    mv -T -- "$tmp" "$file"
)
if [[ $services_only == false && $farm == "$root/Services" ]]; then
    fetch_game_file Binaries/Win64/IOT_Project.exe 334623744 67583b20a66e26ce0fc1496719eb8463f68344b8d56adcd7fab2b495bd1bca87
    fetch_game_file Content/Paks/IOT_Project-Windows.ucas 270480672 4764419989ece5d5beb8aa51fbdeadf204f4cf47cdb8bad785102e3fcc199f9b
fi

children=()
start() {
    local name=$1 working_dir=$2
    shift 2
    (cd -- "$working_dir"; exec {session_lock}>&-; exec "$@") >"$logs/$name.log" 2>&1 &
    child_pid=$!
    children+=("$child_pid")
}

cleanup() {
    trap - EXIT
    local pid attempt
    for pid in "${children[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
    for ((attempt=0; attempt<30; ++attempt)); do
        local living=false
        for pid in "${children[@]}"; do if kill -0 "$pid" 2>/dev/null; then living=true; fi; done
        if [[ $living == false ]]; then break; fi
        sleep 0.1
    done
    for pid in "${children[@]}"; do kill -KILL "$pid" 2>/dev/null || true; done
    for pid in "${children[@]}"; do wait "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

start broker "$runtime" mosquitto -c mosquitto.conf
broker_pid=$child_pid
start gateway "$root" env SMARTFARM_LOCAL_EDITOR=1 node "$farm/gateway/server.mjs" "$runtime"
gateway_pid=$child_pid
start controllers "$root" env FARM_RUNTIME_DIRECTORY="$runtime" node "$farm/firmware/native-controllers.js"
controller_pid=$child_pid
start monitor "$root" env SMARTFARM_PUBLIC_PORT="$monitor_port" SMARTFARM_GATEWAY_PORT="$gateway_port" \
    SMARTFARM_MQTT_PORT="$broker_port" node "$farm/public-demo/server.mjs" --read-only
monitor_pid=$child_pid
core_services=("$broker_pid" "$gateway_pid" "$controller_pid" "$monitor_pid")

ready=false
deadline=$((SECONDS + 300))
next_update=$((SECONDS + 30))
while (( SECONDS < deadline )); do
    kill -0 "${core_services[@]}" 2>/dev/null || fail "A farm service stopped. See $logs."
    if response=$(curl --noproxy '*' -fsS --max-time 1 "$gateway_url/farm/v1/health" 2>/dev/null) \
        && [[ $response == *'"broker":"online"'* ]] \
        && curl --noproxy '*' -fsS --max-time 2 "$monitor_url/api/status" >/dev/null 2>&1; then
        ready=true
        break
    fi
    if (( SECONDS >= next_update )); then
        printf 'Still waiting for the local farm services. Logs are in %s\n' "$logs"
        next_update=$((SECONDS + 30))
    fi
    sleep 0.25
done
[[ $ready == true ]] || fail "Node-RED, Mosquitto or the monitor did not finish starting. See $logs."

qemu=${SMARTFARM_LINUX_QEMU:-auto}
if [[ $qemu == auto ]]; then qemu=$(command -v qemu-system-xtensa || true); fi
if [[ -n $qemu && $qemu != off ]] && qemu_machines=$("$qemu" -machine help 2>/dev/null) && grep -Eq '^esp32[[:space:]]' <<<"$qemu_machines"; then
    image=$farm/firmware/portable/field-east-flash.bin
    if [[ -f $image && $(stat -c %s -- "$image") == 4194304 ]] && node -e '
        const test = require("node:net").createServer();
        test.once("error", () => process.exit(1));
        test.listen(18885, "127.0.0.1", () => test.close());'; then
        cp -- "$image" "$runtime/east-esp32-flash.bin"
        start esp32 "$runtime" "$qemu" -machine esp32 -display none -monitor none -nic none \
            -drive file=east-esp32-flash.bin,if=mtd,format=raw -serial tcp:127.0.0.1:18885,server=on,wait=on
        start esp32-relay "$root" node "$farm/gateway/qemu-uart.mjs" "$runtime" 18885
        printf 'Optional Espressif QEMU controller starting for the East field.\n'
    fi
fi

# Only the non-secret setup status is read. An unlinked copy still lists the demo project.
channel=$(curl --noproxy '*' -fsS --max-time 2 "$gateway_url/farm/setup/status" 2>/dev/null |
    node -e 'const id = JSON.parse(require("node:fs").readFileSync(0, "utf8")).channelId
        if (/^[0-9]+$/.test(id)) process.stdout.write(String(id))' 2>/dev/null) || channel=
matlab=$root/Project/MATLAB/AnalyzeFarm.m
[[ -f $matlab ]] || matlab=$farm/matlab/AnalyzeFarm.m
printf '\n  SmartFarm Demo  |  Local services\n'
printf '  Node-RED editor     %s/farm-editor/\n' "$gateway_url"
printf '  Node-RED dashboard  %s/farm-dashboard/\n' "$gateway_url"
printf '  Pair your phone     %s/farm/phone\n' "$gateway_url"
printf '  SmartFarm Pocket    https://smartfarm-pocket.pages.dev/\n'
printf '  Farm monitor        %s/\n' "$monitor_url"
printf '  Service status      %s/farm/v1/health\n' "$gateway_url"
printf '  Live farm state     %s/farm/v1/state\n' "$gateway_url"
printf '  East field history  %s/farm/v1/history?controller=field-east&limit=60\n' "$gateway_url"
printf '  Mosquitto broker    mqtt://127.0.0.1:%s\n' "$broker_port"
printf '\n  Project and analytics\n'
printf '  ThingSpeak setup    %s/farm/setup\n' "$gateway_url"
printf '  MATLAB analytics    %s\n' "$matlab"
guide="$root/Project/SmartFarm Node-RED Guide.pdf"
if [[ -f $guide ]]; then printf '  Node-RED guide      %s\n' "$guide"; fi
printf '\n  Service logs        %s\n\n' "$logs"
printf '  Wokwi ESP32         %s\n' "$wokwi_url"
printf '  ThingSpeak channel  https://thingspeak.mathworks.com/channels/%s\n' "${channel:-3611600}"

printf 'SmartFarm services are running. Leave this terminal open while you play. Press Ctrl+C to stop.\n'
wait -n "${core_services[@]}" || true
fail "A farm service stopped. See $logs."
