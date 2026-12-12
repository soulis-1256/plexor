# Reproducible host build + QEMU/OVMF runtime environment for Plexor.
#
# EULA NOTICE: QNX SDP 8.0 (~/qnx800) and license config (~/.qnx) are NEVER
# copied into this image. Bind-mount them strictly read-only at runtime via tools/docker-dev.sh.

FROM oven/bun:1.4.5 AS bun-runtime

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        clang \
        dosfstools \
        file \
        libssl-dev \
        lld \
        make \
        mtools \
        openssl \
        ovmf \
        parted \
        python3 \
        qemu-system-x86 \
    && rm -rf /var/lib/apt/lists/*

# Pinned Bun 1.4.5 runtime for Mission Control Console builds & Vite HMR
COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s /usr/local/bin/bun /usr/local/bin/bunx

# Pre-bake Mission Control Console dependencies so make console / console-ui / console-dev
# run offline at container runtime without outbound registry fetches.
COPY host/console/package.json host/console/bun.lock /opt/console-deps/
RUN cd /opt/console-deps && bun install --frozen-lockfile && chmod -R a+rX /opt/console-deps

# Pin container marker and runtime paths for QNX SDP (mounted at /opt/qnx800) and OVMF
ENV PLEXOR_IN_DOCKER=1 \
    QNX_ENV=/opt/qnx800/qnxsdp-env.sh \
    OVMF_CODE=/usr/share/OVMF/OVMF_CODE_4M.fd \
    OVMF_VARS_SRC=/usr/share/OVMF/OVMF_VARS_4M.fd \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /workspace
CMD ["/bin/bash"]
