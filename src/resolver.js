import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';

const execFileAsync = promisify(execFile);

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * Locate a binary: explicit env override first, then PATH, then the usual
 * Homebrew/Linux locations. The PATH walk is what makes this work inside a
 * container, where Homebrew paths don't exist.
 */
export function findBinary(name) {
  const override = process.env[`${name.toUpperCase().replace(/-/g, '_')}_PATH`];
  if (override && existsSync(override)) return override;

  const fromPath = (process.env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, name));

  const candidates = [
    ...fromPath,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/**
 * Instagram accepts a lot of link shapes. Share links (/share/...) are
 * redirect stubs, so anything we can't read a shortcode out of gets resolved
 * over the network before we give up.
 */
export function parseShortcode(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (!/(^|\.)instagram\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

export function isInstagramUrl(rawUrl) {
  try {
    return /(^|\.)instagram\.com$/i.test(new URL(rawUrl.trim()).hostname);
  } catch {
    return false;
  }
}

/**
 * Follow a /share/ stub (or any redirect) until a shortcode falls out.
 * Returns a null shortcode rather than throwing — yt-dlp gets a shot at the
 * raw link before we tell the user we're stuck.
 */
export async function expandShareLink(rawUrl) {
  const direct = parseShortcode(rawUrl);
  if (direct) return { url: rawUrl, shortcode: direct };

  let shortcode = null;
  try {
    const res = await fetch(rawUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    shortcode = parseShortcode(res.url || rawUrl);

    if (!shortcode) {
      // Some share stubs answer with an interstitial that carries the
      // canonical link in the markup rather than in a Location header.
      const html = await res.text().catch(() => '');
      const m =
        html.match(/instagram\.com\\?\/(?:reels?|p|tv)\\?\/([A-Za-z0-9_-]+)/) ||
        html.match(/"shortcode"\s*:\s*"([A-Za-z0-9_-]+)"/);
      if (m) shortcode = m[1];
    }
  } catch {
    // Network hiccup on the stub is not fatal; fall through to yt-dlp.
  }

  return shortcode
    ? { url: `https://www.instagram.com/reel/${shortcode}/`, shortcode }
    : { url: rawUrl, shortcode: null };
}

/** Primary path: yt-dlp writes the video straight to disk. */
async function downloadWithYtDlp(url, outDir, onLog) {
  const bin = findBinary('yt-dlp');
  if (!bin) throw new Error('yt-dlp is not installed');

  const outTemplate = path.join(outDir, 'source.%(ext)s');
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--user-agent', UA,
    '--retries', '3',
    '--socket-timeout', '20',
    '-f', 'bv*+ba/b',
    '--merge-output-format', 'mp4',
    '-o', outTemplate,
    '--print-json',
    url,
  ];
  onLog?.('Fetching the reel with yt-dlp...');
  const { stdout } = await execFileAsync(bin, args, {
    maxBuffer: 32 * 1024 * 1024,
    timeout: 180000,
  });

  let meta = {};
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (t.startsWith('{')) {
      try { meta = JSON.parse(t); break; } catch { /* keep scanning */ }
    }
  }

  // A merged download leaves `source.mp4`; if merging was skipped there may be
  // per-stream leftovers like `source.fdash-123v.mp4`, so prefer the merge
  // target and never pick the audio-only track.
  const files = await fs.readdir(outDir);
  const video =
    files.find((f) => f === 'source.mp4') ||
    files.find((f) => /^source\.[^.]*(mp4|mkv|webm|mov)$/i.test(f));
  if (!video) throw new Error('yt-dlp finished but produced no video file');

  return {
    file: path.join(outDir, video),
    meta: {
      id: meta.id || meta.display_id || null,
      title: meta.title || meta.description || null,
      uploader: meta.uploader || meta.channel || null,
      duration: meta.duration ?? null,
      width: meta.width ?? null,
      height: meta.height ?? null,
      thumbnail: meta.thumbnail ?? null,
    },
  };
}

/**
 * Fallback: read the public embed page and pull the CDN video URL out of it.
 * Less dependable than yt-dlp (Instagram rate-limits and A/B-tests this
 * markup), but it keeps the app usable when yt-dlp is missing.
 */
async function downloadViaEmbed(shortcode, outDir, onLog) {
  onLog?.('Trying Instagram embed fallback...');
  const endpoints = [
    `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
    `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
  ];

  let videoUrl = null;
  for (const ep of endpoints) {
    const res = await fetch(ep, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (!res.ok) continue;
    const html = await res.text();
    const m =
      html.match(/"video_url"\s*:\s*"([^"]+)"/) ||
      html.match(/property="og:video"\s+content="([^"]+)"/);
    if (m) {
      videoUrl = JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`).replace(/\\u0026|&amp;/g, '&');
      break;
    }
  }
  if (!videoUrl) {
    throw new Error(
      'Instagram did not hand over the video. This reel may be private, ' +
      'age-restricted, or Instagram is asking for a login.'
    );
  }

  const res = await fetch(videoUrl, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Video download failed (HTTP ${res.status})`);
  const file = path.join(outDir, 'source.mp4');
  await fs.writeFile(file, Buffer.from(await res.arrayBuffer()));
  return { file, meta: { title: null, uploader: null, duration: null, width: null, height: null } };
}

/** Resolve any Instagram link to a local video file. */
export async function fetchReel(rawUrl, outDir, onLog) {
  if (!isInstagramUrl(rawUrl)) {
    throw new Error('That does not look like an Instagram link.');
  }
  const { url, shortcode } = await expandShareLink(rawUrl);
  onLog?.(shortcode ? `Resolved reel ${shortcode}` : 'Handing the link to yt-dlp...');

  try {
    const out = await downloadWithYtDlp(url, outDir, onLog);
    return { ...out, shortcode: shortcode || out.meta.id || 'reel' };
  } catch (err) {
    const detail = (err.stderr || err.message || '').toString().trim();
    onLog?.(`yt-dlp route failed: ${detail.split('\n').pop()}`);

    if (!shortcode) {
      throw new Error(
        'Could not read a reel ID from that link. Open it in a browser and ' +
        'copy the full instagram.com/reel/... address, then try again.'
      );
    }
    const out = await downloadViaEmbed(shortcode, outDir, onLog);
    return { ...out, shortcode };
  }
}

/**
 * Resolve a reel link to a direct, browser-playable video URL — no download.
 * `-f b` picks a single progressive file (not split DASH streams) so a
 * <video> element can play it and a canvas can read pixels back.
 */
export async function resolveVideoUrl(rawUrl, onLog) {
  if (!isInstagramUrl(rawUrl)) {
    throw new Error('That does not look like an Instagram link.');
  }
  const bin = findBinary('yt-dlp');
  if (!bin) throw new Error('yt-dlp is not installed on the resolver host.');

  const { url, shortcode } = await expandShareLink(rawUrl);
  onLog?.(shortcode ? `Resolved reel ${shortcode}` : 'Asking yt-dlp for the video URL...');

  const FIELDS = '%(url)s\t%(width)s\t%(height)s\t%(duration)s\t%(uploader)s\t%(id)s\t%(title)s';
  const { stdout } = await execFileAsync(
    bin,
    [
      '--no-playlist', '--no-warnings', '--no-progress',
      '--user-agent', UA,
      '--retries', '3', '--socket-timeout', '20',
      // Prefer H.264: every browser decodes it, while HEVC/AV1 fail as error 4.
      '-f', 'b[vcodec^=avc1]/b[vcodec^=h264]/b',
      '--print', FIELDS,
      url,
    ],
    { timeout: 90000, maxBuffer: 8 * 1024 * 1024 }
  );

  const line = stdout.split('\n').find((l) => l.startsWith('http'));
  if (!line) throw new Error('yt-dlp did not return a video URL for that link.');

  const [videoUrl, width, height, duration, uploader, id, title] = line.split('\t');
  const num = (v) => (v && v !== 'NA' ? Number(v) : null);
  const str = (v) => (v && v !== 'NA' ? v : null);

  return {
    videoUrl,
    shortcode: shortcode || str(id) || 'reel',
    meta: {
      width: num(width),
      height: num(height),
      duration: num(duration),
      uploader: str(uploader),
      title: str(title),
    },
  };
}
