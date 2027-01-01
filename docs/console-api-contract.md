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
| 28 | `POST` | `/api/issues/:id/lead` |
| 29 | `POST` | `/api/issues/:id/close` |
| 30 | `POST` | `/api/issues/:id/reopen` |

The Owner can bind a session using `POST /api/issues/:id/lead` with `{ "actorId": "worker-id" }` or clear the binding with `{ "actorId": null }`. Issue replies and page replies use the current lead, with a passive coordinator receipt. Set `route` to `root` to address the coordinator for a single reply.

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
| 31 | `GET` | `/api/agents` |
| 32 | `GET` | `/api/agents/:actorId` |
| 33 | `PATCH` | `/api/agents/:actorId` |
| 34 | `POST` | `/api/agents/:actorId/interrupt` |
| 35 | `POST` | `/api/agents/:actorId/stop` |
| 36 | `POST` | `/api/actors/:actorId/resume` |
| 37 | `GET` | `/api/agents/:actorId/rounds` |
| 38 | `GET` | `/api/autopilot` |
| 39 | `POST` | `/api/autopilot` |
| 40 | `GET` | `/api/monitor/spend` |
| 41 | `GET` | `/api/diagnostics` |
| 42 | `GET` | `/api/diagnostics/export` |
| 43 | `GET` | `/api/diagnostics/perf` |
| 44 | `GET` | `/api/timers` |
| 45 | `POST` | `/api/timers/:timerId/cancel` |
| 46 | `GET` | `/api/notes` |
| 47 | `POST` | `/api/notes` |
| 48 | `GET` | `/api/notes/:id` |
| 49 | `PUT` | `/api/notes/:id` |
| 50 | `DELETE` | `/api/notes/:id` |
| 51 | `HEAD` | `/api/workspace/export` |
| 52 | `GET` | `/api/workspace/export` |
| 53 | `POST` | `/api/workspace/import` |
| 54 | `POST` | `/api/workspace/reset` |

The notes list requires an owner session and `?systemPin=true`. `POST /api/notes`
creates a pinned note, `PUT /api/notes/:id` updates or re-pins a note, and
`DELETE /api/notes/:id` unpins a note. `GET /api/notes/:id` accepts a note ID for
either a pinned or an ordinary note.

## Setup, settings, runtime pools and desktop updates

| # | Method | Path |
|---:|:---|:---|
| 55 | `GET` | `/api/settings` |
| 56 | `POST` | `/api/settings` |
| 57 | `PUT` | `/api/settings` |
| 58 | `PATCH` | `/api/settings` |
| 59 | `GET` | `/api/settings/provider-keys` |
| 60 | `POST` | `/api/settings/provider-keys` |
| 61 | `PUT` | `/api/settings/provider-keys` |
| 62 | `DELETE` | `/api/settings/provider-keys/:provider` |
| 63 | `POST` | `/api/settings/provider-models` |
| 64 | `GET` | `/api/settings/channels` |
| 65 | `PUT` | `/api/settings/channels/:channel` |
| 66 | `DELETE` | `/api/settings/channels/:channel` |
| 67 | `POST` | `/api/settings/channels/:channel/pairing` |
| 68 | `GET` | `/api/onboarding/status` |
| 69 | `GET` | `/api/onboarding/cli-history` |
| 70 | `POST` | `/api/onboarding/cli-history` |
| 71 | `DELETE` | `/api/onboarding/cli-history` |
| 72 | `POST` | `/api/onboarding/cli-history/import` |
| 73 | `GET` | `/api/onboarding/local-tools` |
| 74 | `GET` | `/api/onboarding/discovery` |
| 75 | `POST` | `/api/onboarding/discovery` |
| 76 | `POST` | `/api/onboarding/verify-provider` |
| 77 | `POST` | `/api/onboarding/cli-models` |
| 78 | `POST` | `/api/onboarding/cli-action` |
| 79 | `GET` | `/api/onboarding/cli-action/:id` |
| 80 | `POST` | `/api/onboarding/cli-action/:id/input` |
| 81 | `POST` | `/api/onboarding/cli-action/:id/cancel` |
| 82 | `GET` | `/api/runtime-pools` |
| 83 | `GET` | `/api/runtime-pools/reauth/:jobId` |
| 84 | `POST` | `/api/runtime-pools/reauth/:jobId/input` |
| 85 | `POST` | `/api/runtime-pools/reauth/:jobId/cancel` |
| 86 | `POST` | `/api/runtime-pools/:nodeId/:slotId/clear-auth` |
| 87 | `POST` | `/api/runtime-pools/:nodeId/:slotId/reauth` |
| 88 | `GET` | `/api/desktop/update-check` |
| 89 | `GET` | `/api/desktop/update-drain` |
| 90 | `PUT` | `/api/desktop/update-drain` |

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
| 91 | `GET` | `/api/resources` |
| 92 | `POST` | `/api/files` |
| 93 | `GET` | `/api/files/:id` |
| 94 | `HEAD` | `/api/files/:id` |
| 95 | `POST` | `/api/images` |
| 96 | `GET` | `/api/images/:blob` |
| 97 | `GET` | `/api/attachments/:id` |
| 98 | `HEAD` | `/api/attachments/:id` |
| 99 | `GET` | `/api/artifacts` |
| 100 | `GET` | `/api/deliverables/:encodedPath/:version` |
| 101 | `GET` | `/api/deliverables/:encodedPath/:version/page` |
| 102 | `HEAD` | `/api/deliverables/:encodedPath/:version/page` |
| 103 | `GET` | `/api/deliverables/:encodedPath/:version/raw` |
| 104 | `HEAD` | `/api/deliverables/:encodedPath/:version/raw` |
| 105 | `GET` | `/api/deliverables/:encodedPath/:version/page/:cap/:path` |
| 106 | `HEAD` | `/api/deliverables/:encodedPath/:version/page/:cap/:path` |
| 107 | `POST` | `/api/deliverables/:encodedPath/:version/page/reply` |
| 108 | `GET` | `/api/deliverables/:encodedPath/:version/page/state` |
| 109 | `PUT` | `/api/deliverables/:encodedPath/:version/page/state` |
| 110 | `GET` | `/api/work-file` |

