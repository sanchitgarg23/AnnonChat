const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

dotenv.config();

const { createAdapter } = require('@socket.io/redis-adapter');
const { createClient } = require('redis');

const normalizeOrigin = (origin) => (origin ? origin.replace(/\/$/, '') : origin);
const normalizeBaseUrl = (url) => (url ? url.replace(/\/$/, '') : url);

const DEFAULT_CLIENT_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];
const envOrigins = (process.env.CLIENT_ORIGINS || process.env.CLIENT_ORIGIN || '')
  .split(',')
  .map((origin) => normalizeOrigin(origin.trim()))
  .filter(Boolean);
const renderExternalUrl = normalizeOrigin(process.env.RENDER_EXTERNAL_URL || '');

const allowedOrigins = new Set(
  [...DEFAULT_CLIENT_ORIGINS, ...envOrigins, renderExternalUrl].filter(Boolean)
);

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalized = normalizeOrigin(origin);
    if (allowedOrigins.has(normalized)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  allowedHeaders: ['Content-Type', 'x-admin-key']
};

const DAILY_MATCH_LIMIT = Number(process.env.DAILY_MATCH_LIMIT || 100);
const REPORT_THRESHOLD = Number(process.env.REPORT_THRESHOLD || 5);
const REPORT_TTL_SECONDS = Number(process.env.REPORT_TTL_SECONDS || 7 * 24 * 60 * 60);
const MATCH_COUNT_TTL_SECONDS = Number(process.env.MATCH_COUNT_TTL_SECONDS || 48 * 60 * 60);
const GENDER_SERVICE_URL = normalizeBaseUrl(process.env.GENDER_SERVICE_URL || 'http://localhost:8000');
const VERIFICATION_TOKEN_TTL_SECONDS = Number(process.env.VERIFICATION_TOKEN_TTL_SECONDS || 24 * 60 * 60);
let VERIFICATION_TOKEN_SECRET = process.env.VERIFICATION_TOKEN_SECRET;
if (!VERIFICATION_TOKEN_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: VERIFICATION_TOKEN_SECRET must be set in production.');
    process.exit(1);
  }
  // Dev only: random per-process secret (tokens stop working after a restart).
  VERIFICATION_TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('WARNING: VERIFICATION_TOKEN_SECRET not set; using a temporary random secret.');
}

// Pseudonymization: raw device fingerprints / IPs are never stored. We keep only a
// keyed hash that is salted with a secret and a ~30-day epoch, so identifiers cannot
// be reversed and stop being linkable after the epoch rolls over.
const ID_EPOCH_MS = 30 * 24 * 60 * 60 * 1000;
const PSEUDONYM_KEY = crypto
  .createHmac('sha256', VERIFICATION_TOKEN_SECRET)
  .update('anonchat:pseudonym:v1')
  .digest();
function pseudonymize(raw) {
  const epoch = Math.floor(Date.now() / ID_EPOCH_MS);
  return crypto
    .createHmac('sha256', PSEUDONYM_KEY)
    .update(`${epoch}:${String(raw)}`)
    .digest('hex')
    .slice(0, 32);
}

const ADMIN_KEY = process.env.ADMIN_KEY || '';
function requireAdmin(req, res, next) {
  const provided = String(req.get('x-admin-key') || '');
  const ok =
    ADMIN_KEY &&
    provided.length === ADMIN_KEY.length &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(ADMIN_KEY));
  if (!ok) return res.status(403).json({ error: 'Forbidden' });
  next();
}

function signVerificationToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', VERIFICATION_TOKEN_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyVerificationToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  const expected = crypto
    .createHmac('sha256', VERIFICATION_TOKEN_SECRET)
    .update(encoded)
    .digest('base64url');
  const signatureOk =
    signature.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  if (!signatureOk) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || !payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch (err) {
    return null;
  }
}

// Redis Clients Configuration (Horizontal Scaling Layer)
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const pubClient = createClient({ url: redisUrl });
const subClient = pubClient.duplicate();

pubClient.on('error', (err) => console.error('Redis Pub Error:', err));
subClient.on('error', (err) => console.error('Redis Sub Error:', err));

(async () => {
    try {
        await Promise.all([pubClient.connect(), subClient.connect()]);
        console.log('Redis Layer: Successfully connected for Scaling-Out');
    } catch (err) {
        console.error('Redis Layer: Connection failed. Check your REDIS_URL.', err);
    }
})();


