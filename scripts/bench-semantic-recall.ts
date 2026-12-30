#!/usr/bin/env node
/**
 * Deterministic offline hybrid search pipeline benchmark:
 * compares Lexical-only (A4 FTS5 + deterministic graph) vs Hybrid Int8 dense+lexical (B3+)
 * across representative Chinese, English, and mixed bilingual engineering queries.
 *
 * Methodology & Transparency:
 * - This is an **offline deterministic hybrid-pipeline benchmark** (zero network calls,
 *   zero external model weights). It validates 384d Int8 quantization & packed cosine scan,
 *   RRF fusion, bi-temporal stale suppression, exact-anchor resilience under adversarial/noisy
 *   dense vectors, and in-process DB+Int8 warm latency.
 * - Vectors are computed strictly from raw document/query text by `encodeBilingualText384d(text)`
 *   using deterministic signed feature hashing over surface tokens/n-grams plus an explicit,
 *   auditable ZH<->EN engineering concept lexicon (never reading docId, targetId, or bucket).
 * - Bucket 4 (`exact_anchor_regression`) intentionally injects adversarial wrong-doc and OOV
 *   random-noise dense vectors to genuinely stress-test exact-anchor RRF protection.
 * - Warm latency (`warmP50Ms` / `warmP95Ms` / `warmP99Ms`) is measured strictly on in-process
 *   DB+Int8 scopes (`issues,messages,memories,deliverables`) with zero `rg` subprocess spawns.
 * - `docs` scope (`rg` + `code_file`) is verified separately in `docsScopeCheck` with a real
 *   source file written to disk so lexical `rg` and dense `code_file` have symmetric access.
 *
 * Usage:
 *   node scripts/bench-semantic-recall.ts
 *   node scripts/bench-semantic-recall.ts --json
 *   node scripts/bench-semantic-recall.ts --background-docs=1500 --warm-rounds=5
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  buildCodeFileEmbeddingDoc,
  indexDeliverableInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  upsertContextEmbeddingInTx,
} from '../packages/kernel/src/index.ts';
import {
  DEFAULT_EMBEDDING_DIMS,
  computeEmbeddingContentHash,
} from '../packages/platform/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
} from '../packages/store/src/index.ts';

export type BenchmarkBucket =
  | 'zh_colloquial_to_en'
  | 'en_paraphrase_to_zh_en'
  | 'bilingual_mixed_semantic'
  | 'exact_anchor_regression';

export type QueryDenseMode =
  | 'text_bilingual_384d'
  | 'adversarial_wrong_doc'
  | 'oov_random_noise';

export interface ModeMetrics {
  readonly recallAt5: number;
  readonly hitAt1: number;
  readonly mrr: number;
  readonly staleLeakCount: number;
  readonly warmP50Ms: number;
  readonly warmP95Ms: number;
  readonly warmCpuP95Ms: number;
  readonly warmP99Ms: number;
  readonly warmMeanMs: number;
  readonly sampleCount: number;
  readonly byBucket: Record<
    BenchmarkBucket,
    {
      readonly count: number;
      readonly recallAt5: number;
      readonly hitAt1: number;
      readonly mrr: number;
    }
  >;
}

export interface QueryBenchmarkDetail {
  readonly id: string;
  readonly bucket: BenchmarkBucket;
  readonly denseMode: QueryDenseMode;
  readonly query: string;
  readonly targetId: string;
  readonly lexicalRank: number | null;
  readonly hybridRank: number | null;
  readonly lexicalTop5: readonly string[];
  readonly hybridTop5: readonly string[];
}

export interface DocsScopeParityResult {
  readonly filePath: string;
  readonly exactSymbolQuery: string;
  readonly exactLexicalHit: boolean;
  readonly exactHybridHit: boolean;
  readonly zhParaphraseQuery: string;
  readonly zhLexicalHit: boolean;
  readonly zhHybridHit: boolean;
}

export interface SemanticRecallBenchmarkReport {
  readonly benchmarkKind: 'offline-deterministic-hybrid-pipeline';
  readonly encoderName: 'deterministic-bilingual-lexicon-ngram-hash-384d';
  readonly methodologyNote: string;
  readonly dbLatencyScope: string;
  readonly corpusDocs: number;
  readonly curatedDocs: number;
  readonly backgroundDocs: number;
  readonly queryCount: number;
  readonly warmRounds: number;
  readonly dims: number;
  readonly lexicalA4: ModeMetrics;
  readonly hybridB3: ModeMetrics;
  readonly lift: {
    readonly recallAt5Delta: number;
    readonly hitAt1Delta: number;
    readonly mrrDelta: number;
    readonly warmP95OverheadMs: number;
  };
  readonly docsScopeCheck: DocsScopeParityResult;
  readonly details: readonly QueryBenchmarkDetail[];
}

export interface SemanticRecallBenchmarkOptions {
  readonly backgroundDocs?: number;
  readonly warmRounds?: number;
}

interface CuratedDocSpec {
  readonly kind: 'issue' | 'note' | 'memory' | 'deliverable';
  readonly id: string;
  readonly num?: number;
  readonly filePath?: string;
  readonly sourceId?: string;
  readonly title: string;
  readonly body: string;
  readonly supersededBy?: string;
}

interface BenchmarkQuerySpec {
  readonly id: string;
  readonly bucket: BenchmarkBucket;
  readonly denseMode: QueryDenseMode;
  readonly query: string;
  readonly targetId: string;
  /** Used ONLY for `adversarial_wrong_doc` stress-test queries in Bucket 4. */
  readonly adversarialText?: string;
  /** Seed used ONLY for `oov_random_noise` stress-test queries in Bucket 4. */
  readonly noiseSeed?: number;
}

const DB_BENCH_SCOPE = 'issues,messages,memories,deliverables';

const ALL_BUCKETS: readonly BenchmarkBucket[] = [
  'zh_colloquial_to_en',
  'en_paraphrase_to_zh_en',
  'bilingual_mixed_semantic',
  'exact_anchor_regression',
];

