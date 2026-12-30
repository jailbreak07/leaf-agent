import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeCtxBundleSourceFingerprint } from '../../scripts/build-dist.mjs';
import { verifyReleaseDistFreshness } from '../../scripts/check-dist.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function resolveVitePlatformClosure(consoleAppRelDir: string, minDirectCount: number): string[] {
  const viteConfigRelPath = `${consoleAppRelDir}/vite.config.ts`;
  const viteConfigPath = path.join(REPO_ROOT, viteConfigRelPath);
  const platformSrcDir = path.join(REPO_ROOT, 'packages', 'platform', 'src');
  const viteConfig = fs.readFileSync(viteConfigPath, 'utf8');

  assert.match(
    viteConfig,
    /conditions\s*:\s*\[[^\]]*["']@leaf\/source["']/,
    `${viteConfigRelPath} must configure "@leaf/source" in resolve.conditions`,
  );

  const platformPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'packages', 'platform', 'package.json'), 'utf8'),
  ) as { exports?: Record<string, string | Record<string, string>> };
  const exportsMap = platformPkg.exports ?? {};

  const directSet = new Set<string>();
  const consoleSrcDir = path.join(REPO_ROOT, consoleAppRelDir, 'src');
  const walkSrc = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkSrc(full);
      } else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
        const src = fs.readFileSync(full, 'utf8');
        for (const m of src.matchAll(/["'](@leaf\/platform\/[^"']+)["']/g)) {
          const spec = m[1]!;
          const subpath = `./${spec.slice('@leaf/platform/'.length)}`;
          const rawTarget = exportsMap[subpath];
          const sourceTarget =
            typeof rawTarget === 'string'
              ? rawTarget
              : rawTarget && typeof rawTarget === 'object'
                ? rawTarget['@leaf/source']
                : undefined;
          assert.ok(
            typeof sourceTarget === 'string' && sourceTarget.startsWith('./src/'),
            `Console import "${spec}" must resolve to a "./src/*" "@leaf/source" export in packages/platform/package.json`,
          );
          const absTarget = path.resolve(REPO_ROOT, 'packages', 'platform', sourceTarget);
          directSet.add(path.relative(REPO_ROOT, absTarget).replaceAll('\\', '/'));
        }
      }
    }
  };
  walkSrc(consoleSrcDir);

  const direct = [...directSet].sort();
  assert.ok(
    direct.length >= minDirectCount,
    `Expected >=${minDirectCount} @leaf/platform/* source exports referenced by ${consoleAppRelDir}/src, got: ${direct.join(', ')}`,
  );

  const visited = new Set<string>(direct);
  const queue = [...direct];
  const relImportRe = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.\.?\/[^"']+)["']/g;

  while (queue.length > 0) {
    const curRel = queue.shift()!;
    const absFile = path.join(REPO_ROOT, curRel);
    assert.ok(fs.existsSync(absFile), `${consoleAppRelDir} platform target missing on disk: ${curRel}`);
    const src = fs.readFileSync(absFile, 'utf8');
    for (const m of src.matchAll(relImportRe)) {
      const rawSpec = m[1]!;
      const candidates = [
        path.resolve(path.dirname(absFile), rawSpec),
        path.resolve(path.dirname(absFile), `${rawSpec}.ts`),
        path.resolve(path.dirname(absFile), rawSpec.replace(/\.js$/, '.ts')),
      ];
      const resolved = candidates.find(
        (cand) =>
          (cand === platformSrcDir || cand.startsWith(`${platformSrcDir}${path.sep}`)) &&
          fs.existsSync(cand) &&
          fs.statSync(cand).isFile(),
      );
      if (!resolved) continue;
      const nextRel = path.relative(REPO_ROOT, resolved).replaceAll('\\', '/');
      if (!visited.has(nextRel)) {
        visited.add(nextRel);
        queue.push(nextRel);
      }
    }
  }

  return [...visited].sort();
}

