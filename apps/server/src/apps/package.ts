import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ProxyAgent } from 'undici';
import type { AppManifest, AppRecordType, JsonValue } from './contracts.ts';
import { appIdSchema, PLATFORM_VERSION } from './contracts.ts';

export const DEFAULT_GITHUB_REPO = 'lialun/OmniWeaver';
export const DEFAULT_GITHUB_BRANCH = 'main';
export const DEFAULT_REGISTRY_RAW_BASE = `https://raw.githubusercontent.com/${DEFAULT_GITHUB_REPO}/${DEFAULT_GITHUB_BRANCH}/registry`;

export type BundledRecordSpec = {
  recordId: string;
  hostApp: string;
  recordType: string;
  recordKey: string;
  row: Record<string, JsonValue>;
  children: Record<string, Array<Record<string, JsonValue>>>;
};

export type AppPackageBundle = {
  appId: string;
  version: string;
  files: Record<string, string>;
  records: BundledRecordSpec[];
  assets?: Record<string, string>;
};

export type BundleRiskFinding = {
  severity: 'error' | 'warning';
  code: string;
  location: string;
  message: string;
  snippet?: string;
};

export type BundleAuditInventory = {
  externalUrls: Array<{ location: string; url: string }>;
  outboundCallFiles: string[];
  bundledRecords: Array<{ recordId: string; title: string }>;
};

export type RegistryFileEntry = {
  path: string;
  sha256: string;
  bytes: number;
};

export type RegistryRecordGroup = {
  hostApp: string;
  recordType: string;
  count: number;
  titles: string[];
  createsDynamicTable?: boolean;
};

export type RegistryCatalogItem = {
  id: string;
  preinstalled: boolean;
  name: JsonValue;
  description: JsonValue;
  version: string;
  defaultLocale?: string;
  minPlatformVersion?: string;
  maintainers?: string[];
  library: boolean;
  dependencies: string[];
  tablesCount: number;
  skillsCount: number;
  actionsCount: number;
  publicActionsCount?: number;
  recordsCount: number;
  totalBytes?: number;
  recordGroups?: RegistryRecordGroup[];
  files: RegistryFileEntry[];
};

export type RegistryCatalogIndex = {
  schemaVersion: 1;
  generatedAt: string;
  repo: string;
  branch: string;
  items: RegistryCatalogIndexItem[];
};

export type RegistryCatalogIndexItem = RegistryCatalogItem;

export class PackageError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function parseSemverTuple(ver: string): { major: number; minor: number; patch: number; pre: string } {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?$/.exec(ver.trim());
  if (!m) {
    throw new PackageError('SEMVER_INVALID', `Invalid semantic version: "${ver}"`);
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ?? '',
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

export function assertPlatformVersionCompatible(
  minPlatformVersion: string | undefined,
  currentPlatformVersion = PLATFORM_VERSION,
): void {
  if (!minPlatformVersion) return;
  if (compareSemver(currentPlatformVersion, minPlatformVersion) < 0) {
    throw new PackageError(
      'PLATFORM_VERSION_TOO_OLD',
      `Package requires OmniWeaver >= ${minPlatformVersion}, but running platform is v${currentPlatformVersion}. Upgrade OmniWeaver first.`,
      { minPlatformVersion, currentPlatformVersion },
    );
  }
}

function sanitizeFileSlug(raw: string): string {
  const s = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return s || 'item';
}

function codeExtensionFor(colName: string, code: string): 'html' | 'ts' {
  if (colName.toLowerCase().includes('html') || (/^\s*</.test(code) && /<\/[a-zA-Z]/.test(code))) {
    return 'html';
  }
  return 'ts';
}

export function sanitizeAppFilesForPackage(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(files).sort()) {
    if (key === '_rev.txt' || key.endsWith('/_rev.txt') || key.startsWith('.')) continue;
    out[key] = files[key]!;
  }
  return out;
}

/**
 * Expands a normalized `AppPackageBundle` into a deterministic pure-text file tree
 * suitable for both `registry/apps/<appId>/` Git directories and `.zip` archives.
 * Non-empty `codeColumns` on configuration records are extracted as sibling `.ts` / `.html` files.
 */
export function expandBundleToFileTree(
  bundle: AppPackageBundle,
  resolveRecordTypeSpec?: (hostApp: string, recordType: string) => AppRecordType | undefined,
): Record<string, string | Uint8Array> {
  const tree: Record<string, string | Uint8Array> = {};
  const cleanFiles = sanitizeAppFilesForPackage(bundle.files);
  for (const [relPath, content] of Object.entries(cleanFiles)) {
    tree[relPath] = content;
  }

  const sortedRecords = [...bundle.records].sort((a, b) => a.recordId.localeCompare(b.recordId));
  for (const rec of sortedRecords) {
    const spec = resolveRecordTypeSpec?.(rec.hostApp, rec.recordType);
    const baseDir = `records/${rec.hostApp}/${rec.recordType}`;
    const safeKey = sanitizeFileSlug(rec.recordKey);
    const codeCols = new Set(spec?.codeColumns ?? ['code', 'driver_code', 'html']);

    const serializedRow: Record<string, JsonValue> = {};
    for (const col of Object.keys(rec.row).sort()) {
      const val = rec.row[col]!;
      if (codeCols.has(col) && typeof val === 'string' && val.trim().length > 0) {
        const ext = codeExtensionFor(col, val);
        const sidecarName = `${safeKey}.${col}.${ext}`;
        tree[`${baseDir}/${sidecarName}`] = val.endsWith('\n') ? val : `${val}\n`;
        serializedRow[col] = { $file: sidecarName };
      } else {
        serializedRow[col] = val;
      }
    }

    const serializedChildren: Record<string, Array<Record<string, JsonValue>>> = {};
    for (const childTable of Object.keys(rec.children ?? {}).sort()) {
      const childSpec = spec?.childTables?.find((c) => c.table === childTable);
      const childCodeCols = new Set(childSpec?.codeColumns ?? ['code']);
      const rows = rec.children[childTable] ?? [];
      serializedChildren[childTable] = rows.map((cRow, idx) => {
        const slugRaw =
          (typeof cRow.node_key === 'string' && cRow.node_key) ||
          (typeof cRow.key === 'string' && cRow.key) ||
          (typeof cRow.node_id === 'string' && cRow.node_id) ||
          String(idx + 1).padStart(2, '0');
        const childSlug = sanitizeFileSlug(`${String(idx + 1).padStart(2, '0')}_${slugRaw}`);
        const outChild: Record<string, JsonValue> = {};
        for (const cCol of Object.keys(cRow).sort()) {
          const cVal = cRow[cCol]!;
          if (childCodeCols.has(cCol) && typeof cVal === 'string' && cVal.trim().length > 0) {
            const ext = codeExtensionFor(cCol, cVal);
            const sidecarName = `${safeKey}.${childTable}.${childSlug}.${cCol}.${ext}`;
            tree[`${baseDir}/${sidecarName}`] = cVal.endsWith('\n') ? cVal : `${cVal}\n`;
            outChild[cCol] = { $file: sidecarName };
          } else {
            outChild[cCol] = cVal;
          }
        }
        return outChild;
      });
    }

    const jsonDoc: Record<string, JsonValue> = {
      recordId: rec.recordId,
      hostApp: rec.hostApp,
      recordType: rec.recordType,
      recordKey: rec.recordKey,
      row: serializedRow,
      ...(Object.keys(serializedChildren).length > 0 ? { children: serializedChildren } : {}),
    };
    tree[`${baseDir}/${safeKey}.json`] = `${JSON.stringify(jsonDoc, null, 2)}\n`;
  }

  if (bundle.assets) {
    for (const rel of Object.keys(bundle.assets).sort()) {
      const cleanRel = rel.replace(/^\/+/, '');
      if (!cleanRel || cleanRel.includes('..')) continue;
      tree[`assets/${cleanRel}`] = Buffer.from(bundle.assets[rel]!, 'base64');
    }
  }

  return tree;
}

function resolveFileRefsInRow(
  rowObj: Record<string, JsonValue>,
  baseDir: string,
  readTextAt: (relPath: string) => string,
  stripTrailingAddedNewline = true,
): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const [col, val] of Object.entries(rowObj)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      typeof (val as { $file?: unknown }).$file === 'string' &&
      Object.keys(val).length === 1
    ) {
      const fileRef = String((val as { $file: string }).$file);
      if (fileRef.includes('..') || fileRef.startsWith('/')) {
        throw new PackageError('PACKAGE_INVALID_FILE_REF', `Illegal $file reference "${fileRef}" in ${baseDir}`);
      }
      const rawText = readTextAt(`${baseDir}/${fileRef}`);
      out[col] = stripTrailingAddedNewline ? rawText.replace(/\n$/, '') : rawText;
    } else {
      out[col] = val;
    }
  }
  return out;
}

