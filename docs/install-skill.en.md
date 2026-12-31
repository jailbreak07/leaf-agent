# Leaf Agent Installation Guide

**English** · **[简体中文](./install-skill.md)**

> **UI language note**: The Web Console and Desktop UI currently render in Simplified Chinese (English UI localization is on the roadmap); in-app controls below are written as **中文原词** (*English meaning*).

By default, the workbench listens only on the local loopback address (`127.0.0.1`), and stores conversations, issues, indexes, and outputs in a local SQLite database (`<data-dir>/state.db`) and on local disk. When tasks run, the CLI, model, and tools you select send prompts and task context directly to their respective model providers according to their own behavior.


## Before You Install

### Out of the Box

- Covers macOS (Apple Silicon `arm64` `.dmg`), Windows (`x64` `-setup.exe`), and Linux (`x64` `.AppImage` / `.deb`).
- **Primarily reuses your already signed-in local CLI subscriptions**, supporting Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), OpenCode (`opencode`), Devin (`devin`), Kimi Code (`kimi`), and Pi CLI (`pi`).
- **Also supports Bring-Your-Own API Keys and local offline models**: connect OpenAI, Anthropic, Google Gemini, or any OpenAI- / Anthropic-compatible endpoint, as well as local offline models (Ollama, LM Studio).
- **Usage note**: running multiple tasks in parallel increases request frequency to your selected model backend. Keep an eye on the official usage and rate-limit rules of your CLI subscription or API provider.
- Automatic detection checks login status through CLI commands and environment settings. When running single-account Antigravity tasks, Leaf copies your existing local login files one-way into each worker's isolated profile directory under `<data-dir>/agy-homes/`. In multi-account mode, Leaf can copy configuration and credentials from each account's configured local directory and sync refreshed credentials back to that directory. Leaf does not upload these credentials to Leaf servers.
- Your own API keys can be stored in the local data directory, or referenced by environment variable name only.

### Runtime Environment & Permissions

- The Desktop app bundles Node.js 24+, so you do not need to install Node or Rust separately to launch it.
- Desktop installers are currently not commercially code-signed or Apple-notarized, so your OS requires a one-time first-launch approval; after that you can double-click to launch and follow the graphical onboarding flow.
- The macOS installer is currently Apple Silicon (`arm64`) only and requires macOS 13.5 or later.
- Leaf invokes your locally installed CLIs using each task's configured access mode. Local mode defaults to full parity with your local CLI permissions (`full_access`), allowing tasks to read/write files and run commands within your current OS user's permissions; by default it adds no extra kernel sandbox or per-command approval, does not mask `.env`, and does not disable MCP servers already enabled in your CLI. When editing code in parallel, isolated branches (Git worktrees) can be created on demand, and keeping a Git backup for code changes is recommended (note: worktrees separate code changes and do not provide host-level access isolation).
- When the desktop workbench opens, it automatically checks `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` for updates (silently staying on the current version if the check fails); you can disable update checks completely by setting `LEAF_NO_UPDATE_CHECK=1` before launch.
- Default desktop emergency stop shortcuts:
  - **macOS**: `Cmd+Shift+Escape`
  - **Windows**: `Ctrl+Alt+Shift+Escape` (deliberately avoids Windows Task Manager `Ctrl+Shift+Esc`)
  - **Linux**: `Ctrl+Shift+Escape`


## Desktop Installation & Verification

