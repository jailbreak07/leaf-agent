# Multi-Node Pairing & Remote Execution

**English** · **[简体中文](./multi-node.zh.md)** · [Back to README](./README.en.md) · [Quickstart & Troubleshooting](./quickstart.en.md)

> **UI language note**: The Web Console and Desktop UI currently render in Simplified Chinese (English UI localization is on the roadmap); in-app controls below are written as **中文原词** (*English meaning*).

Connect secondary workstations (macOS, Linux, or Windows) to a single Leaf Agent control plane over LAN or a private mesh VPN (such as Tailscale or WireGuard) to run background tasks and isolated Git worktrees across machines.

---

## 1. How Multi-Node Works

Leaf Agent follows a **`1 physical host = 1 execution node`** model:

```text
Host / Control Plane (Machine A)                     Child Execution Node (Machine B)
┌──────────────────────────────────────┐             ┌──────────────────────────────────────────┐
│ Leaf Gateway (HTTP + /ws/node + CAS) │ ◄── WS(S) ──│ leaf node connect (--mode remote-cas)    │
│ Kernel + SQLite (state.db)           │ ◄── HTTPS ──│ Ed25519 LeafSig (0600 identity file)     │
│ Web Console / Desktop App            │             │ Local CLIs / Local Models                │
└──────────────────────────────────────┘             └──────────────────────────────────────────┘
```

- **Outbound-only child connections**: Child nodes initiate outbound WebSocket (`/ws/node`) and Content-Addressed Storage (CAS) HTTP connections to the Host. You do not need to open inbound ports or SSH access on child machines.
- **Ed25519 `LeafSig` authentication**: A single-use pairing code is exchanged once (`POST /api/nodes/pair/exchange`) to register a locally generated **Ed25519** keypair stored in `<data-dir>/remote-node-identity.json` (`0600` permissions on POSIX; symlinks and hardlinks rejected). The private key never leaves the child machine.
- **Zero-shared-filesystem workspace sync (`remote-cas`)**: Source trees, uncommitted workspace deltas, and `deliverables/<issueId>/` outputs sync automatically over deduplicated SHA-256 CAS blobs—no NFS/SMB mounts required.

---

## 2. Pair a Second Machine in 3 Steps

### Step 1: Enable Authenticated LAN Access on the Host (Machine A)

By default, Leaf binds to `127.0.0.1` only. Before another device can pair, bind the Host to a LAN/VPN-reachable interface with authentication enabled:

- **Option A — Desktop App / Web Console**:
  1. Open **`设置 → 节点与工具 → 多机节点 → 管理`** (*Settings → Nodes & Tools → Multi-Node → Manage*).
  2. Set a LAN access passphrase (**minimum 16 characters**) and click **`开启局域网配对`** (*Enable LAN Pairing*).
  3. Restart Leaf Agent when prompted. Leaf persists `desktop-lan-bind.json` and `desktop-lan-auth-passphrase` in `<data-dir>` and binds the Gateway to `0.0.0.0` with passphrase authentication enforced.
  *(From a terminal on the Host, you can inspect LAN state with `leaf settings lan` or disable LAN exposure with `leaf settings lan off`.)*

- **Option B — Headless Server CLI (`leaf up --mode server`)**:
  ```bash
  export LEAF_AUTH_PASSPHRASE="replace-with-at-least-16-char-passphrase"
  export LEAF_REQUIRE_AUTH=1
  leaf up --mode server --host 0.0.0.0 --port 3140
  ```

---

### Step 2: Generate a Single-Use Pairing Code on the Host (Machine A)

- **In the UI**: Open **`设置 → 节点与工具 → 多机节点 → 管理`** (*Settings → Nodes & Tools → Multi-Node → Manage*) and click **`配对新设备（生成配对码）`** (*Pair New Device / Generate Pairing Code*). The UI automatically selects private RFC1918 LAN addresses (`192.168.x.x`, `10.x.x.x`, `172.16..31.x.x`) or encrypted mesh/CGNAT addresses (`100.64.0.0/10`, e.g., Tailscale)—never `127.0.0.1`—and displays a live expiry countdown.
- **From the CLI**:
  ```bash
  # Auto-discovers the local running Gateway URL and saved LAN passphrase on Machine A:
  leaf node pair-code --label "macbook-pro"

  # Or specify URL, custom TTL (ms), passphrase, or JSON output explicitly:
  leaf node pair-code --url http://192.168.1.20:3140 --label "macbook-pro" --ttl-ms 600000 --json
  ```

