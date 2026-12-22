// Bipo Video Editor - local server
// Serves the editor UI, stores uploaded media, and renders exports with FFmpeg.
// No npm dependencies: only Node built-ins + ffmpeg/ffprobe on PATH.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// The desktop app points these at the user's AppData / Videos folders.
const UPLOAD_DIR = process.env.BIPO_UPLOAD_DIR || path.join(ROOT, 'uploads');
const EXPORT_DIR = process.env.BIPO_EXPORT_DIR || path.join(ROOT, 'exports');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

// Saved projects (one JSON file each). Next to the media folder in the desktop app.
const PROJECT_DIR = process.env.BIPO_PROJECT_DIR || path.join(path.dirname(UPLOAD_DIR), 'projects');
const MAX_PROJECTS = 30; // oldest beyond this are removed

for (const dir of [UPLOAD_DIR, EXPORT_DIR, PROJECT_DIR]) fs.mkdirSync(dir, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
};

// ---------- media library (persisted as JSON next to the uploads) ----------
const LIB_FILE = path.join(UPLOAD_DIR, 'library.json');
let library = {};
try { library = JSON.parse(fs.readFileSync(LIB_FILE, 'utf8')); } catch { library = {}; }
// drop entries whose files were deleted by hand
for (const id of Object.keys(library)) {
  if (!fs.existsSync(path.join(UPLOAD_DIR, library[id].file))) delete library[id];
}
const saveLibrary = () => fs.writeFileSync(LIB_FILE, JSON.stringify(library, null, 2));

// ---------- helpers ----------
function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `${cmd} exited ${code}`))));
  });
}

async function probe(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const info = JSON.parse(out);
  const v = info.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = info.streams.find((s) => s.codec_type === 'audio');
  let width = v ? v.width : 0, height = v ? v.height : 0;
  // respect phone rotation metadata
  const rot = v && (Number(v.tags && v.tags.rotate) ||
    Number((v.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation) || 0);
  if (Math.abs(rot) === 90 || Math.abs(rot) === 270) [width, height] = [height, width];
  return {
    duration: Number(info.format.duration) || Number(v && v.duration) || 0,
    width, height,
    hasVideo: !!v,
    hasAudio: !!a,
  };
}

function serveFile(req, res, file, extraHeaders = {}) {
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (m && !m[1] && m[2]) { start = stat.size - parseInt(m[2], 10); end = stat.size - 1; }
      if (start >= stat.size || end >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); res.end(); return;
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        ...extraHeaders,
      });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', ...extraHeaders });
      fs.createReadStream(file).pipe(res);
    }
  });
}

// ---------- upload ----------
async function handleUpload(req, res, url) {
  const original = (url.searchParams.get('name') || 'video.mp4').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
  const ext = path.extname(original).toLowerCase() || '.mp4';
  const id = crypto.randomBytes(8).toString('hex');
  const file = id + ext;
  const dest = path.join(UPLOAD_DIR, file);
  const ws = fs.createWriteStream(dest);
  req.pipe(ws);
  ws.on('error', (e) => sendJSON(res, 500, { error: e.message }));
  ws.on('finish', async () => {
    try {
      const meta = await probe(dest);
      if (!meta.hasVideo && !meta.hasAudio) throw new Error('No video or audio found in this file.');
      library[id] = { id, name: original, file, ...meta, added: Date.now() };
      saveLibrary();
      sendJSON(res, 200, library[id]);
    } catch (e) {
      fs.unlink(dest, () => {});
      sendJSON(res, 400, { error: 'Could not read this file: ' + e.message.split('\n')[0] });
    }
  });
}

