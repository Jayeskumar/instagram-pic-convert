/* Reel → Pictures — static client.
 * Everything below runs in the browser. The only thing a server is needed for
 * is turning an instagram.com link into video bytes the browser is allowed to
 * read; dropping a local file skips that entirely. */

const $ = (id) => document.getElementById(id);
const MAX_FRAMES = 600;
const API_KEY = 'reelpics.apiBase';

const state = { frames: [], name: 'reel', format: 'jpg', lbIndex: -1 };

/* ---------- api base ---------- */

let apiBase = (localStorage.getItem(API_KEY) || '').replace(/\/$/, '');
$('apiBase').value = apiBase;

function setApiState(cls, text) {
  const el = $('apiState');
  el.className = `api-state ${cls}`;
  el.textContent = text;
}

/** Returns true if something answering the resolver contract lives at `base`. */
async function probeApi(base) {
  try {
    const r = await fetch(`${base.replace(/\/$/, '')}/api/health`, { mode: 'cors' });
    if (!r.ok) return false;
    const h = await r.json();
    return h && h.ytdlp === true;
  } catch {
    return false;
  }
}

async function testApi(base, { quiet = false } = {}) {
  if (!base) { setApiState('idle', 'not set'); return false; }
  if (!quiet) setApiState('idle', 'checking…');
  const ok = await probeApi(base);
  setApiState(ok ? 'ok' : 'bad', ok ? 'connected' : 'unreachable');
  return ok;
}

$('saveApi').addEventListener('click', async () => {
  apiBase = $('apiBase').value.trim().replace(/\/$/, '');
  localStorage.setItem(API_KEY, apiBase);
  await testApi(apiBase);
});

/**
 * No saved API? Quietly check whether this page is being served *by* the
 * resolver (the local-dev case) before telling the user to configure one.
 * Probing beats sniffing the hostname, which breaks on custom domains.
 */
(async () => {
  if (apiBase) return void testApi(apiBase);

  setApiState('idle', 'checking…');
  if (await probeApi(location.origin)) {
    apiBase = location.origin;
    $('apiBase').value = apiBase;
    setApiState('ok', 'connected');
    return;
  }
  setApiState('idle', 'not set');
  $('settings').open = true;
})();

/* ---------- small ui helpers ---------- */

$('mode').addEventListener('change', () => {
  for (const el of document.querySelectorAll('.opt[data-for]')) {
    el.classList.toggle('hidden', el.dataset.for !== $('mode').value);
  }
});

$('paste').addEventListener('click', async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (t) { $('url').value = t.trim(); $('url').focus(); }
  } catch {
    $('url').focus();
    showError('Your browser blocked clipboard access — paste with ⌘V instead.');
  }
});

function resetLog() { $('log').innerHTML = ''; $('status').classList.remove('hidden'); progress(0); }

function pushLog(msg) {
  const prev = $('log').querySelector('li.active');
  if (prev) { prev.classList.remove('active'); prev.classList.add('done'); }
  const li = document.createElement('li');
  li.textContent = msg;
  li.className = 'active';
  $('log').appendChild(li);
}

function finishLog() {
  const a = $('log').querySelector('li.active');
  if (a) { a.classList.remove('active'); a.classList.add('done'); }
}

const progress = (pct) => { $('barFill').style.width = `${Math.round(pct * 100)}%`; };

function showError(msg) { $('error').textContent = msg; $('error').classList.remove('hidden'); }

function setLoading(on) {
  $('go').classList.toggle('loading', on);
  $('go').disabled = on;
  $('go').querySelector('.btn-label').textContent = on ? 'Working…' : 'Get pictures';
}

/* ---------- video plumbing ---------- */

const seek = (video, t) =>
  new Promise((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('Could not seek the video.')); };
    const cleanup = () => {
      video.removeEventListener('seeked', done);
      video.removeEventListener('error', fail);
      clearTimeout(timer);
    };
    const timer = setTimeout(fail, 15000);
    video.addEventListener('seeked', done, { once: true });
    video.addEventListener('error', fail, { once: true });
    video.currentTime = Math.min(Math.max(t, 0), Math.max(video.duration - 0.001, 0));
  });

