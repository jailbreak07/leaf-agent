import type { artifactDraftTools, DraftAnnotation, DraftState, indexAnnotationText } from '../../../platform/src/artifact-bridge.ts';

// These functions are serialized into two different documents. Only the trusted
// host reads the issue draft. The opaque frame gets anchors for this file.
export function connectAnnotationHighlights(indexText: typeof indexAnnotationText) {
  if (!globalThis.CSS?.highlights) return;
  type Anchor = Pick<DraftAnnotation, 'id' | 'quote' | 'beforeText' | 'afterText'>;
  let key = '';
  const ranges = new Map<string, Range>();

  window.addEventListener('message', event => {
    const m = event.data;
    if (event.source !== window.parent || !m || typeof m.key !== 'string') return;
    if (m.leaf === 'challenge' && m.annotationNavigation && !key) key = m.key;
    if (!key || key !== m.key) return;
    if (m.leaf === 'revealAnnotation') {
      const range = ranges.get(m.id);
      if (!range) return;
      range.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
      const rect = range.getClientRects()[0];
      if (rect) window.scrollBy(0, rect.top - (innerHeight - rect.height) / 2);
      return;
    }
    if (m.leaf !== 'challenge' && m.leaf !== 'annotationSync') return;
    const anchors: Anchor[] = m.leaf === 'challenge' ? m.annotationItems : m.items;
    if (!Array.isArray(anchors)) return;
    ranges.clear();
    // The shared bridge runs first and inserts ranges in anchor order. A stale
    // quote can be missing from the document, so never zip a partial result.
    const hits = CSS.highlights?.get('leaf-annotation');
    if (!hits) return;
    const matched = Array.from(hits);
    const index = matched.length === anchors.length ? null : indexText(document.body);
    anchors.slice(0, 128).forEach((anchor, i) => {
      const range = index ? index.find(anchor) : matched[i];
      if (range instanceof Range) ranges.set(anchor.id, range);
    });
  });

  document.addEventListener('click', event => {
    if (!ranges.size || !event.isTrusted || event.defaultPrevented || window.getSelection()?.isCollapsed === false) return;
    if (event.target instanceof Element && event.target.closest('button,a,input,textarea,select,[contenteditable=true]')) return;
    for (const [id, range] of ranges) {
      // A wrapped selection has gaps. Its bounding box would also catch
      // unrelated words on the first and last lines.
      for (const rect of range.getClientRects()) {
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) continue;
        window.parent.postMessage({ leaf: 'selectAnnotation', key, id }, '*');
        return;
      }
    }
  });
}

// Match Console's compileDraftAnnotations and replace_block identity. A prior
// mixed-file pack keeps its other members when one file is reviewed separately.
export function packReportAnnotations(state: DraftState, selected: DraftAnnotation[], tools: typeof artifactDraftTools) {
  const prefix = 'artifact-annotations:';
  const ids = new Set(selected.map(item => item.id));
  const previous = state.choices.findLast(c => !c.group && !c.itemId && c.sourceId.startsWith(prefix)
    && c.sourceId.slice(prefix.length).split(',').some(id => ids.has(id)));
  if (previous) for (const id of previous.sourceId.slice(prefix.length).split(',')) ids.add(id);
  const notes = (state.annotations ?? []).filter(item => ids.has(item.id));
  if (!notes.length) return;
  const title = selected[0]?.title.trim() || '交付物';
  const lines = [new Set(notes.map(item => item.sourceId)).size > 1
    ? `关于本单的 ${notes.length} 条批注：` : `关于「${notes[0].title.trim() || title}」的 ${notes.length} 条批注：`, ''];
  notes.forEach((item, i) => {
    const location = item.kind === 'diff' && item.lineStart !== undefined
      ? `${item.sourceId} L${item.lineStart}${item.lineEnd && item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ''}`
      : item.sourceId;
    lines.push(`### ${i + 1}. ${item.title || title}`, `- 定位：\`${location}\``, `- 原文摘录：> ${item.quote}`);
    if (item.beforeText || item.afterText) lines.push(`- 前后文锚点：${item.beforeText ? `前「${item.beforeText}」` : ''}${item.afterText ? ` 后「${item.afterText}」` : ''}`);
    lines.push(`- 修改意见：${item.comment}`, '');
  });
  const sourceId = prefix + notes.map(item => item.id).join(',');
  const replacingSourceIds = state.choices
    .filter(c => !c.group && !c.itemId && c.sourceId.startsWith(prefix)
      && c.sourceId.slice(prefix.length).split(',').some(id => ids.has(id)))
    .map(c => c.sourceId);
  const compiled = lines.join('\n').trim();
  const merged = tools.replaceDraftBlocks(state, replacingSourceIds, sourceId, compiled);
  if (merged) {
    return {
      ...state,
      text: merged.draft,
      choices: merged.choices,
      pending: undefined,
    };
  }
  const result = tools.toggleChoice(state, previous?.sourceId ?? sourceId, '', compiled);
  result.choices[result.choices.length - 1].sourceId = sourceId;
  return { ...state, text: result.draft, choices: result.choices, pending: undefined };
}

