#!/usr/bin/env bash
set -euo pipefail

firmware=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
compiler=${CXX:-c++}
headers=${FARM_ARDUINO_JSON_INCLUDE:-$HOME/Arduino/libraries/ArduinoJson/src}
build=${1:-$firmware/build/native-linux}
command -v "$compiler" >/dev/null || { printf 'Install a C++17 compiler or set CXX.\n' >&2; exit 1; }
[[ -f $headers/ArduinoJson.h ]] || { printf 'Set FARM_ARDUINO_JSON_INCLUDE to the ArduinoJson 7.4.2 src directory.\n' >&2; exit 1; }
mkdir -p -- "$build"
source_dir=$firmware/FarmController

"$compiler" -std=c++17 -Wall -Wextra -Werror -O2 -I "$source_dir" -I "$headers" \
    "$source_dir/Decision.cpp" "$source_dir/Wire.cpp" "$firmware/native/controller_host.cpp" \
    -o "$build/controller_host"
"$compiler" -std=c++17 -Wall -Wextra -Werror -O2 -I "$source_dir" \
    "$source_dir/Decision.cpp" "$firmware/tests/decision_test.cpp" -o "$build/decision_test"
"$build/decision_test"
