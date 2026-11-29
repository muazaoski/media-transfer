const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const SAMPLE = 64 * 1024;               // bytes taken from the start and end of a file to fingerprint it
const CHUNK = 4 * 1024 * 1024;          // chunk size the page uses
const MAX_CHUNK = 16 * 1024 * 1024;
const PARTIAL_MAX_AGE = 7 * 24 * 3600 * 1000;

// ---------------------------------------------------------------------------
// How transfers work
//
// 1. The page reads the first and last 64 KB of a file and POSTs them to
//    /api/probe. The server fingerprints them (sha256 of size + head + tail).
//    Safari has no WebCrypto on plain-http LAN pages, so hashing happens here.
// 2. If that fingerprint was already received and the file is still on disk,
//    the page skips it ("Already on PC").
// 3. Otherwise the page PUTs 4 MB chunks to /api/upload/:id?offset=N. They're
//    appended to uploads/.media-transfer/partial/<id>.part. If the connection
//    drops, the page probes again and continues from the server's offset.
// 4. On the last byte the fingerprint is checked again from disk, then the
//    file is moved into uploads/ under its original name.
// ---------------------------------------------------------------------------

function sampleRanges(size) {
  const headEnd = Math.min(size, SAMPLE);
  const tailStart = Math.max(headEnd, size - SAMPLE);
  return [[0, headEnd], [tailStart, size]];
}

function fingerprint(size, head, tail) {
  return crypto.createHash('sha256')
    .update(`${size}:`).update(head).update('|').update(tail)
    .digest('hex').slice(0, 32);
}

