# 13-dic-2026: Node fijo y con parches (22.24.0, version de seguridad del 7-dic-2026).
# Antes Nixpacks ponia nodejs_20 (20.19.5), que ya no recibe parches.
FROM node:22.24.0-slim

RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Variables que Next mete en el codigo al compilar (Railway las pasa como build args).
ARG NEXT_PUBLIC_APP_URL
ARG RAILWAY_GIT_COMMIT_SHA
ENV NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL RAILWAY_GIT_COMMIT_SHA=$RAILWAY_GIT_COMMIT_SHA NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

COPY . .
# En el build no hay red privada de Railway: solo prisma generate y next build (sin BD).
RUN npx prisma generate && npm run build

# Arranque: db push + semillas y luego Next con tope de memoria y sin npm delante.
# Hace lo mismo que "npm run start:prod"; si cambias uno, cambia el otro.
CMD ["sh", "-c", "npx prisma db push --accept-data-loss --skip-generate && npx tsx prisma/seed.ts && npx tsx prisma/seed-demo.ts && exec node --max-old-space-size=192 node_modules/next/dist/bin/next start -p ${PORT:-3000}"]
