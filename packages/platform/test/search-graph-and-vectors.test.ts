import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_EMBEDDING_DIMS,
  computeEmbeddingContentHash,
  cosineSimilarityInt8Blobs,
  cosineSimilarityPreparedInt8,
  dequantizeInt8Blob,
  extractCodeFileIndexSummary,
  extractDeterministicGraphRefs,
  extractExportedCodeSymbols,
  extractIssueTemporalInterval,
  extractNoteTemporalInterval,
  extractQueryCodeAnchors,
  isInvalidatedAtTimestamp,
  isSanitizedDeliverableTarget,
  isValidDeliverableGraphPath,
  prepareInt8Query,
  quantizeFloat32ToInt8Blob,
} from '../src/index.ts';

function makeDeterministicVec(dims: number, seed: number): Float32Array {
  const out = new Float32Array(dims);
  let x = seed >>> 0;
  for (let i = 0; i < dims; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x / 0xffffffff) * 2 - 1;
  }
  return out;
}

function floatCosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

describe('search-graph-and-vectors (@leaf/platform): deterministic graph extraction, temporal intervals, Int8 vectors, and full-file symbol exports', () => {
  it('deterministically extracts issue/note/file/symbol/commit refs and valid-time [validAt, invalidAt) intervals', () => {
    const text = `
      关联工单 I204 与 I205，遵守 note145 红线。
      核心入口在 packages/store/src/gateway-search-ro.ts:120 与 \`search-index-writer.ts\`。
      参考 https://example.com/ignored.js 与 user@ignored.ts 不应误匹配。
      导出符号 \`buildLexicalFtsQueryPlan\` 与 export class SearchReadOnlyQueries 协同工作。
    `;
    const refs = extractDeterministicGraphRefs(text, { selfKind: 'issue', selfId: 'I204' });
    const keys = new Set(refs.map((r) => `${r.edgeType}:${r.dstKind}:${r.dstId}`));

    assert.ok(!keys.has('mentions_issue:issue:I204'));
    for (const expected of [
      'mentions_issue:issue:I205',
      'mentions_note:note:note145',
      'mentions_file:code_file:packages/store/src/gateway-search-ro.ts',
      'mentions_file:code_file:gateway-search-ro.ts',
      'mentions_file:code_file:search-index-writer.ts',
      'mentions_symbol:symbol:buildLexicalFtsQueryPlan',
      'mentions_symbol:symbol:SearchReadOnlyQueries',
    ]) {
      assert.ok(keys.has(expected), `missing ${expected}`);
    }
    assert.ok(!keys.has('mentions_file:code_file:ignored.js'));
    assert.ok(!keys.has('mentions_file:code_file:ignored.ts'));

    const noteInterval = extractNoteTemporalInterval(1000, { supersededAt: 5000, supersededBy: 'note205' });
    assert.equal(noteInterval.validAt, 1000);
    assert.equal(noteInterval.invalidAt, 5000);
    assert.equal(noteInterval.supersededBy, 'note205');
    assert.equal(isInvalidatedAtTimestamp(noteInterval, 3000), false);
    assert.equal(isInvalidatedAtTimestamp(noteInterval, 5000), true);

    const issueInterval = extractIssueTemporalInterval(1000, 4000, 'cancelled', {});
    assert.equal(issueInterval.validAt, 1000);
    assert.equal(issueInterval.invalidAt, 4000);
    assert.equal(isInvalidatedAtTimestamp(issueInterval, 2500), false);
    assert.equal(isInvalidatedAtTimestamp(issueInterval, 4000), true);

    // Git commit SHA extraction vs false positives
    const commitText = `
      已合入 main（7a25c9cf4）与 76641baf5，完整提交 0123456789abcdef0123456789abcdef01234567。
      不应误提：1234567890、deadbeef、#1a2b3c4、0x1a2b3c4d、del-sim-c172f0c4、
      550e8400-e29b-41d4-a716-446655440000、以及 64 位 sha256
      a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90。
    `;
    const commits = extractDeterministicGraphRefs(commitText).filter((r) => r.edgeType === 'mentions_commit').map((r) => r.dstId);
    assert.deepEqual(commits, ['7a25c9cf4', '76641baf5', '0123456789abcdef0123456789abcdef01234567']);
    assert.deepEqual(extractQueryCodeAnchors('7a25c9cf4').commits, ['7a25c9cf4']);
    assert.deepEqual(extractQueryCodeAnchors('1234567890 deadbeef').commits, []);
  });

  it('ReDoS guard: extracts pathological 120KB-200KB inputs and hostile queries strictly in linear O(N) time', () => {
    for (const c of [
      { label: '200KB a. repeat', input: 'a.'.repeat(100_000) },
      { label: '200KB a/ repeat', input: 'a/'.repeat(100_000) },
      { label: '150KB dotted tokens', input: 'a.b.c.foo '.repeat(15_000) },
      { label: '120KB mixed path+export', input: `${'a.'.repeat(55_000)} packages/store/src/search-graph.ts ${'export '.repeat(1_000)}` },
    ]) {
      const t0 = performance.now();
      assert.ok(Array.isArray(extractDeterministicGraphRefs(c.input)));
      assert.ok(performance.now() - t0 <= 50, `O(N) budget exceeded for ${c.label}`);
    }

    const t0 = performance.now();
    extractDeterministicGraphRefs('a.'.repeat(100_000), { maxScanChars: 250_000 });
    assert.ok(performance.now() - t0 <= 50);

    const tq0 = performance.now();
    assert.deepEqual(extractQueryCodeAnchors('a.'.repeat(50_000)).codeFiles, []);
    assert.ok(performance.now() - tq0 <= 20);
  });

  it('filters brand/product noise from mentions_symbol, keeps 2-word PascalCase symbols, and validates deliverable paths', () => {
    const proseWithBrands = `
      Comparing DeepSeek, OpenCode, OpenAI, GitHub, Cloudflare, FreeHand, HostHatch,
      Apple, MacOS, Windows, Linux, Playwright, Docker, Podman, LeafAgent, FileVault,
      ClaudeCode, OpenHands, OpenRouter, CodeBuddy, and WorkBuddy in prose.
      Even backticked \`DeepSeek\`, \`OpenCode\`, \`GitHub\`, and \`node_modules\` are noise.
      Real symbols: export class ReadPool, \`ChatPane\`, \`owner_issue_state\`,
      renderPanel(), ctx.execInboxPost, expandDeterministicSearchGraph, WorkerCapabilityProxy,
      TurnScheduler, InboxRail, ContextGuard, and NodeRegistry.
    `;
    const symbols = new Set(extractDeterministicGraphRefs(proseWithBrands).filter((r) => r.edgeType === 'mentions_symbol').map((r) => r.dstId));

    for (const brand of [
      'DeepSeek', 'OpenCode', 'OpenAI', 'GitHub', 'Cloudflare', 'FreeHand', 'HostHatch', 'Apple', 'MacOS',
      'Windows', 'Linux', 'Playwright', 'Docker', 'Podman', 'LeafAgent', 'FileVault', 'ClaudeCode',
      'OpenHands', 'OpenRouter', 'CodeBuddy', 'WorkBuddy', 'node_modules',
    ]) {
      assert.ok(!symbols.has(brand), `brand token "${brand}" must not be indexed`);
    }
    for (const expected of [
      'ReadPool', 'ChatPane', 'owner_issue_state', 'renderPanel', 'execInboxPost',
      'expandDeterministicSearchGraph', 'WorkerCapabilityProxy', 'TurnScheduler', 'InboxRail', 'ContextGuard', 'NodeRegistry',
    ]) {
      assert.ok(symbols.has(expected), `missing symbol "${expected}"`);
    }

    const proseTurnRefs = extractDeterministicGraphRefs('The TurnScheduler drops wakeups when ContextGuard trips; NodeRegistry and InboxRail regressed.');
    assert.deepEqual(proseTurnRefs.filter((r) => r.edgeType === 'mentions_symbol').map((r) => r.dstId).sort(), ['ContextGuard', 'InboxRail', 'NodeRegistry', 'TurnScheduler']);
    for (const sym of ['TurnScheduler', 'InboxRail', 'ContextGuard', 'NodeRegistry']) {
      assert.deepEqual(extractQueryCodeAnchors(sym).symbols, [sym]);
      assert.deepEqual(extractQueryCodeAnchors(`${sym} wakeup`).symbols, [sym]);
    }
    assert.deepEqual(extractQueryCodeAnchors('DeepSeek OpenCode FreeHand HostHatch').symbols, []);

    for (const bad of [
      '! -f "${REL}/apps/console-vnext/dist/index.html"', '-z "${CONSOLE_DIST_ENV}" && -r /etc/leaf/leaf.env',
      '"$p" == /var/lib/leaf-agent/*', '[[ -f /tmp/a.md ]]', 'a.md', 'path.md', 'notes.md', '*.md', 'file?.md',
      'a..b', '~/workspace/../lockbox/20261107T2008/README.txt', '...draft-1-truncation-metadata.md',
      '.../live-project-system-prompt-2026-12-02.txt', '文件路径 / note ID', '   ', '/etc/passwd\n/tmp/a.md',
      "'quoted-token'", 'D:\\Projects\\..\\notes.md', 'C:\\Users\\Alice\\..\\secret.md', 'C:\\', 'C:\\Users\\Alice\\.ssh\\id_rsa',
    ]) {
      assert.equal(isSanitizedDeliverableTarget(bad), false);
      assert.equal(isValidDeliverableGraphPath(bad), false);
    }

    for (const good of [
      '/workspace/LeafAgent/deliver/report.html', '~/LeafAgent/deliver/report.md', 'mac:~/LeafAgent/projects/a/spec.html',
      'local:~/LeafAgent/projects/a/spec.html', 'C:\\Users\\Alice\\Makefile', 'C:\\Users\\Alice\\work\\report.html',
      'D:/Projects/demo/summary.md', '~\\LeafAgent\\deliver\\report.html', 'deliver/report.html', 'docs/design.md',
      'big-align-job-pipeline-2026-11-24/jpipe1-plugin-harness-and-funnel.md', '~/workspace/agent-content/top-c/',
      '/tmp/example-workspace/x/版本对比-a123456789..b987654321-2025-01-15.md', "/Users/mac/Owner's draft.md",
    ]) {
      assert.equal(isSanitizedDeliverableTarget(good), true);
      assert.equal(isValidDeliverableGraphPath(good), true);
    }

    assert.equal(isSanitizedDeliverableTarget('C:\\Users\\Alice\\work\\report.html', { requireAbsoluteOrTilde: true }), true);
    assert.equal(isSanitizedDeliverableTarget('~\\LeafAgent\\deliver\\report.html', { requireAbsoluteOrTilde: true }), true);
    assert.equal(isSanitizedDeliverableTarget('D:\\Projects\\..\\notes.md', { requireAbsoluteOrTilde: true }), false);
  });

  it('quantizes and dequantizes 384d vectors into 388B Int8 blobs with >0.999 cosine fidelity and fast scoring', () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    assert.equal(dims, 384);

    const v1 = makeDeterministicVec(dims, 101);
    const v2 = makeDeterministicVec(dims, 202);
    const vNear = new Float32Array(dims);
    for (let i = 0; i < dims; i += 1) vNear[i] = v1[i]! * 0.88 + v2[i]! * 0.12;

    const b1 = quantizeFloat32ToInt8Blob(v1);
    const b2 = quantizeFloat32ToInt8Blob(v2);
    const bNear = quantizeFloat32ToInt8Blob(vNear);
    assert.equal(b1.byteLength, dims + 4);

    const dq1 = dequantizeInt8Blob(b1, dims);
    assert.equal(dq1.length, dims);
    assert.ok(floatCosine(v1, dq1) > 0.999);

    const trueNearCos = floatCosine(v1, vNear);
    const int8NearCos = cosineSimilarityInt8Blobs(b1, bNear, dims);
    assert.ok(Math.abs(trueNearCos - int8NearCos) < 0.005);

    const prepared = prepareInt8Query(v1);
    assert.ok(Math.abs(cosineSimilarityPreparedInt8(prepared, bNear) - int8NearCos) < 1e-6);
    assert.ok(Math.abs(cosineSimilarityPreparedInt8(prepared, bNear.subarray(4)) - int8NearCos) < 1e-6);
    assert.equal(cosineSimilarityPreparedInt8(prepared, quantizeFloat32ToInt8Blob(new Float32Array(dims))), 0);

    assert.throws(() => quantizeFloat32ToInt8Blob([1, Number.NaN, 0]), /Non-finite/);
    assert.throws(() => quantizeFloat32ToInt8Blob([]), /empty/);

    assert.equal(computeEmbeddingContentHash('hello').length, 16);
    assert.equal(computeEmbeddingContentHash('hello'), computeEmbeddingContentHash('hello'));
    assert.notEqual(computeEmbeddingContentHash('hello'), computeEmbeddingContentHash('world'));

    const corpus = Array.from({ length: 1000 }, (_, i) => (i % 2 === 0 ? b1 : b2));
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < corpus.length; i += 1) acc += cosineSimilarityPreparedInt8(prepared, corpus[i]!);
    assert.ok(Number.isFinite(acc));
    assert.ok(performance.now() - t0 < 50);
  });

  it('extracts exported symbols across full >40KB source files in O(N) time without starving backtick symbols', () => {
    const importHeader = Array.from({ length: 85 }, (_, i) => `import { helperSymbolNumber${i}, type HelperConfigType${i} } from './internal/module-${i}.ts';`).join('\n');
    assert.ok(importHeader.length > 5_000);

    const fullSource = `${importHeader}
export interface ActiveDeliverableRow { filePath: string; }
export type DeliverableDedupCandidate = { sourceId: string; filePath: string };
export async function queryActiveDeliverables(db: unknown): Promise<ActiveDeliverableRow[]> { return []; }
export class DeliverableProjectionIndex { run() {} }
export const DELIVERABLE_CANONICAL_LIMIT = 500;
${'// padding comment line\n'.repeat(1800)}
function internalDedup() {}
export { internalDedup as dedupeDeliverableRowsBySourcePath, queryActiveDeliverables as default };
exports.legacyCommonJsHelper = () => {};
`;
    assert.ok(fullSource.length > 40_000);

    const symbols = extractExportedCodeSymbols(fullSource);
    for (const expected of [
      'ActiveDeliverableRow', 'DeliverableDedupCandidate', 'queryActiveDeliverables',
      'DeliverableProjectionIndex', 'DELIVERABLE_CANONICAL_LIMIT', 'dedupeDeliverableRowsBySourcePath', 'legacyCommonJsHelper',
    ]) {
      assert.ok(symbols.includes(expected), `missing export "${expected}"`);
    }
    assert.ok(!symbols.includes('helperSymbolNumber0'));

    const summary = extractCodeFileIndexSummary('packages/store/src/deliverables.ts', fullSource);
    assert.equal(summary.filePath, 'packages/store/src/deliverables.ts');
    assert.ok(summary.summaryText.includes('queryActiveDeliverables') && summary.summaryText.includes('dedupeDeliverableRowsBySourcePath'));
    assert.ok(!summary.summaryText.includes('helperSymbolNumber0'));

    const lateSource = `${importHeader}\n${'// filler\n'.repeat(4000)}\nexport function lateExportedDeliverableScanner() {}\n`;
    assert.ok(extractDeterministicGraphRefs(lateSource).some((r) => r.edgeType === 'mentions_symbol' && r.dstId === 'lateExportedDeliverableScanner'));

    const t0 = performance.now();
    assert.deepEqual(extractExportedCodeSymbols('export {'.repeat(131_072)), []);
    assert.ok(performance.now() - t0 < 50);

    const manyExports = Array.from({ length: 30 }, (_, i) => `export function exportedAlphaFn${i}() {}`).join('\n');
    assert.ok(extractDeterministicGraphRefs(`See \`importantBacktickTarget\`\n${manyExports}`).some((r) => r.edgeType === 'mentions_symbol' && r.dstId === 'importantBacktickTarget'));
  });
});