interface AnnotationHost {
  randomId(): string;
  latest(): DraftState | undefined;
  save(state: DraftState): boolean;
  pack(state: DraftState, notes: DraftAnnotation[]): DraftState | undefined;
  reveal(id: string): void;
  reply: HTMLTextAreaElement;
}

export function mountAnnotationRail(host: AnnotationHost) {
  const rail = document.querySelector<HTMLElement>('#annotationRail');
  if (!rail?.isConnected) return;
  const toggle = document.querySelector<HTMLButtonElement>('#annotationToggle')!;
  const heading = document.querySelector<HTMLElement>('#annotationHeading')!;
  const close = document.querySelector<HTMLButtonElement>('#annotationClose')!;
  const pack = document.querySelector<HTMLButtonElement>('#annotationPack')!;
  const list = document.querySelector<HTMLElement>('#annotationList')!;
  const form = document.querySelector<HTMLElement>('#annotationBar')!;
  const excerpt = document.querySelector<HTMLElement>('#annotationExcerpt')!;
  const input = document.querySelector<HTMLTextAreaElement>('#annotationEditor')!;
  const confirm = document.querySelector<HTMLButtonElement>('#annotationConfirm')!;
  const cancel = document.querySelector<HTMLButtonElement>('#annotationCancel')!;
  let notes: DraftAnnotation[] = [], editing: DraftAnnotation | undefined, selected = '';
  const cards = new Map<string, HTMLElement>();

  function open(show: boolean) {
    rail!.hidden = !show;
    toggle.setAttribute('aria-expanded', String(show));
  }
  function focusCard(id: string) {
    if (editing?.id === id) return edit(editing);
    const card = cards.get(id);
    if (!card) return;
    open(true);
    cards.get(selected)?.removeAttribute('aria-current');
    selected = id;
    card.setAttribute('aria-current', 'true');
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'nearest' });
  }
  function edit(note: DraftAnnotation) {
    open(true);
    if (!editing || input.value === editing.comment) {
      editing = note;
      excerpt.textContent = note.quote;
      excerpt.scrollTop = 0;
      input.value = note.comment;
      confirm.textContent = note.comment ? '保存' : '保存批注';
      form.hidden = false;
      render();
    }
    input.focus();
    form.scrollIntoView({ block: 'nearest' });
  }
  function reset() {
    editing = undefined;
    input.value = excerpt.textContent = '';
    form.hidden = true;
  }
  function save() {
    const state = host.latest(), comment = input.value.trim();
    if (!editing || !comment || !state) return;
    const note = { ...editing, comment }, all = state.annotations ?? [];
    const annotations = editing.comment ? all.map(item => item.id === note.id ? note : item) : [...all, note];
    if (!host.save({ ...state, annotations })) return;
    reset();
    render();
    focusCard(note.id);
  }
  function remove(id: string) {
    const state = host.latest();
    if (state) host.save({ ...state, annotations: state.annotations?.filter(item => item.id !== id) });
  }
  function render() {
    const count = notes.length;
    toggle.hidden = !count && !editing;
    if (toggle.hidden) open(false);
    heading.textContent = toggle.textContent = count ? `批注 (${count})` : '批注';
    pack.hidden = !count;
    pack.disabled = !!editing;
    confirm.disabled = !input.value.trim();
    cards.clear();
    list.replaceChildren();
    for (const [i, note] of notes.entries()) {
      if (editing?.id === note.id) continue;
      const card = document.createElement('article');
      card.dataset.annotationId = note.id;
      card.tabIndex = 0;
      if (note.id === selected) card.setAttribute('aria-current', 'true');
      const actions = document.createElement('div');
      actions.className = 'noteActions';
      const number = document.createElement('span');
      number.textContent = String(i + 1);
      const change = document.createElement('button'), del = document.createElement('button');
      change.textContent = '编辑';
      del.textContent = '删除';
      change.disabled = !!editing;
      change.onclick = () => edit(note);
      del.onclick = () => remove(note.id);
      actions.append(number, change, del);
      const quote = document.createElement('div'), comment = document.createElement('div');
      quote.className = 'excerpt';
      quote.textContent = note.quote;
      comment.textContent = note.comment;
      comment.className = 'comment';
      card.append(actions, quote, comment);
      card.onclick = event => {
        if ((event.target as Element).closest('button') || !window.getSelection()?.isCollapsed) return;
        focusCard(note.id);
        host.reveal(note.id);
      };
      card.onkeydown = event => {
        if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          focusCard(note.id);
          host.reveal(note.id);
        }
      };
      cards.set(note.id, card);
      list.append(card);
    }
  }
  toggle.onclick = () => {
    if (!rail.hidden) open(false);
    else if (editing) edit(editing);
    else focusCard(cards.has(selected) ? selected : notes[0]?.id);
  };
  close.onclick = () => { open(false); toggle.focus(); };
  cancel.onclick = () => {
    const id = editing?.id;
    reset();
    render();
    if (id && cards.has(id)) focusCard(id);
    else (toggle.hidden ? host.reply : toggle).focus();
  };
  confirm.onclick = save;
  input.oninput = () => { confirm.disabled = !input.value.trim(); };
  // WebKit sometimes sends the IME confirmation key just after compositionend.
  let composing = false, until = 0;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; until = Date.now() + 120; });
  input.onblur = () => { composing = false; until = 0; };
  input.onkeydown = e => {
    const trailing = Date.now() < until;
    until = 0;
    if (composing || trailing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); cancel.click(); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); save(); }
  };
  pack.onclick = () => {
    const state = host.latest();
    if (!state || editing) return;
    const next = host.pack(state, notes);
    if (!next || !host.save(next)) return;
    if (window.matchMedia('(max-width:1179px)').matches) open(false);
    host.reply.focus();
    const block = next.choices.at(-1);
    if (block) {
      const end = block.start + block.text.length;
      host.reply.setSelectionRange(end, end);
    }
  };
  return {
    edit, focusCard,
    sync(next: DraftAnnotation[]) {
      notes = next;
      if (editing?.comment) {
        const current = notes.find(item => item.id === editing?.id);
        if (current?.comment !== editing.comment) {
          // Keep unsaved writing if another tab edited or removed the same
          // note. A subsequent explicit save must not overwrite that change.
          if (input.value !== editing.comment && input.value.trim() !== current?.comment) {
            editing = { ...editing, id: host.randomId(), comment: '' };
            confirm.textContent = '保存批注';
          } else reset();
        }
      }
      render();
    },
    clear() { reset(); notes = []; render(); },
    dirty() { return !!editing && input.value !== editing.comment; },
  };
}
