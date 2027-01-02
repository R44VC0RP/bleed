# Hardened multi-stage, multi-arch (linux/amd64, linux/arm64) build for Bleed.
# Both stages use ubuntu:24.04 so the runtime glibc (2.39) matches the builder.
# Note: anomalyco/blood is public; no GitHub credentials are required.
ARG BLOOD_VERSION=0.0.25
ARG BINARYEN_VERSION=version_133
# Pinned ZhengPeng7/BiRefNet_lite (MIT) checkpoint (main @ 2ae66b9b0d60c56f52edeb37328a1fa5e425bfcc).
ARG BIREFNET_LITE_REV=2ae66b9b0d60c56f52edeb37328a1fa5e425bfcc
ARG BIREFNET_LITE_SHA256=4417d89795250e698c3cb0ae8df15743810065f646f48a694fdfa7ca052d0815

# Independent cached stage: download, SHA-256-verify, and pack BiRefNet_lite into BDML v1 (~43 MiB).
# Runs in parallel with builder and stays cached across source edits.
FROM ubuntu:24.04 AS models
ARG BIREFNET_LITE_REV
ARG BIREFNET_LITE_SHA256
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      python3 \
      python3-numpy \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/pack_bg_models.py /tmp/pack_bg_models.py
RUN set -eu; \
    mkdir -p /models; \
    curl -fsSL "https://huggingface.co/ZhengPeng7/BiRefNet_lite/resolve/${BIREFNET_LITE_REV}/model.safetensors" \
      -o /tmp/model.safetensors; \
    printf '%s  %s\n' "${BIREFNET_LITE_SHA256}" /tmp/model.safetensors | sha256sum -c -; \
    python3 /tmp/pack_bg_models.py --birefnet /tmp/model.safetensors -o /models/birefnet-lite-q8.bin; \
    rm -f /tmp/model.safetensors /tmp/pack_bg_models.py; \
    chmod 644 /models/birefnet-lite-q8.bin
RUN printf '%s  %s\n' "12f0572c9adc41ac8e2d908cbe358ffa8e03157a3d638572227ea6808ed8db8b" /models/birefnet-lite-q8.bin | sha256sum -c -

FROM ubuntu:24.04 AS builder
ARG BLOOD_VERSION
ARG BINARYEN_VERSION
ARG TARGETARCH
# Set --build-arg BLOOD_CPU=generic when targeting older arm64 CPUs without Armv8.2 dotprod.
ARG BLOOD_CPU=""

ENV DEBIAN_FRONTEND=noninteractive

# Ubuntu 24.04 ships Clang 18 and lld 18 (including wasm-ld), satisfying Blood's Clang 16+ requirement.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      clang \
      lld \
      binutils \
      brotli \
      gzip \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Install SHA-256-pinned Blood toolchain (hashes from v0.0.25 SHA256SUMS.txt).
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) \
        blood_arch="linux-x86_64"; \
        blood_sha256="0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84"; \
        ;; \
      arm64) \
        blood_arch="linux-arm64"; \
        blood_sha256="68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249"; \
        ;; \
      *) \
        echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; \
        exit 1; \
        ;; \
    esac; \
    archive="blood-${BLOOD_VERSION}-${blood_arch}.tar.gz"; \
    url="https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/${archive}"; \
    tmp="$(mktemp -d)"; \
    curl -fsSL "${url}" -o "${tmp}/${archive}"; \
    printf '%s  %s\n' "${blood_sha256}" "${tmp}/${archive}" | sha256sum -c -; \
    mkdir -p /opt/blood; \
    tar -xzf "${tmp}/${archive}" -C /opt/blood; \
    test -x /opt/blood/blood && test -s /opt/blood/std-store/sysroot.k2; \
    rm -rf "${tmp}"; \
    /opt/blood/blood --version

