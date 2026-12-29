#!/usr/bin/env node
// Cross-platform TAP gate: ensures pass > 0, fail === 0, cancelled === 0, todo === 0,
// rejects any `# TODO` directive, and rejects any `# SKIP` line not explicitly tagged with
// [CAPABILITY_SKIP] or [PLATFORM_ONLY].

import fs from 'node:fs';

const tapFile = process.argv[2];
if (!tapFile || !fs.existsSync(tapFile)) {
  console.error('::error::Missing TAP output file:', tapFile ?? '(none)');
  process.exit(1);
}

const text = fs.readFileSync(tapFile, 'utf8');
const lastNum = (key) => {
  const matches = [...text.matchAll(new RegExp(`^# ${key} (\\d+)`, 'gm'))];
  const last = matches.at(-1);
  return last ? Number(last[1]) : 0;
};

const pass = lastNum('pass');
const fail = lastNum('fail');
const cancelled = lastNum('cancelled');
const todo = lastNum('todo');

const lines = text.split(/\r?\n/);
const badSkips = lines
  .filter((line) => /^\s*(?:not )?ok \d+ .*# SKIP\b/i.test(line))
  .filter((line) => !/\[(CAPABILITY_SKIP|PLATFORM_ONLY)\]/.test(line));
const badTodos = lines.filter((line) => /^\s*(?:not )?ok \d+ .*# TODO\b/i.test(line));

console.log(
  `TAP gate: pass=${pass}, fail=${fail}, cancelled=${cancelled}, todo=${todo}, unexpectedSkips=${badSkips.length}`,
);

if (pass <= 0 || fail > 0 || cancelled > 0 || todo > 0 || badSkips.length > 0 || badTodos.length > 0) {
  for (const s of badSkips) {
    console.error(`::error::Unexpected SKIP: ${s}`);
  }
  for (const t of badTodos) {
    console.error(`::error::Unexpected TODO: ${t}`);
  }
  if (todo > 0 && badTodos.length === 0) {
    console.error(`::error::Unexpected TODO summary count: todo=${todo}`);
  }
  process.exit(1);
}