function fingerprintFile(file) {
  const size = fs.statSync(file).size;
  const [[h0, h1], [t0, t1]] = sampleRanges(size);
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(h1 - h0);
    const tail = Buffer.alloc(t1 - t0);
    fs.readSync(fd, head, 0, head.length, h0);
    fs.readSync(fd, tail, 0, tail.length, t0);
    return fingerprint(size, head, tail);
  } finally {
    fs.closeSync(fd);
  }
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
function safeName(name) {
  let n = String(name || '').replace(/\\/g, '/').split('/').pop();
  n = n.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, '');
  if (!n) n = 'file';
  if (RESERVED.test(n.split('.')[0])) n = '_' + n;
  if (n.length > 180) {
    const ext = path.extname(n);
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let i = 1; fs.existsSync(candidate); i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`);
  }
  return candidate;
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function createStore(uploadsDir) {
  const stateDir = path.join(uploadsDir, '.media-transfer');
  const partialDir = path.join(stateDir, 'partial');
  const indexFile = path.join(stateDir, 'index.json');
  fs.mkdirSync(partialDir, { recursive: true });

  let index = {};
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch (_) {}

  function saveIndex() {
    const tmp = indexFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(index));
    fs.renameSync(tmp, indexFile);
  }

  // Drop abandoned partial uploads.
  for (const f of fs.readdirSync(partialDir)) {
    const p = path.join(partialDir, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > PARTIAL_MAX_AGE) fs.unlinkSync(p); } catch (_) {}
  }

  const partial = (id) => [path.join(partialDir, `${id}.part`), path.join(partialDir, `${id}.json`)];

  // All file operations below are synchronous on purpose: each request runs to
  // completion without interleaving, so two requests can't append to the same
  // partial at once.
  function probe(name, size, head, tail) {
    const [[h0, h1], [t0, t1]] = sampleRanges(size);
    if (head.length !== h1 - h0 || tail.length !== t1 - t0) throw new HttpError(400, 'sample length does not match size');
    const id = fingerprint(size, head, tail);

    const known = index[id];
    if (known && fs.existsSync(path.join(uploadsDir, known.path))) {
      return { status: 'exists', id, path: known.path };
    }
    if (known) { delete index[id]; saveIndex(); }   // deleted from the PC since: accept it again

    const [part, meta] = partial(id);
    let offset = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (offset > size) { fs.unlinkSync(part); offset = 0; }
    if (!fs.existsSync(part)) fs.writeFileSync(part, '');
    fs.writeFileSync(meta, JSON.stringify({ name: safeName(name), size }));
    return { status: offset ? 'partial' : 'new', id, offset };
  }

  function writeChunk(id, offset, data) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new HttpError(400, 'bad id');
    const [part, metaFile] = partial(id);
    if (!fs.existsSync(part) || !fs.existsSync(metaFile)) throw new HttpError(404, 'unknown upload, probe first');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    let current = fs.statSync(part).size;
    if (offset !== current) throw new HttpError(409, 'offset mismatch', { offset: current });
    if (current + data.length > meta.size) throw new HttpError(400, 'more data than declared size');
    fs.appendFileSync(part, data);
    current += data.length;
    if (current < meta.size) return { offset: current, done: false };

    if (fingerprintFile(part) !== id) {
      fs.rmSync(part, { force: true });
      fs.rmSync(metaFile, { force: true });
      throw new HttpError(422, 'file corrupted in transfer, restarting', { offset: 0 });
    }
    const final = uniquePath(uploadsDir, meta.name);
    fs.renameSync(part, final);
    fs.rmSync(metaFile, { force: true });
    const rel = path.relative(uploadsDir, final).split(path.sep).join('/');
    index[id] = { name: meta.name, size: meta.size, path: rel, receivedAt: Date.now() };
    saveIndex();
    console.log(`✅ Received ${rel} (${(meta.size / 1048576).toFixed(1)} MB)`);
    return { offset: current, done: true, path: rel };
  }

  function stats() {
    let totalFiles = 0;
    for (const e of fs.readdirSync(uploadsDir, { withFileTypes: true })) {
      if (e.isFile()) totalFiles++;
    }
    return { totalFiles };
  }

  return { probe, writeChunk, stats };
}

function createApp({ uploadsDir, log = false }) {
  fs.mkdirSync(uploadsDir, { recursive: true });
  const store = createStore(uploadsDir);
  const app = express();

  // One line per request from the phone, so problems are visible in the server window.
  if (log) {
    app.use((req, res, next) => {
      const start = Date.now();
      res.on('finish', () => {
        if (['/stats', '/api/log', '/favicon.ico'].includes(req.path)) return;
        const who = (req.ip || '').replace(/^::ffff:/, '');
        let what = req.path;
        if (req.path === '/api/hello') what = 'page script running';
        if (req.path === '/api/probe') what = `check  ${req.query.name} (${(Number(req.query.size) / 1048576).toFixed(1)} MB)`;
        else if (req.path.startsWith('/api/upload/')) what = `chunk  @ ${(Number(req.query.offset) / 1048576).toFixed(1)} MB`;
        console.log(`${new Date().toLocaleTimeString()}  ${who}  ${req.method} ${what} -> ${res.statusCode} (${Date.now() - start} ms)`);
      });
      next();
    });
  }

  // Always revalidate the page so phones never keep running an old copy.
  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, file) => {
      if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));

  // Errors reported by the page (the phone has no console we can see).
  app.post('/api/log', express.text({ type: () => true, limit: '8kb' }), (req, res) => {
    const who = (req.ip || '').replace(/^::ffff:/, '');
    console.log(`${new Date().toLocaleTimeString()}  ${who}  📱 ${String(req.body || '').slice(0, 1000)}`);
    res.json({ ok: true });
  });

  app.get('/api/hello', (req, res) => {
    res.json({ app: 'media-transfer', pc: os.hostname(), chunk: CHUNK });
  });

  app.post('/api/probe', express.raw({ type: () => true, limit: 2 * SAMPLE + 1024 }), (req, res) => {
    const size = Number(req.query.size);
    const headLen = Number(req.query.headLen);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(headLen) || headLen < 0 || headLen > body.length) {
      throw new HttpError(400, 'bad probe');
    }
    res.json(store.probe(req.query.name, size, body.subarray(0, headLen), body.subarray(headLen)));
  });

  app.put('/api/upload/:id', express.raw({ type: () => true, limit: MAX_CHUNK }), (req, res) => {
    const offset = Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'bad offset');
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.json(store.writeChunk(req.params.id, offset, data));
  });

  app.get('/stats', (req, res) => res.json(store.stats()));

  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error('Server error:', err);
    res.status(status).json({ error: err.message || 'server error', ...(err.extra || {}) });
  });

  return app;
}

// The Wi-Fi/LAN address the OS would use to reach other machines, which skips
// virtual adapters (WSL, Hyper-V, VPNs) that os.networkInterfaces() lists first.
function getLocalIP() {
  return new Promise((resolve) => {
    const sock = require('dgram').createSocket('udp4');
    sock.on('error', () => { sock.close(); resolve(fallbackIP()); });
    sock.connect(1, '10.255.255.255', () => {
      const ip = sock.address().address;
      sock.close();
      resolve(ip && ip !== '0.0.0.0' ? ip : fallbackIP());
    });
  });
}

function fallbackIP() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

if (require.main === module) {
  const uploadsDir = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : path.join(__dirname, 'uploads');
  const app = createApp({ uploadsDir, log: true });
  app.listen(PORT, '0.0.0.0', async () => {
    const localIP = await getLocalIP();
    console.log('\n===========================================');
    console.log('📱 iPhone Media Transfer Server Running');
    console.log('===========================================');
    console.log(`\n🌐 Open this on your iPhone (same Wi-Fi):`);
    console.log(`   http://${localIP}:${PORT}`);
    console.log(`\n💾 Files will be saved to:`);
    console.log(`   ${uploadsDir}`);
    console.log(`\n⚡ Interrupted transfers resume; files already on the PC are skipped.`);
    console.log('\n===========================================\n');
  });
}

module.exports = { createApp, fingerprint, sampleRanges, safeName };