# Install SHA-256-pinned static Binaryen (Ubuntu 24.04 apt ships v108, which lacks
# --reorder-functions-by-name; official Linux tarballs are statically linked).
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) \
        bin_arch="x86_64"; \
        bin_sha256="2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489"; \
        ;; \
      arm64) \
        bin_arch="aarch64"; \
        bin_sha256="89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8"; \
        ;; \
      *) \
        echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; \
        exit 1; \
        ;; \
    esac; \
    archive="binaryen-${BINARYEN_VERSION}-${bin_arch}-linux.tar.gz"; \
    url="https://github.com/WebAssembly/binaryen/releases/download/${BINARYEN_VERSION}/${archive}"; \
    tmp="$(mktemp -d)"; \
    curl -fsSL "${url}" -o "${tmp}/${archive}"; \
    printf '%s  %s\n' "${bin_sha256}" "${tmp}/${archive}" | sha256sum -c -; \
    mkdir -p /opt/binaryen; \
    tar -xzf "${tmp}/${archive}" -C /opt/binaryen --strip-components=1; \
    test -x /opt/binaryen/bin/wasm-opt; \
    rm -rf "${tmp}"; \
    /opt/binaryen/bin/wasm-opt --version

ENV PATH="/opt/blood:/opt/binaryen/bin:${PATH}" \
    BLOOD_TOOLCHAIN=local \
    BLOOD_CC=clang \
    BLOOD_WASM_LD=wasm-ld \
    BLOOD_CACHE_DIR=/root/.cache/blood-design-v1

WORKDIR /src

# Copy workspace manifests and lockfile first to cache dependency fetching.
COPY workspace.blood package.lock ./
COPY pkg/web/package.blood pkg/web/package.blood
COPY pkg/web_build/package.blood pkg/web_build/package.blood
COPY pkg/geom/package.blood pkg/geom/package.blood
COPY pkg/path_safe/package.blood pkg/path_safe/package.blood
COPY pkg/limits/package.blood pkg/limits/package.blood
COPY pkg/tiff_ifd/package.blood pkg/tiff_ifd/package.blood
COPY pkg/fs_guard/package.blood pkg/fs_guard/package.blood
COPY pkg/cms/package.blood pkg/cms/package.blood
COPY pkg/uikit/package.blood pkg/uikit/package.blood
COPY pkg/doc/package.blood pkg/doc/package.blood
COPY pkg/worker_proto/package.blood pkg/worker_proto/package.blood
COPY pkg/commands/package.blood pkg/commands/package.blood
COPY pkg/fonts/package.blood pkg/fonts/package.blood
COPY pkg/shaders/package.blood pkg/shaders/package.blood
COPY pkg/vector/package.blood pkg/vector/package.blood
COPY pkg/layout/package.blood pkg/layout/package.blood
COPY pkg/photo/package.blood pkg/photo/package.blood
COPY pkg/photo_heavy/package.blood pkg/photo_heavy/package.blood
COPY pkg/develop/package.blood pkg/develop/package.blood
COPY pkg/raw/package.blood pkg/raw/package.blood
COPY pkg/crdt/package.blood pkg/crdt/package.blood
COPY pkg/flow/package.blood pkg/flow/package.blood
COPY pkg/lint/package.blood pkg/lint/package.blood
COPY pkg/samples/package.blood pkg/samples/package.blood
COPY pkg/scene/package.blood pkg/scene/package.blood
COPY pkg/render/package.blood pkg/render/package.blood
COPY pkg/codec/package.blood pkg/codec/package.blood
COPY pkg/codec_io/package.blood pkg/codec_io/package.blood
COPY pkg/meta/package.blood pkg/meta/package.blood
COPY pkg/catalog/package.blood pkg/catalog/package.blood
COPY pkg/codec_psd/package.blood pkg/codec_psd/package.blood
COPY pkg/codec_presets/package.blood pkg/codec_presets/package.blood
COPY pkg/codec_raster/package.blood pkg/codec_raster/package.blood
COPY pkg/sfnt/package.blood pkg/sfnt/package.blood
COPY pkg/trace/package.blood pkg/trace/package.blood
COPY pkg/prepress/package.blood pkg/prepress/package.blood
COPY pkg/vecfmt/package.blood pkg/vecfmt/package.blood
COPY pkg/raster/package.blood pkg/raster/package.blood
COPY pkg/agent/package.blood pkg/agent/package.blood
COPY apps/site_build/package.blood apps/site_build/package.blood
COPY apps/server/package.blood apps/server/package.blood
COPY apps/editor/package.blood apps/editor/package.blood
COPY apps/workers/photo_core/package.blood apps/workers/photo_core/package.blood
COPY apps/workers/photo/package.blood apps/workers/photo/package.blood
COPY apps/workers/raw_core/package.blood apps/workers/raw_core/package.blood
COPY apps/workers/raw/package.blood apps/workers/raw/package.blood
COPY apps/workers/codecs_core/package.blood apps/workers/codecs_core/package.blood
COPY apps/workers/codecs/package.blood apps/workers/codecs/package.blood
COPY apps/workers/catalog_host/package.blood apps/workers/catalog_host/package.blood
COPY apps/workers/catalog/package.blood apps/workers/catalog/package.blood
COPY apps/workers/vector_core/package.blood apps/workers/vector_core/package.blood
COPY apps/workers/vector/package.blood apps/workers/vector/package.blood
COPY apps/workers/ml/package.blood apps/workers/ml/package.blood
COPY tools/camdb_build/package.blood tools/camdb_build/package.blood

