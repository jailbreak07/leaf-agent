import assert from 'node:assert/strict';
import { it } from 'node:test';
import { mergeUiPrefs, uiDefaults, uiSnapshot, validUiPrefs } from '../src/ui-prefs.ts';
import { createInvokeHostBridge } from '../src/desktop-contracts/invoke-bridge.ts';

it('keeps boolean notification settings and defaults legacy clients to action-only previews', () => {
  for (const desktopNotify of [true, false]) {
    const { uiPrefs } = uiSnapshot({ uiPrefs: { desktopNotify, theme: 'dark' } });
    const prefs = { ...uiDefaults, ...uiPrefs };
    assert.equal(prefs.desktopNotify, desktopNotify);
    assert.equal(prefs.desktopNotifyLevel, 'action_required');
    assert.equal(prefs.desktopNotifyHidePreview, false);
    assert.equal(prefs.theme, 'dark');
  }
});

it('merges notification edits without re-enabling a disabled client or accepting malformed values', () => {
  const edit = { uiPrefs: { desktopNotifyLevel: 'all', desktopNotifyHidePreview: true } };
  mergeUiPrefs(edit, { uiPrefs: { desktopNotify: false } });
  assert.deepEqual(uiSnapshot(edit).uiPrefs, {
    desktopNotify: false, desktopNotifyLevel: 'all', desktopNotifyHidePreview: true,
  });
  assert.equal(validUiPrefs({ desktopNotifyLevel: 'loud' }), false);
  assert.equal(validUiPrefs({ desktopNotifyHidePreview: 'false' }), false);
  assert.equal(validUiPrefs({ desktopNotify: 'all' }), false);
});

it('sends only the unread count over Tauri and validates the native response', async () => {
  const calls: unknown[] = [];
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push([command, args]);
    return calls.length < 3 ? null : 'invalid';
  };
  const bridge = createInvokeHostBridge({ kind: 'tauri', invoke });
  await bridge.setUnreadCount!(7);
  await bridge.setUnreadCount!(0);
  assert.deepEqual(calls, [
    ['leaf_desktop_set_unread_count', { count: 7 }],
    ['leaf_desktop_set_unread_count', { count: 0 }],
  ]);
  await assert.rejects(bridge.setUnreadCount!(1), { code: 'fail_closed' });
  assert.equal(createInvokeHostBridge({ kind: 'mac_helper', invoke }).setUnreadCount, undefined);
});
