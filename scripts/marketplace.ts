// Trusted maintainer command. Never import code or run package scripts from Git.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import {
  loadShelf,
  checkPackage,
  summarize,
  checkPublic,
} from '../apps/server/src/marketplace/library.ts';
import {
  compare,
  publishSnapshot,
  validateLibrary,
} from '../apps/server/src/marketplace/distribution.ts';
import {
  type Package,
  marketName,
} from '../apps/server/src/marketplace/contracts.ts';
import { CollectionError } from '@omniweaver/collector-engine';

const git = (...args: string[]) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024,
  });
function tree(ref: string) {
  if (!/^(?:HEAD|origin\/main|[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref))
    throw Error('Invalid reference');
  const commit = git('rev-parse', '--verify', ref + '^{commit}').trim();
  const packs = new Map<string, Package>();
  const files = git('ls-tree', '-rz', commit, '--', 'marketplace/')
    .split('\0')
    .filter(Boolean);
  let total = 0;
  for (const file of files) {
    const [meta, path] = file.split('\t');
    if (!path?.endsWith('.json'))
      throw Error('Only JSON packages are permitted');
    if (
      !/^100644 blob /.test(meta) ||
      !/^marketplace\/[a-z][a-z0-9-]*\.json$/.test(path)
    )
      throw Error('Expected flat application files');
    const data = git('show', commit + ':' + path);
    if ((total += Buffer.byteLength(data)) > 16 * 1024 * 1024)
      throw Error('Catalog size');
    const p = checkPackage(JSON.parse(data));
    if (path !== 'marketplace/' + p.name + '.json' || packs.has(p.name))
      throw Error('Application name mismatch');
    packs.set(p.name, p);
  }
  return packs;
}
async function main() {
  const [action, ref, digest] = process.argv.slice(2);
  const local = await loadShelf();
  if (action === 'check') {
    await validateLibrary(local);
    if (ref)
      for (const p of tree(ref).values()) {
        const incoming = local.get(p.name);
        if (!incoming)
          throw new CollectionError(
            'APPLICATION_BASE_MISSING',
            '已发布名称需保留 ' + p.name,
          );
        compare(p, incoming);
      }
    console.log('Marketplace packages checked:', local.size);
  } else if (action === 'sync') {
    const packs = ref ? tree(ref) : local;
    if (!packs.size) throw Error('No published packages');
    await publishSnapshot('.data/releases', packs);
    console.log('Published local marketplace snapshot:', packs.size);
  } else if (action === 'submit' && ref) {
    const data = await readFile(ref, 'utf8');
    const pack = checkPackage(JSON.parse(data));
    checkPublic(pack);
    const previous = local.get(pack.name);
    if (previous) compare(previous, pack);
    local.set(pack.name, pack);
    await validateLibrary(local);
    const hash = summarize(pack).digest;
    const name = marketName.parse(pack.name);
    const repo = 'lialun/OmniWeaver',
      path = 'marketplace/' + name + '.json';
    console.log(
      'Destination',
      repo,
      path,
      'version',
      pack.version,
      'digest',
      hash,
    );
    if (!digest) {
      console.log(
        'Preview only. Review the complete package and license before authorizing publication.',
      );
      return;
    }
    if (digest !== hash) throw Error('Approval mismatch');
    // Send data only through the local authenticated GitHub CLI. No git checkout,
    // user repository changes or credentials in the package or process arguments.
    const gh = (url: string, payload?: object) =>
      JSON.parse(
        execFileSync(
          'gh',
          [
            'api',
            '--hostname',
            'github.com',
            url,
            ...(payload
              ? [
                  '--method',
                  url.includes('/contents/') ? 'PUT' : 'POST',
                  '--input',
                  '-',
                ]
              : []),
          ],
          {
            input: payload ? JSON.stringify(payload) : undefined,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            maxBuffer: 4 * 1024 * 1024,
          },
        ),
      );
    const user = gh('user').login;
    if (typeof user !== 'string' || !/^[-a-zA-Z0-9]+$/.test(user))
      throw Error('Invalid GitHub identity');
    const remote =
      user.toLowerCase() === 'lialun' ? repo : user + '/OmniWeaver';
    if (
      remote !== repo &&
      gh('repos/' + remote).parent?.full_name?.toLowerCase() !==
        repo.toLowerCase()
    )
      throw Error('Fork required');
    const branch = 'marketplace/' + name + '-' + hash.slice(0, 16);
    const found = gh(
      'repos/' +
        repo +
        '/pulls?state=all&head=' +
        encodeURIComponent(user + ':' + branch),
    );
    if (found.length) {
      console.log('Existing submission', found[0].number, found[0].state);
      return;
    }
    const tip = gh('repos/' + repo + '/git/ref/heads/main').object.sha;
    const folder = gh('repos/' + repo + '/contents/marketplace?ref=' + tip);
    if (!Array.isArray(folder) || folder.length >= 1000)
      throw Error('Check directory size');
    const prior = folder.find((f) => f.path === path);
    if (prior) {
      const base = checkPackage(
        JSON.parse(
          Buffer.from(
            gh('repos/' + repo + '/git/blobs/' + prior.sha).content,
            'base64',
          ).toString('utf8'),
        ),
      );
      compare(base, pack);
      if (summarize(base).digest === hash) throw Error('Already published');
    }
    const branches = gh(
      'repos/' + remote + '/git/matching-refs/heads/' + branch,
    );
    const existing = branches.find(
      (b: { ref: string }) => b.ref === 'refs/heads/' + branch,
    );
    if (!existing)
      gh('repos/' + remote + '/git/refs', {
        ref: 'refs/heads/' + branch,
        sha: tip,
      });
    const title = 'Marketplace ' + name + ' ' + pack.version;
    if (!existing || existing.object.sha === tip) {
      gh('repos/' + remote + '/contents/' + path, {
        message: title,
        branch,
        sha: prior?.sha,
        content: Buffer.from(JSON.stringify(pack, null, 2) + '\n').toString(
          'base64',
        ),
      });
    }
    const diff = gh('repos/' + repo + '/compare/main...' + user + ':' + branch);
    if (
      diff.files?.length !== 1 ||
      diff.files[0].filename !== path ||
      diff.files[0].status === 'removed'
    )
      throw Error('Unexpected PR contents');
    const actual = JSON.parse(
      Buffer.from(
        gh('repos/' + remote + '/git/blobs/' + diff.files[0].sha).content,
        'base64',
      ).toString('utf8'),
    );
    if (JSON.stringify(actual) !== JSON.stringify(pack))
      throw Error('Remote differs');
    const pr = gh('repos/' + repo + '/pulls', {
      title,
      head: user + ':' + branch,
      base: 'main',
      draft: true,
      body: 'Review ' + path + ' and its dependencies. Package SHA-256 ' + hash,
    });
    console.log('Submitted for review', pr.html_url);
  } else throw Error('Expected check, sync or submit');
}
main().catch((e: unknown) => {
  console.error(
    e instanceof CollectionError
      ? e.message
      : 'Marketplace operation failed. Check package, revision, GitHub CLI authorization and contributor fork.',
  );
  process.exitCode = 1;
});
