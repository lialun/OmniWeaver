ARG NODE_IMAGE=node:24.19.0-bookworm-slim
FROM ${NODE_IMAGE} AS standard
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
# Obscura is started on demand by the server only when a collector opens a
# browser session. It is not a long-running sidecar.
ARG TARGETARCH
ARG OBSCURA_VERSION=v0.2.5
ARG INSTALL_OBSCURA=true
RUN if [ "$INSTALL_OBSCURA" = "true" ]; then \
      set -eu; \
      apt-get update; \
      apt-get install -y --no-install-recommends ca-certificates curl tar; \
      rm -rf /var/lib/apt/lists/*; \
      case "${TARGETARCH:-$(uname -m)}" in \
        amd64|x86_64) arch=x86_64 ;; \
        arm64|aarch64) arch=aarch64 ;; \
        *) echo "Unsupported architecture: ${TARGETARCH:-$(uname -m)}" >&2; exit 1 ;; \
      esac; \
      curl -fsSL "https://github.com/h4ckf0r0day/obscura/releases/download/${OBSCURA_VERSION}/obscura-${arch}-linux-stealth.tar.gz" \
        -o /tmp/obscura.tar.gz; \
      tar -xzf /tmp/obscura.tar.gz -C /usr/local/bin obscura obscura-worker; \
      chmod +x /usr/local/bin/obscura /usr/local/bin/obscura-worker; \
      rm -f /tmp/obscura.tar.gz; \
    fi

ARG INSTALL_CHROME=true
RUN if [ "$INSTALL_CHROME" = "true" ]; then \
      arch="$(dpkg --print-architecture)" \
      && curl -fsSL --retry 3 "https://dl.google.com/linux/direct/google-chrome-stable_current_${arch}.deb" -o /tmp/google-chrome.deb \
      && apt-get update \
      && apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
      && rm -rf /tmp/google-chrome.deb /var/lib/apt/lists/*; \
    fi

COPY package.json package-lock.json LICENSE ./
COPY packages ./packages
COPY apps/server ./apps/server
COPY marketplace ./marketplace
COPY apps/web/package.json ./apps/web/package.json
COPY skills ./skills
COPY docs ./docs
COPY scripts ./scripts

RUN npm ci --omit=dev --ignore-scripts \
  && mkdir -p /app/data/assets /app/data/icons /app/data/browser

ARG OMNI_APPLICATION_COMMIT
ENV OMNI_APPLICATION_COMMIT=${OMNI_APPLICATION_COMMIT}
ENV NODE_ENV=production
ENV HOST=0.0.0.0
EXPOSE 3000

ARG NODE_IMAGE
ENV NODE_IMAGE=${NODE_IMAGE}
ENV RUNTIME_DATA_DIR=/app/data/runtime
RUN mkdir -p /app/data/runtime && chmod 0700 /app/data/runtime
CMD ["node", "apps/server/src/main.ts"]

FROM docker:29-dind AS docker
FROM standard AS enhanced
# Trusted execution host. Submitted code only runs in nested, unprivileged gVisor containers.
COPY --from=docker /usr/local/bin/docker /usr/local/bin/dockerd /usr/local/bin/docker-init /usr/local/bin/docker-proxy /usr/local/bin/runc /usr/local/bin/containerd-shim-runc-v2 /usr/local/bin/
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tar zstd iptables iproute2 kmod e2fsprogs util-linux \
    && arch="$(uname -m)" \
    && curl -fsSL "https://storage.googleapis.com/gvisor/releases/release/latest/${arch}/gvisor.tar.zstd" -o /tmp/gvisor.tar.zstd \
    && curl -fsSL "https://storage.googleapis.com/gvisor/releases/release/latest/${arch}/gvisor.tar.zstd.sha512" -o /tmp/gvisor.tar.zstd.sha512 \
    && cd /tmp && sha512sum -c gvisor.tar.zstd.sha512 \
    && tar --zstd -xf gvisor.tar.zstd -C /usr/local/bin \
    && rm /tmp/gvisor.tar.zstd /tmp/gvisor.tar.zstd.sha512 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /etc/docker \
    && printf '%s\n' '{"runtimes":{"runsc":{"path":"/usr/local/bin/runsc","runtimeArgs":["--platform=systrap","--host-uds=open"]}}}' > /etc/docker/daemon.json

ENTRYPOINT ["sh", "scripts/container-entrypoint.sh"]
CMD ["node", "apps/server/src/main.ts"]