1. Open [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) and select the prebuilt installer for your OS and architecture: `.dmg` for macOS Apple Silicon, `-setup.exe` for Windows x64, and `.deb` or `.AppImage` for Linux x64. Copy the exact asset URL from that release and keep its filename.
2. Download [`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt) from **the same release**.
   - **Deterministic CLI download & verification (no `gh`, `jq`, or Node required—recommended default for AI CLIs)**: fetch [`latest.json`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json) to resolve the exact installer URL for your platform, then download both the installer and `SHA256SUMS.txt` from **that same release tag** and verify immediately:
     - **macOS / Linux (Bash / zsh)**:
       ```bash
       # Keep macos-arm64 on macOS Apple Silicon; on Linux x64 set linux-x64-deb (recommended on Ubuntu/Debian) or linux-x64-appimage
       PLATFORM="macos-arm64"
       curl -fsSLO "https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json"
       URL="$(awk -v p="\"$PLATFORM\"" '$0 ~ p {found=1} found && /"url"[[:space:]]*:/ {sub(/^.*"url"[[:space:]]*:[[:space:]]*"/, ""); sub(/".*$/, ""); print; exit}' latest.json)"
       test -n "$URL" || { echo "Failed to resolve installer URL for $PLATFORM" >&2; exit 1; }
       FILE="${URL##*/}"
       curl -fsSLO "$URL"
       curl -fsSLO "${URL%/*}/SHA256SUMS.txt"
       # macOS verification:
       grep -F "  $FILE" SHA256SUMS.txt | shasum -a 256 -c -
       # Linux verification (use instead of shasum):
       # grep -F "  $FILE" SHA256SUMS.txt | sha256sum -c -
       ```
     - **Windows (PowerShell 5.1+)**:
       ```powershell
       [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
       $latest = Invoke-RestMethod -Uri "https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json"
       $url = $latest.platforms.'windows-x64'.url
       if (-not $url) { throw "Failed to resolve windows-x64 installer URL from latest.json" }
       $file = Split-Path -Leaf $url
       $baseUrl = $url.Substring(0, $url.LastIndexOf('/'))
       Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file
       Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/SHA256SUMS.txt" -OutFile "SHA256SUMS.txt"
       $entry = Get-Content -LiteralPath "SHA256SUMS.txt" | Where-Object { $_ -like "*  $file" } | Select-Object -First 1
       if (-not $entry) { throw "Missing SHA256SUMS.txt entry for $file" }
       $expected = ($entry -split '\s+')[0].ToLowerInvariant()
       $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
       if ($expected -ne $actual) { throw "SHA-256 mismatch for ${file}: expected $expected, got $actual" }
       "OK: $file ($actual)"
       ```
   - **Optional: download via an authenticated GitHub CLI (`gh`)** (only when `gh` is installed and signed in via `gh auth login`):
     ```bash
     # View the latest release and asset list
     gh release view --repo jailbreak07/leaf-agent
     # Download the matching installer and SHA256SUMS.txt (adjust the pattern for your OS: *.dmg / *-setup.exe / *.deb / *.AppImage)
     gh release download --repo jailbreak07/leaf-agent --pattern 'SHA256SUMS.txt' --pattern '*.dmg'
     ```
3. When downloading manually, run the command for your OS in the download directory with `FILE` replaced by the installer filename, and compare the full SHA-256 digest against the matching filename entry in `SHA256SUMS.txt`. Stop immediately and report an error if the entry is missing, the digest mismatches, the download fails, or the source is untrusted. Install only after verification succeeds.
   - macOS: `shasum -a 256 "FILE"`
   - Linux: `sha256sum "FILE"`
   - Windows PowerShell: `Get-FileHash -Algorithm SHA256 -LiteralPath "FILE"`

### First-Launch Gatekeeping & Startup (Unsigned Installers)

After completing the one-time OS approval, double-click **Leaf Agent** and follow the in-app graphical wizard to start chatting—no terminal needed for day-to-day use:

- **macOS**: Drag `Leaf Agent.app` into **Applications**, then handle the prompt once based on its message:
  1. **"Cannot verify developer"**: Open **System Settings → Privacy & Security** and click **Open Anyway** (on older macOS versions, you can also right-click `Leaf Agent.app` in Applications → **Open**).
  2. **"Leaf Agent is damaged and can't be opened"**: System Settings usually does not show **Open Anyway**; clear the quarantine attribute once in Terminal with `xattr -cr "/Applications/Leaf Agent.app"`, then double-click to open.
- **Windows**: Run the downloaded Windows `*-setup.exe` installer from GitHub Releases; if Microsoft Defender SmartScreen appears, click **More info** → **Run anyway**.
- **Linux**: On Ubuntu / Debian, **`.deb` is recommended**—run `sudo apt install -y ./Leaf-Agent-*.deb` (replace with the actual downloaded filename). If using `.AppImage`, mark it executable (`chmod +x ./Leaf-Agent-*.AppImage`) before launching (see troubleshooting below if FUSE 2 is missing).


## Self-Hosting or Running from Source

On a machine with Git installed, clone the public repository and pick one of the paths below:

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
```

**Docker Compose** requires a login passphrase. From the repository root, run the commands below, set `LEAF_AUTH_PASSPHRASE` in your editor to a long random passphrase, save, and start the container.

```bash
cp .env.example .env
chmod 600 .env
vi .env
docker compose up -d
curl -fsS http://127.0.0.1:3140/healthz
```

For ports, HTTPS, backups, and single-process Linux deployments, see the [Self-Hosting Guide](./self-hosting.md).

**Quickly launch the local browser workbench from source (Node.js `>= 24.15.0` and npm `>= 10.0.0`, no Rust required)**: run the commands below from the repository root and open the URL printed in the terminal (default `http://127.0.0.1:3140`).

```bash
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

**Locally build the native desktop app from source (optional, requires Rust / Tauri v2)**: `npm run build` above only builds the Node runtime and browser console. To compile or bundle the native desktop app (`apps/desktop`) locally, install the Rust toolchain and system Tauri v2 prerequisites, then follow [`apps/desktop/README.md`](../apps/desktop/README.md) and [`.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md) to run `cargo tauri dev` or `cargo tauri build --no-sign` in `apps/desktop`.


