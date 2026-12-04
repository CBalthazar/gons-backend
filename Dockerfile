FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY . .
# prisma.config.ts requires DATABASE_URL even for `generate`; a placeholder is enough (no DB connection is made)
RUN DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder" npx prisma generate && npm run build

FROM node:22-alpine
RUN addgroup -S nonroot \
    && adduser -S nonroot -G nonroot
USER nonroot

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# keep the full node_modules (incl. generated Prisma client + prisma CLI for `migrate deploy`)
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
# needed by `prisma migrate deploy` at start (reads DATABASE_URL from the runtime env)
COPY --from=build /app/prisma.config.ts ./prisma.config.ts
EXPOSE 3000
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/server.js"]
