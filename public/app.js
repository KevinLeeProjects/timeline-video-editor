/* Bipo Video Editor - front end
 * Preview audio goes through Web Audio (gain -> master -> limiter), so boosts far above
 * 100% are audible in the editor and match what FFmpeg renders on export. */

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const uid = () => Math.random().toString(36).slice(2, 10);
const fmt = (t) => {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
};
const pctToDb = (p) => (p <= 0 ? '-∞ dB' : `${(20 * Math.log10(p / 100) >= 0 ? '+' : '')}${(20 * Math.log10(p / 100)).toFixed(1)} dB`);

// ---------------------------------------------------------------- state
const OLD_STORE_KEY = 'bipo-project-v1'; // where versions before 1.1.2 kept the open project
let library = [];               // media from server
const peaks = {};               // mediaId -> {rate, peaks}
const thumbs = {};              // mediaId -> dataURL
let pickedMedia = new Set();    // files selected in Your media
const freshProject = () => ({
  name: 'Untitled video', aspect: '16:9', resolution: 1080,
  masterVolume: 100, limiter: true, normalize: false, normalizeTarget: -11,
  clips: [],
  overlays: [],                 // picture-in-picture track: {start, in, out, x, y, w, radius, border, ...}
  audio: [],                    // music track under the video: {start, in, out, volume, fades, ...}
});
// Every launch starts a fresh project. Each project is saved to its own file as you work,
// so earlier ones can be reopened from the Projects menu.
let project = freshProject();
let projectId = uid() + uid();
let projectSaved = false;       // has this project been written to a file yet?
let selectedId = null;
let playhead = 0;               // timeline seconds
let zoom = 60;                  // px per second