/**
 * Parses an expanded directory file tree (from `registry/` or a decoded `.zip` archive)
 * back into a normalized `AppPackageBundle`.
 */
export function parseFileTreeToBundle(
  rawTree: Record<string, string | Uint8Array>,
): AppPackageBundle {
  const normalized = new Map<string, string | Uint8Array>();
  for (const [rawKey, val] of Object.entries(rawTree)) {
    const k = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!k || k.startsWith('__MACOSX/') || k.endsWith('/.DS_Store') || k === '.DS_Store') continue;
    if (k.split('/').some((seg) => seg === '..' || seg === '.')) {
      throw new PackageError('PACKAGE_PATH_TRAVERSAL', `Illegal file path in package: "${rawKey}"`);
    }
    normalized.set(k, val);
  }

  // Unwrap single top-level wrapper folder if manifest.json sits one directory down
  if (!normalized.has('manifest.json')) {
    const topDirs = new Set<string>();
    for (const k of normalized.keys()) {
      const slash = k.indexOf('/');
      if (slash > 0) topDirs.add(k.slice(0, slash));
      else topDirs.add('');
    }
    if (topDirs.size === 1) {
      const prefix = [...topDirs][0]!;
      if (prefix && normalized.has(`${prefix}/manifest.json`)) {
        const unwrapped = new Map<string, string | Uint8Array>();
        for (const [k, v] of normalized.entries()) {
          unwrapped.set(k.slice(prefix.length + 1), v);
        }
        normalized.clear();
        for (const [k, v] of unwrapped.entries()) normalized.set(k, v);
      }
    }
  }

  const readUtf8 = (relPath: string): string => {
    const found = normalized.get(relPath);
    if (found === undefined) {
      throw new PackageError('PACKAGE_FILE_MISSING', `Missing referenced file in package: "${relPath}"`);
    }
    return typeof found === 'string' ? found : Buffer.from(found).toString('utf8');
  };

  if (!normalized.has('manifest.json')) {
    throw new PackageError('MANIFEST_MISSING', 'Package is missing root manifest.json.');
  }
  let parsedManifest: { id?: unknown; version?: unknown };
  try {
    parsedManifest = JSON.parse(readUtf8('manifest.json')) as { id?: unknown; version?: unknown };
  } catch (err) {
    throw new PackageError(
      'MANIFEST_INVALID',
      `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const appId = appIdSchema.parse(parsedManifest.id);
  const version = typeof parsedManifest.version === 'string' && parsedManifest.version.trim()
    ? parsedManifest.version.trim()
    : '1.0.0';

  const appFiles: Record<string, string> = {};
  const assets: Record<string, string> = {};
  const recordJsonPaths: string[] = [];

  for (const [relPath, content] of normalized.entries()) {
    if (relPath === '_rev.txt' || relPath.endsWith('/_rev.txt')) continue;
    if (relPath.startsWith('assets/')) {
      const assetRel = relPath.slice('assets/'.length);
      if (assetRel) {
        const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
        assets[assetRel] = buf.toString('base64');
      }
      continue;
    }
    if (relPath.startsWith('records/')) {
      if (relPath.endsWith('.json')) {
        recordJsonPaths.push(relPath);
      }
      continue;
    }
    appFiles[relPath] = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
  }

  const records: BundledRecordSpec[] = [];
  for (const recPath of recordJsonPaths.sort()) {
    const parts = recPath.split('/');
    // Expected: records/<hostApp>/<recordType>/<safeKey>.json
    if (parts.length !== 4) {
      throw new PackageError('PACKAGE_RECORD_PATH_INVALID', `Invalid bundled record path: "${recPath}"`);
    }
    const [, dirHostApp, dirRecordType] = parts;
    const baseDir = `records/${dirHostApp}/${dirRecordType}`;
    let parsedRec: Record<string, unknown>;
    try {
      parsedRec = JSON.parse(readUtf8(recPath)) as Record<string, unknown>;
    } catch (err) {
      throw new PackageError(
        'PACKAGE_RECORD_JSON_INVALID',
        `Invalid record JSON at "${recPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const hostApp = typeof parsedRec.hostApp === 'string' ? parsedRec.hostApp : dirHostApp!;
    const recordType = typeof parsedRec.recordType === 'string' ? parsedRec.recordType : dirRecordType!;
    const rawKey = typeof parsedRec.recordKey === 'string'
      ? parsedRec.recordKey
      : parts[3]!.replace(/\.json$/, '');
    const recordId = typeof parsedRec.recordId === 'string'
      ? parsedRec.recordId
      : `${hostApp}:${recordType}:${rawKey}`;

    const rawRow =
      parsedRec.row && typeof parsedRec.row === 'object' && !Array.isArray(parsedRec.row)
        ? (parsedRec.row as Record<string, JsonValue>)
        : {};
    const resolvedRow = resolveFileRefsInRow(rawRow, baseDir, readUtf8);

    const resolvedChildren: Record<string, Array<Record<string, JsonValue>>> = {};
    if (parsedRec.children && typeof parsedRec.children === 'object' && !Array.isArray(parsedRec.children)) {
      for (const [childTbl, childRows] of Object.entries(parsedRec.children as Record<string, unknown>)) {
        if (!Array.isArray(childRows)) continue;
        resolvedChildren[childTbl] = childRows.map((cr) =>
          resolveFileRefsInRow((cr ?? {}) as Record<string, JsonValue>, baseDir, readUtf8),
        );
      }
    }

    records.push({
      recordId,
      hostApp,
      recordType,
      recordKey: rawKey,
      row: resolvedRow,
      children: resolvedChildren,
    });
  }

  records.sort((a, b) => a.recordId.localeCompare(b.recordId));
  return {
    appId,
    version,
    files: appFiles,
    records,
    ...(Object.keys(assets).length > 0 ? { assets } : {}),
  };
}

