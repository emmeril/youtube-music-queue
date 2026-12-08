require("dotenv").config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Sequelize, DataTypes, UniqueConstraintError } = require('sequelize');
const { normalizeSongWithGemini, DEFAULT_MODEL: DEFAULT_GEMINI_MODEL } = require('./gemini-song-normalizer');
const {
  DEFAULT_REQUEST_SCHEDULE,
  DEFAULT_REQUEST_TIMEZONE,
  getRequestScheduleStatus,
  normalizeRequestSchedule,
  validateRequestSchedule
} = require('./request-schedule');
const {
  DAILY_REQUEST_LIMIT,
  DAILY_PRIORITY_CREDIT_LIMIT,
  getJakartaDay,
  getPriorityStatus
} = require('./priority-policy');
const {
  calculateMatchConfidence,
  generateSessionToken,
  isBlankPassword,
  normalizePassword,
  timingSafeStringEqual
} = require('./server-utils');
const {
  DEFAULT_FAIR_RANDOM_PROFILE,
  buildFairRandomSelectionWeights,
  getRequestFairRandomProfile,
  pickWeightedIndex
} = require('./fair-random');

const app = express();
const configuredPort = Number.parseInt(process.env.PORT || '4786', 10);
const PORT = Number.isInteger(configuredPort) && configuredPort > 0 ? configuredPort : 4786;
const APP_VERSION = '2.5.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML_PATH = path.join(PUBLIC_DIR, 'index.html');
const UI_ASSET_VERSION = crypto
  .createHash('sha256')
  .update(fs.readFileSync(path.join(PUBLIC_DIR, 'apps.js')))
  .digest('hex')
  .slice(0, 12);
const INDEX_HTML = fs
  .readFileSync(INDEX_HTML_PATH, 'utf8')
  .replaceAll('__UI_ASSET_VERSION__', UI_ASSET_VERSION);

// Konstanta
const QUEUE_LIMIT = 200;
const LEADER_DIVISION = 'leader';
const LEGACY_LEADER_DIVISION = 'leadear';
const DIVISIONS = ['office', 'operator', LEADER_DIVISION, 'QC', 'finishing'];
const MEMBER_PASSWORD_MIN_LENGTH = 8;
const USERNAME_PATTERN = /^[a-z0-9_.-]{3,32}$/;
const MAX_REQUESTS_PER_ARTIST = 3;
const SUPER_ADMIN_DB_PASSWORD = process.env.SUPER_ADMIN_PASSWORD || null;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || null;
const BOOTSTRAP_TOKEN = process.env.BOOTSTRAP_TOKEN || null;
const SESSION_DURATION = 8 * 60 * 60 * 1000; // 8 jam
const SESSION_REFRESH_THRESHOLD = 60 * 60 * 1000; // 1 jam (sliding expiration)
const MAX_HISTORY_LIMIT = 100;
const FAIR_RANDOM_POOL_SIZE = 20;
const REQUEST_SCHEDULE_KEY = 'request-schedule';
const REQUEST_TIMEZONE = process.env.REQUEST_TIMEZONE || DEFAULT_REQUEST_TIMEZONE;
const DEFAULT_UNKNOWN_TITLE = 'Tidak ada lagu';
const DEFAULT_UNKNOWN_LABEL = 'Tidak diketahui';
const DEFAULT_UNKNOWN = 'unknown';
const DEFAULT_UNKNOWN_ARTIST = 'Unknown Artist';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
const GEMINI_TIMEOUT_MS = Number.parseInt(process.env.GEMINI_TIMEOUT_MS || '15000', 10);
const sessions = new Map();
const memberAuthTails = new Map();
const memberRequestUsage = new Map();
const memberPriorityUsage = new Map();
let queueMutationTail = Promise.resolve();
let lastUpdateSignature = null;
let lastUpdateAt = 0;

// Pastikan direktori data ada
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Inisialisasi Sequelize
const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: path.join(dataDir, 'database.sqlite'),
  logging: false
});

// Model Request (antrian)
const Request = sequelize.define('Request', {
  id: { type: DataTypes.STRING, primaryKey: true },
  query: { type: DataTypes.STRING, allowNull: false },
  time: { type: DataTypes.INTEGER, allowNull: false },
  status: { type: DataTypes.STRING, defaultValue: 'pending' },
  addedBy: { type: DataTypes.STRING },
  title: { type: DataTypes.STRING },
  artist: { type: DataTypes.STRING },
  userAgent: { type: DataTypes.STRING },
  originalQuery: { type: DataTypes.STRING },
  isPriority: { type: DataTypes.BOOLEAN, defaultValue: false },
  addedByAdmin: { type: DataTypes.BOOLEAN, defaultValue: false },
  requester: { type: DataTypes.JSON },
  fairRandomCategory: { type: DataTypes.STRING, allowNull: false, defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.category },
  fairRandomWeight: { type: DataTypes.INTEGER, allowNull: false, defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.weight },
  fairRandomSource: { type: DataTypes.STRING, allowNull: false, defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.source },
  queueOrder: { type: DataTypes.INTEGER, allowNull: false }
});

// Model History (riwayat)
const History = sequelize.define('History', {
  id: { type: DataTypes.STRING, primaryKey: true },
  song: { type: DataTypes.JSON, allowNull: false },
  request: { type: DataTypes.JSON },
  timestamp: { type: DataTypes.INTEGER, allowNull: false },
  duration: { type: DataTypes.INTEGER, allowNull: false }
});

// Model AppState (state global)
const AppState = sequelize.define('AppState', {
  key: { type: DataTypes.STRING, primaryKey: true },
  activeRequest: { type: DataTypes.JSON },
  requestLockUntil: { type: DataTypes.INTEGER },
  currentSong: { type: DataTypes.JSON },
  stats: { type: DataTypes.JSON },
  requestStartTime: { type: DataTypes.INTEGER },
  originalLockDuration: { type: DataTypes.INTEGER }
});

const AdminCredential = sequelize.define('AdminCredential', {
  role: { type: DataTypes.STRING, primaryKey: true },
  password: { type: DataTypes.STRING, allowNull: false },
  updatedAtMs: { type: DataTypes.INTEGER, allowNull: false }
});

const Member = sequelize.define('Member', {
  username: { type: DataTypes.STRING, primaryKey: true },
  name: { type: DataTypes.STRING, allowNull: false },
  division: { type: DataTypes.STRING, allowNull: false },
  password: { type: DataTypes.STRING, allowNull: false }
});

const MemberPriorityCredit = sequelize.define('MemberPriorityCredit', {
  username: { type: DataTypes.STRING, primaryKey: true },
  day: { type: DataTypes.STRING, allowNull: false },
  used: { type: DataTypes.INTEGER, allowNull: false }
});

