// Integration tests: start the real server against Redis and drive it with socket.io clients.
// Needs a Redis at REDIS_URL (default redis://localhost:6379). Run with: npm test
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { io } = require('socket.io-client');

const SECRET = crypto.randomBytes(16).toString('hex');
const ADMIN_KEY = crypto.randomBytes(12).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rid = () => crypto.randomBytes(6).toString('hex');
const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let child;
let base;
const sockets = [];

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function token(deviceId, gender) {
  const enc = Buffer.from(JSON.stringify({ deviceId, gender, exp: Date.now() + 3600e3 })).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(enc).digest('base64url');
  return `${enc}.${sig}`;
}

// A queued user. `opts.gender` set => verified user, `opts.text` => text-only user.
function user(nick, opts = {}) {
  const deviceId = `t-${rid()}`;
  const s = io(base, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  const u = { s, deviceId, match: null, errors: [] };
  s.on('connect', () =>
    s.emit('join_queue', {
      nickname: nick,
      bio: 'a bio that is long enough',
      deviceId,
      mode: opts.text ? 'text' : undefined,
      gender: opts.gender,
      genderVerified: !!opts.gender,
      verificationToken: opts.gender ? token(deviceId, opts.gender) : undefined,
      matchPreference: opts.pref || 'Any',
      interests: opts.interests,
    })
  );
  s.on('match_found', (m) => (u.match = m));
  s.on('error', (e) => u.errors.push(e.message));
  return u;
}

async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(40);
  }
  return false;
}

async function chatSocket(match) {
  const s = io(base, { transports: ['websocket'], forceNew: true });
  sockets.push(s);
  await new Promise((r) => s.on('connect', r));
  s.emit('join_room', { roomId: match.roomId, roomKey: match.roomKey });
  return s;
}

async function matchedPair(aOpts, bOpts) {
  const a = user(`a_${rid()}`, aOpts);
  await sleep(150);
  const b = user(`b_${rid()}`, bOpts);
  assert.ok(await until(() => a.match && b.match), 'users should match');
  return [a, b];
}

before(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn('node', ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      VERIFICATION_TOKEN_SECRET: SECRET,
      ADMIN_KEY,
      REPORT_THRESHOLD: '1',
      RECONNECT_GRACE_MS: '1200',
      CLIENT_ORIGINS: 'http://localhost:3000',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`${base}/healthz`);
      const body = await res.json();
      if (body.redis && body.redis.pubReady) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('server did not become ready (is Redis running at REDIS_URL?)');
});

afterEach(() => {
  while (sockets.length) sockets.pop().close();
});

after(() => {
  if (child) child.kill();
});

test('admin endpoints require the admin key; reset is POST-only', async () => {
  assert.equal((await fetch(`${base}/api/admin/metrics`)).status, 403);
  assert.equal((await fetch(`${base}/api/admin/metrics`, { headers: { 'x-admin-key': 'nope' } })).status, 403);
  assert.equal((await fetch(`${base}/api/admin/metrics`, { headers: { 'x-admin-key': ADMIN_KEY } })).status, 200);
  assert.equal((await fetch(`${base}/api/nuclear-reset`)).status, 404);
  assert.equal((await fetch(`${base}/api/nuclear-reset`, { method: 'POST' })).status, 403);
});

test('text-only users match; partner sees only public fields', async () => {
  const [a, b] = await matchedPair(
    { text: true, interests: ['Music', 'Rock!!', 'x'] },
    { text: true, interests: ['rock', 'jazz'] }
  );
  const p = a.match.partner;
  assert.deepEqual(Object.keys(p).sort(), ['bio', 'commonInterests', 'gender', 'nickname', 'textOnly']);
  assert.equal(p.gender, 'U');
  assert.deepEqual(p.commonInterests, ['rock']);
  const raw = JSON.stringify([a.match, b.match]);
  assert.ok(!raw.includes(a.deviceId) && !raw.includes(b.deviceId), 'deviceId must never be sent to a partner');
});

test('verified and text-only users never match each other', async () => {
  const v = user('verified_v', { gender: 'M' });
  await sleep(150);
  const t = user('text_t', { text: true });
  await sleep(1500);
  assert.equal(v.match, null);
  assert.equal(t.match, null);
});

test('matching prefers the partner with the most shared interests', async () => {
  user('f_one', { gender: 'F', pref: 'M', interests: ['art'] });
  await sleep(200);
  user('f_two', { gender: 'F', pref: 'M', interests: ['music', 'chess'] });
  await sleep(200);
  const m = user('m_one', { gender: 'M', pref: 'F', interests: ['chess', 'music', 'go'] });
  assert.ok(await until(() => m.match));
  assert.equal(m.match.partner.nickname, 'f_two');
  assert.deepEqual(m.match.partner.commonInterests, ['music', 'chess']);
});