/**
 * Error 4 (MEDIA_ERR_SRC_NOT_SUPPORTED) only says "can't play this". Look at
 * the bytes to say *why*: not a video at all, or a codec this browser lacks.
 */
async function explainUndecodable(blob) {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const text = new TextDecoder().decode(head).trimStart();
  if (text.startsWith('<') || text.startsWith('{')) {
    return 'The resolver got a web page instead of a video. Instagram most likely asked for a login or rate-limited the server. Try again later, or download the reel and drop the file in.';
  }
  const isMp4 = new TextDecoder().decode(head.slice(4, 8)) === 'ftyp';
  const isWebm = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  if (!isMp4 && !isWebm) return 'That file is not a video format this browser recognises.';

  // Codec tags live in the moov box, which can sit at either end of the file.
  const scan = async (b) => new TextDecoder('latin1').decode(new Uint8Array(await b.arrayBuffer()));
  const span = 4 * 1024 * 1024;
  const bytes = blob.size <= span * 2
    ? await scan(blob)
    : (await scan(blob.slice(0, span))) + (await scan(blob.slice(-span)));
  if (/hvc1|hev1/.test(bytes)) {
    return 'This video is encoded in HEVC (H.265), which this browser cannot decode. Open the page in Safari or Edge, or convert the video to H.264 first.';
  }
  if (/av01/.test(bytes)) {
    return 'This video is encoded in AV1, which this browser cannot decode. Update the browser, or convert the video to H.264 first.';
  }
  return 'The browser could not decode that video (error 4: unsupported codec or a damaged file).';
}

/** `blob` is optional; with it, an error 4 gets a specific explanation. */
function loadVideo(src, blob) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    const timer = setTimeout(() => reject(new Error('The video took too long to load.')), 40000);
    v.addEventListener('loadedmetadata', () => { clearTimeout(timer); resolve(v); }, { once: true });
    v.addEventListener('error', async () => {
      clearTimeout(timer);
      const code = v.error?.code;
      let msg = `The browser could not decode that video (error ${code ?? '?'}).`;
      if (code === 4 && blob) msg = await explainUndecodable(blob).catch(() => msg);
      reject(new Error(msg));
    }, { once: true });
    v.src = src;
  });
}

const toBlob = (canvas, type, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode a picture.'))), type, quality)
  );

/* ---------- picking which timestamps to grab ---------- */

/**
 * Scene detection, done the cheap way: step through a small copy of the video
 * and flag the moments where the average pixel changes sharply.
 */
async function detectScenes(video, threshold, onStep) {
  const w = 160;
  const h = Math.max(1, Math.round((w * video.videoHeight) / video.videoWidth));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });

  const step = 0.25;
  const MIN_GAP = 1.0; // a fade spans several samples — treat it as one cut
  const total = Math.max(1, Math.floor(video.duration / step));
  const cuts = [0];
  let prev = null;
  let i = 0;

  for (let t = 0; t < video.duration; t += step, i++) {
    await seek(video, t);
    ctx.drawImage(video, 0, 0, w, h);
    const cur = ctx.getImageData(0, 0, w, h).data;
    if (prev) {
      let diff = 0;
      for (let p = 0; p < cur.length; p += 4) {
        diff += Math.abs(cur[p] - prev[p]) + Math.abs(cur[p + 1] - prev[p + 1]) + Math.abs(cur[p + 2] - prev[p + 2]);
      }
      const score = diff / (w * h * 3 * 255);
      if (score > threshold && t - cuts[cuts.length - 1] >= MIN_GAP) cuts.push(t);
    }
    prev = cur;
    onStep?.(i / total);
  }
  return cuts;
}

async function planTimes(video, opts, onStep) {
  const dur = video.duration;
  if (!isFinite(dur) || dur <= 0) throw new Error('That video has no readable duration.');

  if (opts.mode === 'count') {
    const n = Math.max(1, Math.min(MAX_FRAMES, Math.round(opts.count)));
    return Array.from({ length: n }, (_, i) => (dur / n) * i);
  }
  if (opts.mode === 'scene') {
    return detectScenes(video, opts.sceneThreshold, onStep);
  }
  const rate = Math.max(0.1, Math.min(30, opts.fps));
  const n = Math.ceil(dur * rate);
  if (n > MAX_FRAMES) {
    throw new Error(`That setting would produce about ${n} pictures. The limit is ${MAX_FRAMES} — lower the rate or use a fixed count.`);
  }
  return Array.from({ length: n }, (_, i) => i / rate);
}

