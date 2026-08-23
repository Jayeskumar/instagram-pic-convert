const $ = (id) => document.getElementById(id);

const form = $('form');
const urlInput = $('url');
const goBtn = $('go');
const modeSel = $('mode');
const statusBox = $('status');
const logList = $('log');
const errorBox = $('error');
const results = $('results');
const grid = $('grid');
const emptyState = $('empty');
const notice = $('notice');

let current = { frames: [], shortcode: '', format: 'jpg' };
let lightboxIndex = -1;
let stream = null;

/* ---------- options ---------- */

modeSel.addEventListener('change', () => {
  for (const el of document.querySelectorAll('.opt[data-for]')) {
    el.classList.toggle('hidden', el.dataset.for !== modeSel.value);
  }
});

$('paste').addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      urlInput.value = text.trim();
      urlInput.focus();
    }
  } catch {
    urlInput.focus();
    showError('Your browser blocked clipboard access — paste with ⌘V instead.');
  }
});

/* ---------- status log ---------- */

function resetLog() {
  logList.innerHTML = '';
  statusBox.classList.remove('hidden');
}

function pushLog(message) {
  const prev = logList.querySelector('li.active');
  if (prev) {
    prev.classList.remove('active');
    prev.classList.add('done');
  }
  const li = document.createElement('li');
  li.textContent = message;
  li.className = 'active';
  logList.appendChild(li);
}

function finishLog() {
  const active = logList.querySelector('li.active');
  if (active) {
    active.classList.remove('active');
    active.classList.add('done');
  }
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove('hidden');
}

function setLoading(on) {
  goBtn.classList.toggle('loading', on);
  goBtn.disabled = on;
  goBtn.querySelector('.btn-label').textContent = on ? 'Working…' : 'Get pictures';
}

/* ---------- extraction ---------- */

form.addEventListener('submit', (e) => {
  e.preventDefault();
  if (stream) stream.close();

  const params = new URLSearchParams({
    url: urlInput.value.trim(),
    mode: modeSel.value,
    fps: $('interval').value,
    count: $('count').value,
    sceneThreshold: $('sceneThreshold').value,
    format: $('format').value,
  });

  errorBox.classList.add('hidden');
  results.classList.add('hidden');
  notice.classList.add('hidden');
  emptyState.classList.add('hidden');
  grid.innerHTML = '';
  resetLog();
  pushLog('Contacting the server…');
  setLoading(true);

  stream = new EventSource(`/api/extract?${params}`);

  stream.addEventListener('log', (e) => pushLog(JSON.parse(e.data).message));

  stream.addEventListener('done', (e) => {
    const data = JSON.parse(e.data);
    pushLog(`Done — ${data.frames.length} pictures ready.`);
    finishLog();
    render(data);
    setLoading(false);
    stream.close();
    stream = null;
    setTimeout(() => statusBox.classList.add('hidden'), 1200);
  });

  stream.addEventListener('error', (e) => {
    let message = 'Lost connection to the server.';
    try { message = JSON.parse(e.data).message; } catch { /* transport-level drop */ }
    finishLog();
    showError(message);
    setLoading(false);
    statusBox.classList.add('hidden');
    if (!grid.children.length) emptyState.classList.remove('hidden');
    stream?.close();
    stream = null;
  });
});

/* ---------- rendering ---------- */

const fmtTime = (s) =>
  s == null ? '' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${String(Math.round((s % 1) * 10))}`;

const fmtBytes = (b) =>
  b > 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`;

function fileNameFor(frame) {
  const stamp = frame.time == null ? '' : `_${frame.time.toFixed(2).replace('.', '-')}s`;
  return `reel_${current.shortcode}_${String(frame.index).padStart(3, '0')}${stamp}.${current.format}`;
}