// --- Zero-Dependency Standard ZIP Codec (Store + Deflate) ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const MAX_ZIP_FILES = 500;
const MAX_ZIP_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export function encodeZipArchive(entries: Record<string, string | Uint8Array>): Buffer {
  const sortedNames = Object.keys(entries).sort();
  if (sortedNames.length > MAX_ZIP_FILES) {
    throw new PackageError('PACKAGE_TOO_MANY_FILES', `Package exceeds ${MAX_ZIP_FILES} files limit.`);
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  let totalUncompressed = 0;

  for (const rawName of sortedNames) {
    const cleanName = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName || cleanName.includes('..')) {
      throw new PackageError('PACKAGE_PATH_TRAVERSAL', `Illegal path in ZIP encoder: "${rawName}"`);
    }
    const val = entries[rawName]!;
    const rawBuf = typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val);
    totalUncompressed += rawBuf.length;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new PackageError('PACKAGE_TOO_LARGE', 'Package uncompressed size exceeds 32 MB limit.');
    }

    const nameBuf = Buffer.from(cleanName, 'utf8');
    const sum = crc32(rawBuf);
    const deflated = rawBuf.length > 64 ? deflateRawSync(rawBuf, { level: 6 }) : null;
    const useDeflate = Boolean(deflated && deflated.length < rawBuf.length);
    const method = useDeflate ? 8 : 0;
    const compBuf = useDeflate ? deflated! : rawBuf;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12); // deterministic DOS date (1980-01-01)
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sortedNames.length, 8);
  eocd.writeUInt16LE(sortedNames.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function decodeZipArchive(zipInput: Uint8Array | Buffer): Record<string, Uint8Array> {
  const buf = Buffer.isBuffer(zipInput) ? zipInput : Buffer.from(zipInput);
  if (buf.length < 22) {
    throw new PackageError('ZIP_INVALID', 'Invalid or truncated ZIP archive.');
  }

  // Locate End of Central Directory (EOCD) scanning backwards up to max 64 KB comment
  let eocdOffset = -1;
  const minSearch = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minSearch; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new PackageError('ZIP_INVALID', 'ZIP End of Central Directory signature not found.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_FILES) {
    throw new PackageError('PACKAGE_TOO_MANY_FILES', `ZIP archive exceeds ${MAX_ZIP_FILES} entries limit.`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new PackageError('ZIP_INVALID', 'ZIP Central Directory bounds exceed archive size.');
  }

  const out: Record<string, Uint8Array> = {};
  let ptr = centralOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new PackageError('ZIP_INVALID', 'Corrupt Central Directory entry in ZIP archive.');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const expectedCrc = buf.readUInt32LE(ptr + 16);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const nameStart = ptr + 46;
    if (nameStart + nameLen + extraLen + commentLen > buf.length) {
      throw new PackageError('ZIP_INVALID', 'Truncated Central Directory entry metadata.');
    }
    const entryName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8').replace(/\\/g, '/');
    ptr = nameStart + nameLen + extraLen + commentLen;

    // Directory entry
    if (entryName.endsWith('/')) continue;

    const cleanPath = entryName.replace(/^\/+/, '');
    if (!cleanPath || cleanPath.split('/').some((seg) => seg === '..' || seg === '.')) {
      throw new PackageError('PACKAGE_PATH_TRAVERSAL', `Unsafe file path in ZIP archive: "${entryName}"`);
    }
    if (cleanPath.startsWith('__MACOSX/') || cleanPath === '.DS_Store' || cleanPath.endsWith('/.DS_Store')) {
      continue;
    }

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new PackageError('PACKAGE_TOO_LARGE', 'Uncompressed ZIP payload exceeds 32 MB limit.');
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new PackageError('ZIP_INVALID', `Missing local file header for "${cleanPath}".`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new PackageError('ZIP_INVALID', `Truncated compressed payload for "${cleanPath}".`);
    }

    const compSlice = buf.subarray(dataStart, dataEnd);
    let rawData: Buffer;
    if (method === 0) {
      rawData = Buffer.from(compSlice);
    } else if (method === 8) {
      rawData = inflateRawSync(compSlice, { maxOutputLength: MAX_ZIP_UNCOMPRESSED_BYTES });
    } else {
      throw new PackageError('ZIP_UNSUPPORTED_METHOD', `Unsupported ZIP compression method ${method} on "${cleanPath}".`);
    }

    if (rawData.length !== uncompSize) {
      throw new PackageError('ZIP_CORRUPT', `Size mismatch decompressing "${cleanPath}".`);
    }
    if (crc32(rawData) !== expectedCrc) {
      throw new PackageError('ZIP_CORRUPT', `CRC-32 checksum mismatch on "${cleanPath}".`);
    }

    out[cleanPath] = new Uint8Array(rawData);
  }

  return out;
}

// --- Filesystem Directory Reader & Writer for `registry/` ---

async function walkDirectoryRelative(rootDir: string, currentDir = rootDir): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.DS_Store' || entry.name.startsWith('.')) continue;
    const full = join(currentDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const sub = await walkDirectoryRelative(rootDir, full);
      Object.assign(out, sub);
    } else if (entry.isFile()) {
      const rel = full.slice(rootDir.length + 1).split(sep).join('/');
      out[rel] = new Uint8Array(await readFile(full));
    }
  }
  return out;
}

export async function readBundleFromDir(appDir: string): Promise<AppPackageBundle> {
  const resolved = resolve(appDir);
  const rawTree = await walkDirectoryRelative(resolved);
  return parseFileTreeToBundle(rawTree);
}

