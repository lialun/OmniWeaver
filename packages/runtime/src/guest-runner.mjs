// Trusted bootstrap, executed exclusively inside the isolated container.
import http from 'node:http';
import net from 'node:net';
function rpc(path, value) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: '/control/rpc.sock',
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > 16 * 1024 * 1024) {
            res.destroy();
            reject(new Error('MESSAGE_LIMIT'));
          }
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const result = JSON.parse(data);
            res.statusCode === 200
              ? resolve(result)
              : reject(new Error(result.error));
          } catch {
            reject(new Error('CAPABILITY_FAILED'));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(value));
  });
}
// Guest loopback proxy. Direct egress remains impossible with --network=none.
const proxy = http.createServer((req, res) => {
  const upstream = http.request(
    {
      socketPath: '/control/egress.sock',
      method: req.method,
      path: req.url,
      headers: req.headers,
    },
    (incoming) => {
      res.writeHead(incoming.statusCode, incoming.headers);
      incoming.pipe(res);
    },
  );
  upstream.on('error', () => {
    res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
});
proxy.on('connect', (req, client, head) => {
  const upstream = net.connect('/control/egress.sock', () => {
    upstream.write(`CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n\r\n`);
    if (head.length) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.on('error', () => client.destroy());
  client.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
});
await new Promise((resolve) => proxy.listen(18080, '127.0.0.1', resolve));
if (process.argv[2] === 'install') {
  const { spawn } = await import('node:child_process');
  const child = spawn(
    'npm',
    [
      process.argv[3] === 'ci' ? 'ci' : 'install',
      '--omit=dev',
      '--no-audit',
      '--no-fund',
      '--dangerously-allow-all-scripts',
      '--cache=/tmp/npm-cache',
    ],
    { cwd: '/app', stdio: ['ignore', 'ignore', 'pipe'], env: process.env },
  );
  let tail = '',
    diagnostic;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const text = tail + chunk;
    const pattern =
      /(?:^|\n)npm (?:error|ERR!) code ([A-Z0-9_]{2,40})(?:\r?\n|$)/g;
    for (const match of text.matchAll(pattern)) diagnostic = match[1];
    tail = text.slice(-128);
  });
  child.on('close', (code) => {
    // Only the host's finite allowlist may turn this observation into a diagnostic.
    if (code && diagnostic)
      process.stderr.write(`OW_INSTALL_CODE:${diagnostic}\n`);
    process.exit(code ?? 1);
  });
} else {
  try {
    const options = await rpc('/input', null);
    const context = Function(`return (${options.contextFactory})`)()(
      options.input,
      (name, args) => rpc('/call', { name, args }),
    );
    const module = await import('/app/entry.mjs');
    if (typeof module.default !== 'function') throw new Error('ENTRY_INVALID');
    const result = await module.default(context);
    await rpc('/result', { value: result });
    process.exit(0);
  } catch (error) {
    // Host treats the text as untrusted diagnostics and applies business redaction.
    await rpc('/error', {
      message: String(error?.message ?? 'GUEST_FAILED').slice(0, 1000),
    }).catch(() => {});
    process.exit(1);
  }
}