// Redis State Migration Helpers (Phase 9)
const REDIS_KEYS = {
  BAN_PREFIX: 'anonchat:ban:',
  BLOCKS: 'anonchat:blocks:', // suffix with deviceId
  MATCH_COUNTS_PREFIX: 'anonchat:match_counts:',
  QUEUE: 'anonchat:queue',
  REPORTS_TOTAL: 'anonchat:reports:total',
  REPORTS_SET_PREFIX: 'anonchat:reports:',
  ROOM_PREFIX: 'anonchat:room:'
};
const ROOM_TTL_SECONDS = 2 * 60 * 60;
const QUEUE_MAX_AGE_MS = 5 * 60 * 1000;
const BLOCK_TTL_SECONDS = 30 * 24 * 60 * 60;

// A room maps per-participant secret keys -> deviceId. Keys are only ever sent to
// that participant, so the server can tell who is who without exposing deviceIds.
async function createRoom(roomId, deviceA, deviceB) {
  const keyA = crypto.randomBytes(16).toString('hex');
  const keyB = crypto.randomBytes(16).toString('hex');
  const key = REDIS_KEYS.ROOM_PREFIX + roomId;
  await pubClient.hSet(key, { [keyA]: deviceA, [keyB]: deviceB });
  await pubClient.expire(key, ROOM_TTL_SECONDS);
  return { keyA, keyB };
}

async function resolveRoom(roomId, roomKey) {
  if (typeof roomId !== 'string' || typeof roomKey !== 'string') return null;
  if (!roomId.startsWith('room_') || roomId.length > 200) return null;
  const members = await pubClient.hGetAll(REDIS_KEYS.ROOM_PREFIX + roomId);
  const me = members[roomKey];
  if (!me) return null;
  const partnerKey = Object.keys(members).find((k) => k !== roomKey);
  return { me, partner: partnerKey ? members[partnerKey] : null };
}

function getDailyMatchKey() {
  const today = new Date().toISOString().slice(0, 10);
  return `${REDIS_KEYS.MATCH_COUNTS_PREFIX}${today}`;
}

async function getBans(deviceId) {
  const ban = await pubClient.get(REDIS_KEYS.BAN_PREFIX + deviceId);
  return ban ? JSON.parse(ban) : null;
}

// Bans are stored as individual keys that Redis deletes automatically on expiry.
async function setBan(deviceId, banInfo) {
  const ttl = Math.max(1, Math.ceil((banInfo.expiry - Date.now()) / 1000));
  await pubClient.set(REDIS_KEYS.BAN_PREFIX + deviceId, JSON.stringify(banInfo), { EX: ttl });
}

async function isBlocked(myDeviceId, targetDeviceId) {
  return await pubClient.sIsMember(REDIS_KEYS.BLOCKS + myDeviceId, targetDeviceId);
}

async function addBlock(myDeviceId, targetDeviceId) {
  await pubClient.sAdd(REDIS_KEYS.BLOCKS + myDeviceId, targetDeviceId);
  await pubClient.expire(REDIS_KEYS.BLOCKS + myDeviceId, BLOCK_TTL_SECONDS);
}

async function getMatchCount(deviceId) {
  const count = await pubClient.hGet(getDailyMatchKey(), deviceId);
  return count ? parseInt(count) : 0;
}

async function incrementMatchCount(deviceId) {
  const key = getDailyMatchKey();
  const multi = pubClient.multi();
  multi.hIncrBy(key, deviceId, 1);
  multi.expire(key, MATCH_COUNT_TTL_SECONDS);
  await multi.exec();
}

async function recordReport(reporterDeviceId, targetDeviceId) {
  const reportKey = `${REDIS_KEYS.REPORTS_SET_PREFIX}${targetDeviceId}`;
  await pubClient.sAdd(reportKey, reporterDeviceId);
  const uniqueReporters = await pubClient.sCard(reportKey);
  if (uniqueReporters === 1) {
    await pubClient.expire(reportKey, REPORT_TTL_SECONDS);
  }
  await pubClient.incr(REDIS_KEYS.REPORTS_TOTAL);
  return uniqueReporters;
}

// Global Metrics state (Shared via Redis)
const metrics = {
  totalMatches: 0,
  activeSessions: 0,
  verificationAttempts: 0,
  verificationSuccess: 0,
  totalReports: 0, 
  matchWaitTimes: [] 
};