/**
 * Parse the small, declarative subset of YAML used by the CI workflow without
 * depending on a system Python, PyYAML, or a transitive npm package. The
 * workflow only needs indentation-based maps/sequences, inline collections,
 * quoted scalars, literal/folded block strings, and the standard anchor,
 * alias, and merge-key forms used to share CI steps. Keeping this parser local
 * also makes the test usable from a clean checkout with only Node installed.
 */
function parse(text: string): any {
  type Line = { indent: number; content: string; raw: string };
  const lines: Line[] = [];
  const anchors = new Map<string, any>();

  const cloneYamlValue = (value: any): any => {
    if (Array.isArray(value)) return value.map(cloneYamlValue);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, cloneYamlValue(nested)]));
    }
    return value;
  };

  const resolveYamlAlias = (name: string): any => {
    if (!anchors.has(name)) throw new Error(`Unknown YAML alias *${name}`);
    return cloneYamlValue(anchors.get(name));
  };

  const stripYamlComment = (value: string): string => {
    let quote: 'single' | 'double' | null = null;
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === "'" && quote !== 'double') {
        if (quote === 'single' && value[i + 1] === "'") {
          i += 1;
        } else {
          quote = quote === 'single' ? null : 'single';
        }
      } else if (ch === '"' && quote !== 'single' && value[i - 1] !== '\\') {
        quote = quote === 'double' ? null : 'double';
      } else if (ch === '#' && !quote && (i === 0 || /\s/.test(value[i - 1] ?? ''))) {
        return value.slice(0, i).trimEnd();
      }
    }
    return value.trimEnd();
  };

  // Preserve raw lines for block scalars while stripping comments from syntax lines.
  for (const raw of text.replaceAll('\r\n', '\n').split('\n')) {
    if (/^\s*$/.test(raw)) continue;
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    const content = stripYamlComment(raw.slice(indent));
    if (!content.trim()) continue;
    lines.push({ indent, content, raw });
  }

  const splitTopLevel = (value: string, delimiter = ','): string[] => {
    const result: string[] = [];
    let start = 0;
    let depth = 0;
    let quote: 'single' | 'double' | null = null;
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === "'" && quote !== 'double') quote = quote === 'single' ? null : 'single';
      else if (ch === '"' && quote !== 'single' && value[i - 1] !== '\\') quote = quote === 'double' ? null : 'double';
      else if (!quote && ['[', '{', '('].includes(ch)) depth += 1;
      else if (!quote && [']', '}', ')'].includes(ch)) depth -= 1;
      else if (!quote && depth === 0 && ch === delimiter) {
        result.push(value.slice(start, i).trim());
        start = i + 1;
      }
    }
    const tail = value.slice(start).trim();
    if (tail || result.length > 0) result.push(tail);
    return result;
  };

  const parseScalar = (raw: string): any => {
    const value = raw.trim();
    if (value === '') return '';
    if (/^\*[A-Za-z0-9_.-]+$/.test(value)) return resolveYamlAlias(value.slice(1));
    if (value === 'null' || value === '~') return null;
    if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
    if (value.startsWith('[') && value.endsWith(']')) {
      return splitTopLevel(value.slice(1, -1)).filter(Boolean).map(parseScalar);
    }
    if (value.startsWith('{') && value.endsWith('}')) {
      const obj: Record<string, any> = {};
      for (const item of splitTopLevel(value.slice(1, -1))) {
        const pair = splitKeyValue(item);
        if (pair) obj[pair.key] = parseScalar(pair.value);
      }
      return obj;
    }
    if (value.startsWith('"') && value.endsWith('"')) {
      try { return JSON.parse(value); } catch { return value.slice(1, -1); }
    }
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
    return value;
  };

  function splitKeyValue(value: string): { key: string; value: string } | null {
    let quote: 'single' | 'double' | null = null;
    let depth = 0;
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === "'" && quote !== 'double') quote = quote === 'single' ? null : 'single';
      else if (ch === '"' && quote !== 'single' && value[i - 1] !== '\\') quote = quote === 'double' ? null : 'double';
      else if (!quote && ['[', '{', '('].includes(ch)) depth += 1;
      else if (!quote && [']', '}', ')'].includes(ch)) depth -= 1;
      else if (!quote && depth === 0 && ch === ':') {
        const key = value.slice(0, i).trim().replace(/^['"]|['"]$/g, '');
        if (!key) return null;
        return { key, value: value.slice(i + 1).trim() };
      }
    }
    return null;
  }

  let cursor = 0;
  const parseBlockScalar = (parentIndent: number, style: string): string => {
    const block: Line[] = [];
    while (cursor < lines.length && lines[cursor].indent > parentIndent) {
      block.push(lines[cursor]);
      cursor += 1;
    }
    const contentIndent = block.reduce((min, line) => Math.min(min, line.indent), Number.POSITIVE_INFINITY);
    const normalized = block.map((line) => line.raw.slice(Number.isFinite(contentIndent) ? contentIndent : parentIndent + 1));
    if (style === '>') return `${normalized.join(' ').replace(/\s+/g, ' ').trim()}\n`;
    return `${normalized.join('\n')}\n`;
  };

  const parseValue = (raw: string, parentIndent: number): any => {
    let valueRaw = raw.trim();
    let anchorName: string | null = null;
    const anchorMatch = /^&([A-Za-z0-9_.-]+)(?:\s+(.*))?$/.exec(valueRaw);
    if (anchorMatch) {
      anchorName = anchorMatch[1]!;
      valueRaw = anchorMatch[2]?.trim() ?? '';
    }
    let value: any;
    if (valueRaw === '|' || valueRaw === '|-' || valueRaw === '|+') value = parseBlockScalar(parentIndent, '|');
    else if (valueRaw === '>' || valueRaw === '>-' || valueRaw === '>+') value = parseBlockScalar(parentIndent, '>');
    else if (valueRaw === '') {
      value = cursor < lines.length && lines[cursor].indent > parentIndent
        ? parseBlock(lines[cursor].indent)
        : {};
    } else {
      value = parseScalar(valueRaw);
    }
    if (anchorName) anchors.set(anchorName, cloneYamlValue(value));
    return value;
  };

  const parseMap = (indent: number): Record<string, any> => {
    const result: Record<string, any> = {};
    const merges: Record<string, any>[] = [];
    while (cursor < lines.length && lines[cursor].indent === indent && !lines[cursor].content.startsWith('-')) {
      const entry = splitKeyValue(lines[cursor].content);
      if (!entry) throw new Error(`Unsupported YAML mapping line: ${lines[cursor].raw}`);
      cursor += 1;
      const value = parseValue(entry.value, indent);
      if (entry.key === '<<') {
        const sources = Array.isArray(value) ? value : [value];
        for (const source of sources) {
          if (!source || typeof source !== 'object' || Array.isArray(source)) {
            throw new Error(`YAML merge key requires a mapping, got ${entry.value}`);
          }
          merges.push(source);
        }
      } else {
        result[entry.key] = value;
      }
    }
    // Explicit keys always win over merged defaults, regardless of where the
    // merge key appears in the mapping.
    for (const source of merges) {
      for (const [key, value] of Object.entries(source)) {
        if (!Object.prototype.hasOwnProperty.call(result, key)) result[key] = cloneYamlValue(value);
      }
    }
    return result;
  };

  const parseSequence = (indent: number): any[] => {
    const result: any[] = [];
    while (cursor < lines.length && lines[cursor].indent === indent && lines[cursor].content.startsWith('-')) {
      const rest = lines[cursor].content.slice(1).trim();
      cursor += 1;
      if (!rest) {
        result.push(cursor < lines.length && lines[cursor].indent > indent ? parseBlock(lines[cursor].indent) : null);
        continue;
      }
      const entry = splitKeyValue(rest);
      if (!entry) {
        result.push(parseValue(rest, indent));
        continue;
      }
      const item: Record<string, any> = {};
      const firstValue = parseValue(entry.value, indent);
      if (entry.key === '<<') {
        const sources = Array.isArray(firstValue) ? firstValue : [firstValue];
        for (const source of sources) {
          if (!source || typeof source !== 'object' || Array.isArray(source)) {
            throw new Error(`YAML merge key requires a mapping, got ${entry.value}`);
          }
          Object.assign(item, cloneYamlValue(source));
        }
      } else {
        item[entry.key] = firstValue;
      }
      if (cursor < lines.length && lines[cursor].indent > indent) {
        const continuation = parseMap(lines[cursor].indent);
        Object.assign(item, continuation);
      }
      result.push(item);
    }
    return result;
  };

  function parseBlock(indent: number): any {
    if (cursor >= lines.length) return {};
    return lines[cursor].content.startsWith('-') ? parseSequence(indent) : parseMap(indent);
  }

  if (lines.length === 0) return {};
  const result = parseBlock(lines[0].indent);
  if (cursor !== lines.length) throw new Error(`Unparsed YAML: ${lines[cursor].raw}`);
  return result;
}