function render(data) {
  current = { frames: data.frames, shortcode: data.shortcode, format: data.format };

  const m = data.meta || {};
  const bits = [`${data.frames.length} pictures`];
  if (m.width && m.height) bits.push(`${m.width}×${m.height}`);
  if (m.duration) bits.push(`${m.duration.toFixed(1)}s reel`);
  if (m.uploader) bits.push(`@${m.uploader}`);
  const total = data.frames.reduce((sum, f) => sum + (f.bytes || 0), 0);
  bits.push(fmtBytes(total) + ' total');

  $('resultTitle').textContent = m.title ? m.title.slice(0, 70) : 'Your pictures';
  $('resultMeta').textContent = bits.join('  ·  ');

  if (data.truncated) {
    notice.textContent =
      'Hit the picture limit for one reel — lower the rate or pick a fixed count to cover the whole clip.';
    notice.classList.remove('hidden');
  }

  grid.innerHTML = '';
  data.frames.forEach((frame, i) => {
    const card = document.createElement('div');
    card.className = 'card';
    card.style.animationDelay = `${Math.min(i * 18, 500)}ms`;
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Open picture ${frame.index}`);

    const name = fileNameFor(frame);
    card.innerHTML = `
      <img src="${frame.thumbUrl}" alt="Frame ${frame.index}" loading="lazy" />
      <span class="badge">#${frame.index}</span>
      <span class="stamp">${fmtTime(frame.time)}</span>
      <a class="dl" href="${frame.downloadUrl}?name=${encodeURIComponent(name)}" download="${name}">
        <svg viewBox="0 0 24 24"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/></svg>
        Download
      </a>`;

    card.querySelector('.dl').addEventListener('click', (e) => e.stopPropagation());
    card.addEventListener('click', () => openLightbox(i));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLightbox(i); }
    });
    grid.appendChild(card);
  });

  $('zipBtn').onclick = () => {
    window.location.href = `${data.zipUrl}?name=reel_${data.shortcode}_pictures`;
  };

  results.classList.remove('hidden');
  results.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ---------- lightbox ---------- */

const lightbox = $('lightbox');

function openLightbox(i) {
  const frame = current.frames[i];
  if (!frame) return;
  lightboxIndex = i;

  const name = fileNameFor(frame);
  $('lbImg').src = frame.viewUrl;
  $('lbImg').alt = `Frame ${frame.index}`;
  $('lbInfo').textContent =
    `Picture ${frame.index} of ${current.frames.length}  ·  ${fmtTime(frame.time)}  ·  ${fmtBytes(frame.bytes)}`;
  const dl = $('lbDownload');
  dl.href = `${frame.downloadUrl}?name=${encodeURIComponent(name)}`;
  dl.setAttribute('download', name);

  lightbox.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeLightbox() {
  lightbox.classList.add('hidden');
  $('lbImg').src = '';
  document.body.style.overflow = '';
  lightboxIndex = -1;
}

const step = (delta) => {
  if (lightboxIndex < 0) return;
  const next = (lightboxIndex + delta + current.frames.length) % current.frames.length;
  openLightbox(next);
};

$('lbClose').addEventListener('click', closeLightbox);
$('lbPrev').addEventListener('click', () => step(-1));
$('lbNext').addEventListener('click', () => step(1));
lightbox.addEventListener('click', (e) => { if (e.target === lightbox) closeLightbox(); });

document.addEventListener('keydown', (e) => {
  if (lightbox.classList.contains('hidden')) return;
  if (e.key === 'Escape') closeLightbox();
  if (e.key === 'ArrowLeft') step(-1);
  if (e.key === 'ArrowRight') step(1);
});

/* ---------- tool availability ---------- */

fetch('/api/health')
  .then((r) => r.json())
  .then((h) => {
    const missing = Object.entries({ 'yt-dlp': h.ytdlp, ffmpeg: h.ffmpeg, ffprobe: h.ffprobe })
      .filter(([, ok]) => !ok)
      .map(([name]) => name);
    $('toolStatus').textContent = missing.length
      ? `⚠ Missing on this machine: ${missing.join(', ')} — install them and restart the server.`
      : `Ready · yt-dlp + ffmpeg detected · up to ${h.maxFrames} pictures per reel`;
  })
  .catch(() => {});
