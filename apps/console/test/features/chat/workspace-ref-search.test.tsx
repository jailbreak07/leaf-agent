// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useInlineRefAutocomplete } from '@/data/inline-ref-autocomplete.ts';
import { InlineRefMenu } from '@/ui/feedback/InlineRefMenu.tsx';
import { CommandPalette } from '@/features/settings/CommandPalette.tsx';

describe('workspace references', () => {
  afterEach(() => cleanup());
  it('fits the reference list inside a short viewport even inside a clipped composer', () => {
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(-20, 12, 410, 100));
    vi.stubGlobal('innerWidth', 320);
    vi.stubGlobal('innerHeight', 150);
    try {
      const view = render(<div style={{ overflow: 'hidden' }}><InlineRefMenu
        items={[{ key: 'file', primary: 'file', kind: 'file' }]} activeIndex={0} onSelect={vi.fn()} /></div>);
      const menu = view.getByRole('listbox');
      expect(menu.style.position).toBe('fixed');
      expect([menu.style.left, menu.style.top, menu.style.width]).toEqual(['8px', '8px', '304px']);
      expect(menu.style.maxHeight).toContain('100dvh');
    } finally { measure.mockRestore(); vi.unstubAllGlobals(); }
  });
  it('finds a long workspace path and requests files in Ctrl+K search', async () => {
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      const text = String(url);
      const body = text.includes('/api/search') && text.includes('scope=files')
        ? { hits: [{ kind: 'docs', file_path: '/tmp/workspace/packages/console/src/features/very-long-file-name.ts', file_name: 'very-long-file-name.ts' }] }
        : { items: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const textarea = document.createElement('textarea');
    textarea.value = '@packages/console/src/features/very-long-file-name.ts';
    textarea.selectionStart = textarea.value.length; textarea.selectionEnd = textarea.value.length;
    const ref = { current: textarea };
    const hook = renderHook(() => useInlineRefAutocomplete({ value: textarea.value, onChange: vi.fn(), textareaRef: ref, fetchImpl }));
    act(() => hook.result.current.sync(textarea));
    await waitFor(() => expect(hook.result.current.items.some((item) => item.insertText.includes('very-long-file-name.ts'))).toBe(true));
    expect(hook.result.current.items.find((item) => item.insertText.includes('very-long-file-name.ts'))?.insertText).toContain('`packages/console/src/features/very-long-file-name.ts`');
    render(<CommandPalette open onClose={vi.fn()} query="very-long-file-name" fetchImpl={fetchImpl} />);
    await waitFor(() => expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('scope=issues,messages,inbox,deliverables,files'))).toBe(true));
  });
});