const workflow = parse(fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const { changes, check } = workflow.jobs;
const filter = changes.steps.find((step: { id: string }) => step.id === 'filter');
const unchanged = { runtime: 'false', console: 'false', leaf_proc: 'false' };

function gate(result: string, outputs: Record<string, string>, event = 'pull_request', jobResult = 'skipped') {
  const needs = Object.fromEntries(check.needs.map((name: string) =>
    [name, name === 'changes' ? { result, outputs } : { result: jobResult }]));
  return spawnSync('bash', ['-ec', check.steps[0].run], {
    encoding: 'utf8',
    env: { ...process.env, EVENT_NAME: event, NEEDS_JSON: JSON.stringify(needs) },
  });
}

it('pins external actions and reusable workflows to full commit hashes', () => {
  const dir = path.join(REPO_ROOT, '.github', 'workflows');
  for (const file of fs.readdirSync(dir).filter(name => /\.ya?ml$/i.test(name))) {
    const { jobs } = parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    for (const [id, job] of Object.entries<any>(jobs)) {
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (uses === undefined || (typeof uses === 'string' && uses.startsWith('./'))) continue;
        assert.match(uses, /^[^\s@]+@[a-f0-9]{40}$/i, `${file} (${id}): unpinned external reference ${uses}`);
      }
    }
  }
});

