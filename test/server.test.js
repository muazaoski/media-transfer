const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp, sampleRanges, safeName } = require('../server');

const CHUNK = 1024 * 1024;
let server, base, dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-transfer-'));
  server = createApp({ uploadsDir: dir }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function probe(name, data) {
  const [[h0, h1], [t0, t1]] = sampleRanges(data.length);
  const q = new URLSearchParams({ name, size: data.length, headLen: h1 - h0 });
  const r = await fetch(`${base}/api/probe?${q}`, {
    method: 'POST', body: Buffer.concat([data.subarray(h0, h1), data.subarray(t0, t1)]),
  });
  assert.strictEqual(r.status, 200, await r.clone().text());
  return r.json();
}

async function put(id, offset, body) {
  const r = await fetch(`${base}/api/upload/${id}?offset=${offset}`, { method: 'PUT', body });
  return { status: r.status, data: await r.json() };
}

async function send(name, data, stopAfter) {
  const p = await probe(name, data);
  if (p.status === 'exists') return p;
  let offset = p.offset;
  for (let n = 1; ; n++) {
    const r = await put(p.id, offset, data.subarray(offset, offset + CHUNK));
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    offset = r.data.offset;
    if (r.data.done || (stopAfter && n >= stopAfter)) return r.data;
  }
}

test('sample ranges never overlap', () => {
  assert.deepStrictEqual(sampleRanges(10), [[0, 10], [10, 10]]);
  assert.deepStrictEqual(sampleRanges(10 * 65536), [[0, 65536], [9 * 65536, 10 * 65536]]);
});

test('safeName strips paths and Windows-invalid characters', () => {
  assert.strictEqual(safeName('IMG_0001.HEIC'), 'IMG_0001.HEIC');
  assert.strictEqual(safeName('../../evil.exe'), 'evil.exe');
  assert.strictEqual(safeName('a:b*c?.jpg'), 'a_b_c_.jpg');
  assert.strictEqual(safeName('CON.txt'), '_CON.txt');
  assert.strictEqual(safeName(''), 'file');
});

test('upload in chunks, keep original name, skip duplicate, no overwrite on name clash', async () => {
  const data = crypto.randomBytes(3 * CHUNK + 123);
  const res = await send('IMG_0001.MOV', data);
  assert.strictEqual(res.path, 'IMG_0001.MOV');
  assert.ok(fs.readFileSync(path.join(dir, res.path)).equals(data));

  assert.strictEqual((await probe('IMG_0001.MOV', data)).status, 'exists');

  const other = await send('IMG_0001.MOV', crypto.randomBytes(1000));
  assert.strictEqual(other.path, 'IMG_0001 (1).MOV');
  assert.ok(fs.readFileSync(path.join(dir, 'IMG_0001.MOV')).equals(data));
});

test('resume continues from the server offset', async () => {
  const data = crypto.randomBytes(5 * CHUNK);
  await send('big.mov', data, 2);
  const p = await probe('big.mov', data);
  assert.strictEqual(p.status, 'partial');
  assert.strictEqual(p.offset, 2 * CHUNK);
  const res = await send('big.mov', data);
  assert.ok(fs.readFileSync(path.join(dir, res.path)).equals(data));
});

test('wrong offset gets 409 with the server offset', async () => {
  const data = crypto.randomBytes(2 * CHUNK);
  const p = await probe('x.jpg', data);
  const r = await put(p.id, 999, data.subarray(0, 10));
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.data.offset, 0);
});

test('corrupted data is detected and the file restarts', async () => {
  const data = crypto.randomBytes(3 * 65536);
  const p = await probe('c.jpg', data);
  const bad = Buffer.from(data);
  bad[bad.length - 1] ^= 0xff;
  const r = await put(p.id, 0, bad);
  assert.strictEqual(r.status, 422);
  assert.strictEqual(r.data.offset, 0);
  assert.strictEqual((await probe('c.jpg', data)).status, 'new');
});

test('a file deleted from the PC can be sent again', async () => {
  const data = crypto.randomBytes(5000);
  const res = await send('a.jpg', data);
  fs.unlinkSync(path.join(dir, res.path));
  assert.strictEqual((await probe('a.jpg', data)).status, 'new');
});

test('empty file', async () => {
  const res = await send('empty.txt', Buffer.alloc(0));
  assert.ok(res.done);
  assert.strictEqual(fs.statSync(path.join(dir, res.path)).size, 0);
});

test('stats counts files without listing names', async () => {
  const s = await (await fetch(`${base}/stats`)).json();
  assert.ok(s.totalFiles >= 4);
  assert.strictEqual(s.files, undefined);
});

test('bad requests return JSON errors', async () => {
  const r = await fetch(`${base}/api/probe?name=x&size=-1&headLen=0`, { method: 'POST', body: '' });
  assert.strictEqual(r.status, 400);
  assert.ok((await r.json()).error);
  const u = await put('nothex', 0, 'abc');
  assert.strictEqual(u.status, 400);
});
