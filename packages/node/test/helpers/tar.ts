import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createWorkspaceTarball(
  tmpRoot: string,
  name = 'workspace.tar.gz',
  opts: { manifest?: 'tauri' | 'cargo' } = {},
): { tarPath: string; buf: Buffer; sha256: string } {
  const srcDir = path.join(tmpRoot, `src-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(path.join(srcDir, 'apps', 'desktop', 'src-tauri'), { recursive: true });
  if (opts.manifest === 'cargo') {
    fs.writeFileSync(
      path.join(srcDir, 'apps', 'desktop', 'src-tauri', 'Cargo.toml'),
      '[package]\nname = "leaf-desktop"\n',
    );
  } else {
    fs.writeFileSync(
      path.join(srcDir, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'),
      JSON.stringify({ version: '0.1.0' }),
      'utf8',
    );
  }
  const tarPath = path.join(tmpRoot, name);
  const res = spawnSync('tar', ['-czf', tarPath, '-C', srcDir, '.'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `Failed to pack test workspace tar: ${res.stderr}`);
  const buf = fs.readFileSync(tarPath);
  return { tarPath, buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

export function buildRawTarHeaderBlock(
  name: string,
  opts: {
    typeflag?: string;
    size?: number;
    linkname?: string;
    magic?: string;
    prefix?: string;
    mode?: number;
  } = {},
): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  const mode = opts.mode ?? 0o644;
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  header.write('0000000\0', 108, 'ascii');
  header.write('0000000\0', 116, 'ascii');
  header.write(`${(opts.size ?? 0).toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  header.write('00000000000\0', 136, 'ascii');
  header.fill(0x20, 148, 156);
  const typeflag = opts.typeflag ?? '0';
  header[156] = typeflag.length > 0 ? typeflag.charCodeAt(0) : 0;
  if (opts.linkname) {
    header.write(opts.linkname, 157, 100, 'utf8');
  }
  const magic = opts.magic ?? 'ustar\0';
  header.write(magic.slice(0, 6), 257, 'ascii');
  header.write(magic === 'ustar ' ? ' \0' : '00', 263, 'ascii');
  if (opts.prefix) {
    header.write(opts.prefix, 345, 155, 'utf8');
  }

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

export function buildTarEntry(
  name: string,
  opts: {
    typeflag?: string;
    linkname?: string;
    content?: Buffer;
    prefix?: string;
    mode?: number;
  } = {},
): Buffer {
  const content = opts.content ?? Buffer.alloc(0);
  const header = buildRawTarHeaderBlock(name, {
    typeflag: opts.typeflag,
    linkname: opts.linkname,
    size: content.byteLength,
    prefix: opts.prefix,
    mode: opts.mode,
  });
  const paddedLen = Math.ceil(content.byteLength / 512) * 512;
  const body = Buffer.alloc(paddedLen, 0);
  content.copy(body, 0);
  return Buffer.concat([header, body]);
}

export function buildTarArchive(entries: readonly Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024, 0)]);
}

export function createPaxRecord(key: string, value: string): Buffer {
  const body = `${key}=${value}\n`;
  let len = Buffer.byteLength(body, 'utf8') + 2;
  while (true) {
    const candidate = `${len} ${body}`;
    const actual = Buffer.byteLength(candidate, 'utf8');
    if (actual === len) return Buffer.from(candidate, 'utf8');
    len = actual;
  }
}