it('uploads all desktop assets before publishing a draft and supports tag retries', t => {
  const desktop = parse(fs.readFileSync(new URL('../../.github/workflows/desktop-cross-platform.yml', import.meta.url), 'utf8'));
  const publish = desktop.jobs.release.steps.at(-1);
  assert.deepEqual(publish.env, {
    GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
    GH_REPO: '${{ github.repository }}',
    TAG: '${{ github.ref_name }}',
  });
  assert.equal(publish['working-directory'], '${{ runner.temp }}/desktop-release');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const files = ['app.dmg', 'app-setup.exe', 'app.AppImage', 'app.deb', 'SHA256SUMS.txt', 'latest.json'];
  for (const file of files) fs.writeFileSync(path.join(cwd, file), file);
  const run = (tag: string, draft = '', fail = false) => spawnSync('bash', ['-c', `
    PATH=''
    gh() {
      echo "$*" >&2
      case "$2" in
        view) [[ -n "$DRAFT" ]] || return 1; echo "$DRAFT" ;;
        upload) [[ "$FAIL" != true ]] ;;
      esac
    }
    ${publish.run}
  `], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, TAG: tag, DRAFT: draft, FAIL: String(fail) } });
  const upload = './app.dmg ./app-setup.exe ./app.AppImage ./app.deb SHA256SUMS.txt latest.json --clobber';
  for (const tag of ['v1.0.0', 'v1.0.0-beta.1', 'v1.0.0-rc.2']) {
    const flag = tag.includes('-') ? ' --prerelease' : '';
    const result = run(tag);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stderr.trim().split('\n'), [
      `release view ${tag} --json isDraft --jq .isDraft`,
      `release create ${tag} --verify-tag --draft --generate-notes --notes-file release-notes.md${flag}`,
      `release upload ${tag} ${upload}`,
      `release edit ${tag} --draft=false${flag}`,
    ]);
  }
  for (const draft of ['true', 'false']) {
    const result = run('v1.0.0', draft);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /release create/);
    assert.match(result.stderr, /release upload/);
    assert.equal(result.stderr.includes('release edit'), draft === 'true');
  }
  const failed = run('v1.0.0', '', true);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stderr, /release edit/);
});