## Nodes and remote execution

| # | Method | Path |
|---:|:---|:---|
| 111 | `WS` | `/ws/node` |
| 112 | `GET` | `/api/nodes` |
| 113 | `POST` | `/api/nodes/lan-config` |
| 114 | `POST` | `/api/nodes/pair/start` |
| 115 | `POST` | `/api/nodes/pair/join` |
| 116 | `POST` | `/api/nodes/pair/leave` |
| 117 | `POST` | `/api/nodes/pair/exchange` |
| 118 | `POST` | `/api/nodes/:id/revoke` |
| 119 | `DELETE` | `/api/nodes/:id` |
| 120 | `POST` | `/api/node/cas/missing` |
| 121 | `HEAD` | `/api/node/cas/:sha256` |
| 122 | `GET` | `/api/node/cas/:sha256` |
| 123 | `PUT` | `/api/node/cas/:sha256` |

Execution nodes connect outbound via HTTP WebSocket upgrade on `WS /ws/node`
(authenticated with signed `LeafSig` credentials or configured node tokens).

## Context & Trajectory X-Ray

| # | Method | Path |
|---:|:---|:---|
| 124 | `GET` | `/api/traces/overview` |
| 125 | `GET` | `/api/traces/actors/:id` |
| 126 | `GET` | `/api/traces/turns/:id` |
| 127 | `GET` | `/api/traces/annotations` |
| 128 | `POST` | `/api/traces/annotations` |
| 129 | `DELETE` | `/api/traces/annotations/:id` |
| 130 | `GET` | `/api/traces/export` |

## Report steps

| # | Method | Path |
|---:|:---|:---|
| 131 | `GET` | `/api/turn-steps` |

On every origin the Console requests `GET /api/session` alongside bootstrap.
Its `signedIn` result can open the workbench or login screen before the data arrives.

Bootstrap messages and sync actions (including SSE) carry large completed traces as
`meta.stepSummary`. Issue replies use the same `stepSummary` at the reply level.
The summary contains the report `ref`, visible step `count`, `failedCount` and,
when available, `firstTs`, `lastTs` and the trailing `failedTool`. The existing
`turnId` and `durationMs` remain alongside it. Small traces can still carry `steps` inline.

To expand a report, pass its URL-encoded `ref` and optional `dbEpoch` to
`GET /api/turn-steps`. The response contains `steps` for that delivery only.
For branch rounds, pass the round's `stepsRef` as `ref` together with `actor`
to retrieve the tools listed by the rounds endpoint. Both require read access.
Missing or reclaimed details return 404. Live SSE frames are unchanged.
