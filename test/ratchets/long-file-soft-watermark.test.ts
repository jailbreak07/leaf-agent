import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as runRatchets from '../../scripts/run-ratchets.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Ratchet (d): pure non-blocking 800-LOC soft cohesion watermark', () => {
  it('removes scripts/arch-long-file-exemptions.json and deletes hard-cap / manifest-validation exports', () => {
    const legacyManifestPath = path.join(REPO_ROOT, 'scripts', 'arch-long-file-exemptions.json');
    assert.equal(
      fs.existsSync(legacyManifestPath),
      false,
      'scripts/arch-long-file-exemptions.json must not exist',
    );

    const exportsRecord = runRatchets as Record<string, unknown>;
    assert.equal(runRatchets.SOFT_WATERMARK_LOC, 800);
    assert.equal('UNAPPROVED_HARD_CAP_LOC' in exportsRecord, false);
    assert.equal('MAX_EXEMPTION_LOC' in exportsRecord, false);
    assert.equal('ARCH_LONG_FILE_EXEMPTIONS_REL_PATH' in exportsRecord, false);
    assert.equal('validateLongFileExemptionsManifest' in exportsRecord, false);
    assert.equal('loadLongFileExemptionsManifest' in exportsRecord, false);
  });

  it('emits 0 [ARCH-COHESION-HINT] warnings and passes for files <= 800 LOC', () => {
    const warnings: string[] = [];
    const res = runRatchets.evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/empty.ts', content: '' },
        { relPath: 'packages/kernel/src/small.ts', loc: 250 },
        { relPath: 'packages/kernel/src/exact-800.ts', loc: 800 },
        {
          relPath: 'packages/kernel/src/content-800.ts',
          content: `${Array.from({ length: 800 }, (_, i) => `const x${i} = ${i};`).join('\n')}\n`,
        },
      ],
      { warn: (msg: string) => warnings.push(msg) },
    );

    assert.equal(res.ok, true);
    assert.equal(res.softWatermarkLoc, 800);
    assert.equal(res.violations.length, 0);
    assert.equal(res.hints.length, 0);
    assert.equal(warnings.length, 0);
  });

  it('emits [ARCH-COHESION-HINT] and passes with 0 failures for > 800 LOC modules (including 950 and 1500 LOC)', () => {
    const warnings: string[] = [];
    const res = runRatchets.evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/edge-801.ts', loc: 801 },
        { relPath: 'packages/kernel/src/cohesive-950.ts', loc: 950 },
        { relPath: 'packages/kernel/src/cohesive-1500.ts', loc: 1500 },
        { relPath: 'apps/console/src/DeepStateMachine.tsx', loc: 2200 },
      ],
      { warn: (msg: string) => warnings.push(msg) },
    );

    assert.equal(res.ok, true);
    assert.equal(res.violations.length, 0);
    assert.equal(res.hints.length, 4);
    assert.equal(warnings.length, 4);

    assert.ok(warnings[0]?.includes('[ARCH-COHESION-HINT] packages/kernel/src/edge-801.ts (801 LOC'));
    assert.ok(warnings[1]?.includes('[ARCH-COHESION-HINT] packages/kernel/src/cohesive-950.ts (950 LOC'));
    assert.ok(warnings[2]?.includes('[ARCH-COHESION-HINT] packages/kernel/src/cohesive-1500.ts (1500 LOC'));
    assert.ok(warnings[3]?.includes('[ARCH-COHESION-HINT] apps/console/src/DeepStateMachine.tsx (2200 LOC'));
    assert.ok(warnings[1]?.includes('single-responsibility cohesion'));
    assert.equal(warnings[1]?.includes('arch-long-file-exemptions.json'), false);

    // Shrinking a previously >800 LOC file back <= 800 LOC passes cleanly with 0 hints and 0 errors
    const shrunkWarnings: string[] = [];
    const shrunkRes = runRatchets.evaluateLongFileRatchet(
      [{ relPath: 'packages/kernel/src/cohesive-950.ts', loc: 790 }],
      { warn: (msg: string) => shrunkWarnings.push(msg) },
    );
    assert.equal(shrunkRes.ok, true);
    assert.equal(shrunkRes.violations.length, 0);
    assert.equal(shrunkRes.hints.length, 0);
    assert.equal(shrunkWarnings.length, 0);
  });

  it('preserves countLinesOfCode and Ratchet (d) source scope matching semantics', () => {
    assert.equal(runRatchets.countLinesOfCode(''), 0);
    assert.equal(runRatchets.countLinesOfCode('a\nb\n'), 2);
    assert.equal(runRatchets.countLinesOfCode('a\r\nb\r\nc'), 3);

    assert.equal(runRatchets.isRatchetDSourceScopePath('packages/kernel/src/index.ts'), true);
    assert.equal(runRatchets.isRatchetDSourceScopePath('apps/console/src/App.tsx'), true);
    assert.equal(runRatchets.isRatchetDSourceScopePath('packages/kernel/test/foo.test.ts'), false);
    assert.equal(runRatchets.isRatchetDSourceScopePath('../escape.ts'), false);
  });

  it('summarizes > 800 LOC hints into 1 concise line when verbose is false', () => {
    const summaryWarnings: string[] = [];
    const res = runRatchets.evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/a.ts', loc: 900 },
        { relPath: 'packages/kernel/src/b.ts', loc: 1200 },
      ],
      { warn: (msg: string) => summaryWarnings.push(msg), verbose: false },
    );
    assert.equal(res.ok, true);
    assert.equal(res.hints.length, 2);
    assert.equal(summaryWarnings.length, 1);
    assert.match(summaryWarnings[0] ?? '', /\[ARCH-COHESION-HINT\] 2 modules exceed 800-LOC soft watermark/);
    assert.match(summaryWarnings[0] ?? '', /LEAF_ARCH_VERBOSE=1/);
  });
});
