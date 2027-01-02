import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { GatewayConfig } from '../config.ts';

export type AuthLevel = 'public' | 'read' | 'user' | 'owner';
export type SessionRole = 'local' | 'owner' | 'editor' | 'anonymous';
export type RevocableSessionRole = 'owner' | 'editor';

export interface PersistedRevokedSessionEntry {
  role: RevocableSessionRole;
  fingerprint: string;
  capBinding: string;
  issuedAtMs: number;
  expiresAtMs: number;
}
export interface PersistedRevocationState {
  entries: PersistedRevokedSessionEntry[];
  watermarks: Partial<Record<RevocableSessionRole, number>>;
}
export interface SessionRevocationStore {
  loadRevocationState(secretId: string, nowMs?: number): PersistedRevocationState;
  upsertRevokedSession(secretId: string, entry: PersistedRevokedSessionEntry): void;
  evictRevokedSessions(secretId: string, role: RevocableSessionRole, fingerprints: readonly string[], revokedBeforeMs: number, nowMs?: number): void;
  pruneExpiredRevocations(secretId: string, nowMs: number, sessionMaxAgeMs: number): void;
}
export interface SessionState {
  signedIn: boolean;
  needSignIn: boolean;
  mode: SessionRole;
  role: SessionRole;
}
export const SESSION_COOKIE = 'leaf_session';
export const HOST_SESSION_COOKIE = '__Host-leaf_session';
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
export const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;
export const SESSION_FUTURE_SKEW_MS = 60_000;
export const DEFAULT_LOGIN_MAX_FAILURES = 10;
export const DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
export const MAX_REVOKED_SESSION_TOKENS = 8192;
export const MAX_LOGIN_RATE_LIMIT_KEYS = 4096;
export const MAX_KNOWN_TOKEN_META = 4096;
export const SESSION_NONCE_RE = /^[0-9a-f]{16,64}$/i;
export interface InspectSessionResult {
  session: SessionState;
  rateLimited: boolean;
  retryAfterSec?: number;
  sessionTokenId?: string;
  sessionIssuedAtMs?: number;
  sessionExpiresAtMs?: number;
}
export function computeSessionCapBinding(sessionSecret: string, sessionTokenId: string): string {
  return crypto.createHmac('sha256', sessionSecret).update(`deliverable-cap-session:${sessionTokenId}`).digest('hex').slice(0, 24);
}
export function computeCredentialCapBinding(sessionSecret: string, role: 'owner' | 'editor', credential: string): string {
  return crypto.createHmac('sha256', sessionSecret).update(`deliverable-cap-cred:${role}:${credential}`).digest('hex').slice(0, 24);
}
export function computeCredentialSessionTokenId(sessionSecret: string, role: 'owner' | 'editor', credential: string): string {
  return `cred:${role}:${computeCredentialCapBinding(sessionSecret, role, credential)}`;
}
export interface GatewayAuthOptions {
  rootActorId?: () => string;
  maxRevokedTokens?: number;
  revocationStore?: SessionRevocationStore | null;
  now?: () => number;
}
export type LoginRateLimitCheck = { allowed: true } | { allowed: false; retryAfterSec: number };
export type AuthRequest = Pick<IncomingMessage, 'headers' | 'socket' | 'url' | 'method'>;
export type RoleRevocationPartition = {
  tokens: Map<string, PersistedRevokedSessionEntry>;
  capBindings: Map<string, number>;
  revokedBeforeMs: number;
};
export type SessionCloseHookRecord = {
  role?: RevocableSessionRole;
  issuedAtMs?: number;
  hooks: Set<() => void>;
};
export type SessionTokenInfo = { role: RevocableSessionRole; issuedAtMs: number; expiresAtMs: number; fingerprint: string };
export type SessionTokenMeta = { role: RevocableSessionRole; issuedAtMs: number };
export type SessionConfig = Pick<GatewayConfig, 'sessionSecret' | 'authPassphrase' | 'editorToken'>;