RUN blood pkg fetch

# Copy full workspace sources.
COPY pkg/ pkg/
COPY apps/ apps/
COPY tools/camdb_build/ tools/camdb_build/
COPY web/ web/

# Build site_build, editor.wasm (+ wasm-opt + import allowlist check), dist/, and server binary.
RUN set -eu; \
    if [ -n "${BLOOD_CPU}" ]; then export BLOOD_CPU; fi; \
    mkdir -p target /out; \
    blood --db /tmp/blood-store --frozen build site_build.main \
      --release --opt 2 -o target/site_build; \
    printf '%s\n' '#!/bin/sh' \
      'for a in "$@"; do case "$a" in --version|-v) exec wasm-ld "$@" ;; esac; done' \
      'exec wasm-ld "$@" --mllvm=-inline-threshold=-100000 --mllvm=-enable-merge-functions --mllvm=-hot-cold-split --mllvm=-sink-common-insts --mllvm=-tail-merge-size=1' \
      > /src/target/wasm-ld-editor; \
    chmod +x /src/target/wasm-ld-editor; \
    BLOOD_KEEP_SYMS=1 BLOOD_WASM_LD=/src/target/wasm-ld-editor \
      blood --db /tmp/blood-store --frozen build editor.root \
      --emit cdylib --target wasm32-unknown-unknown \
      --release --opt z --strip-blame --lto full -o target/editor.wasm; \
    rm -f /src/target/wasm-ld-editor; \
    wasm-opt \
      --no-inline='blood$std.*' \
      -O3 \
      --converge \
      --one-caller-inline-max-function-size 0 \
      --reorder-functions-by-name \
      --strip-debug \
      --strip-target-features \
      --enable-simd \
      --enable-bulk-memory \
      --enable-mutable-globals \
      --enable-sign-ext \
      --enable-nontrapping-float-to-int \
      target/editor.wasm -o target/editor.wasm.opt; \
    mv -f target/editor.wasm.opt target/editor.wasm; \
    ./target/site_build --check-wasm target/editor.wasm --profile editor; \
    mkdir -p target/wasm; \
    for spec in \
      "apps/workers/photo:photo-worker.wasm:3:worker" \
      "apps/workers/raw:raw.wasm:3:worker" \
      "apps/workers/codecs:codecs.wasm:2:worker" \
      "apps/workers/catalog:catalog.wasm:z:catalog" \
      "apps/workers/vector:vector-worker.wasm:3:worker" \
      "apps/workers/ml:ml.wasm:2:worker"; do \
      w_pkg="${spec%%:*}"; rest="${spec#*:}"; \
      w_file="${rest%%:*}"; rest="${rest#*:}"; \
      w_opt="${rest%%:*}"; w_prof="${rest#*:}"; \
      w_out="target/wasm/${w_file}"; \
      w_extra=""; \
      if [ "${w_opt}" = "z" ]; then w_extra="--strip-blame --lto full"; fi; \
      blood --db /tmp/blood-store --frozen build "${w_pkg}" \
        --emit cdylib --target wasm32-unknown-unknown \
        --release --opt "${w_opt}" ${w_extra} -o "${w_out}"; \
      wasm-opt -O3 \
        --enable-simd \
        --enable-bulk-memory \
        --enable-mutable-globals \
        --enable-sign-ext \
        --enable-nontrapping-float-to-int \
        "${w_out}" -o "${w_out}.opt"; \
      mv -f "${w_out}.opt" "${w_out}"; \
      ./target/site_build --check-wasm "${w_out}" --profile "${w_prof}"; \
    done; \
    ./target/site_build /out/dist; \
    blood --db /tmp/blood-store --frozen build server.main \
      --release --opt 2 -o /out/bleed; \
    strip --strip-unneeded /out/bleed; \
    rm -rf /tmp/blood-store

