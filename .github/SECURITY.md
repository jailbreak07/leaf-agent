# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and the latest released version of Leaf Agent.

| Version | Supported |
| --- | --- |
| `main` / latest release | Yes |
| Older releases | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues or pull requests.**

Instead, please report them privately using **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab).

To help us triage and remediate issues quickly, please include:

- A clear description of the vulnerability and the affected component(s)
- Minimal reproduction steps or a proof of concept
- Potential security impact (e.g. sandbox escape, authentication bypass, secret disclosure, command injection)
- Any suggested mitigation or patch (optional)

### What to Expect

- We aim to acknowledge new private reports within **3 business days**.
- We will investigate, validate the root cause, and work with you on a coordinated fix and disclosure timeline.
- Credit will be given in the advisory/release notes unless you prefer to remain anonymous.

## Security Model & Boundaries

### Local Execution

Leaf Agent runs a local control plane. It launches your installed CLIs using the access mode configured for each task. **Local mode defaults to `full_access`.** Tasks can run commands and read or change files accessible to your OS user, including `.env` files. Leaf adds no approval step or kernel sandbox by default. Only run trusted projects and review the tools and MCP servers enabled in each CLI. They can remain available to tasks.

Git worktrees are created on demand to separate parallel code edits, but do not restrict host access. For local inline `read_only` tasks, Codex uses its native sandbox. When the OS sandbox is unavailable, Claude Code, agy and OpenCode rely on CLI tool permissions or ACP approval controls. These controls do not provide OS-level isolation or file masking. Use strict sandbox mode when you require host isolation.

Commands launched by the `leaf-execd` strict driver (`LEAF_SANDBOX_MODE=strict`) fail closed if the native sandbox is unavailable. Both platforms block network access by default and can grant access to specific local proxy sockets.

- **Linux** starts `bwrap` with an empty filesystem, private PID, IPC and UTS namespaces, and a private `/tmp`. Commands see the worktree, verified linked Git metadata, read-only system and toolchain mounts, and paths granted for the task. Unrelated documents, sibling checkouts and host data outside those mounts are hidden. The write scope, approved writable directories and specific Git metadata can be writable. Treat the contents of mounted runtimes and caches as readable, including files under `/opt` and `~/.cache`.
- **macOS** uses a default-deny Seatbelt profile. It permits general file metadata queries and limits file contents to system and CLI runtime paths, the worktree, private temporary storage and task grants. File writes are scoped to approved worktree paths, temporary storage, extra writable directories, designated sockets and `/dev/null`. Protected-path rules further restrict reads and writes.

See [self-hosting isolation modes](../docs/self-hosting.md#isolation-modes-single-container-vs-bare-metal-bwrap--leaf-execd) for the runtime paths and network settings.

Desktop tries to register a global emergency stop shortcut (`Cmd+Shift+Escape` on macOS, `Ctrl+Alt+Shift+Escape` on Windows, `Ctrl+Shift+Escape` on Linux). Registration can fail if the OS or another app reserves the shortcut.

### Local Credentials

Discovery checks login readiness through CLI commands and environment settings. Running a task can also involve reading and copying local authentication files. **Leaf does not upload these files or their OAuth tokens to Leaf servers.** Each CLI authenticates directly with its own upstream provider.

- For **local Antigravity** without a separate account directory, Leaf copies existing `antigravity-oauth-token`, `antigravity-oauth-token-unified`, and `auth.json` files from the CLI profile (normally `~/.gemini/antigravity-cli/`) into a separate profile per worker. Persistent profiles default to `<data-dir>/agy-homes/`. This one-way copy excludes personal chat history and does not write worker state back to the personal profile.
- For **sandboxed Devin tasks**, Leaf can copy the local Devin credentials file (`.local/share/devin/credentials.toml`) into the worker's home when no separate account directory or API key is provided.
- With **multiple accounts**, Leaf initializes separate worker homes from each account's configured directory (`seedHomeDir`). Depending on the selected CLI (`codex`, `claude`, `agy`, `opencode`, `devin`, `kimi`, `pi`, or `gemini`), this copies configuration and login files (such as `.codex/auth.json` or `.claude/.credentials.json`) and synchronizes refreshed credentials back to the corresponding account directory. Use a dedicated directory for each account and protect both the originals and copies.
- For **API keys**, `leaf setup` with `--api-key-stdin` stores the key in `<data-dir>/provider-keys.json` by default (`0600` on POSIX). `--api-key-env` stores only the environment variable name. Setup rejects plaintext `--api-key` arguments. Redact logs, exported Markdown conversations (`leaf export --markdown`), and workspace backups (`leaf export --include-attachments`, which embeds raw attachments and reports) before sharing them.

### Network Access

The local gateway listens on `127.0.0.1` by default. Configure authentication before exposing it to other machines. Leaf stores workspace records in local SQLite (`<data-dir>/state.db`) and local files on disk without a Leaf cloud relay. The CLIs, models, and tools you choose send prompts, files, and other task context directly to their respective providers.

When the desktop workbench opens, it automatically asks the gateway to check for updates. By default the gateway sends a GET request to `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` with the app version in the `User-Agent` header. Set `LEAF_UPDATE_FEED_URL` before a normal launch to select a trusted HTTPS manifest. Isolated desktop instances and `leaf up --data-dir` filter out custom feed URLs. Successful checks are cached for six hours. To prevent both automatic and manually requested checks, set **`LEAF_NO_UPDATE_CHECK=1`** in the launch environment and restart the app or gateway.

### Executable Extensions

Gateway channel loading is restricted to built-in channel adapters declared in `packages/gateway/package.json#builtinChannels` (such as `@leaf/adapter-feishu`, validated against `leaf-plugin.json` inside the package directory); arbitrary external gateway plugin modules are rejected. The runner imports a custom selector from `LEAF_RUNTIME_POLICY_MODULE` only when `LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY=1`. If a module is requested without this opt-in, the runner reports an alert and uses the built-in default at startup. A rejected reload keeps the previous policy. Only enable modules you trust to run with the host process's permissions.

### Out of Scope

- Arbitrary code execution performed intentionally by the local user (or by an agent explicitly authorized by the user within their permitted workspace scope) without crossing a sandbox, authentication, or privilege boundary.
- Vulnerabilities in third-party model providers or external CLI binaries themselves (please report those directly to the respective upstream vendors).