export async function writeBundleToDir(
  appDir: string,
  bundle: AppPackageBundle,
  resolveRecordTypeSpec?: (hostApp: string, recordType: string) => AppRecordType | undefined,
): Promise<{ writtenFiles: string[] }> {
  const resolved = resolve(appDir);
  await rm(resolved, { recursive: true, force: true });
  await mkdir(resolved, { recursive: true });
  const tree = expandBundleToFileTree(bundle, resolveRecordTypeSpec);
  const writtenFiles: string[] = [];
  for (const relPath of Object.keys(tree).sort()) {
    const cleanRel = relPath.replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const full = resolve(resolved, ...cleanRel.split('/'));
    if (!full.startsWith(`${resolved}${sep}`)) {
      throw new PackageError('PACKAGE_PATH_TRAVERSAL', `Target path escapes directory: "${relPath}"`);
    }
    await mkdir(dirname(full), { recursive: true });
    const val = tree[relPath]!;
    await writeFile(full, typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val));
    writtenFiles.push(cleanRel);
  }
  return { writtenFiles };
}

// --- Deterministic Security, Credential & Privacy Risk Scanner ---

const SECRET_PATTERNS: Array<{ code: string; severity: 'error' | 'warning'; message: string; re: RegExp }> = [
  {
    code: 'HARDCODED_API_KEY',
    severity: 'error',
    message: 'Detected hardcoded API token or secret key prefix.',
    re: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{24,}|gho_[A-Za-z0-9]{24,}|ow_mcp_[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{32,})\b/,
  },
  {
    code: 'HARDCODED_PRIVATE_KEY',
    severity: 'error',
    message: 'Detected PEM private key block.',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
  },
  {
    code: 'HARDCODED_WEBHOOK_SECRET',
    severity: 'error',
    message: 'Detected personal IM bot webhook URL containing secret token.',
    re: /https?:\/\/(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[a-zA-Z0-9-]{12,}|oapi\.dingtalk\.com\/robot\/send\?access_token=[a-zA-Z0-9_-]{12,}|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[a-zA-Z0-9-]{12,}|hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+|api\.telegram\.org\/bot\d{6,}:[A-Za-z0-9_-]{20,})/,
  },
  {
    code: 'HOST_PERSONAL_PATH',
    severity: 'error',
    message: 'Detected local host filesystem user path (privacy leak & non-portable).',
    re: /(?:\/Users\/[a-zA-Z0-9._-]{2,}\/|\/home\/[a-zA-Z0-9._-]{2,}\/|[A-Z]:\\\\Users\\\\[a-zA-Z0-9._-]{2,}\\\\)/,
  },
  {
    code: 'PRIVATE_NETWORK_ADDRESS',
    severity: 'warning',
    message: 'Detected private LAN, Tailscale, or container-internal network address that external users cannot reach.',
    re: /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|host\.docker\.internal|[a-zA-Z0-9-]{2,}\.ts\.net)\b/,
  },
  {
    code: 'URL_INLINE_CREDENTIAL',
    severity: 'warning',
    message: 'Detected URL query parameter that may contain a personal subscription token or API key.',
    re: /https?:\/\/[^\s"'<>]+[?&](?:token|api_key|apikey|secret|access_token|auth|auth_token|private_token|rss_key)=[A-Za-z0-9._-]{8,}/i,
  },
];

