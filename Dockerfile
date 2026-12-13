# ============================================================
#  GestiPro — Application de gestion clients, ventes & dettes
#  Image de production : Node 20 Alpine (légère)
#  Build :  docker build -t gestipro .
#  Run  :  docker run -d -p 3000:3000 -v gestipro_data:/app/data --env-file .env gestipro
# ============================================================

FROM node:20-alpine

# Métadonnées
LABEL app="gestipro" \
      description="Gestion des clients, ventes, factures, paiements et dettes" \
      maintainer="GestiPro"

# Variables par défaut (surchargables par --env-file / -e)
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data

WORKDIR /app

# 1) Dépendances (le projet n'en a aucune, mais on valide le lockfile)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts || npm install --omit=dev --ignore-scripts

# 2) Code applicatif
COPY server.mjs index.html ./

# 3) Dossier de données persistant + droits pour l'utilisateur non-root
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 3000

# Healthcheck : l'API doit répondre
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 || exit 1

CMD ["node", "server.mjs"]