---

### Step 3: Prepare Runtimes, Pair, and Connect on the Child Node (Machine B)

> If Machine B only has the Leaf Desktop app installed (no global `leaf` on `PATH`), either pair via **`设置 → 节点与工具 → 多机节点 → 管理 → 作为子节点加入另一台电脑`** (*Settings → Nodes & Tools → Multi-Node → Manage → Join another computer as a worker node*), or alias `leaf` to the bundled runtime inside the app (see [Quickstart §1](./quickstart.en.md#1-choose-your-setup-path)).

1. **Discover and configure supported local runtimes on Machine B**:
   ```bash
   # Write 0600 <data-dir>/node-capabilities.json (CLI/model readiness only; zero secrets stored)
   leaf node scan --write

   # Select and apply the default local runtime policy (syncs with settings.json)
   leaf node setup --apply

   # Verify node runtime readiness (exit code 0 = ready; localNode=stopped cloud=disabled is expected before pairing—no local leaf up needed)
   leaf node doctor
   ```

2. **Exchange the single-use pairing code (`leaf node pair`)**:
   ```bash
   leaf node pair --url http://192.168.1.20:3140 --code "<PAIRING_CODE>" --label "macbook-pro"

   # Or read the code from a 0600 file to keep it out of shell history:
   leaf node pair --url http://192.168.1.20:3140 --code-file ./pair-code.txt --label "macbook-pro"
   ```
   On success, Leaf writes `<data-dir>/remote-node-identity.json` (`0600`) with `nodeId`, `credentialId`, `wsUrl`, and the Ed25519 keypair. `--label` sets a human-friendly device label, while `nodeId` defaults to the child machine's hostname unless you pass `--node-id <id>`.

3. **Connect the execution daemon (`leaf node connect`)**:
   When `<data-dir>/remote-node-identity.json` exists, `leaf node connect` automatically defaults to `--mode remote-cas` and loads `wsUrl` and `nodeId` from the paired identity:
   ```bash
   leaf node connect
   ```

   Useful `leaf node connect` options:
   ```bash
   # Advertise explicit per-runtime concurrency slots and custom capability tags:
   leaf node connect \
     --agent codex:2 \
     --agent claude:2 \
     --capability gpu-cuda \
     --capability docker-builder \
     --drain-ms 15000
   ```
   - **Automatic reconnect & hot capability sync**: `leaf node connect` reconnects automatically with exponential backoff across transient network drops (stopping immediately only on terminal `credential_revoked`), and watches `<data-dir>/node-capabilities.json` to push capability updates within `<2s` without a restart.
   - **Safe coexistence with the Desktop app on Machine B**: If the Leaf Desktop app is also running on Machine B under the same `<data-dir>`, `leaf node connect` acquires a crash-safe SQLite lock (`node-<hash>.cli.lock`) and takes priority cleanly—the Desktop background sidecar yields its WebSocket slot instead of causing reconnect loops.

---

## 3. Dispatching Work to Remote Nodes

### Automatic Rollout Policy (`runtimePolicy.nodeDispatch`)

- On a standalone single-machine install, `runtimePolicy.nodeDispatch.mode` defaults to `"off"` (zero remote routing overhead).
- Enabling LAN pairing or completing a `leaf node pair` exchange automatically sets `runtimePolicy.nodeDispatch.mode` to `"canary"` unless an operator has explicitly configured `runtimePolicy.nodeDispatch.mode` in `policy.json`.
- Inspect or override dispatch policy on the Host via `leaf policy` (**note**: `leaf policy set` requires the local Leaf service—Desktop app or `leaf up`—to be running so `kernel.sock` is reachable; running it offline exits with code `1`):
  ```bash
  leaf policy get --json
  leaf policy set runtimePolicy.nodeDispatch.mode '"canary"'
  ```

### Pinning Tasks by Node ID / Label or Capability Tag

When delegating background workers via `leaf ctx delegate` (or instructing the assistant in chat to delegate onto a paired machine), target a specific node with `--node` or require hardware/OS capabilities with `--cap`. `--node <target>` matches exact `nodeId` first and falls back to an unambiguous paired node `--label` on `main` / `v0.1.7+` (on `v0.1.6`, or when multiple paired nodes share the same label, run `leaf node list` and pass the exact `nodeId`):

```bash
# Pin a worker to a specific paired node (exact nodeId or unique --label) with an isolated Git worktree synced over CAS:
leaf ctx delegate codex "Run cross-platform filesystem tests and commit fixes" \
  --issue I101 --node macbook-pro --worktree

# Route to any connected node advertising required capabilities (repeatable or comma-separated):
leaf ctx delegate claude "Verify CUDA kernel build and benchmark throughput" \
  --issue I102 --cap gpu-cuda,docker-builder
```

---

## 4. Node Administration & Command Reference

### Host Administration Commands

```bash
# List all paired nodes, connection state, platform, and version
leaf node list
leaf node list --json

# Revoke a node's LeafSig credential (disconnects active WSS session & cancels in-flight turns)
leaf node revoke <nodeId> --reason "reprovisioning workstation"
```

### Node Diagnostics & `leaf node doctor` Exit Codes

Unlike top-level `leaf doctor` (`0` / `1` / `2`), `leaf node doctor` returns granular exit codes for automation and service supervisors:

```bash
# Zero paid inference calls by default:
leaf node doctor --json

# Opt-in live inference smoke probe with explicit timeout (ms):
leaf node doctor --verify-inference --timeout-ms 15000 --json
```

| Exit Code | Constant | Meaning & Next Action |
| --- | --- | --- |
| `0` | `OK` | Runtime configured and ready (or `configured_unverified` when `--verify-inference` is omitted) |
| `2` | *(CLI Usage)* | Unknown flag or missing flag argument |
| `10` | `USER_ACTION_REQUIRED` | Default runtime policy not applied yet or `planId` changed — run `leaf node setup --apply` |
| `11` | `NO_SUPPORTED_RUNTIME` | No supported coding CLI or local model endpoint discovered on this machine |
| `12` | `AUTH_OR_CONFIG_REQUIRED` | Runtime binary found, not signed in — sign in with the official CLI and re-run `leaf node setup --apply` |
| `13` | `RUNTIME_UNAVAILABLE` | Configured runtime binary/server is unreachable or `--verify-inference` failed |
| `14` | `VERIFY_TIMEOUT` | `--verify-inference` exceeded `--timeout-ms` |
| `20` | `INTERNAL_ERROR` | Unexpected local policy store or probe failure |

---

## 5. Troubleshooting Multi-Node Issues

- **`signature_mismatch` or `clock_skew` on connect**:  
  `LeafSig` handshake timestamps guard against replay attacks. Ensure NTP / automatic system clock synchronization is enabled on both Host and Child machines.
- **`credential_revoked`**:  
  The Host revoked this node's credential. Mint a new code on the Host (`leaf node pair-code`) and re-run `leaf node pair --url <host-url> --code <new-code>` on the Child; a running `leaf node connect` watches `remote-node-identity.json` or can be restarted cleanly.
- **`Insecure --code-file` / `Insecure --private-key-file` (`mode 0644`)**:  
  Leaf refuses world/group-accessible secret files, symlinks, and hardlinks. Fix permissions with `chmod 600 <file>`.
- **`HTTP 401` when running `leaf node list` or `leaf node pair-code`**:  
  When LAN authentication is active and you run admin commands outside the Host's default `<data-dir>`, pass `--passphrase <secret>` (or export `LEAF_AUTH_PASSPHRASE`) matching the Gateway passphrase.
- **`remote_cas_capability_config_missing` on capability-routed turns**:  
  A task requested `--cap <tag>`, and the target node has no `<data-dir>/node-capabilities.json`. Run `leaf node scan --write` on that child node.