const isEmptyProject = () => !project.clips.length && !project.overlays.length && !project.audio.length;
let saveTimer = null;
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 400); }
function save() { scheduleSave(); queueMicrotask(recordHistory); } // every edit ends here, so undo sees them all
async function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  const id = projectId;
  if (isEmptyProject()) {
    // nothing worth keeping: don't leave empty files behind
    if (projectSaved) { projectSaved = false; await fetch(`/api/projects/${id}`, { method: 'DELETE' }).catch(() => {}); }
    return;
  }
  projectSaved = true;
  await fetch(`/api/projects/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(project) })
    .catch(() => toast('Could not save the project', true));
}
// closing the window: send whatever hasn't been saved yet
window.addEventListener('pagehide', () => {
  if (saveTimer && !isEmptyProject()) {
    navigator.sendBeacon(`/api/projects/${projectId}`, new Blob([JSON.stringify(project)], { type: 'application/json' }));
  }
});

const mediaById = (id) => library.find((m) => m.id === id);
// in/out are positions in the source file; speed stretches or squeezes that onto the timeline
const spd = (c) => c.speed || 1;
const srcDur = (c) => Math.max(0, c.out - c.in);       // seconds of the source used
const clipDur = (c) => srcDur(c) / spd(c);              // seconds it takes on the timeline
// rotation, clockwise: 0, 90, 180 or 270
const rot = (c) => (c && c.rotate) || 0;
const sideways = (c) => rot(c) === 90 || rot(c) === 270;
// width/height of a clip's picture after rotating
const clipAspect = (c, m) => {
  const a = m && m.width && m.height ? m.width / m.height : 16 / 9;
  return sideways(c) ? 1 / a : a;
};
// Turn a <video> inside a box of w x h. Sideways, the element gets the swapped size and is
// rotated, so 'contain' still fits the picture to the box.
function rotateVideoEl(el, deg, w, h) {
  if (deg === 90 || deg === 270) {
    Object.assign(el.style, { position: 'absolute', width: h + 'px', height: w + 'px',
      left: (w - h) / 2 + 'px', top: (h - w) / 2 + 'px', transform: `rotate(${deg}deg)` });
  } else {
    Object.assign(el.style, { position: '', width: '', height: '', left: '', top: '', transform: deg ? `rotate(${deg}deg)` : '' });
  }
}
function rotateMainVideo() {
  const c = project.clips[currentIndex];
  rotateVideoEl(video, rot(c), $('stage').clientWidth, $('stage').clientHeight);
}
// black space (seconds) left before a main clip
const gapOf = (c) => Math.max(0, c.gap || 0);
const setGap = (c, g) => { if (g > 0.02) c.gap = g; else delete c.gap; };
const totalDur = () => project.clips.reduce((s, c) => s + gapOf(c) + clipDur(c), 0);
// "floating" clips sit at a time of their own: picture-in-picture and music
const floatList = (c) => (project.overlays.includes(c) ? project.overlays : project.audio.includes(c) ? project.audio : null);
const isOverlay = (c) => !!c && !!floatList(c);
const isMusic = (c) => !!c && project.audio.includes(c);
const selectedClip = () =>
  project.clips.find((c) => c.id === selectedId) || project.overlays.find((c) => c.id === selectedId) ||
  project.audio.find((c) => c.id === selectedId) || null;
// Several clips can be selected at once. selectedId is the main one (its settings show on the right);
// `multi` holds the whole group and only counts while selectedId is part of it.
let multi = new Set();
const allClips = () => [...project.clips, ...project.overlays, ...project.audio];
function selectedClips() {
  const one = selectedClip();
  if (!one) return [];
  return multi.has(selectedId) ? allClips().filter((c) => multi.has(c.id)) : [one];
}
function paintSelection() {
  const ids = new Set(selectedClips().map((c) => c.id));
  document.querySelectorAll('.clip').forEach((x) => x.classList.toggle('selected', ids.has(x.dataset.id)));
}
function selectClips(ids, main) {
  multi = new Set(ids);
  if (main && multi.has(main)) selectedId = main;
  else if (!multi.has(selectedId)) { const first = allClips().find((c) => multi.has(c.id)); selectedId = first ? first.id : null; }
  paintSelection();
}
const sortOverlays = () => { for (const l of [project.overlays, project.audio]) l.sort((a, b) => a.start - b.start); };
const overlayAt = (t) => project.overlays.find((o) => t >= o.start && t < o.start + clipDur(o) && t < totalDur());
const musicAt = (t) => project.audio.find((o) => t >= o.start && t < o.start + clipDur(o) && t < totalDur());
function clipStarts() {
  let t = 0;
  return project.clips.map((c) => { const s = t + gapOf(c); t = s + clipDur(c); return s; });
}
function locate(t) {
  const starts = clipStarts();
  for (let i = 0; i < project.clips.length; i++) {
    const c = project.clips[i];
    if (t < starts[i] - 1e-6) return null; // in the black space before this clip
    if (t < starts[i] + clipDur(c) - 1e-6) return { index: i, clip: c, start: starts[i], local: c.in + (t - starts[i]) * spd(c) };
  }
  return null;
}

// ---------------------------------------------------------------- undo / redo
// Each step is a copy of the whole project from before an edit. Edits made in one go (one drag of
// a slider, typing one number, adding several files) count as one step.
let undoStack = [], redoStack = [], lastState = JSON.stringify(project);
let pointerHeld = false, gesture = 0, lastEdit = { gesture: -1, el: null, time: 0 };
window.addEventListener('pointerdown', () => { pointerHeld = true; gesture++; }, true);
for (const t of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(t, (e) => { if (t !== 'blur' || e.target === window) pointerHeld = false; }, true);
function resetHistory() {
  undoStack = []; redoStack = []; lastState = JSON.stringify(project);
  lastEdit = { gesture: -1, el: null, time: 0 };
  updateUndoButtons();
}
function recordHistory() {
  const now = JSON.stringify(project);
  if (now === lastState) return;
  const a = document.activeElement, el = a && a.matches('input') ? a : null, time = performance.now();
  const same = (pointerHeld && lastEdit.gesture === gesture) || (el && lastEdit.el === el && !pointerHeld && time - lastEdit.time < 1000);
  if (!same) { undoStack.push(lastState); if (undoStack.length > 200) undoStack.shift(); }
  lastEdit = { gesture: pointerHeld ? gesture : -1, el, time };
  redoStack = []; lastState = now;
  updateUndoButtons();
}
function stepHistory(from, to, word) {
  if (pointerHeld) return; // in the middle of a drag
  recordHistory();
  const current = JSON.stringify(project);
  while (from.length) {
    const state = JSON.parse(from.pop());
    // files removed from Your media are gone for good, so leave their clips out
    for (const k of ['clips', 'overlays', 'audio']) state[k] = state[k].filter((c) => mediaById(c.mediaId));
    if (JSON.stringify(state) === current) continue;
    to.push(current);
    project = state;
    lastState = JSON.stringify(project);
    lastEdit = { gesture: -1, el: null, time: 0 };
    $('projectName').value = project.name;
    $('aspect').value = project.aspect;
    $('resolution').value = String(project.resolution);
    scheduleSave();
    selectClips(selectedClips().map((c) => c.id), selectedId);
    layoutStage(); routeLimiter(); renderTimeline(); renderProps();
    seek(Math.min(playhead, totalDur())); applyGain();
    updateUndoButtons();
    return;
  }
  updateUndoButtons();
  toast(`Nothing to ${word}`);
}
const undo = () => stepHistory(undoStack, redoStack, 'undo');
const redo = () => stepHistory(redoStack, undoStack, 'redo');
function updateUndoButtons() { $('undoBtn').disabled = !undoStack.length; $('redoBtn').disabled = !redoStack.length; }
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);

// ---------------------------------------------------------------- toast
let toastTimer;
function toast(msg, error = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (error ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), error ? 6000 : 2500);
}

// ---------------------------------------------------------------- audio graph
const video = $('player');
const pipVideo = $('pipVideo');
const musicEl = $('musicAudio');
let actx, srcNode, clipGain, masterGain, limiterNode, analyser, pipSrc, pipGain, musicSrc, musicGain;
function ensureAudio() {
  if (actx) { if (actx.state === 'suspended') actx.resume(); return; }
  actx = new (window.AudioContext || window.webkitAudioContext)();
  srcNode = actx.createMediaElementSource(video);
  clipGain = actx.createGain();
  masterGain = actx.createGain();
  limiterNode = actx.createDynamicsCompressor();
  limiterNode.threshold.value = -1;
  limiterNode.knee.value = 0;
  limiterNode.ratio.value = 20;
  limiterNode.attack.value = 0.002;
  limiterNode.release.value = 0.06;
  analyser = actx.createAnalyser();
  analyser.fftSize = 2048;
  srcNode.connect(clipGain);
  clipGain.connect(masterGain);
  pipSrc = actx.createMediaElementSource(pipVideo);
  pipGain = actx.createGain();
  pipGain.gain.value = 0;
  pipSrc.connect(pipGain);
  pipGain.connect(masterGain);
  musicSrc = actx.createMediaElementSource(musicEl);
  musicGain = actx.createGain();
  musicGain.gain.value = 0;
  musicSrc.connect(musicGain);
  musicGain.connect(masterGain);
  routeLimiter();
  analyser.connect(actx.destination);
}
function routeLimiter() {
  if (!actx) return;
  masterGain.disconnect(); limiterNode.disconnect();
  if (project.limiter) { masterGain.connect(limiterNode); limiterNode.connect(analyser); }
  else masterGain.connect(analyser);
}

// ---------------------------------------------------------------- playback engine
let playing = false;
let loadedMediaId = null;
let currentIndex = -1;

let loading = null;
function loadMedia(mediaId) {
  // already loaded or on its way: setting src again would throw the position back to 0
  if (loadedMediaId === mediaId && loading) return loading;
  return (loading = new Promise((resolve) => {
    loadedMediaId = mediaId;
    video.src = `/media/${mediaId}`;
    video.addEventListener('loadedmetadata', () => resolve(), { once: true });
    video.addEventListener('error', () => { if (loadedMediaId === mediaId) loadedMediaId = null; resolve(); }, { once: true });
  }));
}
function waitSeek() {
  return new Promise((r) => { video.addEventListener('seeked', r, { once: true }); setTimeout(r, 800); });
}

let seekToken = 0;
let seekBusy = false; // the video hasn't reached the new position yet, so don't read the time from it
let gapClock = null; // while playing through black space there's no video to follow, so count real time
const nextClipIndex = (t) => clipStarts().findIndex((s) => s > t + 1e-6);
async function seek(t, { keepPlaying = playing } = {}) {
  const token = ++seekToken;
  seekBusy = true;
  playhead = clamp(t, 0, totalDur());
  updatePlayheadUI();
  const loc = locate(playhead);
  if (!loc) {
    video.pause(); currentIndex = -1; rotateMainVideo();
    gapClock = null; seekBusy = false;
    const next = project.clips[nextClipIndex(playhead)];
    if (next || !project.clips.length) video.style.visibility = 'hidden';
    if (next) {
      // get the next clip ready so it starts without a hiccup
      loadMedia(next.mediaId).then(() => { if (token === seekToken) video.currentTime = next.in; });
    }
    return;
  }
  currentIndex = loc.index;
  rotateMainVideo();
  await loadMedia(loc.clip.mediaId);
  if (token !== seekToken) return;
  setRate(video, spd(loc.clip));
  if (Math.abs(video.currentTime - loc.local) > 0.05) { video.currentTime = loc.local; await waitSeek(); }
  if (token !== seekToken) return;
  video.style.visibility = '';
  seekBusy = false;
  applyGain();
  if (keepPlaying) { try { await video.play(); } catch {} }
}

function setRate(el, r) {
  if (el.playbackRate !== r) el.playbackRate = r;
  el.preservesPitch = true; // faster without the chipmunk voice
}
async function play() {
  if (!project.clips.length) return;
  ensureAudio();
  if (playhead >= totalDur() - 0.05) playhead = 0;
  playing = true;
  $('playBtn').textContent = '❚❚';
  await seek(playhead, { keepPlaying: true });
}
function pause() {
  playing = false;
  video.pause();
  pipVideo.pause();
  musicEl.pause();
  $('playBtn').textContent = '▶';
}

// ---- picture-in-picture playback: a second <video> kept in sync with the playhead
let pipLoaded = null;
function syncOverlay() {
  const ov = overlayAt(playhead);
  const m = ov && mediaById(ov.mediaId);
  if (!ov || !m) {
    $('pipBox').classList.add('hidden');
    $('pipFrame').classList.add('hidden');
    if (!pipVideo.paused) pipVideo.pause();
    if (pipGain) pipGain.gain.setTargetAtTime(0, actx.currentTime, 0.01);
    return;
  }
  if (pipLoaded !== m.id) { pipLoaded = m.id; pipVideo.src = `/media/${m.id}`; }
  const local = ov.in + (playhead - ov.start) * spd(ov);
  if (pipVideo.readyState >= 1) {
    setRate(pipVideo, spd(ov));
    if (playing) {
      if (Math.abs(pipVideo.currentTime - local) > 0.3) pipVideo.currentTime = local;
      if (pipVideo.paused) pipVideo.play().catch(() => {});
    } else {
      if (!pipVideo.paused) pipVideo.pause();
      if (Math.abs(pipVideo.currentTime - local) > 0.04 && !pipVideo.seeking) pipVideo.currentTime = local;
    }
  }
  if (pipGain) {
    const g = ov.muted ? 0 : (ov.volume / 100) * fadeFactor(ov, local);
    pipGain.gain.setTargetAtTime(g, actx.currentTime, 0.01);
  }
  $('pipBox').classList.toggle('hidden', !m.hasVideo);
  $('pipFrame').classList.toggle('hidden', !m.hasVideo);
  $('pipFrame').classList.toggle('selected', ov.id === selectedId);
  if (m.hasVideo) layoutPip(ov, m);
}

// ---- music track: an <audio> element kept in sync with the playhead
let musicLoaded = null;
function syncMusic() {
  const a = musicAt(playhead);
  const m = a && mediaById(a.mediaId);
  if (!a || !m) {
    if (!musicEl.paused) musicEl.pause();
    if (musicGain) musicGain.gain.setTargetAtTime(0, actx.currentTime, 0.01);
    return;
  }
  if (musicLoaded !== m.id) { musicLoaded = m.id; musicEl.src = `/media/${m.id}`; }
  const local = a.in + (playhead - a.start) * spd(a);
  if (musicEl.readyState >= 1) {
    setRate(musicEl, spd(a));
    if (playing) {
      if (Math.abs(musicEl.currentTime - local) > 0.3) musicEl.currentTime = local;
      if (musicEl.paused) musicEl.play().catch(() => {});
    } else {
      if (!musicEl.paused) musicEl.pause();
      if (Math.abs(musicEl.currentTime - local) > 0.04 && !musicEl.seeking) musicEl.currentTime = local;
    }
  }
  if (musicGain) musicGain.gain.setTargetAtTime(a.muted ? 0 : (a.volume / 100) * fadeFactor(a, local), actx.currentTime, 0.01);
}

function fadeFactor(clip, local) {
  const d = clipDur(clip), pos = (local - clip.in) / spd(clip); // fades are in timeline seconds
  let f = 1;
  const fi = Math.min(clip.fadeIn || 0, d / 2), fo = Math.min(clip.fadeOut || 0, d / 2);
  if (fi > 0 && pos < fi) f *= clamp(pos / fi, 0, 1);
  if (fo > 0 && pos > d - fo) f *= clamp((d - pos) / fo, 0, 1);
  return f;
}
function applyGain() {
  if (!actx || currentIndex < 0) return;
  const clip = project.clips[currentIndex];
  if (!clip) return;
  const g = clip.muted ? 0 : (clip.volume / 100) * fadeFactor(clip, video.currentTime);
  clipGain.gain.setTargetAtTime(g, actx.currentTime, 0.01);
  masterGain.gain.setTargetAtTime(project.masterVolume / 100, actx.currentTime, 0.01);
}

let advancing = false;
async function tickGap() {
  const i = nextClipIndex(playhead);
  if (i < 0) return;
  const now = performance.now(), start = clipStarts()[i];
  if (gapClock !== null) playhead = Math.min(start, playhead + (now - gapClock) / 1000);
  gapClock = now;
  if (playhead >= start - 1e-6) {
    advancing = true;
    await seek(start, { keepPlaying: true });
    advancing = false;
  }
  updatePlayheadUI();
}
async function tick() {
  requestAnimationFrame(tick);
  drawMeter();
  syncOverlay();
  syncMusic();
  if (!playing || advancing || seekBusy) return;
  if (currentIndex < 0) return tickGap();
  const clip = project.clips[currentIndex];
  if (!clip) { pause(); return; }
  const starts = clipStarts();
  playhead = starts[currentIndex] + (video.currentTime - clip.in) / spd(clip);
  applyGain();
  if (video.currentTime >= clip.out - 0.02 || video.ended) {
    advancing = true;
    const next = currentIndex + 1;
    if (next >= project.clips.length) { playhead = totalDur(); pause(); }
    else await seek(starts[currentIndex] + clipDur(clip), { keepPlaying: true }); // next clip, or the black space before it
    advancing = false;
  }
  updatePlayheadUI();
}
requestAnimationFrame(tick);

// ---------------------------------------------------------------- level meter
const meterBuf = new Float32Array(2048);
let peakHold = 0, peakHoldT = 0, clipLedT = 0;
function drawMeter() {
  let peak = 0;
  if (analyser && playing) {
    analyser.getFloatTimeDomainData(meterBuf);
    for (let i = 0; i < meterBuf.length; i++) { const v = Math.abs(meterBuf[i]); if (v > peak) peak = v; }
  }
  const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const pos = (d) => clamp((d + 48) / 48, 0, 1) * 100; // -48..0 dBFS
  $('meterFill').style.width = pos(db) + '%';
  const now = performance.now();
  if (db > peakHold || now - peakHoldT > 1200) { peakHold = db; peakHoldT = now; }
  $('meterPeak').style.left = `calc(${pos(peakHold)}% - 2px)`;
  $('meterDb').textContent = isFinite(peakHold) ? `${peakHold.toFixed(1)} dB` : '-∞ dB';
  if (peak >= 0.999) clipLedT = now;
  $('clipLed').classList.toggle('on', now - clipLedT < 800);
}

// ---------------------------------------------------------------- library
async function refreshLibrary() {
  library = await (await fetch('/api/library')).json();
  // drop clips whose media is gone
  const count = () => project.clips.length + project.overlays.length + project.audio.length;
  const before = count();
  project.clips = project.clips.filter((c) => mediaById(c.mediaId));
  project.overlays = project.overlays.filter((c) => mediaById(c.mediaId));
  project.audio = project.audio.filter((c) => mediaById(c.mediaId));
  moveAudioOverlays();
  if (count() !== before) save();
  library.forEach((m) => { loadPeaks(m.id); makeThumb(m); });
  renderLibrary();
  renderTimeline();
}

function renderLibrary() {
  const list = $('libraryList');
  list.innerHTML = '';
  $('libraryEmpty').classList.toggle('hidden', library.length > 0);
  for (const m of library) {
    const el = document.createElement('div');
    el.className = 'media-item' + (pickedMedia.has(m.id) ? ' picked' : '');
    el.dataset.id = m.id;
    el.title = `${m.name}\n${fmt(m.duration)}${m.width ? ` · ${m.width}×${m.height}` : ''}\n` +
      (m.hasVideo ? 'Click to add to the end of the video' : 'Click to add to the music track at the playhead');
    el.innerHTML = (m.hasVideo
      ? `<video src="/media/${m.id}#t=0.5" preload="metadata" muted></video>`
      : `<div class="audio-only">♫</div>`) +
      `<div class="meta">${escapeHtml(m.name)} · ${fmt(m.duration)}</div>` +
      `<button class="add" title="${m.hasVideo ? 'Add to the end of the video' : 'Add to the music track at the playhead'}">+</button>` +
      `<button class="pip-add" title="${m.hasVideo ? 'Add as picture-in-picture at the playhead' : 'Add to the music track at the playhead, on top of the video'}">${m.hasVideo ? '⧉ PiP' : '♫ Music'}</button>` +
      `<button class="rm" title="Remove from library">✕</button>`;
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('rm')) return removeMedia([m]);
      if (e.target.classList.contains('pip-add')) return m.hasVideo ? addOverlay(m) : addMusic(m);
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        const ids = new Set(pickedMedia);
        if (!ids.delete(m.id)) ids.add(m.id);
        return pickMedia(ids);
      }
      if (!m.hasVideo) return addMusic(m); // audio files go on the music track, over the video
      addClip(m);
    });
    list.appendChild(el);
  }
  pickMedia([...pickedMedia].filter(mediaById));
}

// ---- selecting several files in Your media
function pickMedia(ids) {
  pickedMedia = new Set(ids);
  document.querySelectorAll('.media-item').forEach((x) => x.classList.toggle('picked', pickedMedia.has(x.dataset.id)));
  $('mediaSel').classList.toggle('hidden', !pickedMedia.size);
  $('mediaSelText').textContent = `${pickedMedia.size} selected`;
}
const pickedList = () => library.filter((m) => pickedMedia.has(m.id));
function addPicked() {
  const list = pickedList();
  let added = 0, at = null;
  for (const m of list.filter((x) => x.hasVideo)) { addClip(m); added++; }
  for (const m of list.filter((x) => !x.hasVideo)) { // songs go one after the other
    const a = addMusic(m, at);
    if (a) { added++; at = a.start + clipDur(a); }
  }
  pickMedia([]);
  if (added === list.length) toast(`Added ${added} file${added === 1 ? '' : 's'} to the timeline`);
  else if (added) toast(`Added ${added} of ${list.length} files. There was no room on the music track for the rest.`, true);
}
$('mediaAdd').addEventListener('click', addPicked);
$('mediaRemove').addEventListener('click', () => removeMedia(pickedList()));
$('mediaClear').addEventListener('click', () => pickMedia([]));
function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

async function removeMedia(list) {
  if (!list.length) return;
  const used = allClips().some((c) => list.some((m) => m.id === c.mediaId));
  const what = list.length === 1 ? `"${list[0].name}"` : `${list.length} files`;
  if (!confirm(`Remove ${what} from your media${used ? ' and from the timeline' : ''}? This can't be undone.`)) return;
  for (const m of list) {
    await fetch(`/api/library/${m.id}`, { method: 'DELETE' });
    if (loadedMediaId === m.id) { video.removeAttribute('src'); video.load(); loadedMediaId = null; }
    if (pipLoaded === m.id) { pipVideo.removeAttribute('src'); pipVideo.load(); pipLoaded = null; }
  }
  await refreshLibrary();
}

