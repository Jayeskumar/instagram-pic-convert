# Reel → Pictures

Turn an Instagram Reel into picture-by-picture frames you can view and
download — one at a time, or all at once as a ZIP.

The frontend is **static** and hosts on GitHub Pages. Frames are cut **in the
browser** with a canvas: nothing is uploaded, and no server does any image work.

---

## Two ways to use it

| | Needs a server? | How |
| --- | --- | --- |
| **Paste a reel link** | Yes — a tiny resolver API | Instagram's CDN blocks browsers from reading video pixels (see below) |
| **Drop in a video file** | **No** | Works on plain GitHub Pages with nothing else deployed |

### Why the link route needs a helper

Instagram's CDN sends **no `Access-Control-Allow-Origin` header**. A browser can
happily *play* the video, but the moment you draw it to a canvas the canvas is
**tainted** and `toBlob()` refuses to produce an image. That's a browser security
rule, not a bug to code around.

The resolver API exists purely to sidestep that: it asks yt-dlp for the direct
video URL and streams the bytes back with CORS headers attached. It runs no
ffmpeg, writes nothing to disk, and holds no state — bytes in, bytes out.

```
[ GitHub Pages ]  static frontend
       │  1. GET /api/video?url=<reel link>
       ▼
[ resolver API ]  yt-dlp → CDN URL → stream bytes back with CORS
       │  2. video/mp4 (~3 MB for a 16s reel)
       ▼
[ browser ]  <video> seek → canvas.drawImage → toBlob
             → grid, lightbox, per-frame download, JSZip
```

---

## Deploying

### 1. Frontend → GitHub Pages

Push the repo, then in **Settings → Pages** choose:

- **Source:** Deploy from a branch
- **Branch:** `main`, folder **`/docs`**

That's it — no build step, no Actions workflow. The page works immediately in
file-drop mode.

### 2. Resolver API → Render (or any Docker host)

**Render, via the blueprint:** New → Blueprint → pick this repo. It reads
`render.yaml` and builds the service. Render injects `PORT`; the server
honours it. Health check is `/api/health`.

One thing to expect on Render's **free** plan: the service **sleeps after 15
minutes** of no traffic, so the first request after an idle spell cold-starts.
Add the ~10s yt-dlp needs and the first paste can take up to a minute — the
page shows "Asking the resolver for the video…" the whole time, so it looks
slow rather than broken. Paid plans don't sleep.

### Any Docker host

Build from the **repo root** (the image needs `src/` as well as `api/`):

```bash
docker build -f api/Dockerfile -t reel-pictures-api .
```

```bash
docker run -p 8080:8080 reel-pictures-api
```

The image is Node + yt-dlp only — no ffmpeg — so it stays small and fits
comfortably in free tiers (Cloud Run, Fly.io, Render, Hugging Face Spaces).
It reads `PORT` from the environment, which is what those platforms set.

**The image also bundles the static client**, so this one container is the
whole app: open it in a browser and the page finds its own API automatically,
with nothing to configure. Use GitHub Pages only if you'd rather host the
frontend separately.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `RATE_LIMIT` | `20` | Requests per IP per 10 minutes |
| `MAX_CONCURRENT` | `4` | Simultaneous video streams |

### 3. Point one at the other

Open the published page, expand **Resolver API**, paste the deployed URL, and
hit **Save & test**. It's stored in `localStorage`, so each visitor sets it once.

---

## Running locally

```bash
npm install
npm start
```

<http://localhost:3000> serves the **original server-side app** — the one that
does the whole job with yt-dlp + ffmpeg and hands back finished frames. It needs
both tools present:

```bash
brew install yt-dlp ffmpeg
```

To work on the static client instead, serve `docs/` on its own port and point it
at `http://localhost:3000`:

```bash
python3 -m http.server 4000 --directory docs
```

---

## Slicing modes

| Mode | What it does |
| --- | --- |
| **Every N seconds** | A picture at a fixed rate — 4 per second down to one every 5 seconds |
| **Fixed number** | N pictures spread evenly across the whole clip |
| **Only scene changes** | Samples a small copy of the video 4×/second and flags sharp pixel changes. A 1-second minimum gap keeps a single fade from registering as several cuts. |

Output is JPG (quality 0.95) or PNG, always at the video's full resolution.
Hover a picture for **Download**, click it for the full-size viewer (arrow keys
and `Esc` work), or take everything with **Download all (ZIP)**.

---

## Layout

| Path | Role |
| --- | --- |
| `docs/` | **Static client — this is what GitHub Pages serves.** Canvas extraction, scene detection, ZIP |
| `docs/vendor/jszip.min.js` | Vendored so the page has no external script dependency |
| `api/` | Deployable resolver: `server.js`, `Dockerfile`, rate limiting |
| `src/resolver.js` | Link parsing, share-link expansion, yt-dlp calls — shared by both servers |
| `src/frames.js` | ffmpeg extraction, used only by the local server-side app |
| `server.js` | Local full-service app (yt-dlp + ffmpeg + ZIP) |
| `public/` | Front end for that local app |
| `work/` | Frame output from the local app — swept hourly |

---

## Limits and honest caveats

- **Only public reels.** Private, age-restricted, or login-walled posts will
  report that Instagram withheld the video.
- **Cloud hosts get login-walled.** Instagram treats datacenter IP ranges with
  suspicion, so a deployed resolver is less reliable than one on a home
  connection. This is the main source of flakiness and there is no clean fix.
- **yt-dlp breaks periodically.** Meta changes the handshake; yt-dlp ships fixes
  within days. Rebuild the image to pick them up.
- **600 pictures max.** The app refuses a setting that would overshoot and says
  what to change.
- **Big reels use memory.** Frames are held as blobs in the tab; a few hundred
  full-resolution PNGs is a lot of RAM.
- Only grab reels you have the right to use — other people's posts are still
  their content.