// ---------- waveform peaks (50 per second, cached next to the upload) ----------
const PEAKS_PER_SEC = 50;
const peaksPending = {};
function getPeaks(id) {
  const item = library[id];
  if (!item) return Promise.reject(new Error('Not found'));
  const cache = path.join(UPLOAD_DIR, id + '.peaks.json');
  if (fs.existsSync(cache)) return Promise.resolve(fs.readFileSync(cache, 'utf8'));
  if (!item.hasAudio) return Promise.resolve(JSON.stringify({ rate: PEAKS_PER_SEC, peaks: [] }));
  if (peaksPending[id]) return peaksPending[id];
  const SR = 8000, PER = SR / PEAKS_PER_SEC;
  peaksPending[id] = new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-v', 'error', '-i', path.join(UPLOAD_DIR, item.file), '-vn', '-ac', '1', '-ar', String(SR),
      '-f', 's16le', 'pipe:1'], { windowsHide: true });
    const peaks = [];
    let cur = 0, n = 0, leftover = null;
    p.stdout.on('data', (buf) => {
      if (leftover) { buf = Buffer.concat([leftover, buf]); leftover = null; }
      const usable = buf.length - (buf.length % 2);
      if (usable < buf.length) leftover = buf.subarray(usable);
      for (let o = 0; o < usable; o += 2) {
        const v = Math.abs(buf.readInt16LE(o));
        if (v > cur) cur = v;
        if (++n === PER) { peaks.push(Math.round((cur / 32768) * 1000) / 1000); cur = 0; n = 0; }
      }
    });
    p.on('error', reject);
    p.on('close', () => {
      if (n) peaks.push(Math.round((cur / 32768) * 1000) / 1000);
      const json = JSON.stringify({ rate: PEAKS_PER_SEC, peaks });
      fs.writeFile(cache, json, () => {});
      delete peaksPending[id];
      resolve(json);
    });
  });
  return peaksPending[id];
}

