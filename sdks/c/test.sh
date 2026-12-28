#!/bin/sh
# Host test suite for the embedded C SDK: C99 core tests, C++17 header
# compatibility, Arduino adapter compile check, no-malloc gate and POSIX
# interop harness build/smoke test.
set -eu

DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/panels-c-test.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
CC=${CC:-cc}
CXX=${CXX:-c++}
CFLAGS="-std=c99 -Wall -Wextra -Werror -pedantic"
CXXFLAGS="-std=c++17 -Wall -Wextra -Werror -pedantic"

echo "==> C99 core tests"
"$CC" $CFLAGS -I"$DIR/src" "$DIR/src/panels.c" "$DIR/src/panels_http.c" \
    "$DIR/tests/test_sdk.c" -o "$TMP/test_sdk"
"$TMP/test_sdk"

echo "==> ASan/UBSan"
"$CC" $CFLAGS -g -fsanitize=address,undefined -fno-omit-frame-pointer -I"$DIR/src" \
    "$DIR/src/panels.c" "$DIR/src/panels_http.c" "$DIR/tests/test_sdk.c" \
    -o "$TMP/test_sdk_san"
"$TMP/test_sdk_san"

echo "==> no-malloc gate"
"$CC" $CFLAGS -Os -I"$DIR/src" -c "$DIR/src/panels.c" -o "$TMP/panels.o"
"$CC" $CFLAGS -Os -I"$DIR/src" -c "$DIR/src/panels_http.c" -o "$TMP/panels_http.o"
if nm -u "$TMP/panels.o" "$TMP/panels_http.o" | grep -E '(^|[[:space:]])(malloc|calloc|realloc|free|strdup)$'; then
    echo "ERROR: embedded core references heap allocation" >&2
    exit 1
fi

echo "==> C++17 compatibility"
"$CC" $CFLAGS -I"$DIR/src" -c "$DIR/src/panels.c" -o "$TMP/panels_c99.o"
"$CC" $CFLAGS -I"$DIR/src" -c "$DIR/src/panels_http.c" -o "$TMP/panels_http_c99.o"
"$CXX" $CXXFLAGS -I"$DIR/src" "$DIR/tests/test_cpp.cpp" \
    "$TMP/panels_c99.o" "$TMP/panels_http_c99.o" -o "$TMP/test_cpp"
"$TMP/test_cpp"

echo "==> Arduino WiFi adapter compile check (host stubs)"
"$CXX" $CXXFLAGS -DARDUINO=10819 -I"$DIR/src" -I"$DIR/tests/arduino_stubs" \
    -c "$DIR/src/panels_arduino.cpp" -o "$TMP/panels_arduino.o"
"$CXX" $CXXFLAGS -DARDUINO=10819 -I"$DIR/src" -I"$DIR/tests/arduino_stubs" \
    -c "$DIR/tests/arduino_adapter_compile.cpp" -o "$TMP/arduino_adapter_compile.o"

echo "==> POSIX host/interop harness"
"$CC" $CFLAGS -I"$DIR/src" "$DIR/src/panels.c" "$DIR/src/panels_http.c" \
    "$DIR/posix/panels_posix_robot.c" -o "$TMP/panels_posix_robot"
BEACON=$("$TMP/panels_posix_robot" --emit-beacon --port 4102 --host 127.0.0.1)
case "$BEACON" in
    *'"t":"panels.beacon"'*'"capabilities":{"ws":false,"batch":false,"settings":true,"declarativeOnly":true}'*) ;;
    *)
        echo "ERROR: unexpected POSIX beacon: $BEACON" >&2
        exit 1
        ;;
esac

echo "C SDK tests passed"
