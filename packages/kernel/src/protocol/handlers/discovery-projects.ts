import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  currentDiscoverySelection, DISCOVERY_PROJECTS_KEY, DISCOVERY_WINDOW_MS, discoveryCandidates, readDiscoveryProjects, safeParseJson,
} from '../../../../store/src/index.ts';
import type { ClaimedInputRoute } from '../../scheduler/turn-attempts.ts';
import { extractInboxPayloadText, upsertKernelMeta } from '../../store/schema.ts';

function mentionedProjects(text: string, roots: string[]) {
  // Do not match "app" in "app-old", a URL, or an unrelated absolute path.
  const mentions = (name: string) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?<![a-z0-9_./\\\\-])' + escaped + '(?![a-z0-9_./\\\\-])', 'i').test(text);
  };
  return roots.filter(dir => mentions(dir) || mentions(path.basename(dir)));
}

function namedProject(text: string, roots: string[]) {
  const matches = mentionedProjects(text, roots);
  return matches.length === 1 ? matches[0] : undefined;
}

// A mention is enough to identify a numbered inventory line, but not to change
// the working directory. Only the initial choice can be a bare project label.
function requestedProject(text: string, roots: string[], selected?: string) {
  const command = /^(?:请\s*)?(?:切换到|切到|切回|换到|选择?|(?:继续|接着)?(?:推进|做)|继续)\s*/u.exec(text)
    ?? /^(?:please\s+)?(?:switch to|select|continue with|work on)\s+/i.exec(text);
  if ((!command && selected) || /[?？]/u.test(text)) return;
  const target = text.slice(command?.[0].length ?? 0).replace(/[。！!.]$/u, '').trimEnd();
  // Check uniqueness across the request, then require the name to be the
  // entire object of the leading command, before any follow-up task.
  const project = namedProject(target, roots);
  if (!project) return;
  const clause = command ? target.split(/[，,。]/u, 1)[0]!.trimEnd() : target;
  if (clause === '当前项目') return;
  const labels = [clause];
  if (clause.endsWith('项目')) labels.push(clause.slice(0, -2).trimEnd());
  const names = [project.toLowerCase(), path.basename(project).toLowerCase()];
  if (labels.some(label => names.includes(label.replace(/^([`"'])(.*)\1$/u, '$2').toLowerCase()))) return project;
}

// Only the first main-chat answer after the inventory can use its numbers.
// Match the displayed line, never the scan order (several tasks can share a repo).
function numberedProject(db: DatabaseSync, actorId: string, start: number, end: number, number: string, roots: string[]) {
  const reply = db.prepare(`SELECT payload FROM inbox
    WHERE seq > ? AND seq < ? AND sender_id = ? AND target_actor_id = 'user' AND ref_id IS NULL
      AND created_at < (SELECT created_at FROM inbox WHERE seq = ?) + ?
      AND NOT EXISTS (SELECT 1 FROM inbox WHERE seq > ? AND seq < ? AND sender_id = 'user'
        AND target_actor_id = ? AND kind = 'user_message' AND ref_id IS NULL)
    ORDER BY seq DESC LIMIT 1`).get(start, end, actorId, start, DISCOVERY_WINDOW_MS, start, end, actorId);
  if (!reply) return;
  const lines = extractInboxPayloadText(safeParseJson(reply.payload as string)).split(/\r?\n/)
    .filter(line => /^\s*[*#-]*\s*(\d+)[.、)）．]/.exec(line)?.[1] === number);
  if (lines.length !== 1) return;
  // Prefer the exact displayed label over incidental names in the task description.
  const label = /^\s*[*#-]*\s*\d+[.、)）．]\s*\**`([^`]+)`/.exec(lines[0]!)?.[1];
  if (!label) return namedProject(lines[0]!, roots);
  const matches = roots.filter(dir => dir === label || path.basename(dir) === label);
  return matches.length === 1 ? matches[0] : undefined;
}

// Snapshot the project's identity in kernel-owned inventory state. A title can
// disambiguate only among projects the Owner already requested together.
export function bindDiscoveryIssue(db: DatabaseSync, actorId: string, id: string, title: string, now: number) {
  const state = readDiscoveryProjects(db, actorId);
  if (!state) return;
  const project = currentDiscoverySelection(state) ?? namedProject(title, state.turn?.reads ?? []);
  if (!project) return;
  state.issues = { ...state.issues, [id]: project };
  upsertKernelMeta(db, DISCOVERY_PROJECTS_KEY, JSON.stringify(state), now);
}

function parallelProjects(text: string, roots: string[]) {
  if (/[?？]|不要|别再|禁止|不用|\b(?:not|never|don't)\b/i.test(text) ||
      !/同时|分别|并行|分单|分工|一起|推进.+(?:和|与|、)|1[.、].+2[.、]|\bin parallel\b|\bboth\b/i.test(text)) return;
  const matches = mentionedProjects(text, roots);
  if (matches.length < 2) return;
  const names = new Set<string>();
  for (const dir of matches) {
    if (text.includes(dir)) continue;
    const name = path.basename(dir).toLowerCase();
    if (names.has(name)) return;
    names.add(name);
  }
  return matches;
}

// Commit the selection together with the exact Owner claim. Queued, cancelled
// and mid-turn messages must never rebind a running tool or a worker.
export function claimDiscoveryProjects(db: DatabaseSync, actorId: string, routes: ClaimedInputRoute[], now: number) {
  const root = db.prepare("SELECT work_dir FROM actors WHERE id = ? AND kind = 'root'").get(actorId);
  if (typeof root?.work_dir !== 'string' || !root.work_dir) return;
  const workspace = root.work_dir;
  const owner = routes.filter(row => row.main_chat);
  let state = readDiscoveryProjects(db, actorId);
  if (!owner.length && !state?.turn) return;
  const messages = db.prepare(`SELECT seq, ref_id, payload FROM inbox WHERE seq IN (SELECT value FROM json_each(?))
    AND sender_id = 'user' AND kind IN ('user_message','issue_say') ORDER BY seq`).all(JSON.stringify(owner.map(r => r.seq)));
  const previous = JSON.stringify(state);
  if (state) delete state.turn;
  const scopes = new Set<string | null>();
  for (const row of messages) {
    const payload = safeParseJson<Record<string, unknown>>(row.payload as string);
    if (!payload || payload.cc) continue;
    const seq = Number(row.seq);
    const issue = row.ref_id as string | null;
    scopes.add(issue);
    if (!issue && payload.discovery) {
      const scan = discoveryCandidates(payload.discovery, now);
      if (!scan || (state && state.seq >= seq)) continue;
      const prior = state;
      state = { actorId, workspace, id: scan.id, seq, roots: scan.roots };
      // Only issue bindings survive a new inventory, never the main selection or turn grants.
      if (prior?.workspace === workspace && prior.issues) {
        const retained = new Set(scan.roots.filter(dir => prior.roots.includes(dir)));
        const bindings = db.prepare(`SELECT i.id, b.value AS dir FROM json_each(?) b
          JOIN issues i ON i.id = b.key WHERE b.type = 'text'`).all(JSON.stringify(prior.issues));
        for (const { id, dir } of bindings) {
          if (typeof id === 'string' && typeof dir === 'string' && retained.has(dir)) {
            (state.issues ??= {})[id] = dir;
          }
        }
      }
      continue;
    }
    if (!state || state.workspace !== workspace || state.seq >= seq) continue;
    if (typeof payload.text !== 'string') continue;
    const text = payload.text.trim();
    const current = issue ? state.issues?.[issue] : state.selected;
    const number = !issue && /^(?:选|推进|做|继续)?\s*第?([1-9]\d?)\s*(?:项|个)?(?:[，, ]*继续|[，, ]*推进)?[。！!]?$/u.exec(text)?.[1];
    const selected = number ? numberedProject(db, actorId, state.seq, seq, number, state.roots)
      : requestedProject(text, state.roots, current);
    if (selected) {
      if (issue) state.issues = { ...state.issues, [issue]: selected };
      else state.selected = selected;
    }
    const reads = !selected && parallelProjects(text, state.roots);
    if (reads) state.turn = { reads, seq };
  }
  if (!state || state.workspace !== workspace) return;
  // Never choose a single cwd for unrelated threads in one batch.
  const [issue] = scopes;
  if (scopes.size > 1) state.turn = {};
  else if (issue && !state.turn) state.turn = { selected: state.issues?.[issue] };
  const next = JSON.stringify(state);
  if (next !== previous) upsertKernelMeta(db, DISCOVERY_PROJECTS_KEY, next, now);
}