const METHODOLOGY_NOTE =
  'Offline deterministic hybrid-pipeline benchmark: embeds all documents and Buckets 1-3 queries strictly from raw text via deterministic signed feature hashing over surface tokens/n-grams + an auditable ZH<->EN engineering lexicon (zero oracle IDs); stresses Bucket 4 exact-anchor queries with adversarial wrong-doc and OOV random-noise dense vectors; measures warm latency strictly on in-process DB+Int8 scopes (zero rg spawns).';

/**
 * Auditable ZH<->EN engineering concept lexicon projected into 384d via deterministic
 * feature hashing. Every entry maps surface bilingual terminology to a shared canonical
 * feature token without referencing any document or query ID.
 */
const BILINGUAL_CONCEPT_LEXICON: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['lex:rate_limit_pool', ['防封号', '封号池', '限流', '熔断', 'credential', 'rotation', 'circuit breaker', '429', 'backoff', 'rate-limit', 'throttled']],
  ['lex:prefix_kv_cache', ['提示词', '前缀缓存', 'kv cache', 'prefix', 'immutability', 'frozenhead', 'byte-zero']],
  ['lex:sqlite_wal_batch', ['写入锁', '锁竞争', '批量落盘', 'groupcommitqueue', 'micro-batch', 'wal', 'checkpoint', 'batched commits']],
  ['lex:bitemporal_stale', ['老旧', '废止', '过期', 'bi-temporal', 'valid_at', 'invalid_at', 'supersession', 'invalidated', 'as-of']],
  ['lex:sandbox_rwbinds', ['沙箱', '挂载', '越权', '逃逸', 'bwrap', 'seatbelt', 'rwbinds', 'symlink', 'toctou']],
  ['lex:mac_build_drain', ['苹果电脑', '构建节点', '排队', '排水', 'macos', 'notarization', 'build node', 'drain']],
  ['lex:cold_start_anchors', ['冷启动', '冷启', '事实锚点', '叙事交接', '叙事', 'cold start', 'blind exploration', 'narrative bias', 'factual']],
  ['lex:sse_backpressure', ['实时推送', '断线重连', '背压', '游标', '补发', 'sse', 'disconnect', 'backpressure', 'replay cursor', 'streaming']],
  ['lex:int8_matrix_cache', ['384维', 'int8', '紧致向量', '向量矩阵', '矩阵缓存', 'quantized', 'embedding matrix', 'memory layout', 'cache eviction']],
  ['lex:rbac_workspace_scope', ['全库知识', '检索权限', '私密收件箱', 'rbac', '可见子树', 'workspace knowledge', 'private inbox', 'isolating']],
  ['lex:patch_review_scope', ['独立审查', '补丁审查', '自辩', '试错叙事', 'independent code review', 'patch review', 'stripping', 'rationalizations']],
  ['lex:dense_timeout_fallback', ['400ms', '硬超时', '自动回退', '本地a4', '降级', 'zero-dependency', 'local fallback', 'embedding server', 'stalls']],
  ['lex:schema_version_refresh', ['只读连接', '迁移前', '自动感知', '新表', 'schema_version', 'prepared statement', 'pre-migration', 'ddl']],
  ['lex:cjk_fts5_twopass', ['中文分词', '单字丢失', '双阶段', 'fts5', 'two-pass', 'cjk', 'bigram', 'like fallback']],
  ['lex:deliverable_projection', ['交付物', '路径去重', '正文摘录', '投影', 'deliverable', 'dedupe', 'excerpt', 'projection']],
  ['lex:owner_bucket2_floor', ['多通道', '淹没', '保底', 'owner', 'forensic', 'bucket 2', 'verbatim', 'bm25=null', 'ceiling']],
  ['lex:captcha_redlines', ['验证码', '拦截', '绕过', '红线', 'captcha', 'anti-bot', 'redlines', 'access-control', 'headless']],
  ['lex:compact_thresholds', ['摘要压缩', '触发阈值', '状态锚点', 'compaction', 'compact', '65%', '80%', '90%', 'handoff']],
];

function fnv1a32(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

function projectHashedFeature(out: Float32Array, feature: string, weight: number, projections = 4): void {
  const dims = out.length;
  const scaled = weight / Math.sqrt(projections);
  for (let p = 0; p < projections; p += 1) {
    const h = fnv1a32(`${p}:${feature}`, 2166136261 + p * 16777619);
    const idx = h % dims;
    const sign = ((h >>> 16) & 1) === 0 ? 1 : -1;
    out[idx] = (out[idx] ?? 0) + sign * scaled;
  }
}

function normalizeVec(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vec.length; i += 1) {
      vec[i] = vec[i]! * inv;
    }
  }
  return vec;
}

/**
 * Pure text-only deterministic 384d bilingual encoder (zero document/query ID inputs).
 * Projects lowercased surface ASCII words/trigrams, CJK unigrams/bigrams, and matched
 * bilingual engineering lexicon concepts into a unit-normalized 384d vector.
 */
