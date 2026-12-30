# Console gateway HTTP and WebSocket contract

The Console uses the gateway on its own origin. Start with `GET /healthz` to check
reachability and `GET /api/session` to inspect the session. For initial data use
`GET /api/bootstrap`. The sync endpoint has a corresponding `GET /api/sync/stream`
endpoint for server-sent events.

This index covers all mounted HTTP and WebSocket gateway routes (verified
bidirectionally against `packages/gateway/src/`). Replace each parameter such as
`:id` with a URL-encoded value. For deliverables, encode the entire deliverable
path as one segment and supply its version separately. Use the page's generated
asset URLs to preserve the capability and relative asset path; legacy relative
sibling links under `/api/deliverables/...` redirect automatically on `GET` and
`HEAD`.

See the [gateway handlers](../packages/gateway/src/routes/) for request bodies,
query parameters, permissions and response formats. A listed route may require
authentication, a configured provider or a paired node. In particular, the
[node content store](../packages/gateway/src/routes/nodes.ts) uses signed requests
and a SHA-256 digest in the URL. Keep credentials out of query strings.

## Session, updates and webhooks

| # | Method | Path |
|---:|:---|:---|
| 1 | `GET` | `/healthz` |
| 2 | `GET` | `/api/session` |
| 3 | `POST` | `/api/session` |
| 4 | `DELETE` | `/api/session` |
| 5 | `GET` | `/api/bootstrap` |
| 6 | `GET` | `/api/sync` |
| 7 | `GET` | `/api/sync/stream` |
| 8 | `GET` | `/api/feed` |
| 9 | `POST` | `/api/telemetry/client` |
| 10 | `POST` | `/api/say` |
| 11 | `GET` | `/api/record/:id` |
| 12 | `GET` | `/api/search` |
| 13 | `POST` | `/api/webhooks/:channel` |
| 14 | `DELETE` | `/api/inbox/:id` |
| 15 | `DELETE` | `/api/messages/:id` |

## Issues

| # | Method | Path |
|---:|:---|:---|
| 16 | `GET` | `/api/issues` |
| 17 | `POST` | `/api/issues` |
| 18 | `GET` | `/api/issues/owner-rail` |
| 19 | `GET` | `/api/issues/:id` |
| 20 | `PUT` | `/api/issues/:id` |
| 21 | `PATCH` | `/api/issues/:id` |
| 22 | `DELETE` | `/api/issues/:id` |
| 23 | `GET` | `/api/issues/:id/diff` |
| 24 | `POST` | `/api/issues/:id/diff` |
| 25 | `POST` | `/api/issues/:id/read` |
| 26 | `POST` | `/api/issues/:id/unread` |
| 27 | `POST` | `/api/issues/:id/say` |
| 28 | `POST` | `/api/issues/:id/close` |
| 29 | `POST` | `/api/issues/:id/reopen` |

For an ordinary `POST /api/issues/:id/say` reply, send `seenRequestSeqs` with
the raw `inboxSeq` values from that issue’s `openRequests` when the user presses
Send. Keep this list on retries. Only listed requests still open and delivered
on the issue are answered. An empty list answers none. Omitting the field keeps
the legacy behavior of answering all open requests delivered before the reply
is stored. The read cursor `seenSeq` is independent. Use explicit
`resolveRequests` separately.

## Agents, operations and workspace lifecycle

| # | Method | Path |
|---:|:---|:---|
| 30 | `GET` | `/api/agents` |
| 31 | `GET` | `/api/agents/:actorId` |
| 32 | `PATCH` | `/api/agents/:actorId` |
| 33 | `POST` | `/api/agents/:actorId/interrupt` |
| 34 | `POST` | `/api/agents/:actorId/stop` |
| 35 | `POST` | `/api/actors/:actorId/resume` |
| 36 | `GET` | `/api/agents/:actorId/rounds` |
| 37 | `GET` | `/api/autopilot` |
| 38 | `POST` | `/api/autopilot` |
| 39 | `GET` | `/api/monitor/spend` |
| 40 | `GET` | `/api/diagnostics` |
| 41 | `GET` | `/api/diagnostics/export` |
| 42 | `GET` | `/api/diagnostics/perf` |
| 43 | `GET` | `/api/timers` |
| 44 | `POST` | `/api/timers/:timerId/cancel` |
| 45 | `GET` | `/api/notes` |
| 46 | `POST` | `/api/notes` |
| 47 | `GET` | `/api/notes/:id` |
| 48 | `PUT` | `/api/notes/:id` |
| 49 | `DELETE` | `/api/notes/:id` |
| 50 | `HEAD` | `/api/workspace/export` |
| 51 | `GET` | `/api/workspace/export` |
| 52 | `POST` | `/api/workspace/import` |
| 53 | `POST` | `/api/workspace/reset` |

The notes list requires an owner session and `?systemPin=true`. `POST /api/notes`
creates a pinned note, `PUT /api/notes/:id` updates or re-pins a note, and
`DELETE /api/notes/:id` unpins a note. `GET /api/notes/:id` accepts a note ID for
either a pinned or an ordinary note.

## Setup, settings, runtime pools and desktop updates

