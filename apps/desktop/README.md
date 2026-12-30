# `@leaf/desktop`

The Tauri v2 native desktop shell starts on the static boot page in `boot/index.html` and opens
the shared Console in `apps/console` once the local Gateway and desktop IPC are ready.

> **Looking to just use Leaf Agent (without compiling Rust)?**
> - **Prebuilt Desktop installers (recommended, no Node.js or Rust required)**: Download the latest unsigned installers (`macOS arm64 .dmg`, `Windows x64 -setup.exe`, `Linux x64 .AppImage` / `.deb`) and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest).
> - **Local browser Console from source (Node.js 24+ only, no Rust required)**: Run `npm ci && npm run build && node ./packages/cli/bin/leaf.mjs up` from the repository root.

## Prerequisites for local native builds

Building or running the native Tauri shell (`apps/desktop/src-tauri/` and `crates/leaf-proc/`) requires:

- **Node.js `>= 24.15.0`** and **npm `>= 10.0.0`**
- **Rust** toolchain pinned in the root [`rust-toolchain.toml`](../../rust-toolchain.toml) (crate MSRV `1.85`)
- **Tauri v2 CLI** (`cargo tauri`)
- **OS Tauri v2 dependencies**:
  - **macOS**: Xcode Command Line Tools (`xcode-select --install`)
  - **Windows**: Visual Studio C++ Build Tools (MSVC) and Microsoft Edge WebView2
  - **Linux (Ubuntu / Debian)**: `libwebkit2gtk-4.1-dev`, `build-essential`, `curl`, `wget`, `file`, `libxdo-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libgtk-3-dev`, `patchelf`, `pkg-config`, `desktop-file-utils`, `xdg-utils`, and `squashfs-tools`

## Building and running the native shell locally

Install workspace dependencies once from the repository root (`npm ci`), then stop any standalone `leaf up` stack before launching Tauri:

```bash
# 1. Native development shell (runs `node scripts/prepare-tauri-build.mjs --dev` via beforeDevCommand)
cd apps/desktop
cargo tauri dev

# 2. Local unsigned desktop installer bundle (runs `node scripts/prepare-tauri-build.mjs` via beforeBuildCommand:
#    builds packages + Console, bundles the sidecar, builds crates/leaf-proc, and downloads + SHA-256 verifies Node 24 LTS)
cd apps/desktop
cargo tauri build --no-sign
```

For fast local packaging iterations where you already have Node 24 / `leaf-proc` staged, `prepare-tauri-build.mjs` also accepts `LEAF_SKIP_NODE_BUNDLE=1` and `LEAF_SKIP_LEAF_PROC=1` (or `LEAF_BUNDLED_NODE_BIN` / `LEAF_BUNDLED_LEAF_PROC_BIN` for offline overrides). Restart `cargo tauri dev` to pick up Console rebuilds; use Vite (`npm run dev:console` at repo root) for browser hot reload.

## Runtime layout

- `src-tauri/src/local_runtime.rs` starts one Node process through
  `src/desktop-runtime.mjs`, staged in the runtime's `bin/` directory. The
  main thread runs `leaf up --mode local --process-model inline` for the
  Gateway, Kernel and Runner. Tauri owns restart, PID tracking and shutdown.
- `src/ipc-transport.ts` runs in a worker thread with its own environment.
  It handles local tool discovery, native preferences, remote-node WebSocket
  connections and execution controls used by the tray and global hotkeys.
  Pause, panic and upgrade drain coordinate local and remote work even when
  the Console is closed. The launcher restarts the worker on failure.
- `src-tauri/src/sidecar.rs` authenticates IPC over a Unix socket or Windows
  named pipe. The per-launch token travels through stdin. When an explicit
  external Gateway replaces the local runtime, Tauri launches the IPC host
  on its own.
- `apps/console/src/data/desktop/live-bridge.ts` combines native commands
  with same-origin Gateway requests for onboarding, provider verification,
  import settings and pairing. The native tool scan refreshes the remote
  capability manifest. Console adds saved selections from Gateway settings.

## Tauri commands

`src-tauri/src/lib.rs` registers 19 commands for native execution controls,
tool scans, local runtime recovery, the directory picker, text-file saving,
notifications, window focus and deep links. Keep the handler list, `src-tauri/build.rs`
and `src-tauri/capabilities/default.json` in sync.

## Development checks

Run from the repository root with Node 24 and npm (Rust checks require the Rust toolchain):

```bash
npm ci
npm run build
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop test
npm --prefix apps/console run typecheck
npm --prefix apps/console test

# Rust host & process-envelope checks (optional unless modifying Rust crates)
cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib
cargo test --locked --manifest-path crates/leaf-proc/Cargo.toml
```

`typecheck` (also available as `typecheck:strict`) runs the TypeScript compiler over the desktop sources and
their imports. The desktop test script stages the bundled runtime (`--prepare-only`) before
running the Node test suite.

## Isolated launches

For a manual launch, set `LEAF_DATA_DIR` to a fresh absolute directory (and `LEAF_NO_UPDATE_CHECK=1` to skip GitHub update checks). The
`LEAF_ISOLATED_INSTANCE=1` mode creates a fresh profile under the operating
system temporary directory when no data directory is supplied. Use a separate
profile for every concurrent run.

The isolated profile disables the daily instance lock, upgrade handoff, global
shortcuts and remote-node connection. The local Gateway still binds to its own
loopback port. Inspect `logs/desktop-local-runtime.log` for the child PID,
`kernel.stateDbPath` and `gateway.url` before driving the UI. The bundled `ctx`
client requires an explicit instance route. External tools continue to run as
the current operating-system account.