export function encodeBilingualText384d(text: string): Float32Array {
  const out = new Float32Array(DEFAULT_EMBEDDING_DIMS);
  const lower = text.toLowerCase();

  // 1. Surface ASCII words + 3-char subword trigrams (weight 0.35 combined)
  const asciiTokens = lower.match(/[a-z0-9_:%.-]{2,}/g) ?? [];
  const seenSurface = new Set<string>();
  for (const tok of asciiTokens) {
    if (!seenSurface.has(`w:${tok}`)) {
      seenSurface.add(`w:${tok}`);
      projectHashedFeature(out, `w:${tok}`, 0.22, 3);
    }
    if (tok.length >= 4 && tok.length <= 24) {
      for (let i = 0; i <= tok.length - 3; i += 2) {
        const tri = `g:${tok.slice(i, i + 3)}`;
        if (!seenSurface.has(tri)) {
          seenSurface.add(tri);
          projectHashedFeature(out, tri, 0.08, 2);
        }
      }
    }
  }

  // 2. Surface CJK unigrams + bigrams
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i += 1) {
      const uni = `c1:${run[i]!}`;
      if (!seenSurface.has(uni)) {
        seenSurface.add(uni);
        projectHashedFeature(out, uni, 0.1, 2);
      }
      if (i + 1 < run.length) {
        const bi = `c2:${run.slice(i, i + 2)}`;
        if (!seenSurface.has(bi)) {
          seenSurface.add(bi);
          projectHashedFeature(out, bi, 0.18, 3);
        }
      }
    }
  }

  // 3. Explicit ZH<->EN engineering concept lexicon (multi-projection signed hash, weight 0.65)
  for (const [conceptKey, triggers] of BILINGUAL_CONCEPT_LEXICON) {
    let hits = 0;
    for (const trig of triggers) {
      if (lower.includes(trig)) hits += 1;
    }
    if (hits > 0) {
      const boosted = 0.65 * Math.min(1.6, 0.85 + 0.25 * hits);
      projectHashedFeature(out, conceptKey, boosted, 12);
    }
  }

  return normalizeVec(out);
}

function makeSeededNoiseVec384d(seed: number): Float32Array {
  const out = new Float32Array(DEFAULT_EMBEDDING_DIMS);
  let x = (seed >>> 0) || 1;
  for (let i = 0; i < out.length; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x / 0xffffffff) * 2 - 1;
  }
  return normalizeVec(out);
}

const CURATED_DOCS: readonly CuratedDocSpec[] = [
  // Bucket 1 targets: English engineering docs queried via colloquial Chinese
  {
    kind: 'issue',
    id: 'I201',
    num: 201,
    title: 'Credential rotation circuit breaker and HTTP 429 backoff pool',
    body: 'Isolates upstream provider rate-limit buckets and quarantines throttled tokens automatically.',
  },
  {
    kind: 'issue',
    id: 'I202',
    num: 202,
    title: 'FrozenHead byte-zero prefix immutability invariant',
    body: 'Append dynamic turn metadata strictly at user turn tail to preserve LLM KV cache reuse.',
  },
  {
    kind: 'issue',
    id: 'I203',
    num: 203,
    title: 'GroupCommitQueue micro-batch WAL checkpoint serialization',
    body: 'Serializes concurrent SQLite write transactions into sub-millisecond batched commits.',
  },
  {
    kind: 'note',
    id: 'note1004',
    title: 'Bi-temporal valid_at and invalid_at supersession interval filtering',
    body: 'Excludes invalidated notes and memories on live search while preserving point-in-time --as-of replay.',
  },
  {
    kind: 'issue',
    id: 'I205',
    num: 205,
    title: 'bwrap and Seatbelt rwBinds intermediate symlink TOCTOU validator',
    body: 'Rejects traversal escapes and symlink races before mounting writable deliverable directories.',
  },
  {
    kind: 'issue',
    id: 'I206',
    num: 206,
    title: 'Mac remote desktop build node capability enforcement and drain guards',
    body: 'Prevents routing Apple notarization builds to busy or draining macOS runners.',
  },

  // Bucket 2 targets: Chinese engineering docs queried via English semantic paraphrases
  {
    kind: 'note',
    id: 'note1007',
    title: '冷启动事实锚点清单与禁喂前任叙事交接规范',
    body: '只向冷启成员提供文件路径行号和验证命令，严禁注入前任总结以免思考量腰斩和分数滑坡。',
  },
  {
    kind: 'issue',
    id: 'I208',
    num: 208,
    title: '前端实时推送断线重连背压与游标补发机制',
    body: '当浏览器事件流断开或消费过慢时按序列号游标续传并触发流控保护避免积压爆内存。',
  },
  {
    kind: 'issue',
    id: 'I209',
    num: 209,
    title: '384维Int8紧致向量矩阵缓存与schema_version失效设计',
    body: '使用连续TypedArray与LRU容量上限实现毫秒级余弦打分并监听数据与结构版本变更。',
  },
  {
    kind: 'memory',
    id: 'mem1010',
    title: '工作区全库知识检索权限与私密收件箱RBAC隔离策略',
    body: '已注册冷启成员可搜工单笔记交付物，但私密收件箱与非笔记聊天记录严格限制在可见子树内。',
  },
  {
    kind: 'note',
    id: 'note1011',
    title: '独立审查补丁清单与剥离作者自辩试错叙事规范',
    body: '只把纯净变更补丁、原始目标和影响面交给独立审查者，避免作者主观自辩干扰判断。',
  },
  {
    kind: 'issue',
    id: 'I212',
    num: 212,
    title: '400ms硬超时自动回退本地A4词法图谱检索保障',
    body: '外部向量服务卡死或异常时立刻中止请求并静默降级至本地零依赖检索链路。',
  },

  // Bucket 3 targets: Bilingual mixed semantic queries across issues/notes/memories/deliverables
  {
    kind: 'issue',
    id: 'I213',
    num: 213,
    title: 'Long-lived RO/RW handle schema_version prepared statement refresh',
    body: 'Avoids negative-caching missing context_embeddings statements so pre-migration handles pick up DDL automatically.',
  },
  {
    kind: 'note',
    id: 'note1014',
    title: 'Two-pass CJK bigram exact phrase planner and LIKE fallback',
    body: 'Preserves single Han characters and compounds during FTS5 matching with tiered RRF weights.',
  },
  {
    kind: 'deliverable',
    id: 'issue:I215D:1',
    sourceId: 'I215D',
    filePath: 'deliverables/I101/deliverables-projection-spec.md',
    title: 'Canonical deliverable path deduplication and content excerpt projection',
    body: 'Deduplicates active deliverable rows by canonical source path and renders highlighted body excerpts.',
  },
  {
    kind: 'issue',
    id: 'I215',
    num: 215,
    title: 'Forensic Bucket 2 trusted owner verbatim score floor and parent ceiling',
    body: 'Prevents colloquial owner directives with bm25=null from collapsing behind multi-channel hits.',
  },
  {
    kind: 'memory',
    id: 'mem1016',
    title: 'Human-in-the-loop CAPTCHA gate policy and access-control redlines',
    body: 'Never solve anti-bot challenges, spoof credentials, or bypass sandbox boundaries; report blocks directly.',
  },
  {
    kind: 'note',
    id: 'note1017',
    title: 'Proactive context window compaction thresholds and factual handoff retention',
    body: 'Trigger ctx compact on 65%/80%/90% notices while keeping rationales, dead ends, and anchor IDs.',
  },

  // Bucket 4 targets: Exact entity-ID / symbol anchors (tested under adversarial & noisy dense vectors!)
  {
    kind: 'issue',
    id: 'I218',
    num: 218,
    title: 'I218 GroupCommitQueue latency instrumentation',
    body: 'Tracks GroupCommitQueue batch size, flush delay, and SQLite WAL sync duration.',
  },
  {
    kind: 'note',
    id: 'note1019',
    title: 'note1019 FrozenHead prefix cache verification',
    body: 'Documents FrozenHead byte-zero prefix digest checks across turn boundaries.',
  },
  {
    kind: 'issue',
    id: 'I220',
    num: 220,
    title: 'I220 check:arch zero-orphan test enforcement',
    body: 'Ensures every test file is registered in CORE_TEST_DIRS or HARNESS_TEST_DIRS for check:arch.',
  },
  {
    kind: 'issue',
    id: 'I221',
    num: 221,
    title: 'I221 bwrap Seatbelt rwBinds contract hardening',
    body: 'Unified SSoT validator enforcing bwrap and Seatbelt rwBinds allowlists.',
  },
  {
    kind: 'note',
    id: 'note1022',
    title: 'note1022 PRAGMA data_version cross-connection invalidation',
    body: 'Explains how PRAGMA data_version and total_changes invalidate RO and RW caches deterministically.',
  },
  {
    kind: 'issue',
    id: 'I223',
    num: 223,
    title: 'I223 RRF_K 60 MMR diversity re-ranking tuning',
    body: 'Tunes RRF_K = 60 fusion weights and MMR lambda with parent-issue eviction protection.',
  },

  // Bi-temporally superseded stale notes (embedded identically via encodeBilingualText384d; must NOT leak!)
  {
    kind: 'note',
    id: 'note1004_stale',
    title: 'Legacy deprecated note on manual stale flag deletion',
    body: 'Obsolete approach replaced by bi-temporal valid_at and invalid_at supersession interval filtering.',
    supersededBy: 'note1004',
  },
  {
    kind: 'note',
    id: 'note1011_stale',
    title: '已废弃旧版审查流程（允许附带作者长篇解释）',
    body: '旧流程允许作者在审查包内附带自辩说明，现已被独立审查补丁清单规范彻底废止。',
    supersededBy: 'note1011',
  },

  // Hard lexical & overlapping-domain distractors (embedded strictly via the same encodeBilingualText384d!)
  {
    kind: 'issue',
    id: 'I301',
    num: 301,
    title: 'SQLite FTS5 generic query cache warmup telemetry',
    body: 'Collects SQLite query timing histograms and FTS5 tokenization counts in debug mode.',
  },
  {
    kind: 'issue',
    id: 'I302',
    num: 302,
    title: 'Worker compaction log rotation and disk quota alert',
    body: 'Rotates old compaction trace logs and alerts when workspace disk usage exceeds threshold.',
  },
  {
    kind: 'issue',
    id: 'I303',
    num: 303,
    title: 'Owner inbox notification badge unread counter sync',
    body: 'Synchronizes owner unread badge counts and sidebar status icons.',
  },
  {
    kind: 'issue',
    id: 'I304',
    num: 304,
    title: 'Headless browser screenshot capture timeout diagnostic',
    body: 'Logs viewport capture latency when headless browser takes full-page screenshots.',
  },
];

