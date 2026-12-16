# Disposable Linux integration host; never use this privileged image as an untrusted executor.
FROM node:24.19.0-alpine AS node
FROM docker:29-dind
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN apk add --no-cache libstdc++ util-linux e2fsprogs curl zstd tar \
 && ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && arch="$(uname -m)" \
 && curl -fsSL "https://storage.googleapis.com/gvisor/releases/release/latest/${arch}/gvisor.tar.zstd" -o /tmp/gvisor.tar.zstd \
 && curl -fsSL "https://storage.googleapis.com/gvisor/releases/release/latest/${arch}/gvisor.tar.zstd.sha512" -o /tmp/gvisor.tar.zstd.sha512 \
 && cd /tmp && sha512sum -c gvisor.tar.zstd.sha512 \
 && tar --zstd -xf gvisor.tar.zstd -C /usr/local/bin \
 && rm /tmp/gvisor.tar.zstd /tmp/gvisor.tar.zstd.sha512
RUN mkdir -p /etc/docker && printf '%s\n' '{"runtimes":{"runsc":{"path":"/usr/local/bin/runsc","runtimeArgs":["--platform=systrap","--host-uds=open"]}}}' > /etc/docker/daemon.json

COPY host-cgroup.ts host-daemon.sh /usr/local/lib/omniweaver/
COPY LICENSE /usr/local/share/licenses/omniweaver/LICENSE
