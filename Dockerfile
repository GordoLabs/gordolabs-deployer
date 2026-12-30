# syntax=docker/dockerfile:1
# The Deployer as a server: one bundle, and the Terraform configuration it applies (docs/guide.md).
#
#   docker build -t gordolabs-deployer .
#
# No build secrets, and no install scripts run.
ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# The packageManager version in package.json.
RUN npm install -g --ignore-scripts pnpm@10.33.2
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN node build.mjs --server

# The Deployer looks for the next line in a repository before it offers to deploy itself from there, and builds this stage.
FROM ${NODE_IMAGE} AS deployer
LABEL org.opencontainers.image.source="https://github.com/GordoLabs/gordolabs-deployer" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="GordoLabs Deployer"
# Terraform and its providers check certificates against the system's own list.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=build /src/dist-server/ /app/
COPY terraform/ /app/terraform/
COPY locks/ /app/locks/
COPY LICENSE NOTICE /app/
ENV NODE_ENV=production \
    DRAFTMESH_BIND=0.0.0.0 \
    DRAFTMESH_PORT=4400 \
    DRAFTMESH_PUBLIC_ORIGIN=http://localhost:4400 \
    DRAFTMESH_DEPLOYER_DATA=/data
WORKDIR /data
VOLUME ["/data"]
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.DRAFTMESH_PORT||4400)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "/app/server.cjs"]