// Local reports array (Keeping local for now as it's less critical for scaling)
const reports = [];


// Production-Ready Queue (Bucket D)
// Production-Ready Redis-Backed Queue (Phase 9)
class RedisMatchQueue {
  constructor(io) {
    this.io = io;
  }

  async add(user) {
    // Store full user data in Redis List as a JSON string
    await pubClient.lPush(REDIS_KEYS.QUEUE, JSON.stringify({ ...user, timestamp: Date.now() }));
  }

  async remove(socketId) {
    // In a multi-server environment, we don't have direct access to other servers' sockets.
    // However, usually, a disconnect event on one server will trigger a cleanup.
    // Since we store JSON, we'd need to fetch and filter, which is expensive.
    // Optimization: Just filter during the matching process if the user is no longer connected.
  }

  async removeBySocketId(socketId) {
    const queueData = await pubClient.lRange(REDIS_KEYS.QUEUE, 0, -1);
    for (const item of queueData) {
      try {
        const u = JSON.parse(item);
        if (u.id === socketId) {
          await pubClient.lRem(REDIS_KEYS.QUEUE, 0, item);
        }
      } catch (err) {
        await pubClient.lRem(REDIS_KEYS.QUEUE, 0, item);
      }
    }
  }

  async isSocketActive(socketId) {
    const sockets = await this.io.in(socketId).allSockets();
    return sockets.has(socketId);
  }

  async findMatch(user) {
    // Fetch top 50 candidates from the global pool (Scaling optimization)
    const queueData = await pubClient.lRange(REDIS_KEYS.QUEUE, 0, 49);
    const candidates = [];

    for (let i = 0; i < queueData.length; i++) {
        let u;
        try {
          u = JSON.parse(queueData[i]);
        } catch (err) {
          await pubClient.lRem(REDIS_KEYS.QUEUE, 0, queueData[i]);
          continue;
        }
        
        // Drop entries that have waited too long (privacy: don't keep profiles in the pool)
        if (!u.timestamp || Date.now() - u.timestamp > QUEUE_MAX_AGE_MS) {
          await pubClient.lRem(REDIS_KEYS.QUEUE, 0, queueData[i]);
          continue;
        }

        // Compatibility Checks
        const selfMatch = u.id === user.id;
        const sameDevice = u.deviceId === user.deviceId;
        const allowSameDevice = process.env.ALLOW_SAME_DEVICE === 'true'; // dev only: lets one device match itself (two tabs)

        // Text-only (unverified) users only ever meet other text-only users
        const sameMode = !!u.textOnly === !!user.textOnly;
        const genderMatch = (user.matchPreference === 'Any' || u.gender === user.matchPreference);
        const partnerPrefMatch = (u.matchPreference === 'Any' || user.gender === u.matchPreference);

        const blocked = await isBlocked(user.deviceId, u.deviceId) || await isBlocked(u.deviceId, user.deviceId);

        if (!selfMatch && sameMode && (allowSameDevice || !sameDevice) && genderMatch && partnerPrefMatch && !blocked) {
            const mine = new Set(user.interests || []);
            const common = (u.interests || []).filter((t) => mine.has(t));
            candidates.push({ u, raw: queueData[i], common });
        }
    }

    // Prefer partners who share the most interests; ties keep queue order.
    candidates.sort((a, b) => b.common.length - a.common.length);
    for (const c of candidates) {
        const stillConnected = await this.isSocketActive(c.u.id);
        if (!stillConnected) {
            await pubClient.lRem(REDIS_KEYS.QUEUE, 0, c.raw);
            continue;
        }
        // Found a match! Try to remove them from the list atomically
        const removedCount = await pubClient.lRem(REDIS_KEYS.QUEUE, 1, c.raw);
        if (removedCount > 0) {
            return { ...c.u, commonInterests: c.common };
        }
        // Someone else snagged this partner. Try the next one.
    }
    return null;
  }
}

// Data Cleanup Policy (Bucket G/4)
// Automatically clear old match counts every 24 hours to maintain "Controlled Anonymity"
// Drop rate-limiter IP entries as soon as their window has expired.
setInterval(() => {
  const cutoff = Date.now() - 60000;
  for (const [ip, tracker] of apiRequests) {
    if (tracker.startTime < cutoff) apiRequests.delete(ip);
  }
}, 60000).unref();