// ---------- saved projects ----------
const projectFile = (id) => {
  if (!/^[a-z0-9]{6,24}$/.test(id)) throw new Error('Bad project id');
  return path.join(PROJECT_DIR, id + '.json');
};
function listProjects() {
  const out = [];
  for (const f of fs.readdirSync(PROJECT_DIR)) {
    if (!f.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, f), 'utf8'));
      const clips = Array.isArray(p.clips) ? p.clips : [];
      out.push({
        id: f.slice(0, -5),
        name: p.name || 'Untitled video',
        updated: p.updated || fs.statSync(path.join(PROJECT_DIR, f)).mtimeMs,
        clips: clips.length,
        overlays: Array.isArray(p.overlays) ? p.overlays.length : 0,
        duration: clips.reduce((s, c) => s + Math.max(0, (c.out || 0) - (c.in || 0)) / (Number(c.speed) || 1) + gapOf(c), 0),
      });
    } catch { /* skip unreadable file */ }
  }
  return out.sort((a, b) => b.updated - a.updated);
}
function pruneProjects() {
  for (const p of listProjects().slice(MAX_PROJECTS)) fs.unlink(projectFile(p.id), () => {});
}
async function handleProjects(req, res, p) {
  const id = p.split('/')[3];
  if (!id) return sendJSON(res, 200, listProjects());
  const file = projectFile(id);
  if (req.method === 'GET') {
    if (!fs.existsSync(file)) return sendJSON(res, 404, { error: 'Project not found' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(fs.readFileSync(file));
  }
  if (req.method === 'PUT' || req.method === 'POST') { // POST is used by sendBeacon when the window closes
    const data = JSON.parse(await readBody(req));
    data.updated = Date.now();
    fs.writeFileSync(file, JSON.stringify(data));
    pruneProjects();
    return sendJSON(res, 200, { ok: true, updated: data.updated });
  }
  if (req.method === 'DELETE') {
    fs.unlink(file, () => {});
    return sendJSON(res, 200, { ok: true });
  }
  res.writeHead(405); res.end();
}

// ---------- export ----------
const jobs = {};
const clampNum = (v, a, b) => Math.min(b, Math.max(a, Number(v) || 0));
const gapOf = (c) => clampNum(c.gap, 0, 36000); // black space before a main clip, in seconds
const speedOf = (c) => clampNum(c.speed || 1, 0.25, 16);
// atempo changes speed without changing pitch; chain it so every step stays in its 0.5..2 range
function atempo(sp) {
  if (sp === 1) return '';
  const steps = [];
  while (sp > 2) { steps.push(2); sp /= 2; }
  while (sp < 0.5) { steps.push(0.5); sp /= 0.5; }
  steps.push(sp);
  return steps.map((x) => `,atempo=${x.toFixed(6)}`).join('');
}
// rotation, clockwise in 90° steps
const rotOf = (c) => ([90, 180, 270].includes(Number(c.rotate)) ? Number(c.rotate) : 0);
const rotFilter = (deg) => ({ 90: ',transpose=clock', 180: ',hflip,vflip', 270: ',transpose=cclock' }[deg] || '');
const ptsFor = (sp) => (sp === 1 ? 'setpts=PTS-STARTPTS' : `setpts=(PTS-STARTPTS)/${sp.toFixed(6)}`);

function buildExportArgs(project, outFile, previewFile) {
  const W = Math.max(16, Math.round(project.width / 2) * 2);
  const H = Math.max(16, Math.round(project.height / 2) * 2);
  const FPS = project.fps || 30;
  const master = Math.max(0, Number(project.masterVolume) || 0) / 100;
  const args = ['-y', '-hide_banner'];
  const filters = [];
  const labels = [];

  project.clips.forEach((clip, i) => {
    const media = library[clip.mediaId];
    if (!media) throw new Error('Missing media for a clip. Re-upload it.');
    const start = Math.max(0, Number(clip.in) || 0);
    const sp = speedOf(clip);
    const src = Math.max(0.05, (Number(clip.out) || 0) - start); // seconds read from the file
    const dur = src / sp;                                        // seconds on the timeline
    args.push('-ss', start.toFixed(3), '-t', src.toFixed(3), '-i', path.join(UPLOAD_DIR, media.file));

    // video
    if (media.hasVideo) {
      filters.push(
        `[${i}:v:0]${ptsFor(sp)}${rotFilter(rotOf(clip))},scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${FPS},format=yuv420p,` +
        `trim=duration=${dur.toFixed(3)}[v${i}]`
      );
    } else {
      filters.push(`color=c=black:s=${W}x${H}:r=${FPS}:d=${dur.toFixed(3)},format=yuv420p,setsar=1[v${i}]`);
    }

    // audio: per-clip gain (can go far above 100%), fades
    const gain = clip.muted ? 0 : Math.max(0, Number(clip.volume) || 0) / 100;
    let a;
    if (media.hasAudio) {
      a = `[${i}:a:0]asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${atempo(sp)},` +
          `volume=${gain.toFixed(4)}`;
    } else {
      a = `anullsrc=r=48000:cl=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo`;
    }
    const fi = Math.min(Number(clip.fadeIn) || 0, dur / 2);
    const fo = Math.min(Number(clip.fadeOut) || 0, dur / 2);
    if (fi > 0) a += `,afade=t=in:st=0:d=${fi.toFixed(3)}`;
    if (fo > 0) a += `,afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`;
    a += `,apad,atrim=duration=${dur.toFixed(3)}[a${i}]`;
    filters.push(a);
    const gap = gapOf(clip);
    if (gap > 0) {
      filters.push(`color=c=black:s=${W}x${H}:r=${FPS}:d=${gap.toFixed(3)},format=yuv420p,setsar=1[gv${i}]`);
      filters.push(`anullsrc=r=48000:cl=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=duration=${gap.toFixed(3)}[ga${i}]`);
      labels.push(`[gv${i}][ga${i}]`);
    }
    labels.push(`[v${i}][a${i}]`);
  });

  filters.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=1[vcat][acat]`);

  // ---- picture-in-picture / overlay track ----
  const total = project.clips.reduce((s, c) => s + Math.max(0.05, (Number(c.out) || 0) - (Number(c.in) || 0)) / speedOf(c) + gapOf(c), 0);
  let vLabel = 'vcat';
  const mixLabels = ['[acat]'];
  let inputIndex = project.clips.length;
  // picture-in-picture clips, then the music track (sound only, mixed over the video)
  const floating = [
    ...(Array.isArray(project.overlays) ? project.overlays : []).map((ov) => ({ ov, music: false })),
    ...(Array.isArray(project.audio) ? project.audio : []).map((ov) => ({ ov, music: true })),
  ];
  floating.forEach(({ ov, music }, j) => {
    const media = library[ov.mediaId];
    if (!media) throw new Error(`Missing media for a ${music ? 'music' : 'picture-in-picture'} clip. Re-upload it.`);
    const at = Math.max(0, Number(ov.start) || 0);
    if (at >= total - 0.05) return; // starts after the video ends
    const inPt = Math.max(0, Number(ov.in) || 0);
    const sp = speedOf(ov);
    const dur = Math.min(Math.max(0.05, (Number(ov.out) || 0) - inPt) / sp, total - at); // timeline seconds
    const k = inputIndex++;
    args.push('-ss', inPt.toFixed(3), '-t', (dur * sp).toFixed(3), '-i', path.join(UPLOAD_DIR, media.file));

    if (!music && media.hasVideo && media.width && media.height) {
      const scale = H / 1080; // radius & border are stored in 1080p pixels
      const ow = Math.max(2, Math.round((clampNum(ov.w, 0.02, 1.5) * W) / 2) * 2);
      const side = rotOf(ov) === 90 || rotOf(ov) === 270;
      const oh = Math.max(2, Math.round((ow * (side ? media.width : media.height)) / (side ? media.height : media.width) / 2) * 2);
      const b = Math.round(clampNum(ov.border, 0, 200) * scale);
      const r = Math.min(Math.round(clampNum(ov.radius, 0, 1000) * scale), Math.floor(Math.min(ow, oh) / 2));
      const op = clampNum(ov.opacity ?? 100, 0, 100) / 100;
      const x = Math.round(clampNum(ov.x, -2, 2) * W) - b;
      const y = Math.round(clampNum(ov.y, -2, 2) * H) - b;
      const roundMask = (R) => `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lte(pow(max(max(${R}-X,X-(W-1-${R})),0),2)+pow(max(max(${R}-Y,Y-(H-1-${R})),0),2),${R}*${R}),255,0)'`;

      let chain = `[${k}:v:0]${ptsFor(sp)}${rotFilter(rotOf(ov))},fps=${FPS},scale=${ow}:${oh},setsar=1,format=rgba`;
      if (r > 0) chain += `,${roundMask(r)}`;
      if (b > 0) {
        filters.push(chain + `[pv${j}]`);
        const color = /^#[0-9a-f]{6}$/i.test(ov.borderColor || '') ? '0x' + ov.borderColor.slice(1) : 'white';
        let plate = `color=c=${color}:s=${ow + 2 * b}x${oh + 2 * b}:r=${FPS}:d=${dur.toFixed(3)},format=rgba`;
        if (r > 0) plate += `,${roundMask(r + b)}`;
        filters.push(plate + `[pb${j}]`);
        chain = `[pb${j}][pv${j}]overlay=${b}:${b}:shortest=1:format=auto,format=rgba`;
      }
      if (op < 1) chain += `,colorchannelmixer=aa=${op.toFixed(3)}`;
      chain += `,setpts=PTS+${at.toFixed(3)}/TB[ov${j}]`;
      filters.push(chain);
      filters.push(`[${vLabel}][ov${j}]overlay=x=${x}:y=${y}:eof_action=pass:format=auto:` +
        `enable='between(t,${at.toFixed(3)},${(at + dur).toFixed(3)})'[vo${j}]`);
      vLabel = `vo${j}`;
    }

    if (media.hasAudio) {
      const gain = ov.muted ? 0 : Math.max(0, Number(ov.volume) || 0) / 100;
      let a = `[${k}:a:0]asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${atempo(sp)},volume=${gain.toFixed(4)}`;
      const fi = Math.min(Number(ov.fadeIn) || 0, dur / 2), fo = Math.min(Number(ov.fadeOut) || 0, dur / 2);
      if (fi > 0) a += `,afade=t=in:st=0:d=${fi.toFixed(3)}`;
      if (fo > 0) a += `,afade=t=out:st=${(dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`;
      a += `,atrim=duration=${dur.toFixed(3)},adelay=${Math.round(at * 1000)}:all=1[oa${j}]`;
      filters.push(a);
      mixLabels.push(`[oa${j}]`);
    }
  });
  if (vLabel !== 'vcat') filters.push(`[${vLabel}]format=yuv420p[vfinal]`);
  else filters.push(`[vcat]null[vfinal]`);
  if (mixLabels.length > 1) {
    filters.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:normalize=0:dropout_transition=0[amix]`);
  } else {
    filters.push(`[acat]anull[amix]`);
  }

  // master chain: extra boost -> optional loudness normalize -> optional limiter
  let master_chain = `[amix]volume=${master.toFixed(4)}`;
  if (project.normalize) master_chain += `,loudnorm=I=${Number(project.normalizeTarget) || -11}:TP=-1:LRA=11`;
  if (project.limiter) master_chain += `,alimiter=limit=0.977:attack=5:release=50:level=disabled`;
  master_chain += `,aresample=48000[aout]`;
  filters.push(master_chain);

  // live preview for the export window: a small JPEG, overwritten a few times per second of video
  let vMap = '[vfinal]';
  if (previewFile) {
    filters.push(`[vfinal]split=2[vmain][vp]`, `[vp]fps=5,scale=480:-2[vthumb]`);
    vMap = '[vmain]';
  }

  const crf = { high: 18, medium: 23, small: 28 }[project.quality] || 20;
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', vMap, '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf),
    '-c:a', 'aac', '-b:a', '256k', '-ar', '48000',
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    outFile
  );
  if (previewFile) {
    args.push('-map', '[vthumb]', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2', '-update', '1', '-atomic_writing', '1', previewFile);
  }
  return args;
}

// The desktop app asks where to save, then hands the page a one-time token for that path,
// so the page itself can never choose where files get written.
const outputTokens = new Map();
function allowOutput(dest) {
  const token = crypto.randomBytes(12).toString('hex');
  outputTokens.set(token, dest);
  return token;
}
const getJobPath = (id) => (jobs[id] && jobs[id].status === 'done' ? jobs[id].path : null);

// move the finished render to where the user asked (rename, or copy if it's another drive)
async function moveInto(src, dest) {
  try { await fs.promises.rename(src, dest); }
  catch {
    await fs.promises.copyFile(src, dest);
    await fs.promises.unlink(src).catch(() => {});
  }
}

async function handleExport(req, res) {
  let project;
  try { project = JSON.parse(await readBody(req)); } catch { return sendJSON(res, 400, { error: 'Bad project data' }); }
  if (!project.clips || !project.clips.length) return sendJSON(res, 400, { error: 'Add at least one clip to the timeline.' });

  let dest = null;
  if (project.outputToken) {
    dest = outputTokens.get(project.outputToken);
    outputTokens.delete(project.outputToken);
    if (!dest) return sendJSON(res, 400, { error: 'Choose where to save the video again.' });
  }

  const total = project.clips.reduce((s, c) => s + Math.max(0.05, c.out - c.in) / speedOf(c) + gapOf(c), 0);
  const safeName = (project.name || 'export').replace(/[^\w\- ]+/g, '_').trim().slice(0, 60) || 'export';
  const jobId = crypto.randomBytes(6).toString('hex');
  // render to a temporary file first, so a failed export never damages a file you're replacing
  const outName = `${safeName}-${jobId}.mp4`;
  const outFile = path.join(EXPORT_DIR, outName);

  let args;
  const previewFile = path.join(EXPORT_DIR, `${jobId}-preview.jpg`);
  try { args = buildExportArgs(project, outFile, previewFile); } catch (e) { return sendJSON(res, 400, { error: e.message }); }

  const job = jobs[jobId] = { id: jobId, status: 'running', progress: 0, file: dest ? path.basename(dest) : outName,
    path: dest || outFile, error: null, log: '', previewFile };
  const p = spawn(FFMPEG, args, { windowsHide: true });
  job.proc = p;
  p.stdout.on('data', (d) => {
    const m = /out_time_us=(\d+)/g; let r, last;
    while ((r = m.exec(d.toString()))) last = r;
    if (last) job.progress = Math.min(0.99, Number(last[1]) / 1e6 / total);
  });
  p.stderr.on('data', (d) => { job.log = (job.log + d).slice(-4000); });
  p.on('error', (e) => { job.status = 'error'; job.error = 'Could not start FFmpeg: ' + e.message; });
  p.on('close', async (code) => {
    setTimeout(() => fs.unlink(previewFile, () => {}), 3000); // let the window fetch the last frame
    if (job.status === 'cancelled') { fs.unlink(outFile, () => {}); return; }
    if (code !== 0) {
      job.status = 'error';
      job.error = job.log.split('\n').filter(Boolean).slice(-3).join('\n') || `FFmpeg exited ${code}`;
      fs.unlink(outFile, () => {});
      return;
    }
    if (dest) {
      try { await moveInto(outFile, dest); }
      catch (e) {
        fs.unlink(outFile, () => {});
        job.status = 'error';
        job.error = `The video was made but couldn't be saved to ${dest}: ${e.message}. Is the file open in another program?`;
        return;
      }
    }
    job.status = 'done'; job.progress = 1;
  });
  sendJSON(res, 200, { jobId });
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);
  try {
    if (req.method === 'POST' && p === '/api/upload') return handleUpload(req, res, url);
    if (req.method === 'GET' && p === '/api/library') {
      return sendJSON(res, 200, Object.values(library).sort((a, b) => a.added - b.added));
    }
    if (req.method === 'DELETE' && p.startsWith('/api/library/')) {
      const id = p.split('/').pop();
      if (library[id]) {
        fs.unlink(path.join(UPLOAD_DIR, library[id].file), () => {});
        fs.unlink(path.join(UPLOAD_DIR, id + '.peaks.json'), () => {});
        delete library[id]; saveLibrary();
      }
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p.startsWith('/api/peaks/')) {
      const json = await getPeaks(p.split('/').pop());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(json);
    }
    if (p === '/api/projects' || p.startsWith('/api/projects/')) return await handleProjects(req, res, p);
    if (req.method === 'POST' && p === '/api/export') return handleExport(req, res);
    if (req.method === 'GET' && /^\/api\/export\/[0-9a-f]+\/preview$/.test(p)) {
      const job = jobs[p.split('/')[3]];
      fs.readFile(job ? job.previewFile : '', (err, buf) => {
        if (err) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); } // no frame yet
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        res.end(buf);
      });
      return;
    }
    if (req.method === 'GET' && p.startsWith('/api/export/')) {
      const job = jobs[p.split('/').pop()];
      if (!job) return sendJSON(res, 404, { error: 'No such job' });
      const { proc, log, previewFile, ...pub } = job;
      return sendJSON(res, 200, pub);
    }
    if (req.method === 'DELETE' && p.startsWith('/api/export/')) {
      const job = jobs[p.split('/').pop()];
      if (job && job.status === 'running') { job.status = 'cancelled'; job.proc.kill(); }
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p.startsWith('/media/')) {
      const item = library[p.split('/').pop()];
      if (!item) { res.writeHead(404); return res.end(); }
      return serveFile(req, res, path.join(UPLOAD_DIR, item.file));
    }
    if (req.method === 'GET' && p.startsWith('/exports/')) {
      const name = path.basename(p);
      return serveFile(req, res, path.join(EXPORT_DIR, name), { 'Content-Disposition': `attachment; filename="${name}"` });
    }
    if (req.method === 'GET') {
      const rel = p === '/' ? 'index.html' : p.slice(1);
      const file = path.normalize(path.join(PUBLIC_DIR, rel));
      if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
      return serveFile(req, res, file, { 'Cache-Control': 'no-cache' });
    }
    res.writeHead(405); res.end();
  } catch (e) {
    sendJSON(res, 500, { error: e.message });
  }
});

// Start on the given port (0 = any free port). Resolves to the port in use.
function start(port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

// Cancel running exports when the app quits.
function stopAll() {
  for (const job of Object.values(jobs)) if (job.status === 'running') { job.status = 'cancelled'; job.proc.kill(); }
  server.close();
}

module.exports = { start, stopAll, allowOutput, getJobPath, EXPORT_DIR };

if (require.main === module) {
  start(Number(process.env.PORT) || 5173).then((p) => console.log(`Bipo Video Editor running at http://localhost:${p}`));
}
