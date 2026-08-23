import express from 'express';
import archiver from 'archiver';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { fetchReel, findBinary, resolveVideoUrl } from './src/resolver.js';
import { extractFrames, MAX_FRAMES } from './src/frames.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORK_DIR = path.join(__dirname, 'work');
const PORT = process.env.PORT || 3000;
const JOB_TTL_MS = 60 * 60 * 1000; // keep extracted frames around for an hour
const MAX_CONCURRENT = 2;

let running = 0;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- helpers ---------- */

/** Parse an optional integer query param, or null if absent/out of range. */
function clampInt(raw, min, max) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(max, Math.max(min, n));
}

const JOB_ID_RE = /^[a-f0-9-]{36}$/;
const FILE_RE = /^(frame|thumb)_\d{4}\.(jpg|png)$/;

function jobDirFor(id) {
  if (!JOB_ID_RE.test(id)) return null;
  const dir = path.join(WORK_DIR, id);
  return existsSync(dir) ? dir : null;
}

/** Resolve a frame/thumb path, refusing anything that escapes the job dir. */
function safeAsset(jobId, kind, file) {
  const dir = jobDirFor(jobId);
  if (!dir || !FILE_RE.test(file)) return null;
  const full = path.join(dir, kind, file);
  if (!full.startsWith(path.join(dir, kind) + path.sep)) return null;
  return existsSync(full) ? full : null;
}

async function cleanupOldJobs() {
  try {
    const entries = await fs.readdir(WORK_DIR, { withFileTypes: true });
    const now = Date.now();
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(WORK_DIR, e.name);
      const stat = await fs.stat(dir).catch(() => null);
      if (stat && now - stat.mtimeMs > JOB_TTL_MS) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  } catch { /* work dir may not exist yet */ }
}

/* ---------- routes ---------- */

/**
 * URL-only resolution for the static (GitHub Pages) client. Returns a few
 * hundred bytes of JSON and nothing else — the browser downloads the video
 * straight from Instagram's CDN and cuts the frames itself.
 * Open CORS: this endpoint is meant to be called from another origin.
 */
app.get('/api/resolve', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const url = (req.query.url || '').toString().trim();
  if (!url) return res.status(400).json({ error: 'Paste an Instagram reel link first.' });
  try {
    const out = await resolveVideoUrl(url);
    res.json(out);
  } catch (err) {
    res.status(502).json({ error: err?.message || 'Could not resolve that link.' });
  }
});

/**
 * Stream the reel's video bytes back to the browser with permissive CORS.
 * Instagram's CDN sends no Access-Control-Allow-Origin, which taints any
 * canvas drawn from it — proxying through here is what makes client-side
 * frame extraction possible at all. No ffmpeg, no disk: bytes in, bytes out.
 */
app.get('/api/video', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const url = (req.query.url || '').toString().trim();
  if (!url) return res.status(400).json({ error: 'Missing reel link.' });

  try {
    const { videoUrl } = await resolveVideoUrl(url);
    const upstream = await fetch(videoUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
    });
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ error: `CDN refused the video (HTTP ${upstream.status}).` });
    }
    res.set('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    const len = upstream.headers.get('content-length');
    if (len) res.set('Content-Length', len);
    res.set('Cache-Control', 'private, max-age=600');
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).json({ error: err?.message || 'Could not fetch that video.' });
    }
  }
});

app.get('/api/health', (_req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json({
    ytdlp: !!findBinary('yt-dlp'),
    ffmpeg: !!findBinary('ffmpeg'),
    ffprobe: !!findBinary('ffprobe'),
    maxFrames: MAX_FRAMES,
  });
});

/**
 * Extraction streams its progress over SSE — the download + decode can take
 * a while and a silent spinner is a bad look.
 */
