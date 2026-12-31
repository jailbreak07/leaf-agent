import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  artifactDraftTools,
  createArtifactDraftTools,
  type DraftChoice,
  type DraftState,
} from '../src/index.ts';

function emptyDraft(): DraftState {
  return { text: '', choices: [], quote: null };
}

function assertAllChoicesIntact(state: DraftState): void {
  const ranges: Array<[number, number]> = [];
  for (const c of state.choices) {
    const end = c.start + c.text.length;
    assert.equal(
      state.text.slice(c.start, end),
      c.text,
      `choice ${c.itemId} at ${c.start}..${end} must match slice in ${JSON.stringify(state.text)}`,
    );
    assert.ok(c.start === 0 || state.text[c.start - 1] === '\n', 'choice must start on line boundary');
    assert.ok(end === state.text.length || state.text[end] === '\n', 'choice must end on line boundary');
    for (const [a, b] of ranges) {
      assert.ok(end <= a || c.start >= b, `choices must not overlap: [${c.start},${end}) vs [${a},${b})`);
    }
    ranges.push([c.start, end]);
  }
}

describe('@leaf/platform artifact-draft choice offset relocation', () => {
	it('round-trips text and diff annotations in the existing draft envelope', () => {
		const tools = createArtifactDraftTools();
		const annotation = {
			id: 'note-1', sourceId: 'report.md', title: '报告段落', kind: 'text' as const,
			quote: '缓存命中率需要补充样本范围', beforeText: '实测显示', afterText: '，再看结论', comment: '补充数据来源',
		};
		const diff = {
			id: 'note-2', sourceId: 'src/app.ts', title: '实现差异', kind: 'diff' as const,
			quote: '+ return result;', lineStart: 18, lineEnd: 18, comment: '这里保留错误分支',
		};
		const state = tools.encodeDraft('leaf:draft:page:test', {
			text: '草稿', choices: [], quote: null, annotations: [annotation, diff],
		}).nextState;
		assert.deepEqual(state.annotations, [annotation, diff]);
		assert.deepEqual(tools.decodeDraft('leaf:draft:page:test', tools.encodeDraft('leaf:draft:page:test', state).raw), state);
		assert.equal(tools.decodeDraft('leaf:draft:page:test', tools.encodeDraft('leaf:draft:page:test', {
			...state, annotations: [{ ...annotation, comment: '' }],
		}).raw).annotations?.length ?? 0, 0);
		const secret = ["sk", "-", "abcdefghijklmnopqrst"].join("");
		assert.equal(tools.containsSecret("", { ...state, annotations: [{ ...annotation, quote: secret }] }), true);
	});

  it('relocates single and multiple choices when typing a prefix, preventing card deselection and duplicate append', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';
    const src = '/api/deliverables/I302/plan.html';

    let state = emptyDraft();
    for (const [id, label, group] of [
      ['plan-a', '方案 A：灰度发布', 'decision'],
      ['chk-1', '补齐压测报告', ''],
      ['chk-2', '同步更新值班手册', ''],
    ] as const) {
      const res = tools.toggleChoice(state, src, id, label, group);
      state = tools.encodeDraft(key, { text: res.draft, choices: res.choices, quote: null }).nextState;
    }

    assert.equal(state.text, '方案 A：灰度发布\n\n补齐压测报告\n\n同步更新值班手册');
    assert.deepEqual(tools.selectedItems(state, src), [
      { id: 'plan-a', group: 'decision' },
      { id: 'chk-1' },
      { id: 'chk-2' },
    ]);

    // Simulate real keystroke-by-keystroke prefix typing at index 0: Enter, then CJK chars one by one.
    const prefixSteps = [
      '\n',
      '整\n',
      '整体\n',
      '整体同\n',
      '整体同意，另外：\n\n',
    ];
    for (const prefix of prefixSteps) {
      const { raw, nextState } = tools.encodeDraft(key, {
        ...state,
        text: `${prefix}方案 A：灰度发布\n\n补齐压测报告\n\n同步更新值班手册`,
      });
      state = tools.decodeDraft(key, raw);
      assert.deepEqual(state, nextState);
      assertAllChoicesIntact(state);
      assert.deepEqual(tools.selectedItems(state, src), [
        { id: 'plan-a', group: 'decision' },
        { id: 'chk-1' },
        { id: 'chk-2' },
      ]);
    }

    // Clicking an already-selected checkbox removes it instead of duplicating at the end.
    const removed = tools.toggleChoice(state, src, 'chk-1', '补齐压测报告', '');
    assert.equal(removed.status, 'removed');
    assert.equal(removed.selected, false);
    state = tools.encodeDraft(key, { text: removed.draft, choices: removed.choices, quote: null }).nextState;
    assert.equal(state.text, '整体同意，另外：\n\n方案 A：灰度发布\n\n同步更新值班手册');
    assertAllChoicesIntact(state);

    // Switching radio choice in the same group replaces in-place without clobbering user prefix or trailing checkbox.
    const replaced = tools.toggleChoice(state, src, 'plan-b', '方案 B：全量切换', 'decision');
    assert.equal(replaced.status, 'replaced');
    assert.equal(replaced.selected, true);
    state = tools.encodeDraft(key, { text: replaced.draft, choices: replaced.choices, quote: null }).nextState;
    assert.equal(state.text, '整体同意，另外：\n\n方案 B：全量切换\n\n同步更新值班手册');
    assertAllChoicesIntact(state);
    assert.deepEqual(tools.selectedItems(state, src), [
      { id: 'chk-2' },
      { id: 'plan-b', group: 'decision' },
    ]);
  });

  it('supports stateless encodeDraft and decodeDraft relocation when choices carry stale pre-edit offsets', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';
    const staleChoices: DraftChoice[] = [
      { sourceId: 'a.html', group: 'g1', itemId: 'opt-1', start: 0, text: '第一项结论' },
      { sourceId: 'a.html', group: '', itemId: 'opt-2', start: 7, text: '第二项补充' },
    ];
    const editedText = '前置说明\n\n第一项结论\n中间插一句\n第二项补充\n\n末尾备注';

    const { raw, nextState } = tools.encodeDraft(key, {
      text: editedText,
      choices: staleChoices,
      quote: null,
    });
    assertAllChoicesIntact(nextState);
    assert.deepEqual(
      nextState.choices.map((c) => [c.itemId, c.start]),
      [
        ['opt-1', editedText.indexOf('第一项结论')],
        ['opt-2', editedText.indexOf('第二项补充')],
      ],
    );

    // Also verify decodeDraft heals a raw v1 payload serialized with stale choice offsets.
    const rawWithStaleOffsets = `\0leaf:draft:v1:${JSON.stringify({
      text: editedText,
      choices: staleChoices,
      quote: null,
    })}`;
    const decoded = tools.decodeDraft(key, rawWithStaleOffsets);
    assert.deepEqual(decoded, nextState);
    assert.deepEqual(tools.decodeDraft(key, raw), nextState);
  });

  it('handles multi-block edits: middle insertion, partial prefix deletion, and single-block user edit without dropping sibling blocks', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';
    const src = 'plan.html';

    let state = emptyDraft();
    for (const [id, text, group] of [
      ['a', '选项甲', 'g-a'],
      ['b', '选项乙', 'g-b'],
      ['c', '选项丙', ''],
    ] as const) {
      const res = tools.toggleChoice(state, src, id, text, group);
      state = tools.encodeDraft(key, { text: res.draft, choices: res.choices, quote: null }).nextState;
    }

    // 1. Add prefix, middle note between a & b, and suffix simultaneously.
    state = tools.encodeDraft(key, {
      ...state,
      text: '很长一段开头背景说明文字\n\n选项甲\n\n夹在中间的批注\n\n选项乙\n\n选项丙\n\n结尾叮嘱',
    }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(state.choices.length, 3);

    // 2. Delete part of the prefix and part of the middle note (negative offset delta).
    state = tools.encodeDraft(key, {
      ...state,
      text: '开头说明\n\n选项甲\n中间批注\n选项乙\n\n选项丙\n\n结尾叮嘱',
    }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(state.choices.length, 3);

    // 3. Delete the entire prefix so choices move back to offset 0.
    state = tools.encodeDraft(key, {
      ...state,
      text: '选项甲\n中间批注\n选项乙\n\n选项丙',
    }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(state.choices[0]?.start, 0);
    assert.equal(state.choices.length, 3);

    // 4. User manually edits middle block '选项乙' -> only '选项乙' unbinds; '选项甲' and '选项丙' stay bound!
    state = tools.encodeDraft(key, {
      ...state,
      text: '选项甲\n中间批注\n选项乙（改为下周）\n\n选项丙',
    }).nextState;
    assertAllChoicesIntact(state);
    assert.deepEqual(tools.selectedItems(state, src), [
      { id: 'a', group: 'g-a' },
      { id: 'c' },
    ]);

    // Toggling '选项丙' removes only '选项丙' at its shifted offset.
    const afterRemoveC = tools.toggleChoice(state, src, 'c', '选项丙', '');
    assert.equal(afterRemoveC.status, 'removed');
    assert.equal(afterRemoveC.draft, '选项甲\n中间批注\n选项乙（改为下周）');
  });

  it('preserves distinct source/group ownership for identical choice texts across shifts, including exact-stride collisions', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';

    let state = emptyDraft();
    const r1 = tools.toggleChoice(state, 'doc-1.html', 'ok', '同意', 'approve');
    state = tools.encodeDraft(key, { text: r1.draft, choices: r1.choices, quote: null }).nextState;
    const r2 = tools.toggleChoice(state, 'doc-2.html', 'ok', '同意', 'approve');
    state = tools.encodeDraft(key, { text: r2.draft, choices: r2.choices, quote: null }).nextState;

    assert.equal(state.text, '同意\n\n同意');
    assert.equal(state.choices[0]?.start, 0);
    assert.equal(state.choices[1]?.start, 4);

    // Prepend exactly 4 chars ('批注\n\n', length 4) so doc-1's new offset (4) collides with doc-2's old offset (4)!
    state = tools.encodeDraft(key, {
      ...state,
      text: '批注\n\n同意\n\n同意',
    }).nextState;
    assertAllChoicesIntact(state);
    assert.deepEqual(
      state.choices.map((c) => [c.sourceId, c.start]),
      [
        ['doc-1.html', 4],
        ['doc-2.html', 8],
      ],
    );

    // Also verify stateless encodeDraft with identical choice texts does not swap doc-1 and doc-2.
    const stateless = tools.encodeDraft(key, {
      text: '批注\n\n同意\n\n同意',
      choices: [
        { sourceId: 'doc-1.html', group: 'approve', itemId: 'ok', start: 0, text: '同意' },
        { sourceId: 'doc-2.html', group: 'approve', itemId: 'ok', start: 4, text: '同意' },
      ],
      quote: null,
    }).nextState;
    assert.deepEqual(
      stateless.choices.map((c) => [c.sourceId, c.start]),
      [
        ['doc-1.html', 4],
        ['doc-2.html', 8],
      ],
    );
  });

  it('handles multi-line choice blocks, straddling prefix lines, nested inner lines, and inline prose mentions', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';
    const multiText = '方案 A\n- 预算：10 万\n- 周期：2 周';

    let state = emptyDraft();
    const r1 = tools.toggleChoice(state, 'plan.html', 'multi', multiText, 'decision');
    state = tools.encodeDraft(key, { text: r1.draft, choices: r1.choices, quote: null }).nextState;
    const r2 = tools.toggleChoice(state, 'plan.html', 'sub', '- 周期：2 周', '');
    state = tools.encodeDraft(key, { text: r2.draft, choices: r2.choices, quote: null }).nextState;

    // 1. Prepending a line equal to multiText's first line ('方案 A') must not split the multi-line choice.
    state = tools.encodeDraft(key, {
      ...state,
      text: `方案 A\n\n${multiText}\n\n- 周期：2 周`,
    }).nextState;
    assertAllChoicesIntact(state);
    assert.deepEqual(
      state.choices.map((c) => [c.itemId, c.start]),
      [
        ['multi', 6],
        ['sub', 6 + multiText.length + 2],
      ],
    );

    // 2. Mentioning choice text inline inside a prose sentence must not disqualify the unique whole-line block.
    const single = tools.encodeDraft(key, {
      text: '相比方案 B 和方案 A 的投入，我选：\n\n方案 A',
      choices: [{ sourceId: 'plan.html', group: 'g', itemId: 'a', start: 0, text: '方案 A' }],
      quote: null,
    }).nextState;
    assertAllChoicesIntact(single);
    assert.equal(single.choices.length, 1);
    assert.equal(single.choices[0]?.start, '相比方案 B 和方案 A 的投入，我选：\n\n'.length);
    assert.equal(
      tools.locateUntouchedBlock('相比方案 B 和方案 A 的投入，我选：\n\n方案 A', { start: 0, text: '方案 A' }),
      '相比方案 B 和方案 A 的投入，我选：\n\n'.length,
    );

    // 3. Editing the first line of the multi-line block while also editing the end unbinds 'multi',
    // keeps 'sub' at its own line, and drops 'sub' if 'sub' is deleted (never hijacking multi's leftover inner line).
    const brokenMulti = tools.encodeDraft(key, {
      ...state,
      text: '方案 A\n\n方案 A（微调）\n- 预算：10 万\n- 周期：2 周\n\n- 周期：2 周\n\n收尾备注',
    }).nextState;
    assertAllChoicesIntact(brokenMulti);
    assert.deepEqual(
      brokenMulti.choices.map((c) => [c.itemId, c.start]),
      [['sub', '方案 A\n\n方案 A（微调）\n- 预算：10 万\n- 周期：2 周\n\n'.length]],
    );

    const bothEdited = tools.encodeDraft(key, {
      ...state,
      text: '方案 A\n\n方案 A（微调）\n- 预算：10 万\n- 周期：2 周\n\n收尾备注',
    }).nextState;
    assert.deepEqual(bothEdited.choices, []);
  });

  it('deleting or editing a choice never hijacks an identical handwritten line above or below', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:thread:main';
    const src = 'deliverables/I1/plan.html';

    // Case 1: Handwritten '同意今天上线' above, choice '同意今天上线' appended below.
    const baseNotes = '甲项目\n同意今天上线\n\n乙项目';
    const picked = tools.toggleChoice({ text: baseNotes, choices: [], quote: null }, src, 'yes', '同意今天上线', 'release');
    const initial = tools.encodeDraft(key, { text: picked.draft, choices: picked.choices, quote: null }).nextState;
    assert.equal(initial.choices[0]?.start, 17);

    // 1a. Bulk-delete last line, replace with '等验收', or bulk-delete '乙项目' + choice.
    for (const edited of [`${baseNotes}\n\n`, `${baseNotes}\n\n等验收`, '甲项目\n同意今天上线']) {
      const afterEdit = tools.encodeDraft(key, { ...initial, text: edited }).nextState;
      assert.deepEqual(afterEdit.choices, []);
      const repick = tools.toggleChoice(afterEdit, src, 'no', '暂缓上线', 'release');
      assert.equal(repick.status, 'appended');
      assert.ok(repick.draft.startsWith('甲项目\n同意今天上线'), `must preserve handwritten line in ${JSON.stringify(repick.draft)}`);
    }

    // 1b. Character-by-character Backspace across the 6 characters of '同意今天上线'.
    let cur = initial;
    for (let i = 0; i < 6; i++) {
      cur = tools.encodeDraft(key, { ...cur, text: cur.text.slice(0, -1) }).nextState;
      assert.deepEqual(cur.choices, [], `choice must unbind immediately at backspace step ${i + 1}`);
    }

    // Case 2 (Mirror): Choice '同意今天上线' at top (offset 0), handwritten '同意今天上线' below.
    const topPicked = tools.toggleChoice(emptyDraft(), src, 'yes', '同意今天上线', 'release');
    let topState = tools.encodeDraft(key, { text: topPicked.draft, choices: topPicked.choices, quote: null }).nextState;
    topState = tools.encodeDraft(key, { ...topState, text: '同意今天上线\n\n甲项目\n同意今天上线' }).nextState;
    assert.equal(topState.choices.length, 1);
    assert.equal(topState.choices[0]?.start, 0);

    const afterTopEdit = tools.encodeDraft(key, { ...topState, text: '等验收\n\n甲项目\n同意今天上线' }).nextState;
    assert.deepEqual(afterTopEdit.choices, []);

    // Case 3 (Exact-stride shift with earlier handwritten duplicate):
    // Handwritten '同意' at 7, owned choice '同意' at 11; adding 4 chars on line 0 shifts handwritten copy to 11 and choice to 15.
    let strideState: DraftState = { text: '前缀1234\n同意', choices: [], quote: null };
    const stridePick = tools.toggleChoice(strideState, src, 'ok', '同意', 'g');
    strideState = tools.encodeDraft(key, { text: stridePick.draft, choices: stridePick.choices, quote: null }).nextState;
    assert.equal(strideState.text, '前缀1234\n同意\n\n同意');
    assert.equal(strideState.choices[0]?.start, 11);

    strideState = tools.encodeDraft(key, { ...strideState, text: '前缀1234ABCD\n同意\n\n同意' }).nextState;
    assert.equal(strideState.choices.length, 1);
    assert.equal(strideState.choices[0]?.start, 15);
  });

  it('tracks exact UTF-16 offsets across CJK Extension B, ZWJ emoji, combining marks, and CRLF->LF normalization', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I302';
    const src = 'unicode.html';

    let state = emptyDraft();
    const c1 = tools.toggleChoice(state, src, 'u1', '🚀 方案𠮷：全量发布（Cafe\u0301）', 'decision');
    state = tools.encodeDraft(key, { text: c1.draft, choices: c1.choices, quote: null }).nextState;
    const c2 = tools.toggleChoice(state, src, 'u2', '👨‍👩‍👧‍👦 家庭套餐 · 🇨🇳 节点', '');
    state = tools.encodeDraft(key, { text: c2.draft, choices: c2.choices, quote: null }).nextState;

    // Prepend astral-plane CJK Extension B + multi-codepoint ZWJ emoji + CRLF lines, then normalize CRLF -> LF.
    const crlfDraft = `𠮷野家 👨‍👩‍👧‍👦 评审结论\r\n第二行 🚀🎉\r\n\n${state.text}\n\n尾部补充 🇨🇳`;
    state = tools.encodeDraft(key, { ...state, text: crlfDraft }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(state.choices.length, 2);

    const lfNormalized = crlfDraft.replaceAll('\r\n', '\n');
    state = tools.encodeDraft(key, { ...state, text: lfNormalized }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(state.choices.length, 2);

    // Removing the first choice must cut cleanly without leaving lone UTF-16 surrogates.
    const removed = tools.toggleChoice(state, src, 'u1', '🚀 方案𠮷：全量发布（Cafe\u0301）', 'decision');
    assert.equal(removed.status, 'removed');
    state = tools.encodeDraft(key, { text: removed.draft, choices: removed.choices, quote: null }).nextState;
    assertAllChoicesIntact(state);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(state.text), false);
    assert.equal(state.text, '𠮷野家 👨‍👩‍👧‍👦 评审结论\n第二行 🚀🎉\n\n👨‍👩‍👧‍👦 家庭套餐 · 🇨🇳 节点\n\n尾部补充 🇨🇳');
  });

  it('remains self-contained when createArtifactDraftTools.toString() is evaluated in an isolated VM context', () => {
    const tools = vm.runInNewContext(`(${createArtifactDraftTools.toString()})()`, {
      URL,
      URLSearchParams,
    }) as ReturnType<typeof createArtifactDraftTools>;

    const key = 'leaf:draft:issue:I302';
    const picked = tools.toggleChoice(emptyDraft(), 'card.html', 'item-1', '保留卡片勾选', 'grp');
    const initial = tools.encodeDraft(key, { text: picked.draft, choices: picked.choices, quote: null }).nextState;
    const shifted = tools.encodeDraft(key, { ...initial, text: `前导补字\n\n${initial.text}` });
    const decoded = tools.decodeDraft(key, shifted.raw);
    assert.deepEqual(structuredClone(tools.selectedItems(decoded, 'card.html')), [{ id: 'item-1', group: 'grp' }]);
    assert.equal(decoded.choices[0]?.start, '前导补字\n\n'.length);
  });

  it('preserves existing artifactDraftTools singleton helpers (secret detection, URL normalization, inline edit unbinding)', () => {
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('/api/deliverables/I1/a.html?b=2&t=123&a=1&nonce=abc#sec'),
      '/api/deliverables/I1/a.html?a=1&b=2',
    );
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('/deliverables/I1/a.html#sec'),
      'deliverables/I1/a.html',
    );
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('Master:~/deliverables/report.html?t=1#sec'),
      'Master:~/deliverables/report.html',
    );
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('local:~/deliverables/report.html'),
      'local:~/deliverables/report.html',
    );
    assert.notEqual(
      artifactDraftTools.normalizeArtifactSourceId('Master:~/deliverables/report.html'),
      artifactDraftTools.normalizeArtifactSourceId('local:~/deliverables/report.html'),
    );
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('c:\\work\\deliverables\\report.html?v=2#top'),
      'C:/work/deliverables/report.html',
    );
    assert.equal(
      artifactDraftTools.normalizeArtifactSourceId('D:/work/deliverables/report.html'),
      'D:/work/deliverables/report.html',
    );
    assert.equal(artifactDraftTools.detectAccidentalSecret('普通草稿内容'), null);
    assert.equal(artifactDraftTools.detectAccidentalSecret('AWS key AKIA' + 'IOSFODNN7EXAMPLE'), 'AWS Access Key');

    // Inline modification on the same line as the choice must break line ownership immediately.
    const key = 'leaf:draft:issue:I302';
    const picked = artifactDraftTools.toggleChoice(emptyDraft(), 'a.html', 'x', '方案 A', 'g');
    const base = artifactDraftTools.encodeDraft(key, { text: picked.draft, choices: picked.choices, quote: null }).nextState;
    for (const inlineEdited of ['我选方案 A', '方案 A（补充）', '方案 ']) {
      const next = artifactDraftTools.encodeDraft(key, { ...base, text: inlineEdited }).nextState;
      assert.deepEqual(next.choices, []);
    }
  });
});
