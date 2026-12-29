#!/usr/bin/env node
/**
 * Soft LOC observation report for Leaf Agent packages.
 * Outputs per-package src LOC, total src LOC, and Top 5 largest src files
 * for milestone cross-review (informational only; never fails npm test).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');
const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

function walkCodeFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodeFiles(full, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function countLines(filePath: string): number {
  const content = fs.readFileSync(filePath, 'utf8');
  if (content.length === 0) return 0;
  const lines = content.split(/\r?\n/);
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

const pkgDirs = fs
  .readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
  .map((d) => d.name)
  .sort();

const perPackage: Array<{ pkg: string; files: number; lines: number }> = [];
const allFiles: Array<{ file: string; lines: number }> = [];
let grandTotal = 0;

for (const pkg of pkgDirs) {
  const srcDir = path.join(PACKAGES_DIR, pkg, 'src');
  const files = walkCodeFiles(srcDir);
  let pkgTotal = 0;
  for (const file of files) {
    const lines = countLines(file);
    pkgTotal += lines;
    allFiles.push({
      file: path.relative(REPO_ROOT, file).replaceAll(path.sep, '/'),
      lines,
    });
  }
  grandTotal += pkgTotal;
  perPackage.push({ pkg, files: files.length, lines: pkgTotal });
}

allFiles.sort((a, b) => b.lines - a.lines);
const top5 = allFiles.slice(0, 5);

if (process.argv.includes('--json')) {
  process.stdout.write(
    `${JSON.stringify({ totalSrcLines: grandTotal, packages: perPackage, top5Files: top5 }, null, 2)}\n`,
  );
} else {
  process.stdout.write('Leaf Agent packages/*/src LOC report (observational)\n');
  process.stdout.write('--------------------------------------------------\n');
  for (const row of perPackage) {
    process.stdout.write(
      `  ${row.pkg.padEnd(12)} ${String(row.lines).padStart(6)} lines (${row.files} files)\n`,
    );
  }
  process.stdout.write('--------------------------------------------------\n');
  process.stdout.write(`  ${'TOTAL'.padEnd(12)} ${String(grandTotal).padStart(6)} lines\n\n`);
  process.stdout.write('Top 5 largest src files:\n');
  for (const f of top5) {
    process.stdout.write(`  ${String(f.lines).padStart(6)}  ${f.file}\n`);
  }
}
