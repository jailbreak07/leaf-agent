# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS builder
WORKDIR /build
COPY package.json package-lock.json ./
COPY packages ./packages
COPY apps/console/package.json ./apps/console/
COPY apps/desktop/package.json ./apps/desktop/
RUN npm ci --no-audit --no-fund

COPY apps/console ./apps/console
COPY scripts/build-console.mjs scripts/build-dist.mjs ./scripts/
RUN LEAF_REQUIRE_CTX_BUNDLE=1 npm run build \
    && find packages -maxdepth 2 -type d \( -name src -o -name test \) -exec rm -rf {} +
COPY skills ./skills
RUN rm -rf ./skills/.optional ./skills/discovery/examples.md

# Install only server workspaces and production dependencies.
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /build
COPY package.json package-lock.json ./
COPY --from=builder /build/packages ./packages
RUN npm ci --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE} AS runtime

ARG LEAF_UID=10001
ARG LEAF_GID=10001

LABEL org.opencontainers.image.title="Leaf Agent" \
      org.opencontainers.image.description="Self-hosted Leaf Agent server" \
      org.opencontainers.image.licenses="Apache-2.0"

# Minimal runtime OS dependencies only: TLS trust store, git for worktree/repo operations,
# ripgrep for fast workspace search, and ffmpeg for video keyframe extraction.
# The health check uses Node 24's built-in fetch().
# Handles pre-existing UID/GID collisions cleanly (e.g. base image `node` 1000:1000 when
# operators build with LEAF_UID=1000 / LEAF_GID=1000) while refusing root (0).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       ffmpeg \
       git \
       ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system user.name "Leaf Agent" \
    && git config --system user.email "noreply@leafagent.app" \
    && test "${LEAF_UID}" != "0" && test "${LEAF_GID}" != "0" \
    && existing_user="$(getent passwd "${LEAF_UID}" | cut -d: -f1 || true)" \
    && if [ -n "${existing_user}" ] && [ "${existing_user}" != "leaf" ]; then userdel -r "${existing_user}" 2>/dev/null || userdel "${existing_user}"; fi \
    && existing_group="$(getent group "${LEAF_GID}" | cut -d: -f1 || true)" \
    && if [ -n "${existing_group}" ] && [ "${existing_group}" != "leaf" ]; then groupdel "${existing_group}" 2>/dev/null || true; fi \
    && if ! getent group "${LEAF_GID}" >/dev/null 2>&1; then groupadd --gid "${LEAF_GID}" --system leaf; fi \
    && if ! getent passwd "${LEAF_UID}" >/dev/null 2>&1; then \
         useradd --uid "${LEAF_UID}" --gid "${LEAF_GID}" --system \
           --home-dir /var/lib/leaf --shell /usr/sbin/nologin --no-create-home leaf; \
       fi \
    && install -d -o "${LEAF_UID}" -g "${LEAF_GID}" -m 0700 \
       /var/lib/leaf \
       /var/lib/leaf/workspaces \
       /var/lib/leaf/.cache

WORKDIR /app

# Application files stay owned by root:root (read-only to the non-root runtime user).
COPY LICENSE /app/LICENSE
COPY docs/THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md
COPY --from=dependencies /build/package.json /app/package.json
COPY --from=dependencies /build/node_modules /app/node_modules
COPY --from=dependencies /build/packages /app/packages
COPY --from=builder /build/skills /app/skills
COPY --from=builder /build/apps/console/dist /app/apps/console/dist

RUN chmod 0755 /app/packages/cli/bin/leaf.mjs /app/packages/cli/bin/leaf-agent.mjs /app/packages/cli/bin/ctx /app/packages/cli/bin/ctx.mjs \
    && if [ -f /app/packages/harness/bin/leaf-oar-launcher ]; then chmod 0755 /app/packages/harness/bin/leaf-oar-launcher; fi \
    && ln -sf /app/packages/cli/bin/leaf.mjs /usr/local/bin/leaf \
    && ln -sf /app/packages/cli/bin/leaf-agent.mjs /usr/local/bin/leaf-agent \
    && ln -sf /app/packages/cli/bin/ctx /usr/local/bin/ctx

# Persistent state lives on the named volume. Keep sockets and temporary files on tmpfs.
# Concurrency defaults (1 runner / 4 concurrent turns) match .env.example for a single-container
# budget (bare-metal `leaf up --mode server` defaults to 3 runners / 8 concurrent turns each).
ENV NODE_ENV=production \
    HOME=/var/lib/leaf \
    TMPDIR=/tmp \
    XDG_CONFIG_HOME=/var/lib/leaf/.config \
    XDG_DATA_HOME=/var/lib/leaf/.local/share \
    GIT_AUTHOR_NAME="Leaf Agent" \
    GIT_AUTHOR_EMAIL="noreply@leafagent.app" \
    GIT_COMMITTER_NAME="Leaf Agent" \
    GIT_COMMITTER_EMAIL="noreply@leafagent.app" \
    LEAF_MODE=server \
    LEAF_PROCESS_MODEL=multi \
    LEAF_DATA_DIR=/var/lib/leaf \
    LEAF_STATE_DB=/var/lib/leaf/state.db \
    LEAF_TRACES_DIR=/var/lib/leaf/traces \
    LEAF_KERNEL_SOCK=/tmp/leaf/kernel.sock \
    LEAF_CTX_PROXY_DIR=/tmp/leaf-ctx-proxy \
    LEAF_DELEGATE_HOMES_DIR=/tmp/leaf-delegate-homes \
    LEAF_GATEWAY_HOST=0.0.0.0 \
    LEAF_GATEWAY_PORT=3140 \
    LEAF_CONSOLE_DIST_DIR=/app/apps/console/dist \
    LEAF_SKILLS_DIR=/app/skills \
    LEAF_RUNNER_POOL_SIZE=1 \
    LEAF_RUNNER_MAX_CONCURRENCY=4 \
    LEAF_SANDBOX_MODE=lightweight \
    LEAF_CONTAINER_ISOLATED=1 \
    LEAF_ADMISSION_MODE=local-concurrency \
    LEAF_TOOL_RETENTION_DAYS=14 \
    LEAF_BUILD_ID=leaf-container \
    NO_UPDATE_NOTIFIER=1

VOLUME ["/var/lib/leaf"]
EXPOSE 3140

USER ${LEAF_UID}:${LEAF_GID}

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const port = process.env.LEAF_GATEWAY_PORT || '3140'; fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))).then((b) => process.exit(b && b.ok === true ? 0 : 1)).catch(() => process.exit(1));"]

STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/app/packages/cli/bin/leaf.mjs"]
CMD ["up", "--mode", "server", "--json"]
