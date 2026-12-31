# Self-hosting Leaf Agent

Use Docker Compose for a container with a persistent data volume, or run a single Node.js process under systemd. Both examples bind the host port to loopback. Give access only to trusted operators. Tasks can run commands and edit files with the permissions of the service account.

## Docker Compose

From the repository root, create a private configuration file on first install. Generate a unique passphrase with `openssl rand -hex 32`, save it in your password manager and put it after `LEAF_AUTH_PASSPHRASE=` in `.env`.

Set `LEAF_UID` and `LEAF_GID` **before the first start creates the `leaf_data` volume**. Both default to 10001. For a bind-mounted project on standard Docker, enter the numeric output of `id -u` and `id -g` for its owner in `.env`. Both IDs must be nonzero. Uncomment the project mount in `compose.yaml` and replace its host path.

```sh
cp .env.example .env
chmod 600 .env
vi .env
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:3140/healthz
```

Once the health check returns `"ok":true`, open <http://127.0.0.1:3140> and sign in. Configure your model in the console. For startup errors, check `docker compose logs --tail=100 leaf`. After editing `.env`, run `docker compose up -d` again.

The `leaf_data` volume persists `/var/lib/leaf`. The image defaults to UID/GID 10001 with a read-only root filesystem, `cap_drop: ALL`, and `no-new-privileges`. If you mount a project, grant that identity access to the project only. Keep the Docker socket and host home directory outside the container.

- **Git commit identity**: The image sets default `GIT_AUTHOR_NAME` / `GIT_COMMITTER_NAME` (`Leaf Agent`) and `GIT_AUTHOR_EMAIL` / `GIT_COMMITTER_EMAIL` (`noreply@leafagent.app`) so agent worktree commits work out of the box. Override any of these four variables in `.env` if you want commits attributed to a different identity.
- **Minimal runtime boundary**: The container bundles Node.js and Git (no third-party coding CLIs), so out-of-the-box Docker deployments use API provider keys configured in the console. Because all Leaf services and agent commands share the configured UID inside the single container (`LEAF_SANDBOX_MODE=lightweight` + `LEAF_CONTAINER_ISOLATED=1`) without nested `bwrap`/`leaf-execd` isolation, rely on the container boundary to protect the host and assume any agent command inside the container can read `/var/lib/leaf` and mounted project directories.

### Data volume ownership

Rebuilding the image leaves existing volume ownership unchanged. If startup reports a permission error after an ID change, restore the original `LEAF_UID` and `LEAF_GID` in `.env` and run `docker compose up -d --build --force-recreate leaf`.

