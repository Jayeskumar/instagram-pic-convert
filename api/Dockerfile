# Build context is the REPO ROOT, not api/:
#   docker build -f api/Dockerfile -t reel-pictures-api .
FROM node:22-slim

# yt-dlp is the only external dependency — no ffmpeg, since the browser cuts
# the frames. Pip and its deps are deliberately left in place: purging them
# saves ~15 MB and risks removing something yt-dlp needs at runtime.
# The version call makes a broken install fail the build, not the first request.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 python3-pip ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages yt-dlp \
 && rm -rf /var/lib/apt/lists/* \
 && yt-dlp --version

WORKDIR /app

# Mirror the repo layout exactly. server.js imports '../src/resolver.js', so
# api/ must stay nested — flattening it sends that import to /src and the
# container dies on startup.
COPY api/package.json api/package-lock.json ./api/
RUN npm ci --omit=dev --prefix ./api && npm cache clean --force

COPY src ./src
COPY api/server.js ./api/server.js

# Bundling the client makes this container the whole app. Drop this line if you
# only want the API — the server falls back to a JSON index.
COPY docs ./docs

# Hosts that inject their own PORT (Render, Cloud Run, Fly) override this.
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080

USER node
CMD ["node", "api/server.js"]
