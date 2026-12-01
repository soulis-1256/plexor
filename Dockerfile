# Reproducible host build + QEMU/OVMF runtime environment for QOTA.
#
# EULA NOTICE: QNX SDP 8.0 (~/qnx800) and license config (~/.qnx) are NEVER
# copied into this image. Bind-mount them at runtime via tools/docker-dev.sh.

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
        bash \
        ca-certificates \
        clang \
        dosfstools \
        file \
        lld \
        make \
        mtools \
        openssl \
        ovmf \
        parted \
        python3 \
        qemu-system-x86 \
    && rm -rf /var/lib/apt/lists/*

# Ensure QNX SDP paths resolve cleanly when bind-mounted at /opt/qnx800
ENV QNX_ENV=/opt/qnx800/qnxsdp-env.sh \
    OVMF_CODE=/usr/share/OVMF/OVMF_CODE_4M.fd \
    OVMF_VARS_SRC=/usr/share/OVMF/OVMF_VARS_4M.fd \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /workspace
CMD ["/bin/bash"]
