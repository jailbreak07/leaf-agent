import type { DatabaseSync } from 'node:sqlite';
import {
  buildLexicalFtsQuery,
  buildMultiTokenLikeWhere,
} from '../../platform/src/index.ts';
import {
  executeQueryIssueList,
  type IssueListFilter,
  type IssueListRow,
} from './queries-issues/list.ts';

export {
  buildRootBacklogState,
  type QueryRootBacklogOptions,
  type RootBacklogState,
} from './queries-issues/backlog.ts';
export {
  type IssueListFilter,
  type IssueListRow,
} from './queries-issues/list.ts';
export {
  queryIssueDetail,
  type IssueDetailReply,
  type IssueDetailResult,
} from './queries-issues/detail.ts';

export function queryIssueList(db: DatabaseSync, filter: IssueListFilter = {}): IssueListRow[] {
  return executeQueryIssueList(db, filter, {
    buildLexicalFtsQuery,
    buildMultiTokenLikeWhere,
  });
}