To keep new IDs, [back up the volume](#backups-and-upgrades) first. With the existing container still present, set the new IDs in `.env` and run the following from the Compose directory. This mounts only the named volume, keeping any host project mounts out of the recursive ownership change.

```sh
(
  set -eu
  docker compose stop leaf
  container=$(docker compose ps -aq leaf)
  volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/leaf"}}{{.Name}}{{end}}{{end}}' "$container")
  image=$(docker inspect -f '{{.Image}}' "$container")
  docker compose build leaf
  ids=$(docker compose run --rm --no-deps -T --entrypoint sh leaf -c 'echo "$(id -u):$(id -g)"')
  docker run --rm --network none --user 0 --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE \
    --mount "type=volume,src=${volume:?Missing leaf_data volume},dst=/var/lib/leaf" \
    --entrypoint chown "$image" -hR "$ids" /var/lib/leaf
  docker compose up -d --force-recreate leaf
)
```

### Workspaces and host Ollama

The wizard suggests the first visible project directory under `/var/lib/leaf/workspaces`, or that directory itself if empty. The Compose limit of 2048 counts both processes and threads, including concurrent test and build pools.

The container checks Ollama on loopback first, then tries `http://host.docker.internal:11434`. Compose maps this name to the host gateway on Linux. Make sure Ollama accepts connections from the Docker bridge and restrict access to trusted clients. A host service listening only on Linux loopback cannot accept bridge connections. To use another reachable server, set `LEAF_OLLAMA_BASE_URL` in `.env` to its base URL without `/api/tags`, then run `docker compose up -d`.

## Linux with systemd

Install Git, Node.js `>= 24.15.0` and npm `>= 10.0.0` on the system PATH. Use a dedicated service account and a checkout readable by that account. From a fresh checkout in `/opt/leaf/app`, build as the checkout owner.

```sh
npm ci
npm run build
sudo ln -s /opt/leaf/app/packages/cli/bin/leaf.mjs /usr/local/bin/leaf
sudo ln -s /opt/leaf/app/packages/cli/bin/ctx.mjs /usr/local/bin/ctx
sudo useradd --system --user-group --home-dir /var/lib/leaf --shell /usr/sbin/nologin leaf
sudo install -m 600 /dev/null /etc/leaf.env
sudoedit /etc/leaf.env
```

Put `LEAF_DATA_DIR=/var/lib/leaf` and `LEAF_AUTH_PASSPHRASE=` followed by a unique random passphrase in `/etc/leaf.env` so both the systemd unit and operator CLI commands (such as `leaf export`) target `/var/lib/leaf` instead of `/var/lib/leaf/.leaf`:

```ini
LEAF_DATA_DIR=/var/lib/leaf
LEAF_AUTH_PASSPHRASE=<replace-with-openssl-rand-hex-32>
```

Save the following unit as `/etc/systemd/system/leaf.service`.

```ini
[Unit]
Description=Leaf Agent
After=network-online.target

[Service]
User=leaf
Group=leaf
StateDirectory=leaf
StateDirectoryMode=0700
WorkingDirectory=/var/lib/leaf
EnvironmentFile=/etc/leaf.env
Environment=LEAF_REQUIRE_AUTH=1
Environment=LEAF_PROCESS_MODEL=inline
ExecStart=/usr/local/bin/leaf up --mode server --host 127.0.0.1 --port 4318 --data-dir /var/lib/leaf
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now leaf
sudo journalctl -u leaf -n 50 --no-pager
curl -fsS http://127.0.0.1:4318/healthz
```

### Isolation modes: single-container vs bare-metal `bwrap` / `leaf-execd`

Choose the isolation profile that matches your threat model:

| Deployment | Effective sandbox | What is isolated |
| --- | --- | --- |
| **Docker Compose (`Dockerfile`)** | `LEAF_SANDBOX_MODE=lightweight` + `LEAF_CONTAINER_ISOLATED=1` | The container isolates the **host** (`read_only`, `cap_drop: ALL`, non-root UID `10001`). Inside the container, `lightweight` mode only applies environment sanitization and process-group lifecycle management (no nested `bwrap`/`leaf-execd` OS sandbox), so Gateway, Kernel, Runner, and agent tool processes share UID `10001` and can read `/var/lib/leaf` (`state.db`, `provider-keys.json`) and container env vars. |
| **Simple systemd unit above (no `leaf-execd`)** | Falls back to `LEAF_SANDBOX_MODE=local` (`inline`) | Service-account isolation (`User=leaf`) only. When `--mode server` starts without `LEAF_EXECD_SOCK` or `LEAF_CONTAINER_ISOLATED=1`, Leaf logs a startup warning and runs commands directly as the `leaf` OS user without per-command `bwrap` sandboxing. |
| **Bare-metal `leaf-execd` (`lightweight`, default with `LEAF_EXECD_SOCK`)** | `LEAF_SANDBOX_MODE=lightweight` (`LEAF_PROCESS_MODEL=multi` + `LEAF_EXECD_SOCK`) | Environment-variable sanitization and process-group lifecycle management only (**no OS namespace/kernel sandbox**). Tool commands run directly on the host as the `leaf-execd` OS user without `bwrap` or Seatbelt confinement; isolate `leaf-execd` under a dedicated OS user or switch to `strict` if tool execution must be fenced off from the control plane. |
| **Bare-metal hardened (`leaf-execd` + `strict`)** | `LEAF_SANDBOX_MODE=strict` (`LEAF_PROCESS_MODEL=multi` + `LEAF_EXECD_SOCK`) | The strict driver requires Linux `bwrap` or macOS `sandbox-exec` and fails closed if the sandbox cannot start. By default, Linux uses `--unshare-net` and macOS uses Seatbelt `(deny network*)`. Approved local proxy sockets can remain available. Set `LEAF_SANDBOX_ALLOW_NETWORK=1` on `leaf-execd` only for deployments that need network access. |

**Linux strict mode** builds a private filesystem from an empty root. The host home directory, `/srv`, and `/var/lib` are not mounted wholesale. Sibling repositories, private documents and other application data outside granted paths are hidden. The command can read its worktree, verified linked Git metadata, explicitly granted paths and the following runtime mounts.

- Read-only system trees include `/usr`, `/opt`, `/nix`, standard binary and library directories, and selected `/etc` files for name resolution, user and group lookup, certificates, locale and runtime configuration.
- Read-only development paths include Cargo, Rustup, Node version managers, Python tools, Bun, Linuxbrew, Go binaries and packages, package stores, `~/.cache` and selected `~/.local` subdirectories. The daemon can also grant toolchain directories from settings such as `CARGO_HOME` and `RUSTUP_HOME`, known tool subdirectories of `XDG_DATA_HOME`, and absolute `bin`, `sbin`, `.bin` and `shims` directories on its own `PATH`. Changing a command's environment does not grant new toolchain mounts.
- Writable locations include private `/tmp`, the configured worktree write scope, approved extra directories such as an isolated CLI home, and selected Git metadata for writable checkouts. A linked worktree can write Git objects, its own metadata and eligible branch and reflog directories. Cache writes normally go to private temporary storage.

Known host credential paths are masked. The worktree secret scan does not cover arbitrary files in toolchain or cache mounts. Keep private data out of those directories and use a dedicated service account with a minimal `PATH`.

**macOS strict mode** uses a Seatbelt `(deny default)` profile. It allows general file metadata queries. Content reads are limited to system paths, CLI and app runtimes, the worktree, private temporary storage and task grants. File writes are allowed within the worktree write scope, private temporary storage and approved extra writable paths, plus designated sockets and `/dev/null`. Final deny rules protect sensitive paths on top of those permissions.

## HTTPS

Point your domain at the server and allow public access to ports 80 and 443. Keep the application port private. For Caddy on the same host, replace the domain in this Caddyfile.

```caddyfile
leaf.example.com {
    reverse_proxy 127.0.0.1:4318
}
```

With authentication enabled and the Gateway listening on loopback, a local HTTPS proxy works without setting `LEAF_TRUST_PROXY`. The Gateway checks the public HTTPS origin against `X-Forwarded-Host` or `Host`. Rate limits still use the socket address. Set `LEAF_TRUST_PROXY=loopback` for per-client limits if you trust local processes and the proxy overwrites `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`. An explicit `false` disables proxy detection.

For Compose, the Gateway listens on all interfaces **inside** the container and sees a bridge address. Change the upstream port to `3140` (or `LEAF_HOST_PORT`). Set `LEAF_TRUST_PROXY=true` in `.env` only when the proxy controls all inbound traffic and overwrites forwarded headers, then run `docker compose up -d`. For Nginx, also support WebSocket upgrades and disable response buffering for streaming. Set these directives in the HTTPS proxy location so large original screenshots can reach the image converter.

```nginx
proxy_set_header Host $http_host;
proxy_set_header X-Forwarded-Host $http_host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $remote_addr;
client_max_body_size 64m;
```

The Console scales large screenshots before upload. If a browser cannot decode a raster image, the Gateway accepts originals up to 64 MiB and can convert HEIC, AVIF, BMP, TIFF and ICO offline. The conversion worker reads one frame and limits input to 50 megapixels. Conversion can replace an oversized original or animation with a smaller still image. Regular file uploads keep their 25 MiB default. An explicit `LEAF_MAX_UPLOAD_BYTES` applies to both endpoints, up to the image converter's 64 MiB limit.

## Backups and upgrades

Back up before upgrading. For a consistent copy of SQLite, attachments and settings, stop the service and archive the whole data directory, including any SQLite WAL files. Protect the archive and back up the environment file and any separately mounted projects securely.

```sh
# Compose, from the same checkout
umask 077
docker compose stop leaf
docker compose run --rm --no-deps -T --entrypoint tar leaf -C /var/lib/leaf -czf - . > "leaf-$(date +%Y%m%d-%H%M%S).tar.gz"
docker compose start leaf
```

For systemd, stop with `sudo systemctl stop leaf`, run `sudo tar -C /var/lib/leaf -czf - . > "leaf-$(date +%Y%m%d-%H%M%S).tar.gz"` under `umask 077`, then `sudo systemctl start leaf`. Test restoration into an empty data directory with the same ownership and application version before relying on a backup.

To upgrade, check out the desired release tag. For Compose, run `docker compose up -d --build` and retain the named volume. For systemd, stop the service before changing the checkout, run `npm ci && npm run build` as the checkout owner, then start the service. Repeat the health check and confirm that you can sign in and open an existing workspace.

### Portable JSON workspace export & restore

For cross-machine migration without copying raw SQLite WAL files, export a portable JSON v3 archive and import it into an empty target data directory:

```sh
# For systemd installs, ensure LEAF_DATA_DIR=/var/lib/leaf is exported (e.g. from /etc/leaf.env)
# or pass --data-dir /var/lib/leaf explicitly.
leaf export --include-attachments > leaf-workspace.json
leaf import leaf-workspace.json --data-dir ./restored
```

In JSON v3 archives, `deliverables` stores the index while `reportFiles` embeds relative report paths and payloads (up to 25 MiB per file, 100,000 upload references, and 8 GiB maximum import size). Text records are redacted, while **raw attachment and report files are exported unmodified—protect backup archives securely**. Before decommissioning an old machine, verify `"attachmentsComplete": true` near the end of the file; if `false`, inspect `omitted` entries under `attachments` and `reportFiles` to copy skipped files manually. To extract a single embedded attachment offline:

```sh
node -e "const a = require('./leaf-workspace.json').attachments.find(x => x.name === 'jan.txt'); require('node:fs').writeFileSync('jan.txt', Buffer.from(a.base64, 'base64'), {flag:'wx'})"
```

## Configuration precedence and files

Leaf Agent resolves runtime settings in a single precedence order from highest to lowest:

1. **CLI flags** passed directly to `leaf up`, `leaf run`, `leaf setup`, `leaf doctor`, or `leaf node ...`
2. **Canonical `LEAF_*` environment variables** (documented below)
3. **Instance files inside `<data-dir>`** (`$XDG_DATA_HOME/leaf` on Linux/macOS when `XDG_DATA_HOME` is absolute—preserving an existing `~/.leaf` on macOS—or `~/.leaf` by default, `%LOCALAPPDATA%\leaf` on Windows, or `/var/lib/leaf` in containers/systemd)
4. **Built-in defaults**

To avoid split configuration across commands, treat `leaf setup` as the primary initializer for a host and use the targeted subcommands only for narrow updates:

| File under `<data-dir>` | Purpose | Managed by |
| --- | --- | --- |
| `settings.json` | Active runtime mode, default workspace, UI preferences, LAN/autopilot toggles | `leaf setup` (initial), `leaf settings` (targeted edits) |
| `policy.json` | Kernel/runner default model, role models, budgets, compaction, work-file roots | `leaf setup` (initial), `leaf policy` (targeted edits) |
| `provider-keys.json` (`0600`) | Local API provider keys, base URLs, and env-var references (never stored in `settings.json`) | `leaf setup --runtime api` or Console settings |
| `node-setup-policy.json` | Execution-node default runtime binding (synced automatically with `settings.json`/`policy.json` in the same `<data-dir>`) | `leaf node setup --apply` (or synced by `leaf setup`) |

When `--data-dir <dir>` points to a different instance than ambient shell `LEAF_*` variables, `leaf up`, `leaf doctor`, and `leaf node doctor` fail closed and strip foreign-instance secrets, sockets, and path overrides so instances cannot cross-contaminate each other.

## Environment variables (`LEAF_*`)

Only the canonical public `LEAF_*` variables below are part of the supported operator contract. Unlisted internal or test variables are not stable across releases.

### Core paths and storage

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_DATA_DIR` | Platform user dir (`~/.leaf`, `$XDG_DATA_HOME/leaf`, `%LOCALAPPDATA%\leaf`) or `./data` in server mode | Root directory for SQLite state, traces, config files, and runtime sockets |
| `LEAF_STATE_DB` | `<data-dir>/state.db` | Override path to the SQLite database |
| `LEAF_TRACES_DIR` | `<db-dir>/traces` | Override path to content-addressed trace artifacts |
| `LEAF_KERNEL_SOCK` | `<db-dir>/kernel.sock` (or Windows named pipe) | Kernel IPC socket/pipe endpoint |
| `LEAF_WORKSPACE_DIR` | Configured `settings.json` `workspaceDir` | Default workspace directory for the root assistant (per-task terminal submissions via `leaf "<task>"` bind their own project/Git root without mutating this default) |
| `LEAF_WORKTREE_BASE_DIR` | `<data-dir>/worktrees` | Override base directory for managed Git worktrees (keep outside your repositories; place on the same volume as source repos to enable Copy-on-Write clones) |
| `LEAF_POLICY_FILE` | `<data-dir>/policy.json` | Override path to hot-reloadable runtime policy JSON |

### Server, Gateway, and reverse proxy

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_MODE` | `local` | Runtime profile: `local` (loopback, inline default) or `server` (auth required on non-loopback, multi-process default) |
| `LEAF_PROCESS_MODEL` | `inline` (`local`) / `multi` (`server`) | Process topology: `inline` (single Node.js process) or `multi` (supervisor + kernel + gateway + runners) |
| `LEAF_GATEWAY_HOST` | `127.0.0.1` (`local`) / `0.0.0.0` (`server`) | Gateway HTTP/WebSocket bind host |
| `LEAF_GATEWAY_PORT` | `3140` | Gateway HTTP/WebSocket bind port (`0` for ephemeral) |
| `LEAF_GATEWAY_PORT_AUTO` | Unset (`0`) | Set to `1` to allow `leaf up` in single-process `local` (`inline`) mode to probe fallback ports even when `--port` or `LEAF_GATEWAY_PORT` is explicitly set |
| `LEAF_GATEWAY_URL` | Running local Gateway | Gateway base URL for CLI clients (`leaf run`, `leaf status`, `leaf doctor`, `leaf node`) |
| `LEAF_TRUST_PROXY` | Unset | Detect local HTTPS origins on authenticated loopback listeners only. Set `false` to ignore forwarded headers, `loopback` to trust local proxies or `true` for a trusted proxy on a private network. |
| `LEAF_CONSOLE_BASE_URL` | Derived from Gateway | Public external Console URL used in links and notifications |
| `LEAF_MAX_UPLOAD_BYTES` | `26214400` (25 MiB regular uploads; 64 MiB raw image converter default) | Explicit maximum upload size in bytes (minimum `1024`); when set, applies to both regular uploads and image uploads (capped at 64 MiB for image conversion) |
| `LEAF_DEV_CORS_ORIGINS` | Unset | Comma-separated loopback development origins (`http://` or `https://` on `127.0.0.1`, `localhost`, or `[::1]`) allowed credentialed CORS access to `/api/*` |
| `LEAF_ISOLATED_INSTANCE` | Unset (`0`) | Set to `1` to launch an isolated Desktop/local instance alongside an existing daily workspace without sharing default instance workspace bindings |
| `LEAF_NO_UPDATE_CHECK` | Unset | Set to `1` to disable automatic desktop release update checks |
| `LEAF_UPDATE_FEED_URL` | `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` | Override HTTP(S) manifest URL checked by automatic desktop update checks |

### Authentication and access control

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_REQUIRE_AUTH` | `false` on loopback `local`, `true` otherwise | Require authentication on Gateway HTTP/WebSocket routes (`1`/`true` or `0`/`false`) |
| `LEAF_AUTH_PASSPHRASE` | Unset | Owner sign-in passphrase (recommended >= 16 random characters) |
| `LEAF_SESSION_SECRET` | Ephemeral per start | Persistent HMAC secret for signed session cookies across restarts |
| `LEAF_EDITOR_TOKEN` | Unset | Optional non-Owner editor bearer token |
| `LEAF_SESSION_TOKEN` | Unset | Bearer session token consumed by CLI commands targeting an auth-enabled Gateway |

### Execution, sandbox, and concurrency

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_RUNNER_POOL_SIZE` | `1` (`local` / official container) / `3` (bare-metal `server`) | Number of runner worker processes in `multi` mode |
| `LEAF_RUNNER_MAX_CONCURRENCY` | `8` (max `64`; `4` in official container) | Maximum concurrent turns per runner |
| `LEAF_SANDBOX_MODE` | `local` (`local`), `lightweight` (server with `LEAF_EXECD_SOCK` or `LEAF_CONTAINER_ISOLATED=1`) | Execution isolation level: `local` (direct host execution), `lightweight` (env sanitization and process-group lifecycle management only; no OS namespace/kernel sandbox), or `strict` (fail-closed Linux `bwrap` / macOS Seatbelt filesystem and default-deny network isolation) |
| `LEAF_SANDBOX_ALLOW_NETWORK` | `0` (disabled) | In `LEAF_SANDBOX_MODE=strict`, set to `1`/`true` on `leaf-execd` to explicitly allow network access instead of default-deny network isolation (Linux `bwrap --unshare-net` / macOS Seatbelt `(deny network*)`) |
| `LEAF_CONTAINER_ISOLATED` | Unset (`1` in official container) | Marks an outer hardened container boundary when running without nested `leaf-execd` |
| `LEAF_ADMISSION_MODE` | `local-concurrency` (`linux-psi-cgroup` on Linux with `LEAF_EXECD_SOCK`) | Turn admission controller mode |
| `LEAF_EXECD_SOCK` | Unset | Optional `leaf-execd` daemon socket for process-isolated execution (pair with `LEAF_SANDBOX_MODE=strict` to enable Linux `bwrap` / macOS Seatbelt OS sandboxing) |
| `LEAF_TOOL_RETENTION_DAYS` | `14` | Days to retain tool trace artifacts before cleanup |
| `LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY` | Unset (`0`, disabled) | Must be set to `1` to allow loading a custom selector via `LEAF_RUNTIME_POLICY_MODULE`; enable only for trusted local modules |
| `LEAF_RUNTIME_POLICY_MODULE` | Unset | Path or `file://` URL to a custom ESM module exporting a `RuntimeSelectorPolicy` (ignored unless `LEAF_ALLOW_DYNAMIC_RUNTIME_POLICY=1`) |

### Models, providers, and local CLI overrides

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_DEFAULT_MODEL` | From `policy.json` | Default model identifier (for example `openai/gpt-5` or `codex-cli/default`) |
| `LEAF_ACTIVE_PROVIDER` | Auto-detected | Active API provider kind (`openai`, `anthropic`, `gemini`, `custom`) |
| `LEAF_OPENAI_API_MODE` | `responses` | OpenAI wire protocol mode (`chat` or `responses`) |
| `LEAF_OLLAMA_BASE_URL` | `http://127.0.0.1:11434` (`http://host.docker.internal:11434` fallback in isolated containers) | Base URL of an Ollama server without `/api/tags` |
| `LEAF_CUSTOM_GATEWAY_BASE_URL` | Unset | Custom OpenAI/Anthropic-compatible API base URL |
| `LEAF_CUSTOM_GATEWAY_API_KEY` | Unset | API key for the custom gateway endpoint (prefer `provider-keys.json` via `leaf setup --api-key-stdin`) |
| `LEAF_<CLI>_BIN` | Found on `PATH` | Override executable path for a coding CLI (`LEAF_CLAUDE_BIN`, `LEAF_CODEX_BIN`, `LEAF_AGY_BIN`, `LEAF_OPENCODE_BIN`, `LEAF_DEVIN_BIN`, `LEAF_KIMI_BIN`, `LEAF_PI_BIN`) |
| `LEAF_SKIP_SHELL_ENV_HYDRATION` | Unset | Set to `1` to skip login-shell environment hydration during CLI discovery |
| `LEAF_SKIP_CLI_AUTH_PROBE` | Unset | Set to `1` to skip live third-party CLI auth status subprocess probes |

### Execution nodes and container deployment

| Variable | Default | Purpose |
| --- | --- | --- |
| `LEAF_CONTROL_PLANE_URL` | Paired identity or `LEAF_GATEWAY_URL` | Control-plane HTTP/WebSocket URL for `leaf node` commands |
| `LEAF_NODE_ID` | Paired identity or hostname | Stable node identifier |
| `LEAF_NODE_MODE` | `remote-cas` when paired/URL given, else `local` | Execution node transport mode (`local` or `remote-cas`) |
| `LEAF_NODE_TOKEN` / `LEAF_NODE_TOKEN_FILE` | Unset | Execution node bearer credential (prefer `LEAF_NODE_TOKEN_FILE` with `0600` permissions) |
| `LEAF_NODE_IDENTITY_FILE` | `<data-dir>/remote-node-identity.json` | Path to `0600` paired node identity JSON |
| `LEAF_NODE_PRIVATE_KEY_FILE` | From identity file | Path to `0600` Ed25519 private key PEM for signed node requests |
| `LEAF_NODE_CAPABILITIES` | Auto-discovered | Comma-separated capability tags advertised by `leaf node connect` |
| `LEAF_IMAGE` / `LEAF_UID` / `LEAF_GID` / `LEAF_HOST_PORT` | `leaf-agent:local` / `10001` / `10001` / `3140` | Docker Compose image tag, container UID/GID, and host loopback port |