async function loadPeaks(id) {
  if (peaks[id]) return;
  try { peaks[id] = await (await fetch(`/api/peaks/${id}`)).json(); renderTimeline(); } catch {}
}

function makeThumb(m) {
  if (thumbs[m.id] || !m.hasVideo) return;
  thumbs[m.id] = 'pending';
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = `/media/${m.id}`;
  v.addEventListener('loadeddata', () => { v.currentTime = Math.min(1, m.duration / 3); }, { once: true });
  v.addEventListener('seeked', () => {
    const h = 54, w = Math.round(h * (v.videoWidth / v.videoHeight || 16 / 9));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(v, 0, 0, w, h);
    thumbs[m.id] = c.toDataURL('image/jpeg', 0.7);
    v.removeAttribute('src'); v.load();
    renderTimeline();
  }, { once: true });
}

// uploads
function uploadFiles(files) {
  for (const f of files) {
    if (!/^(video|audio)\//.test(f.type) && !/\.(mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|aac|ogg)$/i.test(f.name)) {
      toast(`Skipped ${f.name}: not a video or audio file`, true); continue;
    }
    const row = document.createElement('div');
    row.className = 'upload-row';
    row.innerHTML = `<div>Uploading ${escapeHtml(f.name)}…</div><div class="progress"><div></div></div>`;
    $('uploads').appendChild(row);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?name=${encodeURIComponent(f.name)}`);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) row.querySelector('.progress div').style.width = (e.loaded / e.total) * 100 + '%'; };
    xhr.onload = async () => {
      row.remove();
      let res; try { res = JSON.parse(xhr.responseText); } catch { res = { error: 'Upload failed' }; }
      if (xhr.status !== 200) return toast(res.error || 'Upload failed', true);
      library.push(res);
      loadPeaks(res.id); makeThumb(res);
      renderLibrary();
      addClip(res);
    };
    xhr.onerror = () => { row.remove(); toast(`Upload of ${f.name} failed`, true); };
    xhr.send(f);
  }
}
$('fileInput').addEventListener('change', (e) => { uploadFiles([...e.target.files]); e.target.value = ''; });
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; $('dropOverlay').classList.remove('hidden'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('dropOverlay').classList.add('hidden');
  if (e.dataTransfer.files.length) uploadFiles([...e.dataTransfer.files]);
});

// ---------------------------------------------------------------- clip operations
function addClip(m) {
  const clip = { id: uid(), mediaId: m.id, in: 0, out: m.duration, volume: 100, muted: false, fadeIn: 0, fadeOut: 0 };
  project.clips.push(clip);
  if (project.clips.length === 1 && m.width && m.height) autoAspect(m);
  selectedId = clip.id;
  commit();
  if (!playing) seek(playhead, { keepPlaying: false });
  toast(`Added "${m.name}" to the timeline`);
}
function autoAspect(m) {
  const r = m.width / m.height;
  project.aspect = r < 0.7 ? '9:16' : r < 0.9 ? '4:5' : r < 1.2 ? '1:1' : '16:9';
  $('aspect').value = project.aspect;
  layoutStage();
}
// free gap on the overlay track that contains time t (overlays never overlap each other)
function overlayGap(t, ignore, list = project.overlays) {
  let from = 0, to = Infinity;
  for (const o of list) {
    if (o === ignore) continue;
    const end = o.start + clipDur(o);
    if (end <= t + 1e-6) from = Math.max(from, end);
    else if (o.start >= t - 1e-6) to = Math.min(to, o.start);
    else return null; // t is inside another overlay
  }
  return { from, to };
}
function pipCorner(ov, corner) {
  const m = mediaById(ov.mediaId);
  const [W, H] = outputSize();
  const aspect = clipAspect(ov, m);
  const wPx = ov.w * W, hPx = wPx / aspect, margin = Math.round(0.03 * Math.min(W, H));
  const pos = {
    tl: [margin, margin], tr: [W - wPx - margin, margin],
    bl: [margin, H - hPx - margin], br: [W - wPx - margin, H - hPx - margin],
    c: [(W - wPx) / 2, (H - hPx) / 2],
  }[corner];
  ov.x = pos[0] / W; ov.y = pos[1] / H;
}
// music / audio track: plays on top of the video, starting at the playhead
function addMusic(m, at = null) {
  if (!project.clips.length) return toast('Add a video to the timeline first, then add music on top of it', true);
  let start = at ?? Math.min(playhead, Math.max(0, totalDur() - 0.5));
  let gap = overlayGap(start, null, project.audio);
  if (!gap) { // playhead is on other music: start right after it
    const o = project.audio.find((x) => start >= x.start && start < x.start + clipDur(x));
    start = o.start + clipDur(o);
    gap = overlayGap(start, null, project.audio);
  }
  if (!gap || gap.to - start < 0.2 || start >= totalDur()) return toast('No room on the music track here. Move the playhead to an empty spot.', true);
  const out = Math.min(m.duration, gap.to - start);
  const a = { id: uid(), mediaId: m.id, start, in: 0, out, volume: 100, muted: false, fadeIn: 0, fadeOut: 0 };
  project.audio.push(a);
  sortOverlays();
  selectedId = a.id;
  commit();
  toast(`Added "${m.name}" to the music track at ${fmt(start)}. Drag it to move it, drag its edges to trim.`);
  return a;
}
// older projects kept audio files on the picture-in-picture track: move them to the music track
function moveAudioOverlays() {
  const audioOnly = project.overlays.filter((o) => { const m = mediaById(o.mediaId); return m && !m.hasVideo; });
  if (!audioOnly.length) return;
  project.overlays = project.overlays.filter((o) => !audioOnly.includes(o));
  for (const o of audioOnly) {
    const free = overlayGap(o.start, null, project.audio);
    if (free && free.to >= o.start + clipDur(o) - 1e-3) project.audio.push(o);
    else project.overlays.push(o); // no room: leave it where it was
  }
  sortOverlays();
}
function addOverlay(m) {
  if (!m.hasVideo) return addMusic(m);
  if (!project.clips.length) return toast('Add a main video to the timeline first, then add picture-in-picture on top', true);
  let start = Math.min(playhead, Math.max(0, totalDur() - 0.5));
  let gap = overlayGap(start);
  if (!gap) { // playhead is on another overlay: start right after it
    const o = overlayAt(start) || project.overlays.find((x) => start >= x.start && start < x.start + clipDur(x));
    start = o.start + clipDur(o);
    gap = overlayGap(start);
  }
  if (!gap || gap.to - start < 0.2 || start >= totalDur()) return toast('No room on the picture-in-picture track here. Move the playhead to an empty spot.', true);
  const out = Math.min(m.duration, gap.to - start);
  const ov = { id: uid(), mediaId: m.id, start, in: 0, out, volume: 100, muted: false, fadeIn: 0, fadeOut: 0,
    x: 0, y: 0, w: 0.3, radius: 24, border: 0, borderColor: '#ffffff', opacity: 100 };
  pipCorner(ov, 'br');
  project.overlays.push(ov);
  sortOverlays();
  selectedId = ov.id;
  commit();
  toast(m.hasVideo ? `Added "${m.name}" as picture-in-picture. Drag it in the preview to move it.` : `Added "${m.name}" as background audio`);
}
function splitAtPlayhead() {
  const sel = selectedClip();
  if (isOverlay(sel) && playhead > sel.start && playhead < sel.start + clipDur(sel)) {
    const local = sel.in + (playhead - sel.start) * spd(sel);
    if (local - sel.in < 0.1 || sel.out - local < 0.1) return toast('Move the playhead further inside the clip to split');
    const b = { ...sel, id: uid(), in: local, start: playhead, fadeIn: 0 };
    sel.out = local; sel.fadeOut = 0;
    floatList(sel).push(b); sortOverlays();
    selectedId = b.id;
    return commit();
  }
  const loc = locate(playhead);
  if (!loc) return toast('Move the playhead onto a clip to split it');
  const c = loc.clip;
  if (loc.local - c.in < 0.1 || c.out - loc.local < 0.1) return toast('Move the playhead further inside the clip to split');
  const b = { ...c, id: uid(), in: loc.local, fadeIn: 0, gap: undefined };
  c.out = loc.local; c.fadeOut = 0;
  project.clips.splice(loc.index + 1, 0, b);
  selectedId = b.id;
  commit();
}
function deleteSelected() {
  const group = selectedClips();
  if (group.length > 1) {
    for (const c of group) {
      const list = floatList(c) || project.clips, i = list.indexOf(c);
      if (list === project.clips && list[i + 1]) setGap(list[i + 1], gapOf(list[i + 1]) + gapOf(c));
      list.splice(i, 1);
    }
    selectedId = null;
    commit();
    seek(Math.min(playhead, totalDur()));
    return toast(`Deleted ${group.length} clips`);
  }
  const sel = selectedClip();
  if (isOverlay(sel)) {
    const list = floatList(sel);
    list.splice(list.indexOf(sel), 1);
    selectedId = null;
    return commit();
  }
  const i = project.clips.findIndex((c) => c.id === selectedId);
  if (i < 0) return;
  const after = project.clips[i + 1];
  if (after) setGap(after, gapOf(after) + gapOf(project.clips[i])); // keep black space around it
  project.clips.splice(i, 1);
  selectedId = project.clips[i]?.id || project.clips[i - 1]?.id || null;
  commit();
  seek(Math.min(playhead, totalDur()));
}
function duplicateSelected() {
  const sel = selectedClip();
  if (isOverlay(sel)) {
    const end = sel.start + clipDur(sel);
    const gap = overlayGap(end, sel, floatList(sel));
    if (!gap || gap.to - end < clipDur(sel) - 1e-3) return toast('No room after this picture-in-picture clip to duplicate it', true);
    const copy = { ...sel, id: uid(), start: end };
    floatList(sel).push(copy); sortOverlays();
    selectedId = copy.id;
    return commit();
  }
  const i = project.clips.findIndex((c) => c.id === selectedId);
  if (i < 0) return;
  const copy = { ...project.clips[i], id: uid(), gap: undefined };
  project.clips.splice(i + 1, 0, copy);
  selectedId = copy.id;
  commit();
}
function commit() { save(); renderTimeline(); renderProps(); }

// ---------------------------------------------------------------- properties panel
function setVolume(v) {
  for (const c of selectedClips()) {
    c.volume = clamp(Math.round(v), 0, 10000);
    c.muted = c.volume === 0;
  }
  save(); renderProps(); renderTimeline(); applyGain();
}
function renderProps() {
  const c = selectedClip();
  $('clipProps').classList.toggle('hidden', !c);
  if (c) {
    const m = mediaById(c.mediaId);
    $('clipName').textContent = m ? m.name : '';
    renderSpeed(c);
    $('rotateVal').textContent = `${rot(c)}°`;
    $('volPct').textContent = `${c.volume}%`;
    $('volPct').style.color = c.volume > 100 ? 'var(--lim)' : '';
    $('volDb').textContent = pctToDb(c.volume);
    $('volSlider').value = Math.min(c.volume, 2000);
    if (document.activeElement !== $('volNumber')) $('volNumber').value = c.volume;
    document.querySelectorAll('#volPresets button').forEach((b) => b.classList.toggle('active', Number(b.dataset.v) === c.volume));
    for (const [id, key] of [['fadeIn', 'fadeIn'], ['fadeOut', 'fadeOut'], ['trimIn', 'in'], ['trimOut', 'out']]) {
      if (document.activeElement !== $(id)) $(id).value = +c[key].toFixed(2);
    }
    $('trimOut').max = m ? m.duration : '';
    $('maximizeBtn').disabled = !(m && m.hasAudio && peaks[m.id]);
    $('clipPropsTitle').textContent = isMusic(c) ? 'Music / audio' : isOverlay(c) ? (m && m.hasVideo ? 'Picture-in-picture clip' : 'Overlay audio') : 'Clip';
    $('rotateBox').classList.toggle('hidden', !(m && m.hasVideo) || isMusic(c));
    $('applyAllBtn').textContent = isMusic(c) ? 'Apply this volume to all music clips' : isOverlay(c) ? 'Apply this volume to all picture-in-picture clips' : 'Apply this volume to all main clips';
  }
  const group = selectedClips(), many = group.length > 1;
  ['trimInRow', 'trimOutRow', 'splitBtn2', 'dupBtn', 'applyAllBtn'].forEach((id) => $(id).classList.toggle('hidden', many));
  if (many) {
    $('clipPropsTitle').textContent = `${group.length} clips selected`;
    $('clipName').textContent = 'Changes here apply to all of them';
    $('rotateBox').classList.toggle('hidden', !group.some(canRotate));
    $('maximizeBtn').disabled = false;
  }
  const ov = !many && isOverlay(c) && !isMusic(c) ? c : null;
  const ovm = ov && mediaById(ov.mediaId);
  $('pipProps').classList.toggle('hidden', !ov);
  if (ov) {
    $('pipVisual').classList.toggle('hidden', !(ovm && ovm.hasVideo));
    const set = (id, v, label) => { if (document.activeElement !== $(id)) $(id).value = v; if (label) $(id + 'Val').textContent = label; };
    set('pipSize', Math.round(ov.w * 100), `${Math.round(ov.w * 100)}%`);
    set('pipOpacity', ov.opacity, `${ov.opacity}%`);
    set('pipRadius', ov.radius, `${ov.radius}`);
    set('pipBorder', ov.border, `${ov.border}`);
    set('pipBorderColor', ov.borderColor);
    set('pipStart', +ov.start.toFixed(2));
  }
  $('masterPct').textContent = `${project.masterVolume}%`;
  $('masterPct').style.color = project.masterVolume > 100 ? 'var(--lim)' : '';
  $('masterDb').textContent = pctToDb(project.masterVolume);
  $('masterSlider').value = project.masterVolume;
  $('limiter').checked = project.limiter;
  $('normalize').checked = project.normalize;
  $('normTarget').value = String(project.normalizeTarget);
  $('totTime').textContent = fmt(totalDur());
}

// ---- rotate in 90° steps
const canRotate = (c) => !isMusic(c) && !!mediaById(c.mediaId)?.hasVideo;
function rotateSelected(step) {
  selectedClips().filter(canRotate).forEach((c) => rotateClip(c, step));
  commit(); rotateMainVideo(); syncOverlay();
}
function rotateClip(c, step) {
  const m = mediaById(c.mediaId);
  if (isOverlay(c)) {
    // turn the PiP around its centre so it stays where you put it
    const [W, H] = outputSize();
    const hOld = (c.w * W) / clipAspect(c, m) / H, cx = c.x + c.w / 2, cy = c.y + hOld / 2;
    c.rotate = (rot(c) + step + 360) % 360 || undefined;
    const a = clipAspect(c, m);
    if (sideways(c)) c.w = Math.min(c.w, (H * a) / W); // keep a tall PiP inside the frame
    const hNew = (c.w * W) / a / H;
    c.x = cx - c.w / 2; c.y = cy - hNew / 2;
  } else {
    c.rotate = (rot(c) + step + 360) % 360 || undefined;
  }
  // a sideways phone video usually wants the matching format
  if (!isOverlay(c) && m && m.width) {
    const tall = clipAspect(c, m) < 0.9, frameTall = ['9:16', '4:5'].includes(project.aspect);
    if (tall !== frameTall) toast(`Tip: switch Format (top bar) to ${tall ? '9:16 Vertical' : '16:9 Landscape'} to fill the frame`);
  }
}
$('rotLeft').addEventListener('click', () => rotateSelected(-90));
$('rotRight').addEventListener('click', () => rotateSelected(90));

// ---- speed (0.25x to 16x)
function renderSpeed(c) {
  const sp = spd(c);
  $('speedVal').textContent = `${sp}×`;
  if (document.activeElement !== $('speedSlider')) $('speedSlider').value = Math.log2(sp);
  if (document.activeElement !== $('speedNumber')) $('speedNumber').value = sp;
  document.querySelectorAll('#speedPresets button').forEach((b) => b.classList.toggle('active', Number(b.dataset.s) === sp));
}
function setSpeed(v) {
  const group = selectedClips(); if (!group.length || !(v > 0)) return;
  const sp = clamp(Math.round(v * 100) / 100, 0.25, 16);
  // keep the playhead on the same moment of the clip it's on
  let on = null, at = 0;
  const loc = locate(playhead), one = group[0];
  if (group.length === 1 && isOverlay(one)) {
    if (playhead >= one.start && playhead < one.start + clipDur(one)) { on = one; at = one.in + (playhead - one.start) * spd(one); }
  } else if (loc && group.some((c) => !isOverlay(c))) { on = loc.clip; at = loc.local; }
  if (group.length === 1 && on && on !== one) on = null;
  for (const c of group) {
    c.speed = sp === 1 ? undefined : sp;
    if (isOverlay(c)) c.out = Math.max(c.in + 0.1, Math.min(c.out, overlayMaxOut(c))); // slowed down: don't run into the next one
    c.fadeIn = Math.min(c.fadeIn || 0, clipDur(c) / 2); c.fadeOut = Math.min(c.fadeOut || 0, clipDur(c) / 2);
  }
  commit();
  if (on) playhead = (isOverlay(on) ? on.start : clipStarts()[project.clips.indexOf(on)]) + (at - on.in) / spd(on);
  seek(Math.min(playhead, totalDur()));
}
$('speedSlider').addEventListener('input', (e) => {
  const v = 2 ** Number(e.target.value);
  setSpeed(v < 1 ? Math.round(v * 20) / 20 : Math.round(v * 10) / 10);
});
$('speedNumber').addEventListener('change', (e) => { if (e.target.value !== '') setSpeed(Number(e.target.value)); });
$('speedPresets').addEventListener('click', (e) => { if (e.target.dataset.s) setSpeed(Number(e.target.dataset.s)); });

$('volSlider').addEventListener('input', (e) => setVolume(Number(e.target.value)));
$('volNumber').addEventListener('input', (e) => { if (e.target.value !== '') setVolume(Number(e.target.value)); });
$('volPresets').addEventListener('click', (e) => { if (e.target.dataset.v) setVolume(Number(e.target.dataset.v)); });
$('maximizeBtn').addEventListener('click', () => {
  const group = selectedClips();
  let done = 0;
  for (const c of group) {
    const p = peaks[c.mediaId]; if (!p || !p.peaks.length) continue;
    const a = Math.floor(c.in * p.rate), b = Math.ceil(c.out * p.rate);
    let max = 0; for (let i = a; i < b && i < p.peaks.length; i++) max = Math.max(max, p.peaks[i]);
    if (max < 0.001) continue;
    const target = 0.977 / (project.masterVolume / 100); // -0.2 dBFS after master
    c.volume = clamp(Math.round((target / max) * 100), 0, 10000);
    c.muted = c.volume === 0;
    done++;
  }
  if (!done) return toast(group.length > 1 ? 'These clips are silent' : 'This clip is silent');
  commit(); applyGain();
  toast(group.length > 1 ? `${done} clips maximized, each to its own loudest level`
    : `Clip set to ${group[0].volume}% — loudest peak now just under 0 dB`);
});
$('applyAllBtn').addEventListener('click', () => {
  const c = selectedClip(); if (!c) return;
  (isOverlay(c) ? floatList(c) : project.clips).forEach((x) => { x.volume = c.volume; x.muted = c.muted; });
  commit(); toast(`All ${isMusic(c) ? 'music' : isOverlay(c) ? 'picture-in-picture' : 'main'} clips set to ${c.volume}%`);
});

// picture-in-picture look
function pipField(id, apply, evt = 'input') {
  $(id).addEventListener(evt, (e) => {
    const ov = selectedClip(); if (!isOverlay(ov) || e.target.value === '') return;
    apply(ov, e.target.value); save(); renderProps(); syncOverlay();
  });
}
pipField('pipSize', (ov, v) => {
  // resize around the box centre so it stays where you put it
  const m = mediaById(ov.mediaId), [W, H] = outputSize();
  const aspect = clipAspect(ov, m);
  const cx = ov.x + ov.w / 2, cy = ov.y + (ov.w * W) / aspect / H / 2;
  ov.w = clamp(Number(v) / 100, 0.05, 1);
  ov.x = cx - ov.w / 2; ov.y = cy - (ov.w * W) / aspect / H / 2;
});
pipField('pipOpacity', (ov, v) => (ov.opacity = clamp(Math.round(v), 10, 100)));
pipField('pipRadius', (ov, v) => (ov.radius = clamp(Math.round(v), 0, 300)));
pipField('pipBorder', (ov, v) => (ov.border = clamp(Math.round(v), 0, 40)));
pipField('pipBorderColor', (ov, v) => (ov.borderColor = v));
$('pipStart').addEventListener('change', (e) => {
  const ov = selectedClip(); if (!isOverlay(ov) || e.target.value === '') return;
  moveOverlayTo(ov, Number(e.target.value));
  commit();
});
$('pipCorners').addEventListener('click', (e) => {
  const ov = selectedClip(); const k = e.target.dataset.corner;
  if (!isOverlay(ov) || !k) return;
  if (k === 'full') { ov.w = 1; ov.x = 0; ov.y = 0; pipCorner(ov, 'c'); }
  else pipCorner(ov, k);
  save(); renderProps(); syncOverlay();
});
function moveOverlayTo(ov, t) {
  // keep it clear of its neighbours on the overlay track
  const d = clipDur(ov);
  const others = floatList(ov).filter((o) => o !== ov);
  let prevEnd = 0, nextStart = Infinity;
  for (const o of others) {
    const end = o.start + clipDur(o);
    if (o.start + clipDur(o) / 2 <= ov.start + d / 2) prevEnd = Math.max(prevEnd, end);
    else nextStart = Math.min(nextStart, o.start);
  }
  ov.start = clamp(t, prevEnd, Math.max(prevEnd, nextStart - d));
  sortOverlays();
}
function numField(id, apply) {
  $(id).addEventListener('change', (e) => {
    if (e.target.value === '') return;
    // fades go on every selected clip; start/end only make sense for one
    const list = id.startsWith('fade') ? selectedClips() : [selectedClip()].filter(Boolean);
    if (!list.length) return;
    list.forEach((c) => apply(c, Number(e.target.value))); commit();
  });
}
numField('fadeIn', (c, v) => (c.fadeIn = clamp(v, 0, clipDur(c) / 2)));
numField('fadeOut', (c, v) => (c.fadeOut = clamp(v, 0, clipDur(c) / 2)));
numField('trimIn', (c, v) => (c.in = clamp(v, 0, c.out - 0.1)));
numField('trimOut', (c, v) => (c.out = clamp(v, c.in + 0.1, Math.min(mediaById(c.mediaId)?.duration ?? v, overlayMaxOut(c)))));
// an overlay clip can't run into the next one on its track
function overlayMaxOut(c) {
  if (!isOverlay(c)) return Infinity;
  const next = floatList(c).filter((o) => o !== c && o.start >= c.start).reduce((a, o) => Math.min(a, o.start), Infinity);
  return c.in + (next - c.start) * spd(c);
}

$('masterSlider').addEventListener('input', (e) => { project.masterVolume = Number(e.target.value); save(); renderProps(); renderTimeline(); applyGain(); });
$('limiter').addEventListener('change', (e) => {
  project.limiter = e.target.checked; save(); routeLimiter(); renderTimeline();
  if (!project.limiter) toast('Limiter off: boosted audio may crackle (red areas on the timeline)');
});
$('normalize').addEventListener('change', (e) => { project.normalize = e.target.checked; save(); });
$('normTarget').addEventListener('change', (e) => { project.normalizeTarget = Number(e.target.value); project.normalize = true; save(); renderProps(); });
$('projectName').addEventListener('input', (e) => { project.name = e.target.value; save(); });

$('splitBtn').addEventListener('click', splitAtPlayhead);
$('splitBtn2').addEventListener('click', splitAtPlayhead);
$('delBtn').addEventListener('click', deleteSelected);
$('deleteBtn').addEventListener('click', deleteSelected);
$('dupBtn').addEventListener('click', duplicateSelected);
$('playBtn').addEventListener('click', () => (playing ? pause() : play()));
$('toStartBtn').addEventListener('click', () => seek(0));

// ---------------------------------------------------------------- stage / aspect
const ASPECTS = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] };
function outputSize() {
  const [aw, ah] = ASPECTS[project.aspect] || [16, 9];
  const short = project.resolution;
  return aw >= ah ? [Math.round((short * aw) / ah / 2) * 2, short] : [short, Math.round((short * ah) / aw / 2) * 2];
}
function layoutStage() {
  const [aw, ah] = ASPECTS[project.aspect] || [16, 9];
  const wrap = $('stageWrap').getBoundingClientRect();
  const maxW = wrap.width - 32, maxH = wrap.height - 32;
  let w = maxW, h = (w * ah) / aw;
  if (h > maxH) { h = maxH; w = (h * aw) / ah; }
  $('stage').style.width = Math.max(0, w) + 'px';
  $('stage').style.height = Math.max(0, h) + 'px';
  rotateMainVideo();
}
new ResizeObserver(layoutStage).observe($('stageWrap'));

// ---- picture-in-picture box in the preview (drag to move, any edge or corner to resize)
function layoutPip(ov, m) {
  const box = $('pipBox'), frame = $('pipFrame');
  const sw = $('stage').clientWidth, sh = $('stage').clientHeight;
  const aspect = clipAspect(ov, m);
  const w = ov.w * sw, h = w / aspect, k = sh / 1080; // radius/border are in 1080p pixels
  for (const el of [box, frame]) {
    el.style.left = ov.x * sw + 'px';
    el.style.top = ov.y * sh + 'px';
    el.style.width = w + 'px';
    el.style.height = h + 'px';
  }
  rotateVideoEl(pipVideo, rot(ov), w, h);
  box.style.opacity = ov.opacity / 100;
  box.style.borderRadius = Math.min(ov.radius * k, Math.min(w, h) / 2) + 'px';
  box.style.boxShadow = ov.border > 0 ? `0 0 0 ${Math.max(1, ov.border * k)}px ${ov.borderColor}` : 'none';
}
$('pipBox').addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const ov = overlayAt(playhead); if (!ov) return;
  e.preventDefault(); e.stopPropagation();
  if (selectedId !== ov.id) { selectedId = ov.id; renderTimeline(); renderProps(); }
  const sw = $('stage').clientWidth, sh = $('stage').clientHeight;
  const sx = e.clientX, sy = e.clientY, orig = { x: ov.x, y: ov.y, w: ov.w };
  const move = (ev) => {
    const dx = (ev.clientX - sx) / sw, dy = (ev.clientY - sy) / sh;
    {
      const m = mediaById(ov.mediaId), aspect = clipAspect(ov, m);
      const hFrac = (ov.w * sw) / aspect / sh;
      // keep at least a sliver on screen; snap to the safe margin near the edges
      let x = clamp(orig.x + dx, -ov.w + 0.05, 0.95), y = clamp(orig.y + dy, -hFrac + 0.05, 0.95);
      const snap = 0.012, mx = 0.03 * Math.min(sw, sh) / sw, my = 0.03 * Math.min(sw, sh) / sh;
      for (const tx of [0, mx, 1 - ov.w - mx, 1 - ov.w, (1 - ov.w) / 2]) if (Math.abs(x - tx) < snap) x = tx;
      for (const ty of [0, my, 1 - hFrac - my, 1 - hFrac, (1 - hFrac) / 2]) if (Math.abs(y - ty) < snap) y = ty;
      ov.x = x; ov.y = y;
    }
    syncOverlay(); renderProps();
  };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); save(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
// Resize from any edge or corner. The PiP keeps its video's shape, so the side or corner
// opposite the one you grab stays put (edges keep the other axis centred).
$('pipFrame').addEventListener('pointerdown', (e) => {
  const h = e.target.dataset && e.target.dataset.h;
  if (!h || e.button !== 0) return;
  const ov = overlayAt(playhead); if (!ov) return;
  e.preventDefault(); e.stopPropagation();
  if (selectedId !== ov.id) { selectedId = ov.id; renderTimeline(); renderProps(); }
  const m = mediaById(ov.mediaId), aspect = clipAspect(ov, m);
  const sw = $('stage').clientWidth, sh = $('stage').clientHeight;
  const L0 = ov.x * sw, T0 = ov.y * sh, W0 = ov.w * sw, H0 = W0 / aspect;
  const sx = e.clientX, sy = e.clientY;
  const move = (ev) => {
    const dx = ev.clientX - sx, dy = ev.clientY - sy;
    // proposed new width from the horizontal and vertical pull of this handle
    const fromX = h.includes('e') ? W0 + dx : h.includes('w') ? W0 - dx : null;
    const fromY = h.includes('s') ? (H0 + dy) * aspect : h.includes('n') ? (H0 - dy) * aspect : null;
    let w = fromX !== null && fromY !== null
      ? (Math.abs(fromX - W0) > Math.abs(fromY - W0) ? fromX : fromY) // corner: follow the bigger pull
      : fromX ?? fromY;
    w = clamp(w, 0.05 * sw, sw);
    const hh = w / aspect;
    const L = h.includes('e') ? L0 : h.includes('w') ? L0 + W0 - w : L0 + (W0 - w) / 2;
    const T = h.includes('s') ? T0 : h.includes('n') ? T0 + H0 - hh : T0 + (H0 - hh) / 2;
    ov.w = w / sw; ov.x = L / sw; ov.y = T / sh;
    syncOverlay(); renderProps();
  };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); save(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
// show the handles while hovering the PiP
$('pipBox').addEventListener('pointerenter', () => $('pipFrame').classList.add('hover'));
$('pipBox').addEventListener('pointerleave', (e) => {
  if (!$('pipFrame').contains(e.relatedTarget)) $('pipFrame').classList.remove('hover');
});
$('pipFrame').addEventListener('pointerleave', (e) => {
  if (e.relatedTarget !== $('pipBox')) $('pipFrame').classList.remove('hover');
});

$('aspect').addEventListener('change', (e) => { project.aspect = e.target.value; save(); layoutStage(); });
$('resolution').addEventListener('change', (e) => { project.resolution = Number(e.target.value); save(); });

// ---------------------------------------------------------------- timeline
const PAD = 16;
const track = $('track');
function renderTimeline() {
  const total = totalDur();
  const scrollW = $('tlScroll').clientWidth;
  const ovEnd = [...project.overlays, ...project.audio].reduce((a, o) => Math.max(a, o.start + clipDur(o)), 0);
  const width = Math.max(scrollW, Math.max(total, ovEnd) * zoom + PAD * 2 + 200);
  $('tlInner').style.width = width + 'px';
  renderOverlayTrack(total);
  renderFloatTrack($('muTrack'), project.audio, total,
    '<div class="ov-empty">Music track: click an audio file (MP3, WAV…) in Your media to put it here, on top of the video</div>');
  track.innerHTML = '';
  const chosen = new Set(selectedClips().map((c) => c.id));
  $('stageEmpty').classList.toggle('hidden', project.clips.length > 0);
  project.clips.forEach((c, i) => {
    const m = mediaById(c.mediaId);
    if (gapOf(c)) track.appendChild(gapElement(c));
    const el = document.createElement('div');
    el.className = 'clip' + (chosen.has(c.id) ? ' selected' : '');
    el.dataset.id = c.id;
    el.style.width = Math.max(4, clipDur(c) * zoom - 2) + 'px';
    el.dataset.index = i;
    const thumb = thumbs[c.mediaId];
    const badge = c.muted ? '<span class="badge">MUTED</span>'
      : c.volume !== 100 ? `<span class="badge${c.volume > 100 ? ' boost' : ''}">${c.volume}%</span>` : '';
    const speedBadge = (spd(c) !== 1 ? `<span class="badge speed">${spd(c)}×</span>` : '') +
      (rot(c) ? `<span class="badge rot">⟳${rot(c)}°</span>` : '');
    el.innerHTML =
      `<div class="thumbs" style="${thumb && thumb !== 'pending' ? `background-image:url(${thumb})` : ''}"></div>` +
      `<canvas></canvas><div class="label">${escapeHtml(m ? m.name : 'missing')}</div>${badge}${speedBadge}` +
      `<div class="handle l"></div><div class="handle r"></div>`;
    track.appendChild(el);
    drawWave(el.querySelector('canvas'), c);
    bindClip(el, c);
  });
  drawRuler();
  updatePlayheadUI();
  $('totTime').textContent = fmt(total);
}

const ovTrack = $('ovTrack');
function renderOverlayTrack(total) {
  renderFloatTrack(ovTrack, project.overlays, total,
    '<div class="ov-empty">Picture-in-picture track: hover a video in Your media and click <b>⧉ PiP</b></div>');
}
function renderFloatTrack(trackEl, list, total, emptyHtml) {
  trackEl.innerHTML = list.length ? '' : emptyHtml;
  const chosen = new Set(selectedClips().map((c) => c.id));
  for (const o of list) {
    const m = mediaById(o.mediaId);
    const el = document.createElement('div');
    const sound = list === project.audio || (m && !m.hasVideo);
    el.className = 'clip ov' + (chosen.has(o.id) ? ' selected' : '') + (sound ? ' audio' : '');
    el.dataset.id = o.id;
    el.style.left = o.start * zoom + 'px';
    el.style.width = Math.max(4, clipDur(o) * zoom - 2) + 'px';
    const thumb = thumbs[o.mediaId];
    const badge = o.muted ? '<span class="badge">MUTED</span>'
      : o.volume !== 100 ? `<span class="badge${o.volume > 100 ? ' boost' : ''}">${o.volume}%</span>` : '';
    const speedBadge = spd(o) !== 1 ? `<span class="badge speed">${spd(o)}×</span>` : '';
    el.innerHTML =
      `<div class="thumbs" style="${thumb && thumb !== 'pending' ? `background-image:url(${thumb})` : ''}"></div>` +
      `<canvas></canvas><div class="label">${sound ? '♫' : '⧉'} ${escapeHtml(m ? m.name : 'missing')}</div>${badge}${speedBadge}` +
      `<div class="handle l"></div><div class="handle r"></div>`;
    if (o.start + clipDur(o) > total + 1e-3) {
      // part past the end of the main video won't be exported
      const cut = document.createElement('div');
      cut.className = 'ov-cut';
      cut.style.left = Math.max(0, (total - o.start) * zoom) + 'px';
      cut.title = 'This part is past the end of the main video and won\'t be in the export';
      el.appendChild(cut);
    }
    trackEl.appendChild(el);
    drawWave(el.querySelector('canvas'), o);
    bindOverlay(el, o);
  }
}

function bindOverlay(el, o) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (groupPress(e, el)) return;
    const handle = e.target.classList.contains('handle') ? (e.target.classList.contains('l') ? 'l' : 'r') : null;
    const startX = e.clientX;
    const orig = { in: o.in, out: o.out, start: o.start };
    const media = mediaById(o.mediaId);
    const others = floatList(o).filter((x) => x !== o);
    const prevEnd = others.filter((x) => x.start < orig.start).reduce((a, x) => Math.max(a, x.start + clipDur(x)), 0);
    const nextStart = others.filter((x) => x.start >= orig.start).reduce((a, x) => Math.min(a, x.start), Infinity);
    let moved = false;
    if (selectedId !== o.id) {
      selectClips([o.id]); renderProps();
    }
    const move = (ev) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 4) return;
      moved = true;
      const dt = dx / zoom;
      if (handle === 'l') {
        // trim the front: the clip's end stays put on the timeline
        const sp = spd(o);
        const d = clamp(dt, Math.max(-orig.in / sp, prevEnd - orig.start), (orig.out - orig.in - 0.1) / sp);
        o.in = orig.in + d * sp; o.start = orig.start + d;
      } else if (handle === 'r') {
        o.out = clamp(orig.out + dt * spd(o), o.in + 0.1, Math.min(media ? media.duration : Infinity, o.in + (nextStart - o.start) * spd(o)));
      } else {
        o.start = clamp(orig.start + dt, prevEnd, Math.max(prevEnd, nextStart - clipDur(o)));
      }
      el.style.left = o.start * zoom + 'px';
      el.style.width = Math.max(4, clipDur(o) * zoom - 2) + 'px';
      if (handle) drawWave(el.querySelector('canvas'), o);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!moved) {
        const r = el.getBoundingClientRect();
        seek(clamp(o.start + (e.clientX - r.left) / zoom, 0, totalDur()));
        renderProps();
        return;
      }
      sortOverlays();
      commit();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

function drawWave(canvas, c) {
  const w = canvas.clientWidth || 100, h = canvas.clientHeight || 50;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const p = peaks[c.mediaId];
  if (!p || !p.peaks.length) return;
  const gain = c.muted ? 0 : (c.volume / 100) * (project.masterVolume / 100);
  const mid = h / 2;
  const css = getComputedStyle(document.documentElement);
  const colors = { ok: css.getPropertyValue('--ok'), lim: css.getPropertyValue('--lim'), bad: css.getPropertyValue('--bad') };
  for (let x = 0; x < w; x++) {
    const t0 = c.in + (x / w) * srcDur(c), t1 = c.in + ((x + 1) / w) * srcDur(c);
    let max = 0;
    for (let k = Math.floor(t0 * p.rate); k <= Math.floor(t1 * p.rate) && k < p.peaks.length; k++) max = Math.max(max, p.peaks[k]);
    const level = max * gain;
    ctx.fillStyle = level > 1 ? (project.limiter ? colors.lim : colors.bad) : colors.ok;
    const bh = Math.min(level, 1) * (h / 2 - 2);
    ctx.fillRect(x, mid - bh, 1, bh * 2 || 1);
  }
}

function drawRuler() {
  const cv = $('ruler');
  const w = $('tlInner').clientWidth;
  const dpr = window.devicePixelRatio || 1;
  cv.style.width = w + 'px';
  cv.width = w * dpr; cv.height = 24 * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, 24);
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find((s) => s * zoom >= 70) || 600;
  ctx.fillStyle = '#8b93a3'; ctx.strokeStyle = '#3a4050';
  ctx.font = '10px Segoe UI, sans-serif';
  for (let t = 0; PAD + t * zoom < w; t += step) {
    const x = PAD + t * zoom;
    ctx.beginPath(); ctx.moveTo(x + 0.5, 12); ctx.lineTo(x + 0.5, 24); ctx.stroke();
    ctx.fillText(fmt(t).replace(/\.0$/, ''), x + 3, 10);
    const sub = x + (step * zoom) / 2;
    ctx.beginPath(); ctx.moveTo(sub + 0.5, 19); ctx.lineTo(sub + 0.5, 24); ctx.stroke();
  }
}

function updatePlayheadUI() {
  $('playhead').style.left = PAD + playhead * zoom + 'px';
  $('curTime').textContent = fmt(playhead);
  if (playing) {
    const sc = $('tlScroll'), x = PAD + playhead * zoom;
    if (x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = x - 80;
  }
}

function timeFromEvent(e, pastEnd = false) {
  const r = $('tlInner').getBoundingClientRect();
  return clamp((e.clientX - r.left - PAD) / zoom, 0, pastEnd ? Infinity : totalDur());
}

// scrub on the ruler
function startScrub(e) {
  if (e.button !== 0) return;
  const was = playing; if (was) pause();
  seek(timeFromEvent(e), { keepPlaying: false });
  const move = (ev) => seek(timeFromEvent(ev), { keepPlaying: false });
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); if (was) play(); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
$('ruler').addEventListener('pointerdown', startScrub);
$('tlInner').addEventListener('pointerdown', (e) => {
  if ([$('tlInner'), track, ovTrack, $('muTrack')].includes(e.target) || e.target.classList.contains('ov-empty') || e.target.classList.contains('gap')) {
    // empty part of the timeline: drag a box around clips, or click to move the playhead
    startBoxSelect(e, $('tlScroll'), '#tlInner .clip', selectedClips().map((c) => c.id), (ids) => selectClips(ids), (moved) => {
      if (!moved) {
        if (multi.size > 1 && multi.has(selectedId)) selectClips([]);
        seek(timeFromEvent(e));
      }
      renderProps();
    });
  }
});

// ---- selecting several things at once
// Drag a box; everything it touches gets selected. Ctrl or Shift adds to what's already selected.
function startBoxSelect(e, scroller, itemSelector, current, pick, done) {
  if (e.button !== 0) return;
  const base = e.ctrlKey || e.metaKey || e.shiftKey ? current : [];
  const x0 = e.clientX + scroller.scrollLeft, y0 = e.clientY + scroller.scrollTop;
  let mx = e.clientX, my = e.clientY, box = null, raf = 0;
  const update = () => {
    const ax = x0 - scroller.scrollLeft, ay = y0 - scroller.scrollTop, v = scroller.getBoundingClientRect();
    const l = Math.min(ax, mx), t = Math.min(ay, my), rr = Math.max(ax, mx), b = Math.max(ay, my);
    const L = Math.max(l, v.left), T = Math.max(t, v.top);
    Object.assign(box.style, { left: L + 'px', top: T + 'px',
      width: Math.max(0, Math.min(rr, v.right) - L) + 'px', height: Math.max(0, Math.min(b, v.bottom) - T) + 'px' });
    const ids = new Set(base);
    document.querySelectorAll(itemSelector).forEach((el) => {
      const q = el.getBoundingClientRect();
      if (q.left < rr && q.right > l && q.top < b && q.bottom > t) ids.add(el.dataset.id);
    });
    pick(ids);
  };
  // keep scrolling while the mouse is held at an edge
  const autoScroll = () => {
    const v = scroller.getBoundingClientRect(), pull = (p, lo, hi) => (p < lo + 20 ? -10 : p > hi - 20 ? 10 : 0);
    const sl = scroller.scrollLeft, st = scroller.scrollTop;
    if (scroller.scrollWidth > scroller.clientWidth) scroller.scrollLeft += pull(mx, v.left, v.right);
    if (scroller.scrollHeight > scroller.clientHeight) scroller.scrollTop += pull(my, v.top, v.bottom);
    if (scroller.scrollLeft !== sl || scroller.scrollTop !== st) update();
    raf = requestAnimationFrame(autoScroll);
  };
  const move = (ev) => {
    mx = ev.clientX; my = ev.clientY;
    if (!box) {
      if (Math.hypot(mx - e.clientX, my - e.clientY) < 5) return;
      box = document.createElement('div'); box.className = 'select-box';
      document.body.appendChild(box);
      raf = requestAnimationFrame(autoScroll);
    }
    update();
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    cancelAnimationFrame(raf);
    if (box) {
      box.remove();
      // letting go over a file must not count as clicking it
      const stop = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      window.addEventListener('click', stop, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 0);
    }
    done(!!box);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}
const libraryPanel = document.querySelector('.library');
libraryPanel.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button, label, input')) return;
  if (e.clientX > libraryPanel.getBoundingClientRect().left + libraryPanel.clientWidth) return; // scroll bar
  const onFile = e.target.closest('.media-item');
  startBoxSelect(e, libraryPanel, '.media-item', [...pickedMedia], pickMedia, (moved) => { if (!moved && !onFile) pickMedia([]); });
});

// Ctrl+A works on whichever side you used last
let lastArea = null;
window.addEventListener('pointerdown', (e) => {
  const tl = e.target.closest('#tlInner'), lib = e.target.closest('.library');
  if (!tl && !lib) return;
  lastArea = tl ? 'timeline' : 'media';
  if (tl && pickedMedia.size) pickMedia([]);
  // leave any box being typed in, so shortcuts reach the timeline instead
  const a = document.activeElement;
  if (a && a !== document.body && !a.contains(e.target)) {
    a.blur();
    if (!e.target.isConnected) { // leaving the box redrew the timeline: press on the new element
      e.stopPropagation(); e.preventDefault();
      document.elementFromPoint(e.clientX, e.clientY)?.dispatchEvent(new PointerEvent('pointerdown', e));
    }
  }
}, true);
function selectAll() {
  const hasClips = allClips().length > 0;
  if (library.length && (lastArea === 'media' || !hasClips)) { lastArea = 'media'; return pickMedia(library.map((m) => m.id)); }
  pickMedia([]);
  selectClips(allClips().map((c) => c.id));
  renderProps();
}

// Pressing on a clip: Ctrl/Shift+click adds or removes it, dragging a selected one moves the group.
// Returns true when it has dealt with the press.
function groupPress(e, el) {
  const id = el.dataset.id, ids = new Set(selectedClips().map((c) => c.id));
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    if (!ids.delete(id)) ids.add(id);
    selectClips(ids, id); renderProps();
    return true;
  }
  if (ids.size < 2 || !ids.has(id)) return false;
  if (e.target.classList.contains('handle')) { selectClips([id], id); renderProps(); return false; } // trimming is one at a time
  dragGroup(e, el, ids);
  return true;
}
function dragGroup(e, el, ids) {
  const held = allClips().find((c) => c.id === el.dataset.id);
  const cs = clipStarts();
  const mains = project.clips.map((c, i) => ({ c, s: cs[i], e: cs[i] + clipDur(c), sel: ids.has(c.id) }));
  const picked = mains.filter((x) => x.sel), others = mains.filter((x) => !x.sel);
  const floats = [...project.overlays, ...project.audio].filter((o) => ids.has(o.id));
  // how far the group can go: not before 0, and not over other PiP or music clips
  let lo = -Math.min(...picked.map((x) => x.s), ...floats.map((o) => o.start)), hi = Infinity;
  for (const list of [project.overlays, project.audio]) list.forEach((o, i) => {
    if (!ids.has(o.id)) return;
    const prev = list[i - 1], next = list[i + 1];
    if (prev && !ids.has(prev.id)) lo = Math.max(lo, prev.start + clipDur(prev) - o.start);
    if (next && !ids.has(next.id)) hi = Math.min(hi, next.start - o.start - clipDur(o));
  });
  lo = Math.min(lo, 0); hi = Math.max(hi, 0);
  const plan = (dt, pointerT) => {
    dt = clamp(dt, lo, hi);
    let best = 8 / zoom, to = dt;
    const snap = (d) => { if (Math.abs(d - dt) < best) { best = Math.abs(d - dt); to = d; } };
    for (const x of picked) { snap(-x.s); for (const o of others) { snap(o.e - x.s); snap(o.s - x.e); } }
    dt = clamp(to, lo, hi);
    const hits = picked.some((x) => others.some((o) => x.s + dt < o.e - 1e-6 && x.e + dt > o.s + 1e-6));
    const at = (x) => x.s + (x.sel ? dt : 0);
    if (!hits) return { mode: 'place', dt, list: [...mains].sort((a, b) => at(a) - at(b)) };
    if (!isOverlay(held) && !picked.some((x) => pointerT >= x.s && pointerT < x.e)) {
      const n = others.filter((o) => pointerT > (o.s + o.e) / 2).length;
      const list = [...others.slice(0, n), ...picked, ...others.slice(n)];
      if (list.some((x, i) => x !== mains[i])) return { mode: 'insert', list, n };
    }
    // same order: stop at the clip before, push the clips after
    const room = mains.filter((x, i) => x.sel && !(mains[i - 1] && mains[i - 1].sel)).map((x) => gapOf(x.c));
    return { mode: 'place', dt: Math.max(dt, -Math.min(...room)), list: mains };
  };
  const apply = (p) => {
    if (p.mode === 'place') {
      let end = 0;
      for (const x of p.list) { setGap(x.c, x.s + (x.sel ? p.dt : 0) - end); end += gapOf(x.c) + clipDur(x.c); }
      floats.forEach((o) => { o.start = Math.max(0, o.start + p.dt); });
      sortOverlays();
    } else {
      // black space between clips that were side by side moves with them, the rest stays behind
      mains.forEach((x, i) => {
        if (!x.sel || (mains[i - 1] && mains[i - 1].sel)) return;
        const after = mains.slice(i).find((o) => !o.sel);
        if (after) setGap(after.c, gapOf(after.c) + gapOf(x.c));
        delete x.c.gap;
      });
      const next = others[p.n];
      if (next) setGap(next.c, gapOf(next.c) - picked.reduce((a, x) => a + gapOf(x.c) + clipDur(x.c), 0));
    }
    project.clips = p.list.map((x) => x.c);
  };
  const elOf = (id) => document.querySelector(`#tlInner .clip[data-id="${id}"]`);
  const show = (id, px) => { const x = elOf(id); if (x) { x.classList.add('dragging'); x.style.transform = `translateX(${px}px)`; } };
  let p = null, marker = null;
  const move = (ev) => {
    const dx = ev.clientX - e.clientX;
    if (!p && Math.abs(dx) < 4) return;
    p = plan(dx / zoom, timeFromEvent(ev, true));
    const place = p.mode === 'place';
    picked.forEach((x) => show(x.c.id, place ? p.dt * zoom : dx));
    floats.forEach((o) => show(o.id, place ? p.dt * zoom : 0));
    if (marker) { marker.remove(); marker = null; }
    if (!place) {
      marker = document.createElement('div'); marker.className = 'drop-marker';
      const ref = others[p.n], last = others[others.length - 1];
      marker.style.left = (ref ? ref.s : last.e) * zoom - 2 + 'px';
      track.appendChild(marker);
    }
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    if (p) { apply(p); commit(); return seek(Math.min(playhead, totalDur())); }
    selectClips([held.id], held.id); renderProps(); // plain click: back to just this one
    seek(clamp(timeFromEvent(e), 0, totalDur()));
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

// black space on the timeline, with a button to close it
function gapElement(c) {
  const g = document.createElement('div');
  g.className = 'gap';
  g.style.width = gapOf(c) * zoom + 'px';
  g.title = `Black space: ${gapOf(c).toFixed(1)}s`;
  const x = document.createElement('button');
  x.textContent = '✕'; x.title = 'Remove this black space';
  x.addEventListener('click', () => { delete c.gap; commit(); seek(Math.min(playhead, totalDur())); });
  g.appendChild(x);
  return g;
}
// Where would clip c land if its left edge is dropped at time t (mouse at pointerT)?
// 'place': it sits at that time, leaving black space. 'insert': it's on top of another clip, so it changes order.
function planDrop(c, t, pointerT) {
  const starts = clipStarts(), from = project.clips.indexOf(c), d = clipDur(c);
  const others = project.clips.map((o, i) => ({ o, s: starts[i], e: starts[i] + clipDur(o) })).filter((x) => x.o !== c);
  t = Math.max(0, t);
  const snap = 8 / zoom;
  if (t < snap) t = 0;
  for (const x of others) {
    if (Math.abs(t - x.e) < snap) { t = x.e; break; }
    if (Math.abs(t + d - x.s) < snap) { t = x.s - d; break; }
  }
  t = Math.max(0, t);
  const hits = () => others.some((x) => t < x.e - 1e-6 && t + d > x.s + 1e-6);
  if (!hits()) return { mode: 'place', t, to: others.filter((x) => x.e <= t + 1e-6).length };
  const to = others.filter((x) => pointerT > (x.s + x.e) / 2).length;
  if (to !== from) return { mode: 'insert', to };
  // still in its own slot: stop at the clip before, push the clips after
  return { mode: 'place', t: Math.max(t, from ? others[from - 1].e : 0), to };
}
function applyDrop(c, plan) {
  const starts = new Map(clipStarts().map((s, i) => [project.clips[i], s]));
  const from = project.clips.indexOf(c), list = project.clips.filter((o) => o !== c);
  if (plan.mode === 'place') {
    starts.set(c, plan.t);
    list.splice(plan.to, 0, c);
    let end = 0; // everything else stays where it is, unless it has to make room
    for (const o of list) { setGap(o, starts.get(o) - end); end += gapOf(o) + clipDur(o); }
  } else {
    if (list[from]) setGap(list[from], gapOf(list[from]) + gapOf(c));
    const next = list[plan.to];
    if (next) setGap(next, gapOf(next) - clipDur(c));
    delete c.gap;
    list.splice(plan.to, 0, c);
  }
  project.clips = list;
}

function bindClip(el, c) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (groupPress(e, el)) return;
    const handle = e.target.classList.contains('handle') ? (e.target.classList.contains('l') ? 'l' : 'r') : null;
    const startX = e.clientX;
    const index = project.clips.indexOf(c), nextClip = project.clips[index + 1];
    const orig = { in: c.in, out: c.out, start: clipStarts()[index], nextGap: nextClip ? gapOf(nextClip) : 0 };
    const media = mediaById(c.mediaId);
    let moved = false, marker = null, plan = null;
    if (selectedId !== c.id) { selectClips([c.id]); renderProps(); }

    const move = (ev) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 4) return;
      moved = true;
      const dt = dx / zoom;
      if (handle === 'l') {
        // The left edge follows the mouse and the right end stays put, so you see exactly
        // where the clip will start. The gap this leaves closes when you let go.
        c.in = clamp(orig.in + dt * spd(c), 0, c.out - 0.1);
        el.style.marginLeft = ((c.in - orig.in) / spd(c)) * zoom + 'px';
        el.style.width = Math.max(4, clipDur(c) * zoom - 2) + 'px';
        el.classList.add('trimming');
        drawWave(el.querySelector('canvas'), c);
      } else if (handle === 'r') {
        c.out = clamp(orig.out + dt * spd(c), c.in + 0.1, media ? media.duration : orig.out + dt * spd(c));
        el.style.width = Math.max(4, clipDur(c) * zoom - 2) + 'px';
        if (orig.nextGap) { // making it longer uses up the black space after it first
          const left = orig.nextGap - Math.max(0, (c.out - orig.out) / spd(c));
          setGap(nextClip, left);
          const g = el.nextElementSibling;
          if (g && g.classList.contains('gap')) g.style.width = gapOf(nextClip) * zoom + 'px';
        }
        drawWave(el.querySelector('canvas'), c);
      } else {
        el.classList.add('dragging');
        plan = planDrop(c, orig.start + dt, timeFromEvent(ev, true));
        if (plan.mode === 'place') {
          el.style.transform = `translateX(${(plan.t - orig.start) * zoom}px)`;
          if (marker) { marker.remove(); marker = null; }
          return;
        }
        el.style.transform = `translateX(${dx}px)`;
        const clips = [...track.querySelectorAll('.clip')].filter((x) => x !== el);
        if (!marker) { marker = document.createElement('div'); marker.className = 'drop-marker'; track.appendChild(marker); }
        const tr = track.getBoundingClientRect();
        const ref = clips[plan.to];
        const x = ref ? ref.getBoundingClientRect().left - tr.left - 2 : (clips.length ? clips[clips.length - 1].getBoundingClientRect().right - tr.left : 0);
        marker.style.left = x + 'px';
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (!moved) {
        // plain click: select and move playhead here
        const starts = clipStarts();
        const i = project.clips.indexOf(c);
        const r = el.getBoundingClientRect();
        seek(starts[i] + clamp((e.clientX - r.left) / zoom, 0, clipDur(c) - 0.01));
        renderProps();
        return;
      }
      if (plan) applyDrop(c, plan);
      // pulling the left edge out uses up the black space before the clip
      if (handle === 'l' && c.in < orig.in) setGap(c, gapOf(c) - (orig.in - c.in) / spd(c));
      commit();
      seek(Math.min(playhead, totalDur()), { keepPlaying: playing });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

$('zoom').addEventListener('input', (e) => { zoom = Number(e.target.value); renderTimeline(); });
$('tlScroll').addEventListener('wheel', (e) => {
  if (e.ctrlKey) { e.preventDefault(); zoom = clamp(zoom * (e.deltaY < 0 ? 1.15 : 0.87), 5, 300); $('zoom').value = zoom; renderTimeline(); }
  else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { $('tlScroll').scrollLeft += e.deltaY; e.preventDefault(); }
}, { passive: false });
new ResizeObserver(() => renderTimeline()).observe($('tlScroll'));

// ---------------------------------------------------------------- keyboard
window.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
    if (e.target.matches('input:not([type]), input[type=text], textarea')) return; // the project name has its own undo
    e.preventDefault();
    if (e.target.matches('input, select')) e.target.blur(); // finish what's being typed first
    return key === 'y' || e.shiftKey ? redo() : undo();
  }
  if (e.target.matches('input, select, textarea')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); }
  else if (e.key === 'Escape') { pickMedia([]); selectClips([]); renderProps(); }
  else if (e.code === 'Space') { e.preventDefault(); playing ? pause() : play(); }
  else if (e.key === 's' || e.key === 'S') splitAtPlayhead();
  else if (e.key === 'Delete' || e.key === 'Backspace') { if (pickedMedia.size) removeMedia(pickedList()); else deleteSelected(); }
  else if (e.key === 'Home') seek(0);
  else if (e.key === 'End') seek(totalDur());
  else if (e.key === 'ArrowLeft') seek(playhead - (e.shiftKey ? 1 : 1 / 30));
  else if (e.key === 'ArrowRight') seek(playhead + (e.shiftKey ? 1 : 1 / 30));
});