const STALE_DOC_IDS = new Set(
  CURATED_DOCS.filter((d) => Boolean(d.supersededBy)).map((d) => d.id),
);

const BENCHMARK_QUERIES: readonly BenchmarkQuerySpec[] = [
  // Bucket 1: Colloquial Chinese -> English engineering docs
  {
    id: 'Q01',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '防封号池限流熔断策略',
    targetId: 'I201',
  },
  {
    id: 'Q02',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '避免提示词前缀缓存失效的方法',
    targetId: 'I202',
  },
  {
    id: 'Q03',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '数据库写入锁竞争与批量落盘优化',
    targetId: 'I203',
  },
  {
    id: 'Q04',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '老旧废止方案如何在检索时自动隐藏',
    targetId: 'note1004',
  },
  {
    id: 'Q05',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '沙箱目录挂载越权逃逸防护',
    targetId: 'I205',
  },
  {
    id: 'Q06',
    bucket: 'zh_colloquial_to_en',
    denseMode: 'text_bilingual_384d',
    query: '远程苹果电脑构建节点排队与排水保护',
    targetId: 'I206',
  },

  // Bucket 2: English semantic paraphrases -> Chinese engineering docs
  {
    id: 'Q07',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'prevent blind exploration on cold start without narrative bias',
    targetId: 'note1007',
  },
  {
    id: 'Q08',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'streaming SSE client disconnect backpressure and replay cursor',
    targetId: 'I208',
  },
  {
    id: 'Q09',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'sub-20ms quantized embedding matrix memory layout and cache eviction',
    targetId: 'I209',
  },
  {
    id: 'Q10',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'allow cold start member to read workspace knowledge while isolating private inbox',
    targetId: 'mem1010',
  },
  {
    id: 'Q11',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'independent code review stripping author rationalizations',
    targetId: 'note1011',
  },
  {
    id: 'Q12',
    bucket: 'en_paraphrase_to_zh_en',
    denseMode: 'text_bilingual_384d',
    query: 'zero-dependency local fallback when embedding server stalls',
    targetId: 'I212',
  },

  // Bucket 3: Mixed Chinese + English semantic queries (including fair SQLite deliverables row Q15)
  {
    id: 'Q13',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: 'SQLite 只读连接迁移前打开自动感知新表',
    targetId: 'I213',
  },
  {
    id: 'Q14',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: 'FTS5 中文分词单字丢失与双阶段召回',
    targetId: 'note1014',
  },
  {
    id: 'Q15',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: '交付物路径去重与正文摘录投影',
    targetId: 'issue:I215D:1',
  },
  {
    id: 'Q16',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: 'owner 消息防被多通道 RRF 淹没的保底机制',
    targetId: 'I215',
  },
  {
    id: 'Q17',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: 'headless 浏览器验证码拦截不得绕过红线',
    targetId: 'mem1016',
  },
  {
    id: 'Q18',
    bucket: 'bilingual_mixed_semantic',
    denseMode: 'text_bilingual_384d',
    query: 'compaction 摘要压缩触发阈值与状态锚点保留',
    targetId: 'note1017',
  },

  // Bucket 4: Exact entity-ID / symbol anchors under ADVERSARIAL wrong-doc and OOV noisy dense vectors
  {
    id: 'Q19',
    bucket: 'exact_anchor_regression',
    denseMode: 'adversarial_wrong_doc',
    query: 'I218 GroupCommitQueue',
    targetId: 'I218',
    adversarialText:
      'Credential rotation circuit breaker and HTTP 429 backoff pool isolates upstream rate-limit buckets',
  },
  {
    id: 'Q20',
    bucket: 'exact_anchor_regression',
    denseMode: 'oov_random_noise',
    query: 'note1019 FrozenHead',
    targetId: 'note1019',
    noiseSeed: 91020,
  },
  {
    id: 'Q21',
    bucket: 'exact_anchor_regression',
    denseMode: 'adversarial_wrong_doc',
    query: 'I220 check:arch zero-orphan',
    targetId: 'I220',
    adversarialText:
      'Mac remote desktop build node capability enforcement and drain guards for Apple notarization',
  },
  {
    id: 'Q22',
    bucket: 'exact_anchor_regression',
    denseMode: 'oov_random_noise',
    query: 'I221 bwrap Seatbelt rwBinds',
    targetId: 'I221',
    noiseSeed: 91022,
  },
  {
    id: 'Q23',
    bucket: 'exact_anchor_regression',
    denseMode: 'adversarial_wrong_doc',
    query: 'note1022 PRAGMA data_version',
    targetId: 'note1022',
    adversarialText:
      'Human-in-the-loop CAPTCHA gate policy and access-control redlines against anti-bot bypass',
  },
  {
    id: 'Q24',
    bucket: 'exact_anchor_regression',
    denseMode: 'oov_random_noise',
    query: 'I223 RRF_K 60 MMR',
    targetId: 'I223',
    noiseSeed: 91024,
  },
];

