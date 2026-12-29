import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { exportWorkspaceMarkdown } from '../src/markdown-export.ts';

describe('workspace Markdown export', () => {
  it('keeps chronological inbox text and stable source anchors', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)`);
      insert.run('root', 'user', 'user_message', JSON.stringify({ text: 'first' }), 10, 10);
      insert.run('user', 'root', 'message', JSON.stringify({ text: 'second' }), 20, 20);
      const markdown = exportWorkspaceMarkdown(db.raw);
      assert.match(markdown, /inbox:user:1/);
      assert.match(markdown, /inbox:root:2/);
      assert.ok(markdown.indexOf('first') < markdown.indexOf('second'));
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