## Installation Guide for AI Agents

Follow the installation path chosen by the user. For the desktop app, always download the installer and `SHA256SUMS.txt` from the same release and verify the SHA-256 hash before launching. If any step fails, report the actual error and exit code.

### Bundled Node.js 24 in Desktop

- When installing the desktop app or running the bundled CLI paths below, you do not need to check or install a system Node.js.
- Only check `node -v` (version `>= 24.15.0`) when an external Node CLI or source build environment is needed. If missing or below `24.15.0`, ask for the user's consent first before installing via an official platform method (Homebrew / fnm / nvm on macOS; `winget install OpenJS.NodeJS.LTS` or fnm on Windows; fnm / nvm / NodeSource on Linux—never use an outdated distro `apt install nodejs` below `24.15.0`), then re-run `node -v` to confirm.
- macOS note: `brew install node` links directly into Homebrew's `bin`. If using pinned `brew install node@24`, it is **keg-only**—do not overwrite the user's global `node` with `--overwrite --force`. The desktop app automatically scans `/opt/homebrew/opt/node@24/bin/node` and `/usr/local/opt/node@24/bin/node` (for terminal usage too, add `$(brew --prefix node@24)/bin` to `~/.zshrc` or run `fnm install 24 && fnm default 24`).
- If the bundled Node is unavailable, the desktop app automatically probes `PATH`, `/opt/homebrew/opt/node@24/bin/node`, `/usr/local/opt/node@24/bin/node`, Volta, fnm, nvm, mise, and asdf to pick an available Node.js `>= 24.15.0`.

### Model Binding: Desktop Wizard (Default) or CLI Pre-Configuration (Optional)

- By default, launch the desktop app directly and let the graphical onboarding wizard detect signed-in local CLIs or accept an API key.
- If the user prefers to configure models in the terminal ahead of time: the installer **does not modify the system `PATH`**. Invoke the bundled CLI directly from the install directory (or use `leaf` directly if already linked globally):
  - macOS: `"/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"`
  - Linux (.deb): `"/usr/lib/Leaf Agent/resources/runtime/node/bin/node" "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs"`
  - Linux (.AppImage): in an empty directory, run the verified executable `"/abs/path/to/Leaf-Agent.AppImage" --appimage-extract` (replace with the actual path), then use `"./squashfs-root/usr/lib/Leaf Agent/resources/runtime/node/bin/node" "./squashfs-root/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs"` in place of `leaf` below. If the extracted directory name differs, locate it with `find ./squashfs-root -path '*/resources/runtime/bin/leaf.mjs'`.
  - Windows (PowerShell): `& "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs"` (for machine-wide installs, replace both `$env:LOCALAPPDATA` occurrences with `$env:ProgramFiles`).
