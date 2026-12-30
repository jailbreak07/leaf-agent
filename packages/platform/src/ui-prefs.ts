// Wire values, in default-first order. Only these scalars can cross devices.
export const uiPrefValues = {
  sendShortcut: ['enter', 'mod-enter'],
  theme: ['system', 'light', 'dark'],
  skin: ['estuary', 'linen', 'slate', 'iris'],
  fontSize: ['md', 'sm', 'lg'],
  toastNotify: [true, false],
  cmdKShortcut: [true, false],
  desktopNotify: [true, false],
  desktopNotifyLevel: ['action_required', 'all'],
  desktopNotifyHidePreview: [false, true],
  hints: [true, false],
  railCollapsed: [false, true],
} as const;

export type UiPref = keyof typeof uiPrefValues;
export type UiPrefs = { [K in UiPref]: typeof uiPrefValues[K][number] };
export type UiSnapshot = { uiPrefs: Partial<UiPrefs>; uiPrefsUpdatedAt: number };
export const uiPrefKeys = Object.keys(uiPrefValues) as UiPref[];
export const uiDefaults = Object.fromEntries(uiPrefKeys.map(k => [k, uiPrefValues[k][0]])) as UiPrefs;

export function validUiPrefs(value: unknown): value is Partial<UiPrefs> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([k, v]) => Object.hasOwn(uiPrefValues, k) &&
      (uiPrefValues[k as UiPref] as readonly unknown[]).includes(v));
}

export function uiSnapshot({ uiPrefs, uiPrefsUpdatedAt }: Record<string, unknown>): UiSnapshot {
  // Upgrade persisted palettes on read without discarding other preferences or relaxing writes.
  if (uiPrefs && typeof uiPrefs === 'object' && !Array.isArray(uiPrefs) && 'skin' in uiPrefs &&
      typeof uiPrefs.skin === 'string' && /^(leaf|wada|ink|instrument|swiss)$/.test(uiPrefs.skin)) {
    uiPrefs = { ...uiPrefs, skin: uiDefaults.skin };
  }
  return {
    uiPrefs: validUiPrefs(uiPrefs) ? uiPrefs : {},
    uiPrefsUpdatedAt: typeof uiPrefsUpdatedAt === 'number' && Number.isSafeInteger(uiPrefsUpdatedAt) &&
      uiPrefsUpdatedAt >= 0 && uiPrefsUpdatedAt < Number.MAX_SAFE_INTEGER ? uiPrefsUpdatedAt : 0,
  };
}

// Merge at commit time, after asynchronous actor updates. A reset must also reach offline tabs.
export function mergeUiPrefs(patch: Record<string, unknown>, previous: Record<string, unknown>, replace = false) {
  if (!Object.hasOwn(patch, 'uiPrefs') && !(replace && previous.uiPrefs)) return;
  const last = uiSnapshot(previous);
  patch.uiPrefs = { ...(replace || patch.uiPrefs == null ? uiDefaults : last.uiPrefs), ...patch.uiPrefs as Partial<UiPrefs> };
  patch.uiPrefsUpdatedAt = Math.max(Date.now(), last.uiPrefsUpdatedAt + 1);
}