// Rate Limiter Middleware (Architecture Requirement)
const apiRequests = new Map(); // IP -> { count, startTime }
function rateLimiter(req, res, next) {
  const ip = pseudonymize(req.ip || req.connection.remoteAddress);
  const now = Date.now();
  const windowMs = 60000; // 1 minute
  const limit = 30; // 30 requests per minute

  if (!apiRequests.has(ip)) {
    apiRequests.set(ip, { count: 1, startTime: now });
    return next();
  }

  const tracker = apiRequests.get(ip);
  if (now - tracker.startTime > windowMs) {
    tracker.count = 1;
    tracker.startTime = now;
    return next();
  }

  tracker.count++;
  if (tracker.count > limit) {
    return res.status(429).json({ error: 'Too many requests. Please slow down.' });
  }
  next();
}

const app = express();
app.set('trust proxy', 1);
app.use(rateLimiter); // Protect all routes
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: corsOptions,
  transports: ['websocket', 'polling'],
  maxHttpBufferSize: 2e6 // room for 1MB images after base64 encoding
});

// Implementation of Redis Scaling Adapter (Phase 9)
io.adapter(createAdapter(pubClient, subClient));

const matchQueue = new RedisMatchQueue(io);

const lastMatchTime = new Map(); // Map of socket.id -> timestamp