it('grants PR file listing only to the paths-filter job', () => {
  assert.match(filter.uses, /^dorny\/paths-filter@[a-f0-9]{40}$/);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(changes.permissions, { contents: 'read', 'pull-requests': 'read' });
});

it('routes version tags only to the gated desktop release and limits the platform matrix to relevant PRs or manual runs', () => {
  const desktop = parse(fs.readFileSync(new URL('../../.github/workflows/desktop-cross-platform.yml', import.meta.url), 'utf8'));
  const platform = parse(fs.readFileSync(new URL('../../.github/workflows/platform-matrix.yml', import.meta.url), 'utf8'));
  assert.deepEqual(desktop.on.push, { tags: ['v*'] });
  assert.equal(desktop.on.pull_request, undefined);
  assert.equal(desktop.on.workflow_dispatch.inputs.platform.default, 'all');
  assert.deepEqual(
    {
      required: desktop.on.workflow_dispatch.inputs.macos_runner.required,
      default: desktop.on.workflow_dispatch.inputs.macos_runner.default,
      type: desktop.on.workflow_dispatch.inputs.macos_runner.type,
    },
    { required: false, default: '', type: 'string' },
  );
  const desktopBuild = desktop.jobs['desktop-build-and-smoke'];
  const runsOn = String(desktopBuild['runs-on']).trim();
  assert.match(runsOn, /matrix\.platform == 'macos'/);
  assert.ok(
    runsOn.includes("inputs.macos_runner || vars.LEAF_MACOS_RUNNER || 'macos-latest'"),
    `Expected macOS release runner to default to macos-latest with dispatch/var override, got: ${runsOn}`,
  );
  assert.ok(runsOn.includes('"linux":"ubuntu-24.04","windows":"windows-2022"'), runsOn);
  assert.doesNotMatch(runsOn, /macos-15/);
  assert.ok(String(desktopBuild.env.TAURI_TARGET).includes('"macos":"aarch64-apple-darwin"'));
  const steps = desktopBuild.steps;
  const toolchainIdx = steps.findIndex((step: { run?: string }) => step.run?.includes('rustup toolchain install'));
  const rustCacheIdx = steps.findIndex((step: { uses?: string }) => step.uses?.startsWith('Swatinem/rust-cache@'));
  const cargoCheckIdx = steps.findIndex((step: { run?: string }) => step.run?.includes('cargo check --locked'));
  assert.ok(toolchainIdx >= 0 && rustCacheIdx > toolchainIdx && rustCacheIdx < cargoCheckIdx);
  assert.match(steps[rustCacheIdx].uses, /^Swatinem\/rust-cache@[a-f0-9]{40}$/);
  assert.match(steps[rustCacheIdx].with.workspaces, /apps\/desktop\/src-tauri -> target/);
  assert.match(steps[rustCacheIdx].with.workspaces, /crates\/leaf-proc -> target/);
  assert.equal(steps[rustCacheIdx].with.key, 'desktop-tauri-${{ matrix.platform }}-${{ env.TAURI_TARGET }}');
  assert.equal(steps[rustCacheIdx].with['cache-on-failure'], true);
  const gate = steps.findIndex((step: { run?: string }) => step.run?.includes('test/packaging/ci-gate.test.ts'));
  const build = steps.findIndex((step: { run?: string }) => step.run?.includes('cargo tauri build'));
  assert.ok(gate >= 0 && gate < build);
  assert.equal(steps[gate].if, "github.event_name == 'push' && matrix.platform == 'linux'");
  assert.match(steps[gate].run, /npm run check:arch/);
  assert.equal(desktop.jobs.release.needs, 'desktop-build-and-smoke');
  assert.equal(platform.on.push, undefined);
  assert.deepEqual(platform.on.workflow_dispatch, {});
  assert.deepEqual(platform.on.pull_request.branches, ['main']);
  for (const file of ['packages/platform/src/index.ts', 'apps/desktop/src-tauri/src/sidecar.rs', 'crates/leaf-proc/Cargo.toml']) {
    assert.ok(platform.on.pull_request.paths.some((glob: string) => path.matchesGlob(file, glob)), file);
  }
});

