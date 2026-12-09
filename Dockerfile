FROM node:22-alpine

WORKDIR /app

# No dependencies to install — the app only uses Node built-ins.
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# SQLite lives here; mount a volume so it survives container restarts.
RUN mkdir -p /app/data && chown -R node:node /app
VOLUME ["/app/data"]

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/app/data

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