| # | Method | Path |
|---:|:---|:---|
| 54 | `GET` | `/api/settings` |
| 55 | `POST` | `/api/settings` |
| 56 | `PUT` | `/api/settings` |
| 57 | `PATCH` | `/api/settings` |
| 58 | `GET` | `/api/settings/provider-keys` |
| 59 | `POST` | `/api/settings/provider-keys` |
| 60 | `PUT` | `/api/settings/provider-keys` |
| 61 | `DELETE` | `/api/settings/provider-keys/:provider` |
| 62 | `POST` | `/api/settings/provider-models` |
| 63 | `GET` | `/api/settings/channels` |
| 64 | `PUT` | `/api/settings/channels/:channel` |
| 65 | `DELETE` | `/api/settings/channels/:channel` |
| 66 | `POST` | `/api/settings/channels/:channel/pairing` |
| 67 | `GET` | `/api/onboarding/status` |
| 68 | `GET` | `/api/onboarding/cli-history` |
| 69 | `POST` | `/api/onboarding/cli-history` |
| 70 | `DELETE` | `/api/onboarding/cli-history` |
| 71 | `POST` | `/api/onboarding/cli-history/import` |
| 72 | `GET` | `/api/onboarding/local-tools` |
| 73 | `GET` | `/api/onboarding/discovery` |
| 74 | `POST` | `/api/onboarding/discovery` |
| 75 | `POST` | `/api/onboarding/verify-provider` |
| 76 | `POST` | `/api/onboarding/cli-models` |
| 77 | `POST` | `/api/onboarding/cli-action` |
| 78 | `GET` | `/api/onboarding/cli-action/:id` |
| 79 | `POST` | `/api/onboarding/cli-action/:id/input` |
| 80 | `POST` | `/api/onboarding/cli-action/:id/cancel` |
| 81 | `GET` | `/api/runtime-pools` |
| 82 | `GET` | `/api/runtime-pools/reauth/:jobId` |
| 83 | `POST` | `/api/runtime-pools/reauth/:jobId/input` |
| 84 | `POST` | `/api/runtime-pools/reauth/:jobId/cancel` |
| 85 | `POST` | `/api/runtime-pools/:nodeId/:slotId/clear-auth` |
| 86 | `POST` | `/api/runtime-pools/:nodeId/:slotId/reauth` |
| 87 | `GET` | `/api/desktop/update-check` |
| 88 | `GET` | `/api/desktop/update-drain` |
| 89 | `PUT` | `/api/desktop/update-drain` |

`GET /api/onboarding/local-tools` returns `codingClis`. Each detected CLI entry
may include `loginCommand`, the exact local terminal command to authenticate
that CLI, such as `codex login` or `claude auth login`. The command is a hint
only. Console HTTP/WS APIs never expose raw third-party CLI credential files to
browser clients or upload them externally; when configured, local runtime
discovery and worker profile isolation only read and stage local CLI auth state
inside `<data-dir>` with `0600` permissions (see [`.github/SECURITY.md`](../.github/SECURITY.md#local-credentials)).

## Files and resources

| # | Method | Path |
|---:|:---|:---|
| 90 | `GET` | `/api/resources` |
| 91 | `POST` | `/api/files` |
| 92 | `GET` | `/api/files/:id` |
| 93 | `HEAD` | `/api/files/:id` |
| 94 | `POST` | `/api/images` |
| 95 | `GET` | `/api/images/:blob` |
| 96 | `GET` | `/api/attachments/:id` |
| 97 | `HEAD` | `/api/attachments/:id` |
| 98 | `GET` | `/api/artifacts` |
| 99 | `GET` | `/api/deliverables/:encodedPath/:version` |
| 100 | `GET` | `/api/deliverables/:encodedPath/:version/page` |
| 101 | `HEAD` | `/api/deliverables/:encodedPath/:version/page` |
| 102 | `GET` | `/api/deliverables/:encodedPath/:version/raw` |
| 103 | `HEAD` | `/api/deliverables/:encodedPath/:version/raw` |
| 104 | `GET` | `/api/deliverables/:encodedPath/:version/page/:cap/:path` |
| 105 | `HEAD` | `/api/deliverables/:encodedPath/:version/page/:cap/:path` |
| 106 | `POST` | `/api/deliverables/:encodedPath/:version/page/reply` |
| 107 | `GET` | `/api/deliverables/:encodedPath/:version/page/state` |
| 108 | `PUT` | `/api/deliverables/:encodedPath/:version/page/state` |
| 109 | `GET` | `/api/work-file` |

## Nodes and remote execution

| # | Method | Path |
|---:|:---|:---|
| 110 | `WS` | `/ws/node` |
| 111 | `GET` | `/api/nodes` |
| 112 | `POST` | `/api/nodes/lan-config` |
| 113 | `POST` | `/api/nodes/pair/start` |
| 114 | `POST` | `/api/nodes/pair/join` |
| 115 | `POST` | `/api/nodes/pair/leave` |
| 116 | `POST` | `/api/nodes/pair/exchange` |
| 117 | `POST` | `/api/nodes/:id/revoke` |
| 118 | `DELETE` | `/api/nodes/:id` |
| 119 | `POST` | `/api/node/cas/missing` |
| 120 | `HEAD` | `/api/node/cas/:sha256` |
| 121 | `GET` | `/api/node/cas/:sha256` |
| 122 | `PUT` | `/api/node/cas/:sha256` |

Execution nodes connect outbound via HTTP WebSocket upgrade on `WS /ws/node`
(authenticated with signed `LeafSig` credentials or configured node tokens).

## Context & Trajectory X-Ray

| # | Method | Path |
|---:|:---|:---|
| 123 | `GET` | `/api/traces/overview` |
| 124 | `GET` | `/api/traces/actors/:id` |
| 125 | `GET` | `/api/traces/turns/:id` |
| 126 | `GET` | `/api/traces/annotations` |
| 127 | `POST` | `/api/traces/annotations` |
| 128 | `DELETE` | `/api/traces/annotations/:id` |
| 129 | `GET` | `/api/traces/export` |
