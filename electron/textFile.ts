/**
 * Byte-exact text file reading/writing for the inline editor. No dependencies.
 * Encoding detection, Windows-1252 tables and the in-place write are ported
 * from MyNotepad (electron/main.ts), which is already tested.
 */
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import type { LineEnding, TextEncodingKind } from '../shared/types';

export type { LineEnding, TextEncodingKind } from '../shared/types';

/**
 * On-disk text encodings we round-trip. Files are re-saved in the encoding
 * they were read with, so a UTF-8 BOM, UTF-16 or legacy ANSI (Windows-1252)
 * file is not silently converted or corrupted on save.
 */
function detectBom(buf: Buffer): TextEncodingKind | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return 'utf8bom';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  return null;
}

const BINARY_SNIFF_BYTES = 8192;
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/**
 * Windows-1252 bytes 0x80-0x9F (the rest equal their Latin-1 code point).
 * Spelled out because Node's TextDecoder('windows-1252') decodes this range
 * as Latin-1 control characters, which would turn "€" into U+0080.
 * Unassigned bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) map to the same code
 * point, as in the WHATWG encoding standard, so they round-trip.
 */
const CP1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178
];

function decodeCp1252(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    const codes = new Array<number>(end - start);
    for (let i = start; i < end; i++) {
      const b = bytes[i];
      codes[i - start] = b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : b;
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}

/** Unicode code point -> Windows-1252 byte. */
let cp1252Encoder: Map<number, number> | null = null;
function getCp1252Encoder(): Map<number, number> {
  if (!cp1252Encoder) {
    cp1252Encoder = new Map();
    for (let b = 0; b < 256; b++) {
      cp1252Encoder.set(b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : b, b);
    }
  }
  return cp1252Encoder;
}

/**
 * Decodes a file's bytes (port of MyNotepad decodeFile). Never throws: binary
 * content (odd-length UTF-16, or a NUL byte in the first 8 KB) is reported
 * with isBinary instead.
 */
export function decodeText(buf: Buffer): {
  text: string;
  isBinary: boolean;
  encoding: TextEncodingKind;
} {
  const bom = detectBom(buf);
  if (bom === 'utf16le' || bom === 'utf16be') {
    if ((buf.length - 2) % 2 !== 0) {
      return { text: '', isBinary: true, encoding: bom };
    }
    const body = Buffer.from(buf.subarray(2));
    if (bom === 'utf16be') body.swap16();
    return { text: body.toString('utf16le'), isBinary: false, encoding: bom };
  }
  const body = bom === 'utf8bom' ? buf.subarray(3) : buf;
  if (body.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { text: '', isBinary: true, encoding: bom ?? 'utf8' };
  }
  try {
    return { text: utf8Strict.decode(body), isBinary: false, encoding: bom ?? 'utf8' };
  } catch {
    // Not valid UTF-8: most likely a legacy ANSI file. Decoding it as UTF-8
    // would replace every accented character with U+FFFD and saving would
    // then destroy them for good.
    return { text: decodeCp1252(body), isBinary: false, encoding: 'windows1252' };
  }
}

/**
 * Line-ending style of a text. Mixed endings (or old-Mac lone CR) are flagged,
 * because Monaco normalises every line to one EOL and saving would rewrite
 * lines the user never touched.
 */
export function detectEol(text: string): { eol: LineEnding; mixed: boolean } {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (c === 10) {
      lf++;
    }
  }
  const kinds = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  return { eol: crlf > 0 ? 'CRLF' : 'LF', mixed: kinds > 1 || cr > 0 };
}

/**
 * Encodes text for disk. Returns the encoding actually used: text that
 * Windows-1252 cannot represent (e.g. an emoji typed into an ANSI file) is
 * encoded as UTF-8 rather than losing characters; the caller decides whether
 * that change is acceptable.
 */
export function encodeText(
  text: string,
  encoding: TextEncodingKind
): { data: Buffer; encoding: TextEncodingKind } {
  switch (encoding) {
    case 'utf8bom':
      return {
        data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
        encoding
      };
    case 'utf16le':
      return {
        data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
        encoding
      };
    case 'utf16be':
      return {
        data: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]),
        encoding
      };
    case 'windows1252': {
      const map = getCp1252Encoder();
      const out = Buffer.alloc(text.length);
      let i = 0;
      for (const ch of text) {
        const b = map.get(ch.codePointAt(0)!);
        if (b === undefined) return { data: Buffer.from(text, 'utf8'), encoding: 'utf8' };
        out[i++] = b;
      }
      return { data: out.subarray(0, i), encoding };
    }
    default:
      return { data: Buffer.from(text, 'utf8'), encoding: 'utf8' };
  }
}

export function applyEol(text: string, eol: LineEnding): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === 'CRLF' ? normalized.replace(/\n/g, '\r\n') : normalized;
}

export function hashBytes(buf: Buffer): string {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function writeAllAndSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    offset += fs.writeSync(fd, data, offset, data.length - offset, offset);
  }
  fs.ftruncateSync(fd, data.length);
  fs.fsyncSync(fd);
}

/**
 * Writes an EXISTING file in place (never creates one). Opened with r+ rather
 * than w: permissions, ownership and hard links are kept, Windows does not
 * refuse hidden/system files (EPERM on "w"), and nothing is truncated before
 * the new content is ready.
 */
export function writeInPlace(absPath: string, data: Buffer): void {
  const fd = fs.openSync(absPath, 'r+');
  try {
    writeAllAndSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

function normForCompare(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p;
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(normForCompare(parent), normForCompare(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export type RepoFileErrorCode =
  | 'invalid'
  | 'no-repo'
  | 'missing'
  | 'outside'
  | 'git-dir'
  | 'not-file';

export class RepoFileError extends Error {
  constructor(
    public readonly code: RepoFileErrorCode,
    message: string
  ) {
    super(message);
  }
}

/**
 * Resolves a repo-relative path to a real file inside the repository's working
 * tree, rejecting anything that escapes it (../, absolute paths, symlinks or
 * junctions pointing outside) or that lies inside .git.
 */
export async function resolveRepoFile(
  repoPath: string,
  relPath: string,
  _opts: { forWrite: boolean }
): Promise<string> {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.includes('\0') ||
    path.isAbsolute(relPath) ||
    path.win32.isAbsolute(relPath) ||
    typeof repoPath !== 'string' ||
    !repoPath ||
    repoPath.includes('\0')
  ) {
    throw new RepoFileError('invalid', 'Invalid file path.');
  }
  let repoReal: string;
  try {
    repoReal = await fsp.realpath(path.resolve(repoPath));
    await fsp.stat(path.join(repoReal, '.git'));
  } catch {
    throw new RepoFileError('no-repo', 'Repository not found.');
  }
  const joined = path.resolve(repoReal, relPath);
  if (!isInside(repoReal, joined)) {
    throw new RepoFileError('invalid', 'Path is outside the repository.');
  }
  let real: string;
  try {
    real = await fsp.realpath(joined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new RepoFileError('missing', 'File no longer exists.');
    }
    throw err;
  }
  if (!isInside(repoReal, real)) {
    throw new RepoFileError('outside', 'File resolves outside the repository.');
  }
  const segments = path.relative(repoReal, real).split(/[\\/]+/);
  if (segments.some((s) => s.toLowerCase() === '.git')) {
    throw new RepoFileError('git-dir', 'Files inside .git cannot be edited.');
  }
  const st = await fsp.stat(real);
  if (!st.isFile()) {
    throw new RepoFileError('not-file', 'Not a regular file.');
  }
  return real;
}