// ---------------------------------------------------------------- export
const desktop = window.bipoDesktop || null;   // set when running as the desktop app
let exportJob = null, exportPoll = null, lastExportJob = null;
// Live preview while exporting: the frame FFmpeg is rendering right now. Rendering runs faster
// than real time, so it looks like the video playing sped up.
let previewTimer = null, previewUrl = null;
function startExportPreview(job, total, [w, h]) {
  stopExportPreview();
  $('exportPreviewBox').style.aspectRatio = `${w} / ${h}`;
  $('exportPreview').removeAttribute('src');
  $('exportPreviewTime').textContent = '';
  let busy = false;
  previewTimer = setInterval(async () => {
    if (busy) return; busy = true;
    try {
      const r = await fetch(`/api/export/${job}/preview`, { cache: 'no-store' });
      if (r.status === 200) {
        const url = URL.createObjectURL(await r.blob());
        const img = $('exportPreview');
        img.onload = () => { if (previewUrl && previewUrl !== url) URL.revokeObjectURL(previewUrl); previewUrl = url; };
        img.src = url;
      }
    } catch {}
    busy = false;
  }, 150);
  previewTotal = total;
}
let previewTotal = 0;
function stopExportPreview() { clearInterval(previewTimer); previewTimer = null; }
$('exportPlay').addEventListener('click', () => desktop && desktop.openExport(lastExportJob));
$('exportReveal').addEventListener('click', () => desktop && desktop.showExport(lastExportJob));
$('exportBtn').addEventListener('click', async () => {
  if (!project.clips.length) return toast('Add a clip to the timeline first', true);
  pause();
  const [width, height] = outputSize();
  const body = { ...project, width, height, fps: 30, quality: 'high' };
  let savingTo = '';
  if (desktop && desktop.chooseExportPath) {
    // Windows "Save As": pick the folder and file name first
    const choice = await desktop.chooseExportPath(project.name);
    if (!choice) return; // cancelled
    body.outputToken = choice.token;
    savingTo = choice.path;
  }
  $('exportModal').classList.remove('hidden');
  $('exportTitle').textContent = 'Exporting…';
  $('exportMsg').textContent = `${width}×${height} MP4 · ${fmt(totalDur())}` +
    (project.overlays.length ? ` · ${project.overlays.length} picture-in-picture clip${project.overlays.length > 1 ? 's' : ''}` : '') +
    (savingTo ? `\nSaving to ${savingTo}` : '');
  $('exportBar').style.width = '0%';
  ['exportDownload', 'exportReveal', 'exportPlay'].forEach((id) => $(id).classList.add('hidden'));
  $('exportPreview').removeAttribute('src'); $('exportPreviewTime').textContent = '';
  $('exportCancel').textContent = 'Cancel';
  const res = await fetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) { $('exportTitle').textContent = 'Export failed'; $('exportMsg').textContent = data.error; $('exportCancel').textContent = 'Close'; return; }
  exportJob = data.jobId;
  startExportPreview(exportJob, totalDur(), [width, height]);
  exportPoll = setInterval(async () => {
    const j = await (await fetch(`/api/export/${exportJob}`)).json();
    $('exportBar').style.width = Math.round(j.progress * 100) + '%';
    if (j.status === 'running') $('exportPreviewTime').textContent = `${fmt(j.progress * previewTotal)} / ${fmt(previewTotal)}`;
    else { stopExportPreview(); $('exportPreviewTime').textContent = j.status === 'done' ? fmt(previewTotal) : ''; }
    if (j.status === 'running') $('exportTitle').textContent = `Exporting… ${Math.round(j.progress * 100)}%`;
    if (j.status === 'done') {
      clearInterval(exportPoll); exportJob = null;
      $('exportTitle').textContent = 'Your video is ready 🎉';
      lastExportJob = j.id;
      if (desktop) {
        $('exportMsg').textContent = `Saved to ${j.path}`;
        ['exportReveal', 'exportPlay'].forEach((id) => $(id).classList.remove('hidden'));
      } else {
        $('exportMsg').textContent = `Saved to the "exports" folder as ${j.file}`;
        const a = $('exportDownload'); a.href = `/exports/${encodeURIComponent(j.file)}`; a.classList.remove('hidden');
      }
      $('exportCancel').textContent = 'Close';
    } else if (j.status === 'error') {
      clearInterval(exportPoll); exportJob = null;
      $('exportTitle').textContent = 'Export failed';
      $('exportMsg').textContent = j.error;
      $('exportCancel').textContent = 'Close';
    }
  }, 500);
});
$('exportCancel').addEventListener('click', () => {
  if (exportJob) fetch(`/api/export/${exportJob}`, { method: 'DELETE' });
  clearInterval(exportPoll); exportJob = null;
  stopExportPreview();
  $('exportModal').classList.add('hidden');
});