it('filters CI for PRs to main and runs every suite on manual dispatch', t => {
  assert.deepEqual(workflow.on, {
    pull_request: { branches: ['main'] },
    workflow_dispatch: {},
  });
  assert.equal(workflow.concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.equal(filter.if, "github.event_name == 'pull_request'");
  const plan = changes.steps.find((step: { id: string }) => step.id === 'plan');
  assert.equal(plan.env.FULL, "${{ github.event_name != 'pull_request' }}");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const select = (full: boolean, files: Record<string, string> = {}) => {
    const output = path.join(dir, String(full));
    const result = spawnSync('bash', ['-ec', plan.run], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, FULL: String(full), GITHUB_OUTPUT: output, ...files },
    });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split(/\r?\n/).map(line => line.split('=')));
  };
  assert.deepEqual(select(false, {
    RUNTIME_FILES: '["docs/setup.md","apps/desktop/src-tauri/src/sidecar.rs"]',
    CONSOLE_FILES: '[]',
    LEAF_PROC_FILES: '["apps/desktop/src-tauri/src/sidecar.rs"]',
  }), { ...unchanged, leaf_proc: 'true' });
  // A skipped filter supplies no file lists.
  assert.deepEqual(select(true), { runtime: 'true', console: 'true', leaf_proc: 'true' });
});

it('Check rejects failed changes with all jobs skipped and rejects incomplete outputs', () => {
  assert.equal(check.if, 'always()');
  assert.equal(check.needs.length, 5);
  for (const result of ['failure', 'skipped', 'cancelled']) {
    const run = gate(result, {});
    assert.equal(run.status, 1);
    assert.match(run.stderr, /job=changes/);
  }
  assert.equal(gate('success', {}).status, 1);
  assert.equal(gate('success', { ...unchanged, console: 'no' }).status, 1);
  assert.equal(gate('success', unchanged).status, 0);
  assert.equal(gate('success', unchanged, 'workflow_dispatch').status, 1);
  assert.equal(gate('success', unchanged, 'workflow_dispatch', 'success').status, 0);
});

