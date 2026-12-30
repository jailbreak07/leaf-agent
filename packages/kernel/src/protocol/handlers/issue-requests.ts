/** Owner request lifecycle handler facade. */
export {
  parseRequestRefNum,
  allocateNextOwnerRequestNumInTx,
  validateNeedsReplyTargetInTx,
  createOwnerRequestInTx,
  findLatestOpenDeliveredOwnerRequestInTx,
  registerIssueNeedsReplyInTx,
} from './issue-requests/create.ts';
export {
  resolveOwnerRequestsInTx,
  autoResolveOpenOwnerRequestsInTx,
} from './issue-requests/resolve.ts';
export type { ResolvedRequestEntry } from './issue-requests/resolve.ts';
export {
  parseQuotedOwnerRequestSeqs,
  execIssueRequestResolve,
  normalizeInlineResolveBindings,
  execIssueRequestList,
  restoreAnsweredOwnerRequestsForCancelledInboxInTx,
} from './issue-requests/handlers.ts';
