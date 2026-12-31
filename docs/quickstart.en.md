# Quickstart & Troubleshooting

**English** · **[简体中文](./quickstart.zh.md)** · [Back to README](./README.en.md) · [Multi-Node Guide](./multi-node.en.md)

> **UI language note**: The Web Console and Desktop UI currently render in Simplified Chinese (English UI localization is on the roadmap); in-app controls below are written as **中文原词** (*English meaning*).

Choose desktop or run the browser console from source. Both let you configure a runtime on first launch.

---

## 1. Choose Your Setup Path

### Path A: Desktop App

Desktop bundles **Node.js 24+** (`>= 24.15.0`) and starts a local service on `127.0.0.1`.

1. **Download & verify SHA-256**:
   Fetch the installer for your OS from [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) (or inspect [`install-skill.en.md`](./install-skill.en.md)) and verify its digest against [`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt):
   - **macOS (Apple Silicon, macOS 13.5+)**: `.dmg`
   - **Windows (x64)**: `-setup.exe`
   - **Linux (x64)**: `.deb` (recommended on Ubuntu/Debian) or `.AppImage`

2. **Complete one-time OS gatekeeping (unsigned builds)**:
   - **macOS**: Drag `Leaf Agent.app` to `/Applications`.
     - If macOS says *"cannot verify developer"*: open **System Settings → Privacy & Security** and click **Open Anyway**.
     - If macOS says *"Leaf Agent is damaged and can't be opened"*: clear quarantine once in Terminal:
       ```bash
       xattr -cr "/Applications/Leaf Agent.app"
       ```
   - **Windows**: On Microsoft Defender SmartScreen, click **More info** → **Run anyway**.
   - **Linux**:
     - `.deb`: `sudo apt install -y ./Leaf-Agent-*.deb` (no FUSE 2 needed).
     - `.AppImage`: install FUSE 2 if missing (`sudo apt install -y libfuse2t64` on Ubuntu 24.04; `sudo apt install -y libfuse2` on Ubuntu 22.04), then run `chmod +x ./Leaf-Agent-*.AppImage && ./Leaf-Agent-*.AppImage`.

3. **Finish the onboarding wizard**:
   Launch **Leaf Agent**. Pick your default workspace folder and bind either your already signed-in local coding CLIs, a local Ollama / LM Studio server, or an API key.

> **Using the CLI Bundled Inside the Desktop App**  
> The Desktop installer does not modify your system `PATH`. To run `leaf` subcommands (`doctor`, `setup`, `status`, `node`, `export`) without installing Node.js globally, invoke the bundled runtime directly:
> - **macOS**:
>   ```bash
>   "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" \
>     "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" doctor
>   ```
> - **Linux (`.deb`)**:
>   ```bash
>   "/usr/lib/Leaf Agent/resources/runtime/node/bin/node" \
>     "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs" doctor
>   ```
> - **Windows (PowerShell, per-user install; use `$env:ProgramFiles` for machine-wide install)**:
>   ```powershell
>   & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" `
>     "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" doctor
>   ```
>   (Append `--json` for machine-readable output in scripts or automation.)

---

### Path B: Terminal CLI (Build and Run from Source, Node.js 24+)

Building and running the browser console from source requires Git, **Node.js `>= 24.15.0`** and **npm `>= 10.0.0`** (`node -v`). Do not use outdated distro packages (`apt install nodejs` on older LTS distros); install Node 24+ from [nodejs.org](https://nodejs.org/), `fnm`, `nvm`, Homebrew, or `winget install OpenJS.NodeJS.LTS`.

#### Clone, Build, and Launch from Source

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

Open the printed URL (default `http://127.0.0.1:3140`) to choose a workspace and runtime. Append `--port 8080` to `up` for a custom port.

> **`leaf` command & npm release status**: `leaf-agent` is not published on `registry.npmjs.org` yet. Run commands directly via `node ./packages/cli/bin/leaf.mjs <subcommand>` from the cloned repository, or run `npm link` once in the repository root to add `leaf` to your `PATH` (used as shorthand in the examples below). If you prefer not to install Node.js 24+, download the bundled Desktop installer in **Path A** above ([GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest)).

#### Optional terminal setup

Before launch, pick one setup method and run `leaf doctor` afterwards. When auto selects a CLI it enables all detected signed-in CLIs.

- **Bind all signed-in local CLIs (`claude`, `codex`, `agy`, `opencode`, `devin`, `kimi`, `pi`)**:
  ```bash
  node ./packages/cli/bin/leaf.mjs setup --runtime auto
  node ./packages/cli/bin/leaf.mjs doctor
  ```
- **Bind a single CLI**:
  ```bash
  leaf setup --runtime codex --workspace /path/to/project
  ```
- **Bind an API key (`openai | anthropic | gemini | custom`)**:
  Plaintext `--api-key` on the command line is rejected (exit code `2`) so secrets never leak into shell history or `ps`. Pipe via stdin into `0600` `<data-dir>/provider-keys.json`, or reference an environment variable name:
  ```bash
  # Note: if you installed with `--omit=optional`, pure API mode requires both `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent`
  printf '%s' "$OPENAI_API_KEY" | leaf setup --runtime api --provider openai --model gpt-5 --api-key-stdin
  ```

  ```bash
  # Or store only the env var reference (zero key bytes written to disk; export the variable first):
  export ANTHROPIC_API_KEY='<your-api-key>'
  leaf setup --runtime api --provider anthropic --model claude-sonnet-4-5 --api-key-env ANTHROPIC_API_KEY
  ```

  ```bash
  # Custom OpenAI/Anthropic-compatible endpoint (--base-url and --model are both required; export CUSTOM_KEY first):
  export CUSTOM_KEY='<your-api-key>'
  leaf setup --runtime api --provider custom \
    --base-url https://api.example.com/v1 --model my-model-id --api-mode chat --api-key-env CUSTOM_KEY
  # Or pipe the key into `0600` `<data-dir>/provider-keys.json` via stdin:
  # printf '%s' "$CUSTOM_KEY" | leaf setup --runtime api --provider custom \
  #   --base-url https://api.example.com/v1 --model my-model-id --api-mode chat --api-key-stdin
  ```
  All commands print a human-readable summary by default; append `--json` for scripts or CI.
- **Optional: Hand off recent unfinished work from local CLIs**:
  `scan-work` performs an explicit read-only scan of your own recent prompts across local CLIs and active Git branches (this scan does not read OAuth tokens, `.env`, or SSH keys):
  ```bash
  leaf setup scan-work --days 14 --max-bytes 32768
  ```
- **Optional: Read-only preview and import of local Claude Code / Codex project history (`import-history`)**:
  Without `--apply`, `import-history` runs a read-only preview; pass `--apply --project <dir>` to import selected project sessions into the running local Gateway (or `--clear` to remove imported history):
  ```bash
  # Read-only preview (writes nothing):
  leaf setup import-history --json

  # Import selected project history (repeatable --project; optional --source claude|codex):
  leaf setup import-history --apply --project /path/to/project
  ```

---

## 2. Ports, Data Directories & Logs Reference

| Item | Desktop App | Terminal CLI (`node ./packages/cli/bin/leaf.mjs up` / `leaf up`) |
| --- | --- | --- |
| **Default bind host** | `127.0.0.1` (`0.0.0.0` only when LAN pairing + passphrase is enabled) | `127.0.0.1` in `local` mode (`0.0.0.0` in `--mode server`) |
| **Default port behavior** | Reuses last saved port; otherwise probes `17820..17829`, then falls back to OS ephemeral (`0`). **Does not bind `:3140`.** | Binds `3140` first; in single-process `local` (`inline`) mode without an explicit `--port` / `LEAF_GATEWAY_PORT`, probes `3140..3150` (falling back to `3141..3150` if `3140` is occupied), then OS ephemeral (`0`) (`--mode server` / `--process-model multi` binds the configured port strictly). |
| **macOS `<data-dir>`** | `~/.leaf` by default (`$XDG_DATA_HOME/leaf` if `XDG_DATA_HOME` is absolute and either `$XDG_DATA_HOME/leaf` already exists or `~/.leaf` does not yet exist) | Same |
| **Linux `<data-dir>`** | `$XDG_DATA_HOME/leaf` (if `XDG_DATA_HOME` is absolute), else `~/.leaf` | Same |
| **Windows `<data-dir>`** | `%LOCALAPPDATA%\leaf` | `%LOCALAPPDATA%\leaf` |
| **Key files in `<data-dir>`** | `state.db`, `traces/`, `settings.json`, `policy.json`, `provider-keys.json` (`0600`), `logs/desktop-local-runtime.log` | `state.db`, `traces/`, `settings.json`, `policy.json`, `provider-keys.json` (`0600`) |

> **Instance Isolation Tip**: Passing `--data-dir <dir>` to `leaf up`, `leaf doctor`, or `leaf setup` automatically scrubs ambient `LEAF_*` socket/DB/settings environment variables so isolated instances never cross-contaminate your main `~/.leaf` workspace.

---

## 3. Troubleshooting

### A. Proxy & Network Connectivity

Node 24's built-in `fetch` ignores standard proxy environment variables unless an explicit dispatcher is installed. Leaf automatically reads your proxy environment at startup (and after login-shell hydration in the Desktop app) and configures `undici`'s proxy dispatcher.

1. **Proxy variable precedence and `ALL_PROXY` fallback**
   - **How it works**: Leaf's in-process `fetch` proxy dispatcher checks scheme-specific `HTTPS_PROXY` / `HTTP_PROXY` first (including lowercase `https_proxy` / `http_proxy`; lowercase takes precedence on POSIX), and falls back to `ALL_PROXY` / `all_proxy` for both `http:` and `https:` requests when the scheme-specific variable is unset (supports `http://`, `https://`, `socks://`, and `socks5://`).
   - **Troubleshooting**: If `ALL_PROXY` is set and an external child CLI still times out (some third-party CLIs only honor explicit `HTTPS_PROXY` / `HTTP_PROXY`), export both scheme-specific variables explicitly and retry:
     ```bash
     export HTTPS_PROXY="http://127.0.0.1:7890"
     export HTTP_PROXY="http://127.0.0.1:7890"
     leaf doctor --timeout-ms 15000
     ```

2. **Desktop app misses proxy or `PATH` set only in an interactive terminal tab**
   - **Symptom**: `leaf doctor` succeeds in Terminal, whereas launching **Leaf Agent** from Finder / Dock / Start Menu cannot find `claude` / `codex` or times out reaching model APIs.
   - **Cause**: OS GUI launchers do not inherit variables exported ad-hoc inside an open terminal window. On launch, the Desktop sidecar runs a background login-shell probe (`zsh`, `bash`, `fish`, `nu`, PowerShell `$PROFILE`, or Windows Registry `Path`) and hot-reloads `PATH` and proxy settings.
   - **Fix**: Place `PATH` and `HTTPS_PROXY` / `HTTP_PROXY` exports in your login shell profile (`~/.zprofile` or `~/.zshrc` on macOS/Linux; User Environment Variables on Windows), then restart the Desktop app. Check `<data-dir>/logs/desktop-local-runtime.log` for `[leaf-desktop-sidecar] Background shell env recovery applied`.

3. **Local Gateway / Ollama / LM Studio breaking under global proxies**
   - **How Leaf handles it**: Leaf automatically merges `127.0.0.1,localhost,::1` into `NO_PROXY` / `no_proxy` whenever a proxy is active, preventing local Gateway health checks, Ollama (`127.0.0.1:11434`), and LM Studio (`127.0.0.1:1234`) traffic from routing through an external proxy. If you use a system-wide TUN/transparent proxy, ensure loopback traffic bypasses the tunnel.

---

### B. CLI Login & `leaf doctor` Readiness States

Run `leaf doctor` to inspect deterministic readiness (append `--json` for scripts/CI):
- **Exit code `0`**: at least one runtime is configured and ready (`ready: true` in JSON mode).
- **Exit code `1`**: action needed — follow the printed `Recommended actions` (or `checks[]`, `fixes[]`, and `runtimes.clis[]` in JSON mode).
- **Exit code `2`**: Invalid CLI flag or argument syntax.

> **`leaf doctor` vs. live inference verification**: `leaf doctor` only checks local configuration, CLI login status, and loopback local models—it does not send remote inference requests. For remote API keys, after launching Leaf, grab `gatewayUrl` from `leaf status --json` and call `POST <gatewayUrl>/api/onboarding/verify-provider` with `"verifyInference":true` (for example `curl -fsS -X POST "$GATEWAY_URL/api/onboarding/verify-provider" -H 'Content-Type: application/json' -d '{"providerKind":"openai","verifyInference":true}'`) to perform a minimal 1-token inference probe that catches keys allowed to call `GET /v1/models` but rejected with `HTTP 403` on completions. In the Console, you can also click **`看轨迹`** (*View Trace*) next to any assistant reply to inspect the exact context sent on that turn.

Each discovered coding CLI reports one of three `authStatus` values:

| `authStatus` | Meaning | Fix |
| --- | --- | --- |
| `authenticated` | Binary found and signed-in state confirmed | Ready to use (`leaf setup --runtime auto`) |
| `unauthenticated` | Binary found, not signed in | Sign in directly with the official CLI (commands below), then re-run `leaf setup --runtime auto` |
| `unknown` | Binary found, auth probe timed out or could not confirm network/session state within the default probe window | Check network/proxy and retry with a larger timeout (`50..15000` ms): `leaf doctor --timeout-ms 15000` |

**Official CLI sign-in commands**:
- Claude Code: `claude auth login`
- Codex: `codex login`
- Antigravity: `agy acp --login` *(note: `agy acp --login`, not `agy login`)*
- OpenCode: `opencode auth login`
- Devin: `devin auth login`
- Kimi Code: `kimi login`
- Pi CLI: `pi auth login <provider>` (e.g., `pi auth login anthropic`)

**Companion IDE detected, CLI missing (`ideDetected: true`, `found: false`)**:  
An IDE bundle was found on disk without its standalone CLI executable on `PATH`. Install the standalone CLI or add its bin directory to your login shell `PATH`.

**macOS Homebrew `node@24` note**:  
`brew install node@24` is keg-only. You do **not** need `brew link --overwrite --force`; the Desktop app automatically probes `/opt/homebrew/opt/node@24/bin/node` and `/usr/local/opt/node@24/bin/node` (alongside Volta, `fnm`, `nvm`, `mise`, and `asdf`). For terminal shells, add `$(brew --prefix node@24)/bin` to `~/.zshrc` or run `fnm default 24`.

---

### C. Ports, Health Checks & Multiple Instances

1. **`curl http://127.0.0.1:3140/healthz` fails while the Desktop app is open**
   - **Cause**: `:3140` is the default for `leaf up` in terminal mode. The Desktop app uses `17820..17829` (or an OS-assigned port) so it never collides with a developer's terminal `leaf up` session.
   - **Fix**: Query the active port with `leaf status` (add `--json` for scripts, or check `gateway.url` in `<data-dir>/logs/desktop-local-runtime.log`).

2. **`EADDRINUSE` when starting `leaf up --port <N>`**
   - **Cause**: Passing `--port <N>` (or `LEAF_GATEWAY_PORT=<N>`) pins that exact port and disables automatic fallback unless `LEAF_GATEWAY_PORT_AUTO=1` is set.
   - **Fix**:
     - Omit `--port` to let `leaf up` probe `3140..3150` automatically, or pass `--port 0` for an ephemeral port.
     - To inspect or stop an already running local service for the current `<data-dir>`, run:
       ```bash
       leaf status
       leaf stop
       ```

3. **Running a clean isolated instance alongside your daily workspace**
   - **CLI** (prepend `LEAF_NO_UPDATE_CHECK=1` if you also want update checks disabled):
     ```bash
     LEAF_NO_UPDATE_CHECK=1 leaf up --data-dir /tmp/leaf-sandbox --port 0
     ```
   - **Desktop App**: Launch the platform binary directly (not via macOS `open`, which activates an existing window) with `LEAF_ISOLATED_INSTANCE=1` or a dedicated absolute `LEAF_DATA_DIR` (add `LEAF_NO_UPDATE_CHECK=1` to skip automatic update checks).

---

## 4. Clean Shutdown & Uninstallation

To stop the background local service or cleanly remove all Leaf data and Git worktree artifacts:

```bash
# 1. Preview everything that would be removed (read-only; deletes nothing)
leaf uninstall --dry-run

# Include extra repositories if you created Leaf worktrees outside discovered paths:
leaf uninstall --dry-run --repo /path/to/repo

# 2. Stop the inline service and execute cleanup
leaf uninstall --apply
```

Safety guarantees of `leaf uninstall --apply`:
- Automatically stops any running local inline service first.
- Removes `<data-dir>`, managed worktrees, merged `leaf/*` branches and existing `refs/leaf/archive/*` refs. It also cleans up idle `leaf-workers*` and stale `leaf-oar-ctrl-*` directories owned by the current user.
- **By default, Leaf keeps worktrees with uncommitted changes or unmerged commits.** Use `--force` on both preview and apply only if you can discard clean unmerged branches and dangling checkouts whose source repository is gone.
- With `--force`, Leaf archives changes from inactive, verified `leaf/*` worktrees directly under `<data-dir>/worktrees/` before removing them. Dirty worktrees elsewhere, including custom `LEAF_WORKTREE_BASE_DIR` and legacy `.leaf-worktrees/` locations, stay in place. Back up ignored files and local secrets such as `.env.local` and `*.pem` separately. The snapshot excludes them.
- The uninstall report lists each new recovery ref in its source repository. To keep a snapshot before another uninstall or archive expiry, run `git branch recovered <recovery-ref>` in that repository.
- Pass `--keep-data` to clean up repository worktrees and temp directories while keeping `<data-dir>/state.db`.
