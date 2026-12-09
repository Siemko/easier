# syntax=docker/dockerfile:1
FROM oven/bun:1-alpine
RUN apk add --no-cache git unzip
WORKDIR /app

COPY package.json bun.lock tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/db/package.json packages/db/
COPY packages/varlock-bridge/package.json packages/varlock-bridge/
COPY packages/aws-reconciler/package.json packages/aws-reconciler/
COPY apps/control-plane/package.json apps/control-plane/

RUN bun install --production

COPY packages/schema packages/schema
COPY packages/db packages/db
COPY packages/varlock-bridge packages/varlock-bridge
COPY packages/aws-reconciler packages/aws-reconciler
COPY apps/control-plane apps/control-plane

ENV CONTROL_PLANE_PORT=4000
ENV EASIER_DEV_DIR=/tmp/easier-dev
EXPOSE 4000
CMD ["bun", "apps/control-plane/src/index.ts"]
