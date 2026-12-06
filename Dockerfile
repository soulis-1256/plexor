# Reproducible host build + QEMU/OVMF runtime environment for QGuard.
#
# EULA NOTICE: QNX SDP 8.0 (~/qnx800) and license config (~/.qnx) are NEVER
# copied into this image. Bind-mount them strictly read-only at runtime via tools/docker-dev.sh.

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
        nodejs \
        npm \
        openssl \
        ovmf \
        parted \
        python3 \
        qemu-system-x86 \
    && rm -rf /var/lib/apt/lists/*

# Pin container marker and runtime paths for QNX SDP (mounted at /opt/qnx800) and OVMF
ENV QGUARD_IN_DOCKER=1 \
    QNX_ENV=/opt/qnx800/qnxsdp-env.sh \
    OVMF_CODE=/usr/share/OVMF/OVMF_CODE_4M.fd \
    OVMF_VARS_SRC=/usr/share/OVMF/OVMF_VARS_4M.fd \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /workspace
CMD ["/bin/bash"]
