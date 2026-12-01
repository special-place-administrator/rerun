FROM node:26-trixie-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN npm install -g corepack@0.36.0 && corepack enable
WORKDIR /app

FROM base AS build
COPY . .
RUN --mount=type=cache,id=rerun-pnpm-store,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store --filter rerun-engine...
RUN pnpm --filter @moldwright/contracts build && pnpm --filter rerun-engine build
RUN pnpm --filter rerun-engine deploy --prod /out

FROM debian:trixie-slim AS sandbox
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY apps/engine/sandbox/ /src/
RUN mkdir -p /out \
    && gcc -O2 -Wall -Wextra -Werror -static -o /out/mw-sbx /src/mw-sbx.c \
    && gcc -O2 -Wall -Wextra -Werror -static -o /out/mw-sbx-probe /src/mw-sbx-probe.c \
    && gcc -O2 -Wall -Wextra -Werror -static -o /out/mw-sbx-verify /src/mw-sbx-verify.c \
    && gcc -O2 -Wall -Wextra -Werror -o /tmp/mw-sbx-test /src/mw-sbx-test.c \
    && /tmp/mw-sbx-test

FROM base AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git jq tini xvfb openbox x11vnc xdotool thunar xfce4-terminal adwaita-icon-theme tint2 hsetroot maim bubblewrap libcap2-bin socat acl \
    && rm -rf /var/lib/apt/lists/*
RUN bwrap --help > /tmp/bwrap-help \
    && grep -q -e '--bind-fd FD DEST' /tmp/bwrap-help \
    && grep -q -e '--ro-bind-fd FD DEST' /tmp/bwrap-help \
    && rm /tmp/bwrap-help
RUN useradd --create-home --shell /bin/bash rerun && mkdir -p /data && chown rerun:rerun /data
RUN groupadd --gid 10002 coworker \
    && useradd --uid 10002 --gid coworker --no-create-home --shell /usr/sbin/nologin coworker \
    && usermod -aG coworker rerun \
    && test "$(id -u coworker)" = 10002 && test "$(id -g coworker)" = 10002 \
    && id -nG rerun | grep -qw coworker \
    && command -v setfacl
COPY --from=sandbox /out/mw-sbx /out/mw-sbx-probe /out/mw-sbx-verify /usr/local/libexec/
RUN chown root:rerun /usr/local/libexec/mw-sbx && chmod 0750 /usr/local/libexec/mw-sbx && setcap cap_setuid,cap_setgid=ep /usr/local/libexec/mw-sbx && chown root:root /usr/local/libexec/mw-sbx-probe && chmod 0755 /usr/local/libexec/mw-sbx-probe && chown root:root /usr/local/libexec/mw-sbx-verify && chmod 0755 /usr/local/libexec/mw-sbx-verify
RUN install -d -o rerun -g rerun -m 0711 /run/mw-sbx
RUN test "$(getent passwd 10002 | cut -d: -f1)" = coworker && test "$(getent group 10002 | cut -d: -f1)" = coworker
COPY --from=build --chown=rerun:rerun /out /app
COPY --chmod=755 apps/engine/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --chmod=755 apps/engine/scripts/ /opt/entrypoint-selftest/
RUN ["/usr/bin/env", "RERUN_API_KEY=dummy", "/usr/local/bin/docker-entrypoint.sh", "/opt/entrypoint-selftest/entrypoint-selftest.sh"]
RUN --mount=type=tmpfs,target=/run/selftest-key ["/bin/sh", "-c", "printf 'dummy\\n' > /run/selftest-key/key && exec env -u RERUN_API_KEY RERUN_API_KEY_FILE=/run/selftest-key/key /usr/local/bin/docker-entrypoint.sh /opt/entrypoint-selftest/entrypoint-selftest.sh"]
RUN npx --yes patchright@1.63.0 install-deps chromium && rm -rf /var/lib/apt/lists/*
RUN npm install -g "@openai/codex@0.166.0"
USER rerun
RUN cd /app && npx patchright install --no-shell chromium
ENV PATH="/home/rerun/.local/bin:${PATH}" \
    NODE_ENV=production \
    RERUN_DATA_DIR=/data \
    RERUN_HOST=0.0.0.0 \
    RERUN_PORT=3000 \
    RERUN_CODEX_PATH=/usr/local/bin/codex
VOLUME /data
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "dist/cli/bin.js", "run"]
