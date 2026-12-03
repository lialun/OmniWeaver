import type { AssetStore } from '@omniweaver/collector-sdk/host';

/** A small perceptual signature, not an identity or semantic-equality guarantee. */
export async function imageFingerprint(assets: AssetStore, assetId: string) {
  const metadata = await assets.metadata?.(assetId);
  if (metadata && metadata.bytes > 16 * 1024 * 1024)
    return { assetId, fingerprint: null, reason: 'too_large' };
  const found = await assets.get(assetId);
  if (!found) return { assetId, fingerprint: null, reason: 'not_found' };
  if (found.body.length > 16 * 1024 * 1024)
    return { assetId, fingerprint: null, reason: 'too_large' };
  const bytes = found.body;
  const raster =
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ||
    bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ||
    (bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP');
  if (!raster) return { assetId, fingerprint: null, reason: 'unsupported' };
  try {
    const { default: sharp } = await import('sharp');
    const image = sharp(found.body, {
      limitInputPixels: 40_000_000,
      failOn: 'error',
    }).timeout({ seconds: 5 });
    const meta = await image.metadata();
    if (
      !['jpeg', 'png', 'webp'].includes(meta.format ?? '') ||
      !meta.width ||
      !meta.height ||
      (meta.pages ?? 1) > 1
    )
      return { assetId, fingerprint: null, reason: 'unsupported' };
    const pixels = await image
      .rotate()
      .flatten({ background: '#fff' })
      .resize(32, 32, { fit: 'fill' })
      .greyscale()
      .raw()
      .toBuffer();
    // Flat images carry too little visual information to match safely.
    if (Math.max(...pixels) - Math.min(...pixels) < 16)
      return { assetId, fingerprint: null, reason: 'low_detail' };
    const cosine = Array.from({ length: 16 }, (_, u) =>
      Array.from({ length: 32 }, (_, x) =>
        Math.cos(((2 * x + 1) * u * Math.PI) / 64),
      ),
    );
    const values: number[] = [];
    for (let v = 0; v < 16; v++)
      for (let u = 0; u < 16; u++) {
        let sum = 0;
        for (let y = 0; y < 32; y++)
          for (let x = 0; x < 32; x++)
            sum += pixels[y * 32 + x]! * cosine[u]![x]! * cosine[v]![y]!;
        values.push(sum);
      }
    const sorted = values.slice(1).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    let hash = '';
    for (let i = 0; i < 256; i += 4) {
      let digit = 0;
      for (let j = 0; j < 4; j++)
        digit = (digit << 1) | (i + j !== 0 && values[i + j]! > median ? 1 : 0);
      hash += digit.toString(16);
    }
    const rotated = [5, 6, 7, 8].includes(meta.orientation ?? 1);
    return {
      assetId,
      fingerprint: {
        algorithm: 'phash256-v1',
        hash,
        width: rotated ? meta.height : meta.width,
        height: rotated ? meta.width : meta.height,
      },
    };
  } catch {
    // Similarity is optional: bad/unsupported images continue through ordinary recognition.
    return { assetId, fingerprint: null, reason: 'unreadable' };
  }
}
