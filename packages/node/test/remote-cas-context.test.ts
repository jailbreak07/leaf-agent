import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { DEFAULT_MAX_USER_PROFILE_TOKENS } from '../../store/src/index.ts';
import { remoteContextAsync } from '../src/remote-cas-context.ts';

function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

describe('remoteContextAsync <user-profile> and <memory> rendering', () => {
  it('separates <user-profile> before <memory>, enforces scope isolation, strips provenance, omits empty blocks, and caps <= 2,000 tokens', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-cas-profile-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      db.raw.exec(`
        INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
        VALUES ('root', 'root', 'Root', NULL, 'idle', 1),
               ('w-remote', 'worker', 'RemoteWorker', 'root', 'idle', 1);
      `);
      const insertNote = db.raw.prepare(`
        INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
        VALUES (?, 'root', 'system', 'note', ?, 0, 0, ?, ?)
      `);

      // 1. No visible pins -> omit both <user-profile> and <memory> for remote worker.
      const empty = await remoteContextAsync({ actorId: 'w-remote', kind: 'worker' }, db.raw);
      assert.equal(empty.systemPrompt.includes('<user-profile>'), false);
      assert.equal(empty.systemPrompt.includes('<memory>'), false);

      // 2. Root-only profile & root-only rule must NEVER leak to remote worker.
      insertNote.run(
        'note-root-prof',
        'Root private profile.',
        100,
        JSON.stringify({ systemPin: true, scope: 'actor:root', topic: 'user-profile', content: 'Root private profile.' }),
      );
      insertNote.run(
        'note-root-rule',
        'Root private rule.',
        101,
        JSON.stringify({ systemPin: true, scope: 'actor:root', topic: 'PrivateRule', content: 'Root private rule.' }),
      );
      const isolated = await remoteContextAsync({ actorId: 'w-remote', kind: 'worker' }, db.raw);
      assert.equal(isolated.systemPrompt.includes('<user-profile>'), false);
      assert.equal(isolated.systemPrompt.includes('Root private profile.'), false);
      assert.equal(isolated.systemPrompt.includes('Root private rule.'), false);

      // 3. Shared older + newer user-profile + shared memory note -> newest profile only, placed before <memory>,
      // deduplicated from <memory>, provenance lines stripped.
      insertNote.run(
        'note-prof-old',
        'Old profile text.',
        200,
        JSON.stringify({
          systemPin: true,
          scope: JSON.stringify([{ roles: ['root', 'worker'] }]),
          topic: 'User-Profile',
          content: 'Old profile text.',
        }),
      );
      insertNote.run(
        'note-prof-new',
        'Fresh profile text.',
        201,
        JSON.stringify({
          systemPin: true,
          scope: JSON.stringify([{ roles: ['root', 'worker'] }]),
          topic: ' user-profile ',
          content: '# user-profile\nThe Owner evaluates changes on real pages ([[input10]]).\nSources: [[note1]]\n来源：[[input10]]',
        }),
      );
      insertNote.run(
        'note-shared-rule',
        'Keep diffs minimal.',
        202,
        JSON.stringify({
          systemPin: true,
          scope: JSON.stringify([{ roles: ['root', 'worker'] }]),
          topic: 'DiffRule',
          content: 'Keep diffs minimal.\nSources: [[note2]]',
        }),
      );

      const both = await remoteContextAsync({ actorId: 'w-remote', kind: 'worker' }, db.raw);
      const profStart = both.systemPrompt.indexOf('<user-profile>\n');
      const memStart = both.systemPrompt.indexOf('<memory>\n');
      assert.ok(profStart > 0 && memStart > profStart, '<user-profile> must appear before <memory>');
      assert.ok(
        both.systemPrompt.includes('<user-profile>\nThe Owner evaluates changes on real pages.\n</user-profile>'),
      );
      assert.equal(both.systemPrompt.includes('Old profile text.'), false);
      assert.equal(both.systemPrompt.includes('Sources:'), false);
      assert.equal(both.systemPrompt.includes('来源：'), false);
      const memSection = both.systemPrompt.slice(memStart, both.systemPrompt.indexOf('</memory>') + '</memory>'.length);
      assert.equal(memSection.includes('note-prof-new'), false);
      assert.equal(memSection.includes('note-prof-old'), false);
      assert.ok(memSection.includes('- [note-shared-rule] DiffRule: Keep diffs minimal.'));

      // 4. Oversized user-profile is strictly capped to <= 2,000 tokens.
      const huge = Array.from({ length: 180 }, (_, idx) => `第${idx + 1}段：持续追踪上下文边界与真实使用场景🍃。`).join('\n');
      insertNote.run(
        'note-prof-huge',
        'Huge profile',
        300,
        JSON.stringify({
          systemPin: true,
          scope: JSON.stringify([{ roles: ['root', 'worker'] }]),
          topic: 'user-profile',
          content: huge,
        }),
      );
      const capped = await remoteContextAsync({ actorId: 'w-remote', kind: 'worker' }, db.raw);
      const match = capped.systemPrompt.match(/<user-profile>\n[\s\S]*?\n<\/user-profile>/);
      assert.ok(match);
      assert.ok(estimateTokens(match[0]) <= DEFAULT_MAX_USER_PROFILE_TOKENS);
      assert.equal(match[0].isWellFormed(), true);
      assert.ok(match[0].includes('ctx show note-prof-huge'));
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
