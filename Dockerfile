# Pulse backend (Node 20). Built on the server from the uploaded source (deploy/deploy.sh).
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
EXPOSE 3000
USER node
CMD ["node", "src/app.js"]
