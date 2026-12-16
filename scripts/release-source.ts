// Local release preflight. Never uploads data or reads the deployment environment.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  utimesSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  copyFileSync,
  constants,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const roots =
  /^(?:apps\/(?:server|web)|packages|docs|scripts|examples|skills|marketplace|\.github)\//;
const single =
  /^(?:\.dockerignore|\.env\.example|\.gitignore|\.prettierrc|[A-Z_]+\.md|LICENSE|Dockerfile|compose(?:\.[\w-]+)*\.yaml|package(?:-lock)?\.json|tsconfig\.json)$/;
const placeholder = /^data\/(?:assets\/|browser\/|icons\/)?\.gitkeep$/;
const privateName =
  /(^|\/)(?:\.env(?:\..*)?|\.git|\.data|node_modules|\.agents|\.claude|coverage|dist|test-results|playwright-report|id_rsa|id_ed25519)(?:$|\/)|\.(?:pem|key|p12|pfx|db|sqlite3?|dump|bak|log|zip|tgz|woff2?|ttf|otf)$/i;
const privateMaterial =
  /-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{36,}|sk-[A-Za-z0-9_-]{28,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/;

export function checkReleasePath(path: string) {
  if (
    path.split('/').some((part) => !part || part === '.' || part === '..') ||
    /[\x00-\x1f\\:]/.test(path) ||
    (!roots.test(path) && !single.test(path) && !placeholder.test(path)) ||
    path.startsWith('apps/server/data/') ||
    (path !== '.env.example' && privateName.test(path))
  )
    throw Error('RELEASE_PRIVATE_PATH: ' + JSON.stringify(path));
}
export function checkReleaseBody(path: string, bytes: Buffer) {
  if (placeholder.test(path) && bytes.length)
    throw Error('RELEASE_NONEMPTY_PLACEHOLDER: ' + path);
  if (privateMaterial.test(bytes.toString('utf8')))
    throw Error('RELEASE_POSSIBLE_SECRET: ' + path);
}

function main() {
  const args = process.argv.slice(2);
  const pack = args.includes('--pack');
  if (
    pack === args.includes('--check') ||
    args.some((a) => !['--check', '--pack', '--worktree'].includes(a))
  )
    throw Error('Use --check or --pack [--worktree]');
  const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const git = (...argv: string[]) =>
    execFileSync('git', argv, { cwd: root, encoding: 'utf8' });
  if (
    pack &&
    !args.includes('--worktree') &&
    git('status', '--porcelain', '--untracked-files=normal').trim()
  )
    throw Error(
      'RELEASE_DIRTY_TREE: use --worktree for a local candidate including uncommitted sources',
    );
  const paths = [
    ...new Set(
      git('ls-files', '-co', '--exclude-standard', '-z')
        .split('\0')
        .filter(Boolean),
    ),
  ].sort();
  const digest = createHash('sha256');
  const included = new Set<string>();
  const links = new Map<string, string[]>();
  const staging = pack ? mkdtempSync(join(tmpdir(), 'ow-release-')) : undefined;
  try {
    for (const path of paths) {
      const file = join(root, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue; // removed in this checkout
      checkReleasePath(path);
      if (!stat.isFile() || realpathSync(file) !== file)
        throw Error('RELEASE_NOT_REGULAR: ' + path);
      const bytes = readFileSync(file);
      checkReleaseBody(path, bytes);
      if (path.endsWith('.md')) {
        const body = bytes.toString('utf8').replace(/```[\s\S]*?```/g, '');
        for (const match of body.matchAll(/\]\(([^\s()]+)\)/g)) {
          const ref = match[1].split(/[?#]/)[0];
          if (!ref || /^(?:[a-z]+:|\/|\{|`)/i.test(ref)) continue;
          const dest = relative(
            root,
            resolve(dirname(file), decodeURIComponent(ref)),
          ).replaceAll('\\', '/');
          links.set(path, [...(links.get(path) ?? []), dest]);
        }
      }
      included.add(path);
      digest
        .update(path + '\0' + (stat.mode & 0o111 ? 'x' : '-'))
        .update(createHash('sha256').update(bytes).digest());
      if (staging) {
        const target = join(staging, 'OmniWeaver', path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes, {
          mode: stat.mode & 0o111 ? 0o755 : 0o644,
          flag: 'wx',
        });
        utimesSync(target, 946684800, 946684800);
      }
    }
    for (const path of [
      'README.md',
      'SECURITY.md',
      'LICENSE',
      'CONTRIBUTING.md',
      '.env.example',
      'apps/server/schema.sql',
      'package-lock.json',
      'compose.yaml',
      'compose.standard.yaml',
    ])
      if (!included.has(path)) throw Error('RELEASE_MISSING: ' + path);
    for (const [path, targets] of links)
      for (const dest of targets)
        if (
          !included.has(dest) &&
          ![...included].some((f) => f.startsWith(dest + '/'))
        )
          throw Error('RELEASE_BROKEN_LINK: ' + path + ' -> ' + dest);
    const id = digest.digest('hex').slice(0, 12);
    console.log('Source files checked', included.size, id);
    if (!staging) return;
    const dir = join(root, '.data/exports');
    mkdirSync(dir, { recursive: true });
    const filename = 'OmniWeaver-source-' + id + '.zip';
    const output = join(dir, filename);
    const staged = join(staging, filename);
    execFileSync('zip', ['-Xq', filename, '-@'], {
      cwd: staging,
      env: { ...process.env, TZ: 'UTC' },
      input: [...included].map((p) => 'OmniWeaver/' + p + '\n').join(''),
    });
    execFileSync('unzip', ['-tq', staged]);
    if (!existsSync(output))
      copyFileSync(staged, output, constants.COPYFILE_EXCL);
    else if (!readFileSync(output).equals(readFileSync(staged)))
      throw Error('RELEASE_FILE_CONFLICT');
    console.log(
      filename,
      createHash('sha256').update(readFileSync(output)).digest('hex'),
    );
  } finally {
    if (staging) rmSync(staging, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  main();
