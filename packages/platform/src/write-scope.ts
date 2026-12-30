import { createRequire } from 'node:module';
export * from './write-scope/parser.ts';

const requireFromWriteScope = createRequire(import.meta.url);
const evaluatorModulePath = import.meta.url.endsWith('.ts')
  ? './write-scope/evaluator.ts'
  : './write-scope/evaluator.js';
function loadEvaluator(): typeof import('./write-scope/evaluator.ts') {
  return requireFromWriteScope(evaluatorModulePath) as typeof import('./write-scope/evaluator.ts');
}

export function assertWithinWorktreeRoot(worktreeRoot: string, targetPath: string): string {
  return loadEvaluator().assertWithinWorktreeRoot(worktreeRoot, targetPath);
}
export function assertWithinWriteScope(worktreeRoot: string, targetPath: string, writeScope: readonly string[] = ['.'], replacingFile?: string): string {
  return loadEvaluator().assertWithinWriteScope(worktreeRoot, targetPath, writeScope, replacingFile);
}
export function assertWorkDirWithinWriteScope(worktreeRoot: string, workDir: string, writeScope: readonly string[] = ['.']): string {
  return loadEvaluator().assertWorkDirWithinWriteScope(worktreeRoot, workDir, writeScope);
}
export function isWithinWriteScope(worktreeRoot: string, targetPath: string, writeScope: readonly string[] = ['.']): boolean {
  return loadEvaluator().isWithinWriteScope(worktreeRoot, targetPath, writeScope);
}
export function normalizeSubdirWriteScope(writeScope: readonly string[], relSubdir: string, repoRoot: string, subdirPath: string): string[] {
  return loadEvaluator().normalizeSubdirWriteScope(writeScope, relSubdir, repoRoot, subdirPath);
}
export function normalizeWriteScopes(worktreeRoot: string, rawScopes?: readonly string[]): string[] {
  return loadEvaluator().normalizeWriteScopes(worktreeRoot, rawScopes);
}
