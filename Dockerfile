# SelfCRM Retail в одном контейнере: Node отдаёт API и собранный клиент.
# Сборка и запуск разделены: в финальный образ не попадают dev-зависимости
# и исходники, только сервер, статика и production-модули.

FROM node:22-slim AS build
WORKDIR /app

# Сначала только манифесты — слой с node_modules переиспользуется,
# пока не менялись зависимости.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY shared ./shared
COPY server ./server
COPY src ./src
COPY public ./public

RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
ARG APP_VERSION=dev
LABEL org.opencontainers.image.title="SelfCRM Retail" \
      org.opencontainers.image.description="Браузерная CRM для ритейла: касса, склад, клиенты и отчёты" \
      org.opencontainers.image.source="https://github.com/doc9830/SelfCRM_Retail" \
      org.opencontainers.image.version="${APP_VERSION}"
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    SELCRM_DATA_DIR=/data \
    SELCRM_HEALTH_PORT=3001

WORKDIR /app
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/server-dist ./server-dist
COPY --from=build --chown=node:node /app/dist ./dist

# Приложение не должно работать от root. Каталог данных создаётся заранее
# с владельцем node (uid 1000); при bind-mount ./data владелец на хосте
# должен совпадать — в compose для этого есть SELCRM_UID/SELCRM_GID.
RUN mkdir -p /data && chown -R node:node /data
USER node

# База лежит вне контейнера: пересборка образа не стирает данные.
VOLUME ["/data"]
# 3000 — интерфейс (HTTPS, если смонтирован сертификат), 3001 — healthcheck.
EXPOSE 3000 3001

# Проверка живости без curl (в slim-образе его нет). Идёт по отдельному
# HTTP-порту: https://127.0.0.1 не проходит проверку имени сертификата.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.SELCRM_HEALTH_PORT||process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server-dist/server/index.js"]