- Run `leaf setup --runtime auto --json` to auto-detect and bind available tools. `--runtime` supports `auto | claude | codex | agy | opencode | devin | kimi | pi | api`. Follow up with the read-only health check `leaf doctor --json`.
  - Exit code `0` means `ready: true`. If exit code is `1`, inspect `checks[]`, `fixes[]`, and `runtimes` and address each item. Exit code `2` indicates invalid command or flag usage.
  - When an installed CLI reports `authStatus: "unknown"`, login state could not yet be confirmed. Check network/proxy settings and retry with `leaf doctor --timeout-ms 15000 --json`.
  - When `unauthenticated`, ask the user to run the official login command themselves (`claude auth login`, `codex login`, `agy acp --login`, `opencode auth login`, `devin auth login`, `kimi login`, `pi auth login <provider>` such as `pi auth login anthropic`), or configure an API key and re-run `leaf doctor`.
- When configuring your own API key, **never** pass plaintext `--api-key` on the command line (rejected with exit code `2`).
  - Pipe the key via stdin (by default keys are stored in `<data-dir>/provider-keys.json`, `0600` on macOS and Linux, user-directory isolated on Windows; inspect `providerKeysPath` in `leaf doctor --json` for the resolved path):
    - macOS / Linux (Bash / zsh): `printf '%s' "$API_KEY" | leaf setup --runtime api --provider openai --api-key-stdin --json`
    - Windows (PowerShell 5.1+, substituting the bundled Node and `leaf.mjs` paths above): `$env:API_KEY | & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" setup --runtime api --provider openai --api-key-stdin --json`
  - To store only an environment variable name, **export the variable first, then run `leaf setup`** (on Windows PowerShell, substitute `leaf` with the bundled CLI command above):
    ```bash
    export OPENAI_API_KEY='<your-api-key>'
    leaf setup --runtime api --provider openai --api-key-env OPENAI_API_KEY --json
    ```
  - `--provider` supports `openai | anthropic | gemini | custom`. When using `--provider custom`, both `--base-url <url>` and `--model <id>` are required, plus `--api-mode chat|responses|anthropic` as needed; when using `--api-key-env`, export the variable first:
    ```bash
    export CUSTOM_KEY='<your-api-key>'
    leaf setup --runtime api --provider custom --base-url https://api.example.com/v1 --model <id> --api-key-env CUSTOM_KEY --json
    ```
- Always let the user sign in directly. During setup, an installing agent must never manually read, copy, or parse third-party credentials (`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.config/opencode/`, cookies, Keychain, `.env`, SSH private keys) and must never silently modify the user's existing tool configuration.

### Launch & Connectivity Verification (Dynamic Desktop Ports & Live Model Probe)

Always launch the app and confirm that both the local service and the configured model are live before running the optional work-continuity or issue-creation steps below:

1. **Launch the app and verify local runtime readiness programmatically**:
   - **Desktop App (default)**: launch Leaf Agent (`open "/Applications/Leaf Agent.app"` on macOS, Start Menu on Windows, application menu or `.AppImage` on Linux). Desktop first reuses its last saved local port, otherwise probes free `127.0.0.1` ports in `17820..17829`, and falls back to an OS-assigned ephemeral port (`--port 0`) if all are busy—it **does not bind `:3140`**. Do not hard-code `curl 127.0.0.1:3140` against the desktop app.
   - Run `leaf status --json` via the platform-specific bundled CLI (or global `leaf`) to verify live readiness: confirm `state: "running"`, `gatewayHealthy: true`, and `kernelReachable: true`, and read the actual dynamic `gatewayUrl` (for example `http://127.0.0.1:17820`) and `dataDir`.
   - **Standalone Terminal Mode (optional)**: only when the user manually runs `leaf up` does it default to `http://127.0.0.1:3140`, where `curl -fsS http://127.0.0.1:3140/healthz` should return `"ok":true` in addition to `leaf status --json`.