const MemberRequestUsage = sequelize.define('MemberRequestUsage', {
  username: { type: DataTypes.STRING, primaryKey: true },
  day: { type: DataTypes.STRING, allowNull: false },
  used: { type: DataTypes.INTEGER, allowNull: false }
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  if (req.headers['x-admin-token'] || req.path.startsWith('/auth/') || req.path === '/admin/login') {
    res.set('Cache-Control', 'private, no-store');
  }
  next();
});
app.get(['/', '/index.html'], (req, res) => {
  res.set({
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Expires: '0',
    Pragma: 'no-cache'
  });
  res.type('html').send(INDEX_HTML);
});
app.use(express.static(PUBLIC_DIR, {
  index: false,
  setHeaders(res, filePath) {
    if (filePath === path.join(PUBLIC_DIR, 'apps.js')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Middleware admin dengan sliding expiration
function validateSession(sessionToken) {
  if (!sessionToken) {
    return { ok: false, reason: 'unauthorized' };
  }

  const session = sessions.get(sessionToken);
  if (!session) {
    return { ok: false, reason: 'unauthorized' };
  }

  if (Date.now() > session.expires) {
    sessions.delete(sessionToken);
    return { ok: false, reason: 'expired' };
  }

  const remaining = session.expires - Date.now();
  if (remaining < SESSION_REFRESH_THRESHOLD) {
    session.expires = Date.now() + SESSION_DURATION;
  }

  return { ok: true, session };
}

function validateSuperAdminSession(sessionToken) {
  const validation = validateSession(sessionToken);
  if (!validation.ok || validation.session.role === 'super') return validation;
  return { ok: false, reason: 'unauthorized' };
}

function startSession(res, role, account = null) {
  const token = generateSessionToken();
  const expires = Date.now() + SESSION_DURATION;
  sessions.set(token, { role, account, expires });
  return res.json({ success: true, token, role, account, expiresIn: SESSION_DURATION, expiresAt: expires });
}

function getViewer(req) {
  return validateSession(req.headers['x-admin-token']).session;
}

async function requireRequester(req, res, next) {
  const password = req.headers['x-admin-password'];
  const validation = password ? await validateSuperAdminPassword(password) : validateSession(req.headers['x-admin-token']);
  if (!validation.ok) {
    return sendError(res, 401, 'LOGIN_REQUIRED', 'Masuk untuk melanjutkan');
  }
  req.requestSession = validation.session;
  next();
}

async function validateSuperAdminPassword(password) {
  const normalizedPassword = normalizePassword(password);
  if (isBlankPassword(normalizedPassword)) {
    return { ok: false, reason: 'unauthorized' };
  }

  const credential = await getSuperAdminCredential();
  if (!await verifySuperAdminCredential(credential, normalizedPassword)) {
    return { ok: false, reason: 'unauthorized' };
  }

  return {
    ok: true,
    session: {
      role: 'super',
      authMethod: 'password'
    }
  };
}

function sendAdminDenied(res) {
  return sendError(
    res,
    403,
    'ADMIN_REQUIRED',
    'Akses ditolak. Hanya Super Admin yang bisa melakukan aksi ini.',
    { requiresAdmin: true }
  );
}

function sendAdminExpired(res) {
  return sendError(
    res,
    403,
    'ADMIN_SESSION_EXPIRED',
    'Session admin telah kadaluarsa. Silakan login kembali.',
    { sessionExpired: true }
  );
}

async function requireBridgeClient(req, res, next) {
  const bridgeTokenHeader = normalizePassword(req.headers['x-bridge-token']);
  if (!isBlankPassword(BRIDGE_TOKEN) && !isBlankPassword(bridgeTokenHeader) && timingSafeStringEqual(bridgeTokenHeader, BRIDGE_TOKEN)) {
    req.bridgeAuthMethod = 'bridge-token';
    return next();
  }

  const passwordHeader = req.headers['x-admin-password'];
  const tokenHeader = req.headers['x-admin-token'];
  const validation = passwordHeader
    ? await validateSuperAdminPassword(passwordHeader)
    : validateSuperAdminSession(tokenHeader);

  if (!validation.ok) {
    return validation.reason === 'expired'
      ? sendAdminExpired(res)
      : sendError(
          res,
          403,
          'BRIDGE_AUTH_REQUIRED',
          'Akses ditolak. Bridge memerlukan token bridge atau kredensial Super Admin.',
          { requiresBridgeAuth: true }
        );
  }

  req.adminRole = validation.session.role;
  req.adminAuthMethod = validation.session.authMethod || 'session';
  req.bridgeAuthMethod = req.adminAuthMethod;
  return next();
}

function clearSessions(matches) {
  let clearedCount = 0;
  for (const [token, session] of sessions.entries()) {
    if (matches(session)) {
      sessions.delete(token);
      clearedCount++;
    }
  }
  return clearedCount;
}

async function requireSuperAdmin(req, res, next) {
  const passwordHeader = req.headers['x-admin-password'];
  const tokenHeader = req.headers['x-admin-token'];
  const validation = passwordHeader
    ? await validateSuperAdminPassword(passwordHeader)
    : validateSuperAdminSession(tokenHeader);

  if (!validation.ok) {
    return validation.reason === 'expired' ? sendAdminExpired(res) : sendAdminDenied(res);
  }

  req.adminRole = validation.session.role;
  req.adminAuthMethod = validation.session.authMethod || 'session';
  next();
}

// State aplikasi
let state = {
  currentSong: {
    title: DEFAULT_UNKNOWN_TITLE,
    artist: DEFAULT_UNKNOWN_LABEL,
    duration: 180000,
    timestamp: Date.now(),
    confidence: 0,
    isPlaying: false
  },
  activeRequest: null,
  requestLockUntil: 0,
  requestQueue: [],
  waitingRequests: [],
  history: [],
  stats: {
    totalRequests: 0,
    totalSongsPlayed: 0,
    totalPlayTime: 0
  },
  randomQueueEnabled: false,
  requestSchedule: DEFAULT_REQUEST_SCHEDULE,
  songEndTimeout: null,
  requestStartTime: 0,
  originalLockDuration: 0
};

// Fungsi pendukung
function formatDuration(ms) {
  if (!ms) return '0:00';
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
}

function formatWaitTime(seconds) {
  if (!seconds || seconds <= 0) return 'Segera';
  if (seconds < 60) return `${seconds} detik`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours} jam ${remainingMinutes} menit`;
}

function normalizeInput(value) {
  if (typeof value !== 'string') return '';
  return sanitizeInput(value);
}

function isBlank(value) {
  return normalizeInput(value).length === 0;
}

function generateId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function parseSongQuery(query) {
  const normalized = normalizeInput(query);
  const spacedSeparatorIndex = normalized.lastIndexOf(' - ');
  if (spacedSeparatorIndex > 0) {
    return {
      title: normalized.slice(0, spacedSeparatorIndex).trim(),
      artist: normalized.slice(spacedSeparatorIndex + 3).trim()
    };
  }

  const parts = normalized.split('-').map(part => part.trim());
  return {
    title: parts[0] || '',
    artist: parts.slice(1).join('-') || ''
  };
}

function isStrictPositiveInteger(value) {
  return /^\d+$/.test(String(value));
}

function calculateConfidence(song) {
  let confidence = 50;
  if (song.duration >= 120000 && song.duration <= 300000) confidence += 30;
  if (song.title && song.title !== DEFAULT_UNKNOWN_LABEL) confidence += 10;
  if (song.artist && song.artist !== DEFAULT_UNKNOWN_LABEL) confidence += 10;
  return Math.min(confidence, 95);
}

function calculateLockDuration(songDuration) {
  return (songDuration || 180000) + 1000;
}

function clearSongEndTimeout() {
  if (state.songEndTimeout) {
    clearTimeout(state.songEndTimeout);
    state.songEndTimeout = null;
  }
}

function resetRequestLockState() {
  state.requestLockUntil = 0;
  state.requestStartTime = 0;
  state.originalLockDuration = 0;
}

function stopCurrentPlayback() {
  state.currentSong.isPlaying = false;
}

function isPlaceholderSong(song) {
  if (!song || typeof song !== 'object') return true;

  const title = normalizeInput(song.title).toLowerCase();
  const artist = normalizeInput(song.artist).toLowerCase();

  return title === DEFAULT_UNKNOWN_TITLE.toLowerCase() && artist === DEFAULT_UNKNOWN_LABEL.toLowerCase();
}

function finalizeActiveRequest(status, extraFields = {}) {
  if (!state.activeRequest) return null;

  const finalizedRequest = {
    ...state.activeRequest,
    status,
    ...extraFields
  };

  state.activeRequest.status = status;
  Object.assign(state.activeRequest, extraFields);
  state.activeRequest = null;

  return finalizedRequest;
}

async function finalizeAndArchiveActiveRequest(status, extraFields = {}) {
  if (!state.activeRequest) return null;

  const songSnapshot = { ...state.currentSong };
  const finalizedRequest = finalizeActiveRequest(status, extraFields);
  await addToHistory(songSnapshot, finalizedRequest);

  return finalizedRequest;
}

async function releasePlaybackAndFinalizeRequest(status, extraFields = {}) {
  clearSongEndTimeout();
  resetRequestLockState();
  stopCurrentPlayback();
  await finalizeAndArchiveActiveRequest(status, extraFields);
  await saveAppState();
}

function scheduleAutoUnlock(lockDuration) {
  clearSongEndTimeout();
  if (lockDuration > 0) {
    state.songEndTimeout = setTimeout(() => {
      const now = Date.now();
      if (state.requestLockUntil > 0 && now >= state.requestLockUntil) {
        console.log(`[LOCK] Auto-unlock triggered for song completion`);
        resetRequestLockState();
        stopCurrentPlayback();
        if (state.activeRequest) {
          finalizeAndArchiveActiveRequest('auto_completed', { autoCompletedAt: now })
            .then(() => saveAppState())
            .catch((error) => console.error('Error archiving auto-completed request:', error));
        } else {
          saveAppState().catch((error) => console.error('Error saving app state after auto-unlock:', error));
        }
      }
    }, lockDuration);
  }
}

function calculateWaitTime(position, currentRemainingSeconds = 0) {
  if (position <= 0) return 0;
  const queueIndex = position - 1;
  return calculateWaitTimeByQueueIndex(queueIndex, currentRemainingSeconds);
}

function buildDurationLookupFromHistory() {
  const durationsByQuery = new Map();
  const durationsByFingerprint = new Map();

  for (const item of state.history) {
    if (!item?.request?.query) continue;

    const duration = normalizeDurationMs(item.song?.duration || item.duration, 0);
    if (duration <= 0) continue;

    const normalizedQuery = normalizeComparisonText(item.request.query);
    if (normalizedQuery) {
      const queryBucket = durationsByQuery.get(normalizedQuery) || [];
      if (queryBucket.length < 10) queryBucket.push(duration);
      durationsByQuery.set(normalizedQuery, queryBucket);
    }

    const fingerprint = buildSongFingerprintFromQuery(item.request.query);
    if (fingerprint) {
      const fingerprintBucket = durationsByFingerprint.get(fingerprint) || [];
      if (fingerprintBucket.length < 10) fingerprintBucket.push(duration);
      durationsByFingerprint.set(fingerprint, fingerprintBucket);
    }
  }

  return { durationsByQuery, durationsByFingerprint };
}

function getAverageDurationFromBucket(bucket) {
  if (!Array.isArray(bucket) || bucket.length === 0) return 0;
  const average = bucket.reduce((sum, value) => sum + value, 0) / bucket.length;
  return normalizeDurationMs(average, 0);
}

function estimateRequestDurationMs(request, durationLookup = null) {
  if (!request || typeof request !== 'object') return 180000;

  const directDuration = Number(request.duration || request.estimatedDuration || 0);
  if (Number.isFinite(directDuration) && directDuration > 0) {
    return normalizeDurationMs(directDuration, 180000);
  }

  const normalizedQuery = normalizeComparisonText(request.query || '');
  const fingerprint = buildSongFingerprintFromQuery(request.query || '');
  if (durationLookup) {
    const byQuery = getAverageDurationFromBucket(durationLookup.durationsByQuery.get(normalizedQuery));
    if (byQuery > 0) return normalizeDurationMs(byQuery, 180000);

    const byFingerprint = getAverageDurationFromBucket(durationLookup.durationsByFingerprint.get(fingerprint));
    if (byFingerprint > 0) return normalizeDurationMs(byFingerprint, 180000);
  }

  return normalizeDurationMs(state.currentSong?.duration, 180000);
}

function calculateWaitTimeByQueueIndex(queueIndex, currentRemainingSeconds = 0) {
  if (queueIndex < 0) return 0;

  const currentRemainingMs = Math.max(0, Number(currentRemainingSeconds) || 0) * 1000;
  const waitMsBeforeThisRequest = state.requestQueue
    .slice(0, queueIndex)
    .reduce((total, request) => total + estimateRequestDurationMs(request), 0);

  return Math.round((currentRemainingMs + waitMsBeforeThisRequest) / 60000);
}

function buildQueueWithEstimatedWait(currentRemainingSeconds = 0) {
  const durationLookup = buildDurationLookupFromHistory();
  const currentRemainingMs = Math.max(0, Number(currentRemainingSeconds) || 0) * 1000;
  let accumulatedWaitMs = currentRemainingMs;

  return state.requestQueue.map((req, index) => {
    const estimatedDurationMs = estimateRequestDurationMs(req, durationLookup);
    const estimatedWait = Math.round(accumulatedWaitMs / 60000);
    accumulatedWaitMs += estimatedDurationMs;

    return {
      ...req,
      position: index + 1,
      estimatedDurationMs,
      estimatedWait,
      estimatedWaitFormatted: formatWaitTime(estimatedWait * 60)
    };
  });
}

function sanitizeInput(text) {
  if (!text) return '';
  return text.trim().replace(/\s+/g, ' ').replace(/[<>{}]/g, '');
}

function normalizeComparisonText(value) {
  return sanitizeInput(value).toLowerCase();
}

function normalizeSongToken(value) {
  return normalizeComparisonText(value)
    .replace(/\b(feat\.?|ft\.?|official|lyrics?|lirik|video|audio|remix|cover|live|version)\b/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeArtistToken(value) {
  return normalizeSongToken(value)
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeArtistName(value) {
  const normalized = normalizeArtistToken(value);
  if (!normalized) return [];
  const noiseWords = new Set(['the']);
  return normalized
    .split(' ')
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !noiseWords.has(token));
}

function levenshteinDistance(a, b) {
  const s = a || '';
  const t = b || '';
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;

  const matrix = Array.from({ length: s.length + 1 }, () => Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= t.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }

  return matrix[s.length][t.length];
}

function areLikelySameArtist(artistA, artistB) {
  const normalizedA = normalizeArtistToken(artistA);
  const normalizedB = normalizeArtistToken(artistB);
  if (!normalizedA || !normalizedB) return false;
  if (normalizedA === normalizedB) return true;

  const tokensA = tokenizeArtistName(artistA);
  const tokensB = tokenizeArtistName(artistB);
  if (tokensA.length > 0 && tokensB.length > 0) {
    const setA = new Set(tokensA);
    const setB = new Set(tokensB);
    const sharedTokens = [...setA].filter((token) => setB.has(token));

    if (sharedTokens.length > 0) {
      const smallerCount = Math.min(setA.size, setB.size);
      const largerCount = Math.max(setA.size, setB.size);
      const coverageSmaller = sharedTokens.length / smallerCount;
      const coverageLarger = sharedTokens.length / largerCount;

      // "jungkook" <-> "jeon jungkook": smaller=1, larger=2, coverageLarger=0.5
      if (smallerCount === 1) {
        return coverageLarger >= 0.5;
      }

      // Untuk nama multi-kata, butuh overlap kuat.
      if (coverageSmaller >= 1 || (coverageSmaller >= 0.67 && coverageLarger >= 0.5)) {
        return true;
      }
    }
  }

  // Contoh typo kecil: "tulus" vs "tuluss"
  const distance = levenshteinDistance(normalizedA, normalizedB);
  const maxLen = Math.max(normalizedA.length, normalizedB.length);
  const allowedDistance = maxLen <= 6 ? 1 : 2;
  return distance <= allowedDistance;
}

function buildSongFingerprintFromQuery(query) {
  const parsed = parseSongQuery(query);
  const titleToken = normalizeSongToken(parsed.title);
  const artistToken = normalizeSongToken(parsed.artist);
  if (!titleToken || !artistToken) return null;
  return `${titleToken}::${artistToken}`;
}

function isLikelySameSongQuery(queryA, queryB) {
  const normalizedA = normalizeComparisonText(queryA);
  const normalizedB = normalizeComparisonText(queryB);
  if (!normalizedA || !normalizedB) return false;

  // Tetap blokir identik persis (case-insensitive) seperti perilaku lama.
  if (normalizedA === normalizedB) return true;

  // Fuzzy duplicate hanya dipakai saat kedua sisi punya title + artist yang jelas.
  const fingerprintA = buildSongFingerprintFromQuery(queryA);
  const fingerprintB = buildSongFingerprintFromQuery(queryB);
  if (!fingerprintA || !fingerprintB) return false;

  return fingerprintA === fingerprintB;
}

function looksLikeArtistName(value) {
  const cleaned = sanitizeInput(value);
  if (!cleaned || cleaned.length > 60) return false;
  if (/[0-9()[\]{}]/.test(cleaned)) return false;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  return words.every(word => /^[a-zA-Z][a-zA-Z'.-]*$/.test(word));
}

function looksLikeSongTitle(value) {
  const cleaned = sanitizeInput(value);
  if (!cleaned) return false;
  if (/[0-9()[\]{}]/.test(cleaned)) return true;
  if (/-/.test(cleaned)) return true;
  if (/\b(feat\.?|ft\.?|official|lyrics?|lirik|remix|cover|live|version|ost|soundtrack|video)\b/i.test(cleaned)) return true;
  const words = cleaned.split(' ').filter(Boolean);
  return words.length >= 3;
}

function hasStrongSongTitleSignals(value) {
  const cleaned = sanitizeInput(value);
  if (!cleaned) return false;

  if (/[0-9()[\]{}]/.test(cleaned)) return true;
  if (/-/.test(cleaned)) return true;
  if (/\b(feat\.?|ft\.?|official|lyrics?|lirik|remix|cover|live|version|ost|soundtrack|video)\b/i.test(cleaned)) return true;
  if (/\b(a|an|the|and|or|but|of|in|on|at|to|for|with|without|from|aku|kamu|dia|kami|kita|mereka|yang|dan|dengan|untuk|pada|dalam|my|your|you|me|we|they|our|their|love)\b/i.test(cleaned)) return true;

  const words = cleaned.split(' ').filter(Boolean);
  return words.length >= 4;
}

function detectSwappedTitleArtist(queryWithOfficial) {
  const parsed = parseSongQuery(queryWithOfficial);
  const title = sanitizeInput(parsed.title);
  const artist = sanitizeInput(parsed.artist);

  if (!title || !artist) {
    return { isSwapped: false };
  }

  const titleLooksLikeArtist = looksLikeArtistName(title) || looksLikePersonFullName(title);
  const artistLooksLikeTitle = looksLikeSongTitle(artist) || hasStrongSongTitleSignals(artist);

  if (titleLooksLikeArtist && artistLooksLikeTitle) {
    return {
      isSwapped: true,
      suggestedQuery: `${artist} - ${title}`
    };
  }

  return { isSwapped: false };
}

function looksLikePersonFullName(value) {
  const cleaned = sanitizeInput(value);
  if (!cleaned) return false;
  if (/[0-9()[\]{}]/.test(cleaned)) return false;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  const nonNameWords = new Set([
    'dan', 'yang', 'di', 'ke', 'untuk', 'dengan',
    'and', 'the', 'of', 'in', 'on', 'to', 'for'
  ]);
  return words.every((word) => {
    const lower = word.toLowerCase();
    if (nonNameWords.has(lower)) return false;
    return /^[a-zA-Z][a-zA-Z'.-]*$/.test(word);
  });
}

function isLikelySingleWordSongTitle(value) {
  const cleaned = sanitizeInput(value);
  if (!cleaned || cleaned.includes(' ')) return false;
  if (cleaned.length < 3 || cleaned.length > 40) return false;
  return /^[a-zA-Z0-9'.-]+$/.test(cleaned);
}

function classifyQueueRequestError(error = '') {
  if (error.includes('tertukar')) {
    return { status: 400, code: 'TITLE_ARTIST_SWAPPED' };
  }
  if (error.includes('penuh')) {
    return { status: 429, code: 'QUEUE_FULL' };
  }
  if (error.includes('baru saja diputar')) {
    return { status: 429, code: 'SONG_COOLDOWN_ACTIVE' };
  }
  if (error.includes('Maksimal') && error.includes('artis')) {
    return { status: 429, code: 'ARTIST_QUEUE_LIMIT_REACHED' };
  }
  if (error.includes('sudah ada')) {
    return { status: 409, code: 'DUPLICATE_QUEUE_REQUEST' };
  }
  if (error.includes('sedang diputar')) {
    return { status: 409, code: 'SONG_ALREADY_PLAYING' };
  }
  return { status: 400, code: 'INVALID_REQUEST' };
}

function sendQueueRequestFailure(res, result) {
  const classifiedError = classifyQueueRequestError(result.error);
  const status = result.status || classifiedError.status;
  const code = result.code || classifiedError.code;
  return sendError(res, status, code, result.error, {
    details: result.details || null,
    queueLimit: result.queueLimit,
    cooldown: result.cooldown,
    artist: result.artist,
    limit: result.limit,
    priorityCount: result.priorityCount,
    requestSchedule: result.requestSchedule
  });
}

function validatePasswordPolicy(password, label, minLength = 4) {
  if (isBlankPassword(password)) {
    return { ok: false, status: 400, code: 'PASSWORD_REQUIRED', message: `Password ${label} diperlukan` };
  }
  if (password.length < minLength) {
    return { ok: false, status: 400, code: 'PASSWORD_TOO_SHORT', message: `Password ${label} minimal ${minLength} karakter` };
  }
  if (password.length > 100) {
    return { ok: false, status: 400, code: 'PASSWORD_TOO_LONG', message: `Password ${label} maksimal 100 karakter` };
  }
  return { ok: true };
}

function parseNonNegativeInt(value, fallback = 0) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0) return fallback;
  return parsed;
}

function normalizeDurationMs(value, fallback = 180000) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(10000, Math.min(parsed, 3600000));
}

function normalizeSongField(value, fallback) {
  const normalized = normalizeInput(value);
  if (!normalized) return fallback;
  return normalized.slice(0, 200);
}

function normalizeOptionalUrl(value) {
  const normalized = normalizeInput(value);
  if (!normalized) return null;
  return normalized.slice(0, 1000);
}

function buildUpdateSignature(payload) {
  const title = normalizeSongField(payload?.title, DEFAULT_UNKNOWN_LABEL).toLowerCase();
  const artist = normalizeSongField(payload?.artist, DEFAULT_UNKNOWN_LABEL).toLowerCase();
  const duration = normalizeDurationMs(payload?.duration, 180000);
  const isNewSong = normalizeBoolean(payload?.isNewSong) ? '1' : '0';
  const url = normalizeOptionalUrl(payload?.url) || '';
  return [title, artist, duration, isNewSong, url].join('|');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function isHashedPassword(value) {
  return typeof value === 'string' && value.startsWith('scrypt$');
}

function verifyPassword(password, storedPassword) {
  if (isBlankPassword(password) || isBlankPassword(storedPassword)) return false;
  if (!isHashedPassword(storedPassword)) {
    return timingSafeStringEqual(password, storedPassword);
  }

  const [, salt, storedHash] = storedPassword.split('$');
  if (!salt || !storedHash) return false;

  const candidateHash = crypto.scryptSync(password, salt, 64);
  const storedHashBuffer = Buffer.from(storedHash, 'hex');
  if (storedHashBuffer.length !== candidateHash.length) return false;
  return crypto.timingSafeEqual(candidateHash, storedHashBuffer);
}

async function getSuperAdminCredential() {
  const credential = await AdminCredential.findByPk('super');
  return credential && !isBlankPassword(credential.password) ? credential : null;
}

async function upsertSuperAdminCredential(password) {
  const normalizedPassword = normalizePassword(password);
  return AdminCredential.upsert({
    role: 'super',
    password: hashPassword(normalizedPassword),
    updatedAtMs: Date.now()
  });
}

async function verifySuperAdminCredential(credential, password) {
  if (!credential || !verifyPassword(password, credential.password)) return false;

  if (!isHashedPassword(credential.password)) {
    await upsertSuperAdminCredential(password);
    console.log('[AUTH] Upgraded Super Admin password storage to scrypt hash');
  }

  return true;
}

async function seedEnvSuperAdminCredential() {
  if (isBlankPassword(SUPER_ADMIN_DB_PASSWORD) || await getSuperAdminCredential()) return;
  await upsertSuperAdminCredential(SUPER_ADMIN_DB_PASSWORD);
  console.log('[AUTH] Super Admin credential seeded from environment');
}

async function ensureRequestColumns() {
  const queryInterface = sequelize.getQueryInterface();
  const tableName = Request.getTableName();
  const existingColumns = await queryInterface.describeTable(tableName);
  const requiredColumns = {
    fairRandomCategory: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.category
    },
    fairRandomWeight: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.weight
    },
    fairRandomSource: {
      type: DataTypes.STRING,
      allowNull: false,
      defaultValue: DEFAULT_FAIR_RANDOM_PROFILE.source
    },
    requester: { type: DataTypes.JSON }
  };

  for (const [columnName, definition] of Object.entries(requiredColumns)) {
    if (!existingColumns[columnName]) {
      await queryInterface.addColumn(tableName, columnName, definition);
    }
  }
}

async function migrateLeaderDivision() {
  await sequelize.transaction(async (transaction) => {
    await Member.update({ division: LEADER_DIVISION }, {
      where: { division: LEGACY_LEADER_DIVISION },
      silent: true,
      transaction
    });

    const snapshots = [
      [Request, 'requester', '$.division'],
      [AppState, 'activeRequest', '$.requester.division'],
      [History, 'request', '$.requester.division']
    ];
    for (const [model, attribute, jsonPath] of snapshots) {
      const column = sequelize.col(attribute);
      await model.update({ [attribute]: sequelize.fn('json_set', column, jsonPath, LEADER_DIVISION) }, {
        where: sequelize.where(sequelize.fn('json_extract', column, jsonPath), LEGACY_LEADER_DIVISION),
        silent: true,
        transaction
      });
    }
  });
}

function normalizeBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  if (typeof value === 'number') return value === 1;
  return false;
}

function getLockRemainingMs(now = Date.now()) {
  return Math.max(0, state.requestLockUntil - now);
}

function getLockState(now = Date.now()) {
  return {
    isLocked: now < state.requestLockUntil,
    lockRemaining: getLockRemainingMs(now)
  };
}

function getQueueMeta() {
  const remainingSlots = Math.max(0, QUEUE_LIMIT - state.requestQueue.length);
  return {
    queueLimit: QUEUE_LIMIT,
    remainingSlots,
    queueFull: state.requestQueue.length >= QUEUE_LIMIT
  };
}

function getQueueWithPosition() {
  return state.requestQueue.map((req, index) => ({ ...req, position: index + 1 }));
}

function extractRandomQueueEnabled(statsPayload) {
  if (!statsPayload || typeof statsPayload !== 'object') return false;
  return normalizeBoolean(statsPayload._queueSettings?.randomQueueEnabled);
}

function sanitizeStats(statsPayload) {
  const safeStats = statsPayload && typeof statsPayload === 'object' ? { ...statsPayload } : {};
  delete safeStats._queueSettings;
  return {
    totalRequests: Number.isFinite(Number(safeStats.totalRequests)) ? Number(safeStats.totalRequests) : 0,
    totalSongsPlayed: Number.isFinite(Number(safeStats.totalSongsPlayed)) ? Number(safeStats.totalSongsPlayed) : 0,
    totalPlayTime: Number.isFinite(Number(safeStats.totalPlayTime)) ? Number(safeStats.totalPlayTime) : 0
  };
}

function buildPersistedStats() {
  return {
    ...state.stats,
    _queueSettings: {
      randomQueueEnabled: state.randomQueueEnabled
    }
  };
}

function resetSystemStatsMetrics() {
  state.stats.totalSongsPlayed = 0;
  state.stats.totalPlayTime = 0;
}

function getRandomQueueMeta() {
  return {
    enabled: state.randomQueueEnabled,
    mode: state.randomQueueEnabled ? 'fair-random' : 'fifo',
    poolSize: FAIR_RANDOM_POOL_SIZE,
    description: state.randomQueueEnabled
      ? 'Bobot Gemini: Dangdut > Indonesia > Barat > K-pop.'
      : 'Antrean diputar sesuai urutan.',
    shortLabel: state.randomQueueEnabled ? 'Fair Random' : 'FIFO'
  };
}

function getPublicRequestSchedule(now = Date.now()) {
  return getRequestScheduleStatus(state.requestSchedule, { now: new Date(now), timeZone: REQUEST_TIMEZONE });
}

function getRequestScheduleFailure(session, now) {
  if (session.role !== 'member' || !state.requestSchedule.enabled) return null;
  const requestSchedule = getPublicRequestSchedule(now);
  if (requestSchedule.isOpen) return null;

  const { startTime, endTime, timeZone } = requestSchedule;
  const zone = timeZone === DEFAULT_REQUEST_TIMEZONE ? 'WIB' : timeZone;
  return {
    success: false,
    status: 403,
    code: 'REQUEST_SCHEDULE_CLOSED',
    error: `Request lagu dibuka pukul ${startTime} sampai ${endTime} ${zone}.`,
    requestSchedule
  };
}

function withQueueMutation(work) {
  const result = queueMutationTail.then(work);
  queueMutationTail = result.catch(() => {});
  return result;
}

function serializeQueueMutation(handler) {
  return (req, res) => withQueueMutation(() => handler(req, res));
}

function getDailyAllowance(usage, day, limit) {
  const used = usage?.day === day ? usage.used : 0;
  return { remaining: Math.max(0, limit - used), limit };
}

function checkPriority(session, day = getJakartaDay()) {
  if (session.role === 'super') return {};

  const { allowed, priorityCount, limit } = getPriorityStatus(state.requestQueue);
  if (!allowed) {
    return {
      success: false,
      status: 409,
      code: 'GLOBAL_PRIORITY_LIMIT_REACHED',
      error: `Slot prioritas penuh. Maksimal ${limit} lagu prioritas di antrean.`,
      priorityCount,
      limit
    };
  }

  const username = session.account?.username;
  if (!username) return {};
  const { remaining } = getDailyAllowance(memberPriorityUsage.get(username), day, DAILY_PRIORITY_CREDIT_LIMIT);
  if (remaining <= 0) {
    return {
      success: false,
      status: 429,
      code: 'PRIORITY_CREDIT_EXHAUSTED',
      error: 'Kredit prioritas akun habis. Jatah diisi ulang pukul 00.00 WIB.',
      limit: DAILY_PRIORITY_CREDIT_LIMIT
    };
  }
  return { credit: { username, day, used: DAILY_PRIORITY_CREDIT_LIMIT - remaining + 1 } };
}

function isRequestOwner(request, session) {
  return Boolean(session?.account && request.requester?.username === session.account.username);
}

function artistQueueIsFull(queue, artist) {
  return queue.filter((request) => {
    const queuedArtist = request.artist || parseSongQuery(request.query).artist;
    return areLikelySameArtist(queuedArtist, artist);
  }).length >= MAX_REQUESTS_PER_ARTIST;
}

function insertQueuedRequest(queue, request, position) {
  const index = position === 'first' ? 0
    : request.isPriority ? queue.findLastIndex((item) => item.isPriority) + 1
    : queue.length;
  queue.splice(index, 0, request);
  return index + 1;
}

function fillQueueFromWaiting(queue, waitingRequests = state.waitingRequests) {
  const seenAccounts = new Set(queue.map((request) => request.requester?.username));
  return waitingRequests.filter((request) => {
    const username = request.requester.username;
    if (queue.length >= QUEUE_LIMIT || seenAccounts.has(username)) return true;

    // Keep each account's later requests behind its oldest waiting song.
    seenAccounts.add(username);
    if (artistQueueIsFull(queue, request.artist)) return true;
    if (request.isPriority && !getPriorityStatus(queue).allowed) return true;

    insertQueuedRequest(queue, { ...request, status: 'pending' });
    return false;
  });
}

function serializeRequest(request, viewer, { showRequester = false } = {}) {
  if (!request) return null;
  const { requester, ...fields } = request;
  if (viewer?.role === 'super') {
    return { ...fields, requester: requester || null };
  }
  if (viewer?.account) {
    fields.isOwnRequest = isRequestOwner(request, viewer);
  }
  if (showRequester) {
    fields.requester = requester ? { name: requester.name, division: requester.division } : null;
  }
  return fields;
}

function pickNextQueueRequest(queue) {
  if (queue.length === 0) return null;

  const priorityIndex = queue.findIndex((request) => request.isPriority);
  if (priorityIndex !== -1) {
    return queue.splice(priorityIndex, 1)[0];
  }

  if (!state.randomQueueEnabled) {
    return queue.shift();
  }

  const weightedCandidates = queue
    .map((request, index) => ({ request, index }))
    .sort((left, right) => {
      if (left.request.time !== right.request.time) {
        return left.request.time - right.request.time;
      }
      return left.index - right.index;
    })
    .slice(0, FAIR_RANDOM_POOL_SIZE);

  const selectionWeights = buildFairRandomSelectionWeights(
    weightedCandidates.map((candidate) => candidate.request)
  );
  const selectedCandidateIndex = pickWeightedIndex(selectionWeights);
  const selectedQueueIndex = weightedCandidates[selectedCandidateIndex].index;
  return queue.splice(selectedQueueIndex, 1)[0];
}

function getCurrentLockProgress(now = Date.now()) {
  if (state.requestStartTime <= 0 || state.originalLockDuration <= 0) return 0;
  return Math.min(100, ((now - state.requestStartTime) / state.originalLockDuration) * 100);
}

function sendInternalError(res, context, error) {
  console.error(`Error in ${context}:`, error);
  return sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
}

function sendError(res, status, code, message, meta = null) {
  const payload = {
    success: false,
    error: {
      code,
      message
    }
  };
  if (meta && typeof meta === 'object') {
    const cleanedMeta = Object.fromEntries(
      Object.entries(meta).filter(([, value]) => value !== undefined && value !== null)
    );
    if (Object.keys(cleanedMeta).length > 0) {
      payload.error.meta = cleanedMeta;
    }
  }
  return res.status(status).json(payload);
}

function logQueueCount() {
  console.log(`[QUEUE] Total queue: ${state.requestQueue.length}/${QUEUE_LIMIT} requests`);
}

function validateSongRequest(query) {
  const errors = [];
  const trimmed = normalizeInput(query);
  if (!trimmed) errors.push('Query tidak boleh kosong');
  if (trimmed.length > 200) errors.push('Query terlalu panjang (maksimal 200 karakter)');
  if (/[<>{}]/.test(trimmed)) errors.push('Query mengandung karakter yang tidak diperbolehkan');
  
  const parsed = parseSongQuery(trimmed);
  if (!parsed.title || !parsed.artist) errors.push('Format harus: Judul Lagu - Nama Artis');
  if (parsed.title && parsed.title.length < 2) errors.push('Judul lagu minimal 2 karakter');
  if (parsed.artist && parsed.artist.length < 2) errors.push('Nama artis minimal 2 karakter');
  if (parsed.title && parsed.title.length > 100) errors.push('Judul lagu maksimal 100 karakter');
  if (parsed.artist && parsed.artist.length > 100) errors.push('Nama artis maksimal 100 karakter');
  if (parsed.title && /^\d+$/.test(parsed.title)) errors.push('Judul lagu tidak boleh hanya angka');
  const validCharsRegex = /^[^<>{}\u0000-\u001f]+$/u;
  if (parsed.title && !validCharsRegex.test(parsed.title)) errors.push('Judul lagu mengandung karakter tidak valid');
  if (parsed.artist && !validCharsRegex.test(parsed.artist)) errors.push('Nama artis mengandung karakter tidak valid');
  
  return {
    isValid: errors.length === 0,
    errors,
    title: parsed.title,
    artist: parsed.artist
  };
}

function addOfficialToTitle(query) {
  try {
    const parsed = parseSongQuery(query);
    if (!parsed.title || !parsed.artist) return query;

    let title = parsed.title;
    const artist = parsed.artist;
    title = title
      .replace(/\b(original\s+lirik|lyrics?|lirik)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!title) title = parsed.title;
    
    return `${title} - ${artist}`;
  } catch (error) {
    console.error('Error in addOfficialToTitle:', error);
    return query;
  }
}

// Fungsi untuk membuat objek request baru
function createRequestObject(query, ip, userAgent, isPriority = false, addedByAdmin = false, originalQuery = query, songFields = null, time = Date.now()) {
  const queryWithOfficial = addOfficialToTitle(query);
  const parsed = parseSongQuery(queryWithOfficial);
  const fairRandom = songFields?.fairRandom || DEFAULT_FAIR_RANDOM_PROFILE;
  return {
    id: generateId(),
    query: queryWithOfficial,
    time,
    status: 'pending',
    addedBy: ip || DEFAULT_UNKNOWN,
    title: songFields?.title || parsed.title || queryWithOfficial,
    artist: songFields?.artist || parsed.artist || DEFAULT_UNKNOWN_ARTIST,
    userAgent: userAgent || DEFAULT_UNKNOWN,
    originalQuery,
    isPriority,
    addedByAdmin,
    fairRandomCategory: fairRandom.category,
    fairRandomWeight: fairRandom.weight,
    fairRandomSource: fairRandom.source
  };
}

// Fungsi untuk menambahkan request ke antrian (dengan validasi dan pengecekan duplicate)
async function addRequestToQueue(query, { ip, userAgent, position, isPriority, songInput, session }) {
  const submittedQuery = normalizeInput(query);
  const parsedSubmittedQuery = parseSongQuery(submittedQuery);
  const submittedTitle = normalizeInput(songInput?.title) || parsedSubmittedQuery.title;
  const submittedArtist = normalizeInput(songInput?.artist) || parsedSubmittedQuery.artist;
  const inputQuery = submittedTitle && submittedArtist
    ? `${submittedTitle} - ${submittedArtist}`
    : submittedQuery;

  // Validasi
  const validation = validateSongRequest(inputQuery);
  if (!validation.isValid) {
    return { success: false, error: validation.errors[0], details: validation.errors };
  }

  const geminiStartedAt = Date.now();
  let geminiResult = await normalizeSongWithGemini({
    title: submittedTitle,
    artist: submittedArtist,
    apiKey: GEMINI_API_KEY,
    model: GEMINI_MODEL,
    timeoutMs: GEMINI_TIMEOUT_MS
  });
  const geminiElapsedMs = Date.now() - geminiStartedAt;
  if (GEMINI_API_KEY && !geminiResult.usedGemini) {
    console.warn(`[GEMINI] Normalization fallback after ${geminiElapsedMs}ms: ${geminiResult.reason}`);
  }
  let normalizedQuery = `${geminiResult.title} - ${geminiResult.artist}`;
  const normalizedValidation = validateSongRequest(normalizedQuery);
  if (!normalizedValidation.isValid) {
    normalizedQuery = inputQuery;
    geminiResult = {
      title: submittedTitle,
      artist: submittedArtist,
      usedGemini: false,
      changed: false,
      reason: 'Hasil Gemini tidak lolos validasi'
    };
  }

  const queryWithOfficial = addOfficialToTitle(normalizedQuery);
  const parsedQuery = parseSongQuery(queryWithOfficial);

  const swapCheck = detectSwappedTitleArtist(queryWithOfficial);
  const warnings = [];
  if (geminiResult.usedGemini && geminiResult.changed) {
    warnings.push({
      code: 'GEMINI_METADATA_NORMALIZED',
      message: `Gemini menormalkan metadata menjadi "${parsedQuery.title} - ${parsedQuery.artist}".`
    });
  }
  if (swapCheck.isSwapped && !geminiResult.changed) {
    warnings.push({
        code: 'POSSIBLE_TITLE_ARTIST_SWAPPED',
        message: 'Judul dan artis mungkin tertukar, tetapi request tetap ditambahkan.',
        suggestedQuery: swapCheck.suggestedQuery
    });
  }
  
  return withQueueMutation(async () => {
    const username = session.account?.username;
    const queueFull = state.requestQueue.length >= QUEUE_LIMIT;
    if (!username && queueFull) {
      return { success: false, error: `Antrian penuh (maksimal ${QUEUE_LIMIT} lagu).`, queueLimit: QUEUE_LIMIT };
    }

    const acceptedAt = Date.now();
    const scheduleFailure = getRequestScheduleFailure(session, acceptedAt);
    if (scheduleFailure) return scheduleFailure;
    const day = getJakartaDay(new Date(acceptedAt));
    const quota = username ? getDailyAllowance(memberRequestUsage.get(username), day, DAILY_REQUEST_LIMIT) : null;
    if (quota?.remaining === 0) {
      return {
        success: false,
        status: 429,
        code: 'DAILY_REQUEST_LIMIT_REACHED',
        error: `Jatah ${DAILY_REQUEST_LIMIT} lagu hari ini habis. Terisi kembali pukul 00.00 WIB.`,
        limit: DAILY_REQUEST_LIMIT
      };
    }
    // Cek duplikat di antrian
    const isDuplicate = [state.requestQueue, state.waitingRequests].some((queue) =>
      queue.some((request) => isLikelySameSongQuery(request.query, queryWithOfficial)));
    if (isDuplicate) {
      return { success: false, error: 'Lagu sudah ada atau sangat mirip dalam antrian' };
    }

    // Cek duplikat dengan lagu yang sedang diputar
    if (state.activeRequest) {
      if (isLikelySameSongQuery(state.activeRequest.query, queryWithOfficial)) {
        return { success: false, error: 'Lagu sedang diputar atau sangat mirip' };
      }
    }

    // Cek riwayat 10 menit terakhir
    const tenMinutesAgo = acceptedAt - (10 * 60 * 1000);
    const recentDuplicate = state.history.some((item) => {
      if (!item.request || item.timestamp <= tenMinutesAgo) return false;
      return isLikelySameSongQuery(item.request.query || '', queryWithOfficial);
    });
    if (recentDuplicate) {
      return { success: false, error: 'Lagu ini baru saja diputar. Tunggu 10 menit.', cooldown: '10 menit' };
    }

    const artistFull = artistQueueIsFull(state.requestQueue, parsedQuery.artist);
    if (!username && artistFull) {
      return {
        success: false,
        error: `Maksimal ${MAX_REQUESTS_PER_ARTIST} lagu untuk artis yang sama dalam antrian`,
        artist: parsedQuery.artist,
        limit: MAX_REQUESTS_PER_ARTIST
      };
    }

    const priority = isPriority ? checkPriority(session, day) : {};
    if (priority.error) return priority;

    const newRequest = createRequestObject(
      normalizedQuery,
      ip,
      userAgent,
      isPriority,
      session.role !== 'member',
      inputQuery,
      {
        title: parsedQuery.title,
        artist: parsedQuery.artist,
        fairRandom: geminiResult.fairRandom
      },
      acceptedAt
    );
    newRequest.requester = session.account || {
      name: session.role === 'super' ? 'Super Admin' : 'Admin'
    };

    const mustWait = username && (queueFull || artistFull ||
      state.requestQueue.some((request) => isRequestOwner(request, session)) ||
      state.waitingRequests.some((request) => isRequestOwner(request, session)));
    const nextQueue = [...state.requestQueue];
    const waitingRequests = [...state.waitingRequests];
    let queuePosition = null;
    if (mustWait) {
      newRequest.status = 'waiting';
      waitingRequests.push(newRequest);
    } else {
      queuePosition = insertQueuedRequest(nextQueue, newRequest, position);
    }
    const requestUsage = quota ? { username, day, used: quota.limit - quota.remaining + 1 } : null;
    await saveRequests(nextQueue, { waitingRequests, requestUsage, priorityCredit: priority.credit });

    const currentRemainingSeconds = Math.ceil(getLockRemainingMs() / 1000);

    return {
      success: true,
      request: newRequest,
      warnings,
      normalization: {
        enabled: Boolean(GEMINI_API_KEY),
        usedGemini: geminiResult.usedGemini,
        changed: geminiResult.changed,
        model: geminiResult.usedGemini ? GEMINI_MODEL : null,
        reason: geminiResult.reason,
        elapsedMs: geminiElapsedMs,
        fairRandom: geminiResult.fairRandom
      },
      queuePosition,
      estimatedWait: mustWait ? null : calculateWaitTime(queuePosition, currentRemainingSeconds),
      queueLimit: QUEUE_LIMIT,
      remainingSlots: QUEUE_LIMIT - state.requestQueue.length
    };
  });
}

async function handleSongRequestEnqueue(req, res, options = {}) {
  const {
    position = 'last',
    isPriority = false,
    successMessage = 'Request berhasil ditambahkan',
    logLabel = 'Request added',
    responseQueuePosition = null
  } = options;

  const { query, title, artist } = req.body || {};
  if (isBlank(query) && (isBlank(title) || isBlank(artist))) {
    return sendError(res, 400, 'QUERY_REQUIRED', 'Query tidak boleh kosong');
  }

  const session = req.requestSession || { role: req.adminRole };
  const result = await addRequestToQueue(query, {
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    position,
    isPriority,
    songInput: { title, artist },
    session
  });

  if (!result.success) {
    return sendQueueRequestFailure(res, result);
  }

  console.log(`[QUEUE] ${logLabel}: "${query}" -> "${result.request.query}"`);
  logQueueCount();

  return res.json({
    success: true,
    message: result.request.status === 'waiting' ? 'Lagu disimpan di Request Saya' : successMessage,
    request: serializeRequest(result.request, session),
    warnings: result.warnings || [],
    normalization: result.normalization,
    queuePosition: responseQueuePosition ?? result.queuePosition,
    estimatedWait: result.estimatedWait,
    queueLimit: result.queueLimit,
    remainingSlots: result.remainingSlots
  });
}

async function loadMemberRequestUsage() {
  const day = getJakartaDay();
  const saved = await MemberRequestUsage.findAll({ raw: true, where: { day } });
  for (const usage of saved) memberRequestUsage.set(usage.username, usage);

  // Seed accounts that have requests from today and no stored counter yet.
  const snapshots = [state.activeRequest, ...state.requestQueue, ...state.waitingRequests,
    ...state.history.map((item) => item.request)];
  const counts = new Map();
  const seen = new Set();
  for (const request of snapshots) {
    const username = request?.requester?.username;
    if (!username || memberRequestUsage.has(username) || !request.id || seen.has(request.id)) continue;
    if (!Number.isFinite(request.time) || getJakartaDay(new Date(request.time)) !== day) continue;
    seen.add(request.id);
    counts.set(username, (counts.get(username) || 0) + 1);
  }

  if (counts.size === 0) return;
  const seeded = Array.from(counts, ([username, used]) => ({ username, day, used }));
  await MemberRequestUsage.bulkCreate(seeded, { updateOnDuplicate: ['day', 'used', 'updatedAt'] });
  for (const usage of seeded) memberRequestUsage.set(usage.username, usage);
}

// Database
async function loadData() {
  try {
    await sequelize.sync();
    await ensureRequestColumns();
    await migrateLeaderDivision();
    await seedEnvSuperAdminCredential();
    const credits = await MemberPriorityCredit.findAll({ raw: true, where: { day: getJakartaDay() } });
    for (const { username, day, used } of credits) {
      memberPriorityUsage.set(username, { day, used });
    }

    // Load antrian
    const requests = await Request.findAll({ order: [['queueOrder', 'ASC']] });
    const queuedAccounts = new Set();
    let movedToWaiting = false;
    for (const r of requests) {
      const fairRandom = getRequestFairRandomProfile(r);
      const request = {
        id: r.id,
        query: r.query,
        time: r.time,
        status: r.status,
        addedBy: r.addedBy,
        title: r.title,
        artist: r.artist,
        userAgent: r.userAgent,
        originalQuery: r.originalQuery,
        isPriority: r.isPriority,
        addedByAdmin: r.addedByAdmin,
        requester: r.requester,
        fairRandomCategory: fairRandom.category,
        fairRandomWeight: fairRandom.weight,
        fairRandomSource: fairRandom.source
      };
      const username = request.requester?.username;
      if (request.status === 'waiting' || (username && queuedAccounts.has(username))) {
        if (request.status !== 'waiting') movedToWaiting = true;
        request.status = 'waiting';
        state.waitingRequests.push(request);
      } else {
        if (username) queuedAccounts.add(username);
        state.requestQueue.push(request);
      }
    }
    if (movedToWaiting) {
      const nextQueue = [...state.requestQueue];
      await saveRequests(nextQueue, { waitingRequests: fillQueueFromWaiting(nextQueue) });
    }

    // Load state global
    const appState = await AppState.findByPk('state');
    const savedSchedule = await AppState.findByPk(REQUEST_SCHEDULE_KEY);
    const legacySchedule = appState?.stats?._queueSettings?.requestSchedule;
    state.requestSchedule = normalizeRequestSchedule(savedSchedule?.stats ?? legacySchedule);
    if (!savedSchedule && legacySchedule) {
      await AppState.upsert({ key: REQUEST_SCHEDULE_KEY, stats: state.requestSchedule });
    }
    if (appState) {
      state.activeRequest = appState.activeRequest;
      state.requestLockUntil = appState.requestLockUntil || 0;
      state.currentSong = appState.currentSong || state.currentSong;
      state.randomQueueEnabled = extractRandomQueueEnabled(appState.stats);
      state.stats = sanitizeStats(appState.stats);
      state.requestStartTime = appState.requestStartTime || 0;
      state.originalLockDuration = appState.originalLockDuration || 0;
    }

    // Load history
    const historyItems = await History.findAll({ order: [['timestamp', 'DESC']] });
    state.history = historyItems.map(h => ({
      id: h.id,
      song: h.song,
      request: h.request,
      timestamp: h.timestamp,
      duration: h.duration
    }));
    await loadMemberRequestUsage();

    // Jadwalkan ulang auto-unlock atau selesaikan request yang kedaluwarsa saat server mati.
    if (state.requestLockUntil > Date.now()) {
      const remaining = state.requestLockUntil - Date.now();
      scheduleAutoUnlock(remaining);
    } else if (state.activeRequest) {
      const recoveredAt = Date.now();
      await releasePlaybackAndFinalizeRequest('auto_completed', { autoCompletedAt: recoveredAt });
    } else if (state.requestLockUntil > 0 || state.requestStartTime > 0 || state.originalLockDuration > 0) {
      resetRequestLockState();
      stopCurrentPlayback();
      await saveAppState();
    }

    // Sinkronkan signature awal agar write pertama tidak redundant
    lastPersistedQueueSignature = getQueueSignature();
    lastPersistedHistorySignature = getHistorySignature();
    lastPersistedAppStateSignature = getAppStateSignature();

    console.log(`[DB] Loaded ${state.requestQueue.length} requests from database`);
    console.log(`[DB] Loaded ${state.history.length} history items`);
  } catch (error) {
    console.error('Error loading data from database:', error);
    throw error;
  }
}

let saveHistoryInFlight = null;
let saveHistoryPending = false;
let saveAppStateInFlight = null;
let saveAppStatePending = false;
let lastPersistedQueueSignature = null;
let lastPersistedHistorySignature = null;
let lastPersistedAppStateSignature = null;
const LATENCY_SAMPLE_LIMIT = 200;
const persistenceMetrics = {
  requests: { executed: 0, skipped: 0, errors: 0, lastDurationMs: 0, lastRunAt: 0, latencySamples: [] },
  history: { executed: 0, skipped: 0, errors: 0, lastDurationMs: 0, lastRunAt: 0, latencySamples: [] },
  appState: { executed: 0, skipped: 0, errors: 0, lastDurationMs: 0, lastRunAt: 0, latencySamples: [] }
};

function getPercentile(values, percentile) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.ceil((percentile / 100) * sorted.length) - 1;
  const index = Math.max(0, Math.min(position, sorted.length - 1));
  return sorted[index];
}

function recordPersistenceLatency(metric, durationMs) {
  metric.lastDurationMs = durationMs;
  metric.lastRunAt = Date.now();
  metric.latencySamples.push(durationMs);
  if (metric.latencySamples.length > LATENCY_SAMPLE_LIMIT) {
    metric.latencySamples.shift();
  }
}

function buildPersistenceMetricSnapshot(metric) {
  const samples = metric.latencySamples;
  const maxLatency = samples.length > 0 ? Math.max(...samples) : 0;
  return {
    executed: metric.executed,
    skipped: metric.skipped,
    errors: metric.errors,
    lastDurationMs: metric.lastDurationMs,
    lastRunAt: metric.lastRunAt,
    latency: {
      sampleCount: samples.length,
      p95Ms: getPercentile(samples, 95),
      p99Ms: getPercentile(samples, 99),
      maxMs: maxLatency
    }
  };
}

function getPersistenceMetricsSnapshot() {
  return {
    requests: buildPersistenceMetricSnapshot(persistenceMetrics.requests),
    history: buildPersistenceMetricSnapshot(persistenceMetrics.history),
    appState: buildPersistenceMetricSnapshot(persistenceMetrics.appState)
  };
}

function getQueueSignature(queue = [...state.requestQueue, ...state.waitingRequests]) {
  return JSON.stringify(queue.map((req, index) => ({
    id: req.id,
    query: req.query,
    time: req.time,
    status: req.status || 'pending',
    addedBy: req.addedBy,
    title: req.title,
    artist: req.artist,
    userAgent: req.userAgent,
    originalQuery: req.originalQuery,
    isPriority: Boolean(req.isPriority),
    addedByAdmin: Boolean(req.addedByAdmin),
    requester: req.requester || null,
    fairRandomCategory: req.fairRandomCategory,
    fairRandomWeight: req.fairRandomWeight,
    fairRandomSource: req.fairRandomSource,
    queueOrder: index
  })));
}

function getHistorySignature() {
  return JSON.stringify(state.history.slice(0, MAX_HISTORY_LIMIT).map(item => ({
    id: item.id,
    timestamp: item.timestamp,
    duration: item.duration
  })));
}

function getAppStateSignature(payload = buildAppStatePayload()) {
  return JSON.stringify(payload);
}

function buildAppStatePayload() {
  return {
    key: 'state',
    activeRequest: state.activeRequest,
    requestLockUntil: state.requestLockUntil,
    currentSong: state.currentSong,
    stats: buildPersistedStats(),
    requestStartTime: state.requestStartTime,
    originalLockDuration: state.originalLockDuration
  };
}

async function persistAppStateNow() {
  const startedAt = Date.now();
  const payload = buildAppStatePayload();
  const appStateSignature = getAppStateSignature(payload);
  if (appStateSignature === lastPersistedAppStateSignature) {
    persistenceMetrics.appState.skipped++;
    return;
  }

  await AppState.upsert(payload);

  persistenceMetrics.appState.executed++;
  recordPersistenceLatency(persistenceMetrics.appState, Date.now() - startedAt);
  lastPersistedAppStateSignature = appStateSignature;
}

async function saveRequests(queue, { waitingRequests = state.waitingRequests, requestUsage, priorityCredit, appStatePayload } = {}) {
  const startedAt = Date.now();
  const allRequests = [...queue, ...waitingRequests];
  const queueSignature = getQueueSignature(allRequests);
  if (queueSignature === lastPersistedQueueSignature) {
    persistenceMetrics.requests.skipped++;
    if (appStatePayload) await saveAppState();
    return;
  }
  const appStateSignature = appStatePayload ? getAppStateSignature(appStatePayload) : null;

  const requestsToInsert = allRequests.map((req, index) => {
    const fairRandom = getRequestFairRandomProfile(req);
    return {
      id: req.id,
      query: req.query,
      time: req.time,
      status: req.status || 'pending',
      addedBy: req.addedBy,
      title: req.title,
      artist: req.artist,
      userAgent: req.userAgent,
      originalQuery: req.originalQuery,
      isPriority: req.isPriority || false,
      addedByAdmin: req.addedByAdmin || false,
      requester: req.requester || null,
      fairRandomCategory: fairRandom.category,
      fairRandomWeight: fairRandom.weight,
      fairRandomSource: fairRandom.source,
      queueOrder: index
    };
  });

  try {
    await sequelize.transaction(async (transaction) => {
      await Request.destroy({ where: {}, transaction });

      if (requestsToInsert.length > 0) {
        await Request.bulkCreate(requestsToInsert, { transaction });
      }

      if (requestUsage) {
        await MemberRequestUsage.upsert(requestUsage, { transaction });
      }
      if (priorityCredit) {
        await MemberPriorityCredit.upsert(priorityCredit, { transaction });
      }
      if (appStatePayload) await AppState.upsert(appStatePayload, { transaction });
    });
  } catch (error) {
    persistenceMetrics.requests.errors++;
    throw error;
  }

  state.requestQueue = queue;
  state.waitingRequests = waitingRequests;
  if (requestUsage) memberRequestUsage.set(requestUsage.username, requestUsage);
  if (priorityCredit) memberPriorityUsage.set(priorityCredit.username, priorityCredit);

  persistenceMetrics.requests.executed++;
  recordPersistenceLatency(persistenceMetrics.requests, Date.now() - startedAt);
  lastPersistedQueueSignature = queueSignature;
  if (appStateSignature) lastPersistedAppStateSignature = appStateSignature;
}

async function persistHistoryNow() {
  const startedAt = Date.now();
  const historySignature = getHistorySignature();
  if (historySignature === lastPersistedHistorySignature) {
    persistenceMetrics.history.skipped++;
    return;
  }

  const historyToSave = state.history.slice(0, MAX_HISTORY_LIMIT);
  const historyToInsert = historyToSave.map(h => ({
    id: h.id,
    song: h.song,
    request: h.request,
    timestamp: h.timestamp,
    duration: h.duration
  }));
  
  await sequelize.transaction(async (transaction) => {
    await History.destroy({ where: {}, transaction });
    if (historyToInsert.length > 0) {
      await History.bulkCreate(historyToInsert, { transaction });
    }
  });

  persistenceMetrics.history.executed++;
  recordPersistenceLatency(persistenceMetrics.history, Date.now() - startedAt);
  lastPersistedHistorySignature = historySignature;
}

async function saveHistory() {
  saveHistoryPending = true;
  if (!saveHistoryInFlight) {
    saveHistoryInFlight = (async () => {
      while (saveHistoryPending) {
        saveHistoryPending = false;
        await persistHistoryNow();
      }
    })().finally(() => {
      saveHistoryInFlight = null;
    });
  }

  try {
    await saveHistoryInFlight;
  } catch (error) {
    persistenceMetrics.history.errors++;
    console.error('Error saving history:', error);
    throw error;
  }
}

async function saveAppState() {
  saveAppStatePending = true;
  if (!saveAppStateInFlight) {
    saveAppStateInFlight = (async () => {
      while (saveAppStatePending) {
        saveAppStatePending = false;
        await persistAppStateNow();
      }
    })().finally(() => {
      saveAppStateInFlight = null;
    });
  }

  try {
    await saveAppStateInFlight;
  } catch (error) {
    persistenceMetrics.appState.errors++;
    console.error('Error saving app state:', error);
    throw error;
  }
}

async function addToHistory(song, request = null) {
  if (isPlaceholderSong(song)) {
    return;
  }

  const historyItem = {
    id: generateId(),
    song: { ...song },
    request: request ? { ...request } : null,
    timestamp: Date.now(),
    duration: song.duration || 180000
  };
  
  state.history.unshift(historyItem);
  state.stats.totalSongsPlayed++;
  state.stats.totalPlayTime += Math.round((song.duration || 180000) / 60000);
  
  await saveHistory();
  await saveAppState();
}

// Endpoint API
function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function withMemberAuth(username, work) {
  const result = (memberAuthTails.get(username) || Promise.resolve()).then(work);
  const settled = result.catch(() => {});
  memberAuthTails.set(username, settled);
  return result.finally(() => {
    if (memberAuthTails.get(username) === settled) memberAuthTails.delete(username);
  });
}

app.post('/auth/register', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const division = req.body?.division === LEGACY_LEADER_DIVISION ? LEADER_DIVISION : req.body?.division;
  const username = normalizeUsername(req.body?.username);
  const password = normalizePassword(req.body?.password);

  if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/u.test(name)) {
    return sendError(res, 400, 'INVALID_NAME', 'Nama wajib diisi, maksimal 100 karakter');
  }
  if (!DIVISIONS.includes(division)) {
    return sendError(res, 400, 'INVALID_DIVISION', 'Pilih divisi yang tersedia');
  }
  if (!USERNAME_PATTERN.test(username)) {
    return sendError(res, 400, 'INVALID_USERNAME', 'Username harus 3–32 karakter. Gunakan huruf, angka, titik, garis bawah, atau tanda hubung.');
  }
  const validation = validatePasswordPolicy(password, 'akun', MEMBER_PASSWORD_MIN_LENGTH);
  if (!validation.ok) {
    return sendError(res, validation.status, validation.code, validation.message);
  }
  const account = { username, name, division };
  try {
    return await withMemberAuth(username, async () => {
      await Member.create({ ...account, password: hashPassword(password) });
      return startSession(res.status(201), 'member', account);
    });
  } catch (error) {
    if (error instanceof UniqueConstraintError) {
      return sendError(res, 409, 'USERNAME_TAKEN', 'Username sudah dipakai');
    }
    return sendInternalError(res, req.path, error);
  }
});

app.post('/auth/login', async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = normalizePassword(req.body?.password);
  if (!username || username.length > 32 || isBlankPassword(password) || password.length > 100) {
    return sendError(res, 400, 'CREDENTIALS_REQUIRED', 'Isi username dan password akun');
  }
  try {
    return await withMemberAuth(username, async () => {
      const member = await Member.findByPk(username);
      if (!member || !verifyPassword(password, member.password)) {
        return sendError(res, 401, 'INVALID_CREDENTIALS', 'Username atau password salah');
      }
      return startSession(res, 'member', { username, name: member.name, division: member.division });
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.get('/auth/session', (req, res) => {
  const session = getViewer(req);
  if (!session) return sendError(res, 401, 'LOGIN_REQUIRED', 'Sesi berakhir. Masuk kembali.');
  return res.json({ role: session.role, account: session.account, expiresAt: session.expires });
});

app.delete('/auth/session', (req, res) => {
  sessions.delete(req.headers['x-admin-token']);
  return res.json({ success: true });
});

app.post('/admin/login', async (req, res) => {
  const rawPassword = req.body?.password ?? req.body?.adminPassword ?? '';
  const password = normalizePassword(rawPassword);
  if (isBlankPassword(password)) return sendError(res, 400, 'PASSWORD_REQUIRED', 'Password diperlukan');
  try {
    const credential = await getSuperAdminCredential();
    if (!credential) {
      return sendError(
        res,
        500,
        'ADMIN_PASSWORD_NOT_CONFIGURED',
        'Password Super Admin belum diatur.'
      );
    }

    if (!await verifySuperAdminCredential(credential, password)) {
      return sendError(res, 401, 'INVALID_PASSWORD', 'Password salah');
    }

    console.log('[AUTH] Super Admin login successful');
    return startSession(res, 'super');
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/admin/logout', requireSuperAdmin, (req, res) => {
  const sessionToken = req.headers['x-admin-token'];
  if (sessionToken) {
    sessions.delete(sessionToken);
  }
  console.log('[AUTH] Super Admin logged out');
  res.json({ success: true, message: 'Logout berhasil' });
});

app.get('/admin/status', (req, res) => {
  const sessionToken = req.headers['x-admin-token'];
  let isAdmin = false;
  let role = null;
  let expiresAt = null;

  const validation = validateSuperAdminSession(sessionToken);
  if (validation.ok) {
    isAdmin = true;
    role = validation.session.role;
    expiresAt = validation.session.expires;
  }
  res.json({
    isAdmin,
    role,
    expiresAt,
    remainingTime: isAdmin ? Math.max(0, expiresAt - Date.now()) : 0
  });
});

app.post('/admin/bootstrap-super-admin', async (req, res) => {
  try {
    if (await getSuperAdminCredential()) {
      return sendError(res, 409, 'SUPER_ADMIN_ALREADY_CONFIGURED', 'Super Admin sudah dikonfigurasi');
    }

    if (isBlankPassword(BOOTSTRAP_TOKEN)) {
      return sendError(
        res,
        503,
        'BOOTSTRAP_DISABLED',
        'Bootstrap Super Admin dinonaktifkan. Atur BOOTSTRAP_TOKEN terlebih dahulu.'
      );
    }

    const bootstrapTokenHeader = normalizePassword(req.headers['x-bootstrap-token']);
    if (!timingSafeStringEqual(bootstrapTokenHeader, BOOTSTRAP_TOKEN)) {
      return sendError(
        res,
        403,
        'BOOTSTRAP_AUTH_REQUIRED',
        'Bootstrap Super Admin memerlukan BOOTSTRAP_TOKEN yang valid.'
      );
    }

    const password = normalizePassword(req.body?.password ?? '');
    const passwordValidation = validatePasswordPolicy(password, 'Super Admin');
    if (!passwordValidation.ok) {
      return sendError(res, passwordValidation.status, passwordValidation.code, passwordValidation.message);
    }

    await AdminCredential.create({
      role: 'super',
      password: hashPassword(password),
      updatedAtMs: Date.now()
    });
    console.log('[AUTH] Initial Super Admin password stored in database');

    res.json({
      success: true,
      message: 'Super Admin pertama berhasil dibuat di database'
    });
  } catch (error) {
    if (error?.name === 'SequelizeUniqueConstraintError') {
      return sendError(res, 409, 'SUPER_ADMIN_ALREADY_CONFIGURED', 'Super Admin sudah dikonfigurasi');
    }
    return sendInternalError(res, req.path, error);
  }
});

app.get('/admin/members', requireSuperAdmin, async (req, res) => {
  try {
    const members = await Member.findAll({
      attributes: ['username', 'name', 'division'],
      order: [['username', 'ASC']],
      raw: true
    });
    return res.set('Cache-Control', 'private, no-store').json({ members });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/admin/set-password', requireSuperAdmin, async (req, res) => {
  try {
    const role = normalizeInput(req.body?.role).toLowerCase();
    if (!['super', 'member'].includes(role)) {
      return sendError(res, 400, 'INVALID_ROLE', 'Pilih Super Admin atau akun divisi');
    }

    const password = normalizePassword(req.body?.password ?? '');
    const passwordValidation = role === 'member'
      ? validatePasswordPolicy(password, 'akun', MEMBER_PASSWORD_MIN_LENGTH)
      : validatePasswordPolicy(password, 'Super Admin');
    if (!passwordValidation.ok) {
      return sendError(res, passwordValidation.status, passwordValidation.code, passwordValidation.message);
    }

    if (role === 'member') {
      const username = normalizeUsername(req.body?.username);
      if (!USERNAME_PATTERN.test(username)) {
        return sendError(res, 400, 'INVALID_USERNAME', 'Pilih akun divisi yang akan diubah');
      }
      return await withMemberAuth(username, async () => {
        const [updated] = await Member.update({ password: hashPassword(password) }, { where: { username } });
        if (updated === 0) return sendError(res, 404, 'ACCOUNT_NOT_FOUND', 'Akun divisi tidak ditemukan');

        const clearedSessions = clearSessions((session) => session.account?.username === username);
        return res.json({ success: true, message: 'Password akun divisi diperbarui', clearedSessions });
      });
    }

    await upsertSuperAdminCredential(password);
    const clearedSessions = clearSessions((session) => session.role === 'super');
    console.log('[AUTH] Super Admin password updated in database');
    if (clearedSessions > 0) {
      console.log(`[AUTH] Cleared ${clearedSessions} active Super Admin session(s) after password update`);
    }
    res.json({
      success: true,
      message: 'Password Super Admin diperbarui',
      clearedSessions
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/update', requireBridgeClient, async (req, res) => {
  try {
    const { title, artist, duration, isNewSong, url } = req.body;
    const now = Date.now();
    const validDuration = normalizeDurationMs(duration, 180000);
    const isNewSongFlag = normalizeBoolean(isNewSong);
    const normalizedTitle = normalizeSongField(title, DEFAULT_UNKNOWN_LABEL);
    const normalizedArtist = normalizeSongField(artist, DEFAULT_UNKNOWN_LABEL);
    const normalizedUrl = normalizeOptionalUrl(url);
    const updateSignature = buildUpdateSignature(req.body);
    if (updateSignature === lastUpdateSignature && (now - lastUpdateAt) < 2000) {
      return res.json({
        success: true,
        deduped: true,
        message: 'Song update ignored because it was already processed',
        song: state.currentSong,
        timestamp: state.currentSong.timestamp,
        lockRemaining: getLockRemainingMs(now)
      });
    }

    lastUpdateSignature = updateSignature;
    lastUpdateAt = now;

    const confidence = calculateConfidence({ title: normalizedTitle, artist: normalizedArtist, duration: validDuration });
    const previousSong = { ...state.currentSong };
    
    state.currentSong = {
      title: normalizedTitle,
      artist: normalizedArtist,
      duration: validDuration,
      timestamp: now,
      confidence,
      isPlaying: true,
      url: normalizedUrl
    };
    
    console.log(`[SONG] Updated: ${normalizedTitle} - ${normalizedArtist} (${formatDuration(validDuration)}, ${confidence}%)`);
    
    if (state.activeRequest && state.requestLockUntil > 0) {
      if (isNewSongFlag || Math.abs(validDuration - (previousSong.duration || 0)) > 5000) {
        const newLockDuration = calculateLockDuration(validDuration);
        state.requestLockUntil = now + newLockDuration;
        state.originalLockDuration = newLockDuration;
        scheduleAutoUnlock(newLockDuration);
        console.log(`[LOCK] Updated to ${Math.round(newLockDuration / 1000)}s for new song`);
      }
    }
    
    await saveAppState();
    
    res.json({
      success: true,
      message: 'Song updated',
      song: state.currentSong,
      timestamp: now,
      lockRemaining: getLockRemainingMs(now)
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.get('/status', (req, res) => {
  const now = Date.now();
  const { isLocked, lockRemaining } = getLockState(now);
  const { queueLimit, remainingSlots } = getQueueMeta();
  res.json({
    song: state.currentSong,
    isLocked,
    lockRemaining,
    lockRemainingFormatted: formatWaitTime(Math.round(lockRemaining / 1000)),
    activeRequest: serializeRequest(state.activeRequest, getViewer(req)),
    queueLength: state.requestQueue.length,
    queueLimit,
    remainingSlots,
    stats: state.stats,
    randomQueueEnabled: state.randomQueueEnabled,
    requestSchedule: getPublicRequestSchedule(now),
    lockInfo: {
      basedOnSongDuration: state.currentSong.duration,
      originalLock: state.originalLockDuration,
      currentProgress: getCurrentLockProgress(now)
    },
    randomQueue: getRandomQueueMeta()
  });
});

app.get('/get-request', requireBridgeClient, serializeQueueMutation(async (req, res) => {
  try {
    const now = Date.now();
    if (now < state.requestLockUntil) {
      const remaining = Math.ceil((state.requestLockUntil - now) / 1000);
      return sendError(res, 423, 'REQUEST_LOCKED', 'Request terkunci', {
        lockRemaining: remaining,
        remainingFormatted: formatWaitTime(remaining),
        currentPlaying: state.activeRequest?.query || state.currentSong.title,
        estimatedFinish: new Date(state.requestLockUntil).toLocaleTimeString()
      });
    }
    
    if (state.requestQueue.length === 0) {
      if (state.activeRequest) {
        await releasePlaybackAndFinalizeRequest('completed', { completedAt: now });
      }
      return res.status(204).send();
    }
    
    const nextQueue = [...state.requestQueue];
    const nextRequest = pickNextQueueRequest(nextQueue);
    const parsedQuery = parseSongQuery(nextRequest.query);
    const activeRequest = {
      ...nextRequest,
      parsedTitle: parsedQuery.title || nextRequest.query,
      parsedArtist: parsedQuery.artist || DEFAULT_UNKNOWN_ARTIST,
      status: 'playing',
      startedAt: now
    };
    
    const lockDuration = calculateLockDuration(state.currentSong.duration);
    const playback = {
      activeRequest,
      requestLockUntil: now + lockDuration,
      requestStartTime: now,
      originalLockDuration: lockDuration
    };
    const totalRequests = state.stats.totalRequests + 1;
    await saveRequests(nextQueue, {
      waitingRequests: fillQueueFromWaiting(nextQueue),
      appStatePayload: {
        ...buildAppStatePayload(),
        ...playback,
        stats: { ...buildPersistedStats(), totalRequests }
      }
    });
    Object.assign(state, playback);
    state.stats.totalRequests = totalRequests;
    scheduleAutoUnlock(getLockRemainingMs());
    console.log(`[QUEUE] Next request: "${nextRequest.query}"`);
    console.log(`[QUEUE] Parsed as: Title="${parsedQuery.title || nextRequest.query}", Artist="${parsedQuery.artist || DEFAULT_UNKNOWN_ARTIST}"`);
    console.log(`[LOCK] Duration: ${Math.round(lockDuration / 1000)}s`);
    res.json({
      query: nextRequest.query,
      id: nextRequest.id,
      time: nextRequest.time,
      parsedTitle: parsedQuery.title || nextRequest.query,
      parsedArtist: parsedQuery.artist || DEFAULT_UNKNOWN_ARTIST,
      estimatedDuration: lockDuration,
      randomQueueEnabled: state.randomQueueEnabled,
      randomQueue: getRandomQueueMeta(),
      queueRemaining: state.requestQueue.length,
      lockUntil: state.requestLockUntil,
      songDuration: state.currentSong.duration
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
}));

app.post('/request-song', requireRequester, async (req, res) => {
  try {
    const scheduleFailure = getRequestScheduleFailure(req.requestSession);
    if (scheduleFailure) return sendQueueRequestFailure(res, scheduleFailure);
    return await handleSongRequestEnqueue(req, res, { isPriority: req.body?.isPriority === true });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/admin/move-request', requireSuperAdmin, serializeQueueMutation(async (req, res) => {
  try {
    if (state.randomQueueEnabled) {
      return sendError(
        res,
        409,
        'MOVE_DISABLED_IN_RANDOM_MODE',
        'Pindah posisi hanya tersedia saat mode acak dimatikan'
      );
    }

    const { requestId } = req.body;
    if (!requestId || !isStrictPositiveInteger(req.body.newPosition)) {
      return sendError(res, 400, 'REQUEST_ID_AND_POSITION_REQUIRED', 'requestId dan newPosition diperlukan');
    }
    const newPosition = Number.parseInt(req.body.newPosition, 10);
    if (!Number.isInteger(newPosition)) {
      return sendError(res, 400, 'INVALID_NEW_POSITION', 'newPosition harus berupa angka bulat');
    }
    if (newPosition < 1 || newPosition > state.requestQueue.length) {
      return sendError(res, 400, 'POSITION_OUT_OF_RANGE', `Posisi harus antara 1 dan ${state.requestQueue.length}`);
    }
    
    const currentIndex = state.requestQueue.findIndex(req => req.id === requestId);
    if (currentIndex === -1) return sendError(res, 404, 'REQUEST_NOT_FOUND', 'Request tidak ditemukan');
    
    if (currentIndex + 1 === newPosition) {
      return res.json({ success: true, message: 'Posisi tidak berubah' });
    }
    
    const nextQueue = [...state.requestQueue];
    const [requestToMove] = nextQueue.splice(currentIndex, 1);
    nextQueue.splice(newPosition - 1, 0, requestToMove);
    await saveRequests(nextQueue);
    
    console.log(`[QUEUE] Admin moved request "${requestToMove.query}" from position ${currentIndex + 1} to ${newPosition}`);
    res.json({
      success: true,
      message: `Request berhasil dipindahkan ke posisi ${newPosition}`,
      request: serializeRequest(requestToMove, { role: req.adminRole }),
      oldPosition: currentIndex + 1,
      newPosition,
      queue: getQueueWithPosition().map(({ id, query, position }) => ({ id, query, position }))
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
}));

const promoteRequest = serializeQueueMutation(async (req, res) => {
  try {
    const { id } = req.params;
    const session = req.requestSession || { role: req.adminRole };
    const currentIndex = state.requestQueue.findIndex(req => req.id === id);
    if (currentIndex === -1) {
      return sendError(res, 404, 'REQUEST_NOT_FOUND', 'Request tidak ditemukan');
    }

    const requestToPromote = state.requestQueue[currentIndex];
    if (session.account && !isRequestOwner(requestToPromote, session)) {
      return sendError(res, 403, 'REQUEST_OWNER_REQUIRED', 'Anda hanya bisa memprioritaskan lagu yang Anda ajukan.');
    }
    if (requestToPromote.isPriority) {
      return res.json({
        success: true,
        message: 'Lagu sudah berstatus prioritas',
        request: serializeRequest(requestToPromote, session)
      });
    }

    const priority = checkPriority(session);
    if (priority.error) return sendQueueRequestFailure(res, priority);

    const promoted = { ...requestToPromote, isPriority: true };
    const nextQueue = [...state.requestQueue];
    nextQueue.splice(currentIndex, 1);
    const targetIndex = nextQueue.findLastIndex((request) => request.isPriority) + 1;
    nextQueue.splice(targetIndex, 0, promoted);
    await saveRequests(nextQueue, { priorityCredit: priority.credit });

    console.log(`[QUEUE] Promoted request "${promoted.query}" to priority`);
    res.json({
      success: true,
      message: 'Lagu berhasil dijadikan prioritas',
      request: serializeRequest(promoted, session),
      queuePosition: targetIndex + 1
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/request-priority/:id', requireRequester, promoteRequest);
app.post('/admin/request-priority/:id', requireSuperAdmin, promoteRequest);

app.get('/requests', (req, res) => {
  const { isLocked, lockRemaining } = getLockState();
  const queueMeta = getQueueMeta();
  const remainingSeconds = isLocked ? Math.ceil(lockRemaining / 1000) : 0;
  const viewer = getViewer(req);
  const requestsWithWait = buildQueueWithEstimatedWait(remainingSeconds);
  res.set('Cache-Control', 'private, no-store').json({
    activeRequest: serializeRequest(state.activeRequest, viewer),
    queue: requestsWithWait.map((request) => serializeRequest(request, viewer, { showRequester: true })),
    total: state.requestQueue.length,
    randomQueueEnabled: state.randomQueueEnabled,
    randomQueue: getRandomQueueMeta(),
    isLocked,
    lockRemaining,
    ...queueMeta
  });
});

app.post('/admin/queue-random-mode', requireSuperAdmin, async (req, res) => {
  try {
    const nextEnabled = normalizeBoolean(req.body?.enabled);
    state.randomQueueEnabled = nextEnabled;
    await saveAppState();

    res.json({
      success: true,
      message: `Mode antrian acak ${state.randomQueueEnabled ? 'diaktifkan' : 'dimatikan'}`,
      randomQueueEnabled: state.randomQueueEnabled,
      randomQueue: getRandomQueueMeta()
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/admin/request-schedule', requireSuperAdmin, serializeQueueMutation(async (req, res) => {
  try {
    const schedule = {
      enabled: normalizeBoolean(req.body?.enabled),
      startTime: normalizeInput(req.body?.startTime),
      endTime: normalizeInput(req.body?.endTime)
    };
    const validation = validateRequestSchedule(schedule);
    if (!validation.ok) {
      return sendError(res, 400, 'INVALID_REQUEST_SCHEDULE', validation.message);
    }

    await AppState.upsert({ key: REQUEST_SCHEDULE_KEY, stats: schedule });
    state.requestSchedule = schedule;
    return res.json({ success: true, requestSchedule: getPublicRequestSchedule() });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
}));

app.post('/admin/reset-system-stats', requireSuperAdmin, async (req, res) => {
  try {
    const previousStats = {
      totalRequests: state.stats.totalRequests,
      totalSongsPlayed: state.stats.totalSongsPlayed,
      totalPlayTime: state.stats.totalPlayTime
    };

    resetSystemStatsMetrics();
    await saveAppState();

    res.json({
      success: true,
      message: 'Statistik sistem berhasil direset untuk Total Diputar dan Total Menit',
      stats: state.stats,
      previousStats
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/song-ended', requireBridgeClient, async (req, res) => {
  try {
    const now = Date.now();
    const activeRequestStartedAt = state.activeRequest?.startedAt;
    console.log('[PLAYBACK] Song ended notification received');
    await releasePlaybackAndFinalizeRequest('completed', {
      completedAt: now,
      actualDuration: activeRequestStartedAt ? now - activeRequestStartedAt : undefined
    });
    res.json({ 
      success: true, 
      message: 'Lock released for next request', 
      timestamp: now, 
      nextRequestAvailable: state.requestQueue.length > 0 
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/verify-match', requireBridgeClient, (req, res) => {
  const title = normalizeSongField(req.body?.title, '');
  const artist = normalizeSongField(req.body?.artist, '');
  if (!title || !artist) {
    return sendError(res, 400, 'SONG_METADATA_REQUIRED', 'Judul dan artis wajib diisi');
  }
  if (!state.activeRequest) {
    return res.json({ isMatch: false, reason: 'No active request' });
  }
  
  const parsedRequest = parseSongQuery(state.activeRequest.query);
  const requestTitle = (parsedRequest.title || state.activeRequest.query).toLowerCase();
  const requestArtist = (parsedRequest.artist || '').toLowerCase();
  const requestQuery = state.activeRequest.query.toLowerCase();
  const songTitle = title.toLowerCase();
  const songArtist = artist.toLowerCase();
  const titleMatch = songTitle.length > 0 && (
    songTitle.includes(requestTitle) ||
    requestTitle.includes(songTitle)
  );
  const artistMatch = songArtist.length > 0 && (
    (requestArtist.length > 0 && songArtist.includes(requestArtist)) ||
    requestQuery.includes(songArtist)
  );
  const isMatch = requestArtist.length > 0
    ? titleMatch && artistMatch
    : titleMatch;
  
  const matchData = {
    isMatch,
    requestId: state.activeRequest.id,
    requestQuery: state.activeRequest.query,
    songTitle: title,
    songArtist: artist,
    confidence: calculateMatchConfidence(requestQuery, title, artist)
  };
  
  if (isMatch) {
    console.log(`[MATCH] Song confirmed: "${title}" matches request "${requestQuery}"`);
  }
  res.json(matchData);
});

app.post('/skip-current', requireSuperAdmin, async (req, res) => {
  try {
    const skippedAt = Date.now();
    console.log('[PLAYBACK] Skip current request requested');
    await releasePlaybackAndFinalizeRequest('skipped', { skippedAt });
    res.json({ 
      success: true, 
      message: 'Request skipped successfully', 
      nextRequest: serializeRequest(state.requestQueue[0], { role: req.adminRole }),
      queueLength: state.requestQueue.length 
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.post('/force-next', requireSuperAdmin, async (req, res) => {
  try {
    const forceSkippedAt = Date.now();
    console.log('[PLAYBACK] Force next requested');
    await releasePlaybackAndFinalizeRequest('force_skipped', { forceSkippedAt });
    res.json({ success: true, message: 'Force skip completed', timestamp: forceSkippedAt });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.delete('/remove-request/:id', requireRequester, serializeQueueMutation(async (req, res) => {
  try {
    const { id } = req.params;
    const session = req.requestSession;
    const queued = state.requestQueue.find((request) => request.id === id);
    const removed = queued || state.waitingRequests.find((request) => request.id === id &&
      (session.role === 'super' || isRequestOwner(request, session)));
    if (!removed) return sendError(res, 404, 'REQUEST_NOT_FOUND', 'Request tidak ditemukan');
    if (session.role !== 'super' && !isRequestOwner(removed, session)) {
      return sendError(res, 403, 'REQUEST_OWNER_REQUIRED', 'Anda hanya bisa menghapus lagu yang Anda ajukan.');
    }

    const nextQueue = state.requestQueue.filter((request) => request.id !== id);
    const waitingRequests = state.waitingRequests.filter((request) => request.id !== id);
    await saveRequests(nextQueue, { waitingRequests: fillQueueFromWaiting(nextQueue, waitingRequests) });
    console.log(`[QUEUE] Request removed: "${removed.query}"`);
    res.json({ 
      success: true, 
      message: 'Request berhasil dihapus', 
      removed: removed.query, 
      newQueueLength: state.requestQueue.length, 
      queueLimit: QUEUE_LIMIT, 
      remainingSlots: QUEUE_LIMIT - state.requestQueue.length 
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
}));

app.delete('/clear-requests', requireSuperAdmin, serializeQueueMutation(async (req, res) => {
  try {
    const previousCount = state.requestQueue.length + state.waitingRequests.length;
    if (state.activeRequest) {
      await finalizeAndArchiveActiveRequest('cleared', { clearedAt: Date.now() });
    }
    stopCurrentPlayback();
    resetRequestLockState();
    
    clearSongEndTimeout();
    
    await saveRequests([], { waitingRequests: [], appStatePayload: buildAppStatePayload() });
    console.log(`[QUEUE] Cleared ${previousCount} requests`);
    res.json({ 
      success: true, 
      message: 'Semua request telah dihapus', 
      clearedCount: previousCount, 
      queueLimit: QUEUE_LIMIT, 
      remainingSlots: QUEUE_LIMIT 
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
}));

app.get('/queue-info', (req, res) => {
  const now = Date.now();
  const { isLocked, lockRemaining } = getLockState(now);
  const queueMeta = getQueueMeta();
  const remainingSeconds = isLocked ? Math.ceil(lockRemaining / 1000) : 0;
  const queueWithEstimate = buildQueueWithEstimatedWait(remainingSeconds);
  const viewer = getViewer(req);
  const username = viewer?.account?.username;
  const day = username ? getJakartaDay(new Date(now)) : null;
  const { priorityCount, limit: priorityLimit } = getPriorityStatus(state.requestQueue);
  const totalQueuedDurationMs = queueWithEstimate.reduce((sum, item) => sum + (item.estimatedDurationMs || 0), 0);
  const totalQueueMinutes = Math.round(((remainingSeconds * 1000) + totalQueuedDurationMs) / 6000) / 10;
  
  res.set('Cache-Control', 'private, no-store').json({
    isLocked,
    lockUntil: state.requestLockUntil,
    remainingSeconds,
    remainingFormatted: formatWaitTime(remainingSeconds),
    currentRequest: serializeRequest(state.activeRequest, viewer),
    currentSong: state.currentSong,
    queue: queueWithEstimate.map((request) => serializeRequest(request, viewer, { showRequester: true })),
    waitingRequests: username ? state.waitingRequests.filter((request) => isRequestOwner(request, viewer))
      .map((request) => serializeRequest(request, viewer)) : undefined,
    queueLength: state.requestQueue.length,
    requestSchedule: getPublicRequestSchedule(now),
    randomQueueEnabled: state.randomQueueEnabled,
    priorityCount,
    priorityLimit,
    accountQuota: username ? getDailyAllowance(memberRequestUsage.get(username), day, DAILY_REQUEST_LIMIT) : null,
    priorityCredit: username ? getDailyAllowance(memberPriorityUsage.get(username), day, DAILY_PRIORITY_CREDIT_LIMIT) : null,
    randomQueue: getRandomQueueMeta(),
    totalQueueTime: totalQueueMinutes,
    ...queueMeta
  });
});

app.get('/history', (req, res) => {
  const requestedLimit = parseNonNegativeInt(req.query.limit, 50) || 50;
  const limit = Math.min(requestedLimit, MAX_HISTORY_LIMIT);
  const offset = parseNonNegativeInt(req.query.offset, 0);
  const viewer = getViewer(req);
  const paginatedHistory = state.history.slice(offset, offset + limit)
    .map((item) => ({ ...item, request: serializeRequest(item.request, viewer) }));
  res.json({ history: paginatedHistory, total: state.history.length, offset, limit, stats: state.stats });
});

app.get('/stats', (req, res) => {
  const now = Date.now();
  const { isLocked, lockRemaining } = getLockState(now);
  const { queueLimit, remainingSlots } = getQueueMeta();
  const uptime = Math.round(process.uptime());
  res.json({
    serverTime: now,
    uptimeSeconds: uptime,
    currentSong: state.currentSong,
    activeRequest: serializeRequest(state.activeRequest, getViewer(req)),
    queueLength: state.requestQueue.length,
    queueLimit,
    remainingSlots,
    historyCount: state.history.length,
    stats: state.stats,
    randomQueueEnabled: state.randomQueueEnabled,
    randomQueue: getRandomQueueMeta(),
    persistence: getPersistenceMetricsSnapshot(),
    isLocked,
    lockRemaining
  });
});

app.post('/admin/request-first', requireSuperAdmin, async (req, res) => {
  try {
    return await handleSongRequestEnqueue(req, res, {
      position: 'first',
      isPriority: true,
      successMessage: 'Priority request berhasil ditambahkan di posisi pertama',
      logLabel: 'Priority request added (first position)',
      responseQueuePosition: 1
    });
  } catch (error) {
    return sendInternalError(res, req.path, error);
  }
});

app.get('/version', (req, res) => {
  res.json({
    version: APP_VERSION,
    buildTime: Date.now(),
    features: ['queue-limit-100', 'multi-level-admin', 'auto-refresh', 'official-tag-automatic', 'random-queue-toggle', 'gemini-song-normalization', 'gemini-weighted-fair-random', 'request-time-schedule'],
    geminiNormalization: {
      enabled: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL
    },
    serverUptime: process.uptime(),
    queueSize: state.requestQueue.length,
    randomQueueEnabled: state.randomQueueEnabled,
    activeUsers: sessions.size
  });
});

app.get('/health', (req, res) => {
  const { isLocked, lockRemaining } = getLockState();
  const { queueLimit } = getQueueMeta();
  const persistence = getPersistenceMetricsSnapshot();
  res.json({
    status: 'healthy',
    timestamp: Date.now(),
    version: APP_VERSION,
    uptime: process.uptime(),
    queueLimit,
    currentQueue: state.requestQueue.length,
    randomQueueEnabled: state.randomQueueEnabled,
    geminiNormalization: {
      enabled: Boolean(GEMINI_API_KEY),
      model: GEMINI_MODEL
    },
    persistence,
    isLocked,
    lockRemaining
  });
});

// Timer auto-unlock
setInterval(async () => {
  const now = Date.now();
  let changed = false;
  
  if (now > state.requestLockUntil && state.requestLockUntil > 0) {
    console.log('[LOCK] Auto-unlock: lock expired');
    resetRequestLockState();
    stopCurrentPlayback();
    if (state.activeRequest) {
      await finalizeAndArchiveActiveRequest('auto_completed', { autoCompletedAt: now });
      changed = true;
    }
    clearSongEndTimeout();
    changed = true;
  }
  
  if (state.currentSong.isPlaying && now - state.currentSong.timestamp > 60000) {
    console.log('[SONG] Auto-reset: No song update for 1 minute');
    stopCurrentPlayback();
    changed = true;
  }
  
  if (changed) {
    try {
      await saveAppState();
    } catch (err) {
      console.error('Error in auto-unlock timer:', err);
    }
  }
}, 10000);

// Pembersihan sesi admin
setInterval(() => {
  const now = Date.now();
  let expiredCount = 0;

  for (const [token, session] of sessions.entries()) {
    if (now > session.expires) {
      sessions.delete(token);
      expiredCount++;
    }
  }

  if (expiredCount > 0) {
    console.log(`[AUTH] Cleaned up ${expiredCount} expired session(s)`);
  }
}, 60000);

// Mulai server
async function initialize() {
  await loadData();
  app.listen(PORT, () => {
    console.log("=".repeat(50));
    console.log('=== YouTube Music Bridge Server (Sequelize) ===');
    console.log(`[START] Running at: http://localhost:${PORT}`);
    console.log(`[START] Current queue: ${state.requestQueue.length}/${QUEUE_LIMIT} requests`);
    console.log(`[START] Current song: ${state.currentSong.title}`);
    console.log('[START] Super Admin: Full access');
    console.log(`[START] Queue limit: ${QUEUE_LIMIT} songs`);
    console.log('[START] Auto-refresh: Enabled');
    console.log('[START] Auto "official" tag: Enabled');
    console.log(`[START] Gemini metadata normalization: ${GEMINI_API_KEY ? `Enabled (${GEMINI_MODEL})` : 'Disabled (set GEMINI_API_KEY)'}`);
    console.log("=".repeat(50));
    if (state.requestLockUntil > 0) {
      const remaining = Math.ceil((state.requestLockUntil - Date.now()) / 1000);
      console.log(`[LOCK] Current lock: ${formatWaitTime(remaining)} remaining`);
    }
  });
}

initialize().catch(err => {
  console.error('Failed to initialize:', err);
  process.exit(1);
});

let isShuttingDown = false;

async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log('\n[SHUTDOWN] Shutting down server...');
  clearSongEndTimeout();
  
  try {
    await queueMutationTail;
    await saveRequests(state.requestQueue);
    await saveAppState();
    await saveHistory();
    console.log('[SHUTDOWN] Data saved. Goodbye!');
  } catch (err) {
    console.error('Error saving data on shutdown:', err);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
