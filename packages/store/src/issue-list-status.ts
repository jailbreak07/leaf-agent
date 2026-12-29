import { sqlPlaceholders } from './db.ts';
import { CLOSED_ISSUE_SQL, normalizeIssueStatus } from './issue-status.ts';

export interface IssueListStatusFilterOptions {
  includeLegacyClosed?: boolean;
  /**
   * Controls handling of unrecognized/empty status tokens:
   * - `'throw'` (CLI strict validation): throws on any invalid token.
   * - `'empty'` (Gateway RO contract): fails closed (`1 = 0`) on any invalid token.
   */
  onUnknown?: 'throw' | 'empty';
}

// Group names must be interpreted before legacy row normalization (open -> todo).
export function issueListStatusFilter(
  raw: string,
  opts: IssueListStatusFilterOptions = {},
): { sql: string; params: string[] } {
  const { includeLegacyClosed = false, onUnknown = 'throw' } = opts;
  const closed = includeLegacyClosed ? LEGACY_CLOSED_SQL : CLOSED_ISSUE_SQL;
  let all = false;
  const groups = new Set<string>();
  const statuses = new Set<string>();
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (token === 'active' || token === 'open') groups.add(`i.status NOT IN ${closed}`);
    else if (token === 'closed') groups.add(`i.status IN ${closed}`);
    else if (token === 'all') all = true;
    else {
      const status = normalizeIssueStatus(token);
      if (!status) {
        if (onUnknown === 'empty') {
          return { sql: '1 = 0', params: [] };
        }
        throw new Error(
          `Unknown --status filter "${part.trim()}". Valid: active|open|closed|all|todo|doing|done|cancelled.`,
        );
      }
      statuses.add(status);
    }
  }
  if (all) return { sql: '', params: [] };
  const params = [...statuses];
  if (params.length) groups.add(`i.status IN (${sqlPlaceholders(params.length)})`);
  return { sql: `(${[...groups].join(' OR ')})`, params };
}

export const LEGACY_CLOSED_SQL = "('done', 'cancelled', 'closed', 'not_planned')";
