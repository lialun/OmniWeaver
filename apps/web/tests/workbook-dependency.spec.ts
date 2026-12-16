import { test, expect } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createRequire } from 'node:module';
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const require = createRequire(import.meta.url);
const fromExcel = createRequire(require.resolve('exceljs'));

test('the patched UUID dependency retains ExcelJS export and extension compatibility', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('记录');
  sheet.addRow(['标题', '数值', '链接']);
  sheet.addRow([
    '正文 😀',
    12,
    { text: '来源', hyperlink: 'https://example.com/report' },
  ]);
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  // ExcelJS's extended conditional-formatting writer calls uuid.v4 through
  // CommonJS. Exercise that actual dependency consumer as well as a workbook.
  sheet.addConditionalFormatting({
    ref: 'B2',
    rules: [
      {
        type: 'dataBar',
        priority: 1,
        gradient: false,
        cfvo: [{ type: 'min' }, { type: 'max' }],
        color: { argb: 'FF08634F' },
      },
    ],
  });
  const bytes = await workbook.xlsx.writeBuffer();
  const restored = new ExcelJS.Workbook();
  await restored.xlsx.load(bytes);
  const output = restored.getWorksheet('记录')!;
  expect(output.getCell('A2').value).toBe('正文 😀');
  expect(output.getCell('B2').value).toBe(12);
  expect(output.getCell('C2').value).toEqual({
    text: '来源',
    hyperlink: 'https://example.com/report',
  });
  expect(output.views[0]?.state).toBe('frozen');
  expect(output.conditionalFormattings[0]?.rules[0]?.type).toBe('dataBar');
});

test('the installed ExcelJS extractor cannot write through a sibling-prefix ZIP path', async () => {
  const unzipper: {
    Extract(options: { path: string }): NodeJS.ReadWriteStream & {
      promise(): Promise<void>;
    };
  } = fromExcel('unzipper');
  const root = await mkdtemp(join(tmpdir(), 'ow-workbook-extract-'));
  try {
    const target = join(root, 'dest');
    await mkdir(target);
    // ZIP contains public.txt plus ../dest-sibling/marker.txt. All paths are
    // inside this fixture's disposable parent, even with the vulnerable reader.
    const zip = Buffer.from(
      'UEsDBAoAAAAAAMcQiF0AAAAAAAAAAAAAAAADAAAALi4vUEsDBAoAAAAAAMcQiF0AAAAAAAAAAAAAAAAQAAAALi4vZGVzdC1zaWJsaW5nL1BLAwQKAAAAAADHEIhdaTdA4AwAAAAMAAAAGgAAAC4uL2Rlc3Qtc2libGluZy9tYXJrZXIudHh0Zml4dHVyZS1vbmx5UEsDBAoAAAAAAMcQiF0dLrQ7BgAAAAYAAAAKAAAAcHVibGljLnR4dHB1YmxpY1BLAQIUAAoAAAAAAMcQiF0AAAAAAAAAAAAAAAADAAAAAAAAAAAAEAAAAAAAAAAuLi9QSwECFAAKAAAAAADHEIhdAAAAAAAAAAAAAAAAEAAAAAAAAAAAABAAAAAhAAAALi4vZGVzdC1zaWJsaW5nL1BLAQIUAAoAAAAAAMcQiF1pN0DgDAAAAAwAAAAaAAAAAAAAAAAAAAAAAE8AAAAuLi9kZXN0LXNpYmxpbmcvbWFya2VyLnR4dFBLAQIUAAoAAAAAAMcQiF0dLrQ7BgAAAAYAAAAKAAAAAAAAAAAAAAAAAJMAAABwdWJsaWMudHh0UEsFBgAAAAAEAAQA7wAAAMEAAAAAAA==',
      'base64',
    );
    await Readable.from([zip])
      .pipe(unzipper.Extract({ path: target }))
      .promise();
    expect(await readFile(join(target, 'public.txt'), 'utf8')).toBe('public');
    const escaped = await stat(join(root, 'dest-sibling/marker.txt')).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    expect(escaped).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the installed archive glob retains absolute exclusions in a brace-containing directory', async () => {
  const fromArchive = createRequire(fromExcel.resolve('archiver'));
  const utils: {
    file: {
      expand(
        options: { cwd: string; ignore: string[]; nodir: boolean },
        pattern: string,
      ): string[];
    };
  } = fromArchive('archiver-utils');
  const root = await mkdtemp(join(tmpdir(), 'ow-workbook-glob-'));
  try {
    const cwd = join(root, '{fixture}');
    await mkdir(cwd);
    await writeFile(join(cwd, 'public.txt'), 'public');
    await writeFile(join(cwd, 'private.txt'), 'private');
    expect(
      utils.file.expand(
        { cwd, ignore: [join(cwd, 'private.txt')], nodir: true },
        '**/*',
      ),
    ).toEqual(['public.txt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
