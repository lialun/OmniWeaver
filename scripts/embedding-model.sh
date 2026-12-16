#!/bin/sh
set -eu
umask 022
model=/models/model.gguf
checksum=5a88d266870fbd27c6f329df60de80e2d4cf3bbd5e6f080bd5c1b2e5abb12039
# BusyBox and the model image's coreutils expose different checksum flags.
# Compare the computed digest using POSIX shell rather than implementation-specific options.
verify() { actual=$(sha256sum "$1"); [ "${actual%% *}" = "$checksum" ]; }
if [ -f "$model" ] && verify "$model"; then
  echo 'Embedding model cache verified.'
  exit 0
fi
partial="$model.download"
trap 'rm -f "$partial"' EXIT
trap 'exit 1' HUP INT TERM
curl --fail --location --retry 5 --connect-timeout 20 --max-time 900 \
  --output "$partial" \
  'https://huggingface.co/CompendiumLabs/bge-small-zh-v1.5-gguf/resolve/main/bge-small-zh-v1.5-q8_0.gguf'
verify "$partial" || { echo 'EMBEDDING_MODEL_CHECKSUM_FAILED' >&2; exit 1; }
mv "$partial" "$model"
chmod 644 "$model"
echo 'Embedding model downloaded and verified.'