function isPIIDetected(text) {
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const phoneRegex = [/(\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g, /\d{10}/g];
  
  if (emailRegex.test(text)) return true;
  for (const regex of phoneRegex) {
    if (regex.test(text)) return true;
  }
  return false;
}

const BadWordsFilter = require('bad-words');
const profanityFilter = (typeof BadWordsFilter === 'function') ? new BadWordsFilter() : new BadWordsFilter.Filter();

const MATCH_LOCK_KEY = 'anonchat:matchlock';
async function acquireMatchLock() {
  const token = crypto.randomBytes(8).toString('hex');
  for (let i = 0; i < 40; i++) {
    const ok = await pubClient.set(MATCH_LOCK_KEY, token, { NX: true, PX: 3000 });
    if (ok) return token;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('match lock timeout');
}
async function releaseMatchLock(token) {
  if ((await pubClient.get(MATCH_LOCK_KEY)) === token) await pubClient.del(MATCH_LOCK_KEY);
}

const MAX_INTERESTS = 5;
function sanitizeInterests(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tag = item.toLowerCase().replace(/[^a-z0-9 +#-]/g, '').replace(/\s+/g, ' ').trim();
    if (tag.length < 2 || tag.length > 20) continue;
    if (profanityFilter.isProfane(tag)) continue;
    if (!out.includes(tag)) out.push(tag);
    if (out.length >= MAX_INTERESTS) break;
  }
  return out;
}

const IMAGE_DATA_URL = /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_CHARS = 1_400_000; // ~1MB of binary after base64
const IMAGE_COOLDOWN_MS = 3000;
const MAX_IMAGES_PER_SOCKET = 20;

// Grace period so a brief network drop doesn't end the chat for the partner.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 8000);
const pendingLeaves = new Map(); // `${roomId}:${roomKey}` -> timeout

io.on('connection', async (socket) => {

  // ... (validateProfile function remains the same, but it's now inside the async block)
  function validateProfile(data) {
    const { nickname, bio } = data;
    if (!nickname || nickname.trim().length < 3) return "Nickname must be at least 3 characters.";
    if (!bio || bio.trim().length < 10) return "Bio must be at least 10 characters.";
    if (bio.length > 140) return "Bio exceeds 140 character limit.";
    
    if (profanityFilter.isProfane(nickname) || profanityFilter.isProfane(bio)) {
      return "Profile contains prohibited language.";
    }

    const emojiMatch = bio.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]|\u261D|\u263A|\u2639|\u2665|\u2708|\u2709|\u270C|\u270D|[\u2702-\u27B0]/g);
    if (emojiMatch && emojiMatch.length > 5) {
      return "Maximum 5 emojis allowed in bio.";
    }

    return null;
  }

  socket.on('join_queue', async (userData) => {
    if (!pubClient.isReady) {
      socket.emit('error', { message: 'Matchmaking is temporarily unavailable. Please try again shortly.' });
      return;
    }
    if (!userData || !userData.nickname || !userData.deviceId) {
      socket.emit('error', { message: 'Invalid profile data. Please complete your profile first.' });
      return;
    }
    const textOnly = userData.mode === 'text';
    if (textOnly) {
      // Camera-free mode: no gender, matches only with other text-only users.
      userData = { ...userData, gender: 'U', matchPreference: 'Any' };
    } else {
      if (!userData.gender || !userData.genderVerified) {
        socket.emit('error', { message: 'Gender verification is required before matching.' });
        return;
      }
      const verificationPayload = verifyVerificationToken(userData.verificationToken);
      if (
        !verificationPayload ||
        verificationPayload.deviceId !== userData.deviceId ||
        verificationPayload.gender !== userData.gender
      ) {
        socket.emit('error', { message: 'Verification expired or invalid. Please verify again.' });
        return;
      }
    }
    // Check for active bans (Redis-Backed)
    const pseudoId = pseudonymize(userData.deviceId);
    const banInfo = await getBans(pseudoId);
    if (banInfo) {
      const hoursLeft = Math.max(1, Math.ceil((banInfo.expiry - Date.now()) / (1000 * 60 * 60)));
      socket.emit('error', { message: `Your device is currently banned due to community reports. Expires in ${hoursLeft}h.` });
      return;
    }

    // Validate Profile
    const validationError = validateProfile(userData);
    if (validationError) {
      socket.emit('error', { message: validationError });
      return;
    }

    // Enforce Daily Match Limit (Redis-Backed)
    const currentMatches = await getMatchCount(pseudoId);
    if (currentMatches >= DAILY_MATCH_LIMIT) {
      socket.emit('error', { message: 'Daily match limit reached. Please return tomorrow.' });
      return;
    }

    const now = Date.now();
    const lastTime = lastMatchTime.get(socket.id) || 0;
    if (now - lastTime < 5000) {
      socket.emit('error', { message: 'Please wait a few seconds before matching again.' });
      return;
    }

    // Never keep the verification token (or any extra client fields) in the queue.
    const user = {
      id: socket.id,
      server: process.pid, // Track which server instance the socket belongs to
      nickname: userData.nickname,
      bio: userData.bio,
      gender: userData.gender,
      matchPreference: userData.matchPreference,
      textOnly,
      interests: sanitizeInterests(userData.interests),
      deviceId: pseudoId
    };
    
    
    // Serialize "look for a partner, else join the queue" so two users arriving at the
    // same moment can't both miss each other.
    let partner;
    let lockToken = null;
    try {
      lockToken = await acquireMatchLock();
      partner = await matchQueue.findMatch(user);
      if (!partner) {
        await matchQueue.add(user);
        await releaseMatchLock(lockToken);
        return;
      }
      await releaseMatchLock(lockToken);
    } catch (err) {
      console.error('Matchmaking error:', err);
      if (lockToken) await releaseMatchLock(lockToken).catch(() => {});
      socket.emit('error', { message: 'Matchmaking is temporarily unavailable. Please try again shortly.' });
      return;
    }

    if (partner) {
      const roomId = `room_${user.id}_${partner.id}`;
      
      lastMatchTime.set(user.id, now);
      lastMatchTime.set(partner.id, now);

      metrics.totalMatches++;
      metrics.activeSessions++;

      // Increment Match Counts (Redis-Backed)
      await incrementMatchCount(user.deviceId);
      await incrementMatchCount(partner.deviceId);

      const { keyA, keyB } = await createRoom(roomId, user.deviceId, partner.deviceId);
      // Partners only ever see nickname, bio and gender - never deviceId.
      const common = partner.commonInterests || [];
      const publicProfile = (u) => ({
        nickname: u.nickname,
        bio: u.bio,
        gender: u.gender,
        textOnly: !!u.textOnly,
        commonInterests: common
      });
      // Cross-server emit works automatically because of Redis Adapter
      io.to(partner.id).emit('match_found', { roomId, roomKey: keyB, partner: publicProfile(user) });
      socket.emit('match_found', { roomId, roomKey: keyA, partner: publicProfile(partner) });
    }
  });

  socket.on('report_user', async ({ roomId, roomKey, reason } = {}) => {
    const room = await resolveRoom(roomId, roomKey);
    if (!room || !room.partner) {
      socket.emit('error', { message: 'Invalid report target.' });
      return;
    }
    metrics.totalReports++;
    const uniqueReporters = await recordReport(room.me, room.partner);
    if (uniqueReporters >= REPORT_THRESHOLD) {
      await setBan(room.partner, {
        expiry: Date.now() + (24 * 60 * 60 * 1000),
        reason: 'Multiple community reports'
      });
    }
  });

  socket.on('block_user', async ({ roomId, roomKey } = {}) => {
    const room = await resolveRoom(roomId, roomKey);
    if (!room || !room.partner || room.me === room.partner) return;
    await addBlock(room.me, room.partner);
  });

  socket.on('join_room', async ({ roomId, roomKey } = {}) => {
    const room = await resolveRoom(roomId, roomKey);
    if (!room) {
      socket.emit('error', { message: 'Invalid room.' });
      return;
    }
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.roomKey = roomKey;
    socket.data.left = false;
    const pendingKey = `${roomId}:${roomKey}`;
    if (pendingLeaves.has(pendingKey)) {
      clearTimeout(pendingLeaves.get(pendingKey));
      pendingLeaves.delete(pendingKey);
    }
    socket.to(roomId).emit('partner_connection', { online: true });
  });

  socket.on('send_message', ({ roomId, message }) => {
    if (typeof message !== 'string' || message.length > 2000) return;
    if (!socket.rooms.has(roomId)) return;
    if (isPIIDetected(message)) {
      socket.emit('error', { message: 'Sharing personal information is not allowed.' });
      return;
    }
    socket.to(roomId).emit('receive_message', {
      senderId: socket.id,
      text: message,
      timestamp: Date.now()
    });
  });

  socket.on('send_image', ({ roomId, image }) => {
    if (!socket.rooms.has(roomId)) return;
    if (typeof image !== 'string' || image.length > MAX_IMAGE_CHARS || !IMAGE_DATA_URL.test(image)) {
      socket.emit('error', { message: 'Only PNG, JPEG, WebP or GIF images up to 1MB are allowed.' });
      return;
    }
    const nowTs = Date.now();
    socket.data.imageCount = socket.data.imageCount || 0;
    if (nowTs - (socket.data.lastImageAt || 0) < IMAGE_COOLDOWN_MS || socket.data.imageCount >= MAX_IMAGES_PER_SOCKET) {
      socket.emit('error', { message: 'You are sending images too quickly. Please wait a moment.' });
      return;
    }
    socket.data.lastImageAt = nowTs;
    socket.data.imageCount++;
    socket.to(roomId).emit('receive_message', {
      senderId: socket.id,
      image: image,
      timestamp: Date.now()
    });
  });

  socket.on('typing', ({ roomId, isTyping }) => {
    if (!socket.rooms.has(roomId)) return;
    socket.to(roomId).emit('partner_typing', { isTyping });
  });

  socket.on('leave_chat', (roomId) => {
    if (!socket.rooms.has(roomId)) return;
    socket.data.left = true;
    socket.to(roomId).emit('partner_left');
    socket.leave(roomId);
  });

  // 'disconnecting' fires while socket.rooms is still populated ('disconnect' is too late).
  socket.on('disconnecting', () => {
    Array.from(socket.rooms).forEach(room => {
      if (!room.startsWith('room_') || socket.data.left) return;
      metrics.activeSessions = Math.max(0, metrics.activeSessions - 0.5);
      // Warn the partner now, but only end the chat if we don't come back in time.
      socket.to(room).emit('partner_connection', { online: false });
      const pendingKey = `${room}:${socket.data.roomKey}`;
      const timer = setTimeout(() => {
        pendingLeaves.delete(pendingKey);
        io.to(room).emit('partner_left');
      }, RECONNECT_GRACE_MS);
      pendingLeaves.set(pendingKey, timer);
    });
  });

  socket.on('disconnect', async () => {
    if (pubClient.isReady) {
      try {
        await matchQueue.removeBySocketId(socket.id);
      } catch (err) {
        console.error('Queue cleanup error:', err);
      }
    }
  });
});

/**
 * Nuclear Reset (Phase 9 - Shared Reset)
 */
app.post('/api/nuclear-reset', requireAdmin, async (req, res) => {
  const keys = await pubClient.keys('anonchat:*');
  if (keys.length > 0) {
    await pubClient.del(keys);
  }
  reports.length = 0; // Local reports cleared on the hit server
  res.json({ success: true, message: 'All cross-server data wiped.' });
});

/**
 * Phase 8/9: Admin Analytics API (Redis-Backed)
 */
app.get('/api/admin/metrics', requireAdmin, async (req, res) => {
  let bansCount = 0;
  for await (const _key of pubClient.scanIterator({ MATCH: `${REDIS_KEYS.BAN_PREFIX}*`, COUNT: 100 })) {
    bansCount++;
  }
  const queueSize = await pubClient.lLen(REDIS_KEYS.QUEUE);
  const reportsTotal = parseInt((await pubClient.get(REDIS_KEYS.REPORTS_TOTAL)) || '0', 10);
  
  res.json({
    technical: {
      activeSessions: metrics.activeSessions, // Still local approximation
      totalMatchesLife: metrics.totalMatches,
      queueThroughput: queueSize
    },
    safety: {
      totalReports: reportsTotal,
      activeBans: bansCount
    }
  });
});

/**
 * Real-time Stats API (Redis-Backed)
 */
app.get('/api/stats', async (req, res) => {
  const queueSize = await pubClient.lLen(REDIS_KEYS.QUEUE);
  // io.engine.clientsCount is local to this instance. 
  // For true global online count, we'd need a Redis counter on connection/disconnection.
  res.json({
    onlineUsers: io.engine.clientsCount, 
    waitingInQueue: queueSize
  });
});

app.get('/healthz', async (req, res) => {
  res.json({
    status: 'ok',
    redis: {
      pubReady: pubClient.isReady,
      subReady: subClient.isReady
    }
  });
});


const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args));