# Pre-compress static assets >= 512 B with Brotli (q11) and gzip (-9), keeping only strictly smaller sidecars.
# Skip large quantized model weights under data/models/*.bin (copied from the cached models stage;
# barely shrinks and keeps image layers small & builds fast), and use fast brotli -q 4 on u2netp-q8.bin.
RUN set -eu; \
    rm -f /out/dist/data/models/birefnet-lite-*.bin /out/dist/data/models/isnet-*.bin; \
    find /out/dist -type f -size +511c ! -path '*/data/models/*.bin' \( \
      -name '*.html' -o -name '*.js' -o -name '*.css' -o -name '*.svg' \
      -o -name '*.json' -o -name '*.wasm' -o -name '*.icc' -o -name '*.bin' \
      -o -name '*.txt' -o -name '*.md' -o -name '*.xml' -o -name '*.webmanifest' \
    \) -exec sh -eu -c ' \
      for f do \
        orig="$(wc -c < "$f")"; \
        case "$f" in \
          */data/u2netp-q8.bin) bq=4; gq=6 ;; \
          *) bq=11; gq=9 ;; \
        esac; \
        brotli -f -q "${bq}" -o "${f}.br" "$f"; \
        if [ "$(wc -c < "${f}.br")" -ge "${orig}" ]; then rm -f "${f}.br"; fi; \
        gzip -k -f -"${gq}" "$f"; \
        if [ "$(wc -c < "${f}.gz")" -ge "${orig}" ]; then rm -f "${f}.gz"; fi; \
      done \
    ' _ {} +; \
    chmod -R a+rX /out/dist

FROM ubuntu:24.04 AS runtime

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 65532 nonroot \
    && useradd -u 65532 -g 65532 -M -s /usr/sbin/nologin nonroot

WORKDIR /app

# Copy the pinned ~43 MiB model before /out/dist so its layer stays cached across code-only deploys.
COPY --from=models --chown=65532:65532 /models/birefnet-lite-q8.bin /app/dist/data/models/birefnet-lite-q8.bin
COPY --from=builder --chown=65532:65532 /out/bleed /app/bleed
COPY --from=builder --chown=65532:65532 /out/dist /app/dist

# Leave BLEED_PORT unset so container platforms can override PORT directly.
ENV BLEED_HOST=0.0.0.0 \
    PORT=48995 \
    BLEED_DIST=/app/dist \
    BLEED_STATIC_CACHE=1 \
    BLEED_TRUST_PROXY=1 \
    BLEED_LOG_FORMAT=json

EXPOSE 48995
STOPSIGNAL SIGTERM
USER 65532:65532

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD ["/app/bleed", "healthcheck"]

ENTRYPOINT ["/app/bleed"]
CMD ["serve"]
