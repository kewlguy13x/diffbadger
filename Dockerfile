# One container: the API, the review worker and the built portal. State is a
# SQLite file plus the secret key under /data, which compose mounts as a volume.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json LICENSE NOTICE ./
RUN npm ci --no-audit
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit

FROM node:22-bookworm-slim
WORKDIR /app
ENV BIND=0.0.0.0 \
    PORT=3000 \
    DIFFBADGER_DATA=/data \
    NODE_ENV=production
COPY --from=production /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json LICENSE NOTICE ./
COPY src/shared src/shared
COPY src/server src/server
COPY src/release/abstract-logging-2.0.1.LICENSE src/release/
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
VOLUME /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node","--disable-warning=ExperimentalWarning","src/server/main.ts"]