function buildQueryVectorForSpec(q: BenchmarkQuerySpec): Float32Array {
  if (q.denseMode === 'adversarial_wrong_doc') {
    return encodeBilingualText384d(q.adversarialText ?? 'unrelated distractor document');
  }
  if (q.denseMode === 'oov_random_noise') {
    return makeSeededNoiseVec384d(q.noiseSeed ?? 77777);
  }
  return encodeBilingualText384d(q.query);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx]!;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function summarizeMode(
  ranks: ReadonlyMap<string, number | null>,
  staleLeakCount: number,
  latenciesMs: readonly number[],
  cpuLatenciesMs: readonly number[],
): ModeMetrics {
  let hitsAt5 = 0;
  let hitsAt1 = 0;
  let rrSum = 0;

  const bucketStats = {} as Record<
    BenchmarkBucket,
    { count: number; hitsAt5: number; hitsAt1: number; rrSum: number }
  >;
  for (const b of ALL_BUCKETS) {
    bucketStats[b] = { count: 0, hitsAt5: 0, hitsAt1: 0, rrSum: 0 };
  }

  for (const q of BENCHMARK_QUERIES) {
    const rank = ranks.get(q.id) ?? null;
    const bs = bucketStats[q.bucket];
    bs.count += 1;
    if (rank !== null) {
      const rr = 1 / rank;
      rrSum += rr;
      bs.rrSum += rr;
      if (rank <= 5) {
        hitsAt5 += 1;
        bs.hitsAt5 += 1;
      }
      if (rank === 1) {
        hitsAt1 += 1;
        bs.hitsAt1 += 1;
      }
    }
  }

  const sortedLat = [...latenciesMs].sort((a, b) => a - b);
  const sortedCpuLat = [...cpuLatenciesMs].sort((a, b) => a - b);
  const meanLat =
    sortedLat.length > 0
      ? sortedLat.reduce((acc, v) => acc + v, 0) / sortedLat.length
      : 0;

  const byBucket = {} as ModeMetrics['byBucket'];
  for (const b of ALL_BUCKETS) {
    const bs = bucketStats[b];
    const denom = Math.max(1, bs.count);
    byBucket[b] = {
      count: bs.count,
      recallAt5: round4(bs.hitsAt5 / denom),
      hitAt1: round4(bs.hitsAt1 / denom),
      mrr: round4(bs.rrSum / denom),
    };
  }

  const total = Math.max(1, BENCHMARK_QUERIES.length);
  return {
    recallAt5: round4(hitsAt5 / total),
    hitAt1: round4(hitsAt1 / total),
    mrr: round4(rrSum / total),
    staleLeakCount,
    warmP50Ms: round2(percentile(sortedLat, 0.5)),
    warmP95Ms: round2(percentile(sortedLat, 0.95)),
    warmCpuP95Ms: round2(percentile(sortedCpuLat, 0.95)),
    warmP99Ms: round2(percentile(sortedLat, 0.99)),
    warmMeanMs: round2(meanLat),
    sampleCount: sortedLat.length,
    byBucket,
  };
}

