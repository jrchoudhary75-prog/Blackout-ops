# BLACKOUT multiplayer server — build context = project root se.
#   docker build -f mp-server/Dockerfile -t blackout .
# Layout container me: /app/server.js + /topdown-shooter.html (server parent folder serve karta hai)
FROM node:20-alpine
WORKDIR /app
COPY mp-server/package.json mp-server/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY mp-server/server.js ./server.js
COPY mp-server/auth.js ./auth.js
COPY mp-server/firestore.js ./firestore.js
COPY topdown-shooter.html /topdown-shooter.html
COPY manifest.webmanifest /manifest.webmanifest
COPY icon.svg /icon.svg
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
