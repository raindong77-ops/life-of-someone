// Local first version: upload photos and clips, read their dates, review, and publish a timeline folder.
// Runs anywhere Node runs: sharp for images, exifr for photo dates, ffmpeg for clips. Binds to localhost.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import exifr from 'exifr';
import heicConvert from 'heic-convert';
import ffmpegPath from 'ffmpeg-static';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, 'data');
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '127.0.0.1';
const MAX_UPLOAD_BYTES = 600 * 1024 * 1024;

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.tif', '.tiff', '.gif', '.avif']);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.m4v']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.css': 'text/css',
};

const pad = (n) => String(n).padStart(2, '0');
const localYmd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const plausible = (ymd) => {
  const year = Number(ymd.slice(0, 4));
  return year >= 1880 && year <= new Date().getFullYear() + 1;
};

const projectDir = (id) => path.join(DATA, id);
const validId = (id) => /^[a-f0-9]{12,32}$/.test(id);

const MAX_ITEMS = 500;
const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** The owner key travels in a header for API calls and in ?key= for images, which cannot send headers. */
function ownerKey(req, url) {
  const header = req.headers['x-owner-key'];
  return typeof header === 'string' ? header : url.searchParams.get('key') ?? '';
}
function isOwner({ project, key }) {
  const expected = Buffer.from(project.ownerHash ?? '', 'hex');
  const actual = Buffer.from(hashToken(key), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const createLog = new Map();
/** At most 20 new timelines per address per hour. */
function allowCreate(ip) {
  const now = Date.now();
  const recent = (createLog.get(ip) ?? []).filter((t) => now - t < 3600000);
  if (recent.length >= 20) return false;
  createLog.set(ip, [...recent, now]);
  return true;
}

async function readProject(id) {
  return JSON.parse(await fsp.readFile(path.join(projectDir(id), 'project.json'), 'utf8'));
}
async function writeProject(project) {
  await fsp.writeFile(path.join(projectDir(project.id), 'project.json'), JSON.stringify(project, null, 2));
}

/** Date from the camera's own metadata, as the local YYYY-MM-DD it was taken on. */
async function exifDate({ file }) {
  const tags = await exifr.parse(file, { pick: ['DateTimeOriginal', 'CreateDate'], reviveValues: false }).catch(() => null);
  const raw = tags?.DateTimeOriginal ?? tags?.CreateDate;
  const match = typeof raw === 'string' ? raw.match(/^(\d{4}):(\d{2}):(\d{2})/) : null;
  if (!match) return null;
  const ymd = `${match[1]}-${match[2]}-${match[3]}`;
  return plausible(ymd) ? ymd : null;
}

/** ffmpeg prints a clip's metadata on stderr; it exits non-zero when given no output, which is fine here. */
async function probeVideo({ file }) {
  const result = await run(ffmpegPath, ['-hide_banner', '-i', file]).catch((err) => err);
  return String(result.stderr ?? '');
}

async function videoDate({ file }) {
  const info = await probeVideo({ file });
  const local = info.match(/com\.apple\.quicktime\.creationdate\s*:\s*(\d{4}-\d{2}-\d{2})/);
  if (local && plausible(local[1])) return local[1];
  const utc = info.match(/creation_time\s*:\s*(\S+)/);
  const parsed = utc ? new Date(utc[1]) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return null;
  const ymd = localYmd(parsed);
  return plausible(ymd) ? ymd : null;
}

function filenameDate({ name }) {
  const match = name.match(/((?:19|20)\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])/);
  if (!match) return null;
  const ymd = `${match[1]}-${match[2]}-${match[3]}`;
  return plausible(ymd) ? ymd : null;
}

/** Best date we can find, and how far to trust it. */
async function detectDate({ file, name, kind, modified }) {
  const fromCamera = kind === 'video' ? await videoDate({ file }) : await exifDate({ file });
  if (fromCamera) return { date: fromCamera, confidence: 'camera' };
  const fromName = filenameDate({ name });
  if (fromName) return { date: fromName, confidence: 'filename' };
  if (Number.isFinite(modified) && modified > 0) {
    const ymd = localYmd(new Date(modified));
    if (plausible(ymd)) return { date: ymd, confidence: 'file' };
  }
  return { date: localYmd(new Date()), confidence: 'none' };
}

const stemOf = (name) => path.parse(name).name.toLowerCase();

async function toStill({ source, ext, target }) {
  const input = ext === '.heic' || ext === '.heif'
    ? Buffer.from(await heicConvert({ buffer: await fsp.readFile(source), format: 'JPEG', quality: 0.9 }))
    : source;
  // sharp drops metadata (including GPS) unless asked to keep it, and rotate() applies the camera's orientation
  await sharp(input).rotate().resize(1800, 1800, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toFile(target);
}

async function toClip({ source, target, poster }) {
  await run(ffmpegPath, [
    '-y', '-i', source, '-map_metadata', '-1', '-an',
    '-vf', "scale='min(1080,iw)':-2", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', target,
  ]);
  await run(ffmpegPath, ['-y', '-i', target, '-frames:v', '1', '-q:v', '4', poster]);
}

/** Heavy work (conversion, date reading) happens outside the project lock so uploads run in parallel. */
async function convertUpload({ projectId, tmpFile, name, modified }) {
  const ext = path.extname(name).toLowerCase();
  const kind = IMAGE_EXT.has(ext) ? 'photo' : VIDEO_EXT.has(ext) ? 'video' : null;
  if (!kind) return null;

  const id = crypto.randomBytes(6).toString('hex');
  const mediaDir = path.join(projectDir(projectId), 'media');
  const detected = await detectDate({ file: tmpFile, name, kind, modified });

  const still = `${id}.jpg`;
  const clip = kind === 'video' ? `${id}.mp4` : null;
  if (clip) await toClip({ source: tmpFile, target: path.join(mediaDir, clip), poster: path.join(mediaDir, still) });
  else await toStill({ source: tmpFile, ext, target: path.join(mediaDir, still) });
  return { id, kind, name, stem: stemOf(name), still, clip, ...detected };
}

/** Adds a converted file, pairing a photo and a clip that share a name into one Live Photo item. */
function addToProject({ project, converted }) {
  // camera counters repeat across devices and years, so only pair files that were also taken close together
  const dayMs = (ymd) => Date.parse(`${ymd}T12:00:00Z`);
  const partner = project.items.find((it) => it.stem === converted.stem && it.kind !== converted.kind && it.kind !== 'live'
    && Math.abs(dayMs(it.date) - dayMs(converted.date)) <= 3 * 86400000);
  if (partner) {
    const photoFirst = converted.kind === 'photo';
    const unusedStill = photoFirst ? partner.still : converted.still;
    if (unusedStill) fsp.rm(path.join(projectDir(project.id), 'media', unusedStill), { force: true }).catch(() => {});
    partner.kind = 'live';
    partner.still = photoFirst ? converted.still : partner.still;
    partner.clip = converted.clip ?? partner.clip;
    if (photoFirst) {
      partner.date = converted.date;
      partner.confidence = converted.confidence;
      partner.name = converted.name;
    }
    return partner;
  }
  const item = {
    id: converted.id, kind: converted.kind, stem: converted.stem, name: converted.name,
    still: converted.still, clip: converted.clip,
    date: converted.date, precision: 'day', confidence: converted.confidence,
  };
  project.items.push(item);
  return item;
}

const locks = new Map();
/** Runs tasks for one project one at a time, so parallel uploads don't overwrite each other's project.json. */
function withLock(id, task) {
  const previous = locks.get(id) ?? Promise.resolve();
  const next = previous.then(task, task);
  locks.set(id, next.catch(() => {}));
  return next;
}

function itemForSite(item) {
  if (item.clip) {
    return { date: item.date, video: `media/${item.clip}`, ...(item.still ? { poster: `media/${item.still}` } : {}) };
  }
  return { date: item.date, src: `media/${item.still}` };
}

async function publish(project) {
  const site = path.join(projectDir(project.id), 'site');
  await fsp.rm(site, { recursive: true, force: true });
  await fsp.mkdir(path.join(site, 'media'), { recursive: true });
  await fsp.copyFile(path.join(HERE, 'template', 'index.html'), path.join(site, 'index.html'));

  const sorted = [...project.items].sort((a, b) => a.date.localeCompare(b.date));
  const data = { title: project.title, items: sorted.map(itemForSite) };
  await fsp.writeFile(path.join(site, 'data.js'), `window.TIMELINE = ${JSON.stringify(data, null, 2)};\n`);

  const used = new Set(sorted.flatMap((it) => [it.still, it.clip].filter(Boolean)));
  await Promise.all([...used].map((file) => fsp.copyFile(path.join(projectDir(project.id), 'media', file), path.join(site, 'media', file))));
}

const readJson = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
};
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function serveFile({ res, root, rel }) {
  const target = path.normalize(path.join(root, rel));
  if (!target.startsWith(root + path.sep) && target !== root) return send(res, 403, { error: 'forbidden' });
  const stat = await fsp.stat(target).catch(() => null);
  const file = stat?.isDirectory() ? path.join(target, 'index.html') : target;
  const info = await fsp.stat(file).catch(() => null);
  if (!info) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'content-length': info.size });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      if (!allowCreate(req.socket.remoteAddress ?? 'unknown')) return send(res, 429, { error: 'too many timelines, try again later' });
      const id = crypto.randomBytes(10).toString('hex');
      const key = crypto.randomBytes(24).toString('hex');
      await fsp.mkdir(path.join(projectDir(id), 'media'), { recursive: true });
      await fsp.mkdir(path.join(projectDir(id), 'tmp'), { recursive: true });
      await writeProject({ id, ownerHash: hashToken(key), title: 'Untitled', items: [] });
      return send(res, 200, { id, key });
    }

    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && validId(parts[2])) {
      const id = parts[2];
      const existing = await readProject(id).catch(() => null);
      if (!existing || !isOwner({ project: existing, key: ownerKey(req, url) })) return send(res, 404, { error: 'not found' });

      if (req.method === 'GET' && parts.length === 3) return send(res, 200, { ...existing, ownerHash: undefined });

      if (req.method === 'POST' && parts[3] === 'upload') {
        if (existing.items.length >= MAX_ITEMS) return send(res, 400, { error: 'too many files in one timeline' });
        const name = url.searchParams.get('name') ?? 'file';
        const modified = Number(url.searchParams.get('modified'));
        const tmpFile = path.join(projectDir(id), 'tmp', `${crypto.randomBytes(6).toString('hex')}${path.extname(name).toLowerCase()}`);
        let received = 0;
        const tooBig = await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(tmpFile);
          req.on('data', (chunk) => {
            received += chunk.length;
            if (received > MAX_UPLOAD_BYTES) { req.unpipe(out); out.destroy(); resolve(true); }
          });
          req.pipe(out);
          out.on('finish', () => resolve(false));
          out.on('error', reject);
          req.on('error', reject);
        });
        if (tooBig) {
          await fsp.rm(tmpFile, { force: true });
          return send(res, 413, { error: 'file too large' });
        }
        try {
          const converted = await convertUpload({ projectId: id, tmpFile, name, modified });
          if (!converted) return send(res, 200, { skipped: true });
          const item = await withLock(id, async () => {
            const project = await readProject(id);
            const added = addToProject({ project, converted });
            await writeProject(project);
            return added;
          });
          return send(res, 200, { item });
        } finally {
          await fsp.rm(tmpFile, { force: true });
        }
      }

      if (req.method === 'PUT' && parts.length === 3) {
        const body = await readJson(req);
        return withLock(id, async () => {
        const project = await readProject(id);
        const edits = new Map((body.items ?? []).map((it) => [it.id, it]));
        const removed = project.items.filter((it) => !edits.has(it.id));
        project.items = project.items.filter((it) => edits.has(it.id));
        for (const item of project.items) {
          const edit = edits.get(item.id);
          if (typeof edit.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(edit.date) && plausible(edit.date)) {
            item.date = edit.date;
            item.precision = edit.precision === 'year' ? 'year' : 'day';
            item.confidence = 'you';
          }
        }
        if (typeof body.title === 'string') project.title = body.title.trim().slice(0, 80) || 'Untitled';
        await writeProject(project);
        await Promise.all(removed.flatMap((it) => [it.still, it.clip].filter(Boolean).map((f) => fsp.rm(path.join(projectDir(id), 'media', f), { force: true }))));
        return send(res, 200, { ...project, ownerHash: undefined });
        });
      }

      if (req.method === 'POST' && parts[3] === 'publish') {
        const project = await readProject(id);
        if (project.items.length === 0) return send(res, 400, { error: 'no photos yet' });
        await publish(project);
        return send(res, 200, { url: `/t/${id}/` });
      }
    }

    if (req.method === 'GET' && parts[0] === 'm' && parts[1] && validId(parts[1])) {
      const owned = await readProject(parts[1]).catch(() => null);
      if (!owned || !isOwner({ project: owned, key: ownerKey(req, url) })) return send(res, 404, { error: 'not found' });
      return serveFile({ res, root: path.join(projectDir(parts[1]), 'media'), rel: parts.slice(2).join('/') });
    }
    if (req.method === 'GET' && parts[0] === 't' && parts[1] && validId(parts[1])) {
      return serveFile({ res, root: path.join(projectDir(parts[1]), 'site'), rel: parts.slice(2).join('/') });
    }
    if (req.method === 'GET') {
      return serveFile({ res, root: path.join(HERE, 'app'), rel: url.pathname === '/' ? 'index.html' : url.pathname.slice(1) });
    }
    return send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    return send(res, 500, { error: 'something went wrong' });
  }
});

await fsp.mkdir(DATA, { recursive: true });
server.listen(PORT, HOST, () => console.log(`Life of someone: http://${HOST}:${PORT}`));
