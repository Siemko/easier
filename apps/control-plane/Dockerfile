# syntax=docker/dockerfile:1
FROM oven/bun:1-alpine
RUN apk add --no-cache git
WORKDIR /app

COPY package.json bun.lock tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/templates/package.json packages/templates/
COPY packages/varlock-bridge/package.json packages/varlock-bridge/
COPY packages/aws-reconciler/package.json packages/aws-reconciler/
COPY apps/control-plane/package.json apps/control-plane/

RUN bun install --production

COPY packages/schema packages/schema
COPY packages/templates packages/templates
COPY packages/varlock-bridge packages/varlock-bridge
COPY packages/aws-reconciler packages/aws-reconciler
COPY apps/control-plane apps/control-plane
# Operator scripts run as one-off tasks of the control plane's task definition (docs/operations).
COPY scripts/ops scripts/ops

# The version `/healthz` reports (the Deploy workflow passes cp_version); a local build reports package.json's.
ARG EASIER_VERSION=
ENV EASIER_VERSION=$EASIER_VERSION
ENV CONTROL_PLANE_PORT=4000
ENV EASIER_DEV_DIR=/tmp/easier-dev
USER bun
EXPOSE 4000
CMD ["bun", "apps/control-plane/src/index.ts"]
