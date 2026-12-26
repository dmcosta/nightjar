# Native-arch toolchain image (no amd64 emulation, no source baked in)
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc-arm-none-eabi libnewlib-arm-none-eabi make git python3 python3-crcmod \
 && rm -rf /var/lib/apt/lists/*
