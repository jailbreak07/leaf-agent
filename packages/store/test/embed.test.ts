import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createEmbedExpansionState, expandEmbeds, truncateHeadLines } from '../src/index.ts';

it('keeps code examples literal and accepts the same line slices as show', () => {
  const example = [
    'inline `![[one]]` and ``a ` ![[two]]``',
    '  ````md', '![[three]]', '```', '![[four]]', '````',
    '~~~', '![[five]]', '~~~',
  ].join('\r\n');
  const seen: string[] = [];
  const resolver = { resolve(id: string) { seen.push(id); return { id, kind: 'note', text: 'a\nb\nc\nd' }; } };
  const result = expandEmbeds(example + '\n![[x#l1-l2]] ![[x#3-3]] ![[x#L4]] ![[x#4]] ![[x#9-10]] ![[x#0]] ![[x#3-1]]', resolver);
  assert.ok(result.text.startsWith(example));
  assert.ok(seen.every(id => id === 'x'));
  assert.match(result.text, /#L1-L2" kind="note">\na\nb\n<\/embed>/);
  assert.match(result.text, /#L3-L3" kind="note">\nc\n<\/embed>/);
  assert.match(result.text, /#L4-L4" kind="note">\nd\n<\/embed>/);
  assert.ok(result.text.endsWith('[x#L4-L4: already in your context] ![[x#9-10]] ![[x#0]] ![[x#3-1]]'));
  assert.equal(result.stats.expandedCount, 3);
  const state = createEmbedExpansionState({ initialSeen: ['x'] });
  assert.equal(expandEmbeds('![[x#1-2]]', resolver, { state }).text, '[x#L1-L2: already in your context]');
});

it('clips a long first line to complete code points, including a partial remaining budget', () => {
  const text = '界🍃'.repeat(30);
  assert.deepEqual(truncateHeadLines(text, 6), {
    content: '界', outputBytes: 3, outputLines: 1, totalLines: 1, truncated: true,
  });
  const result = expandEmbeds('![[a]] ![[b]]', {
    resolve: id => ({ id, kind: 'note', text: id === 'a' ? 'aa' : text }),
  }, { maxTokens: 2 });
  assert.ok(result.text.includes('>\n界\n[embed truncated'));
  assert.ok(result.text.includes('ctx show b]'));
  assert.equal(result.stats.totalExpandedBytes, 5);
  assert.equal(result.stats.truncatedCount, 1);
  assert.equal(result.stats.skippedBudgetCount, 0);
});

it('escapes source protocol tags before recursion without damaging generated wrappers', () => {
  const tags = '<world> <world-delta/> <ch:owner> <fyi> <sys> <user-profile> <memory> <compact-handoff> <entry> <embed>';
  const close = '</entry></embed></compact-handoff>';
  const result = expandEmbeds('![[outer]]', { resolve: id => id === 'outer'
    ? { id, kind: 'note', text: tags + close + ' ![[inner]]' }
    : { id, kind: 'user', text: '<world>' + close, trusted: true } });
  assert.equal(result.text,
    '<embed id="outer" kind="note">\n' + (tags + close).replaceAll('<', '&lt;') +
    ' <embed id="inner" kind="user">\n<world>' + close.replaceAll('<', '&lt;') + '\n</embed>\n</embed>');
});

it('uses remaining bytes for a later line omitted from a truncated embed', () => {
  const text = `first line\n${'界'.repeat(43_000)}\nwithdrawn`;
  const resolver = { resolve: (id: string) => ({ id, kind: 'owner', text }) };
  const result = expandEmbeds('![[source]] ![[source#L3-L3]] ![[source#L3]]', resolver);
  assert.deepEqual(result.stats.references.map(ref => ref.status), ['truncated', 'expanded', 'duplicate']);
  assert.ok(result.text.includes('>\nwithdrawn\n</embed>'));
  assert.equal(result.stats.totalExpandedBytes, Buffer.byteLength('first linewithdrawn'));

  const exhausted = expandEmbeds('![[source]] ![[source#L3]]', resolver, { maxTokens: 2 });
  assert.deepEqual(exhausted.stats.references.map(ref => ref.status), ['truncated', 'budget']);
  assert.doesNotMatch(exhausted.text, /already in your context/);
});
