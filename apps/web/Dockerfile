# Build context is the repository root: docker build -f apps/web/Dockerfile .
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter @my-wife/web...
ENV NEXT_OUTPUT=standalone
ARG GATEWAY_URL
ENV GATEWAY_URL=$GATEWAY_URL
RUN pnpm --filter @my-wife/web build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3100 HOSTNAME=0.0.0.0
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public
EXPOSE 3100
CMD ["node", "--max-old-space-size=192", "apps/web/server.js"]