test('unverified users cannot queue in verified mode', async () => {
  const u = user('no_token', { gender: undefined });
  await sleep(800);
  assert.equal(u.match, null);
  assert.match(u.errors.join(' '), /verification/i);
});

test('rooms: outsiders cannot join or speak; members can chat; PII is blocked', async () => {
  const [a, b] = await matchedPair({ text: true }, { text: true });
  const ca = await chatSocket(a.match);
  const cb = await chatSocket(b.match);
  const evil = io(base, { transports: ['websocket'], forceNew: true });
  sockets.push(evil);
  await new Promise((r) => evil.on('connect', r));
  const evilErrors = [];
  const evilGot = [];
  evil.on('error', (e) => evilErrors.push(e.message));
  evil.on('receive_message', (m) => evilGot.push(m));
  evil.emit('join_room', { roomId: a.match.roomId, roomKey: 'wrong' });
  await sleep(300);

  const got = [];
  cb.on('receive_message', (m) => got.push(m.text));
  ca.emit('send_message', { roomId: a.match.roomId, message: 'hello there' });
  evil.emit('send_message', { roomId: a.match.roomId, message: 'spoofed' });
  ca.emit('send_message', { roomId: a.match.roomId, message: 'mail me at bob@example.com' });
  await sleep(500);

  assert.match(evilErrors.join(' '), /invalid room/i);
  assert.equal(evilGot.length, 0);
  assert.deepEqual(got, ['hello there']);
});

test('images: strict type check, one delivered, next rate-limited', async () => {
  const [a, b] = await matchedPair({ text: true }, { text: true });
  const ca = await chatSocket(a.match);
  const cb = await chatSocket(b.match);
  await sleep(200);
  const images = [];
  const errors = [];
  cb.on('receive_message', (m) => m.image && images.push(m.image));
  ca.on('error', (e) => errors.push(e.message));
  ca.emit('send_image', { roomId: a.match.roomId, image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' });
  await sleep(250);
  ca.emit('send_image', { roomId: a.match.roomId, image: PNG });
  await sleep(250);
  ca.emit('send_image', { roomId: a.match.roomId, image: PNG });
  await sleep(300);
  assert.equal(images.length, 1);
  assert.equal(errors.length, 2);
});

test('report with a room key bans the reported device; block needs a valid key', async () => {
  const [a, b] = await matchedPair({ text: true }, { text: true });
  const ca = await chatSocket(a.match);
  await chatSocket(b.match);
  await sleep(200);
  ca.emit('report_user', { roomId: a.match.roomId, roomKey: a.match.roomKey, reason: 'test' });
  await sleep(400);

  // b's device is now banned (REPORT_THRESHOLD=1): rejoining the queue with the same device is refused
  const again = io(base, { transports: ['websocket'], forceNew: true });
  sockets.push(again);
  const errs = [];
  again.on('error', (e) => errs.push(e.message));
  again.on('connect', () =>
    again.emit('join_queue', {
      nickname: 'rejoin_b', bio: 'a bio that is long enough', deviceId: b.deviceId, mode: 'text',
    })
  );
  assert.ok(await until(() => errs.length > 0));
  assert.match(errs[0], /banned/i);

  // a bogus key cannot report anyone
  const bogus = [];
  ca.on('error', (e) => bogus.push(e.message));
  ca.emit('report_user', { roomId: a.match.roomId, roomKey: 'bogus', reason: 'x' });
  await sleep(300);
  assert.match(bogus.join(' '), /invalid report target/i);
});

test('a brief disconnect does not end the chat; a real one does after the grace period', async () => {
  const [a, b] = await matchedPair({ text: true }, { text: true });
  const ca = await chatSocket(a.match);
  const cb = await chatSocket(b.match);
  await sleep(200);
  const events = [];
  let left = false;
  cb.on('partner_connection', (e) => events.push(e.online));
  cb.on('partner_left', () => (left = true));

  ca.close();
  assert.ok(await until(() => events[0] === false, 1500), 'partner is told immediately');
  assert.equal(left, false);

  const ca2 = await chatSocket(a.match);
  assert.ok(await until(() => events[1] === true, 1500), 'rejoin marks partner online again');
  await sleep(1600);
  assert.equal(left, false, 'rejoin cancels the pending leave');

  ca2.close();
  assert.ok(await until(() => left, 3000), 'partner_left fires after grace expires');
});

test('two users joining at the same instant still match', async () => {
  const a = user(`sim_a_${rid()}`, { text: true });
  const b = user(`sim_b_${rid()}`, { text: true });
  assert.ok(await until(() => a.match && b.match, 5000));
});
