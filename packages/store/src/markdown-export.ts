import type { DatabaseSync } from 'node:sqlite';
import { extractInboxPayloadBody } from './queries.ts';
import { parseJsonObject } from './db.ts';
import { queryIssueDetail } from './queries-issues.ts';

export interface MarkdownExportOptions { issueId?: string | null; }

function formatAt(value: unknown): string {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '未知时间';
  return new Date(ms).toISOString();
}
function fence(text: string): string { return text.replace(/```/g, '``\\`'); }
function anchor(seq: number, sender: string): string { return `inbox:${sender}:${seq}`; }

/** Render existing workspace records as readable Markdown without changing the schema. */
export function exportWorkspaceMarkdown(db: DatabaseSync, options: MarkdownExportOptions = {}): string {
  const issueId = options.issueId?.trim() || null;
  const lines: string[] = ['# Leaf 对话记录', '', `导出时间：${new Date().toISOString()}`, ''];
  if (issueId) {
    const issue = queryIssueDetail(db, issueId, 0);
    if (!issue) throw new Error(`Issue not found: ${issueId}`);
    lines.push(`## ${issue.id} · ${String(issue.title ?? '')}`, '', `状态：${String(issue.status ?? '')}`, '', String(issue.body ?? ''), '');
    const replies = db.prepare(`SELECT seq, sender_id, target_actor_id, kind, payload, created_at FROM inbox WHERE ref_id = ? AND kind IN ('issue_say','issue.approved','issue.rejected','issue.closed') ORDER BY seq ASC`).all(issueId) as Array<Record<string, unknown>>;
    for (const row of replies) {
      const payload = parseJsonObject(typeof row.payload === 'string' ? row.payload : undefined);
      const text = String(payload.text ?? payload.summary ?? payload.note ?? payload.body ?? extractInboxPayloadBody(String(row.payload ?? '')));
      lines.push(`### ${formatAt(row.created_at)} · ${String(row.sender_id ?? '')} · [${anchor(Number(row.seq), String(row.sender_id ?? ''))}]`, '', fence(text), '');
    }
    const deliverables = db.prepare(`SELECT file_path, file_name, title FROM deliverables WHERE source_id = ? ORDER BY file_n ASC`).all(issueId) as Array<Record<string, unknown>>;
    if (deliverables.length > 0) {
      lines.push('### 交付物', '');
      for (const item of deliverables) {
        const filePath = String(item.file_path ?? item.file_name ?? '');
        lines.push(`- [${String(item.title ?? item.file_name ?? filePath)}](${filePath})`);
      }
      lines.push('');
    }
  } else {
    lines.push('## 主对话', '');
    const rows = db.prepare(`SELECT seq, sender_id, target_actor_id, kind, ref_id, payload, created_at FROM inbox WHERE ref_id IS NULL AND kind NOT IN ('alarm','idle_sweep','wait.satisfied','issue.read','issue.request') AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1) ORDER BY seq ASC`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const sender = String(row.sender_id ?? '');
      const body = extractInboxPayloadBody(String(row.payload ?? ''));
      const ref = typeof row.ref_id === 'string' && row.ref_id ? ` · [[${row.ref_id}]]` : '';
      lines.push(`### ${formatAt(row.created_at)} · ${sender}${ref} · [${anchor(Number(row.seq), sender)}]`, '', fence(body), '');
    }
  }
  lines.push('## 记录说明', '', '每条记录保留原始 inbox ID，可用 `ctx show <ID>` 回查逐字原文。', '');
  return lines.join('\n');
}