/**
 * queryHuggingFace
 * Real Cloud AI call to Hugging Face Inference API (Bucket B)
 */
async function queryHuggingFace(imageBuffer) {
  const model = "rizwandari/gender-classification";
  const apiToken = process.env.HF_API_TOKEN;

  // No mock allowed in production-ready Phase 4
  if (!apiToken || apiToken === 'your_huggingface_token_here') {
    return { error: 'HF_API_TOKEN missing' };
  }

  try {
    const response = await fetch(
      `https://api-inference.huggingface.co/models/${model}`,
      {
        headers: { Authorization: `Bearer ${apiToken}` },
        method: "POST",
        body: imageBuffer,
      }
    );
    return await response.json();
  } catch (error) {
    console.error("AI Engine: Hugging Face API Error:", error);
    return null;
  }
}

/**
 * Gender Verification Endpoint
 * Proxies to Python-based gender detection service (FastAPI on port 8000)
 * Maintains privacy-first approach with immediate image deletion
 */
app.post('/api/verify', async (req, res) => {
  metrics.verificationAttempts++;
  const { image, deviceId } = req.body;
  if (!image) return res.status(400).json({ verified: false, error: 'Image data required' });
  if (!deviceId) return res.status(400).json({ verified: false, error: 'Device ID required' });

  try {
    // Convert base64 to Buffer (processed in-memory)
    const base64Data = image.split(',')[1];
    const buffer = Buffer.from(base64Data, 'base64');

    // Create form data for the Python service
    const FormData = require('form-data');
    const formData = new FormData();
    
    // Append the image as a file blob
    formData.append('image', buffer, {
      filename: 'capture.jpg',
      contentType: 'image/jpeg'
    });

    console.log('Gender Service: Forwarding to Python gender detection service...');

    // Call the Python gender detection service
    const response = await fetch(`${GENDER_SERVICE_URL}/verify-gender`, {
      method: 'POST',
      body: formData,
      headers: formData.getHeaders()
    });

    const data = await response.json();

    // Map the response from gender service to frontend format
    if (data.verified === true) {
      metrics.verificationSuccess++;
      console.log('Gender Service: Verification successful');
      const expiresAt = Date.now() + VERIFICATION_TOKEN_TTL_SECONDS * 1000;
      const token = signVerificationToken({
        deviceId,
        gender: data.gender,
        exp: expiresAt
      });
      
      res.json({
        verified: true,
        gender: data.gender,
        verificationToken: token,
        expiresAt
      });
    } else {
      console.log(`Gender Service: Verification failed - ${data.error}`);
      res.json({
        verified: false,
        error: data.error || 'Verification failed'
      });
    }
  } catch (error) {
    console.error('Gender Service: Error calling gender detection service:', error.message);
    res.json({
      verified: false,
      error: 'Unable to connect to gender detection service. Please ensure it is running.'
    });
  }
});

const PORT = process.env.PORT || 3002;
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});

const shutdown = async () => {
  console.log('Graceful shutdown initiated...');
  try {
    await Promise.all([pubClient.quit(), subClient.quit()]);
  } catch (err) {
    console.error('Error during Redis shutdown:', err);
  }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
