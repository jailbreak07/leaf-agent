// Standalone agy PreToolUse entry point. Only the exact run_command matcher invokes it.
// agy treats a nonzero exit as a broken hook and proceeds. Denials must be JSON + exit 0.
import { readFileSync } from 'node:fs';
import { CTX_BODY_EXPANSION_REASON, unsafeCtxBody } from './ctx-body-guard.ts';

function deny(reason: string): void {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }) + '\n');
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const command = input?.toolCall?.args?.CommandLine;
  if (typeof command !== 'string') {
    deny('Leaf could not read run_command CommandLine for the ctx body check.');
  } else if (unsafeCtxBody(command)) {
    deny(CTX_BODY_EXPANSION_REASON);
  }
  // Abstain on safe commands. An explicit "allow" can override normal permission checks.
} catch {
  deny('Leaf could not check run_command input for ctx body expansion.');
}