/* ---------- the actual extraction ---------- */

async function extract(video, opts) {
  const scanning = opts.mode === 'scene';
  if (scanning) pushLog('Looking for scene changes…');

  const times = (await planTimes(video, opts, scanning ? progress : null)).slice(0, MAX_FRAMES);
  const truncated = times.length >= MAX_FRAMES;

  pushLog(`Cutting ${times.length} pictures…`);
  progress(0);

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');

  const type = opts.format === 'png' ? 'image/png' : 'image/jpeg';
  const quality = opts.format === 'png' ? undefined : 0.95;
  const frames = [];

  for (let i = 0; i < times.length; i++) {
    await seek(video, times[i]);
    ctx.drawImage(video, 0, 0);
    const blob = await toBlob(canvas, type, quality);
    frames.push({
      index: i + 1,
      time: Math.round(times[i] * 1000) / 1000,
      blob,
      url: URL.createObjectURL(blob),
      bytes: blob.size,
    });
    progress((i + 1) / times.length);
  }

  return { frames, truncated, width: video.videoWidth, height: video.videoHeight, duration: video.duration };
}

function readOptions() {
  return {
    mode: $('mode').value,
    fps: Number($('interval').value) || 1,
    count: Number($('count').value) || 24,
    sceneThreshold: Number($('sceneThreshold').value) || 0.12,
    format: $('format').value === 'png' ? 'png' : 'jpg',
  };
}

function beginRun() {
  for (const f of state.frames) URL.revokeObjectURL(f.url);
  state.frames = [];
  $('error').classList.add('hidden');
  $('results').classList.add('hidden');
  $('notice').classList.add('hidden');
  $('empty').classList.add('hidden');
  $('grid').innerHTML = '';
  resetLog();
  setLoading(true);
}

function endRun(ok) {
  finishLog();
  setLoading(false);
  if (ok) setTimeout(() => $('status').classList.add('hidden'), 1200);
  else {
    $('status').classList.add('hidden');
    if (!$('grid').children.length) $('empty').classList.remove('hidden');
  }
}

/* ---------- entry points ---------- */

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const link = $('url').value.trim();
  if (!link) return showError('Paste an Instagram reel link first.');
  if (!apiBase) {
    $('settings').open = true;
    return showError('Pasting a link needs a resolver API. Set one under “Resolver API”, or drop in a video file instead.');
  }

  beginRun();
  let objectUrl = null;
  try {
    pushLog('Asking the resolver for the video…');
    const res = await fetch(`${apiBase}/api/video?url=${encodeURIComponent(link)}`, { mode: 'cors' });
    if (!res.ok) {
      let msg = `The resolver returned HTTP ${res.status}.`;
      try { msg = (await res.json()).error || msg; } catch { /* not json */ }
      throw new Error(msg);
    }

    pushLog('Downloading the video…');
    const blob = await res.blob();
    objectUrl = URL.createObjectURL(blob);

    pushLog(`Video ready (${fmtBytes(blob.size)}). Reading it…`);
    const video = await loadVideo(objectUrl, blob);

    const out = await extract(video, readOptions());
    const code = link.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/)?.[1] || 'reel';
    render(out, code, readOptions().format);
    endRun(true);
  } catch (err) {
    showError(err.message || 'Something went wrong.');
    endRun(false);
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
});

async function runFile(file) {
  if (!file) return;
  if (!file.type.startsWith('video/')) return showError('That is not a video file.');

  beginRun();
  const objectUrl = URL.createObjectURL(file);
  try {
    pushLog(`Reading ${file.name} (${fmtBytes(file.size)})…`);
    const video = await loadVideo(objectUrl, file);
    const out = await extract(video, readOptions());
    render(out, file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'video', readOptions().format);
    endRun(true);
  } catch (err) {
    showError(err.message || 'Something went wrong.');
    endRun(false);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

$('drop').addEventListener('click', () => $('file').click());
$('drop').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); }
});
$('file').addEventListener('change', (e) => runFile(e.target.files[0]));

