import { validUiPrefs } from '../../../../platform/src/index.ts';
import type { RouteContext } from '../context.ts';
import { publishSettingsUpdated, publishUiPrefs } from '../sync-and-sse.ts';

export const EDITOR_WRITABLE_SETTING_KEYS = new Set(['uiPrefs', 'theme']);
const VALID_TOP_LEVEL_THEMES = new Set(['system', 'light', 'dark']);

export function validatePreference(
  patch: Record<string, unknown>,
  storageKey: string,
  key: string,
  value: unknown,
): string | undefined {
  if (key === 'uiPrefsUpdatedAt' || key.startsWith('uiPrefs.') ||
      (key === 'uiPrefs' && (storageKey !== 'uiPrefs' || (value != null && !validUiPrefs(value))))) {
    return 'Invalid UI preferences or server-owned timestamp';
  }
  if (key === 'theme') {
    if (storageKey !== 'theme' || (value != null && (typeof value !== 'string' || !VALID_TOP_LEVEL_THEMES.has(value.trim())))) {
      return 'theme must be an unscoped preference ("system", "light", or "dark")';
    }
    if (value === null) patch.theme = undefined;
    else if (typeof value === 'string') patch.theme = value.trim();
  }
  if (key === 'autopilotUntil') {
    return '请通过 /api/autopilot 调整自动推进状态';
  }
}

export function publishSettingsChanges(ctx: RouteContext, patch: Record<string, unknown>, replace: boolean): void {
  if (Object.hasOwn(patch, 'uiPrefs')) publishUiPrefs(ctx);
  const nonUiKeys = Object.keys(patch).filter((k) => k !== 'uiPrefs' && k !== 'uiPrefsUpdatedAt');
  if (replace || nonUiKeys.length > 0) publishSettingsUpdated(ctx, nonUiKeys);
}
