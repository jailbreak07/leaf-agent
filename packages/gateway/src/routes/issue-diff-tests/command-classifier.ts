import path from 'node:path';
import {
  compactTargetArg,
  parseShellSegment,
  pickPrimaryTarget,
  sanitizeLabel,
  type ParsedShellSegment,
} from './shell-parser.ts';

export interface ClassifiedShellTestCommand {
  label: string;
  runner: string;
}

const MUTATING_GIT_SUBCMDS = new Set([
  'checkout',
  'switch',
  'reset',
  'rebase',
  'merge',
  'cherry-pick',
  'revert',
  'apply',
  'am',
  'pull',
  'clean',
  'rm',
  'mv',
  'restore',
]);

const MUTATING_STASH_SUBCMDS = new Set(['pop', 'apply', 'drop', 'clear']);

const MUTATING_SHELL_BINS = new Set([
  'rm',
  'mv',
  'cp',
  'mkdir',
  'rmdir',
  'touch',
  'chmod',
  'chown',
  'ln',
  'patch',
  'install',
  'dd',
  'truncate',
]);

const TEST_SCRIPT_NAME_RE =
  /^(?:test|check|verify|typecheck|type-check|lint)(?:[:_-][a-z0-9._-]+)*$/i;

const HELP_OR_LIST_FLAGS = new Set([
  '--help',
  '-h',
  '--version',
  '-v',
  '-V',
  '--listTests',
  '--list-tests',
  '--collect-only',
  '--showConfig',
  '--show-config',
]);

export function classifyShellTestCommand(
  segmentText: string,
  knownRoots: readonly string[] = [],
): ClassifiedShellTestCommand | null {
  return classifyParsedTest(parseShellSegment(segmentText), knownRoots);
}

export function classifyParsedTest(
  { bin, args }: ParsedShellSegment,
  knownRoots: readonly string[],
): ClassifiedShellTestCommand | null {
  if (args.some((a) => HELP_OR_LIST_FLAGS.has(a))) return null;

  // 1. node --test / scripts/run-tests.mjs / scripts/run-ratchets.mjs
  if (bin === 'node' || bin === 'nodejs') {
    if (args.includes('--test')) {
      const rest = args.filter((a) => a !== '--test');
      const target = pickPrimaryTarget(rest);
      const label = target ? `node --test ${target}` : 'node --test';
      return { label: sanitizeLabel(label, knownRoots), runner: 'node-test' };
    }
    const scriptArg = args.find((a) => !a.startsWith('-'));
    if (scriptArg) {
      const scriptBase = path.posix.basename(scriptArg.replace(/\\/g, '/')).toLowerCase();
      if (scriptBase === 'run-tests.mjs' || scriptBase === 'run-tests.ts') {
        const mode = args.includes('--core')
          ? ' --core'
          : args.includes('--harness')
            ? ' --harness'
            : '';
        return { label: sanitizeLabel(`run-tests${mode}`, knownRoots), runner: 'node-test' };
      }
      if (scriptBase === 'run-ratchets.mjs' || scriptBase === 'run-ratchets.ts') {
        return { label: 'check:arch', runner: 'node-test' };
      }
    }
    return null;
  }

  // 2. Direct JS/TS test runners
  if (bin === 'vitest' || bin === 'jest' || bin === 'mocha') {
    if (args.includes('--watch') || args.includes('-w')) return null;
    const filteredArgs = args.filter((a, idx) => !(idx === 0 && a === 'run'));
    const target = pickPrimaryTarget(filteredArgs);
    const label = target ? `${bin} ${target}` : bin;
    return { label: sanitizeLabel(label, knownRoots), runner: bin };
  }

  // 3. TypeScript strict typecheck (`tsc --noEmit` / `tsc -b` / `tsc --build`)
  if (bin === 'tsc') {
    const hasNoEmit = args.includes('--noEmit') || args.includes('--noemit');
    const hasBuild = args.includes('-b') || args.includes('--build');
    if (!hasNoEmit && !hasBuild) return null;
    const projIdx = args.findIndex((a) => a === '-p' || a === '--project');
    const projArg = projIdx >= 0 && args[projIdx + 1] ? compactTargetArg(args[projIdx + 1]!) : '';
    const mode = hasNoEmit ? '--noEmit' : '--build';
    const label = projArg ? `tsc ${mode} ${projArg}` : `tsc ${mode}`;
    return { label: sanitizeLabel(label, knownRoots), runner: 'tsc' };
  }

  // 4. Package manager scripts (npm / pnpm / yarn / bun)
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    let idx = 0;
    let scope = '';
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const flag = args[idx]!;
      if (flag === '--prefix' || flag === '-C' || flag === '--dir' || flag === '--filter' || flag === '-w' || flag === '--workspace') {
        if (args[idx + 1]) scope = compactTargetArg(args[idx + 1]!);
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const sub = args[idx]?.toLowerCase() ?? '';
    if (!sub) return null;
    if (sub === 'test' || sub === 't') {
      const label = scope ? `${bin} test (${scope})` : `${bin} test`;
      return { label: sanitizeLabel(label, knownRoots), runner: bin };
    }
    if (sub === 'run' || sub === 'run-script') {
      const script = args[idx + 1] ?? '';
      if (TEST_SCRIPT_NAME_RE.test(script)) {
        const label = scope ? `${bin} run ${script} (${scope})` : `${bin} run ${script}`;
        return { label: sanitizeLabel(label, knownRoots), runner: bin };
      }
      return null;
    }
    if ((bin === 'pnpm' || bin === 'yarn') && TEST_SCRIPT_NAME_RE.test(sub)) {
      const label = scope ? `${bin} ${sub} (${scope})` : `${bin} ${sub}`;
      return { label: sanitizeLabel(label, knownRoots), runner: bin };
    }
    return null;
  }

  // 5. Python / Go / Rust / Deno / Linters
  if (bin === 'pytest' || bin === 'py.test') {
    const target = pickPrimaryTarget(args);
    return { label: sanitizeLabel(target ? `pytest ${target}` : 'pytest', knownRoots), runner: 'pytest' };
  }
  if (bin === 'python' || bin === 'python3') {
    const mIdx = args.indexOf('-m');
    const mod = mIdx >= 0 ? (args[mIdx + 1]?.toLowerCase() ?? '') : '';
    if (mod === 'pytest' || mod === 'unittest') {
      const target = pickPrimaryTarget(args.slice(mIdx + 2));
      return { label: sanitizeLabel(target ? `${mod} ${target}` : mod, knownRoots), runner: mod };
    }
    return null;
  }
  if (bin === 'go' && (args[0] === 'test' || args[0] === 'vet')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `go ${args[0]} ${target}` : `go ${args[0]}`, knownRoots), runner: 'go' };
  }
  if (bin === 'cargo' && (args[0] === 'test' || args[0] === 'check' || args[0] === 'clippy')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `cargo ${args[0]} ${target}` : `cargo ${args[0]}`, knownRoots), runner: 'cargo' };
  }
  if (bin === 'deno' && (args[0] === 'test' || args[0] === 'check')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `deno ${args[0]} ${target}` : `deno ${args[0]}`, knownRoots), runner: 'deno' };
  }
  if (bin === 'eslint' || bin === 'mypy' || bin === 'pyright') {
    const target = pickPrimaryTarget(args);
    return { label: sanitizeLabel(target ? `${bin} ${target}` : bin, knownRoots), runner: bin };
  }
  if ((bin === 'biome' || bin === 'ruff') && (args[0] === 'check' || args[0] === 'lint')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `${bin} ${args[0]} ${target}` : `${bin} ${args[0]}`, knownRoots), runner: bin };
  }

  return null;
}