2. **Verify real model connectivity (never rely on `leaf doctor --json` or a catalog-only probe alone for remote API keys)**:
   - `leaf doctor --json` is a passive/loopback check: it validates runtime configuration readiness, local CLI login status, and local Ollama / LM Studio endpoints, but **does not send remote inference requests**—even an invalid API key or unreachable remote base URL can still yield `ready: true`.
   - **Primary deterministic connectivity & inference probe**: when using a personal API key or custom remote endpoint (`--runtime api`), call the running local Gateway endpoint `POST <gatewayUrl>/api/onboarding/verify-provider` using the `gatewayUrl` from `leaf status --json` and **include `"verifyInference":true`** (no need to re-send raw keys—Gateway automatically reads the saved `<data-dir>/provider-keys.json`, or pass `apiKeyEnv` when configured via `--api-key-env`). Without `verifyInference: true`, the probe only checks catalog listing (such as `GET /v1/models`); setting `"verifyInference":true` performs an actual minimal 1-token inference probe so keys allowed to list models but rejected with `HTTP 403` on completions are caught. Confirm both `"ok":true` and `"providerOk":true` before reporting readiness:
     - **macOS / Linux (Bash / zsh)**:
       ```bash
       # Replace GATEWAY_URL with the gatewayUrl returned by `leaf status --json`;
       # providerKind can be openai / anthropic / gemini / custom (include baseUrl and model for custom; optionally pass "model":"<id>" for other providers)
       curl -fsS -X POST "$GATEWAY_URL/api/onboarding/verify-provider" \
         -H 'Content-Type: application/json' \
         -d '{"providerKind":"openai","verifyInference":true}'
       ```
     - **Windows (PowerShell 5.1+)**:
       ```powershell
       # Replace $gatewayUrl with the gatewayUrl returned by `leaf status --json`
       $body = '{"providerKind":"openai","verifyInference":true}'
       Invoke-RestMethod -Method Post -Uri "$gatewayUrl/api/onboarding/verify-provider" -ContentType 'application/json' -Body $body
       ```
   - **Optional end-to-end turn check (guard `--until-reply` before calling)**: older release binaries (such as `v0.1.6`) do not yet support `--until-reply` on `leaf run`, so **never** pass `--until-reply` unconditionally against a downloaded `/releases/latest` binary (it exits with code `2`). Guard it against `--help` first:
     ```bash
     if leaf run --help 2>&1 | grep -q -- '--until-reply'; then
       leaf run "Reply OK only" --follow --until-reply --timeout-ms 30000 --json
     else
       echo "Installed binary does not support leaf run --until-reply; rely on POST /api/onboarding/verify-provider (verifyInference: true) above or send a test message in the workbench."
     fi
     ```
     If any probe fails, report the actual error instead of claiming the model is ready.

### Cold-Start Work Continuity: Organize Recent Unfinished Items with Consent (Optional)

Once the app is running and the model is verified live, instead of leaving the user with an empty workbench, you can use the built-in CLI `setup scan-work` (which shares the same local scanning core as the desktop first-launch wizard) to organize recent in-progress work and hand it off to Leaf Agent:

1. **Ask for explicit consent first (never scan without consent)**:
   - Explain the exact read-only scope: extracts only **the user's own prompts and follow-ups** from the last 7–14 days across local third-party CLIs (Claude Code / Codex / Cursor / Antigravity / OpenCode / Kimi Code / Pi CLI / Gemini)—skipping long assistant outputs, sub-agent chains, and tool logs, automatically redacting secrets, and enforcing a strict byte budget—along with active Git branch names, dirty worktree summaries, the latest 3 commit subjects, and `CLAUDE.md` / `AGENTS.md` / `.cursorrules` summaries. It **never touches** OAuth tokens, cookies, Keychain, `.env`, or SSH private keys, and never executes repo `git` hooks, `fsmonitor`, filters, or GPG signing programs.
