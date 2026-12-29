# Windows NSIS installer cross-build image.
#
# The app is compiled for `x86_64-pc-windows-gnu` with mingw-w64 and packaged by
# Tauri's NSIS bundler, which runs natively on Linux (`makensis`). The web
# frontend is built on the host first; this image only compiles Rust and bundles.
#
# `scripts/lib/windows-docker.ts` mounts the repo read-write (tauri-build writes
# `src-tauri/gen/schemas`), plus writable cargo/home caches, and runs as the
# invoking user so the repo and `target/` stay owned by them.
FROM debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      cmake \
      curl \
      file \
      git \
      libclang-dev \
      mingw-w64 \
      nasm \
      nsis \
      perl \
      pkg-config \
 && rm -rf /var/lib/apt/lists/*

# Rust toolchain plus the GNU Windows target.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain stable \
 && rustup target add x86_64-pc-windows-gnu \
 && rustup --version

# Tauri CLI as a prebuilt native binary, pinned to the version the app uses.
# `cargo tauri` finds `cargo-tauri` on PATH.
ARG TAURI_CLI_VERSION=2.13.1
RUN curl -fsSL \
      "https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v${TAURI_CLI_VERSION}/cargo-tauri-x86_64-unknown-linux-gnu.tgz" \
      | tar -xz -C /usr/local/bin \
 && cargo tauri --version

# Writable mount points; the script bind-mounts host caches over them.
#
# `CARGO_HOME` only moves to the mount after the toolchain is installed: the
# rustup shims must live in the image (`/usr/local/cargo/bin`), otherwise they
# vanish when the host cache is mounted over `/cargo`.
RUN mkdir -p /cargo /home/builder

ENV CARGO_HOME=/cargo \
    HOME=/home/builder

WORKDIR /src