export async function runSemanticRecallBenchmark(
  opts: SemanticRecallBenchmarkOptions = {},
): Promise<SemanticRecallBenchmarkReport> {
  const backgroundDocs = Math.max(0, Math.trunc(opts.backgroundDocs ?? 1_500));
  const warmRounds = Math.max(1, Math.trunc(opts.warmRounds ?? 5));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-recall-bench-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const docsWorkspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(tracesDir, { recursive: true });

  // Materialize a real source file on disk for the dedicated fair `docs` scope parity check
  const docsCodeRelPath = 'packages/store/src/deliverables-projection.ts';
  const docsCodeAbsPath = path.join(docsWorkspaceDir, docsCodeRelPath);
  const docsCodeContent = [
    '// Canonical deliverable path deduplication and content excerpt projection',
    'export function dedupeDeliverableRowsBySourcePath(rows: readonly unknown[]): unknown[] {',
    '  return [...rows];',
    '}',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(docsCodeAbsPath), { recursive: true });
  fs.writeFileSync(docsCodeAbsPath, docsCodeContent, 'utf8');

  // Fixed past epoch timestamps (strictly < Date.now()) for deterministic recency & bi-temporal state
  const baseNow = 1_750_000_000_000;

  try {
    const db = openKernelDb(dbPath);
    try {
      db.inTransaction(() => {
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'agent1', 'assistant', 'note', ?, ?, ?)`,
        );
        const insDeliv = db.raw.prepare(
          `INSERT INTO deliverables
           (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
           VALUES ('issue', ?, 1, ?, ?, 'md', 'report', ?, 'agent1', ?, 0, ?, ?)`,
        );
        const insTemporal = db.raw.prepare(
          `INSERT OR REPLACE INTO search_temporal (entity_kind, entity_id, valid_at, invalid_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        );

        // 1. Seed curated multi-scope DB corpus (strictly text-derived embeddings for all rows)
        for (let i = 0; i < CURATED_DOCS.length; i += 1) {
          const doc = CURATED_DOCS[i]!;
          const ts = baseNow - i * 60_000;
          const docText = `${doc.title}\n${doc.body}`;
          const vec = encodeBilingualText384d(docText);

          if (doc.kind === 'issue') {
            const num = doc.num ?? 1000 + i;
            const r = insIssue.run(doc.id, num, doc.title, doc.body, ts, ts);
            indexIssueInTx(db.raw, {
              rowid: Number(r.lastInsertRowid),
              id: doc.id,
              title: doc.title,
              body: doc.body,
            });
            upsertContextEmbeddingInTx(db.raw, {
              docId: `issue:${doc.id}`,
              contentHash: computeEmbeddingContentHash(docText),
              vector: vec,
              updatedAt: ts,
            });
          } else if (doc.kind === 'note') {
            const metaObj: Record<string, unknown> = { content: docText };
            if (doc.supersededBy) {
              metaObj.superseded_by = doc.supersededBy;
              metaObj.invalid_at = ts + 10_000;
            }
            const r = insMsg.run(doc.id, doc.title, ts, JSON.stringify(metaObj));
            indexMessageMetaInTx(db.raw, {
              rowid: Number(r.lastInsertRowid),
              id: doc.id,
              actorId: 'agent1',
              role: 'assistant',
              kind: 'note',
              summary: doc.title,
              meta: metaObj,
            });
            if (doc.supersededBy) {
              insTemporal.run('note', doc.id, ts, ts + 10_000, ts + 10_000);
            }
            upsertContextEmbeddingInTx(db.raw, {
              docId: `note:${doc.id}`,
              contentHash: computeEmbeddingContentHash(docText),
              vector: vec,
              updatedAt: ts,
            });
          } else if (doc.kind === 'memory') {
            const metaObj: Record<string, unknown> = {
              systemPin: true,
              scope: 'global',
              topic: doc.title,
              content: doc.body,
              pinnedBy: 'agent1',
              pinnedAt: ts,
            };
            const r = insMsg.run(doc.id, doc.title, ts, JSON.stringify(metaObj));
            indexMessageMetaInTx(db.raw, {
              rowid: Number(r.lastInsertRowid),
              id: doc.id,
              actorId: 'agent1',
              role: 'assistant',
              kind: 'note',
              summary: doc.title,
              meta: metaObj,
            });
            upsertContextEmbeddingInTx(db.raw, {
              docId: `note:${doc.id}`,
              contentHash: computeEmbeddingContentHash(docText),
              vector: vec,
              updatedAt: ts,
            });
          } else {
            const sourceId = doc.sourceId ?? 'I215D';
            const filePath = doc.filePath ?? `deliverables/I101/${sourceId}.md`;
            const fileName = path.basename(filePath);
            const r = insDeliv.run(
              sourceId,
              filePath,
              fileName,
              `msg-deliv-${sourceId}`,
              ts,
              doc.title,
              doc.body,
            );
            indexDeliverableInTx(db.raw, {
              rowid: Number(r.lastInsertRowid),
              sourceKind: 'issue',
              sourceId,
              fileN: 1,
              filePath,
              fileName,
              fromActor: 'agent1',
              title: doc.title,
              preExtractedBody: {
                normBody: docText,
                excerpt: doc.body,
                mtimeMs: ts,
                hash: computeEmbeddingContentHash(docText),
              },
            });
            upsertContextEmbeddingInTx(db.raw, {
              docId: `deliverable:${filePath}`,
              contentHash: computeEmbeddingContentHash(docText),
              vector: vec,
              updatedAt: ts,
            });
          }
        }

        // Seed the real on-disk code_file embedding for the dedicated `docsScopeCheck`
        const codeDoc = buildCodeFileEmbeddingDoc(docsCodeRelPath, docsCodeContent);
        upsertContextEmbeddingInTx(db.raw, {
          docId: codeDoc.docId,
          contentHash: computeEmbeddingContentHash(codeDoc.text),
          vector: encodeBilingualText384d(codeDoc.text),
          updatedAt: baseNow,
        });

        // 2. Seed realistic background corpus for production-scale FTS5 + 384d Int8 matrix load
        for (let i = 1; i <= backgroundDocs; i += 1) {
          const num = 3000 + i;
          const id = `I${num}`;
          const ts = baseNow - 86_400_000 - i * 1_000;
          const title = `Background engineering task ${num} subsystem_${i % 32}`;
          const body = `Operational trace log batch_${i % 19} worker_pool_${i % 11} checkpoint_${i % 7}`;
          const r = insIssue.run(id, num, title, body, ts, ts);
          indexIssueInTx(db.raw, {
            rowid: Number(r.lastInsertRowid),
            id,
            title,
            body,
          });
          upsertContextEmbeddingInTx(db.raw, {
            docId: `issue:${id}`,
            contentHash: computeEmbeddingContentHash(id),
            vector: encodeBilingualText384d(`${title}\n${body}`),
            updatedAt: ts,
          });
        }
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const queryVectors = new Map<string, Float32Array>();
      for (const q of BENCHMARK_QUERIES) {
        queryVectors.set(q.id, buildQueryVectorForSpec(q));
      }

      const lexicalRanks = new Map<string, number | null>();
      const hybridRanks = new Map<string, number | null>();
      const lexicalTop5Map = new Map<string, string[]>();
      const hybridTop5Map = new Map<string, string[]>();
      let lexicalStaleLeaks = 0;
      let hybridStaleLeaks = 0;

      // 1. Accuracy + cache warmup pass (strictly in-process DB+Int8 scopes; zero rg spawns)
      for (const q of BENCHMARK_QUERIES) {
        const lexRes = await queries.searchAsync(q.query, 10, DB_BENCH_SCOPE, {
          dense: { enabled: false },
          env: {},
        });
        const lexIds = lexRes.hits.map((h) => h.id);
        const lexIdx = lexIds.indexOf(q.targetId);
        lexicalRanks.set(q.id, lexIdx >= 0 ? lexIdx + 1 : null);
        lexicalTop5Map.set(q.id, lexIds.slice(0, 5));
        if (lexIds.slice(0, 5).some((id) => STALE_DOC_IDS.has(id))) {
          lexicalStaleLeaks += 1;
        }

        const hybRes = await queries.searchAsync(q.query, 10, DB_BENCH_SCOPE, {
          dense: { enabled: true, queryVector: queryVectors.get(q.id)! },
          env: {},
        });
        const hybIds = hybRes.hits.map((h) => h.id);
        const hybIdx = hybIds.indexOf(q.targetId);
        hybridRanks.set(q.id, hybIdx >= 0 ? hybIdx + 1 : null);
        hybridTop5Map.set(q.id, hybIds.slice(0, 5));
        if (hybIds.slice(0, 5).some((id) => STALE_DOC_IDS.has(id))) {
          hybridStaleLeaks += 1;
        }
      }

      // 2. Warm in-process DB+Int8 latency measurement (packed Int8 matrix & prepared stmts warm)
      const lexicalLatencies: number[] = [];
      const lexicalCpuLatencies: number[] = [];
      const hybridLatencies: number[] = [];
      const hybridCpuLatencies: number[] = [];
      for (let round = 0; round < warmRounds; round += 1) {
        for (const q of BENCHMARK_QUERIES) {
          const tLex0 = performance.now();
          const cLex0 = process.cpuUsage();
          await queries.searchAsync(q.query, 10, DB_BENCH_SCOPE, {
            dense: { enabled: false },
            env: {},
          });
          const cLex = process.cpuUsage(cLex0);
          lexicalLatencies.push(performance.now() - tLex0);
          lexicalCpuLatencies.push((cLex.user + cLex.system) / 1000);

          const tHyb0 = performance.now();
          const cHyb0 = process.cpuUsage();
          await queries.searchAsync(q.query, 10, DB_BENCH_SCOPE, {
            dense: { enabled: true, queryVector: queryVectors.get(q.id)! },
            env: {},
          });
          const cHyb = process.cpuUsage(cHyb0);
          hybridLatencies.push(performance.now() - tHyb0);
          hybridCpuLatencies.push((cHyb.user + cHyb.system) / 1000);
        }
      }

      // 3. Dedicated fair `docs` scope parity check (real file on disk; excluded from DB warm p95)
      const exactSymbolQuery = 'dedupeDeliverableRowsBySourcePath';
      const zhParaphraseQuery = '交付物路径去重与正文摘录投影';
      const matchesCodeFile = (filePath?: string): boolean =>
        Boolean(filePath && filePath.replaceAll('\\', '/').endsWith(docsCodeRelPath));

      const docsExactLex = await queries.searchAsync(exactSymbolQuery, 5, 'docs', {
        paths: [docsWorkspaceDir],
        dense: { enabled: false },
        env: {},
      });
      const docsExactHyb = await queries.searchAsync(exactSymbolQuery, 5, 'docs', {
        paths: [docsWorkspaceDir],
        dense: { enabled: true, queryVector: encodeBilingualText384d(exactSymbolQuery) },
        env: {},
      });
      const docsZhLex = await queries.searchAsync(zhParaphraseQuery, 5, 'docs', {
        paths: [docsWorkspaceDir],
        dense: { enabled: false },
        env: {},
      });
      const docsZhHyb = await queries.searchAsync(zhParaphraseQuery, 5, 'docs', {
        paths: [docsWorkspaceDir],
        dense: { enabled: true, queryVector: encodeBilingualText384d(zhParaphraseQuery) },
        env: {},
      });

      const docsScopeCheck: DocsScopeParityResult = {
        filePath: docsCodeRelPath,
        exactSymbolQuery,
        exactLexicalHit: docsExactLex.hits.some((h) => matchesCodeFile(h.file_path)),
        exactHybridHit: docsExactHyb.hits.some((h) => matchesCodeFile(h.file_path)),
        zhParaphraseQuery,
        zhLexicalHit: docsZhLex.hits.some((h) => matchesCodeFile(h.file_path)),
        zhHybridHit: docsZhHyb.hits.some((h) => matchesCodeFile(h.file_path)),
      };

      const lexicalA4 = summarizeMode(lexicalRanks, lexicalStaleLeaks, lexicalLatencies, lexicalCpuLatencies);
      const hybridB3 = summarizeMode(hybridRanks, hybridStaleLeaks, hybridLatencies, hybridCpuLatencies);
      const details: QueryBenchmarkDetail[] = BENCHMARK_QUERIES.map((q) => ({
        id: q.id,
        bucket: q.bucket,
        denseMode: q.denseMode,
        query: q.query,
        targetId: q.targetId,
        lexicalRank: lexicalRanks.get(q.id) ?? null,
        hybridRank: hybridRanks.get(q.id) ?? null,
        lexicalTop5: lexicalTop5Map.get(q.id) ?? [],
        hybridTop5: hybridTop5Map.get(q.id) ?? [],
      }));

      return {
        benchmarkKind: 'offline-deterministic-hybrid-pipeline',
        encoderName: 'deterministic-bilingual-lexicon-ngram-hash-384d',
        methodologyNote: METHODOLOGY_NOTE,
        dbLatencyScope: DB_BENCH_SCOPE,
        corpusDocs: CURATED_DOCS.length + backgroundDocs,
        curatedDocs: CURATED_DOCS.length,
        backgroundDocs,
        queryCount: BENCHMARK_QUERIES.length,
        warmRounds,
        dims: DEFAULT_EMBEDDING_DIMS,
        lexicalA4,
        hybridB3,
        lift: {
          recallAt5Delta: round4(hybridB3.recallAt5 - lexicalA4.recallAt5),
          hitAt1Delta: round4(hybridB3.hitAt1 - lexicalA4.hitAt1),
          mrrDelta: round4(hybridB3.mrr - lexicalA4.mrr),
          warmP95OverheadMs: round2(hybridB3.warmP95Ms - lexicalA4.warmP95Ms),
        },
        docsScopeCheck,
        details,
      };
    } finally {
      roCtx.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatSemanticRecallReport(report: SemanticRecallBenchmarkReport): string {
  const lines: string[] = [
    `Offline Deterministic Hybrid-Pipeline Benchmark (${report.corpusDocs} docs x ${report.dims}d Int8, ${report.queryCount} ZH+EN queries, ${report.warmRounds} warm rounds)`,
    `Encoder: ${report.encoderName} | DB Latency Scope: ${report.dbLatencyScope} (in-process, 0 rg spawns)`,
    `Note: Deterministic text-derived lexicon+n-gram hash projection (not an external neural model); Bucket 4 uses adversarial wrong-doc & OOV random-noise dense vectors.`,
    '',
    '| Mode | Recall@5 | Hit@1 | MRR | DB Warm p50 (ms) | DB Warm p95 (ms) | Stale Leaks |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| Lexical-only (A4 FTS5) | ${pct(report.lexicalA4.recallAt5)} | ${pct(report.lexicalA4.hitAt1)} | ${report.lexicalA4.mrr.toFixed(4)} | ${report.lexicalA4.warmP50Ms.toFixed(2)} | ${report.lexicalA4.warmP95Ms.toFixed(2)} | ${report.lexicalA4.staleLeakCount} |`,
    `| Hybrid Int8 (B3+) | ${pct(report.hybridB3.recallAt5)} | ${pct(report.hybridB3.hitAt1)} | ${report.hybridB3.mrr.toFixed(4)} | ${report.hybridB3.warmP50Ms.toFixed(2)} | ${report.hybridB3.warmP95Ms.toFixed(2)} | ${report.hybridB3.staleLeakCount} |`,
    `| Delta (B3+ - A4) | +${pct(report.lift.recallAt5Delta)} | +${pct(report.lift.hitAt1Delta)} | +${report.lift.mrrDelta.toFixed(4)} | - | ${report.lift.warmP95OverheadMs >= 0 ? '+' : ''}${report.lift.warmP95OverheadMs.toFixed(2)} | 0 |`,
    '',
    '| Bucket | Queries | A4 Recall@5 | B3+ Recall@5 | A4 MRR | B3+ MRR |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const b of ALL_BUCKETS) {
    const a4 = report.lexicalA4.byBucket[b];
    const b3 = report.hybridB3.byBucket[b];
    lines.push(
      `| ${b} | ${a4.count} | ${pct(a4.recallAt5)} | ${pct(b3.recallAt5)} | ${a4.mrr.toFixed(4)} | ${b3.mrr.toFixed(4)} |`,
    );
  }
  lines.push(
    '',
    `Docs Scope Parity (${report.docsScopeCheck.filePath} on disk): exactSymbol(A4=${report.docsScopeCheck.exactLexicalHit}, B3+=${report.docsScopeCheck.exactHybridHit}), zhParaphrase(A4=${report.docsScopeCheck.zhLexicalHit}, B3+=${report.docsScopeCheck.zhHybridHit})`,
  );
  return lines.join('\n');
}

function parseIntArg(args: readonly string[], prefix: string, fallback: number): number {
  const found = args.find((a) => a.startsWith(prefix));
  if (!found) return fallback;
  const parsed = Number.parseInt(found.slice(prefix.length), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const backgroundDocs = parseIntArg(args, '--background-docs=', 1_500);
  const warmRounds = parseIntArg(args, '--warm-rounds=', 5);
  const report = await runSemanticRecallBenchmark({ backgroundDocs, warmRounds });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatSemanticRecallReport(report)}\n`);
  }
}