// ---------------------------------------------------------------- updates (desktop app only)
if (desktop && desktop.updateInfo) {
  const showUpdate = (u) => {
    if (!u) return;
    $('updateText').textContent = `Bipo ${u.version} is ready`;
    $('updateBar').title = u.notes || '';
    $('updateBar').classList.remove('hidden');
  };
  desktop.updateInfo().then((i) => {
    $('appVersion').textContent = `v${i.current}`;
    $('appVersion').classList.remove('hidden');
    showUpdate(i.available);
  });
  desktop.onUpdateAvailable(showUpdate);
  $('appVersion').addEventListener('click', async () => {
    const i = await desktop.checkForUpdate();
    if (!i.canUpdate) toast('Updates only work in the installed app');
    else if (!i.available) toast(`You're on the latest version (v${i.current})`);
  });
  $('updateLater').addEventListener('click', () => $('updateBar').classList.add('hidden'));
  $('updateBtn').addEventListener('click', async () => {
    if (exportJob && !confirm('An export is still running. Updating now will cancel it. Update anyway?')) return;
    pause();
    await flushSave();
    $('updateText').textContent = 'Updating… Bipo will reopen in a moment';
    $('updateBtn').disabled = true; $('updateLater').disabled = true;
    const ok = await desktop.installUpdate();
    if (!ok) { toast('Could not start the update', true); $('updateBar').classList.add('hidden'); }
  });
}