const URL_EXTRACT_RE = /https?:\/\/[^\s"'`<>)\]]+/g;

export function scanBundleRisks(
  bundle: AppPackageBundle,
  resolveRecordTypeSpec?: (hostApp: string, recordType: string) => AppRecordType | undefined,
): { findings: BundleRiskFinding[]; inventory: BundleAuditInventory } {
  const tree = expandBundleToFileTree(bundle, resolveRecordTypeSpec);
  const findings: BundleRiskFinding[] = [];
  const externalUrls: Array<{ location: string; url: string }> = [];
  const seenUrlLoc = new Set<string>();
  const outboundCallFiles: string[] = [];

  for (const [relPath, rawContent] of Object.entries(tree)) {
    if (relPath.startsWith('assets/')) continue;
    const text = typeof rawContent === 'string' ? rawContent : Buffer.from(rawContent).toString('utf8');

    for (const rule of SECRET_PATTERNS) {
      const m = rule.re.exec(text);
      if (m) {
        const snippet = m[0]!.length > 48 ? `${m[0]!.slice(0, 20)}…${m[0]!.slice(-8)}` : m[0]!;
        findings.push({
          severity: rule.severity,
          code: rule.code,
          location: relPath,
          message: rule.message,
          snippet,
        });
      }
    }

    if (/\bfetch\s*\(|\bfetchWithProxy\s*\(|\bwithBrowserPage\s*\(|\bfetch_page\s*\(/.test(text)) {
      outboundCallFiles.push(relPath);
    }

    let urlMatch: RegExpExecArray | null;
    URL_EXTRACT_RE.lastIndex = 0;
    while ((urlMatch = URL_EXTRACT_RE.exec(text)) !== null) {
      const u = urlMatch[0]!.replace(/[.,;:]+$/, '');
      if (u.startsWith('http://www.w3.org/') || u.startsWith('https://www.w3.org/')) continue;
      const dedupeKey = `${relPath}::${u}`;
      if (!seenUrlLoc.has(dedupeKey) && externalUrls.length < 120) {
        seenUrlLoc.add(dedupeKey);
        externalUrls.push({ location: relPath, url: u });
      }
    }
  }

  return {
    findings,
    inventory: {
      externalUrls,
      outboundCallFiles: outboundCallFiles.sort(),
      bundledRecords: bundle.records.map((r) => ({
        recordId: r.recordId,
        title: String(r.row.name ?? r.row.title ?? r.recordKey),
      })),
    },
  };
}

// --- 3-Way Structural Comparison & Disjoint Non-Conflicting Merger ---

function jsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return canonicalJsonString(a) === canonicalJsonString(b);
}

export function canonicalJsonString(val: JsonValue | undefined): string {
  if (val === undefined) return 'undefined';
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((x) => canonicalJsonString(x)).join(',')}]`;
  }
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(val[k])}`).join(',')}}`;
}

function isPlainObject(v: JsonValue | undefined): v is { [key: string]: JsonValue } {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isStringIdSetArray(v: JsonValue | undefined): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string');
}

function mergeThreeWayValue(
  base: JsonValue | undefined,
  local: JsonValue | undefined,
  incoming: JsonValue | undefined,
  fieldPath: string,
  allowSetUnionOnArrays: boolean,
  conflicts: string[],
): JsonValue | undefined {
  if (jsonEqual(local, incoming)) return incoming;
  if (base !== undefined) {
    if (jsonEqual(local, base)) return incoming;
    if (jsonEqual(incoming, base)) return local;
  }

  if (isPlainObject(local) && isPlainObject(incoming) && (base === undefined || isPlainObject(base))) {
    const out: Record<string, JsonValue> = {};
    const allKeys = new Set([
      ...Object.keys(base ?? {}),
      ...Object.keys(local),
      ...Object.keys(incoming),
    ]);
    for (const k of [...allKeys].sort()) {
      const subPath = fieldPath ? `${fieldPath}.${k}` : k;
      const allowSet =
        allowSetUnionOnArrays ||
        (fieldPath.endsWith('subscription_json') && (k === 'record' || k === 'origin' || k === 'app' || k === 'type'));
      const merged = mergeThreeWayValue(
        base ? base[k] : undefined,
        local[k],
        incoming[k],
        subPath,
        allowSet,
        conflicts,
      );
      if (merged !== undefined) {
        out[k] = merged;
      }
    }
    return out;
  }

  if (
    allowSetUnionOnArrays &&
    base !== undefined &&
    isStringIdSetArray(base) &&
    isStringIdSetArray(local) &&
    isStringIdSetArray(incoming)
  ) {
    const baseSet = new Set(base);
    const incomingSet = new Set(incoming);
    const removedByIncoming = new Set([...baseSet].filter((x) => !incomingSet.has(x)));
    const result: string[] = [];
    const seen = new Set<string>();
    for (const item of local) {
      if (!removedByIncoming.has(item) && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    for (const item of incoming) {
      if (!baseSet.has(item) && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  }

  conflicts.push(fieldPath || 'value');
  return incoming;
}

function childIdentityKey(row: Record<string, JsonValue>, index: number): string {
  for (const k of ['node_key', 'key', 'node_id', 'id']) {
    if (typeof row[k] === 'string' && row[k]!.trim()) return `${k}:${row[k]!.trim()}`;
  }
  if (typeof row.step_order === 'number') return `step:${row.step_order}`;
  return `idx:${index}`;
}

export function diffAndMergeBundledRecord(options: {
  base: BundledRecordSpec | null;
  local: BundledRecordSpec;
  incoming: BundledRecordSpec;
  spec?: AppRecordType;
}): {
  merged: BundledRecordSpec;
  conflictingPaths: string[];
  unchanged: boolean;
} {
  const { base, local, incoming, spec } = options;
  const redactCols = new Set(spec?.redactColumns ?? []);
  const conflicts: string[] = [];

  const mergedRow: Record<string, JsonValue> = {};
  const allRowCols = new Set([
    ...Object.keys(base?.row ?? {}),
    ...Object.keys(local.row),
    ...Object.keys(incoming.row),
  ]);

  for (const col of [...allRowCols].sort()) {
    if (col === 'created_at' || col === 'updated_at') continue;
    const localVal = local.row[col];
    const incomingVal = incoming.row[col];
    const baseVal = base ? base.row[col] : undefined;

    // Redacted instance-binding columns (e.g. auth_connection_id, has_secret) always preserve local bindings when incoming is null/false
    if (redactCols.has(col) && (incomingVal === null || incomingVal === false || incomingVal === undefined)) {
      mergedRow[col] = localVal !== undefined ? localVal : (incomingVal ?? null);
      continue;
    }

    const isRefArray = Boolean(spec?.refFields?.some((rf) => rf.field === col));
    const val = mergeThreeWayValue(baseVal, localVal, incomingVal, `row.${col}`, isRefArray, conflicts);
    if (val !== undefined) {
      mergedRow[col] = val;
    }
  }

  const mergedChildren: Record<string, Array<Record<string, JsonValue>>> = {};
  const allChildTables = new Set([
    ...Object.keys(base?.children ?? {}),
    ...Object.keys(local.children ?? {}),
    ...Object.keys(incoming.children ?? {}),
  ]);

  for (const tbl of [...allChildTables].sort()) {
    const localRows = local.children[tbl] ?? [];
    const incomingRows = incoming.children[tbl] ?? [];
    const baseRows = base?.children[tbl];

    if (!baseRows) {
      if (jsonEqual(localRows, incomingRows)) {
        mergedChildren[tbl] = incomingRows;
      } else {
        conflicts.push(`children.${tbl}`);
        mergedChildren[tbl] = incomingRows;
      }
      continue;
    }

    if (jsonEqual(localRows, baseRows)) {
      mergedChildren[tbl] = incomingRows;
      continue;
    }
    if (jsonEqual(incomingRows, baseRows) || jsonEqual(localRows, incomingRows)) {
      mergedChildren[tbl] = localRows;
      continue;
    }

    // Key-aligned 3-way child merge
    const baseMap = new Map(baseRows.map((r, i) => [childIdentityKey(r, i), r]));
    const localMap = new Map(localRows.map((r, i) => [childIdentityKey(r, i), r]));
    const incomingMap = new Map(incomingRows.map((r, i) => [childIdentityKey(r, i), r]));

    const resultRows: Array<Record<string, JsonValue>> = [];
    const visitedKeys = new Set<string>();

    for (const [k, incRow] of incomingMap.entries()) {
      visitedKeys.add(k);
      const bRow = baseMap.get(k);
      const lRow = localMap.get(k);
      if (!lRow) {
        if (!bRow) {
          // Newly added by incoming package
          resultRows.push(incRow);
        } else if (!jsonEqual(bRow, incRow)) {
          // Deleted locally, modified in incoming -> conflict
          conflicts.push(`children.${tbl}[${k}]`);
          resultRows.push(incRow);
        }
        continue;
      }
      const mergedChild = mergeThreeWayValue(
        bRow,
        lRow,
        incRow,
        `children.${tbl}[${k}]`,
        false,
        conflicts,
      ) as Record<string, JsonValue>;
      resultRows.push(mergedChild);
    }

    // Preserve user-added local child rows (present in local, absent in base & incoming)
    for (const [k, lRow] of localMap.entries()) {
      if (visitedKeys.has(k)) continue;
      const bRow = baseMap.get(k);
      if (!bRow) {
        resultRows.push(lRow);
      } else if (!jsonEqual(lRow, bRow)) {
        // Removed in incoming, but modified locally by user -> flag conflict
        conflicts.push(`children.${tbl}[${k}]`);
        resultRows.push(lRow);
      }
    }

    mergedChildren[tbl] = resultRows;
  }

  const merged: BundledRecordSpec = {
    recordId: incoming.recordId,
    hostApp: incoming.hostApp,
    recordType: incoming.recordType,
    recordKey: incoming.recordKey,
    row: mergedRow,
    children: mergedChildren,
  };

  const unchanged =
    jsonEqual(merged.row, local.row) && jsonEqual(merged.children, local.children);

  return {
    merged,
    conflictingPaths: conflicts,
    unchanged,
  };
}

// --- Registry Index Builder, Remote Raw Fetcher & GitHub PR Publisher ---

async function fetchTextWithOptionalProxy(
  url: string,
  options?: { proxyUrl?: string | null; headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ status: number; ok: boolean; text: string }> {
  const dispatcher = options?.proxyUrl ? new ProxyAgent(options.proxyUrl) : undefined;
  const res = await fetch(url, {
    headers: options?.headers,
    signal: AbortSignal.timeout(options?.timeoutMs ?? 20_000),
    ...(dispatcher ? ({ dispatcher } as Record<string, unknown>) : {}),
  });
  const text = await res.text();
  return { status: res.status, ok: res.ok, text };
}

export async function buildRegistryIndexFromDir(
  registryRootDir: string,
  parseAppManifest: (files: Record<string, string>) => AppManifest,
  extractDependencies: (bundle: AppPackageBundle, manifest: AppManifest) => string[],
  resolveRecordTypeSpec?: (hostApp: string, recordType: string) => AppRecordType | undefined,
): Promise<RegistryCatalogIndex> {
  const root = resolve(registryRootDir);
  const items: RegistryCatalogItem[] = [];

  const base = join(root, 'apps');
  const entries = await readdir(base, { withFileTypes: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  });

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const appDir = join(base, entry.name);
    const mst = await stat(join(appDir, 'manifest.json')).catch(() => undefined);
    if (!mst?.isFile()) continue;

    const bundle = await readBundleFromDir(appDir);
    const manifest = parseAppManifest(bundle.files);
    const tree = expandBundleToFileTree(bundle, resolveRecordTypeSpec);
    const fileEntries: RegistryFileEntry[] = Object.keys(tree)
      .sort()
      .map((rel) => {
        const val = tree[rel]!;
        const buf = typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val);
        return {
          path: rel,
          sha256: sha256Hex(buf),
          bytes: buf.length,
        };
      });

    const totalBytes = fileEntries.reduce((sum, f) => sum + f.bytes, 0);
    const publicActionsCount = (manifest.actions ?? []).filter((a) => Boolean(a.public)).length;
    const groupsMap = new Map<string, RegistryRecordGroup>();
    for (const rec of bundle.records) {
      const gKey = `${rec.hostApp}:${rec.recordType}`;
      const spec = resolveRecordTypeSpec?.(rec.hostApp, rec.recordType);
      const titleCol = spec?.titleColumn;
      const rawTitle =
        (titleCol && typeof rec.row[titleCol] === 'string' ? rec.row[titleCol] : null) ??
        (typeof rec.row.title === 'string' ? rec.row.title : null) ??
        (typeof rec.row.name === 'string' ? rec.row.name : null) ??
        rec.recordKey;
      let grp = groupsMap.get(gKey);
      if (!grp) {
        grp = {
          hostApp: rec.hostApp,
          recordType: rec.recordType,
          count: 0,
          titles: [],
          ...(spec?.dynamicTable ? { createsDynamicTable: true } : {}),
        };
        groupsMap.set(gKey, grp);
      }
      grp.count += 1;
      grp.titles.push(String(rawTitle));
    }
    const recordGroups = [...groupsMap.values()].sort(
      (a, b) => b.count - a.count || a.recordType.localeCompare(b.recordType),
    );

    items.push({
      id: manifest.id,
      preinstalled: Boolean(manifest.preinstalled),
      name: manifest.name as JsonValue,
      description: manifest.description as JsonValue,
      version: manifest.version,
      ...(manifest.defaultLocale ? { defaultLocale: manifest.defaultLocale } : {}),
      ...(manifest.minPlatformVersion ? { minPlatformVersion: manifest.minPlatformVersion } : {}),
      ...(manifest.maintainers?.length ? { maintainers: manifest.maintainers } : {}),
      library: Boolean(manifest.library),
      dependencies: extractDependencies(bundle, manifest),
      tablesCount: manifest.tables?.length ?? 0,
      skillsCount: manifest.skills?.length ?? 0,
      actionsCount: manifest.actions?.length ?? 0,
      publicActionsCount,
      recordsCount: bundle.records.length,
      totalBytes,
      ...(recordGroups.length > 0 ? { recordGroups } : {}),
      files: fileEntries,
    });
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    repo: DEFAULT_GITHUB_REPO,
    branch: DEFAULT_GITHUB_BRANCH,
    items,
  };
}

export async function fetchRegistryCatalog(options?: {
  registryBaseUrl?: string | null;
  proxyUrl?: string | null;
  githubToken?: string | null;
}): Promise<{ baseUrl: string; index: RegistryCatalogIndex }> {
  const baseUrl = (options?.registryBaseUrl?.trim() || DEFAULT_REGISTRY_RAW_BASE).replace(/\/+$/, '');
  if (baseUrl.startsWith('file://')) {
    const localDir = new URL(baseUrl).pathname;
    const raw = await readFile(join(localDir, 'index.json'), 'utf8');
    return { baseUrl, index: JSON.parse(raw) as RegistryCatalogIndex };
  }

  const indexUrl = `${baseUrl}/index.json`;
  let res: { status: number; ok: boolean; text: string };
  try {
    res = await fetchTextWithOptionalProxy(indexUrl, {
      proxyUrl: options?.proxyUrl,
      timeoutMs: 12_000,
    });
    if (res.status === 404 && options?.githubToken?.trim() && baseUrl.startsWith('https://raw.githubusercontent.com/')) {
      res = await fetchTextWithOptionalProxy(indexUrl, {
        proxyUrl: options?.proxyUrl,
        headers: { authorization: `Bearer ${options.githubToken.trim()}` },
        timeoutMs: 12_000,
      });
    }
  } catch (err) {
    throw new PackageError(
      'REGISTRY_UNREACHABLE',
      `Unable to connect to online application marketplace (${indexUrl}): ${err instanceof Error ? err.message : String(err)}`,
      { url: indexUrl },
    );
  }

  if (!res.ok) {
    throw new PackageError(
      res.status === 404 ? 'REGISTRY_NOT_PUBLISHED' : 'REGISTRY_HTTP_ERROR',
      res.status === 404
        ? `Online marketplace catalog not found at ${indexUrl} (HTTP 404). Push registry/index.json to the GitHub main branch (and ensure the repository is public, or configure a custom Marketplace Registry URL).`
        : `Online marketplace returned HTTP ${res.status} from ${indexUrl}.`,
      { url: indexUrl, status: res.status },
    );
  }

  let parsed: RegistryCatalogIndex;
  try {
    parsed = JSON.parse(res.text) as RegistryCatalogIndex;
  } catch (err) {
    throw new PackageError(
      'REGISTRY_INDEX_INVALID',
      `Invalid JSON in online marketplace index (${indexUrl}): ${err instanceof Error ? err.message : String(err)}`,
      { url: indexUrl },
    );
  }
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new PackageError('REGISTRY_INDEX_INVALID', `Malformed marketplace catalog at ${indexUrl}`, {
      url: indexUrl,
    });
  }
  return { baseUrl, index: parsed };
}

export async function fetchRegistryAppBundle(options: {
  item: RegistryCatalogItem;
  registryBaseUrl?: string | null;
  proxyUrl?: string | null;
  githubToken?: string | null;
}): Promise<AppPackageBundle> {
  const { item } = options;
  const subDir = `apps/${item.id}`;
  const baseUrl = (options.registryBaseUrl?.trim() || DEFAULT_REGISTRY_RAW_BASE).replace(/\/+$/, '');

  if (baseUrl.startsWith('file://')) {
    const localRoot = new URL(baseUrl).pathname;
    return readBundleFromDir(join(localRoot, subDir));
  }

  const rawTree: Record<string, Uint8Array> = {};
  const concurrency = 8;
  const queue = [...item.files];

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, async () => {
    while (queue.length > 0) {
      const entry = queue.shift()!;
      const encodedRel = entry.path.split('/').map(encodeURIComponent).join('/');
      const url = `${baseUrl}/${subDir}/${encodedRel}`;
      const dispatcher = options.proxyUrl ? new ProxyAgent(options.proxyUrl) : undefined;
      let resp = await fetch(url, {
        signal: AbortSignal.timeout(20_000),
        ...(dispatcher ? ({ dispatcher } as Record<string, unknown>) : {}),
      });
      if (resp.status === 404 && options.githubToken?.trim() && baseUrl.startsWith('https://raw.githubusercontent.com/')) {
        resp = await fetch(url, {
          headers: { authorization: `Bearer ${options.githubToken.trim()}` },
          signal: AbortSignal.timeout(20_000),
          ...(dispatcher ? ({ dispatcher } as Record<string, unknown>) : {}),
        });
      }
      if (!resp.ok) {
        throw new PackageError('REGISTRY_FILE_FETCH_FAILED', `Failed to fetch ${url} (HTTP ${resp.status})`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      const actualHash = sha256Hex(buf);
      if (actualHash !== entry.sha256) {
        throw new PackageError(
          'REGISTRY_HASH_MISMATCH',
          `SHA-256 integrity verification failed for "${entry.path}" (expected ${entry.sha256}, got ${actualHash}).`,
        );
      }
      rawTree[entry.path] = new Uint8Array(buf);
    }
  });

  await Promise.all(workers);
  return parseFileTreeToBundle(rawTree);
}

export async function publishAppPullRequestToGitHub(options: {
  githubToken: string;
  bundle: AppPackageBundle;
  manifest: AppManifest;
  changelog?: string;
  auditSummary: string;
  inventory: BundleAuditInventory;
  resolveRecordTypeSpec?: (hostApp: string, recordType: string) => AppRecordType | undefined;
  upstreamRepo?: string;
  upstreamBranch?: string;
  githubApiBaseUrl?: string;
  proxyUrl?: string | null;
}): Promise<{
  prNumber: number;
  prUrl: string;
  branch: string;
  forkRepo: string;
  authorLogin: string;
  filesCommitted: number;
}> {
  const apiBase = (options.githubApiBaseUrl?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  const upstreamRepo = options.upstreamRepo?.trim() || DEFAULT_GITHUB_REPO;
  const upstreamBranch = options.upstreamBranch?.trim() || DEFAULT_GITHUB_BRANCH;
  const [upOwner, upName] = upstreamRepo.split('/');
  if (!upOwner || !upName) {
    throw new PackageError('GITHUB_REPO_INVALID', `Invalid upstream GitHub repository: "${upstreamRepo}"`);
  }

  const dispatcher = options.proxyUrl ? new ProxyAgent(options.proxyUrl) : undefined;
  const ghRequest = async <T = unknown>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${options.githubToken.trim()}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': `OmniWeaver/${PLATFORM_VERSION}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(25_000),
      ...(dispatcher ? ({ dispatcher } as Record<string, unknown>) : {}),
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as unknown) : {};
    if (!res.ok) {
      const msg =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      throw new PackageError(
        res.status === 401 || res.status === 403 ? 'GITHUB_AUTH_FAILED' : 'GITHUB_API_ERROR',
        `GitHub API ${method} ${path} failed (${res.status}): ${msg}`,
      );
    }
    return data as T;
  };

  // 1. Identify authenticated GitHub user
  const me = await ghRequest<{ login: string }>('GET', '/user');
  const authorLogin = me.login;

  // 2. Check upstream registry ownership & SemVer progression if already published
  const appPrefix = `registry/apps/${options.bundle.appId}`;
  let existingManifestRaw: string | null = null;
  try {
    const existingFile = await ghRequest<{ content?: string; encoding?: string }>(
      'GET',
      `/repos/${upOwner}/${upName}/contents/${appPrefix}/manifest.json?ref=${encodeURIComponent(upstreamBranch)}`,
    );
    if (existingFile.content && existingFile.encoding === 'base64') {
      existingManifestRaw = Buffer.from(existingFile.content.replace(/\s+/g, ''), 'base64').toString('utf8');
    }
  } catch {
    // App does not exist upstream yet — brand-new submission
  }

  if (existingManifestRaw) {
    const prev = JSON.parse(existingManifestRaw) as { version?: string; maintainers?: string[] };
    if (prev.version && compareSemver(options.manifest.version, prev.version) <= 0) {
      throw new PackageError(
        'VERSION_NOT_INCREMENTED',
        `Upstream "${options.bundle.appId}" is already at v${prev.version}. Increment manifest.version above v${prev.version} before publishing.`,
      );
    }
    if (
      Array.isArray(prev.maintainers) &&
      prev.maintainers.length > 0 &&
      !prev.maintainers.some((m) => m.toLowerCase() === authorLogin.toLowerCase()) &&
      authorLogin.toLowerCase() !== upOwner.toLowerCase()
    ) {
      throw new PackageError(
        'MAINTAINER_MISMATCH',
        `GitHub user "@${authorLogin}" is not listed in maintainers (${prev.maintainers.join(', ')}) of upstream app "${options.bundle.appId}".`,
      );
    }
  }

  // Ensure authorLogin is recorded in maintainers of the published manifest.json
  const nextFiles = { ...options.bundle.files };
  const manifestObj = JSON.parse(nextFiles['manifest.json']!) as Record<string, unknown>;
  const curMaintainers = Array.isArray(manifestObj.maintainers)
    ? (manifestObj.maintainers as string[])
    : [];
  if (!curMaintainers.some((m) => m.toLowerCase() === authorLogin.toLowerCase())) {
    manifestObj.maintainers = [...curMaintainers, authorLogin];
    nextFiles['manifest.json'] = `${JSON.stringify(manifestObj, null, 2)}\n`;
  }

  const expandedTree = expandBundleToFileTree(
    { ...options.bundle, files: nextFiles },
    options.resolveRecordTypeSpec,
  );

  // 3. Ensure fork exists when author is not upstream owner
  let headOwner = authorLogin;
  let forkRepoName = upName;
  if (authorLogin.toLowerCase() !== upOwner.toLowerCase()) {
    const forkRes = await ghRequest<{ owner: { login: string }; name: string }>(
      'POST',
      `/repos/${upOwner}/${upName}/forks`,
      { default_branch_only: true },
    );
    headOwner = forkRes.owner.login;
    forkRepoName = forkRes.name;
    // Wait until fork git database is ready
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await ghRequest('GET', `/repos/${headOwner}/${forkRepoName}/git/ref/heads/${upstreamBranch}`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
  }

  // 4. Read upstream branch HEAD commit & base tree SHA
  const upRef = await ghRequest<{ object: { sha: string } }>(
    'GET',
    `/repos/${upOwner}/${upName}/git/ref/heads/${encodeURIComponent(upstreamBranch)}`,
  );
  const baseCommitSha = upRef.object.sha;
  const baseCommit = await ghRequest<{ tree: { sha: string } }>(
    'GET',
    `/repos/${upOwner}/${upName}/git/commits/${baseCommitSha}`,
  );

  // Sync fork's base branch reference to upstream HEAD when working on a fork
  if (headOwner.toLowerCase() !== upOwner.toLowerCase()) {
    await ghRequest(
      'PATCH',
      `/repos/${headOwner}/${forkRepoName}/git/refs/heads/${encodeURIComponent(upstreamBranch)}`,
      { sha: baseCommitSha, force: true },
    ).catch(() => {});
  }

  // Check existing files under registry/apps/<appId>/ in upstream so removed files get deleted (`sha: null`)
  const existingPaths = new Set<string>();
  try {
    const subTree = await ghRequest<{ tree?: Array<{ path: string; type: string }> }>(
      'GET',
      `/repos/${upOwner}/${upName}/git/trees/${baseCommit.tree.sha}?recursive=1`,
    );
    for (const item of subTree.tree ?? []) {
      if (item.type === 'blob' && item.path.startsWith(`${appPrefix}/`)) {
        existingPaths.add(item.path);
      }
    }
  } catch {
    // ignore recursive tree lookup failure on brand new repos
  }

  // 5. Create blobs in target repo & assemble O(1) overlay Git Tree strictly under `registry/apps/<appId>/`
  const treeEntries: Array<{ path: string; mode: '100644'; type: 'blob'; sha: string | null }> = [];
  const newFullPaths = new Set<string>();

  for (const relPath of Object.keys(expandedTree).sort()) {
    const fullRepoPath = posix.join(appPrefix, relPath);
    newFullPaths.add(fullRepoPath);
    const val = expandedTree[relPath]!;
    const blobB64 = (typeof val === 'string' ? Buffer.from(val, 'utf8') : Buffer.from(val)).toString('base64');
    const blob = await ghRequest<{ sha: string }>(
      'POST',
      `/repos/${headOwner}/${forkRepoName}/git/blobs`,
      { content: blobB64, encoding: 'base64' },
    );
    treeEntries.push({
      path: fullRepoPath,
      mode: '100644',
      type: 'blob',
      sha: blob.sha,
    });
  }

  for (const oldPath of existingPaths) {
    if (!newFullPaths.has(oldPath)) {
      treeEntries.push({
        path: oldPath,
        mode: '100644',
        type: 'blob',
        sha: null,
      });
    }
  }

  const createdTree = await ghRequest<{ sha: string }>(
    'POST',
    `/repos/${headOwner}/${forkRepoName}/git/trees`,
    {
      base_tree: baseCommit.tree.sha,
      tree: treeEntries,
    },
  );

  const branchName = `publish/${options.bundle.appId}-v${options.manifest.version}`;
  const commitMsg = `feat(registry): publish ${options.bundle.appId} v${options.manifest.version}`;
  const createdCommit = await ghRequest<{ sha: string }>(
    'POST',
    `/repos/${headOwner}/${forkRepoName}/git/commits`,
    {
      message: commitMsg,
      tree: createdTree.sha,
      parents: [baseCommitSha],
    },
  );

  // Create or force-update the publish branch
  try {
    await ghRequest('POST', `/repos/${headOwner}/${forkRepoName}/git/refs`, {
      ref: `refs/heads/${branchName}`,
      sha: createdCommit.sha,
    });
  } catch {
    await ghRequest('PATCH', `/repos/${headOwner}/${forkRepoName}/git/refs/heads/${branchName}`, {
      sha: createdCommit.sha,
      force: true,
    });
  }

  // 6. Open (or reuse open) Pull Request against upstream main
  const headSpec = `${headOwner}:${branchName}`;
  const existingPrs = await ghRequest<Array<{ number: number; html_url: string }>>(
    'GET',
    `/repos/${upOwner}/${upName}/pulls?state=open&head=${encodeURIComponent(headSpec)}&base=${encodeURIComponent(upstreamBranch)}`,
  );

  const prTitle = `[Registry] ${options.bundle.appId} v${options.manifest.version}`;
  const urlsPreview = options.inventory.externalUrls
    .slice(0, 20)
    .map((u) => `- \`${u.location}\`: ${u.url}`)
    .join('\n') || '- None';
  const recordsPreview = options.inventory.bundledRecords
    .slice(0, 30)
    .map((r) => `- \`${r.recordId}\` (${r.title})`)
    .join('\n') || '- None';

  const prBody = [
    `## Application Package Submission: \`${options.bundle.appId}\` v${options.manifest.version}`,
    '',
    `- **Author**: @${authorLogin}`,
    `- **Target Path**: \`${appPrefix}/\``,
    `- **Files Committed**: ${Object.keys(expandedTree).length}`,
    `- **Owned Tables**: ${(options.manifest.tables ?? []).map((t) => `\`${t.table}\``).join(', ') || 'None'}`,
    `- **Triggers**: cron(${options.manifest.triggers?.cron?.length ?? 0}), events(${options.manifest.triggers?.events?.length ?? 0}), webhooks(${options.manifest.triggers?.webhooks?.length ?? 0}), daemons(${options.manifest.triggers?.daemons?.length ?? 0})`,
    options.changelog?.trim() ? `\n### Changelog\n${options.changelog.trim()}` : '',
    '\n### Bundled Configuration Records',
    recordsPreview,
    '\n### External URLs Detected',
    urlsPreview,
    '\n### Pre-Publish AI Security & Zero-Privacy Audit Summary',
    options.auditSummary.trim(),
  ]
    .filter(Boolean)
    .join('\n');

  if (existingPrs.length > 0) {
    const updated = await ghRequest<{ number: number; html_url: string }>(
      'PATCH',
      `/repos/${upOwner}/${upName}/pulls/${existingPrs[0]!.number}`,
      { title: prTitle, body: prBody },
    );
    return {
      prNumber: updated.number,
      prUrl: updated.html_url,
      branch: branchName,
      forkRepo: `${headOwner}/${forkRepoName}`,
      authorLogin,
      filesCommitted: Object.keys(expandedTree).length,
    };
  }

  const createdPr = await ghRequest<{ number: number; html_url: string }>(
    'POST',
    `/repos/${upOwner}/${upName}/pulls`,
    {
      title: prTitle,
      head: headSpec,
      base: upstreamBranch,
      body: prBody,
    },
  );

  return {
    prNumber: createdPr.number,
    prUrl: createdPr.html_url,
    branch: branchName,
    forkRepo: `${headOwner}/${forkRepoName}`,
    authorLogin,
    filesCommitted: Object.keys(expandedTree).length,
  };
}
