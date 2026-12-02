# Sovereign all-in-one server: client page, stateless DIA fixing oracle, bilateral RFQ desk,
# and keyless settler. Only the page port (4180) is exposed publicly; oracle, desk, and
# settler listen strictly on loopback inside the container.
#
# Mount persistent storage at /data and route traffic to port 4180.
FROM node:22-alpine
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile
COPY . .
ENV SOVEREIGN_DATA_DIR=/data PAGE_PORT=4180 PORT=4180
EXPOSE 4180
HEALTHCHECK --start-period=60s CMD sh -c 'wget -q -O /dev/null http://127.0.0.1:${PAGE_PORT:-4180}/healthz' || exit 1
CMD ["node", "scripts/server.mjs"]