export function classifyShellSegmentKind({ bin, args, hasFileWriteRedirect }: ParsedShellSegment):
  | { kind: 'git_commit' }
  | { kind: 'git_rev_parse_head' }
  | { kind: 'mutation' }
  | { kind: 'noop' } {
  if (bin === 'git') {
    let idx = 0;
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const flag = args[idx]!;
      if (flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') {
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const sub = args[idx]?.toLowerCase() ?? '';
    const subArgs = args.slice(idx + 1);
    if (sub === 'commit') return { kind: 'git_commit' };
    if (sub === 'rev-parse' && subArgs.includes('HEAD')) return { kind: 'git_rev_parse_head' };
    if (MUTATING_GIT_SUBCMDS.has(sub)) return { kind: 'mutation' };
    if (sub === 'stash' && subArgs[0] && MUTATING_STASH_SUBCMDS.has(subArgs[0].toLowerCase())) {
      return { kind: 'mutation' };
    }
    return hasFileWriteRedirect ? { kind: 'mutation' } : { kind: 'noop' };
  }

  if (hasFileWriteRedirect) return { kind: 'mutation' };
  if (MUTATING_SHELL_BINS.has(bin)) return { kind: 'mutation' };
  if ((bin === 'sed' || bin === 'perl') && args.some((a) => a === '-i' || a.startsWith('-i'))) {
    return { kind: 'mutation' };
  }
  if (bin === 'tee') {
    const dest = args.find((a) => !a.startsWith('-'));
    if (dest && dest !== '/dev/null' && !dest.startsWith('/tmp/') && !dest.startsWith('/var/tmp/')) {
      return { kind: 'mutation' };
    }
    return { kind: 'noop' };
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') &&
      (args[0] === 'install' || args[0] === 'ci' || args[0] === 'add' || args[0] === 'remove' || args[0] === 'uninstall')) {
    return { kind: 'mutation' };
  }
  return { kind: 'noop' };
}
