import { randomInt, randomUUID } from 'node:crypto';
import { deflateSync, crc32 } from 'node:zlib';
import { CollectionError } from '@omniweaver/collector-engine';
import { z } from 'zod';
import type { LlmClient, LlmChatRequest } from './client.ts';
export const probeMode = z.enum(['basic', 'tools', 'stream', 'json', 'vision']);
export type ProbeMode = z.infer<typeof probeMode>;

// Synthetic, lossless solid colour. No stored or user-provided media is sent.
function picture() {
  const colors = [
    ['red', 255, 0, 0],
    ['green', 0, 255, 0],
    ['blue', 0, 0, 255],
    ['white', 255, 255, 255],
    ['black', 0, 0, 0],
  ] as const;
  const [expected, r, g, b] = colors[randomInt(colors.length)];
  const int = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(value);
    return bytes;
  };
  const chunk = (type: string, bytes: Buffer) => {
    const data = Buffer.concat([Buffer.from(type), bytes]);
    return Buffer.concat([int(bytes.length), data, int(crc32(data))]);
  };
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.alloc(96, Buffer.from([r, g, b])),
  ]);
  const image = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk(
      'IHDR',
      Buffer.concat([int(32), int(32), Buffer.from([8, 2, 0, 0, 0])]),
    ),
    chunk('IDAT', deflateSync(Buffer.concat(Array(32).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return {
    expected,
    data: image.toString('base64'),
    choices: colors.map(([key]) => key).join(', '),
  };
}
export async function probeModel(
  client: LlmClient,
  request: LlmChatRequest,
  mode: ProbeMode,
) {
  if (mode === 'tools' || mode === 'basic') return client.chat(request);
  const failed = () =>
    new CollectionError(
      'LLM_CHANNEL_INCOMPATIBLE',
      '当前模型未通过该项能力验证，其他能力需要分别测试。',
    );
  if (mode === 'stream') {
    if (!client.stream) throw failed();
    let received = false;
    const result = await client.stream(request, (part) => {
      if (part.content?.trim()) received = true;
    });
    if (!received || !result.content.trim()) throw failed();
    return result;
  }
  if (mode === 'vision') {
    const { expected, data, choices } = picture();
    const result = await client.chat({
      ...request,
      messages: [
        {
          role: 'user',
          content:
            'Return the solid color in this image. Reply with one word from ' +
            choices +
            '.',
          images: [{ mimeType: 'image/png', data }],
        },
      ],
    });
    if (result.content.trim().toLowerCase() !== expected) throw failed();
    return result;
  }
  const value = randomUUID();
  const result = await client.chat({
    ...request,
    responseFormat: 'json_object',
    messages: [
      {
        role: 'user',
        content:
          'Return only the exact JSON object below. No Markdown, code fences, or explanations.\n' +
          JSON.stringify({ value }),
      },
    ],
  });
  try {
    const reply = JSON.parse(result.content);
    if (reply?.value !== value || Object.keys(reply).length !== 1)
      throw failed();
  } catch {
    throw failed();
  }
  return result;
}