app.get('/api/extract', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const send = (event, data) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const log = (message) => send('log', { message });

  const url = (req.query.url || '').toString().trim();
  if (!url) {
    send('error', { message: 'Paste an Instagram reel link first.' });
    return res.end();
  }
  if (running >= MAX_CONCURRENT) {
    send('error', { message: 'Another extraction is already running. Try again in a moment.' });
    return res.end();
  }

  const opts = {
    mode: ['interval', 'count', 'scene'].includes(req.query.mode) ? req.query.mode : 'interval',
    fps: Number(req.query.fps) || 1,
    count: Number(req.query.count) || 20,
    sceneThreshold: Number(req.query.sceneThreshold) || 0.3,
    format: req.query.format === 'png' ? 'png' : 'jpg',
    // API-only knob (the UI never sends it). Clamped so a hand-crafted value
    // can't hand ffmpeg a negative or absurd scale target.
    maxWidth: clampInt(req.query.maxWidth, 120, 4096),
  };

  const jobId = crypto.randomUUID();
  const jobDir = path.join(WORK_DIR, jobId);
  running++;
  let aborted = false;
  req.on('close', () => { aborted = true; });

  try {
    await fs.mkdir(jobDir, { recursive: true });

    log('Resolving the link...');
    const { file, meta, shortcode } = await fetchReel(url, jobDir, log);
    if (aborted) throw new Error('cancelled');

    log('Reel downloaded. Reading video info...');
    const { frames, info, truncated } = await extractFrames(file, jobDir, opts, log);

    // The source video is only an intermediate; the frames are the product.
    await fs.rm(file, { force: true });

    send('done', {
      jobId,
      shortcode,
      truncated,
      format: opts.format,
      meta: { ...meta, ...info },
      frames: frames.map((f) => ({
        index: f.index,
        time: f.time,
        bytes: f.bytes,
        thumbUrl: `/api/job/${jobId}/thumb/${f.thumb}`,
        viewUrl: `/api/job/${jobId}/frame/${f.file}`,
        downloadUrl: `/api/job/${jobId}/download/${f.file}`,
      })),
      zipUrl: `/api/job/${jobId}/zip`,
    });
  } catch (err) {
    await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    if (!aborted) {
      send('error', { message: err?.message || 'Something went wrong.' });
    }
  } finally {
    running--;
    res.end();
  }
});

app.get('/api/job/:id/thumb/:file', (req, res) => {
  const p = safeAsset(req.params.id, 'thumbs', req.params.file);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  createReadStream(p).pipe(res);
});

app.get('/api/job/:id/frame/:file', (req, res) => {
  const p = safeAsset(req.params.id, 'frames', req.params.file);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=3600');
  createReadStream(p).pipe(res);
});

app.get('/api/job/:id/download/:file', (req, res) => {
  const p = safeAsset(req.params.id, 'frames', req.params.file);
  if (!p) return res.status(404).end();
  const name = `${req.query.name || req.params.file}`.replace(/[^\w.-]/g, '_');
  res.download(p, name);
});

app.get('/api/job/:id/zip', async (req, res) => {
  const dir = jobDirFor(req.params.id);
  if (!dir || !existsSync(path.join(dir, 'frames'))) return res.status(404).end();
  const base = `${req.query.name || 'reel-pictures'}`.replace(/[^\w.-]/g, '_');

  res.attachment(`${base}.zip`);
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', () => res.destroy());
  archive.pipe(res);
  archive.directory(path.join(dir, 'frames'), false);
  await archive.finalize();
});

/* ---------- boot ---------- */

await fs.mkdir(WORK_DIR, { recursive: true });
await cleanupOldJobs();
setInterval(cleanupOldJobs, 10 * 60 * 1000).unref();

app.listen(PORT, () => {
  const missing = ['yt-dlp', 'ffmpeg', 'ffprobe'].filter((b) => !findBinary(b));
  console.log(`\n  Reel → Pictures running at http://localhost:${PORT}\n`);
  if (missing.length) console.log(`  ⚠ missing tools: ${missing.join(', ')}\n`);
});
