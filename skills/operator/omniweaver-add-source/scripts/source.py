#!/usr/bin/env python3
"""Small, portable client for the existing OmniWeaver API. No extra dependencies."""
import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Never forward the platform token to a redirect target.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def settings(root):
    values = {}
    path = root / '.env'
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, value = line.split('=', 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
                value = value[1:-1]
            values[key.strip()] = value
    for key in ('API_TOKEN', 'API_BASE_URL', 'PORT'):
        if key in os.environ:
            values[key] = os.environ[key]
    return values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['contract', 'list', 'get', 'preview', 'apply', 'run', 'items', 'runs'])
    parser.add_argument('--project-root', type=Path, default=Path.cwd())
    parser.add_argument('--base-url')
    parser.add_argument('--source', type=Path, help='Source metadata JSON file; relative paths use --project-root')
    parser.add_argument('--code', type=Path, help='Collector TS file; relative paths use --project-root')
    parser.add_argument('--id', help='Existing source ID obtained from the API; never embed it in collector code')
    args = parser.parse_args()
    config = settings(args.project_root)
    project_root = args.project_root.resolve()
    def input_path(path):
        path = path.expanduser()
        return path.resolve() if path.is_absolute() else (project_root / path).resolve()
    token = config.get('API_TOKEN')
    if not token:
        parser.error('Set API_TOKEN in the environment or project .env')
    base = (args.base_url or config.get('API_BASE_URL') or 'http://127.0.0.1:' + config.get('PORT', '3000')).rstrip('/')
    url = urllib.parse.urlsplit(base)
    if url.scheme not in ('http', 'https') or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ('', '/'):
        parser.error('Use an HTTP(S) API base URL without embedded credentials/query/fragment')
    if url.scheme == 'http' and url.hostname not in ('localhost', '127.0.0.1', '::1'):
        parser.error('Use HTTPS for a remote API')
    opener = urllib.request.build_opener(NoRedirect())

    def request(path, method='GET', value=None, timeout=30):
        data = None if value is None else json.dumps(value, ensure_ascii=False).encode()
        req = urllib.request.Request(base + path, data=data, method=method, headers={
            'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
        })
        try:
            with opener.open(req, timeout=timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            message = error.read(8192).decode('utf-8', errors='replace').replace(token, '[redacted]')
            raise RuntimeError(f'API returned {error.code}: {message}') from None
        except urllib.error.URLError:
            raise RuntimeError('Cannot connect to OmniWeaver API; check service address and availability') from None
        except TimeoutError:
            raise RuntimeError('OmniWeaver API did not answer in time; check the run log') from None

    identifier = urllib.parse.quote(args.id, safe='') if args.id else None
    if args.command in ('contract', 'list'):
        if args.command == 'contract':
            result = request('/api/collector/contract')
        else:
            sources = request('/api/sources')
            # Source code is not needed to pick a target; keep tool context and output small.
            result = [{key: source.get(key) for key in ('id', 'name', 'url', 'type', 'browserProvider', 'enabled', 'intervalSeconds', 'updatedAt')}
                      for source in sources]
    elif args.command == 'get':
        if not identifier:
            parser.error('get requires --id from a previous API response')
        result = request(f'/api/sources/{identifier}')
    elif args.command in ('preview', 'apply'):
        if not args.source or not args.code:
            parser.error('preview/apply require --source and --code')
        metadata = json.loads(input_path(args.source).read_text())
        if not isinstance(metadata, dict):
            parser.error('Source metadata must be a JSON object')
        if any(key in metadata for key in ('id', 'sourceId', 'codeHash', 'API_TOKEN', 'DATABASE_URL')):
            parser.error('Do not put local platform IDs or credentials in source metadata')
        collector_code = input_path(args.code).read_text()
        preserved = {}
        if identifier:
            current = request(f'/api/sources/{identifier}')
            # Preview needs a full source snapshot; the persisted update remains a patch.
            preserved = {key: current[key] for key in (
                'name', 'description', 'contentKind', 'url', 'type', 'config', 'useProxy',
                'browserProvider', 'enabled', 'intervalSeconds', 'auth', 'dependencies', 'report',
            ) if key in current}
        payload = {**preserved, **metadata, 'code': collector_code}
        preview_path = f'/api/sources/{identifier}/preview' if identifier else '/api/sources/preview'
        if args.command == 'preview':
            result = request(preview_path, 'POST', payload, timeout=180)
        elif identifier:
            # The update preflights code/url/config/dependency changes inside the source
            # lock. Do not preview a second time here: a browser source would
            # hit the site twice in a row and may be throttled.
            saved = request(
                f'/api/sources/{identifier}',
                'PUT',
                {**metadata, 'code': collector_code},
                timeout=180,
            )
            result = {key: saved.get(key) for key in ('id', 'name', 'url', 'enabled', 'intervalSeconds')}
            result['previewItemCount'] = None
            result['note'] = 'server preflighted the update; run the source to verify'
        else:
            preview = request(preview_path, 'POST', payload, timeout=180)
            saved = request('/api/sources', 'POST', payload, timeout=180)
            result = {key: saved.get(key) for key in ('id', 'name', 'url', 'enabled', 'intervalSeconds')}
            result['previewItemCount'] = len(preview.get('items', []))
    else:
        if not identifier:
            parser.error('run/items/runs require --id from a previous API response')
        result = request(f'/api/sources/{identifier}/{args.command}', 'POST' if args.command == 'run' else 'GET', timeout=180 if args.command == 'run' else 30)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if args.command == 'run' and result.get('status') != 'succeeded' else 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (RuntimeError, OSError, ValueError) as error:
        # Never emit a traceback containing request headers or the environment.
        print(str(error), file=sys.stderr)
        sys.exit(1)
