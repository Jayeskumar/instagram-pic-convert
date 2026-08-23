import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { findBinary } from './resolver.js';

const execFileAsync = promisify(execFile);

export const MAX_FRAMES = 600;

function ffmpegBin() {
  const bin = findBinary('ffmpeg');
  if (!bin) throw new Error('ffmpeg is not installed on this machine.');
  return bin;
}

function ffprobeBin() {
  const bin = findBinary('ffprobe');
  if (!bin) throw new Error('ffprobe is not installed on this machine.');
  return bin;
}

export async function probe(file) {
  const { stdout } = await execFileAsync(ffprobeBin(), [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,r_frame_rate,codec_name:format=duration',
    '-of', 'json',
    file,
  ]);
  const info = JSON.parse(stdout);
  const s = info.streams?.[0] || {};
  const [num, den] = (s.r_frame_rate || '0/1').split('/').map(Number);
  return {
    width: s.width ?? null,
    height: s.height ?? null,
    codec: s.codec_name ?? null,
    fps: den ? +(num / den).toFixed(3) : null,
    duration: info.format?.duration ? +(+info.format.duration).toFixed(3) : null,
  };
}

/**
 * Build the ffmpeg video filter for the requested slicing mode, plus a
 * best-guess frame count so the caller can warn before doing the work.
 */
function buildSelector({ mode, fps, count, sceneThreshold }, duration) {
  if (mode === 'count') {
    const n = Math.max(1, Math.min(MAX_FRAMES, Math.round(count)));
    if (!duration) return { filter: 'fps=1', estimate: n, limit: n };
    // n evenly spaced samples across the clip. Rounding can hand back one
    // extra frame, so `limit` trims the output to exactly what was asked for.
    const rate = n / duration;
    return { filter: `fps=${rate.toFixed(6)}`, estimate: n, limit: n };
  }
  if (mode === 'scene') {
    const th = Math.min(0.9, Math.max(0.05, sceneThreshold ?? 0.3));
    // Always keep frame 0 so a single-shot reel still yields something.
    return { filter: `select='eq(n\\,0)+gt(scene\\,${th})'`, estimate: null, limit: MAX_FRAMES };
  }
  const rate = Math.max(0.1, Math.min(30, fps || 1));
  return {
    filter: `fps=${rate}`,
    estimate: duration ? Math.ceil(duration * rate) : null,
    limit: MAX_FRAMES,
  };
}

/** Pull `pts_time:` stamps out of showinfo's stderr chatter. */
function parseTimes(stderr) {
  const times = [];
  const re = /pts_time:([0-9.]+)/g;
  let m;
  while ((m = re.exec(stderr)) !== null) times.push(+(+m[1]).toFixed(3));
  return times;
}

/**
 * Decode once, write full-size frames and grid thumbnails in the same pass.
 */
export async function extractFrames(videoFile, jobDir, opts, onLog) {
  const framesDir = path.join(jobDir, 'frames');
  const thumbsDir = path.join(jobDir, 'thumbs');
  await fs.mkdir(framesDir, { recursive: true });
  await fs.mkdir(thumbsDir, { recursive: true });

  const info = await probe(videoFile);
  const { filter, estimate, limit } = buildSelector(opts, info.duration);

  if (estimate && estimate > MAX_FRAMES) {
    throw new Error(
      `That setting would produce about ${estimate} pictures. ` +
      `The limit is ${MAX_FRAMES} — lower the rate or use a fixed count.`
    );
  }

  const ext = opts.format === 'png' ? 'png' : 'jpg';
  const quality = ext === 'png' ? [] : ['-q:v', '2'];
  const scaleFull = opts.maxWidth
    ? `,scale='min(${opts.maxWidth},iw)':-2`
    : '';

  const args = [
    '-hide_banner',
    '-i', videoFile,
    '-filter_complex',
    `[0:v]${filter}${scaleFull},showinfo,split=2[full][th];[th]scale=400:-2[thumb]`,
    '-map', '[full]', '-fps_mode', 'vfr', ...quality,
    '-frames:v', String(limit),
    path.join(framesDir, `frame_%04d.${ext}`),
    '-map', '[thumb]', '-fps_mode', 'vfr', '-q:v', '6',
    '-frames:v', String(limit),
    path.join(thumbsDir, 'thumb_%04d.jpg'),
  ];

  onLog?.('Slicing the video into pictures...');
  const stderr = await new Promise((resolve, reject) => {
    const proc = spawn(ffmpegBin(), args);
    let buf = '';
    proc.stderr.on('data', (d) => { buf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(buf);
      else reject(new Error(`ffmpeg exited with code ${code}\n${buf.slice(-1200)}`));
    });
  });

  const times = parseTimes(stderr);
  const files = (await fs.readdir(framesDir))
    .filter((f) => f.startsWith('frame_'))
    .sort();
  const thumbs = (await fs.readdir(thumbsDir))
    .filter((f) => f.startsWith('thumb_'))
    .sort();

  if (!files.length) throw new Error('No pictures came out of that video.');

  const frames = await Promise.all(
    files.map(async (file, i) => {
      const stat = await fs.stat(path.join(framesDir, file));
      return {
        index: i + 1,
        file,
        thumb: thumbs[i] || file,
        time: times[i] ?? null,
        bytes: stat.size,
      };
    })
  );

  return { frames, info, truncated: frames.length >= MAX_FRAMES };
}
