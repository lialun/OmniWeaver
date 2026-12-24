ARG NODE_IMAGE=node:24.19.0-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app

# Universal pan-Unicode font stack ("No more tofu" across CJK, Latin, Cyrillic, Arabic, Indic, SE Asian & Emoji)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl tar fontconfig \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
    && fc-cache -fv \
    && rm -rf /var/lib/apt/lists/*

# Lightweight stealth CDP browser for the upper-layer `browser` application (launched on demand)
ARG TARGETARCH
ARG OBSCURA_VERSION=v0.2.5
ARG INSTALL_OBSCURA=true
RUN if [ "$INSTALL_OBSCURA" = "true" ]; then \
      set -eu; \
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

ARG INSTALL_CHROME=false
RUN if [ "$INSTALL_CHROME" = "true" ]; then \
      arch="$(dpkg --print-architecture)" \
      && curl -fsSL --retry 3 "https://dl.google.com/linux/direct/google-chrome-stable_current_${arch}.deb" -o /tmp/google-chrome.deb \
      && apt-get update \
      && apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
      && rm -rf /tmp/google-chrome.deb /var/lib/apt/lists/*; \
    fi

COPY package.json package-lock.json LICENSE ./
COPY apps/server ./apps/server
COPY apps/web/package.json ./apps/web/package.json
COPY scripts ./scripts

RUN npm ci --omit=dev --ignore-scripts

ENV NODE_ENV=production
ENV HOST=0.0.0.0
EXPOSE 3000

CMD ["node", "apps/server/src/main.ts"]
