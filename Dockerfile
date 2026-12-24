# One image: the API + WebSocket hub, serving the PWA from the same origin.

# ---- web (React PWA)
FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- server
FROM node:22-alpine AS build
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev

# ---- run
FROM node:22-alpine
ENV NODE_ENV=production WEB_DIST=/app/web
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=web /web/dist ./web
COPY server/package.json ./
USER node
EXPOSE 8080
CMD ["node", "dist/index.js"]
