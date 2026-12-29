import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { BRIDGE_RUNTIME, createArtifactDraftTools, type DraftState } from '../src/index.ts';

function emptyDraft(): DraftState {
  return { text: '', choices: [], quote: null };
}

describe('@leaf/platform artifact draft option text drift and scroll clamping', () => {
  it('excludes drifted v1->v2 option texts from selectedItems while retaining unchanged sibling options', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I301';
    const src = '/api/deliverables/I301/plan-a.html';

    let state = emptyDraft();
    const pickA = tools.toggleChoice(state, src, 'opt-a', '方案 A（预算 5 万）', 'plan');
    state = tools.encodeDraft(key, { text: pickA.draft, choices: pickA.choices, quote: null }).nextState;
    const pickExtra = tools.toggleChoice(state, src, 'extra-1', '保留灰度回滚开关', '');
    state = tools.encodeDraft(key, { text: pickExtra.draft, choices: pickExtra.choices, quote: null }).nextState;

    // Default 2-arg call keeps legacy { id, group? } shape.
    assert.deepEqual(tools.selectedItems(state, src), [
      { id: 'opt-a', group: 'plan' },
      { id: 'extra-1' },
    ]);

    // includeText exposes verbatim choice text for DOM drift verification.
    assert.deepEqual(tools.selectedItems(state, src, { includeText: true }), [
      { id: 'opt-a', group: 'plan', text: '方案 A（预算 5 万）' },
      { id: 'extra-1', text: '保留灰度回滚开关' },
    ]);

    // When v2 changes opt-a's text, optionTexts filters out opt-a while keeping extra-1.
    assert.deepEqual(
      tools.selectedItems(state, src, {
        optionTexts: {
          'opt-a': '方案 A（预算暴涨至 50 万）',
          'extra-1': '  保留灰度回滚开关 \n',
        },
      }),
      [{ id: 'extra-1' }],
    );

    assert.deepEqual(
      tools.selectedItems(state, src, {
        optionTexts: {
          'plan\0opt-a': '方案 A（预算 5 万）',
        },
      }),
      [{ id: 'opt-a', group: 'plan' }, { id: 'extra-1' }],
    );
  });

  it('replaces unedited v1 choice text in-place on first click of drifted v2 option instead of falsely deselecting', () => {
    const tools = createArtifactDraftTools();
    const key = 'leaf:draft:issue:I301';
    const src = '/api/deliverables/I301/plan-a.html';

    let state: DraftState = { text: '开头批注', choices: [], quote: null };
    const v1Radio = tools.toggleChoice(state, src, 'opt-a', '方案 A（预算 5 万）', 'plan');
    state = tools.encodeDraft(key, { text: v1Radio.draft, choices: v1Radio.choices, quote: null }).nextState;
    const v1Check = tools.toggleChoice(state, src, 'chk-1', '保留日志 7 天', '');
    state = tools.encodeDraft(key, { text: `${v1Check.draft}\n\n末尾叮嘱`, choices: v1Check.choices, quote: null }).nextState;

    assert.equal(state.text, '开头批注\n\n方案 A（预算 5 万）\n\n保留日志 7 天\n\n末尾叮嘱');

    // Clicking the drifted v2 radio option with the same itemId replaces v1 text in-place and stays selected.
    const v2Radio = tools.toggleChoice(state, src, 'opt-a', '方案 A（预算暴涨至 50 万）', 'plan');
    assert.equal(v2Radio.status, 'replaced');
    assert.equal(v2Radio.selected, true);
    state = tools.encodeDraft(key, { text: v2Radio.draft, choices: v2Radio.choices, quote: null }).nextState;
    assert.equal(state.text, '开头批注\n\n方案 A（预算暴涨至 50 万）\n\n保留日志 7 天\n\n末尾叮嘱');

    // Clicking a drifted v2 ungrouped checkbox also updates in-place instead of removing.
    const v2Check = tools.toggleChoice(state, src, 'chk-1', '保留日志 30 天', '');
    assert.equal(v2Check.status, 'replaced');
    assert.equal(v2Check.selected, true);
    state = tools.encodeDraft(key, { text: v2Check.draft, choices: v2Check.choices, quote: null }).nextState;
    assert.equal(state.text, '开头批注\n\n方案 A（预算暴涨至 50 万）\n\n保留日志 30 天\n\n末尾叮嘱');

    // Clicking the matching v2 option a second time removes it cleanly.
    const removed = tools.toggleChoice(state, src, 'opt-a', '方案 A（预算暴涨至 50 万）', 'plan');
    assert.equal(removed.status, 'removed');
    assert.equal(removed.selected, false);
    assert.equal(removed.draft, '开头批注\n\n保留日志 30 天\n\n末尾叮嘱');
  });

  it('tracks user-edited radio groups across encodeDraft without false positives on programmatic deselect or clear', () => {
    const tools = vm.runInNewContext(`(${createArtifactDraftTools.toString()})()`, {
      URL,
      URLSearchParams,
    }) as ReturnType<typeof createArtifactDraftTools>;
    const key = 'leaf:draft:issue:I301';
    const src = '/api/deliverables/I301/plan-a.html';

    // 1. User picks opt-a and manually edits its budget -> group is marked edited.
    const picked = tools.toggleChoice(emptyDraft(), src, 'opt-a', '启用边缘缓存（预算 5 万）', 'plan');
    const saved = tools.encodeDraft(key, { text: picked.draft, choices: picked.choices, quote: null }).nextState;
    assert.equal(tools.consumeEditedGroup(key, src, 'plan'), false);

    tools.encodeDraft(key, { ...saved, text: '启用边缘缓存（预算砍到 3 万）' });
    assert.equal(tools.consumeEditedGroup(key, src, 'plan'), true);
    assert.equal(tools.consumeEditedGroup(key, src, 'plan'), false);

    // 2. Programmatic deselection (choices already excludes opt-a) never marks the group edited.
    const picked2 = tools.toggleChoice({ text: '前置说明', choices: [], quote: null }, src, 'opt-a', '启用边缘缓存（预算 5 万）', 'plan');
    const saved2 = tools.encodeDraft(key, { text: picked2.draft, choices: picked2.choices, quote: null }).nextState;
    const deselected = tools.toggleChoice(saved2, src, 'opt-a', '启用边缘缓存（预算 5 万）', 'plan');
    tools.encodeDraft(key, { text: deselected.draft, choices: deselected.choices, quote: null });
    assert.equal(tools.consumeEditedGroup(key, src, 'plan'), false);

    // 3. Pure deletion of the choice block (leaving only pre-existing prefix notes) does not trigger a false edited toast.
    const withNotes = tools.toggleChoice({ text: '甲项目\n\n乙项目', choices: [], quote: null }, src, 'opt-a', '启用边缘缓存（预算 5 万）', 'plan');
    const savedWithNotes = tools.encodeDraft(key, { text: withNotes.draft, choices: withNotes.choices, quote: null }).nextState;
    tools.encodeDraft(key, { ...savedWithNotes, text: '甲项目\n\n乙项目\n\n' });
    assert.equal(tools.consumeEditedGroup(key, src, 'plan', '甲项目\n\n乙项目\n\n'), false);

    // 4. Clearing the draft wipes edited group state.
    tools.encodeDraft(key, { ...saved, text: '启用边缘缓存（预算砍到 3 万）' });
    tools.encodeDraft(key, { text: '   ', choices: [], quote: null });
    assert.equal(tools.consumeEditedGroup(key, src, 'plan'), false);
  });

  it('BRIDGE_RUNTIME prevents highlighting drifted v2 DOM options and clamps restored scrollTop to shorter v2 height', () => {
    const posted: Array<Record<string, unknown>> = [];
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const makeBtn = (item: string, group: string, label: string, dataDraft?: string) => {
      const attrs = new Map<string, string>([
        ['data-item', item],
        ['aria-pressed', 'false'],
      ]);
      if (group) attrs.set('data-group', group);
      if (dataDraft !== undefined) attrs.set('data-draft', dataDraft);
      return {
        nodeType: 1,
        tagName: 'BUTTON',
        textContent: label,
        isConnected: true,
        hasAttribute: (name: string) => attrs.has(name),
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: (name: string, val: string) => { attrs.set(name, val); },
      };
    };

    const btnDrifted = makeBtn('opt-a', 'plan', '方案 A（v2 预算暴涨至 50 万）');
    const btnSame = makeBtn('extra-1', '', '保留回滚开关');
    const btnDataDraftDrifted = makeBtn('card-1', 'cards', '方案卡片一', '采用方案一（预算 80 万）');
    const buttons = [btnDrifted, btnSame, btnDataDraftDrifted];

    let scrollY = 0;
    const docRoot = {
      scrollHeight: 1250,
      clientHeight: 800,
      style: { colorScheme: '', setProperty() {} },
      getAttribute: () => null,
      setAttribute() {},
      removeAttribute() {},
    };
    const win: Record<string, unknown> = {
      innerHeight: 800,
      innerWidth: 640,
      get scrollY() { return scrollY; },
      scrollTo(arg: { top?: number } | number, y?: number) {
        const requested = typeof arg === 'number' ? (y ?? 0) : (arg?.top ?? 0);
        scrollY = Math.max(0, Math.min(requested, docRoot.scrollHeight - docRoot.clientHeight));
      },
      parent: {
        postMessage(msg: Record<string, unknown>) { posted.push(msg); },
      },
      addEventListener(name: string, fn: (ev: unknown) => void) {
        const arr = listeners.get(name) ?? [];
        arr.push(fn);
        listeners.set(name, arr);
      },
    };
    win.window = win;

    const doc = {
      readyState: 'complete',
      documentElement: docRoot,
      body: { scrollHeight: 1250 },
      activeElement: null,
      addEventListener() {},
      querySelectorAll(sel: string) {
        return sel === '[data-item][aria-pressed]' ? buttons : [];
      },
    };

    vm.runInNewContext(BRIDGE_RUNTIME, {
      window: win,
      document: doc,
      navigator: { userActivation: { isActive: false } },
      URL,
      setTimeout,
      clearTimeout,
    });

    const onMsg = listeners.get('message')?.[0];
    assert.ok(onMsg);
    onMsg({
      source: win.parent,
      data: {
        leaf: 'challenge',
        key: 'k-regen',
        cap: 'cap-regen',
        scrollTop: 950,
        draftItems: [
          { id: 'opt-a', group: 'plan', text: '方案 A（v1 预算 5 万）' },
          { id: 'extra-1', text: '保留回滚开关' },
          { id: 'card-1', group: 'cards', text: '采用方案一（预算 8 万）' },
        ],
      },
    });

    // Drifted options must NOT be highlighted; unchanged option stays highlighted.
    assert.equal(btnDrifted.getAttribute('aria-pressed'), 'false');
    assert.equal(btnDataDraftDrifted.getAttribute('aria-pressed'), 'false');
    assert.equal(btnSame.getAttribute('aria-pressed'), 'true');
    const bridge = win.leafBridge as { getDraftItems: () => Array<{ id: string; group?: string }> };
    assert.deepEqual(Array.from(bridge.getDraftItems(), (x) => ({ ...x })), [{ id: 'extra-1' }]);

    // Saved scrollTop=950 exceeds shorter v2 maxTop (1250 - 800 = 450) -> clamped to 450 and synced back.
    assert.equal(scrollY, 450);
    assert.ok(posted.some((m) => m.leaf === 'scroll' && m.top === 450));

    // Subsequent user scroll continues reporting because st.restore was cleanly cleared after clamping.
    scrollY = 210;
    for (const fn of listeners.get('scroll') ?? []) fn({});
    assert.ok(posted.some((m) => m.leaf === 'scroll' && m.top === 210));
  });
});
