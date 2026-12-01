# One codebase for every TS SDK version under test: DBOS_VERSION picks the exact @dbos-inc/dbos-sdk release.
FROM node:24-alpine
ARG DBOS_VERSION=5.7.0
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund --omit=dev --save-exact "@dbos-inc/dbos-sdk@${DBOS_VERSION}" \
 && npm cache clean --force \
 && npm ls @dbos-inc/dbos-sdk
COPY app.ts fake.ts ./
ENV NODE_ENV=production
USER node
CMD ["node", "app.ts"]