it('container-only changes require linux-core', () => {
  const { runtime } = parse(filter.with.filters);
  for (const file of ['Dockerfile', 'compose.yaml', '.env.example', '.dockerignore']) {
    assert.ok(runtime.some((glob: string) => path.matchesGlob(file, glob)), file);
  }
  assert.ok(!runtime.includes('deploy/**'));
  const core = workflow.jobs['linux-core'];
  assert.match(core.if, /needs.changes.outputs.runtime == 'true'/);
  const commands = core.steps.map((step: { run: string }) => step.run);
  const build = commands.indexOf('npm run build:console');
  assert.ok(build >= 0 && build < commands.indexOf('npm run test:core'));
  const run = gate('success', { ...unchanged, runtime: 'true' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /job=linux-core/);
});

it('Console paths-filter dynamically covers all cross-package platform aliases and transitive dependencies', () => {
  const parsedFilters = parse(filter.with.filters);
  const consoleGlobs: string[] = parsedFilters.console;

  const consolePlatformSources = resolveVitePlatformClosure('apps/console', 5);
  assert.ok(
    consolePlatformSources.length >= 7,
    `Expected transitive console platform closure (>=7 files), got: ${consolePlatformSources.join(', ')}`,
  );

  for (const samplePath of [
    'apps/console/src/app/main.tsx',
    'apps/desktop/boot/index.html',
    'apps/console/src/features/desktop/NativeRuntimeRecoveryBanner.tsx',
    'packages/platform/src/desktop-contracts/contracts.ts',
    ...consolePlatformSources,
  ]) {
    assert.ok(
      consoleGlobs.some((glob: string) => path.matchesGlob(samplePath, glob)),
      `Expected console paths-filter in ci.yml to match ${samplePath}`,
    );
  }

  const job = workflow.jobs['console-build'];
  const commands = job.steps.map((step: { run?: string }) => step.run).filter(Boolean).join('\n');
  for (const command of ['run typecheck', 'run lint', 'run check:arch', 'test']) {
    assert.ok(commands.includes('npm --prefix apps/console ' + command));
  }
  assert.equal(commands.match(/npm ci/g)?.length, 1);
});

it('leaf_proc paths-filter triggers leaf-proc-test with cargo test and Check enforces it', () => {
  const { leaf_proc: leafProcGlobs } = parse(filter.with.filters);
  assert.ok(Array.isArray(leafProcGlobs), 'Expected leaf_proc paths-filter group in ci.yml');
  for (const samplePath of [
    'crates/leaf-proc/Cargo.toml',
    'crates/leaf-proc/src/main.rs',
    'crates/leaf-proc/src/platform/linux.rs',
    '.github/workflows/ci.yml',
  ]) {
    assert.ok(
      leafProcGlobs.some((glob: string) => path.matchesGlob(samplePath, glob)),
      `Expected leaf_proc paths-filter in ci.yml to match ${samplePath}`,
    );
  }

  const leafProcJob = workflow.jobs['leaf-proc-test'];
  assert.ok(leafProcJob, 'Expected leaf-proc-test job in ci.yml');
  assert.match(leafProcJob.if, /needs\.changes\.outputs\.leaf_proc == 'true'/);
  const commands = leafProcJob.steps.map((step: { run?: string }) => step.run ?? '');
  assert.ok(
    commands.some((cmd: string) =>
      /\bcargo\s+test\s+(?:--locked\s+)?--manifest-path\s+crates\/leaf-proc\/Cargo\.toml(?:\s+--locked)?\b/.test(cmd),
    ),
    'Expected leaf-proc-test job to execute cargo test --manifest-path crates/leaf-proc/Cargo.toml',
  );

  const run = gate('success', { ...unchanged, leaf_proc: 'true' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /job=leaf-proc-test/);
});

it('keeps the container and service examples aligned with the CLI', () => {
  const image = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = parse(fs.readFileSync(path.join(REPO_ROOT, 'compose.yaml'), 'utf8'));
  assert.equal(compose.services.leaf.build.context, '.');
  assert.ok(compose.services.leaf.ports[0].startsWith('127.0.0.1:'));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(image.includes(`"/app/${pkg.bin.leaf.replace(/^\.\//, '')}"`));
  assert.doesNotMatch(image, /COPY\s+apps\/desktop\/src\/contracts\b/);
  assert.match(image, /rm -rf \.\/skills\/\.optional \.\/skills\/discovery\/examples\.md/);
  assert.match(image, /COPY --from=builder \/build\/skills \/app\/skills/);
  assert.match(image, /^COPY LICENSE \/app\/LICENSE$/m);
  assert.match(image, /^COPY docs\/THIRD_PARTY_NOTICES\.md \/app\/THIRD_PARTY_NOTICES\.md$/m);
  const dockerignore = fs.readFileSync(path.join(REPO_ROOT, '.dockerignore'), 'utf8');
  assert.match(dockerignore, /^skills\/\.optional$/m);
  assert.match(dockerignore, /^skills\/discovery\/examples\.md$/m);
  assert.match(dockerignore, /^!docs\/THIRD_PARTY_NOTICES\.md$/m);
  const consolePkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/console/package.json'), 'utf8'));
  assert.equal(consolePkg.dependencies?.['@leaf/desktop'], undefined);
  assert.equal(consolePkg.devDependencies?.['@leaf/desktop'], undefined);
  const service = fs.readFileSync(path.join(REPO_ROOT, 'docs/self-hosting.md'), 'utf8');
  assert.match(service, /^Environment=LEAF_PROCESS_MODEL=inline$/m);
  assert.match(service, /^ExecStart=.*leaf up --mode server --host 127\.0\.0\.1 --port 4318 --data-dir \/var\/lib\/leaf$/m);
  const supervisor = fs.readFileSync(path.join(REPO_ROOT, 'packages/cli/src/supervisor.ts'), 'utf8');
  assert.doesNotMatch(supervisor, /\bLEAF_WORKTREE_DRIVER\b/);
});

function createDistFixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-dist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, 'packages/cli');
  const src = path.join(cli, 'src/index.ts');
  const dist = path.join(cli, 'dist/index.js');
  const bundle = path.join(cli, 'dist/ctx-bundle');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(src, 'export const value = 1;');
  fs.utimesSync(src, 1, 1);
  fs.writeFileSync(path.join(cli, 'src/types.d.ts'), 'export type Value = number;');
  fs.copyFileSync(src, dist);
  fs.writeFileSync(path.join(bundle, 'index.js'), 'export {};');
  fs.writeFileSync(path.join(bundle, '.meta.json'), JSON.stringify(computeCtxBundleSourceFingerprint(root)));
  return { root, src, dist };
}

