FROM oven/bun:1.4.4

WORKDIR /workspace

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json bun.lock ./
COPY packages ./packages
COPY scripts ./scripts
COPY examples/basic-web/package.json ./examples/basic-web/package.json
COPY tools/terminal-bench-viewer/package.json ./tools/terminal-bench-viewer/package.json
COPY tools/protocol-codegen/package.json ./tools/protocol-codegen/package.json
COPY tools/prompt-cache-audit ./tools/prompt-cache-audit

RUN bun install --frozen-lockfile --ignore-scripts

ENTRYPOINT ["bun", "tools/prompt-cache-audit/scripts/run-audit.mjs"]