for (const ev of ['dragenter', 'dragover']) {
  $('drop').addEventListener(ev, (e) => { e.preventDefault(); $('drop').classList.add('over'); });
}
for (const ev of ['dragleave', 'drop']) {
  $('drop').addEventListener(ev, (e) => { e.preventDefault(); $('drop').classList.remove('over'); });
}
$('drop').addEventListener('drop', (e) => runFile(e.dataTransfer.files[0]));

/* ---------- rendering ---------- */

const fmtTime = (s) =>
  s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${String(Math.round((s % 1) * 10))}`;

const fmtBytes = (b) =>
  b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;

const fileNameFor = (f) =>
  `${state.name}_${String(f.index).padStart(3, '0')}_${f.time.toFixed(2).replace('.', '-')}s.${state.format}`;

function render(out, name, format) {
  state.frames = out.frames;
  state.name = name.replace(/[^\w.-]/g, '_');
  state.format = format;

  const total = out.frames.reduce((s, f) => s + f.bytes, 0);
  $('resultTitle').textContent = 'Your pictures';
  $('resultMeta').textContent = [
    `${out.frames.length} pictures`,
    `${out.width}×${out.height}`,
    `${out.duration.toFixed(1)}s video`,
    `${fmtBytes(total)} total`,
  ].join('  ·  ');

  if (out.truncated) {
    $('notice').textContent = `Stopped at the ${MAX_FRAMES}-picture limit — lower the rate or pick a fixed count to cover the whole clip.`;
    $('notice').classList.remove('hidden');
  }

  $('grid').innerHTML = '';
  out.frames.forEach((frame, i) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.style.animationDelay = `${Math.min(i * 18, 500)}ms`;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Open picture ${frame.index}`);
    card.innerHTML = `
      <img src="${frame.url}" alt="Frame ${frame.index}" loading="lazy" />
      <span class="badge">#${frame.index}</span>
      <span class="stamp">${fmtTime(frame.time)}</span>
      <a class="dl" href="${frame.url}" download="${fileNameFor(frame)}">
        <svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/></svg>
        Download
      </a>`;
    card.querySelector('.dl').addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('click', () => openLightbox(i));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLightbox(i); }
    });
    $('grid').appendChild(card);
  });

  $('results').classList.remove('hidden');
  $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------- zip ---------- */

$('zipBtn').addEventListener('click', async () => {
  if (!state.frames.length) return;
  const btn = $('zipBtn');
  const label = btn.textContent;
  btn.disabled = true;
  try {
    const zip = new JSZip();
    for (const f of state.frames) zip.file(fileNameFor(f), f.blob);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => {
      btn.textContent = `Zipping ${Math.round(m.percent)}%`;
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.name}_pictures.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  } catch {
    showError('Could not build the ZIP — try downloading pictures individually.');
  } finally {
    btn.textContent = label;
    btn.disabled = false;
  }
});

/* ---------- lightbox ---------- */

function openLightbox(i) {
  const f = state.frames[i];
  if (!f) return;
  state.lbIndex = i;
  $('lbImg').src = f.url;
  $('lbImg').alt = `Frame ${f.index}`;
  $('lbInfo').textContent = `Picture ${f.index} of ${state.frames.length}  ·  ${fmtTime(f.time)}  ·  ${fmtBytes(f.bytes)}`;
  $('lbDownload').href = f.url;
  $('lbDownload').setAttribute('download', fileNameFor(f));
  $('lightbox').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeLightbox() {
  $('lightbox').classList.add('hidden');
  document.body.style.overflow = '';
  state.lbIndex = -1;
}

const stepLb = (d) => {
  if (state.lbIndex < 0) return;
  openLightbox((state.lbIndex + d + state.frames.length) % state.frames.length);
};

$('lbClose').addEventListener('click', closeLightbox);
$('lbPrev').addEventListener('click', () => stepLb(-1));
$('lbNext').addEventListener('click', () => stepLb(1));
$('lightbox').addEventListener('click', (e) => { if (e.target === $('lightbox')) closeLightbox(); });

document.addEventListener('keydown', (e) => {
  if ($('lightbox').classList.contains('hidden')) return;
  if (e.key === 'Escape') closeLightbox();
  if (e.key === 'ArrowLeft') stepLb(-1);
  if (e.key === 'ArrowRight') stepLb(1);
});