it('checks compiled modules and bundle contents even when source timestamps are restored', t => {
  const { root, src, dist } = createDistFixture(t);
  assert.equal(verifyReleaseDistFreshness(root).checkedFiles, 1);

  fs.writeFileSync(src, 'export const value = 2;');
  fs.utimesSync(src, 1, 1);
  assert.throws(() => verifyReleaseDistFreshness(root), /SHA-256 mismatch/);
  fs.unlinkSync(dist);
  assert.throws(() => verifyReleaseDistFreshness(root), /Missing 1 compiled JS/);
});

it('normalizes generic relative and deliverables artifact paths without hardcoded legacy workspace prefixes', async () => {
  const mod = await import('../../apps/console/src/core/state/issue-artifacts.ts');
  assert.equal(mod.canonicalizeArtifactPath('./deliverables/I42/report.html?v=2#sec'), 'deliverables/I42/report.html');
  assert.equal(
    mod.isSameArtifactTarget('/home/alice/workspace/deliverables/I42/report.html', 'deliverables/I42/report.html'),
    true,
  );
  assert.equal(
    mod.isSameArtifactTarget('/opt/team/deliverables/I42/report.html', 'local:~/LeafAgent/deliverables/I42/report.html'),
    true,
  );
  assert.equal(
    mod.canonicalizeArtifactPath('/Users/alice/LeafAgent/deliver/summary.md'),
    'local:~/LeafAgent/deliver/summary.md',
  );
  assert.equal(
    mod.normalizeArtifactPath('/custom/archive/report.md'),
    '/custom/archive/report.md',
  );
});

it('checks every Console chunk for component aliases compiled into intrinsic tags', (t) => {
  const { root } = createDistFixture(t);
  const assets = path.join(root, 'apps/console/dist/assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, 'index.js'), 'x.jsx("linearGradient",{});x.jsxs("feMergeNode",{});x.jsx(loadedTrace,{})');
  const lazy = path.join(assets, 'lazy.js');
  fs.writeFileSync(lazy, 'x.jsx("div",{})');
  assert.equal(verifyReleaseDistFreshness(root).checkedFiles, 1);
  for (const tag of ['loaded', 'loadedTrace', 'loadedRefMenu', 'cachedWidget']) {
    for (const call of [`x.jsx("${tag}",{})`, `x.jsxs('${tag}',{})`]) {
      fs.writeFileSync(lazy, call);
      assert.throws(() => verifyReleaseDistFreshness(root), new RegExp(`Unexpected JSX intrinsic <${tag}> in lazy.js`));
    }
  }
});
