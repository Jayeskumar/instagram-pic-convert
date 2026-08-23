# Build context is the REPO ROOT, not api/:
#   docker build -f api/Dockerfile -t reel-pictures-api .
FROM node:22-slim

# yt-dlp is the only external dependency. No ffmpeg: the browser cuts frames.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages yt-dlp \
 && apt-get purge -y python3-pip \
 && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY api/package.json ./package.json
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src
COPY api/server.js ./server.js

# Bundling the client makes this container the whole app. Harmless to drop if
# you only want the API — the server falls back to a JSON index.
COPY docs ./docs

ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