2. **Run the deterministic read-only scan via the bundled CLI (or global `leaf`)**:
   - **macOS / Linux (Bash / zsh)**:
     ```bash
     # Example (macOS; substitute the Linux bundled Node and leaf.mjs paths above, or use leaf if globally linked):
     "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" \
       setup scan-work --days 14 --max-bytes 32768 --json
     ```
   - **Windows (PowerShell 5.1+)**:
     ```powershell
     & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" `
       setup scan-work --days 14 --max-bytes 32768 --json
     ```
   - Scans all third-party CLI sources listed above by default; append `--sources claude,codex,cursor` (repeatable) to narrow sources, `--roots <dir>` (repeatable) to target specific project directories, or reduce `--days 7` / `--max-bytes 16384` for a tighter summary.
   - **Optional: read-only preview and import of existing Claude Code / Codex project sessions (`leaf setup import-history`)**: if the user wants past Claude Code or Codex project history searchable inside the running Leaf workbench (complementing `scan-work` above), start with a read-only preview (no `--apply`) and import only confirmed projects:
     ```bash
     # Read-only preview of local Claude Code / Codex project history (writes nothing):
     leaf setup import-history --json

     # Import selected project(s) into the running local Gateway (repeatable --project; optionally filter with --source claude|codex):
     leaf setup import-history --apply --project /path/to/repo --json

     # Clear previously imported CLI history if needed:
     leaf setup import-history --clear --project /path/to/repo --json
     ```
3. **Verify lightly against the repos and propose 3–5 evidence-backed items**:
   - After reading the compact JSON, inspect key project files read-only as needed to verify current progress.
   - Match the user's recent focus and wording to propose **3–5 unfinished items or likely next follow-ups**, each citing: project path and branch, concrete evidence (recent user follow-up / uncommitted changes / project rules), and a clear proposed next step.
   - Ask the user to pick item numbers to hand off to Leaf Agent (or confirm all).
4. **Hand off to the running Leaf Agent to create issues and execute in parallel**:
   - **Recommended (works universally with dynamic desktop ports)**: format the confirmed list into a ready-to-paste launch prompt (with project paths, branches, evidence, and acceptance criteria) so the user can paste it straight into the open Leaf Agent main chat window and let Leaf create issues and dispatch background workers.
   - **Optional (only after `leaf status --json` above confirms `kernelReachable: true` and the local data directory is known: macOS defaults to `~/.leaf`, or `$XDG_DATA_HOME/leaf` if `XDG_DATA_HOME` is an absolute path and either `$XDG_DATA_HOME/leaf` already exists or `~/.leaf` does not yet exist; Linux uses `$XDG_DATA_HOME/leaf` when `XDG_DATA_HOME` is absolute, otherwise `~/.leaf`; Windows uses `%LOCALAPPDATA%\leaf`; or custom `LEAF_DATA_DIR`)**: an external agent can batch-create issues directly through the bundled CLI (`leaf ctx` shares the same local data directory as Desktop and `leaf up`; pass `LEAF_DATA_DIR` explicitly if customized, and do not assume bare `ctx` is on `PATH`):
     - **macOS / Linux (Bash / zsh)**:
       ```bash
       # If an absolute XDG_DATA_HOME is set and $XDG_DATA_HOME/leaf is used, set LEAF_DATA_DIR="$XDG_DATA_HOME/leaf":
       LEAF_DATA_DIR="${LEAF_DATA_DIR:-$HOME/.leaf}" \
         "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" \
         ctx issue create --status todo --title "<item title>" --file - <<'EOF'
       Project: <path> (branch: <branch>)
       Evidence: <recent user follow-up and dirty worktree / commit evidence>
       Next step: <clear, verifiable action>
       EOF
       ```
     - **Windows (PowerShell 5.1+—never use POSIX `<<'EOF'` or `\` line continuations; write a UTF-8 no-BOM temp file and delete it right after)**:
       ```powershell
       $env:LEAF_DATA_DIR = "$env:LOCALAPPDATA\leaf"
       $bodyFile = Join-Path $env:TEMP "leaf-issue-body.txt"
       $body = @(
         "Project: <path> (branch: <branch>)",
         "Evidence: <recent user follow-up and dirty worktree / commit evidence>",
         "Next step: <clear, verifiable action>"
       ) -join "`n"
       [System.IO.File]::WriteAllText($bodyFile, $body, (New-Object System.Text.UTF8Encoding($false)))
       try {
         & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" `
           ctx issue create --status todo --title "<item title>" --file $bodyFile
       } finally {
         Remove-Item -LiteralPath $bodyFile -Force -ErrorAction SilentlyContinue
       }
       ```
     Created issues appear immediately in the workbench left sidebar; let the user know they can simply tell the main chat to dispatch those `todo` issues to background workers in parallel.
5. **Deliver a brief wrap-up summary**: report the installer and SHA-256 verification result, `leaf status --json` and live model connectivity verification results, bound runtime/model status, and how to open the app.


## What You Will See on First Launch

When you double-click Leaf Agent, it prefers its bundled Node 24+, reuses the last local port or picks a free port (preferring `17820..17829`, falling back to an ephemeral port) to start the embedded service, and opens the onboarding wizard: confirm your workspace folder, connect your already signed-in local CLIs in one click or configure an API key / local model, and start chatting right away (if you ran `leaf setup scan-work` via the AI agent guide or terminal, you can also paste your confirmed list straight into the main chat). If neither bundled nor system Node is available, the window displays clear diagnostics, platform install commands, and the log path instead of a blank screen or crash.

Three great things to try right after setup:

1. **Parallel multi-option research by issue**: dispatch multiple read-only researchers to dig into competing approaches and edge cases in parallel and synthesize a structured comparison report, while keeping the main chat responsive for other questions.
2. **On-demand isolated Git worktrees for parallel coding**: assign two non-conflicting edits to background workers in separate isolated branches to implement and test in parallel without polluting your main branch.
3. **Long-horizon context recall, turn traces, and readable exports**: across multi-round tasks, ask Leaf to recall earlier verbatim quotes and decision evidence by embedded message ID, click **`看轨迹`** (*View Trace*) on an assistant reply to inspect the exact context sent on that turn, or export ID-preserving Markdown via **`设置 → 通知与数据 → 导出对话记录 (.md)`** (*Settings → Notifications & Data → Export conversation*) / `leaf export --markdown`.


## Local Data, Troubleshooting & Clean Uninstallation

### Local Data & Logs

Stored in your local user directory by default (overridable via `LEAF_DATA_DIR`):

- macOS: `~/.leaf/` by default; if `XDG_DATA_HOME` is an absolute path and either `$XDG_DATA_HOME/leaf` already exists or `~/.leaf` does not yet exist, uses `$XDG_DATA_HOME/leaf/` (startup log: `<data-dir>/logs/desktop-local-runtime.log`)
- Linux: `$XDG_DATA_HOME/leaf/` if `XDG_DATA_HOME` is an absolute path, otherwise `~/.leaf/` (startup log: `<data-dir>/logs/desktop-local-runtime.log`)
- Windows: `%LOCALAPPDATA%\leaf\` (startup log: `%LOCALAPPDATA%\leaf\logs\desktop-local-runtime.log`)

### Common Troubleshooting

- **macOS says "cannot verify developer"**: open **System Settings → Privacy & Security** and click **Open Anyway** (on older macOS versions, right-click the app in Applications and select **Open**).
- **macOS says "Leaf Agent is damaged and can't be opened"**: System Settings usually does not show **Open Anyway**; run `xattr -cr "/Applications/Leaf Agent.app"` once in Terminal to clear quarantine, then reopen.
- **`node -v` is 24+ in Terminal, but Desktop still reports missing Node 24**: GUI app launches do not inherit interactive shell environment variables. Ensure Node 24 is installed via Homebrew (including `/opt/homebrew/opt/node@24/bin/node`), `fnm default 24`, Volta, or nvm.
- **Linux `.AppImage` does nothing or reports `libfuse.so.2`**: switch to `.deb`, or install your distro's FUSE 2 compatibility library (`sudo apt install -y libfuse2` on Ubuntu 22.04; `sudo apt install -y libfuse2t64` on Ubuntu 24.04).
- **Startup timeout or error**: inspect `desktop-local-runtime.log` at the path above and check the recorded `version` and `build_sha`.

### Runtime Management & Clean Uninstallation

To inspect local runtime status or stop the local service cleanly (use `leaf` if globally linked, otherwise substitute the platform-specific bundled CLI command above):

- Check runtime status, port, data directory, and active/residual worktree stats: `leaf status` (supports `--json`, `--repo <dir>`)
- Safely stop the local inline service: `leaf stop`

To completely uninstall and clean up local artifacts (**quit the Desktop app first, run the bundled CLI cleanup, then remove the app binary**):

1. **Start with a read-only preview** (deletes no files or Git refs):
   ```bash
   # Use `leaf` if globally linked; otherwise substitute the bundled CLI command above
   leaf uninstall --dry-run   # Running `leaf uninstall` without flags also previews only
   ```
   The preview lists the local data directory (macOS `~/.leaf/` or `$XDG_DATA_HOME/leaf/`, Linux `$XDG_DATA_HOME/leaf/` or `~/.leaf/`, Windows `%LOCALAPPDATA%\leaf\`), managed worktrees (`<data-dir>/worktrees/` or `LEAF_WORKTREE_BASE_DIR`, plus any legacy `.leaf-worktrees/` directories across repos), merged `leaf/*` branches, `refs/leaf/archive/*` soft-archive refs, and `leaf-workers-<UID>` / `leaf-workers` under your user temp directory (such as `/tmp/leaf-workers-1000`). Append `--repo <dir>` repeatedly to scan extra Git repositories.
2. **Execute safe cleanup once confirmed**:
   ```bash
   leaf uninstall --apply   # equivalent to --yes
   ```
   - Automatically stops any running local inline service first.
   - Reuses the `--repo` and `--data-dir` options from the preview. By default, worktrees with uncommitted changes or unmerged commits are preserved. Only pass `--force` on both preview and apply if you are sure clean unmerged branches and dangling checkouts whose source repository is gone can be discarded.
   - With `--force`, inactive, verified `leaf/*` worktrees directly under `<data-dir>/worktrees/` have their tracked and non-sensitive untracked changes archived to `refs/leaf/archive/...` in the source repository before the worktree checkout and managed branch are removed. Git-ignored files and secret-matched untracked files such as `.env*` and `*.pem` are excluded from the archive and deleted when the worktree is removed—back them up separately before passing `--force`. Other dirty worktrees (including custom `LEAF_WORKTREE_BASE_DIR` and legacy `.leaf-worktrees/` locations) and worktrees with unverifiable status remain preserved and listed.
   - Existing archive refs are cleaned by default, while newly created recovery refs are preserved and listed. If any worktree or branch is skipped, or repository cleanup encounters an error, the local data directory is preserved so you can retry.
   - Pass `--keep-data` to clean up repository worktrees, Git refs, and temp directories while keeping your local database and history.
3. **Remove the Desktop application binary**:
   - macOS: move `/Applications/Leaf Agent.app` to Trash.
   - Windows: uninstall Leaf Agent in **Settings → Apps**.
   - Linux: run `sudo apt remove leaf-agent` for `.deb`; delete the file directly for `.AppImage`.
   - *(Removing only the application binary without running `leaf uninstall --apply` will not delete your local data or repository worktrees.)*