// ---------------------------------------------------------------- projects (new / open recent)
function resetPlayers() {
  pause();
  video.removeAttribute('src'); video.load(); loadedMediaId = null; currentIndex = -1;
  pipVideo.removeAttribute('src'); pipVideo.load(); pipLoaded = null;
  musicEl.removeAttribute('src'); musicEl.load(); musicLoaded = null;
}
function showProject() {
  $('projectName').value = project.name;
  $('aspect').value = project.aspect;
  $('resolution').value = String(project.resolution);
  selectedId = null; playhead = 0;
  resetHistory();
  layoutStage();
  routeLimiter();
  refreshLibrary().then(() => { renderProps(); seek(0, { keepPlaying: false }); });
}
async function newProject() {
  await flushSave();
  resetPlayers();
  project = freshProject();
  projectId = uid() + uid();
  projectSaved = false;
  showProject();
  closeProjectsMenu();
}
async function openProject(id) {
  if (id === projectId) return closeProjectsMenu();
  const res = await fetch(`/api/projects/${id}`);
  if (!res.ok) { toast('That project could not be opened', true); return renderProjectsMenu(); }
  await flushSave();
  resetPlayers();
  project = Object.assign(freshProject(), await res.json());
  if (!Array.isArray(project.overlays)) project.overlays = [];
  if (!Array.isArray(project.audio)) project.audio = [];
  moveAudioOverlays();
  delete project.updated;
  projectId = id;
  projectSaved = true;
  showProject();
  closeProjectsMenu();
  toast(`Opened "${project.name}"`);
}
async function deleteProject(p) {
  if (!confirm(`Delete the project "${p.name}"? Your media and exported videos are not affected.`)) return;
  await fetch(`/api/projects/${p.id}`, { method: 'DELETE' });
  if (p.id === projectId) projectSaved = false;
  renderProjectsMenu();
}
function timeAgo(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' +
    new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
async function renderProjectsMenu() {
  await flushSave();
  const list = await (await fetch('/api/projects')).json();
  const box = $('projList');
  box.innerHTML = list.length ? '' : '<div class="proj-empty">No saved projects yet. Projects are saved here automatically as you edit.</div>';
  for (const p of list) {
    const row = document.createElement('div');
    row.className = 'proj-row' + (p.id === projectId ? ' current' : '');
    row.innerHTML =
      `<div class="proj-info"><div class="proj-name">${escapeHtml(p.name)}${p.id === projectId ? ' <span class="proj-tag">Open now</span>' : ''}</div>` +
      `<div class="proj-meta">${p.clips} clip${p.clips === 1 ? '' : 's'}${p.overlays ? ` · ${p.overlays} PiP` : ''} · ${fmt(p.duration).replace(/\.\d$/, '')} · ${timeAgo(p.updated)}</div></div>` +
      `<button class="proj-del" title="Delete this project">✕</button>`;
    row.addEventListener('click', (e) => (e.target.classList.contains('proj-del') ? deleteProject(p) : openProject(p.id)));
    box.appendChild(row);
  }
}
function closeProjectsMenu() { $('projPanel').classList.add('hidden'); }
$('projBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = $('projPanel');
  if (panel.classList.contains('hidden')) { panel.classList.remove('hidden'); renderProjectsMenu(); }
  else closeProjectsMenu();
});
$('projNew').addEventListener('click', newProject);
document.addEventListener('pointerdown', (e) => {
  if (!$('projPanel').classList.contains('hidden') && !e.target.closest('.proj-menu')) closeProjectsMenu();
});

// Versions before 1.1.2 kept one open project in the window's storage. Turn it into a saved
// project file once, so nothing is lost, then stop using that storage.
async function migrateOldProject() {
  let old = null;
  try { old = JSON.parse(localStorage.getItem(OLD_STORE_KEY)); } catch {}
  localStorage.removeItem(OLD_STORE_KEY);
  if (!old || !((old.clips && old.clips.length) || (old.overlays && old.overlays.length))) return;
  const id = uid() + uid();
  await fetch(`/api/projects/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign(freshProject(), old)) });
}

// ---------------------------------------------------------------- init
showProject();
migrateOldProject().then(async () => {
  const list = await fetch('/api/projects').then((r) => r.json()).catch(() => []);
  if (list.length) toast('New project started. Open earlier ones from the Projects menu at the top left.');
});
