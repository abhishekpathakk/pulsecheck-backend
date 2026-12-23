# syntax=docker/dockerfile:1

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
# Take security fixes released since the base image was built, and drop package managers the app never uses.
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn* /opt/yarn*
# Inside a container, 127.0.0.1 is unreachable from outside, so listen on every interface.
ENV NODE_ENV=production HOST=0.0.0.0
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY src ./src
# Numeric, so that Kubernetes can verify runAsNonRoot. 1000 is the node user.
USER 1000
EXPOSE 3000
# One image, three uses. The worker runs "node src/worker.ts". Migrations run
# "node node_modules/node-pg-migrate/bin/node-pg-migrate.js up -m migrations".
CMD ["node", "src/api.ts"]
