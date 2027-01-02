// Semantic Contract Ratchet:
// Guards `test/ratchets/critical-contracts.json` integrity and locks non-negotiable behavioral
// invariants in critical skill contracts so "slimming" or "cleanup" PRs cannot silently
// strip high-leverage instructions while unit tests stay green.
//
// Auto-discovered by `scripts/run-ratchets.mjs` (`npm run check:arch`).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CRITICAL_CONTRACTS_MANIFEST_REL_PATH,
  loadCriticalContractsManifest,
  matchCriticalContractPaths,
} from '../../scripts/lib/critical-contracts.ts';
import {
  COMPACT_HANDOFF_LLM_PROMPT,
  COMPACT_HANDOFF_REQUIRED_SECTIONS,
} from '../../packages/runner/src/compact-handoff.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const REQUIRED_PROTECTED_FILES = [
  'test/ratchets/critical-contracts.json',
  'skills/compact/SKILL.md',
  'skills/issue/SKILL.md',
  'skills/issue/references/artifacts.md',
  'skills/discovery/SKILL.md',
  'skills/discovery/worker-guide.md',
  'packages/runner/prompts/root-system-prompt.md',
  'packages/runner/prompts/worker-system-prompt.md',
  'packages/runner/src/prompt-builder.ts',
  'packages/runner/src/compact-handoff.ts',
  'packages/runner/src/world-snapshot.ts',
  'packages/cli/src/ctx/commands/issue.ts',
  'packages/cli/src/ctx/commands/issue-mutations.ts',
] as const;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function extractMarkdownSection(doc: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^##\\s+${escaped}\\s*$([\\s\\S]*?)(?=^##\\s+|\\Z)`, 'm');
  const match = doc.match(re);
  if (!match) {
    // Fallback without \Z (JS RegExp uses $ without /m for end-of-string)
    const startRe = new RegExp(`^##\\s+${escaped}\\s*$`, 'm');
    const startMatch = startRe.exec(doc);
    assert.ok(startMatch, `Expected markdown section "## ${heading}" to exist`);
    const rest = doc.slice(startMatch.index + startMatch[0].length);
    const nextHeading = rest.search(/^##\s+/m);
    return (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
  }
  return match[1]!.trim();
}

describe('Ratchet: Critical Contracts Manifest & Semantic Invariants', () => {
  it('validates test/ratchets/critical-contracts.json completeness and verifies every listed file exists', () => {
    const manifest = loadCriticalContractsManifest(REPO_ROOT);
    assert.ok(manifest, `Expected ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH} to exist in repo root`);
    assert.equal(manifest.version, 1);
    assert.ok(manifest.files.length >= REQUIRED_PROTECTED_FILES.length);

    const listedPaths = new Set(manifest.files.map((f) => f.path));
    for (const required of REQUIRED_PROTECTED_FILES) {
      assert.ok(
        listedPaths.has(required),
        `Expected ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH} to protect "${required}"`,
      );
    }

    for (const entry of manifest.files) {
      const absPath = path.join(REPO_ROOT, entry.path);
      assert.equal(
        fs.existsSync(absPath) && fs.statSync(absPath).isFile(),
        true,
        `Protected contract file "${entry.path}" in ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH} does not exist`,
      );
      assert.ok(
        fs.readFileSync(absPath, 'utf8').trim().length > 0,
        `Protected contract file "${entry.path}" must not be empty`,
      );
      assert.ok(entry.why.length >= 16, `Entry "${entry.path}" must have a meaningful 1-line "why" summary`);
      assert.ok(
        entry.requiredInvariants.length >= 1,
        `Entry "${entry.path}" must document at least one requiredInvariant`,
      );
    }
  });

  it('self-tests manifest loader & matcher (missing returns null, malformed fails closed, exact path match)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-critical-manifest-'));
    try {
      // Missing manifest -> null (no friction for dummy/external repos)
      assert.equal(loadCriticalContractsManifest(tmpDir), null);
      assert.deepEqual(matchCriticalContractPaths(['skills/compact/SKILL.md'], null), []);

      // Malformed JSON -> fail closed
      fs.mkdirSync(path.join(tmpDir, 'test', 'ratchets'), { recursive: true });
      const manifestPath = path.join(tmpDir, 'test', 'ratchets', 'critical-contracts.json');
      fs.writeFileSync(manifestPath, '{ broken json', 'utf8');
      assert.throws(() => loadCriticalContractsManifest(tmpDir), /Invalid test\/ratchets\/critical-contracts\.json/);

      // Duplicate path -> fail closed
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          files: [
            { path: 'skills/compact/SKILL.md', why: 'a', requiredInvariants: ['inv'] },
            { path: 'skills/compact/SKILL.md', why: 'b', requiredInvariants: ['inv'] },
          ],
        }),
        'utf8',
      );
      assert.throws(() => loadCriticalContractsManifest(tmpDir), /duplicate protected path/i);

      // Traversal path -> fail closed
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          version: 1,
          files: [{ path: '../outside.md', why: 'escape', requiredInvariants: ['inv'] }],
        }),
        'utf8',
      );
      assert.throws(() => loadCriticalContractsManifest(tmpDir), /normalized POSIX relative path/i);

      // Valid manifest -> matches exact protected paths
      const valid = loadCriticalContractsManifest(REPO_ROOT);
      const matched = matchCriticalContractPaths(
        ['README.md', 'skills/issue/SKILL.md', 'skills/compact/SKILL.md'],
        valid,
      );
      assert.deepEqual(
        matched.map((m) => m.path),
        ['skills/compact/SKILL.md', 'skills/issue/SKILL.md'],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('locks semantic invariants of skills/compact/SKILL.md', () => {
    const doc = readRepoFile('skills/compact/SKILL.md');

    // 1. Calm number-free compaction cadence + multi-issue warm worker tiered compaction (zero panic/percentage anxiety)
    assert.match(doc, /<sys kind="compact_hint">/, 'skills/compact/SKILL.md must reference <sys kind="compact_hint">');
    assert.doesNotMatch(doc, /\b(?:65|80|90)%|cap=/, 'skills/compact/SKILL.md must not expose percentage thresholds or cap= numbers');
    assert.match(doc, /`done` \/ closed issues[\s\S]{0,200}Why-Not/i, 'skills/compact/SKILL.md must document tiered compaction for done issues');
    assert.match(doc, /`doing` \/ open issues[\s\S]{0,200}--keep/i, 'skills/compact/SKILL.md must preserve full live state and --keep for doing issues');
    assert.doesNotMatch(doc, /handoff quality degrades|STOP new work/i, 'skills/compact/SKILL.md must not use quality-degrading or panic wording');
    assert.match(
      doc,
      /ctx note[\s\S]{0,260}ctx compact/i,
      'skills/compact/SKILL.md must preserve the calm ctx note -> ctx compact sequence',
    );

    // 2. Verbatim preservation & multi-round relay of Owner messages via --keep <ch:owner id>, plus cutoff-backward fidelity rules
    assert.match(
      doc,
      /--keep\b/,
      'skills/compact/SKILL.md must document --keep for verbatim retention',
    );
    assert.match(
      doc,
      /<ch:owner[^>]*>[\s\S]{0,160}--keep|--keep[\s\S]{0,160}<ch:owner/i,
      'skills/compact/SKILL.md must tie --keep to preserving verbatim <ch:owner id="..."> messages',
    );
    assert.match(
      doc,
      /kind="compact"/,
      'skills/compact/SKILL.md must forbid passing prior kind="compact" handoffs to --keep',
    );
    assert.match(
      doc,
      /<scheduled_messages>[\s\S]{0,180}do NOT re-schedule/i,
      'skills/compact/SKILL.md must instruct actors not to re-schedule <scheduled_messages>',
    );
    assert.doesNotMatch(
      doc,
      /<periodic_commands>/i,
      'skills/compact/SKILL.md must not carry retired <periodic_commands> prompt instructions',
    );
    assert.match(
      doc,
      /<leaf-system-context>[\s\S]{0,140}<memory>/i,
      'skills/compact/SKILL.md must forbid re-copying static <leaf-system-context> and non-conflicting pinned <memory> rules',
    );
    assert.match(
      doc,
      /SUPERSEDED — DO NOT FOLLOW/,
      'skills/compact/SKILL.md must require explicit SUPERSEDED — DO NOT FOLLOW anti-rebound overrides',
    );
    assert.match(
      doc,
      /Why-Not/i,
      'skills/compact/SKILL.md must preserve hot-zone Why-Not causal chains on the first screen',
    );
    assert.match(
      doc,
      /NEVER rewrite an unresolved failure/i,
      'skills/compact/SKILL.md must forbid rewriting unresolved failures/breaker blocks as resolved or completed',
    );

    // 3. 5-item Pre-Commit Anti-Omission Self-Check
    const checklistSection = extractMarkdownSection(doc, 'Pre-Commit Anti-Omission Self-Check');
    const checklistItems = checklistSection
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^-\s*\[\s*\]/.test(line));
    assert.ok(
      checklistItems.length >= 5,
      `Expected at least 5 checklist items in Pre-Commit Anti-Omission Self-Check, found ${checklistItems.length}`,
    );

    const requiredPillars: Array<{ label: string; pattern: RegExp }> = [
      { label: 'Owner Decisions & Redlines (--keep)', pattern: /Owner Decisions|Redlines[\s\S]*--keep/i },
      { label: 'Exact Anchors (file:line / SHA / issue ID)', pattern: /Exact Anchors|file:line/i },
      { label: 'In-Flight Concurrency (worker / worktree / wait)', pattern: /In-Flight Concurrency|worker ID/i },
      { label: 'Ruled-Out Dead Ends', pattern: /Ruled-Out Dead Ends|root cause/i },
      { label: 'Verification Delta', pattern: /Verification Delta|pass\/fail/i },
    ];
    for (const pillar of requiredPillars) {
      assert.ok(
        checklistItems.some((item) => pillar.pattern.test(item)),
        `Pre-Commit Anti-Omission Self-Check is missing required pillar: ${pillar.label}`,
      );
    }

    // 4. Worker no --pin / --system-pin boundary & unified single-note rule
    assert.match(
      doc,
      /Workers[\s\S]{0,80}must not use `--pin` or `--system-pin`|Workers[\s\S]{0,80}--pin/i,
      'skills/compact/SKILL.md must preserve the Worker no --pin/--system-pin boundary',
    );
    assert.match(
      doc,
      /---[\s\S]{0,120}split/i,
      'skills/compact/SKILL.md must warn that --- splits ctx compact into separate note records',
    );
  });

  it('locks cross-file 6-section alignment between skills/compact/SKILL.md and packages/runner/src/compact-handoff.ts', () => {
    const skillDoc = readRepoFile('skills/compact/SKILL.md');
    const templateMatch = skillDoc.match(/<<'EOF'\r?\n([\s\S]*?)\r?\nEOF/);
    assert.ok(templateMatch, 'Expected ctx compact <<\'EOF\' template block in skills/compact/SKILL.md');
    const skillSections = Array.from(templateMatch[1]!.matchAll(/^##\s+(.+)$/gm), (m) => m[1]!.trim());

    assert.equal(skillSections.length, 6, `Expected 6 handoff sections in skills/compact/SKILL.md, found ${skillSections.length}`);
    assert.deepEqual(
      [...COMPACT_HANDOFF_REQUIRED_SECTIONS],
      skillSections,
      'COMPACT_HANDOFF_REQUIRED_SECTIONS must strictly match skills/compact/SKILL.md 6-section template in exact order',
    );
    assert.ok(
      COMPACT_HANDOFF_REQUIRED_SECTIONS.includes('Active Workers, Branches & Waits'),
      'COMPACT_HANDOFF_REQUIRED_SECTIONS must include Active Workers, Branches & Waits',
    );

    const promptSections = Array.from(COMPACT_HANDOFF_LLM_PROMPT.matchAll(/^##\s+(.+)$/gm), (m) => m[1]!.trim());
    assert.deepEqual(
      promptSections,
      skillSections,
      'COMPACT_HANDOFF_LLM_PROMPT must strictly match skills/compact/SKILL.md 6-section template in exact order',
    );
  });

  it('locks cross-file 6-tag <world> coverage across world-snapshot.ts, skills/compact/SKILL.md, and COMPACT_HANDOFF_LLM_PROMPT', () => {
    const worldSnapshotSrc = readRepoFile('packages/runner/src/world-snapshot.ts');
    const skillDoc = readRepoFile('skills/compact/SKILL.md');

    const worldTags = [
      '<issue>',
      '<open_owner_requests>',
      '<workers>',
      '<waits>',
      '<scheduled_messages>',
      '<background_commands>',
    ] as const;

    for (const tag of worldTags) {
      const tagName = tag.slice(1, -1);
      assert.match(
        worldSnapshotSrc,
        new RegExp(`<${tagName}[\\s>]`),
        `Expected packages/runner/src/world-snapshot.ts to emit ${tag}`,
      );
      assert.ok(
        skillDoc.includes(tag),
        `skills/compact/SKILL.md must document ${tag} emitted by world-snapshot.ts`,
      );
      assert.ok(
        COMPACT_HANDOFF_LLM_PROMPT.includes(tag),
        `COMPACT_HANDOFF_LLM_PROMPT must document ${tag} emitted by world-snapshot.ts`,
      );
    }
  });

  it('locks semantic invariants of skills/issue/SKILL.md and skills/issue/references/artifacts.md', () => {
    const issueDoc = readRepoFile('skills/issue/SKILL.md');
    const doc = readRepoFile('skills/issue/references/artifacts.md');

    // 0. Issue skill clarity (BLUF, <= 600 tokens default, reader lens + calibrated examples, narrow-pane tables, prior-directive citations), Living Overview, deferral vs timer, explicit say --needs-reply, HTML default, and Reference vs Embed distinction
    assert.match(issueDoc, /Bottom Line Up Front|BLUF/i, 'skills/issue/SKILL.md must anchor BLUF clarity standard');
    assert.match(issueDoc, /Plain language/i, 'skills/issue/SKILL.md must anchor plain-language standard');
    assert.match(
      issueDoc,
      /<= 600 tokens` by default[\s\S]{0,60}<= 1,000 tokens` ceiling/,
      'skills/issue/SKILL.md must enforce <= 600 tokens by default and <= 1,000 tokens ceiling',
    );
    assert.doesNotMatch(
      issueDoc,
      /~600 tokens|\(user\/cost impact, scope\)|\(broken invariant, contract trade-off\)/,
      'skills/issue/SKILL.md must not use ~600 tokens or prescriptive lens topic parentheticals',
    );
    assert.match(
      issueDoc,
      /## 1\. Calibrated Examples \(Bad -> Good\)/,
      'skills/issue/SKILL.md must include calibrated Bad -> Good examples',
    );
    assert.match(
      issueDoc,
      /cite prior directives/i,
      'skills/issue/SKILL.md must require citing prior directives when relevant',
    );
    assert.match(
      issueDoc,
      /compact tables[\s\S]{0,60}narrow|narrow[\s\S]{0,80}tables compact/i,
      'skills/issue/SKILL.md must enforce compact tables for narrow preview panes',
    );
    assert.match(
      issueDoc,
      /--defer-until[\s\S]{0,160}issue\.revisit[\s\S]{0,120}never[\s\S]{0,80}Owner/i,
      'skills/issue/SKILL.md must clarify that --defer-until wakes internally via issue.revisit and never pushes to Owner',
    );
    assert.match(
      issueDoc,
      /ctx post --to <own-id> --when[\s\S]{0,160}ctx show <Ixxxx>/i,
      'skills/issue/SKILL.md must pair timed Owner follow-ups with ctx post --when and require inspecting ctx show on issue.revisit',
    );
    assert.doesNotMatch(
      issueDoc,
      /unless `--needs-reply` is set on `create`\/`set`|or `--needs-reply` on `(?:issue )?create[`|/]/i,
      'skills/issue/SKILL.md must not teach --needs-reply on create/set',
    );
    assert.match(
      issueDoc,
      /(?:cannot|never) pass `--reason answered`/i,
      'skills/issue/SKILL.md must document that AI actors never pass --reason answered',
    );
    assert.match(issueDoc, /\[\[Ixxxx\]\]/, 'skills/issue/SKILL.md must document inline [[Ixxxx]] reference syntax');
    assert.match(
      issueDoc,
      /!\[\[deliverables\/<issueId>\/<slug>\.html\|Title\]\]/,
      'skills/issue/SKILL.md must document ![[deliverables/<issueId>/<slug>.html|Title]] embed syntax',
    );
    assert.match(
      issueDoc,
      /!\[\[deliverables\/<issueId>\/<slug>\.md\]\]/,
      'skills/issue/SKILL.md must document ![[deliverables/<issueId>/<slug>.md]] embed syntax',
    );
    assert.match(
      issueDoc,
      /references\/artifacts\.md/,
      'skills/issue/SKILL.md must point to references/artifacts.md via relative path',
    );
    assert.doesNotMatch(
      issueDoc,
      /prefer\s+`?\.html`?\s+by default|Prefer self-contained HTML when layout or interaction helps/i,
      'skills/issue/SKILL.md must not induce HTML-by-default deliverables',
    );
    assert.doesNotMatch(
      issueDoc,
      /!\[\[deliverables\/<issueId>\/(?:scout-cache-crossover|release-checklist)\.html/,
      'skills/issue/SKILL.md must not use trivial 3-bullet or checklist HTML cards as Good examples',
    );
    assert.match(
      issueDoc,
      /zero `deliverables\/` file[\s\S]*Never build `\.html` for[\s\S]*draft-choice buttons[\s\S]*outline[\s\S]*bug-fix reports[\s\S]*HTML reader shell[\s\S]*fake\/toy interactive controls/i,
      'skills/issue/SKILL.md must enforce plain-prose zero-attachment default and the 5-case .html ban',
    );

    // 1. Audience focus, 4 plain-language guardrails (both .html and .md) & anti-leak boundary
    assert.doesNotMatch(
      doc,
      /Prefer self-contained HTML when layout or interaction helps/i,
      'skills/issue/references/artifacts.md must replace soft HTML preference with strict admission gate',
    );
    assert.match(
      doc,
      /Read \*\*Delivery\*\* and \*\*Plain-language guardrails\*\* for every file/,
      'skills/issue/references/artifacts.md must require Plain-language guardrails for .md as well as .html',
    );
    assert.match(
      doc,
      /Full-width complete sentences over narrow-cell fragmentation[\s\S]*Name real domain concepts directly[\s\S]*`Session`, `Worker`, `Compact`[\s\S]*Zero defensive disclaimer fine print[\s\S]*Zero fake toy controls or paragraph-long choice buttons/,
      'skills/issue/references/artifacts.md must lock all four plain-language guardrails',
    );
    assert.match(
      doc,
      /internal agent identities/i,
      'skills/issue/references/artifacts.md must forbid leaking internal agent identities',
    );
    assert.match(
      doc,
      /unrequested engineering counters/i,
      'skills/issue/references/artifacts.md must forbid leaking unrequested engineering counters',
    );

    // 2. Persistent Deliverables dir (no /tmp, repo or worktree) and Worker boundary
    assert.match(
      doc,
      /<persistentWorkDir>\/deliverables\/<issueId>\/<slug>\.html/,
      'skills/issue/references/artifacts.md must require persistent issue-bound Deliverables dir path',
    );
    assert.match(
      doc,
      /never in `\/tmp`, a repository or a worktree/i,
      'skills/issue/references/artifacts.md must forbid writing deliverables to /tmp, a repository or a worktree',
    );
    assert.match(
      doc,
      /Owner-exposed or pending-decision issues[\s\S]{0,120}report the result and persistent path to `parent`/i,
      'skills/issue/references/artifacts.md must document the Worker handoff boundary on Owner-exposed issues',
    );

    // 3. Native declarative interactions & full 11-method window.leafBridge contract
    assert.match(doc, /data-leaf-choice=/, 'skills/issue/references/artifacts.md must document native data-leaf-choice');
    assert.match(doc, /data-leaf-group=/, 'skills/issue/references/artifacts.md must document data-leaf-group');
    assert.match(doc, /data-leaf-tabs/, 'skills/issue/references/artifacts.md must document native data-leaf-tabs');
    assert.match(
      doc,
      /window\.leafBridge[\s\S]{0,180}Check `isConnected\(\)` at the moment of a draft action/i,
      'skills/issue/references/artifacts.md must require checking isConnected() at action time after post-load handshake',
    );
    assert.match(
      doc,
      /real user gesture/i,
      'skills/issue/references/artifacts.md must document user-gesture requirement for bridge actions',
    );
    for (const method of [
      'isConnected()',
      'setDraft(',
      'replace_block',
      'appendDraft(',
      'toggleDraftItem(',
      'getDraftItems()',
      'onDraftSync(',
      'copyText(',
      'openLink(',
      'openRef(',
      'getPageState()',
      'setPageState(',
    ]) {
      assert.ok(
        doc.includes(method),
        `skills/issue/references/artifacts.md must document window.leafBridge contract item "${method}"`,
      );
    }
    assert.match(
      doc,
      /Never simulate submission, approval or a second issue composer/i,
      'skills/issue/references/artifacts.md must forbid fake submission, approval or a second issue composer',
    );

    // 4. Real HTML host runtime disclosure (all 5 stripped markers, post-patch layout, sandbox/CSP, offline Chart.js, no rigid styling handcuffs)
    for (const marker of [
      'data-leaf-artifact-csp',
      'data-leaf-artifact-base',
      'data-leaf-artifact-layout',
      'data-leaf-artifact-bridge',
      'data-leaf-artifact-clipboard',
    ]) {
      assert.ok(
        doc.includes(marker),
        `skills/issue/references/artifacts.md must warn against reusing stripped host marker "${marker}"`,
      );
    }
    assert.match(
      doc,
      /leaf-table-scroll/,
      'skills/issue/references/artifacts.md must document opt-in leaf-table-scroll container',
    );
    assert.match(
      doc,
      /below 360px/i,
      'skills/issue/references/artifacts.md must disclose that split-pane width can drop below 360px',
    );
    assert.doesNotMatch(
      doc,
      /DOMParser|>=360px|Two weights only|layout script/i,
      'skills/issue/references/artifacts.md must not retain stale DOMParser, >=360px, layout-script, or rigid typography claims',
    );
    assert.match(
      doc,
      /sandbox="allow-scripts allow-downloads"/,
      'skills/issue/references/artifacts.md must document the exact iframe sandbox attribute',
    );
    assert.match(
      doc,
      /opaque origin[\s\S]{0,60}Storage and cookies can throw/i,
      'skills/issue/references/artifacts.md must warn that opaque-origin sandbox can throw on storage/cookies',
    );
    assert.match(
      doc,
      /\/artifact-libs\/chart\.umd\.js/,
      'skills/issue/references/artifacts.md must document bundled Chart.js path',
    );
  });

  it('locks semantic invariants of skills/discovery/SKILL.md and worker-guide.md', () => {
    const dispatchDoc = readRepoFile('skills/discovery/SKILL.md');
    const workerDoc = readRepoFile('skills/discovery/worker-guide.md');

    assert.match(dispatchDoc, /What-only issues/i, 'skills/discovery/SKILL.md must preserve What-only issues track');
    assert.match(
      dispatchDoc,
      /exploration prompts/i,
      'skills/discovery/SKILL.md must preserve exploration prompts track',
    );
    assert.match(
      dispatchDoc,
      /empty return/i,
      'skills/discovery/SKILL.md must preserve empty return as a valid outcome',
    );
    assert.match(
      dispatchDoc,
      /never preset conclusions/i,
      'skills/discovery/SKILL.md must preserve full worker autonomy (never preset conclusions)',
    );
    assert.match(
      dispatchDoc,
      /examples\.md/,
      'skills/discovery/SKILL.md must preserve rolling examples.md taste card workflow',
    );
    assert.match(
      dispatchDoc,
      /<discovery-dir>\/worker-guide\.md/,
      'skills/discovery/SKILL.md must pass <discovery-dir>/worker-guide.md without double-joining SKILL.md',
    );
    assert.doesNotMatch(
      dispatchDoc,
      /--sandbox-mode\s+read_only/,
      'skills/discovery/SKILL.md must not pass --sandbox-mode read_only (use default full_access + prompt constraint)',
    );
    assert.match(
      dispatchDoc,
      /never pitch solutions or edit production code/i,
      'skills/discovery/SKILL.md dispatch example must keep prompt-level no-code-edit constraint',
    );
    assert.doesNotMatch(
      dispatchDoc,
      /^description:.*worker slots open/im,
      'skills/discovery/SKILL.md frontmatter must not induce idle-slot auto-discovery',
    );

    assert.match(
      workerDoc,
      /What & Why only — never pitch `How`/i,
      'skills/discovery/worker-guide.md must forbid pitching solutions/How',
    );
    assert.match(
      workerDoc,
      /Leave repository code, commits, user data, and environments untouched/i,
      'skills/discovery/worker-guide.md must forbid editing production code/data',
    );
    assert.match(
      workerDoc,
      /User Lens[\s\S]{0,400}Domain Expert Lens[\s\S]{0,600}First-Principles \/ Physical-Limit Lens/i,
      'skills/discovery/worker-guide.md must preserve diverse User / Domain Expert / First-Principles lenses',
    );
    assert.match(
      workerDoc,
      /Empty Return[\s\S]{0,200}never invent filler/i,
      'skills/discovery/worker-guide.md must preserve empty return when nothing genuine is found',
    );
    assert.doesNotMatch(
      workerDoc,
      /Leaf Agent is a general/i,
      'skills/discovery/worker-guide.md must not hardcode internal Leaf Agent dogfooding identity',
    );
    assert.match(
      workerDoc,
      /adaptive batch: 2-16 msgs\/2-25m, 8\/15m prior; early wave-end drain/i,
      'skills/discovery/worker-guide.md must describe adaptive soon batching',
    );
    assert.doesNotMatch(
      workerDoc,
      /8 messages or (?:within )?30m/i,
      'skills/discovery/worker-guide.md must not hardcode 8 messages or 30m',
    );
    assert.ok(JSON.parse(readRepoFile('package.json')).files.includes('!skills/discovery/examples.md'));
  });

  it('locks system prompt template placeholders and core invariants', () => {
    const rootTpl = readRepoFile('packages/runner/prompts/root-system-prompt.md');
    const workerTpl = readRepoFile('packages/runner/prompts/worker-system-prompt.md');
    const compactSkill = readRepoFile('skills/compact/SKILL.md');

    for (const [name, tpl] of [
      ['root-system-prompt.md', rootTpl],
      ['worker-system-prompt.md', workerTpl],
    ] as const) {
      for (const ph of ['{{runtimeIdentityAndScope}}', '{{memoryBlock}}', '{{skillsBlock}}']) {
        assert.ok(tpl.includes(ph), `${name} must include template placeholder ${ph}`);
      }
      assert.equal(tpl.includes('{{sharedWorkspaceGuide}}'), false, `${name} must not concatenate retired shared-workspace-guide`);
      assert.equal(/\bmaster\b/i.test(tpl), false, `${name} must use root (not master)`);
      assert.doesNotMatch(tpl, /ctx="used\/cap"|ctx%|\b(?:65|80|90)%/, `${name} must not expose ctx token counts or percentages`);
      assert.match(tpl, /<recovery-notice reason="turn_retry" \/>/, `${name} must scope recovery-notice checks to reason="turn_retry"`);
    }
    assert.match(rootTpl, /Concise `What`, never preset `How`/);
    assert.match(rootTpl, /do not read repo files or excavate history in your own window/i);
    assert.match(rootTpl, /<fyi delivered_to="user">/);
    assert.match(rootTpl, /ctx issue say <Ixxxx> --to user --needs-reply --file -/);
    assert.doesNotMatch(rootTpl, /or `--needs-reply` on `issue create\|set`/i);
    assert.match(rootTpl, /--assign/);
    assert.match(rootTpl, /ctx issue merge/);
    assert.match(rootTpl, /git merge <branch>[\s\S]{0,120}ctx issue close <Ixxxx>/);
    assert.match(rootTpl, /!\[\[inbox:<actor>:<seq>\]\][\s\S]{0,160}paraphrase lossily/);
    assert.match(rootTpl, /ctx eval/);
    assert.match(compactSkill, /!\[\[<id>\]\][\s\S]{0,220}!\[\[<id>#Lstart-Lend\]\][\s\S]{0,220}32K-token budget/);

    assert.match(workerTpl, /<active_peers>/);
    assert.match(workerTpl, /responder="self"/);
    assert.match(workerTpl, /ctx issue say <id> --to user --file -/);
    assert.match(workerTpl, /ctx post --to parent \[--ref <Ixxxx>\] \[--read now\|soon\|next\] \[--end\] --file -/);
    assert.match(workerTpl, /Deliverables dir/);
    assert.match(workerTpl, /never touch or merge into the parent checkout/i);
    assert.match(workerTpl, /--file - <<'EOF'/);
    assert.doesNotMatch(workerTpl, /silent empty exit/i);
    assert.doesNotMatch(workerTpl, /prefer\s+`?\.html`?\s+by default|preferring\s+`?\.html`?/i);
  });
});
