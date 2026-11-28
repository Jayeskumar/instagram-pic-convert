/**
 * Reel → Pictures : resolver API
 *
 * Deliberately small. It does two things:
 *   1. turn an instagram.com link into a direct video URL (yt-dlp)
 *   2. stream those bytes back with permissive CORS headers
 *
 * Why (2) exists: Instagram's CDN sends no Access-Control-Allow-Origin, so a
 * browser that loads the video directly gets a *tainted* canvas and cannot
 * read pixels back. Proxying the bytes is what lets the static client cut
 * frames itself. No ffmpeg, no disk, no state.
 */
import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveVideoUrl, findBinary } from '../src/resolver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 8080;
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT) || 4;
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 20;   // requests…
const RATE_WINDOW_MS = 10 * 60 * 1000;                     // …per IP per 10 min

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

let running = 0;
const hits = new Map();

/** Fixed-window per-IP counter. Good enough for a hobby deployment. */
function rateLimited(req) {
  const now = Date.now();
  const ip = req.ip || 'unknown';
  const rec = hits.get(ip);
  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_LIMIT;
}

// Keep the counter map from growing without bound.
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of hits) if (now > rec.reset) hits.delete(ip);
}, RATE_WINDOW_MS).unref();

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// If the static client was bundled in, serve it from the same origin — then a
// single container is the whole app and the page auto-detects its own API.
const CLIENT_DIR = [
  path.join(__dirname, 'docs'),        // container layout (Dockerfile copies it here)
  path.join(__dirname, '..', 'docs'),  // repo layout, for local development
].find((dir) => existsSync(path.join(dir, 'index.html')));
const hasClient = Boolean(CLIENT_DIR);
if (hasClient) app.use(express.static(CLIENT_DIR));

app.get('/', (_req, res) => {
  if (hasClient) return res.sendFile(path.join(CLIENT_DIR, 'index.html'));
  res.json({ service: 'reel-pictures-api', endpoints: ['/api/health', '/api/resolve', '/api/video'] });
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, ytdlp: !!findBinary('yt-dlp') });
});

app.get('/api/resolve', async (req, res) => {
  if (rateLimited(req)) return res.status(429).json({ error: 'Too many requests — try again shortly.' });
  const url = (req.query.url || '').toString().trim();
  if (!url) return res.status(400).json({ error: 'Paste an Instagram reel link first.' });
  try {
    res.json(await resolveVideoUrl(url));
  } catch (err) {
    res.status(502).json({ error: err?.message || 'Could not resolve that link.' });
  }
});

app.get('/api/video', async (req, res) => {
  if (rateLimited(req)) return res.status(429).json({ error: 'Too many requests — try again shortly.' });
  if (running >= MAX_CONCURRENT) {
    return res.status(503).json({ error: 'Busy right now — try again in a moment.' });
  }
  const url = (req.query.url || '').toString().trim();
  if (!url) return res.status(400).json({ error: 'Paste an Instagram reel link first.' });

  running++;
  try {
    const { videoUrl } = await resolveVideoUrl(url);
    const upstream = await fetch(videoUrl, { headers: { 'User-Agent': UA } });
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ error: `Instagram's CDN refused the video (HTTP ${upstream.status}).` });
    }
    // A login wall or rate-limit page can arrive as a 200. Don't hand HTML to
    // a <video> element; it only surfaces as an opaque "error 4".
    const type = upstream.headers.get('content-type') || '';
    if (/^(text\/|application\/json)/i.test(type)) {
      upstream.body.cancel().catch(() => {});
      return res.status(502).json({
        error: 'Instagram sent a web page instead of the video (likely a login wall or rate limit). Try again later.',
      });
    }
    res.set('Content-Type', type || 'video/mp4');
    const len = upstream.headers.get('content-length');
    if (len) res.set('Content-Length', len);
    res.set('Cache-Control', 'public, max-age=600');
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: err?.message || 'Could not fetch that video.' });
  } finally {
    running--;
  }
});

app.listen(PORT, () => {
  console.log(`reel-pictures-api listening on :${PORT}${hasClient ? ' (serving the static client too)' : ''}`);
  if (!findBinary('yt-dlp')) console.warn('WARNING: yt-dlp not found — /api/resolve and /api/video will fail.');
});
