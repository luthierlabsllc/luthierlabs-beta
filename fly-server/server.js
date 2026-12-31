#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Suite — Fly.io Zero-Dependency Node 22 HTTP + RFC 6455 WebSocket Edge Server
 * ----------------------------------------------------------------------------------------
 * Serves:
 *  - GET  /healthz                             (Fly health check)
 *  - GET  /manifest.json                       (Persistent /data/releases/manifest.json w/ public fallback)
 *  - GET  /releases/<tag>/<filename>           (Streaming APK/EXE/ZIP downloads w/ HTTP 206 Range support)
 *  - PUT  /api/admin/releases/<tag>/<filename> (Bearer-authed streaming atomic upload + SHA-256 verification)
 *  - PUT  /api/admin/manifest                  (Bearer-authed atomic manifest.json publisher)
 *  - GET  /*                                   (Beta Hub + 5 Offline PWAs w/ COOP popup preservation & gzip)
 *  - WS   /studiomesh-ws & /jamlink-ws         (RFC 6455 room/PIN peer relay w/ Ping/Pong & 30s cleanup)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const HANDOFF_SLOT_RE = /^[0-9a-f]{24}$/;
const HANDOFF_B64_RE = /^[A-Za-z0-9+/=_-]+$/;
const DEFAULT_MAX_UPLOAD_BYTES = 300 * 1024 * 1024; // 300 MB
const DEFAULT_MAX_MODEL_PACK_BYTES = 50 * 1024 * 1024; // 50 MB per ONNX pack on 256 MB Fly VM
const DEFAULT_MAX_MODELS_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB total /models/v1/ ONNX volume quota
const DEFAULT_MAX_NAMB_HD_FILE_BYTES = 4 * 1024 * 1024; // 4 MB per .namb2 file guard (typical C=24 FP16 ~347 KB)
const DEFAULT_MAX_NAMB_HD_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MB dedicated /models/namb-hd-v2/ sub-quota (separate from 50 MB ONNX quota)
const DEFAULT_MAX_MANIFEST_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_HANDOFF_BYTES = 2 * 1024 * 1024;  // 2 MB encrypted drop cap
const DEFAULT_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_HANDOFF_MAX_FILES = 500;
const DEFAULT_MAX_WS_PAYLOAD_BYTES = 256 * 1024;    // 256 KB
const GZIP_MIN_BYTES = 1024;

const APP_SUBDIRS = new Set([
  '/guitarforge',
  '/toneforge',
  '/fretforge',
  '/precision-strobe',
  '/studio',
  '/luthiereq'
]);

// SoundForge EQ was rebranded to LuthierEQ. Legacy /soundforge-eq/ links 301-redirect to /luthiereq/,
// and its legacy service worker is replaced by a kill-switch that clears soundforge-eq-* caches and navigates clients.
const RETIRED_SOUNDFORGE_PREFIX = '/soundforge-eq';
const SOUNDFORGE_KILL_SWITCH_SW = [
  "self.addEventListener('install', function () { self.skipWaiting(); });",
  "self.addEventListener('activate', function (event) {",
  "  event.waitUntil((async function () {",
  "    try { var keys = await caches.keys(); await Promise.all(keys.filter(function (k) { return /soundforge[-_]?eq/i.test(k); }).map(function (k) { return caches.delete(k); })); } catch (e) {}",
  "    try { var wins = await self.clients.matchAll({ type: 'window' }); await Promise.all(wins.map(function (c) { return c.navigate('/luthiereq/').catch(function () {}); })); } catch (e) {}",
  "    try { await self.registration.unregister(); } catch (e) {}",
  "  })());",
  "});"
].join('\n') + '\n';

function resolveRetiredSoundForgeLocation(pathname, rawSearch) {
  const tail = String(pathname || '').slice(RETIRED_SOUNDFORGE_PREFIX.length).replace(/^\/+/, '');
  return '/luthiereq/' + tail + String(rawSearch || '');
}

// EarForge was retired into FretForge as the Ear Gym. Old /earforge/ links redirect there, and the
// legacy service worker is replaced by a kill-switch that clears its caches and re-homes open tabs.
const RETIRED_EARFORGE_PREFIX = '/earforge';
const EARFORGE_KILL_SWITCH_SW = [
  "self.addEventListener('install', function () { self.skipWaiting(); });",
  "self.addEventListener('activate', function (event) {",
  "  event.waitUntil((async function () {",
  "    try { var keys = await caches.keys(); await Promise.all(keys.filter(function (k) { return /earforge/i.test(k); }).map(function (k) { return caches.delete(k); })); } catch (e) {}",
  "    try { var wins = await self.clients.matchAll({ type: 'window' }); await Promise.all(wins.map(function (c) { return c.navigate('/fretforge/#eargym').catch(function () {}); })); } catch (e) {}",
  "    try { await self.registration.unregister(); } catch (e) {}",
  "  })());",
  "});"
].join('\n') + '\n';

function resolveRetiredEarForgeLocation(pathname, rawSearch) {
  let drill = '';
  try {
    const sp = new URLSearchParams(String(rawSearch || '').replace(/^\?/, ''));
    drill = String(sp.get('drill') || '').replace(/[^A-Za-z0-9_]/g, '');
  } catch (_) {}
  return '/fretforge/#eargym' + (drill ? '=' + drill : '');
}

const WS_RELAY_PATHS = new Set([
  '/studiomesh-ws',
  '/studiomesh-glasses-ws',
  '/jamlink-ws'
]);

// Track 127A: 4-Pair Band Smart-Glasses HUD Role Fan-Out, Roster & Zero-Persistence Privacy Contract
const MAX_BAND_GLASSES_CLIENTS = 4;
const BAND_GLASSES_ROLES = Object.freeze(['GUITARIST', 'BASSIST', 'VOCALIST', 'DRUMMER']);
const BAND_GLASSES_ROLE_FEEDS = Object.freeze({
  GUITARIST: Object.freeze(['TAB', 'SCENE']),
  BASSIST: Object.freeze(['CHORD', 'POCKET']),
  VOCALIST: Object.freeze(['LYRIC', 'PITCH']),
  DRUMMER: Object.freeze(['TEMPO', 'PUNCH'])
});
const FORBIDDEN_GLASSES_FRAME_KEYS = new Set([
  'rgba', 'rgbaBuffer', 'frameBytes', 'rawFrame', 'imageBase64', 'jpegBase64',
  'pngBase64', 'videoFrame', 'videoChunk', 'cameraFrame', 'pcmSamples',
  'audioBuffer', 'cloudUrl', 'uploadUrl'
]);
const BAND_HUD_SHARED_KEYS = Object.freeze([
  'type', 'seq', 'ts', 'mode', 'sourceApp', 'fromClientId', 'fromAppId', 'fromRole',
  'fromBandRole', 'songTitle', 'title', 'section', 'bar', 'beat', 'bpm', 'key',
  'meter', 'timeSig', 'cueText', 'markerLabel', 'transportState',
  'whisperText', 'quickCue', 'countOffBeat', 'targetRole', 'a2dpOffsetMs'
]);
const BAND_HUD_ROLE_KEYS = Object.freeze({
  GUITARIST: Object.freeze([
    'tab', 'tabLines', 'asciiTab', 'fret', 'string', 'guideTone',
    'scene', 'rigScene', 'sceneIndex', 'sceneName', 'presetName', 'stompState',
    'capoFret', 'whisperCue'
  ]),
  BASSIST: Object.freeze([
    'chord', 'nextChord', 'rootNote', 'scaleDegree', 'bassNote',
    'pocket', 'pocketMs', 'pocketOffsetMs', 'grooveLockPct', 'kickLock', 'timingTendency'
  ]),
  VOCALIST: Object.freeze([
    'lyric', 'lyricLine', 'nextLyric', 'syllable',
    'pitch', 'note', 'targetNote', 'cents', 'vocalHarmony', 'startingPitch'
  ]),
  DRUMMER: Object.freeze([
    'tempo', 'bpm', 'meter', 'timeSig', 'beat', 'bar', 'countIn', 'clickSubdivision',
    'punch', 'punchState', 'preRollBars', 'punchInBar', 'punchOutBar', 'takeNum',
    'sectionCue', 'nextSection', 'armedTrack', 'loopRegion'
  ])
});
const BAND_HUD_FANOUT_TYPES = new Set([
  'GLASSES_HUD_STATE',
  'LL_GLASSES_HUD_UPDATE',
  'LL_GLASSES_DAW_PUNCH',
  'SETLIST_CUE',
  'RIG_SCENE',
  'TRANSPORT_CMD',
  'LIVE_PITCH',
  'SOLDER_STEP',
  'BAND_WHISPER_INTERCOM',
  'BAND_QUICK_CUE',
  'BAND_COUNT_OFF'
]);

function normalizeBandGlassesRole(rawRole) {
  const s = String(rawRole == null ? '' : rawRole).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!s) return '';
  if (s === 'GUITARIST' || s === 'GUITAR' || s === 'LEAD_GUITAR' || s === 'RHYTHM_GUITAR' || s === 'GTR') return 'GUITARIST';
  if (s === 'BASSIST' || s === 'BASS') return 'BASSIST';
  if (s === 'VOCALIST' || s === 'VOCAL' || s === 'VOCALS' || s === 'SINGER' || s === 'LEAD_VOCAL') return 'VOCALIST';
  if (s === 'DRUMMER' || s === 'DRUMS' || s === 'DRUM' || s === 'PERCUSSION') return 'DRUMMER';
  return '';
}

function resolveInitialBandGlassesRole(requestedBandRole, fallbackRole, activeGlassesIterable) {
  const explicit = normalizeBandGlassesRole(requestedBandRole) || normalizeBandGlassesRole(fallbackRole);
  if (explicit) return explicit;
  const occupied = new Set();
  if (activeGlassesIterable) {
    for (const c of activeGlassesIterable) {
      if (c && c.bandRole) occupied.add(c.bandRole);
    }
  }
  for (const role of BAND_GLASSES_ROLES) {
    if (!occupied.has(role)) return role;
  }
  return 'GUITARIST';
}

function hasForbiddenGlassesFrameKeys(val, depth) {
  const d = Number(depth) || 0;
  if (d > 6 || val === null || val === undefined || typeof val !== 'object') return false;
  if (Array.isArray(val)) {
    return val.some((item) => hasForbiddenGlassesFrameKeys(item, d + 1));
  }
  for (const k of Object.keys(val)) {
    if (FORBIDDEN_GLASSES_FRAME_KEYS.has(k)) return true;
    if (hasForbiddenGlassesFrameKeys(val[k], d + 1)) return true;
  }
  return false;
}

function stripGlassesForbiddenPrivacyFields(val, depth) {
  const d = Number(depth) || 0;
  if (d > 6 || val === null || val === undefined) return val;
  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val)) return undefined;
  if (Array.isArray(val)) {
    return val.map((item) => stripGlassesForbiddenPrivacyFields(item, d + 1)).filter((item) => item !== undefined);
  }
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_GLASSES_FRAME_KEYS.has(k)) continue;
      const cleaned = stripGlassesForbiddenPrivacyFields(val[k], d + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return val;
}

function buildBandGlassesRosterPayload(glassesClientsIterable) {
  const list = [];
  if (glassesClientsIterable) {
    for (const c of glassesClientsIterable) {
      if (c && !c.closed && c.isGlassesClient) list.push(c);
    }
  }
  list.sort((a, b) => (Number(a.connectedAt) || 0) - (Number(b.connectedAt) || 0));
  const slots = list.slice(0, MAX_BAND_GLASSES_CLIENTS).map((c, idx) => {
    const role = normalizeBandGlassesRole(c.bandRole) || 'GUITARIST';
    const feeds = BAND_GLASSES_ROLE_FEEDS[role].slice();
    return {
      slot: idx + 1,
      clientId: String(c.clientId || ''),
      bandRole: role,
      feeds,
      feedSummary: feeds.join('/'),
      name: String(c.name || ('Band ' + role)),
      glassesProfile: String(c.glassesProfile || ''),
      deviceModel: String(c.deviceModel || ''),
      connectedAt: Number(c.connectedAt) || 0
    };
  });
  return {
    type: 'LL_GLASSES_BAND_ROSTER',
    maxClients: MAX_BAND_GLASSES_CLIENTS,
    activeCount: slots.length,
    availableSlots: Math.max(0, MAX_BAND_GLASSES_CLIENTS - slots.length),
    isFull: slots.length >= MAX_BAND_GLASSES_CLIENTS,
    roleDefinitions: {
      GUITARIST: BAND_GLASSES_ROLE_FEEDS.GUITARIST.slice(),
      BASSIST: BAND_GLASSES_ROLE_FEEDS.BASSIST.slice(),
      VOCALIST: BAND_GLASSES_ROLE_FEEDS.VOCALIST.slice(),
      DRUMMER: BAND_GLASSES_ROLE_FEEDS.DRUMMER.slice()
    },
    privacy: {
      ramOnly: true,
      zeroCloudUploads: true,
      zeroFrameStorage: true
    },
    roster: slots,
    slots,
    ts: Date.now()
  };
}

function shapeGlassesHudPayloadForRole(rawMsg, recipientBandRole) {
  if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) return null;
  const role = normalizeBandGlassesRole(recipientBandRole) || 'GUITARIST';
  const feeds = BAND_GLASSES_ROLE_FEEDS[role].slice();
  const feedSummary = feeds.join('/');
  const cleanMsg = stripGlassesForbiddenPrivacyFields(rawMsg, 0);
  if (!cleanMsg || typeof cleanMsg !== 'object') return null;

  const hasPayloadObj = Boolean(cleanMsg.payload && typeof cleanMsg.payload === 'object' && !Array.isArray(cleanMsg.payload));
  const body = hasPayloadObj ? cleanMsg.payload : cleanMsg;

  const rawTarget = String(body.targetRole || cleanMsg.targetRole || '').trim();
  if (rawTarget && rawTarget.toUpperCase() !== 'ALL' && rawTarget !== '*') {
    const normTarget = normalizeBandGlassesRole(rawTarget);
    if (!normTarget || normTarget !== role) return null;
  }
  const rawTargets = Array.isArray(body.targetRoles)
    ? body.targetRoles
    : (Array.isArray(cleanMsg.targetRoles) ? cleanMsg.targetRoles : null);
  if (rawTargets && rawTargets.length > 0) {
    const hasWildcard = rawTargets.some((t) => {
      const u = String(t || '').trim().toUpperCase();
      return u === 'ALL' || u === '*';
    });
    if (!hasWildcard) {
      const targetSet = new Set(rawTargets.map(normalizeBandGlassesRole).filter(Boolean));
      if (!targetSet.has(role)) return null;
    }
  }

  const srcRoleFeeds = (body.roleFeeds && typeof body.roleFeeds === 'object' && !Array.isArray(body.roleFeeds))
    ? body.roleFeeds
    : ((body.feedsByRole && typeof body.feedsByRole === 'object' && !Array.isArray(body.feedsByRole))
      ? body.feedsByRole
      : ((cleanMsg.roleFeeds && typeof cleanMsg.roleFeeds === 'object' && !Array.isArray(cleanMsg.roleFeeds))
        ? cleanMsg.roleFeeds
        : ((cleanMsg.feedsByRole && typeof cleanMsg.feedsByRole === 'object' && !Array.isArray(cleanMsg.feedsByRole))
          ? cleanMsg.feedsByRole
          : null)));

  const modeUpper = String(body.mode || cleanMsg.mode || '').trim().toUpperCase();
  const hasMultiRoleFlatFields = (
    (body.tab !== undefined || body.tabLines !== undefined || body.scene !== undefined || body.rigScene !== undefined ? 1 : 0) +
    (body.pocket !== undefined || body.pocketMs !== undefined || body.bassNote !== undefined ? 1 : 0) +
    (body.lyric !== undefined || body.lyricLine !== undefined || body.nextLyric !== undefined ? 1 : 0) +
    (body.punch !== undefined || body.punchState !== undefined || body.tempo !== undefined ? 1 : 0)
  ) > 1;

  const isSoloModePassThrough = !srcRoleFeeds && !hasMultiRoleFlatFields && modeUpper !== 'BAND_HUD' && (
    modeUpper === 'STROBE_CHEVRON' ||
    modeUpper === 'SOLDER_STEP' ||
    modeUpper === 'TAB_CHORD_GPS' ||
    modeUpper === 'DAW_PUNCH'
  );

  const roleFeed = {};
  const allowedRoleKeys = BAND_HUD_ROLE_KEYS[role] || BAND_HUD_ROLE_KEYS.GUITARIST;
  for (const k of allowedRoleKeys) {
    if (body[k] !== undefined) roleFeed[k] = body[k];
    else if (cleanMsg[k] !== undefined) roleFeed[k] = cleanMsg[k];
  }

  if (srcRoleFeeds) {
    const explicitSlice = srcRoleFeeds[role] || srcRoleFeeds[role.toLowerCase()] || null;
    if (explicitSlice && typeof explicitSlice === 'object' && !Array.isArray(explicitSlice)) {
      for (const k of Object.keys(explicitSlice)) {
        if (!FORBIDDEN_GLASSES_FRAME_KEYS.has(k)) {
          roleFeed[k] = explicitSlice[k];
        }
      }
    }
  }

  const shapedCore = {};
  if (isSoloModePassThrough) {
    for (const k of Object.keys(body)) {
      if (k === 'roleFeeds' || k === 'feedsByRole' || k === 'targetRole' || k === 'targetRoles') continue;
      if (!FORBIDDEN_GLASSES_FRAME_KEYS.has(k)) shapedCore[k] = body[k];
    }
  } else {
    for (const k of BAND_HUD_SHARED_KEYS) {
      if (body[k] !== undefined) shapedCore[k] = body[k];
      else if (cleanMsg[k] !== undefined) shapedCore[k] = cleanMsg[k];
    }
    Object.assign(shapedCore, roleFeed);
  }

  shapedCore.type = String(cleanMsg.type || body.type || 'LL_GLASSES_HUD_UPDATE');
  if (cleanMsg.seq !== undefined) shapedCore.seq = cleanMsg.seq;
  shapedCore.ts = Number(cleanMsg.ts || body.ts) || Date.now();
  shapedCore.bandRole = role;
  shapedCore.allowedFeeds = feeds;
  shapedCore.feedSummary = feedSummary;
  shapedCore.roleFeed = roleFeed;
  shapedCore.privacy = { ramOnly: true, zeroCloudUploads: true, zeroFrameStorage: true };

  if (hasPayloadObj) {
    const innerCopy = Object.assign({}, shapedCore);
    return Object.assign({}, shapedCore, {
      fromClientId: cleanMsg.fromClientId || '',
      fromAppId: cleanMsg.fromAppId || '',
      fromRole: cleanMsg.fromRole || '',
      payload: innerCopy
    });
  }
  return shapedCore;
}

function isAllowedFlyWsHostHeader(rawHostHeader, extraAllowedHosts) {
  if (!rawHostHeader || Array.isArray(rawHostHeader) || typeof rawHostHeader !== 'string') return false;
  const raw = rawHostHeader.trim();
  if (!raw || raw.length > 255 || /[\s,@/\\?#]/.test(raw)) return false;

  // IPv6 authority: [::1]:port
  const ipv6Match = raw.match(/^\[([0-9a-fA-F:.]+)\](?::([1-9]\d{0,4}))?$/);
  if (ipv6Match) {
    if (ipv6Match[2] !== undefined) {
      const p6 = Number(ipv6Match[2]);
      if (p6 < 1 || p6 > 65535) return false;
    }
    const v6 = ipv6Match[1].toLowerCase();
    return v6 === '::1' || v6.startsWith('fe80:') || v6.startsWith('fc') || v6.startsWith('fd');
  }

  const hostPortMatch = raw.match(/^([A-Za-z0-9.-]+)(?::([1-9]\d{0,4}))?$/);
  if (!hostPortMatch) return false;
  if (hostPortMatch[2] !== undefined) {
    const p = Number(hostPortMatch[2]);
    if (p < 1 || p > 65535) return false;
  }
  const host = hostPortMatch[1].toLowerCase();
  if (host === 'localhost') return true;
  if (Array.isArray(extraAllowedHosts) && extraAllowedHosts.some((h) => String(h || '').toLowerCase() === host)) {
    return true;
  }

  // IPv4 loopback / RFC1918 / link-local / CGNAT
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // Official LuthierLabs production & Fly edge domains
  if (
    host === 'luthierlabs-suite.fly.dev' ||
    /^[a-z0-9-]+\.fly\.dev$/.test(host) ||
    host === 'luthierlabs.app' ||
    /^[a-z0-9-]+\.luthierlabs\.app$/.test(host) ||
    host === 'luthierlabsllc.github.io'
  ) {
    return true;
  }
  return false;
}

function verifyWsPinHmacToken(secretStr, hmacCandidate) {
  const secret = String(secretStr == null ? '' : secretStr).trim();
  const raw = String(hmacCandidate == null ? '' : hmacCandidate).trim();
  if (!secret || !raw.startsWith('hmac:')) return false;
  const parts = raw.split(':');
  if (parts.length !== 3) return false;
  const nonce = parts[1];
  const hexSig = parts[2].toLowerCase();
  if (!/^[A-Za-z0-9_-]{4,48}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(hexSig)) return false;
  const expectedHex = crypto.createHmac('sha256', Buffer.from(secret, 'utf8')).update(nonce).digest('hex');
  const a = Buffer.from(hexSig, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const NO_CACHE_BASENAMES = new Set([
  'sw.js',
  'index.html',
  'quartet-hub.html',
  'glasses-hud.html',
  'manifest.webmanifest',
  'store-release.config.json'
]);

const STATIC_CACHE_HOUR_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.ico',
  '.wasm',
  '.woff',
  '.woff2',
  '.wav',
  '.mp3'
]);

const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.webmanifest',
  '.svg',
  '.wasm',
  '.md',
  '.txt',
  '.xml',
  '.musicxml',
  '.nam'
]);

const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.nam': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.musicxml': 'application/xml; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.namb': 'application/octet-stream',
  '.namb2': 'application/octet-stream'
};

const RELEASE_MIME_TYPES = {
  '.apk': 'application/vnd.android.package-archive',
  '.aab': 'application/octet-stream',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.zip': 'application/zip',
  '.onnx': 'application/octet-stream',
  '.namb2': 'application/octet-stream',
  '.json': 'application/json; charset=utf-8',
  '.sha256': 'text/plain; charset=utf-8'
};

const NAMB_HD_V2_MAGIC_U32 = 0x4E414D42; // 'B','M','A','N' LE ("NAMB")
const NAMB_HD_V2_VERSION = 2;

const CRC32_IEEE_TABLE = (function buildCrc32Table() {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function updateNambHdV2Crc32(crcState, chunk, startByteOffset) {
  let c = crcState >>> 0;
  const base = Number(startByteOffset) || 0;
  for (let i = 0; i < chunk.length; i++) {
    const absIdx = base + i;
    const b = (absIdx >= 24 && absIdx < 28) ? 0 : chunk[i];
    c = CRC32_IEEE_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  }
  return c >>> 0;
}

function computeNambHdV2Crc32(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) return 0;
  const c = updateNambHdV2Crc32(0xFFFFFFFF, buf, 0);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function validateNambHdV2WireHeader(headOrFullBuf, totalSizeBytes, computedCrc32) {
  const buf = Buffer.isBuffer(headOrFullBuf)
    ? headOrFullBuf
    : (headOrFullBuf instanceof Uint8Array ? Buffer.from(headOrFullBuf.buffer, headOrFullBuf.byteOffset, headOrFullBuf.byteLength) : null);
  const totalBytes = Number(totalSizeBytes);
  if (!buf || buf.length < 32 || !Number.isFinite(totalBytes) || totalBytes < 32) {
    return { valid: false, error: 'NAMB-HD v2 binary too small (< 32 bytes)' };
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== NAMB_HD_V2_MAGIC_U32) {
    return { valid: false, error: `Invalid NAMB-HD v2 magic: 0x${magic.toString(16)}` };
  }
  const version = buf.readUInt32LE(4);
  if (version !== NAMB_HD_V2_VERSION) {
    return { valid: false, error: `Unsupported NAMB-HD version: ${version} (expected 2)` };
  }
  const jsonOffset = buf.readUInt32LE(8);
  const weightsOffset = buf.readUInt32LE(12);
  const totalWeights = buf.readUInt32LE(16);
  const storedCrc = buf.readUInt32LE(24);
  const filmWeightCount = buf.readUInt32LE(28);
  if (jsonOffset !== 32) {
    return { valid: false, error: `Invalid NAMB-HD v2 jsonOffset: ${jsonOffset}` };
  }
  if (weightsOffset < 32 || (weightsOffset & 15) !== 0 || weightsOffset > totalBytes) {
    return { valid: false, error: `Invalid NAMB-HD v2 weightsOffset: ${weightsOffset}` };
  }
  if (totalWeights <= 0 || filmWeightCount > totalWeights) {
    return { valid: false, error: `Invalid NAMB-HD v2 weight counts (total=${totalWeights}, film=${filmWeightCount})` };
  }
  const expectedBytes = weightsOffset + totalWeights * 2;
  if (totalBytes !== expectedBytes) {
    return { valid: false, error: `NAMB-HD v2 byte length mismatch (got ${totalBytes}, expected ${expectedBytes})` };
  }
  let actualCrc = null;
  if (typeof computedCrc32 === 'number' && Number.isFinite(computedCrc32)) {
    actualCrc = computedCrc32 >>> 0;
  } else if (buf.length === totalBytes) {
    actualCrc = computeNambHdV2Crc32(buf);
  }
  if (actualCrc !== null && actualCrc !== storedCrc) {
    return {
      valid: false,
      error: `NAMB-HD v2 CRC-32 mismatch (stored 0x${storedCrc.toString(16)}, calc 0x${actualCrc.toString(16)})`
    };
  }
  return {
    valid: true,
    error: '',
    version,
    weightsOffset,
    totalWeights,
    filmWeightCount,
    crc32: storedCrc
  };
}

function validateOnnxWireHeader(headBuf, totalSizeBytes) {
  if (!Buffer.isBuffer(headBuf) || headBuf.length < 16 || Number(totalSizeBytes) < 16) {
    return { valid: false, error: 'ONNX binary too small (< 16 bytes)' };
  }
  const asciiHead = headBuf.subarray(0, 16).toString('utf8').trimStart();
  if (asciiHead.startsWith('<') || asciiHead.startsWith('{') || asciiHead.startsWith('[')) {
    return { valid: false, error: 'Invalid ONNX binary header (text/HTML/JSON payload rejected)' };
  }
  const fieldNum = headBuf[0] >> 3;
  const wireType = headBuf[0] & 0x07;
  if (fieldNum < 1 || fieldNum > 16 || (wireType !== 0 && wireType !== 2)) {
    return { valid: false, error: 'Invalid ONNX protobuf wire tag' };
  }
  if (headBuf[0] === 0x08 && (headBuf[1] < 1 || headBuf[1] > 32)) {
    return { valid: false, error: `Unsupported ONNX ir_version: ${headBuf[1]}` };
  }
  return { valid: true, error: '' };
}

function isValidSegment(seg) {
  if (typeof seg !== 'string' || !seg.length || seg.length > 200) return false;
  if (seg === '.' || seg === '..' || seg.includes('..') || seg.startsWith('.')) return false;
  return SAFE_SEGMENT_RE.test(seg);
}

function verifyBearerToken(authHeader, expectedSecret) {
  if (typeof expectedSecret !== 'string' || expectedSecret.length === 0) return false;
  if (typeof authHeader !== 'string' || authHeader.length === 0) return false;
  const m = authHeader.match(/^Bearer\s+([^\s]+)$/i);
  if (!m || !m[1]) return false;
  const providedDigest = crypto.createHash('sha256').update(m[1], 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedSecret, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return null;
  const raw = rangeHeader.trim();
  if (!/^bytes=/i.test(raw)) return null;
  const spec = raw.slice(6).trim();
  if (!spec || spec.includes(',')) return { unsatisfiable: true };
  const m = spec.match(/^(\d*)-(\d*)$/);
  if (!m) return { unsatisfiable: true };

  const startStr = m[1];
  const endStr = m[2];
  if (startStr === '' && endStr === '') return { unsatisfiable: true };
  if (totalSize <= 0) return { unsatisfiable: true };

  let start;
  let end;
  if (startStr === '') {
    const suffixLen = parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { unsatisfiable: true };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    end = endStr === '' ? (totalSize - 1) : parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { unsatisfiable: true };
    if (start < 0 || start >= totalSize || start > end) return { unsatisfiable: true };
    if (end >= totalSize) end = totalSize - 1;
  }
  return { start, end };
}

function atomicRenameSync(tempPath, destPath) {
  try {
    fs.renameSync(tempPath, destPath);
  } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EEXIST') && fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
      fs.renameSync(tempPath, destPath);
      return;
    }
    throw err;
  }
}

function safeUnlinkSync(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

function applySecurityHeaders(res) {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
}

function sendJson(res, statusCode, payload, extraHeaders) {
  if (res.headersSent) return;
  applySecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (!res.getHeader('Cache-Control')) {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.setHeader('Content-Length', String(body.length));
  res.writeHead(statusCode);
  res.end(body);
}

function acceptsGzip(req) {
  const ae = String((req && req.headers && req.headers['accept-encoding']) || '');
  return /\bgzip\b/i.test(ae);
}

function computeFileEtag(filePath, stat) {
  const sidecar = filePath + '.sha256';
  try {
    if (fs.existsSync(sidecar)) {
      const firstToken = fs.readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0];
      if (/^[0-9a-f]{12,64}$/i.test(firstToken)) {
        return '"' + firstToken.slice(0, 16).toLowerCase() + '-' + stat.size + '"';
      }
    }
  } catch (_) {}
  return '"' + stat.size.toString(16) + '-' + Math.trunc(stat.mtimeMs).toString(16) + '"';
}

function encodeWsFrame(opcode, payloadBuf) {
  const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, data]);
}

function buildWsCloseFrame(code) {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16BE(code || 1000, 0);
  return encodeWsFrame(0x8, buf);
}

function tryConsumeWsFrames(recvBuf, maxPayloadBytes, onFrame) {
  let buf = recvBuf;
  while (buf.length >= 2) {
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    if (rsv !== 0) {
      const err = new Error('Unsupported WebSocket RSV bits');
      err.wsCloseCode = 1002;
      throw err;
    }
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
      if (buf.length < 4) break;
      payloadLen = buf.readUInt16BE(2);
      offset = 4;
    } else if (payloadLen === 127) {
      if (buf.length < 10) break;
      const hi = buf.readUInt32BE(2);
      const lo = buf.readUInt32BE(6);
      payloadLen = hi * 4294967296 + lo;
      offset = 10;
    }

    if (!Number.isFinite(payloadLen) || payloadLen < 0 || payloadLen > maxPayloadBytes) {
      const err = new Error('WebSocket frame exceeds max size');
      err.wsCloseCode = 1009;
      throw err;
    }

    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4 + payloadLen) break;
      maskKey = buf.subarray(offset, offset + 4);
      offset += 4;
    } else if (buf.length < offset + payloadLen) {
      break;
    }

    const payload = Buffer.allocUnsafe(payloadLen);
    if (masked) {
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = buf[offset + i] ^ maskKey[i & 3];
      }
    } else {
      buf.copy(payload, 0, offset, offset + payloadLen);
    }

    buf = buf.subarray(offset + payloadLen);
    if (onFrame(opcode, payload, fin, masked) === false) {
      return Buffer.alloc(0);
    }
  }
  return buf;
}

function createFlyEdgeServer(opts) {
  const o = opts || {};
  const publicDir = path.resolve(o.publicDir || path.join(__dirname, '..', 'public'));
  const releasesDir = path.resolve(o.releasesDir || process.env.LL_RELEASES_DIR || '/data/releases');
  const modelsV1Dir = path.resolve(o.modelsDir || path.join(releasesDir, 'models', 'v1'));
  const modelsNambHdV2Dir = path.resolve(o.nambHdDir || path.join(releasesDir, 'models', 'namb-hd-v2'));
  const handoffsDir = path.resolve(o.handoffsDir || process.env.LL_HANDOFFS_DIR || path.join(releasesDir, '.handoffs'));
  const maxUploadBytes = Math.max(1024, Number(o.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES);
  const maxModelPackBytes = Math.max(1024, Number(o.maxModelPackBytes) || DEFAULT_MAX_MODEL_PACK_BYTES);
  const maxModelsTotalBytes = Math.max(maxModelPackBytes, Number(o.maxModelsTotalBytes) || DEFAULT_MAX_MODELS_TOTAL_BYTES);
  const maxNambHdTotalBytes = Math.max(1024, Number(o.maxNambHdTotalBytes) || DEFAULT_MAX_NAMB_HD_TOTAL_BYTES);
  const maxNambHdFileBytes = Math.min(maxNambHdTotalBytes, Math.max(1024, Number(o.maxNambHdFileBytes) || DEFAULT_MAX_NAMB_HD_FILE_BYTES));
  const maxManifestBytes = Math.max(1024, Number(o.maxManifestBytes) || DEFAULT_MAX_MANIFEST_BYTES);
  const maxHandoffBytes = Math.max(1024, Number(o.maxHandoffBytes) || DEFAULT_MAX_HANDOFF_BYTES);
  const handoffMaxFiles = Math.max(10, Number(o.handoffMaxFiles) || DEFAULT_HANDOFF_MAX_FILES);
  const handoffMaxPerIp = Math.max(1, Number(o.handoffMaxPerIp) || 10);
  const handoffDefaultTtlMs = Math.max(100, Number(o.handoffDefaultTtlMs) || DEFAULT_HANDOFF_TTL_MS);
  const handoffRateWindowMs = Math.max(1000, Number(o.handoffRateWindowMs) || (10 * 60 * 1000));
  const handoffRateLimits = Object.assign({ POST: 15, GET: 30, DELETE: 30 }, o.handoffRateLimits || {});
  const maxWsPayloadBytes = Math.max(1024, Number(o.maxWsPayloadBytes) || DEFAULT_MAX_WS_PAYLOAD_BYTES);
  const maxWsBackpressureBytes = Math.max(64 * 1024, Number(o.maxWsBackpressureBytes) || (2 * 1024 * 1024));
  const maxWsTotalSockets = Math.max(8, Number(o.maxWsTotalSockets) || 1024);
  const maxWsRooms = Math.max(4, Number(o.maxWsRooms) || 512);
  const maxWsPeersPerRoom = Math.max(2, Number(o.maxWsPeersPerRoom) || 16);
  const maxWsPerIp = Math.max(2, Number(o.maxWsPerIp) || 24);
  const wsCleanupIntervalMs = Math.max(250, Number(o.wsCleanupIntervalMs) || 30000);
  const wsIdleTimeoutMs = Math.max(5000, Number(o.wsIdleTimeoutMs) || 120000);
  const wsHalfCloseTimeoutMs = Math.max(50, Number(o.wsHalfCloseTimeoutMs) || 1000);
  const handoffCleanupIntervalMs = Math.max(1000, Number(o.handoffCleanupIntervalMs) || (15 * 60 * 1000));
  const maxRateBuckets = Math.max(64, Number(o.maxRateBuckets) || 4000);
  const handoffRateBuckets = new Map();
  const handoffIndex = new Map(); // slotId -> { fp, createdAt, expiresAt, ownerIp, deleteTokenHash }
  let handoffIndexHydrated = false;
  const wsSocketsByIp = new Map(); // ip -> Set<client>
  const halfClosingSockets = new Set(); // sockets sent WS close FIN awaiting peer FIN/destroy

  function isTrustedWsOrigin(originHeader) {
    if (!originHeader || typeof originHeader !== 'string') return false;
    const orig = originHeader.trim();
    if (/^capacitor:\/\/localhost$/i.test(orig)) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|luthierlabs-suite\.fly\.dev|luthierlabsllc\.github\.io|(?:[a-z0-9-]+\.)?luthierlabs\.app)(:\d+)?$/i.test(orig);
  }

  function sha256Hex(str) {
    return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
  }

  function timingSafeHexEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 64 || b.length !== 64) return false;
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  }

  function getPublishToken() {
    if (o.publishToken !== undefined) return String(o.publishToken || '');
    return String(process.env.LL_FLY_PUBLISH_TOKEN || '');
  }

  function serveStaticOrManifestFile(req, res, filePath, stat, mimeType, cacheControl, extraHeaders, allowGzip) {
    applySecurityHeaders(res);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', cacheControl);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    const useGzip = Boolean(allowGzip && stat.size >= GZIP_MIN_BYTES && acceptsGzip(req));
    if (allowGzip) {
      res.setHeader('Vary', 'Accept-Encoding');
    }
    if (useGzip) {
      res.setHeader('Content-Encoding', 'gzip');
      res.writeHead(200);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      pipeline(fs.createReadStream(filePath), zlib.createGzip(), res, () => {});
      return;
    }

    res.setHeader('Content-Length', String(stat.size));
    res.writeHead(200);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath), res, () => {});
  }

  function handleGetReleaseAsset(req, res, tag, fileName) {
    if (!isValidSegment(tag) || !isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid release tag or filename' });
    }
    const filePath = path.resolve(releasesDir, tag, fileName);
    if (!filePath.startsWith(releasesDir + path.sep)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid release path' });
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (_) {
      return sendJson(res, 404, { ok: false, error: 'Release asset not found' });
    }
    if (!stat.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'Release asset not found' });
    }

    const ext = path.extname(fileName).toLowerCase();
    const mimeType = RELEASE_MIME_TYPES[ext] || 'application/octet-stream';
    const etag = computeFileEtag(filePath, stat);

    const lastModifiedStr = stat.mtime.toUTCString();
    applySecurityHeaders(res);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', lastModifiedStr);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

    const inm = req.headers['if-none-match'];
    if (inm) {
      const inmRaw = String(inm).trim();
      const inmMatched = inmRaw === '*' || inmRaw.split(',').some((tok) => {
        const cleanTok = tok.trim().replace(/^W\//i, '');
        return cleanTok === etag;
      });
      if (inmMatched) {
        res.writeHead(304);
        res.end();
        return;
      }
    }

    const rangeHeader = req.headers.range;
    const ifRangeRaw = String(req.headers['if-range'] || '').trim();
    const allowRange = !ifRangeRaw || (
      !ifRangeRaw.startsWith('W/') &&
      !ifRangeRaw.startsWith('w/') &&
      (ifRangeRaw === etag || ifRangeRaw === lastModifiedStr)
    );
    if (rangeHeader && allowRange) {
      const range = parseByteRange(rangeHeader, stat.size);
      if (range && range.unsatisfiable) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.setHeader('Content-Length', '0');
        res.writeHead(416);
        res.end();
        return;
      }
      if (range) {
        const chunkLen = range.end - range.start + 1;
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
        res.setHeader('Content-Length', String(chunkLen));
        res.writeHead(206);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        pipeline(fs.createReadStream(filePath, { start: range.start, end: range.end }), res, () => {});
        return;
      }
    }

    res.setHeader('Content-Length', String(stat.size));
    res.writeHead(200);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath), res, () => {});
  }

  function handlePutAdminRelease(req, res, tag, fileName) {
    if (!verifyBearerToken(req.headers.authorization, getPublishToken())) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' }, {
        'WWW-Authenticate': 'Bearer realm="luthierlabs-fly-admin"'
      });
    }
    if (!isValidSegment(tag) || !isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid release tag or filename' });
    }
    const declaredLen = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : null;
    if (declaredLen !== null && (!Number.isFinite(declaredLen) || declaredLen < 0)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid Content-Length' });
    }
    if (declaredLen !== null && declaredLen > maxUploadBytes) {
      req.resume();
      return sendJson(res, 413, { ok: false, error: 'Upload exceeds 300 MB limit' }, { Connection: 'close' });
    }

    const expectedShaRaw = String(req.headers['x-expected-sha256'] || '').trim().toLowerCase();
    if (expectedShaRaw && !/^(?:[0-9a-f]{12}|[0-9a-f]{64})$/.test(expectedShaRaw)) {
      req.resume();
      return sendJson(res, 422, { ok: false, error: 'Invalid x-expected-sha256 header format' });
    }

    const tagDir = path.resolve(releasesDir, tag);
    if (!tagDir.startsWith(releasesDir + path.sep)) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Invalid release directory' });
    }
    fs.mkdirSync(tagDir, { recursive: true });

    const destPath = path.join(tagDir, fileName);
    const randSuffix = crypto.randomBytes(4).toString('hex');
    const tempPath = `${destPath}.part-${process.pid}-${Date.now()}-${randSuffix}`;

    const hash = crypto.createHash('sha256');
    const outStream = fs.createWriteStream(tempPath);
    let sizeBytes = 0;
    let settled = false;

    function abortUpload(statusCode, message, extra) {
      if (settled) return;
      settled = true;
      try { outStream.destroy(); } catch (_) {}
      safeUnlinkSync(tempPath);
      if (statusCode) {
        const extraHdrs = Object.assign({}, extra || {});
        if (statusCode === 413) extraHdrs.Connection = 'close';
        sendJson(res, statusCode, { ok: false, error: message }, extraHdrs);
      }
    }

    req.on('data', (chunk) => {
      if (settled) return;
      sizeBytes += chunk.length;
      if (sizeBytes > maxUploadBytes) {
        req.pause();
        abortUpload(413, 'Upload exceeds 300 MB limit');
        req.resume();
        return;
      }
      hash.update(chunk);
      if (!outStream.write(chunk)) {
        req.pause();
      }
    });

    outStream.on('drain', () => {
      if (!settled) req.resume();
    });

    req.on('aborted', () => {
      abortUpload(0, 'Client aborted upload');
    });

    req.on('error', () => {
      abortUpload(400, 'Upload stream error');
    });

    outStream.on('error', () => {
      abortUpload(500, 'Disk write error');
    });

    req.on('end', () => {
      if (settled) return;
      outStream.end();
    });

    outStream.on('close', () => {
      if (settled) {
        safeUnlinkSync(tempPath);
        safeUnlinkSync(`${tempPath}.sha256`);
        return;
      }
      if (!req.complete) {
        abortUpload(400, 'Incomplete upload stream');
        safeUnlinkSync(tempPath);
        return;
      }
      settled = true;
      const sha256 = hash.digest('hex');
      const sha256Short = sha256.slice(0, 12);

      if (expectedShaRaw) {
        const matched = expectedShaRaw.length === 64
          ? (sha256 === expectedShaRaw)
          : (sha256Short === expectedShaRaw);
        if (!matched) {
          safeUnlinkSync(tempPath);
          return sendJson(res, 422, {
            ok: false,
            error: 'SHA-256 verification failed',
            expected: expectedShaRaw,
            actual: expectedShaRaw.length === 64 ? sha256 : sha256Short
          });
        }
      }

      const tempShaPath = `${tempPath}.sha256`;
      try {
        fs.writeFileSync(tempShaPath, `${sha256}  ${fileName}\n`, 'utf8');
        atomicRenameSync(tempPath, destPath);
        atomicRenameSync(tempShaPath, `${destPath}.sha256`);
      } catch (_) {
        safeUnlinkSync(tempPath);
        safeUnlinkSync(tempShaPath);
        return sendJson(res, 500, { ok: false, error: 'Failed to finalize release file' });
      }

      const sizeMb = (sizeBytes / 1048576).toFixed(2);
      return sendJson(res, 200, {
        ok: true,
        tag,
        fileName,
        sizeBytes,
        sizeMb,
        sha256,
        sha256Short
      });
    });
  }

  const inFlightModelUploads = new Map();
  let nextModelUploadSeq = 1;

  function computeInFlightOtherOnnxBytes(excludeFileName, excludeUploadId) {
    let sum = 0;
    for (const [uid, info] of inFlightModelUploads.entries()) {
      if (uid === excludeUploadId) continue;
      if (!info || !info.isOnnx) continue;
      if (excludeFileName && info.fileName === excludeFileName) continue;
      sum += Math.max(0, Number(info.reservedBytes) || 0);
    }
    return sum;
  }

  function computeModelsOnnxQuotaBytes(excludeFileName) {
    if (!fs.existsSync(modelsV1Dir)) return 0;
    let sum = 0;
    try {
      for (const name of fs.readdirSync(modelsV1Dir)) {
        if (name === excludeFileName) continue;
        if (!name.toLowerCase().endsWith('.onnx')) continue;
        try {
          const st = fs.statSync(path.join(modelsV1Dir, name));
          if (st.isFile()) sum += st.size;
        } catch (_) {}
      }
    } catch (_) {}
    return sum;
  }

  function readSidecarSha256Hex(filePath) {
    const sidecar = filePath + '.sha256';
    try {
      if (fs.existsSync(sidecar)) {
        const tok = fs.readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0];
        if (/^[0-9a-f]{64}$/i.test(tok)) return tok.toLowerCase();
      }
    } catch (_) {}
    return '';
  }

  function handleGetModelV1Asset(req, res, fileName) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, ETag, X-Model-SHA256'
    };
    if (!isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid model filename' }, cors);
    }
    const ext = path.extname(fileName).toLowerCase();
    if (ext !== '.onnx' && ext !== '.json' && ext !== '.sha256') {
      return sendJson(res, 400, { ok: false, error: 'Unsupported model asset extension' }, cors);
    }
    const filePath = path.resolve(modelsV1Dir, fileName);
    if (!filePath.startsWith(modelsV1Dir + path.sep)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid model path' }, cors);
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (_) {
      return sendJson(res, 404, { ok: false, error: 'Model pack not found' }, cors);
    }
    if (!stat.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'Model pack not found' }, cors);
    }

    const mimeType = RELEASE_MIME_TYPES[ext] || 'application/octet-stream';
    const sha256HexVal = readSidecarSha256Hex(filePath);
    const etag = sha256HexVal ? `"${sha256HexVal}"` : computeFileEtag(filePath, stat);
    const lastModifiedStr = stat.mtime.toUTCString();
    const cacheControl = ext === '.onnx'
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=60, must-revalidate';

    applySecurityHeaders(res);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', lastModifiedStr);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, ETag, X-Model-SHA256');
    if (sha256HexVal) {
      res.setHeader('X-Model-SHA256', sha256HexVal);
    }
    if (ext === '.onnx') {
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    }

    const inm = req.headers['if-none-match'];
    if (inm) {
      const inmRaw = String(inm).trim();
      const inmMatched = inmRaw === '*' || inmRaw.split(',').some((tok) => {
        const cleanTok = tok.trim().replace(/^W\//i, '');
        return cleanTok === etag;
      });
      if (inmMatched) {
        res.writeHead(304);
        res.end();
        return;
      }
    }

    const rangeHeader = req.headers.range;
    const ifRangeRaw = String(req.headers['if-range'] || '').trim();
    const allowRange = !ifRangeRaw || (
      !ifRangeRaw.startsWith('W/') &&
      !ifRangeRaw.startsWith('w/') &&
      (ifRangeRaw === etag || ifRangeRaw === lastModifiedStr)
    );
    if (rangeHeader && allowRange) {
      const range = parseByteRange(rangeHeader, stat.size);
      if (range && range.unsatisfiable) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.setHeader('Content-Length', '0');
        res.writeHead(416);
        res.end();
        return;
      }
      if (range) {
        const chunkLen = range.end - range.start + 1;
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
        res.setHeader('Content-Length', String(chunkLen));
        res.writeHead(206);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        pipeline(fs.createReadStream(filePath, { start: range.start, end: range.end }), res, () => {});
        return;
      }
    }

    res.setHeader('Content-Length', String(stat.size));
    res.writeHead(200);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath), res, () => {});
  }

  function handlePutPublishModelV1(req, res, fileName) {
    if (!verifyBearerToken(req.headers.authorization, getPublishToken())) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' }, {
        'WWW-Authenticate': 'Bearer realm="luthierlabs-fly-admin"'
      });
    }
    if (!isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid model filename' });
    }
    const ext = path.extname(fileName).toLowerCase();
    const isOnnx = ext === '.onnx';
    const isManifestJson = fileName === 'models-manifest.json';
    if (!isOnnx && !isManifestJson) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Only .onnx packs and models-manifest.json are permitted in /models/v1/' });
    }

    const perFileLimit = isManifestJson ? Math.min(maxManifestBytes, 1024 * 1024) : maxModelPackBytes;
    const uploadId = nextModelUploadSeq++;
    const existingOtherOnnxBytes = isOnnx ? computeModelsOnnxQuotaBytes(fileName) : 0;
    const reservedOtherOnnxBytes = isOnnx ? computeInFlightOtherOnnxBytes(fileName, uploadId) : 0;

    const declaredLen = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : null;
    if (declaredLen !== null && (!Number.isFinite(declaredLen) || declaredLen < 0)) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Invalid Content-Length' });
    }
    if (declaredLen !== null && declaredLen > perFileLimit) {
      req.resume();
      return sendJson(res, 413, {
        ok: false,
        error: `Model pack exceeds ${(perFileLimit / 1048576).toFixed(0)} MB per-pack Fly limit (host >50 MB FP16 packs on GitHub Releases)`
      }, { Connection: 'close' });
    }
    if (isOnnx && declaredLen !== null && (existingOtherOnnxBytes + reservedOtherOnnxBytes + declaredLen) > maxModelsTotalBytes) {
      req.resume();
      return sendJson(res, 413, {
        ok: false,
        error: `Total /models/v1/ quota (${(maxModelsTotalBytes / 1048576).toFixed(0)} MB) exceeded`
      }, { Connection: 'close' });
    }

    const expectedShaRaw = String(req.headers['x-expected-sha256'] || '').trim().toLowerCase();
    if (expectedShaRaw && !/^(?:[0-9a-f]{12}|[0-9a-f]{64})$/.test(expectedShaRaw)) {
      req.resume();
      return sendJson(res, 422, { ok: false, error: 'Invalid x-expected-sha256 header format' });
    }

    const destPath = path.resolve(modelsV1Dir, fileName);
    if (!destPath.startsWith(modelsV1Dir + path.sep)) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Invalid model directory' });
    }
    fs.mkdirSync(modelsV1Dir, { recursive: true });

    const flightState = {
      fileName,
      isOnnx,
      reservedBytes: isOnnx && declaredLen !== null ? declaredLen : 0
    };
    if (isOnnx) {
      inFlightModelUploads.set(uploadId, flightState);
    }

    const randSuffix = crypto.randomBytes(4).toString('hex');
    const tempPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${randSuffix}`;
    const tempShaPath = `${tempPath}.sha256`;
    const hash = crypto.createHash('sha256');
    const outStream = fs.createWriteStream(tempPath);
    const headScratch = Buffer.alloc(16);
    let headFilled = 0;
    let sizeBytes = 0;
    let settled = false;

    function releaseFlightAndTemp() {
      inFlightModelUploads.delete(uploadId);
      safeUnlinkSync(tempPath);
      safeUnlinkSync(tempShaPath);
    }

    function abortModelUpload(statusCode, message) {
      if (settled) return;
      settled = true;
      inFlightModelUploads.delete(uploadId);
      try { outStream.destroy(); } catch (_) {}
      safeUnlinkSync(tempPath);
      safeUnlinkSync(tempShaPath);
      if (statusCode) {
        const extraHdrs = statusCode === 413 ? { Connection: 'close' } : {};
        sendJson(res, statusCode, { ok: false, error: message }, extraHdrs);
      }
    }

    req.on('data', (chunk) => {
      if (settled) return;
      sizeBytes += chunk.length;
      if (isOnnx && sizeBytes > flightState.reservedBytes) {
        flightState.reservedBytes = sizeBytes;
      }
      if (sizeBytes > perFileLimit) {
        req.pause();
        abortModelUpload(413, `Model pack exceeds ${(perFileLimit / 1048576).toFixed(0)} MB per-pack Fly limit`);
        req.resume();
        return;
      }
      if (isOnnx) {
        const dynamicUsed = computeModelsOnnxQuotaBytes(fileName) + computeInFlightOtherOnnxBytes(fileName, uploadId) + sizeBytes;
        if (dynamicUsed > maxModelsTotalBytes) {
          req.pause();
          abortModelUpload(413, `Total /models/v1/ quota (${(maxModelsTotalBytes / 1048576).toFixed(0)} MB) exceeded`);
          req.resume();
          return;
        }
      }
      if (headFilled < 16) {
        const toCopy = Math.min(16 - headFilled, chunk.length);
        chunk.copy(headScratch, headFilled, 0, toCopy);
        headFilled += toCopy;
      }
      hash.update(chunk);
      if (!outStream.write(chunk)) {
        req.pause();
      }
    });

    outStream.on('drain', () => {
      if (!settled) req.resume();
    });
    req.on('aborted', () => abortModelUpload(0, 'Client aborted upload'));
    req.on('error', () => abortModelUpload(400, 'Upload stream error'));
    outStream.on('error', () => abortModelUpload(500, 'Disk write error'));
    req.on('end', () => {
      if (!settled) outStream.end();
    });

    outStream.on('close', () => {
      if (settled) {
        releaseFlightAndTemp();
        return;
      }
      if (!req.complete) {
        abortModelUpload(400, 'Incomplete upload stream');
        releaseFlightAndTemp();
        return;
      }
      settled = true;

      if (isOnnx) {
        const hdrCheck = validateOnnxWireHeader(headScratch.subarray(0, headFilled), sizeBytes);
        if (!hdrCheck.valid) {
          releaseFlightAndTemp();
          return sendJson(res, 422, { ok: false, error: hdrCheck.error });
        }
      } else if (isManifestJson) {
        try {
          const parsed = JSON.parse(fs.readFileSync(tempPath, 'utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            releaseFlightAndTemp();
            return sendJson(res, 422, { ok: false, error: 'models-manifest.json must be a JSON object' });
          }
        } catch (_) {
          releaseFlightAndTemp();
          return sendJson(res, 400, { ok: false, error: 'Malformed models-manifest.json' });
        }
      }

      const sha256 = hash.digest('hex');
      const sha256Short = sha256.slice(0, 12);
      if (expectedShaRaw) {
        const matched = expectedShaRaw.length === 64
          ? (sha256 === expectedShaRaw)
          : (sha256Short === expectedShaRaw);
        if (!matched) {
          releaseFlightAndTemp();
          return sendJson(res, 422, {
            ok: false,
            error: 'SHA-256 verification failed',
            expected: expectedShaRaw,
            actual: expectedShaRaw.length === 64 ? sha256 : sha256Short
          });
        }
      }

      // Atomic synchronous quota re-check right before rename (eliminates concurrent TOCTOU races)
      if (isOnnx) {
        const committedOtherBytes = computeModelsOnnxQuotaBytes(fileName);
        if ((committedOtherBytes + sizeBytes) > maxModelsTotalBytes) {
          releaseFlightAndTemp();
          return sendJson(res, 413, {
            ok: false,
            error: `Total /models/v1/ quota (${(maxModelsTotalBytes / 1048576).toFixed(0)} MB) exceeded`
          }, { Connection: 'close' });
        }
      }

      try {
        fs.writeFileSync(tempShaPath, `${sha256}  ${fileName}\n`, 'utf8');
        atomicRenameSync(tempPath, destPath);
        atomicRenameSync(tempShaPath, `${destPath}.sha256`);
        inFlightModelUploads.delete(uploadId);
      } catch (_) {
        releaseFlightAndTemp();
        return sendJson(res, 500, { ok: false, error: 'Failed to finalize model pack file' });
      }

      return sendJson(res, 200, {
        ok: true,
        fileName,
        urlPath: `/models/v1/${fileName}`,
        sizeBytes,
        sizeMb: (sizeBytes / 1048576).toFixed(2),
        totalModelsBytes: computeModelsOnnxQuotaBytes(''),
        sha256,
        sha256Short
      });
    });
  }

  const inFlightNambHdUploads = new Map();
  let nextNambHdUploadSeq = 1;

  function computeInFlightOtherNambHdBytes(excludeFileName, excludeUploadId) {
    let sum = 0;
    for (const [uid, info] of inFlightNambHdUploads.entries()) {
      if (uid === excludeUploadId) continue;
      if (!info || !info.isNamb2) continue;
      if (excludeFileName && info.fileName === excludeFileName) continue;
      sum += Math.max(0, Number(info.reservedBytes) || 0);
    }
    return sum;
  }

  function computeNambHdQuotaBytes(excludeFileName) {
    if (!fs.existsSync(modelsNambHdV2Dir)) return 0;
    let sum = 0;
    try {
      for (const name of fs.readdirSync(modelsNambHdV2Dir)) {
        if (name === excludeFileName) continue;
        if (!name.toLowerCase().endsWith('.namb2')) continue;
        try {
          const st = fs.statSync(path.join(modelsNambHdV2Dir, name));
          if (st.isFile()) sum += st.size;
        } catch (_) {}
      }
    } catch (_) {}
    return sum;
  }

  function handleGetModelNambHdV2Asset(req, res, fileName) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range, ETag, X-Model-SHA256'
    };
    if (!isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid NAMB-HD model filename' }, cors);
    }
    const ext = path.extname(fileName).toLowerCase();
    if (ext !== '.namb2' && ext !== '.json' && ext !== '.sha256') {
      return sendJson(res, 400, { ok: false, error: 'Unsupported NAMB-HD asset extension' }, cors);
    }
    const filePath = path.resolve(modelsNambHdV2Dir, fileName);
    if (!filePath.startsWith(modelsNambHdV2Dir + path.sep)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid NAMB-HD model path' }, cors);
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (_) {
      return sendJson(res, 404, { ok: false, error: 'NAMB-HD model asset not found' }, cors);
    }
    if (!stat.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'NAMB-HD model asset not found' }, cors);
    }

    const mimeType = RELEASE_MIME_TYPES[ext] || 'application/octet-stream';
    const sha256HexVal = readSidecarSha256Hex(filePath);
    const etag = sha256HexVal ? `"${sha256HexVal}"` : computeFileEtag(filePath, stat);
    const lastModifiedStr = stat.mtime.toUTCString();
    const cacheControl = ext === '.namb2'
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=60, must-revalidate';

    applySecurityHeaders(res);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    res.setHeader('Last-Modified', lastModifiedStr);
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, ETag, X-Model-SHA256');
    if (sha256HexVal) {
      res.setHeader('X-Model-SHA256', sha256HexVal);
    }
    if (ext === '.namb2') {
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    }

    const inm = req.headers['if-none-match'];
    if (inm) {
      const inmRaw = String(inm).trim();
      const inmMatched = inmRaw === '*' || inmRaw.split(',').some((tok) => {
        const cleanTok = tok.trim().replace(/^W\//i, '');
        return cleanTok === etag;
      });
      if (inmMatched) {
        res.writeHead(304);
        res.end();
        return;
      }
    }

    const rangeHeader = req.headers.range;
    const ifRangeRaw = String(req.headers['if-range'] || '').trim();
    const allowRange = !ifRangeRaw || (
      !ifRangeRaw.startsWith('W/') &&
      !ifRangeRaw.startsWith('w/') &&
      (ifRangeRaw === etag || ifRangeRaw === lastModifiedStr)
    );
    if (rangeHeader && allowRange) {
      const range = parseByteRange(rangeHeader, stat.size);
      if (range && range.unsatisfiable) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.setHeader('Content-Length', '0');
        res.writeHead(416);
        res.end();
        return;
      }
      if (range) {
        const chunkLen = range.end - range.start + 1;
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
        res.setHeader('Content-Length', String(chunkLen));
        res.writeHead(206);
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        pipeline(fs.createReadStream(filePath, { start: range.start, end: range.end }), res, () => {});
        return;
      }
    }

    res.setHeader('Content-Length', String(stat.size));
    res.writeHead(200);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(filePath), res, () => {});
  }

  function handlePutPublishModelNambHdV2(req, res, fileName) {
    if (!verifyBearerToken(req.headers.authorization, getPublishToken())) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' }, {
        'WWW-Authenticate': 'Bearer realm="luthierlabs-fly-admin"'
      });
    }
    if (!isValidSegment(fileName)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid NAMB-HD model filename' });
    }
    const ext = path.extname(fileName).toLowerCase();
    const isNamb2 = ext === '.namb2';
    const isManifestJson = fileName === 'namb-hd-v2-manifest.json';
    const isSha256 = ext === '.sha256';
    if (!isNamb2 && !isManifestJson && !isSha256) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Only .namb2 models, namb-hd-v2-manifest.json, and .sha256 files are permitted in /models/namb-hd-v2/' });
    }

    const perFileLimit = isNamb2
      ? maxNambHdFileBytes
      : (isSha256 ? 64 * 1024 : Math.min(maxManifestBytes, 1024 * 1024));
    const uploadId = nextNambHdUploadSeq++;
    const existingOtherBytes = isNamb2 ? computeNambHdQuotaBytes(fileName) : 0;
    const reservedOtherBytes = isNamb2 ? computeInFlightOtherNambHdBytes(fileName, uploadId) : 0;

    const declaredLen = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : null;
    if (declaredLen !== null && (!Number.isFinite(declaredLen) || declaredLen < 0)) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Invalid Content-Length' });
    }
    if (declaredLen !== null && declaredLen > perFileLimit) {
      req.resume();
      return sendJson(res, 413, {
        ok: false,
        error: `NAMB-HD asset exceeds ${(perFileLimit / 1048576).toFixed(2)} MB per-file limit`
      }, { Connection: 'close' });
    }
    if (isNamb2 && declaredLen !== null && (existingOtherBytes + reservedOtherBytes + declaredLen) > maxNambHdTotalBytes) {
      req.resume();
      return sendJson(res, 413, {
        ok: false,
        error: `Total /models/namb-hd-v2/ sub-quota (${(maxNambHdTotalBytes / 1048576).toFixed(2)} MB) exceeded`
      }, { Connection: 'close' });
    }

    const expectedShaRaw = String(req.headers['x-expected-sha256'] || '').trim().toLowerCase();
    if (expectedShaRaw && !/^(?:[0-9a-f]{12}|[0-9a-f]{64})$/.test(expectedShaRaw)) {
      req.resume();
      return sendJson(res, 422, { ok: false, error: 'Invalid x-expected-sha256 header format' });
    }

    const destPath = path.resolve(modelsNambHdV2Dir, fileName);
    if (!destPath.startsWith(modelsNambHdV2Dir + path.sep)) {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'Invalid NAMB-HD model directory' });
    }
    fs.mkdirSync(modelsNambHdV2Dir, { recursive: true });

    const flightState = {
      fileName,
      isNamb2,
      reservedBytes: isNamb2 && declaredLen !== null ? declaredLen : 0
    };
    if (isNamb2) {
      inFlightNambHdUploads.set(uploadId, flightState);
    }

    const randSuffix = crypto.randomBytes(4).toString('hex');
    const tempPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${randSuffix}`;
    const tempShaPath = `${tempPath}.sha256`;
    const hash = crypto.createHash('sha256');
    const outStream = fs.createWriteStream(tempPath);
    const headScratch = Buffer.alloc(32);
    let headFilled = 0;
    let crcState = 0xFFFFFFFF;
    let sizeBytes = 0;
    let settled = false;

    function releaseFlightAndTemp() {
      inFlightNambHdUploads.delete(uploadId);
      safeUnlinkSync(tempPath);
      safeUnlinkSync(tempShaPath);
    }

    function abortNambUpload(statusCode, message) {
      if (settled) return;
      settled = true;
      inFlightNambHdUploads.delete(uploadId);
      try { outStream.destroy(); } catch (_) {}
      safeUnlinkSync(tempPath);
      safeUnlinkSync(tempShaPath);
      if (statusCode) {
        const extraHdrs = statusCode === 413 ? { Connection: 'close' } : {};
        sendJson(res, statusCode, { ok: false, error: message }, extraHdrs);
      }
    }

    req.on('data', (chunk) => {
      if (settled) return;
      const chunkOffset = sizeBytes;
      sizeBytes += chunk.length;
      if (isNamb2 && sizeBytes > flightState.reservedBytes) {
        flightState.reservedBytes = sizeBytes;
      }
      if (sizeBytes > perFileLimit) {
        req.pause();
        abortNambUpload(413, `NAMB-HD asset exceeds ${(perFileLimit / 1048576).toFixed(2)} MB per-file limit`);
        req.resume();
        return;
      }
      if (isNamb2) {
        const dynamicUsed = computeNambHdQuotaBytes(fileName) + computeInFlightOtherNambHdBytes(fileName, uploadId) + sizeBytes;
        if (dynamicUsed > maxNambHdTotalBytes) {
          req.pause();
          abortNambUpload(413, `Total /models/namb-hd-v2/ sub-quota (${(maxNambHdTotalBytes / 1048576).toFixed(2)} MB) exceeded`);
          req.resume();
          return;
        }
        crcState = updateNambHdV2Crc32(crcState, chunk, chunkOffset);
      }
      if (headFilled < 32) {
        const toCopy = Math.min(32 - headFilled, chunk.length);
        chunk.copy(headScratch, headFilled, 0, toCopy);
        headFilled += toCopy;
      }
      hash.update(chunk);
      if (!outStream.write(chunk)) {
        req.pause();
      }
    });

    outStream.on('drain', () => {
      if (!settled) req.resume();
    });
    req.on('aborted', () => abortNambUpload(0, 'Client aborted upload'));
    req.on('error', () => abortNambUpload(400, 'Upload stream error'));
    outStream.on('error', () => abortNambUpload(500, 'Disk write error'));
    req.on('end', () => {
      if (!settled) outStream.end();
    });

    outStream.on('close', () => {
      if (settled) {
        releaseFlightAndTemp();
        return;
      }
      if (!req.complete) {
        abortNambUpload(400, 'Incomplete upload stream');
        releaseFlightAndTemp();
        return;
      }
      settled = true;

      if (isNamb2) {
        const computedCrc = (crcState ^ 0xFFFFFFFF) >>> 0;
        const hdrCheck = validateNambHdV2WireHeader(headScratch.subarray(0, headFilled), sizeBytes, computedCrc);
        if (!hdrCheck.valid) {
          releaseFlightAndTemp();
          return sendJson(res, 400, { ok: false, error: hdrCheck.error });
        }
      } else if (isManifestJson) {
        try {
          const parsed = JSON.parse(fs.readFileSync(tempPath, 'utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            releaseFlightAndTemp();
            return sendJson(res, 400, { ok: false, error: 'namb-hd-v2-manifest.json must be a JSON object' });
          }
        } catch (_) {
          releaseFlightAndTemp();
          return sendJson(res, 400, { ok: false, error: 'Malformed namb-hd-v2-manifest.json' });
        }
      } else if (isSha256) {
        try {
          const txt = fs.readFileSync(tempPath, 'utf8').trim();
          const firstTok = txt.split(/\s+/)[0];
          if (!/^[0-9a-f]{64}$/i.test(firstTok)) {
            releaseFlightAndTemp();
            return sendJson(res, 400, { ok: false, error: 'Malformed .sha256 digest file' });
          }
        } catch (_) {
          releaseFlightAndTemp();
          return sendJson(res, 400, { ok: false, error: 'Malformed .sha256 digest file' });
        }
      }

      const sha256 = hash.digest('hex');
      const sha256Short = sha256.slice(0, 12);
      if (expectedShaRaw) {
        const matched = expectedShaRaw.length === 64
          ? (sha256 === expectedShaRaw)
          : (sha256Short === expectedShaRaw);
        if (!matched) {
          releaseFlightAndTemp();
          return sendJson(res, 422, {
            ok: false,
            error: 'SHA-256 verification failed',
            expected: expectedShaRaw,
            actual: expectedShaRaw.length === 64 ? sha256 : sha256Short
          });
        }
      }

      if (isNamb2) {
        const committedOtherBytes = computeNambHdQuotaBytes(fileName);
        if ((committedOtherBytes + sizeBytes) > maxNambHdTotalBytes) {
          releaseFlightAndTemp();
          return sendJson(res, 413, {
            ok: false,
            error: `Total /models/namb-hd-v2/ sub-quota (${(maxNambHdTotalBytes / 1048576).toFixed(2)} MB) exceeded`
          }, { Connection: 'close' });
        }
      }

      try {
        atomicRenameSync(tempPath, destPath);
        if (!isSha256) {
          fs.writeFileSync(tempShaPath, `${sha256}  ${fileName}\n`, 'utf8');
          atomicRenameSync(tempShaPath, `${destPath}.sha256`);
        }
        inFlightNambHdUploads.delete(uploadId);
      } catch (_) {
        releaseFlightAndTemp();
        return sendJson(res, 500, { ok: false, error: 'Failed to finalize NAMB-HD model asset' });
      }

      return sendJson(res, 200, {
        ok: true,
        fileName,
        urlPath: `/models/namb-hd-v2/${fileName}`,
        sizeBytes,
        sizeMb: (sizeBytes / 1048576).toFixed(2),
        totalNambHdBytes: computeNambHdQuotaBytes(''),
        sha256,
        sha256Short
      });
    });
  }

  function handlePutAdminManifest(req, res) {
    if (!verifyBearerToken(req.headers.authorization, getPublishToken())) {
      return sendJson(res, 401, { ok: false, error: 'Unauthorized' }, {
        'WWW-Authenticate': 'Bearer realm="luthierlabs-fly-admin"'
      });
    }

    const declaredLen = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : null;
    if (declaredLen !== null && declaredLen > maxManifestBytes) {
      req.resume();
      return sendJson(res, 413, { ok: false, error: 'Manifest exceeds 5 MB limit' });
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxManifestBytes) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Manifest exceeds 5 MB limit' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (!aborted) {
        aborted = true;
        sendJson(res, 400, { ok: false, error: 'Manifest stream error' });
      }
    });

    req.on('end', () => {
      if (aborted) return;
      if (!req.complete) {
        return sendJson(res, 400, { ok: false, error: 'Incomplete manifest upload' });
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (_) {
        return sendJson(res, 400, { ok: false, error: 'Malformed JSON body' });
      }

      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          body.schema !== 'luthierlabs-beta-manifest/v1' ||
          !body.apps || typeof body.apps !== 'object' || Array.isArray(body.apps)) {
        return sendJson(res, 422, { ok: false, error: 'Invalid manifest schema' });
      }

      fs.mkdirSync(releasesDir, { recursive: true });
      const destPath = path.join(releasesDir, 'manifest.json');
      const tempPath = `${destPath}.part-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.writeFileSync(tempPath, JSON.stringify(body, null, 2) + '\n', 'utf8');
        atomicRenameSync(tempPath, destPath);
      } catch (_) {
        safeUnlinkSync(tempPath);
        return sendJson(res, 500, { ok: false, error: 'Failed to persist manifest.json' });
      }

      return sendJson(res, 200, { ok: true, updatedAt: body.updatedAt || null });
    });
  }

  function resolveClientIp(req) {
    const flyIp = req.headers['fly-client-ip'];
    if (typeof flyIp === 'string' && flyIp.trim()) return flyIp.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    return String((req.socket && req.socket.remoteAddress) || 'unknown');
  }

  function checkHandoffRateLimit(req, action) {
    const limit = Number(handoffRateLimits[action]) || 20;
    const key = action + ':' + resolveClientIp(req);
    const now = Date.now();
    let arr = handoffRateBuckets.get(key) || [];
    arr = arr.filter((ts) => (now - ts) < handoffRateWindowMs);
    if (arr.length >= limit) {
      const retrySec = Math.max(1, Math.ceil((handoffRateWindowMs - (now - arr[0])) / 1000));
      handoffRateBuckets.set(key, arr);
      return { allowed: false, retryAfterSec: retrySec };
    }
    arr.push(now);
    handoffRateBuckets.set(key, arr);
    if (handoffRateBuckets.size > maxRateBuckets) {
      for (const [k, v] of handoffRateBuckets.entries()) {
        if (!v.length || (now - v[v.length - 1]) >= handoffRateWindowMs) handoffRateBuckets.delete(k);
      }
      while (handoffRateBuckets.size > maxRateBuckets) {
        const oldestKey = handoffRateBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        handoffRateBuckets.delete(oldestKey);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  function hydrateHandoffIndexOnce() {
    if (handoffIndexHydrated) return;
    handoffIndexHydrated = true;
    if (!fs.existsSync(handoffsDir)) return;
    let files;
    try {
      files = fs.readdirSync(handoffsDir);
    } catch (_) {
      return;
    }
    const now = Date.now();
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const slotId = f.slice(0, -5);
      const fp = path.join(handoffsDir, f);
      try {
        const st = fs.statSync(fp);
        let createdAt = Number(st.birthtimeMs) || Number(st.mtimeMs) || now;
        // Read only tail/header metadata without holding full ciphertext in memory
        let expiresAt = createdAt + handoffDefaultTtlMs;
        let ownerIp = '';
        let deleteTokenHash = '';
        let burnTokenHash = '';
        if (st.size <= 4096) {
          const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (obj && typeof obj.createdAt === 'number') createdAt = obj.createdAt;
          if (obj && typeof obj.expiresAt === 'number') expiresAt = obj.expiresAt;
          if (obj && typeof obj.ownerIp === 'string') ownerIp = obj.ownerIp;
          if (obj && typeof obj.deleteTokenHash === 'string') deleteTokenHash = obj.deleteTokenHash;
          if (obj && typeof obj.burnTokenHash === 'string') burnTokenHash = obj.burnTokenHash;
        } else {
          const fd = fs.openSync(fp, 'r');
          try {
            const tailLen = Math.min(1024, st.size);
            const buf = Buffer.allocUnsafe(tailLen);
            fs.readSync(fd, buf, 0, tailLen, st.size - tailLen);
            const tailStr = buf.toString('utf8');
            const mCre = tailStr.match(/"createdAt"\s*:\s*(\d+)/);
            const mExp = tailStr.match(/"expiresAt"\s*:\s*(\d+)/);
            const mIp = tailStr.match(/"ownerIp"\s*:\s*"([^"]*)"/);
            const mDel = tailStr.match(/"deleteTokenHash"\s*:\s*"([0-9a-fA-F]{64})"/);
            const mBurn = tailStr.match(/"burnTokenHash"\s*:\s*"([0-9a-fA-F]{64})"/);
            if (mCre && mCre[1]) createdAt = Number(mCre[1]);
            if (mExp && mExp[1]) expiresAt = Number(mExp[1]);
            if (mIp && mIp[1]) ownerIp = mIp[1];
            if (mDel && mDel[1]) deleteTokenHash = mDel[1].toLowerCase();
            if (mBurn && mBurn[1]) burnTokenHash = mBurn[1].toLowerCase();
          } finally {
            fs.closeSync(fd);
          }
        }
        if (expiresAt <= now) {
          safeUnlinkSync(fp);
        } else {
          handoffIndex.set(slotId, { fp, createdAt, expiresAt, ownerIp, deleteTokenHash, burnTokenHash });
        }
      } catch (_) {
        safeUnlinkSync(fp);
      }
    }
  }

  function sweepExpiredHandoffs() {
    hydrateHandoffIndexOnce();
    const now = Date.now();
    let removed = 0;
    for (const [slotId, meta] of handoffIndex.entries()) {
      if (!meta || typeof meta.expiresAt !== 'number' || meta.expiresAt <= now) {
        safeUnlinkSync(meta && meta.fp);
        handoffIndex.delete(slotId);
        removed++;
      }
    }
    return removed;
  }

  function countActiveHandoffsForIp(clientIp) {
    let count = 0;
    for (const meta of handoffIndex.values()) {
      if (meta && meta.ownerIp === clientIp) count++;
    }
    return count;
  }

  function handlePostHandoff(req, res) {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    const rl = checkHandoffRateLimit(req, 'POST');
    if (!rl.allowed) {
      return sendJson(res, 429, { ok: false, error: 'Too many handoff uploads; please retry shortly.' }, Object.assign({ 'Retry-After': String(rl.retryAfterSec) }, cors));
    }

    const declaredLen = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : null;
    if (declaredLen !== null && declaredLen > maxHandoffBytes) {
      req.resume();
      return sendJson(res, 413, { ok: false, error: 'Encrypted handoff exceeds 2 MB limit' }, cors);
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxHandoffBytes) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Encrypted handoff exceeds 2 MB limit' }, cors);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (!aborted) {
        aborted = true;
        sendJson(res, 400, { ok: false, error: 'Handoff stream error' }, cors);
      }
    });

    req.on('end', () => {
      if (aborted) return;
      if (!req.complete) {
        return sendJson(res, 400, { ok: false, error: 'Incomplete handoff upload' }, cors);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (_) {
        return sendJson(res, 400, { ok: false, error: 'Malformed JSON body' }, cors);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, error: 'Expected JSON object' }, cors);
      }

      const slotId = String(body.slotId || '').trim().toLowerCase();
      const saltB64 = String(body.saltB64 || '').trim();
      const ivB64 = String(body.ivB64 || '').trim();
      const ciphertextB64 = String(body.ciphertextB64 || '').trim();
      if (!HANDOFF_SLOT_RE.test(slotId)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid slotId (expected 24 lowercase hex chars)' }, cors);
      }
      if (!saltB64 || saltB64.length > 64 || !HANDOFF_B64_RE.test(saltB64) ||
          !ivB64 || ivB64.length > 64 || !HANDOFF_B64_RE.test(ivB64) ||
          !ciphertextB64 || !HANDOFF_B64_RE.test(ciphertextB64)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid encrypted handoff envelope fields' }, cors);
      }

      const appId = String(body.appId || 'SUITE').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'SUITE';
      const label = String(body.label || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 100);
      const enc = String(body.enc || 'AES-256-GCM+PBKDF2-120K').replace(/[\r\n\0]/g, '').slice(0, 48);
      const reqTtlHours = Number(body.ttlHours);
      const ttlMs = (Number.isFinite(reqTtlHours) && reqTtlHours > 0)
        ? Math.min(48 * 60 * 60 * 1000, Math.max(60 * 1000, Math.round(reqTtlHours * 60 * 60 * 1000)))
        : handoffDefaultTtlMs;
      const now = Date.now();
      const expiresAt = now + ttlMs;

      fs.mkdirSync(handoffsDir, { recursive: true });
      sweepExpiredHandoffs();

      const destPath = path.join(handoffsDir, `${slotId}.json`);
      const existingMeta = handoffIndex.get(slotId);
      if (existingMeta && existingMeta.expiresAt > now) {
        return sendJson(res, 409, { ok: false, error: 'Handoff slot already occupied; generate a new pickup code.' }, cors);
      }
      if (fs.existsSync(destPath)) {
        try {
          const exObj = JSON.parse(fs.readFileSync(destPath, 'utf8'));
          if (exObj && typeof exObj.expiresAt === 'number' && exObj.expiresAt > now) {
            return sendJson(res, 409, { ok: false, error: 'Handoff slot already occupied; generate a new pickup code.' }, cors);
          }
        } catch (_) {}
      }

      const clientIp = resolveClientIp(req);
      if (countActiveHandoffsForIp(clientIp) >= handoffMaxPerIp) {
        return sendJson(res, 429, { ok: false, error: 'Active handoff quota reached for this IP; delete or wait for an existing drop to expire.' }, cors);
      }
      if (handoffIndex.size >= handoffMaxFiles) {
        return sendJson(res, 503, { ok: false, error: 'Handoff relay temporarily at capacity; please retry shortly.' }, cors);
      }

      const deleteToken = crypto.randomBytes(16).toString('hex');
      const deleteTokenHash = sha256Hex(deleteToken);
      const rawBurnHash = String(body.burnTokenHash || '').trim().toLowerCase();
      const burnTokenHash = /^[0-9a-f]{64}$/.test(rawBurnHash) ? rawBurnHash : '';
      const record = {
        schema: 'luthierlabs-e2ee-handoff/v1',
        slotId,
        enc,
        saltB64,
        ivB64,
        ciphertextB64,
        appId,
        label,
        deleteTokenHash,
        burnTokenHash,
        ownerIp: clientIp,
        createdAt: now,
        expiresAt
      };
      const tempPath = `${destPath}.part-${process.pid}-${now}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.writeFileSync(tempPath, JSON.stringify(record), 'utf8');
        atomicRenameSync(tempPath, destPath);
        handoffIndex.set(slotId, { fp: destPath, createdAt: now, expiresAt, ownerIp: clientIp, deleteTokenHash, burnTokenHash });
      } catch (_) {
        safeUnlinkSync(tempPath);
        return sendJson(res, 500, { ok: false, error: 'Failed to store encrypted handoff' }, cors);
      }

      return sendJson(res, 200, {
        ok: true,
        slotId,
        deleteToken,
        createdAt: now,
        expiresAt
      }, cors);
    });
  }

  function handleGetHandoff(req, res, rawSlotId) {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    const rl = checkHandoffRateLimit(req, 'GET');
    if (!rl.allowed) {
      return sendJson(res, 429, { ok: false, error: 'Too many handoff lookups; please retry shortly.' }, Object.assign({ 'Retry-After': String(rl.retryAfterSec) }, cors));
    }

    const slotId = String(rawSlotId || '').trim().toLowerCase();
    if (!HANDOFF_SLOT_RE.test(slotId)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid slotId' }, cors);
    }

    const fp = path.join(handoffsDir, `${slotId}.json`);
    let obj = null;
    try {
      obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (_) {
      return sendJson(res, 404, { ok: false, error: 'Pickup code not found or expired' }, cors);
    }

    if (!obj || typeof obj.expiresAt !== 'number' || obj.expiresAt <= Date.now()) {
      safeUnlinkSync(fp);
      handoffIndex.delete(slotId);
      return sendJson(res, 404, { ok: false, error: 'Pickup code expired' }, cors);
    }

    return sendJson(res, 200, {
      ok: true,
      schema: obj.schema || 'luthierlabs-e2ee-handoff/v1',
      enc: obj.enc || 'AES-256-GCM+PBKDF2-120K',
      saltB64: obj.saltB64,
      ivB64: obj.ivB64,
      ciphertextB64: obj.ciphertextB64,
      appId: obj.appId || 'SUITE',
      label: obj.label || '',
      createdAt: obj.createdAt,
      expiresAt: obj.expiresAt
    }, cors);
  }

  function handleDeleteHandoff(req, res, rawSlotId) {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    const rl = checkHandoffRateLimit(req, 'DELETE');
    if (!rl.allowed) {
      return sendJson(res, 429, { ok: false, error: 'Too many requests; please retry shortly.' }, Object.assign({ 'Retry-After': String(rl.retryAfterSec) }, cors));
    }

    const slotId = String(rawSlotId || '').trim().toLowerCase();
    if (!HANDOFF_SLOT_RE.test(slotId)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid slotId' }, cors);
    }

    const fp = path.join(handoffsDir, `${slotId}.json`);
    const existed = fs.existsSync(fp);
    if (!existed) {
      handoffIndex.delete(slotId);
      return sendJson(res, 200, { ok: true, deleted: false }, cors);
    }
    let storedHash = '';
    let storedBurnHash = '';
    const idxMeta = handoffIndex.get(slotId);
    if (idxMeta && (idxMeta.deleteTokenHash || idxMeta.burnTokenHash)) {
      storedHash = String(idxMeta.deleteTokenHash || '');
      storedBurnHash = String(idxMeta.burnTokenHash || '');
    } else {
      try {
        const diskObj = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (diskObj && typeof diskObj.deleteTokenHash === 'string') storedHash = diskObj.deleteTokenHash;
        if (diskObj && typeof diskObj.burnTokenHash === 'string') storedBurnHash = diskObj.burnTokenHash;
      } catch (_) {}
    }
    let suppliedToken = String(req.headers['x-handoff-delete-token'] || '').trim();
    if (!suppliedToken) {
      try {
        const u = new URL(String(req.url || '/'), 'http://localhost');
        suppliedToken = String(u.searchParams.get('deleteToken') || '').trim();
      } catch (_) {}
    }
    const suppliedHash = suppliedToken ? sha256Hex(suppliedToken) : '';
    const validDel = !!(storedHash && suppliedHash && timingSafeHexEqual(suppliedHash, storedHash));
    const validBurn = !!(storedBurnHash && suppliedHash && timingSafeHexEqual(suppliedHash, storedBurnHash));
    if (!validDel && !validBurn) {
      return sendJson(res, 403, { ok: false, error: 'Valid X-Handoff-Delete-Token header required to delete handoff drop' }, cors);
    }
    safeUnlinkSync(fp);
    handoffIndex.delete(slotId);
    return sendJson(res, 200, { ok: true, deleted: true }, cors);
  }

  const server = http.createServer((req, res) => {
    applySecurityHeaders(res);

    const rawUrl = String(req.url || '/');
    const qIdx = rawUrl.indexOf('?');
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx) : '';

    // Pre-normalization traversal & control-char guard
    if (rawPathname.includes('\\') || rawPathname.includes('\0') ||
        /(?:^|\/)\.\.(?:\/|$)/.test(rawPathname) ||
        /%2e|%2f|%5c|%00/i.test(rawPathname)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid request path' });
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
    } catch (_) {
      return sendJson(res, 400, { ok: false, error: 'Malformed URL' });
    }

    const pathname = parsedUrl.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, If-None-Match, If-Range, X-Expected-SHA256, X-Handoff-Delete-Token');
      res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range, ETag, X-Model-SHA256');
      res.writeHead(204);
      res.end();
      return;
    }

    // 1. Health check
    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const payload = {
        ok: true,
        service: 'luthierlabs-suite-fly',
        hasPublishSecret: Boolean(getPublishToken()),
        releasesReady: fs.existsSync(releasesDir)
      };
      if (method === 'HEAD') {
        const buf = Buffer.from(JSON.stringify(payload), 'utf8');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Length', String(buf.length));
        res.writeHead(200);
        res.end();
        return;
      }
      return sendJson(res, 200, payload);
    }

    // 2. Live manifest.json (persistent volume -> public fallback)
    if (pathname === '/manifest.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const volManifest = path.join(releasesDir, 'manifest.json');
      const pubManifest = path.join(publicDir, 'manifest.json');
      let chosen = null;
      let stat = null;
      for (const candidate of [volManifest, pubManifest]) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) {
            chosen = candidate;
            stat = st;
            break;
          }
        } catch (_) {}
      }
      if (!chosen || !stat) {
        return sendJson(res, 404, { ok: false, error: 'manifest.json not found' });
      }
      return serveStaticOrManifestFile(
        req,
        res,
        chosen,
        stat,
        'application/json; charset=utf-8',
        'no-cache, no-store, must-revalidate',
        { 'Access-Control-Allow-Origin': '*' },
        true
      );
    }

    // 3. Admin endpoints
    if (pathname === '/api/admin/manifest') {
      if (method !== 'PUT') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      return handlePutAdminManifest(req, res);
    }

    if (rawPathname.startsWith('/api/admin/releases/')) {
      if (method !== 'PUT') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const rest = rawPathname.slice('/api/admin/releases/'.length);
      const parts = rest.split('/');
      if (parts.length !== 2) {
        return sendJson(res, 400, { ok: false, error: 'Expected /api/admin/releases/<tag>/<filename>' });
      }
      return handlePutAdminRelease(req, res, parts[0], parts[1]);
    }

    // 3B. Zero-account client-side encrypted Phone <-> PC handoff drops (/api/handoff)
    if (pathname === '/api/handoff') {
      if (method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { 'Access-Control-Allow-Origin': '*' });
      }
      return handlePostHandoff(req, res);
    }

    if (rawPathname.startsWith('/api/handoff/')) {
      const slotPart = rawPathname.slice('/api/handoff/'.length);
      if (slotPart.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Expected /api/handoff/<slotId>' }, { 'Access-Control-Allow-Origin': '*' });
      }
      if (method === 'GET') {
        return handleGetHandoff(req, res, slotPart);
      }
      if (method === 'DELETE') {
        return handleDeleteHandoff(req, res, slotPart);
      }
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { 'Access-Control-Allow-Origin': '*' });
    }

    if (rawPathname.startsWith('/api/publish/models/v1/') || rawPathname.startsWith('/api/admin/models/v1/')) {
      if (method !== 'PUT') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const prefix = rawPathname.startsWith('/api/publish/models/v1/')
        ? '/api/publish/models/v1/'
        : '/api/admin/models/v1/';
      const rest = rawPathname.slice(prefix.length);
      if (!rest || rest.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Expected /api/publish/models/v1/<fileName>' });
      }
      return handlePutPublishModelV1(req, res, rest);
    }

    if (rawPathname.startsWith('/api/publish/models/namb-hd-v2/') || rawPathname.startsWith('/api/admin/models/namb-hd-v2/')) {
      if (method !== 'PUT') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const prefix = rawPathname.startsWith('/api/publish/models/namb-hd-v2/')
        ? '/api/publish/models/namb-hd-v2/'
        : '/api/admin/models/namb-hd-v2/';
      const rest = rawPathname.slice(prefix.length);
      if (!rest || rest.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Expected /api/publish/models/namb-hd-v2/<fileName>' });
      }
      return handlePutPublishModelNambHdV2(req, res, rest);
    }

    if (rawPathname.startsWith('/models/namb-hd-v2/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { 'Access-Control-Allow-Origin': '*' });
      }
      const rest = rawPathname.slice('/models/namb-hd-v2/'.length);
      if (!rest || rest.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Expected /models/namb-hd-v2/<fileName>' }, { 'Access-Control-Allow-Origin': '*' });
      }
      return handleGetModelNambHdV2Asset(req, res, rest);
    }

    if (rawPathname.startsWith('/models/v1/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { 'Access-Control-Allow-Origin': '*' });
      }
      const rest = rawPathname.slice('/models/v1/'.length);
      if (!rest || rest.includes('/')) {
        return sendJson(res, 400, { ok: false, error: 'Expected /models/v1/<fileName>' }, { 'Access-Control-Allow-Origin': '*' });
      }
      return handleGetModelV1Asset(req, res, rest);
    }

    // 4. Streaming release downloads (w/ HTTP 206 Range support)
    if (rawPathname.startsWith('/releases/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }
      const rest = rawPathname.slice('/releases/'.length);
      const parts = rest.split('/');
      if (parts.length !== 2) {
        return sendJson(res, 400, { ok: false, error: 'Expected /releases/<tag>/<filename>' });
      }
      return handleGetReleaseAsset(req, res, parts[0], parts[1]);
    }

    // 5. Static Web Hub & 5 Offline PWAs
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
    }

    if (pathname === RETIRED_SOUNDFORGE_PREFIX || pathname.startsWith(RETIRED_SOUNDFORGE_PREFIX + '/')) {
      if (pathname === RETIRED_SOUNDFORGE_PREFIX + '/sw.js') {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Service-Worker-Allowed', RETIRED_SOUNDFORGE_PREFIX + '/');
        res.writeHead(200);
        res.end(method === 'HEAD' ? undefined : SOUNDFORGE_KILL_SWITCH_SW);
        return;
      }
      res.setHeader('Location', resolveRetiredSoundForgeLocation(pathname, rawSearch));
      res.setHeader('Cache-Control', 'no-cache');
      res.writeHead(301);
      res.end();
      return;
    }

    if (pathname === RETIRED_EARFORGE_PREFIX || pathname.startsWith(RETIRED_EARFORGE_PREFIX + '/')) {
      if (pathname === RETIRED_EARFORGE_PREFIX + '/sw.js') {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Service-Worker-Allowed', RETIRED_EARFORGE_PREFIX + '/');
        res.writeHead(200);
        res.end(method === 'HEAD' ? undefined : EARFORGE_KILL_SWITCH_SW);
        return;
      }
      res.setHeader('Location', resolveRetiredEarForgeLocation(pathname, rawSearch));
      res.setHeader('Cache-Control', 'no-cache');
      res.writeHead(302);
      res.end();
      return;
    }

    if (APP_SUBDIRS.has(pathname)) {
      res.setHeader('Location', `${pathname}/${rawSearch}`);
      res.setHeader('Cache-Control', 'no-cache');
      res.writeHead(301);
      res.end();
      return;
    }

    if (pathname === '/quartet-hub.html') {
      res.setHeader('Location', `/guitarforge/quartet-hub.html${rawSearch}`);
      res.setHeader('Cache-Control', 'no-cache');
      res.writeHead(302);
      res.end();
      return;
    }

    if (pathname === '/glasses-hud' || pathname === '/glasses-hud.html') {
      const hudCandidates = [
        path.join(publicDir, 'guitarforge', 'glasses-hud.html'),
        path.join(publicDir, 'glasses-hud.html')
      ];
      const hudFile = hudCandidates.find((p) => {
        try { return fs.statSync(p).isFile(); } catch (_) { return false; }
      });
      if (!hudFile) {
        return sendJson(res, 404, { ok: false, error: 'Smart-Glasses HUD page not found' });
      }
      let hudBody;
      try {
        hudBody = fs.readFileSync(hudFile);
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: 'Failed to read Smart-Glasses HUD page' });
      }
      applySecurityHeaders(res);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', String(hudBody.length));
      res.writeHead(200);
      res.end(method === 'HEAD' ? undefined : hudBody);
      return;
    }

    if (pathname === '/ll-glasses-bridge.js') {
      const bridgeCandidates = [
        path.join(publicDir, 'guitarforge', 'll-glasses-bridge.js'),
        path.join(publicDir, 'll-glasses-bridge.js')
      ];
      const bridgeFile = bridgeCandidates.find((p) => {
        try { return fs.statSync(p).isFile(); } catch (_) { return false; }
      });
      if (!bridgeFile) {
        return sendJson(res, 404, { ok: false, error: 'Smart-Glasses bridge script not found' });
      }
      let bridgeBody;
      try {
        bridgeBody = fs.readFileSync(bridgeFile);
      } catch (_) {
        return sendJson(res, 500, { ok: false, error: 'Failed to read Smart-Glasses bridge script' });
      }
      applySecurityHeaders(res);
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Length', String(bridgeBody.length));
      res.writeHead(200);
      res.end(method === 'HEAD' ? undefined : bridgeBody);
      return;
    }

    if (pathname === '/privacy' || pathname === '/privacy/' || pathname === '/privacy-policy') {
      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      let mdText = '';
      try {
        const ppFile = path.join(publicDir, 'PRIVACY_POLICY.md');
        if (fs.existsSync(ppFile)) mdText = fs.readFileSync(ppFile, 'utf8');
      } catch (_) {}
      if (!mdText) {
        mdText = '# Privacy Policy — LuthierLabs Suite\n\n' +
          'This Privacy Policy applies across all six LuthierLabs Suite applications: **Precision Strobe Tuner** (`io.precisionstrobe.tuner`), **GuitarForge: Tone Studio CAD** (`com.luthierlab.wiring`), **FretForge: Guitar Coach** (`com.luthierlab.guitartutor`), **ToneForge: Neural Amp & Rig Studio** (`com.luthierlab.toneforge`), **LLabsSTUDIO** (`com.luthierlab.studio`), and **LuthierEQ: Adaptive Studio EQ** (`com.luthierlab.luthiereq`).\n\n' +
          'All audio, microphone, Neural DSP, and 10–15 band adaptive studio EQ processing runs 100% locally on your device. Zero audio is uploaded and zero personal accounts or ad trackers are used.\n\n' +
          '- **LuthierEQ Permissions:** `MODIFY_AUDIO_SETTINGS` (Android `DynamicsProcessing` & `LoudnessEnhancer`) applies your chosen EQ, anti-clipping auto-preamp, AutoEQ monitor compensation, and brickwall limiter settings locally with low-power idle HAL standby; optional `BIND_NOTIFICATION_LISTENER_SERVICE` reads only the active media app package name on-device for per-app EQ profiles and never logs or transmits notification content; Voice Lab requires explicit speaker consent, embeds `SFVW` RIFF studio watermarking on synthesized output, and connects to a local PC GPU sidecar (`127.0.0.1:8788`) or user-supplied BYO-API only when manually triggered.\n\n' +
          'Contact: luthierlabsllc@gmail.com';
      }
      const inlineFmt = (line) => esc(line)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
      const lines = mdText.replace(/\r\n/g, '\n').split('\n');
      const chunks = [];
      let inList = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
          if (inList) { chunks.push('</ul>'); inList = false; }
          continue;
        }
        if (line.startsWith('### ')) {
          if (inList) { chunks.push('</ul>'); inList = false; }
          chunks.push('<h3>' + inlineFmt(line.slice(4)) + '</h3>');
        } else if (line.startsWith('## ')) {
          if (inList) { chunks.push('</ul>'); inList = false; }
          chunks.push('<h2>' + inlineFmt(line.slice(3)) + '</h2>');
        } else if (line.startsWith('# ')) {
          if (inList) { chunks.push('</ul>'); inList = false; }
          chunks.push('<h1>' + inlineFmt(line.slice(2)) + '</h1>');
        } else if (line.startsWith('- ') || line.startsWith('* ')) {
          if (!inList) { chunks.push('<ul>'); inList = true; }
          chunks.push('<li>' + inlineFmt(line.slice(2)) + '</li>');
        } else {
          if (inList) { chunks.push('</ul>'); inList = false; }
          chunks.push('<p>' + inlineFmt(line) + '</p>');
        }
      }
      if (inList) chunks.push('</ul>');
      const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Privacy Policy — LuthierLabs Suite</title>' +
        '<style>body{margin:0;background:#020617;color:#e2e8f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.65;padding:24px 16px;}' +
        '.card{max-width:860px;margin:0 auto;background:#0b1120;border:1.5px solid #d4a853;border-radius:14px;padding:28px 26px;box-shadow:0 20px 50px rgba(0,0,0,.6);}' +
        'h1{margin-top:0;color:#fde68a;font-size:26px;border-bottom:1px solid #334155;padding-bottom:10px;}h2{color:#fbbf24;font-size:18px;margin-top:24px;}h3{color:#38bdf8;font-size:15px;}' +
        'code{background:#040814;border:1px solid #1e293b;border-radius:5px;padding:1px 6px;color:#a7f3d0;font-size:0.92em;}' +
        'a{color:#38bdf8;text-decoration:none;}a:hover{text-decoration:underline;}ul{padding-left:20px;}li{margin:6px 0;}' +
        '.nav{display:flex;gap:12px;flex-wrap:wrap;margin-top:24px;padding-top:16px;border-top:1px solid #1e293b;font-size:13px;}' +
        '.pill{display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid #d4a853;background:#1c1204;color:#fde68a;font-weight:700;}</style></head><body>' +
        '<main class="card">' + chunks.join('\n') +
        '<nav class="nav"><a class="pill" href="/support">Support &amp; Contact</a><a class="pill" href="/">LuthierLabs Suite Hub</a><a class="pill" href="/PRIVACY_POLICY.md">Raw Markdown</a></nav>' +
        '</main></body></html>';
      applySecurityHeaders(res);
      const body = Buffer.from(html, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Content-Length', String(body.length));
      res.writeHead(200);
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (pathname === '/support' || pathname === '/support/') {
      const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Support — LuthierLabs Suite</title>' +
        '<style>body{margin:0;background:#020617;color:#e2e8f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.65;padding:24px 16px;}' +
        '.card{max-width:860px;margin:0 auto;background:#0b1120;border:1.5px solid #d4a853;border-radius:14px;padding:28px 26px;box-shadow:0 20px 50px rgba(0,0,0,.6);}' +
        'h1{margin-top:0;color:#fde68a;font-size:26px;border-bottom:1px solid #334155;padding-bottom:10px;}h2{color:#fbbf24;font-size:18px;margin-top:24px;}' +
        'code{background:#040814;border:1px solid #1e293b;border-radius:5px;padding:1px 6px;color:#a7f3d0;font-size:0.92em;}' +
        'a{color:#38bdf8;text-decoration:none;}a:hover{text-decoration:underline;}ul{padding-left:20px;}li{margin:6px 0;}' +
        '.box{background:#040814;border:1px solid #1e293b;border-radius:10px;padding:14px 16px;margin:14px 0;}' +
        '.nav{display:flex;gap:12px;flex-wrap:wrap;margin-top:24px;padding-top:16px;border-top:1px solid #1e293b;font-size:13px;}' +
        '.pill{display:inline-block;padding:6px 12px;border-radius:8px;border:1px solid #d4a853;background:#1c1204;color:#fde68a;font-weight:700;}</style></head><body>' +
        '<main class="card">' +
        '<h1>LuthierLabs Suite — Official Support</h1>' +
        '<p><strong>Publisher:</strong> LuthierLabs &middot; <strong>Support Email:</strong> <a href="mailto:luthierlabsllc@gmail.com">luthierlabsllc@gmail.com</a></p>' +
        '<div class="box"><strong>Direct Support:</strong> Email <a href="mailto:luthierlabsllc@gmail.com">luthierlabsllc@gmail.com</a> with your app name, device model, and Android/iOS/Windows version. We respond to purchase, audio-interface, and bug inquiries promptly.</div>' +
        '<h2>1. Covered Applications</h2><ul>' +
        '<li><strong>Precision Strobe Tuner</strong> (<code>io.precisionstrobe.tuner</code>) — ±0.05¢ Quadrature I/Q &amp; YIN strobe tuner, Poly 6-Strobe, 12th-Fret Intonation Coach, 45s Setup Scan &amp; Luthier Lab.</li>' +
        '<li><strong>GuitarForge: Tone Studio CAD</strong> (<code>com.luthierlab.wiring</code>) — Custom guitar wiring looms, 1:1 CNC/router templates, Pickup Winder &amp; Tube/Pedal simulation.</li>' +
        '<li><strong>FretForge: Guitar Coach</strong> (<code>com.luthierlab.guitartutor</code>) — Live mic feedback, 3D Highway, .TAB Lab, Amp Studio &amp; built-in Ear Gym.</li>' +
        '<li><strong>ToneForge: Neural Amp &amp; Rig Studio</strong> (<code>com.luthierlab.toneforge</code>) — Dual .NAM/.NAMB amp heads, 2D speaker-cone mic room &amp; studio effects rack.</li>' +
        '<li><strong>LLabsSTUDIO</strong> (<code>com.luthierlab.studio</code>) — Multi-track DAW, automation, MIDI piano roll, elastic audio &amp; .NAM re-amping.</li>' +
        '<li><strong>LuthierEQ</strong> (<code>com.luthierlab.luthiereq</code>) — Adaptive 10–15 band parametric &amp; simple studio EQ, 46+ device AutoEQ, per-device auto-switching, safe Bluetooth loudness overdrive with brickwall limiter &amp; consent-gated Voice Lab.</li>' +
        '</ul>' +
        '<h2>2. Restoring Purchases &amp; Desktop Claim Keys</h2><ul>' +
        '<li><strong>Google Play / Apple App Store Restore:</strong> Open the <strong>Suite / Pro</strong> menu &rarr; tap <strong>Restore Purchases</strong> while signed into the same Google or Apple account.</li>' +
        '<li><strong>Unlocking Windows, macOS &amp; Web Desktop:</strong> Your mobile one-time Pro upgrade generates a 20-character offline <code>LLPRO-...</code> Universal Claim Key on the Pro tab. Paste or scan its QR code in the Desktop or Web app to unlock Pro with zero subscription or account required.</li>' +
        '</ul>' +
        '<h2>3. USB Audio Interface &amp; Microphone Tips</h2><ul>' +
        '<li>Connect a class-compliant USB-C guitar interface (Hi-Z / Instrument mode) or tap the <strong>Input</strong> control to switch between Input 1, Input 2, and Mono Sum.</li>' +
        '<li>On Android &amp; Windows, all audio DSP runs 100% locally on-device with zero cloud audio upload.</li>' +
        '</ul>' +
        '<nav class="nav"><a class="pill" href="/privacy">Privacy Policy</a><a class="pill" href="/">LuthierLabs Suite Hub</a><a class="pill" href="mailto:luthierlabsllc@gmail.com">Email Support</a></nav>' +
        '</main></body></html>';
      applySecurityHeaders(res);
      const body = Buffer.from(html, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Content-Length', String(body.length));
      res.writeHead(200);
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch (_) {
      return sendJson(res, 400, { ok: false, error: 'Invalid URI encoding' });
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(decodedPath)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid path' });
    }

    const relPath = decodedPath.replace(/^\/+/, '');
    let targetPath = path.resolve(publicDir, relPath);
    if (targetPath !== publicDir && !targetPath.startsWith(publicDir + path.sep)) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden' });
    }

    let stat;
    try {
      stat = fs.statSync(targetPath);
    } catch (_) {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    if (stat.isDirectory()) {
      if (!pathname.endsWith('/')) {
        res.setHeader('Location', `${pathname}/${rawSearch}`);
        res.setHeader('Cache-Control', 'no-cache');
        res.writeHead(301);
        res.end();
        return;
      }
      targetPath = path.join(targetPath, 'index.html');
      try {
        stat = fs.statSync(targetPath);
      } catch (_) {
        return sendJson(res, 404, { ok: false, error: 'Not found' });
      }
    }

    if (!stat.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    const baseName = path.basename(targetPath);
    const ext = path.extname(baseName).toLowerCase();
    const mimeType = STATIC_MIME_TYPES[ext] || 'application/octet-stream';

    let cacheControl = 'public, max-age=300';
    if (NO_CACHE_BASENAMES.has(baseName) || ext === '.html' || ext === '.webmanifest') {
      cacheControl = 'no-cache';
    } else if (STATIC_CACHE_HOUR_EXTS.has(ext)) {
      cacheControl = 'public, max-age=3600';
    }

    const allowGzip = COMPRESSIBLE_EXTS.has(ext);
    return serveStaticOrManifestFile(req, res, targetPath, stat, mimeType, cacheControl, null, allowGzip);
  });

  // =========================================================================
  // Built-in RFC 6455 WebSocket Relay (/studiomesh-ws & /jamlink-ws)
  // =========================================================================
  const wsRooms = new Map(); // roomKey -> Set<client>

  function safeWriteWsFrame(peer, frame) {
    if (!peer || !peer.socket || peer.closed || peer.socket.destroyed || !peer.socket.writable) {
      if (peer) {
        peer.closed = true;
        removeWsClient(peer);
      }
      return false;
    }
    const queued = Number(peer.socket.writableLength) || 0;
    const frameLen = frame ? frame.length : 0;
    if (queued + frameLen > maxWsBackpressureBytes) {
      peer.closed = true;
      removeWsClient(peer);
      try { peer.socket.destroy(); } catch (_) {}
      return false;
    }
    try {
      peer.socket.write(frame);
      return true;
    } catch (_) {
      peer.closed = true;
      removeWsClient(peer);
      try { peer.socket.destroy(); } catch (_e) {}
      return false;
    }
  }

  function broadcastStudioMeshPeers(roomKey) {
    if (!roomKey || !roomKey.startsWith('/studiomesh-ws:')) return;
    const peers = wsRooms.get(roomKey);
    if (!peers || peers.size === 0) return;
    let hasMeshClient = false;
    const peerList = [];
    for (const p of peers) {
      if (p.peerInfo) {
        hasMeshClient = true;
        peerList.push(p.peerInfo);
      }
    }
    if (!hasMeshClient) return;
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify({
      type: 'MESH_PEERS',
      peers: peerList,
      count: peerList.length,
      ts: Date.now()
    }), 'utf8'));
    for (const p of Array.from(peers)) {
      safeWriteWsFrame(p, frame);
    }
  }

  function getActiveBandGlassesClients(roomToken, excludeClientId) {
    if (!roomToken) return [];
    const out = [];
    const glassesSet = wsRooms.get(`/studiomesh-glasses-ws:${roomToken}`);
    if (glassesSet) {
      for (const p of glassesSet) {
        if (!p || p.closed || !p.isGlassesClient) continue;
        if (excludeClientId && p.clientId === excludeClientId) continue;
        out.push(p);
      }
    }
    const meshSet = wsRooms.get(`/studiomesh-ws:${roomToken}`);
    if (meshSet) {
      for (const p of meshSet) {
        if (!p || p.closed || !p.isGlassesClient) continue;
        if (excludeClientId && p.clientId === excludeClientId) continue;
        out.push(p);
      }
    }
    return out;
  }

  function broadcastBandGlassesRoster(roomToken) {
    if (!roomToken) return null;
    const rosterPayload = buildBandGlassesRosterPayload(getActiveBandGlassesClients(roomToken, null));
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(rosterPayload), 'utf8'));
    const glassesSet = wsRooms.get(`/studiomesh-glasses-ws:${roomToken}`);
    if (glassesSet) {
      for (const p of Array.from(glassesSet)) {
        safeWriteWsFrame(p, frame);
      }
    }
    const meshSet = wsRooms.get(`/studiomesh-ws:${roomToken}`);
    if (meshSet) {
      for (const p of Array.from(meshSet)) {
        safeWriteWsFrame(p, frame);
      }
    }
    return rosterPayload;
  }

  function removeWsClient(client) {
    if (!client) return;
    const hadPeerInfo = Boolean(client.peerInfo);
    const wasGlasses = Boolean(client.isGlassesClient);
    const roomToken = client.roomToken || '';
    if (client.clientIp) {
      const ipBucket = wsSocketsByIp.get(client.clientIp);
      if (ipBucket) {
        ipBucket.delete(client);
        if (ipBucket.size === 0) wsSocketsByIp.delete(client.clientIp);
      }
    }
    const set = wsRooms.get(client.roomKey);
    if (set) {
      set.delete(client);
      if (set.size === 0) {
        wsRooms.delete(client.roomKey);
      } else if (hadPeerInfo) {
        broadcastStudioMeshPeers(client.roomKey);
      }
    }
    if (wasGlasses && roomToken) {
      broadcastBandGlassesRoster(roomToken);
    }
  }

  function broadcastToRoom(sender, opcode, payloadBuf) {
    const peers = wsRooms.get(sender.roomKey);
    if (!peers || peers.size <= 1) return;
    const frame = encodeWsFrame(opcode, payloadBuf);
    for (const peer of Array.from(peers)) {
      if (peer === sender) continue;
      safeWriteWsFrame(peer, frame);
    }
  }

  function rejectWsUpgradeHttp(socket, rawHttpResponse) {
    if (!socket || socket.destroyed) return;
    try {
      const t = setTimeout(() => {
        if (!socket.destroyed) {
          try { socket.destroy(); } catch (_) {}
        }
      }, 250);
      if (typeof t.unref === 'function') t.unref();
      socket.once('close', () => clearTimeout(t));
      socket.end(rawHttpResponse);
    } catch (_) {
      try { socket.destroy(); } catch (_e) {}
    }
  }

  server.on('upgrade', (req, socket, head) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(String(req.url || '/'), 'http://localhost');
    } catch (_) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!WS_RELAY_PATHS.has(parsedUrl.pathname)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Strict RFC 9110 §7.2 Host header guard on all WebSocket upgrade endpoints
    if (!isAllowedFlyWsHostHeader(req.headers.host, o.allowedWsHosts)) {
      const hostErrBody = JSON.stringify({
        ok: false,
        code: 'UNTRUSTED_HOST',
        error: 'Forbidden: untrusted or malformed RFC 9110 Host header'
      });
      rejectWsUpgradeHttp(
        socket,
        'HTTP/1.1 403 Forbidden\r\n' +
        'Content-Type: application/json; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(hostErrBody, 'utf8')}\r\n` +
        'Connection: close\r\n\r\n' +
        hostErrBody
      );
      return;
    }

    const originHdr = String(req.headers.origin || '').trim();
    if (originHdr && !isTrustedWsOrigin(originHdr)) {
      rejectWsUpgradeHttp(socket, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    const upgradeHdr = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgradeHdr !== 'websocket' || !wsKey) {
      rejectWsUpgradeHttp(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    const qPinParam = String(parsedUrl.searchParams.get('pin') || '').trim();
    const qRoomParam = String(parsedUrl.searchParams.get('room') || '').trim();
    const hdrPinParam = String(req.headers['x-studiomesh-pin'] || '').trim();
    const qHmacParam = String(parsedUrl.searchParams.get('hmac') || req.headers['x-studiomesh-hmac'] || '').trim();
    const configuredMeshPin = o.studioMeshPin ? String(o.studioMeshPin).trim() : '';

    let rawRoomToken = qPinParam || qRoomParam || hdrPinParam;
    // Support ?room=7712&pin=hmac:<nonce>:<sig> or ?pin=hmac:<nonce>:<sig> against configured studioMeshPin
    if (qPinParam.startsWith('hmac:') && (qRoomParam || configuredMeshPin)) {
      const secretForHmac = configuredMeshPin || qRoomParam;
      if (!verifyWsPinHmacToken(secretForHmac, qPinParam)) {
        rejectWsUpgradeHttp(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      rawRoomToken = qRoomParam || configuredMeshPin;
    } else if (rawRoomToken.startsWith('hmac:')) {
      if (!/^hmac:[A-Za-z0-9_-]{4,48}:[0-9a-fA-F]{64}$/.test(rawRoomToken)) {
        rejectWsUpgradeHttp(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      if (configuredMeshPin && !verifyWsPinHmacToken(configuredMeshPin, rawRoomToken)) {
        rejectWsUpgradeHttp(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
    } else if (qHmacParam) {
      const secretForHmac = configuredMeshPin || rawRoomToken;
      if (!verifyWsPinHmacToken(secretForHmac, qHmacParam)) {
        rejectWsUpgradeHttp(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
    } else if (configuredMeshPin && (parsedUrl.pathname === '/studiomesh-ws' || parsedUrl.pathname === '/studiomesh-glasses-ws')) {
      const a = Buffer.from(rawRoomToken, 'utf8');
      const b = Buffer.from(configuredMeshPin, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        rejectWsUpgradeHttp(socket, 'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
    }

    if (!rawRoomToken || rawRoomToken.toLowerCase() === 'default' || rawRoomToken.length < 4 || rawRoomToken.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(rawRoomToken)) {
      rejectWsUpgradeHttp(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const roomKey = `${parsedUrl.pathname}:${rawRoomToken}`;

    const isGlassesEndpoint = parsedUrl.pathname === '/studiomesh-glasses-ws';
    const wantsGlassesRelayOnMeshWs = parsedUrl.pathname === '/studiomesh-ws' && (
      parsedUrl.searchParams.get('glasses') === '1' ||
      parsedUrl.searchParams.get('glasses') === 'true' ||
      String(parsedUrl.searchParams.get('appId') || '').trim().toUpperCase() === 'GLASSES_HUD' ||
      String(parsedUrl.searchParams.get('role') || '').trim().toUpperCase() === 'GLASSES_HUD' ||
      Boolean(normalizeBandGlassesRole(parsedUrl.searchParams.get('bandRole')))
    );
    const isGlassesClientConn = isGlassesEndpoint || wantsGlassesRelayOnMeshWs;
    const requestedClientId = String(parsedUrl.searchParams.get('clientId') || '').trim().slice(0, 64);

    if (isGlassesClientConn) {
      if (requestedClientId) {
        for (const existingPeer of getActiveBandGlassesClients(rawRoomToken, null)) {
          if (existingPeer.clientId === requestedClientId) {
            existingPeer.closed = true;
            removeWsClient(existingPeer);
            try { existingPeer.socket.destroy(); } catch (_) {}
          }
        }
      }
      const activeGlasses = getActiveBandGlassesClients(rawRoomToken, null);
      if (activeGlasses.length >= MAX_BAND_GLASSES_CLIENTS) {
        const fullBody = JSON.stringify({
          ok: false,
          code: 'BAND_ROSTER_FULL',
          error: 'BAND_ROSTER_FULL: Maximum 4 simultaneous bandmate smart-glasses clients reached',
          maxClients: MAX_BAND_GLASSES_CLIENTS
        });
        rejectWsUpgradeHttp(
          socket,
          'HTTP/1.1 403 Forbidden\r\n' +
          'Content-Type: application/json; charset=utf-8\r\n' +
          'X-LL-Reject-Code: BAND_ROSTER_FULL\r\n' +
          `Content-Length: ${Buffer.byteLength(fullBody, 'utf8')}\r\n` +
          'Connection: close\r\n\r\n' +
          fullBody
        );
        return;
      }
    }

    const clientIp = resolveClientIp(req);
    let totalSockets = 0;
    for (const s of wsRooms.values()) totalSockets += s.size;
    const ipSet = wsSocketsByIp.get(clientIp);
    if (totalSockets >= maxWsTotalSockets || (!wsRooms.has(roomKey) && wsRooms.size >= maxWsRooms)) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if ((ipSet && ipSet.size >= maxWsPerIp) || (wsRooms.has(roomKey) && wsRooms.get(roomKey).size >= maxWsPeersPerRoom)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(wsKey + WS_MAGIC_GUID)
      .digest('base64');

    try {
      socket.setNoDelay(true);
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey}\r\n` +
        '\r\n'
      );
    } catch (_) {
      socket.destroy();
      return;
    }

    const nowTs = Date.now();
    const assignedClientId = requestedClientId || ((isGlassesClientConn ? 'glasses_' : 'peer_') + crypto.randomBytes(5).toString('hex'));
    const assignedBandRole = isGlassesClientConn
      ? resolveInitialBandGlassesRole(
          parsedUrl.searchParams.get('bandRole'),
          isGlassesEndpoint ? parsedUrl.searchParams.get('role') : '',
          getActiveBandGlassesClients(rawRoomToken, assignedClientId)
        )
      : '';

    const client = {
      socket,
      roomKey,
      roomToken: rawRoomToken,
      clientId: assignedClientId,
      isGlassesClient: isGlassesClientConn,
      bandRole: assignedBandRole,
      allowedFeeds: isGlassesClientConn ? BAND_GLASSES_ROLE_FEEDS[assignedBandRole].slice() : [],
      name: String(parsedUrl.searchParams.get('name') || (isGlassesClientConn ? ('Smart-Glasses ' + assignedBandRole) : '')).slice(0, 64),
      glassesProfile: String(parsedUrl.searchParams.get('glassesProfile') || parsedUrl.searchParams.get('profile') || '').slice(0, 32),
      deviceModel: String(parsedUrl.searchParams.get('model') || '').slice(0, 48),
      clientIp,
      pathname: parsedUrl.pathname,
      closed: false,
      peerInfo: null,
      connectedAt: nowTs,
      recvBuf: Buffer.alloc(0),
      fragOpcode: 0,
      fragChunks: [],
      fragBytes: 0,
      lastSeenAt: nowTs
    };

    if (!wsRooms.has(roomKey)) wsRooms.set(roomKey, new Set());
    wsRooms.get(roomKey).add(client);
    if (!wsSocketsByIp.has(clientIp)) wsSocketsByIp.set(clientIp, new Set());
    wsSocketsByIp.get(clientIp).add(client);

    if (client.isGlassesClient) {
      broadcastBandGlassesRoster(rawRoomToken);
    } else if (parsedUrl.searchParams.get('wantRoster') === '1') {
      const rosterSnap = buildBandGlassesRosterPayload(getActiveBandGlassesClients(rawRoomToken, null));
      safeWriteWsFrame(client, encodeWsFrame(0x1, Buffer.from(JSON.stringify(rosterSnap), 'utf8')));
    }

    function closeAndRemove(closeCode) {
      if (client.closed) return;
      client.closed = true;
      client.recvBuf = Buffer.alloc(0);
      removeWsClient(client);
      if (!socket.destroyed && socket.writable && closeCode) {
        if (closeCode === 1002 || closeCode === 1009) {
          try { socket.write(buildWsCloseFrame(closeCode)); } catch (_) {}
          try { socket.destroy(); } catch (_) {}
          return;
        }
        try {
          halfClosingSockets.add(socket);
          const forceDestroyTimer = setTimeout(() => {
            halfClosingSockets.delete(socket);
            if (!socket.destroyed) {
              try { socket.destroy(); } catch (_) {}
            }
          }, wsHalfCloseTimeoutMs);
          if (typeof forceDestroyTimer.unref === 'function') forceDestroyTimer.unref();
          socket.once('close', () => {
            clearTimeout(forceDestroyTimer);
            halfClosingSockets.delete(socket);
          });
          socket.end(buildWsCloseFrame(closeCode));
          return;
        } catch (_) {
          halfClosingSockets.delete(socket);
        }
      }
      try { socket.destroy(); } catch (_) {}
    }

    function dispatchRoomPayload(opcode, payloadBuf) {
      if (client.closed) return;
      // Strict PRIVACY_CONTRACT: reject binary frames (raw camera/audio byte streams) on /studiomesh-glasses-ws
      if (opcode === 0x2 && client.pathname === '/studiomesh-glasses-ws') {
        closeAndRemove(1003);
        return;
      }
      if (opcode === 0x1 && (client.pathname === '/studiomesh-ws' || client.pathname === '/studiomesh-glasses-ws')) {
        let parsed = null;
        try {
          parsed = JSON.parse(payloadBuf.toString('utf8'));
        } catch (_) {
          if (client.pathname === '/studiomesh-glasses-ws') {
            safeWriteWsFrame(client, encodeWsFrame(0x1, Buffer.from(JSON.stringify({
              type: 'LL_GLASSES_ERROR',
              ok: false,
              code: 'INVALID_JSON',
              error: 'Expected UTF-8 JSON telemetry payload'
            }), 'utf8')));
            return;
          }
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const msgType = String(parsed.type || '').trim().toUpperCase();
          if (msgType === 'MESH_HELLO' && client.pathname === '/studiomesh-ws') {
            const hp = (parsed.payload && typeof parsed.payload === 'object') ? parsed.payload : parsed;
            client.peerInfo = {
              clientId: String(hp.clientId || client.clientId || ('peer_' + client.connectedAt)).slice(0, 64),
              appId: String(hp.appId || parsedUrl.searchParams.get('appId') || 'QUARTET').slice(0, 32),
              role: String(hp.role || parsedUrl.searchParams.get('role') || 'PEER').slice(0, 32),
              name: String(hp.name || parsedUrl.searchParams.get('name') || 'Device').slice(0, 64),
              connectedAt: client.connectedAt
            };
            if (client.isGlassesClient && (hp.bandRole || hp.role)) {
              const nextRole = normalizeBandGlassesRole(hp.bandRole || hp.role);
              if (nextRole && nextRole !== client.bandRole) {
                client.bandRole = nextRole;
                client.allowedFeeds = BAND_GLASSES_ROLE_FEEDS[nextRole].slice();
                broadcastBandGlassesRoster(client.roomToken);
              }
            }
            broadcastStudioMeshPeers(client.roomKey);
            return;
          }

          const cmdUpper = String((parsed.payload && parsed.payload.cmd) || parsed.cmd || '').trim().toUpperCase();
          if (msgType === 'GLASSES_ROSTER_QUERY' || (msgType === 'GLASSES_HUD_CMD' && cmdUpper === 'GET_ROSTER')) {
            const rosterSnap = buildBandGlassesRosterPayload(getActiveBandGlassesClients(client.roomToken, null));
            safeWriteWsFrame(client, encodeWsFrame(0x1, Buffer.from(JSON.stringify(rosterSnap), 'utf8')));
            return;
          }

          if (msgType === 'GLASSES_ROLE_CLAIM' || msgType === 'LL_GLASSES_ROLE_CLAIM' ||
              (msgType === 'GLASSES_HUD_CMD' && cmdUpper === 'SET_ROLE')) {
            const rp = (parsed.payload && typeof parsed.payload === 'object') ? parsed.payload : parsed;
            const nextRole = normalizeBandGlassesRole(rp.bandRole || rp.role);
            if (!nextRole) {
              safeWriteWsFrame(client, encodeWsFrame(0x1, Buffer.from(JSON.stringify({
                type: 'LL_GLASSES_ERROR',
                ok: false,
                code: 'INVALID_BAND_ROLE',
                error: 'Invalid bandRole (expected GUITARIST, BASSIST, VOCALIST, or DRUMMER)'
              }), 'utf8')));
              return;
            }
            if (!client.isGlassesClient) {
              if (getActiveBandGlassesClients(client.roomToken, client.clientId).length >= MAX_BAND_GLASSES_CLIENTS) {
                safeWriteWsFrame(client, encodeWsFrame(0x1, Buffer.from(JSON.stringify({
                  type: 'LL_GLASSES_ERROR',
                  ok: false,
                  code: 'BAND_ROSTER_FULL',
                  error: 'BAND_ROSTER_FULL: Maximum 4 simultaneous bandmate smart-glasses clients reached',
                  maxClients: MAX_BAND_GLASSES_CLIENTS
                }), 'utf8')));
                return;
              }
              client.isGlassesClient = true;
            }
            client.bandRole = nextRole;
            client.allowedFeeds = BAND_GLASSES_ROLE_FEEDS[nextRole].slice();
            if (rp.name) client.name = String(rp.name).slice(0, 64);
            if (rp.glassesProfile) client.glassesProfile = String(rp.glassesProfile).slice(0, 32);
            broadcastBandGlassesRoster(client.roomToken);
            return;
          }

          // Check active bandmate smart-glasses clients across paired /studiomesh-glasses-ws:<tok> and /studiomesh-ws:<tok>
          const activeGlasses = getActiveBandGlassesClients(client.roomToken, null);
          const hasForbidden = hasForbiddenGlassesFrameKeys(parsed, 0);

          if (activeGlasses.length > 0 || client.pathname === '/studiomesh-glasses-ws' || hasForbidden) {
            const sanitizedObj = hasForbidden ? stripGlassesForbiddenPrivacyFields(parsed, 0) : parsed;
            const outgoingNonGlassesObj = (client.isGlassesClient && sanitizedObj && typeof sanitizedObj === 'object')
              ? Object.assign({}, sanitizedObj, {
                  fromClientId: sanitizedObj.fromClientId || client.clientId,
                  fromBandRole: sanitizedObj.fromBandRole || client.bandRole
                })
              : sanitizedObj;
            const nonGlassesFrame = (client.pathname === '/studiomesh-ws' && !client.isGlassesClient && !hasForbidden)
              ? encodeWsFrame(0x1, payloadBuf)
              : encodeWsFrame(0x1, Buffer.from(JSON.stringify(outgoingNonGlassesObj), 'utf8'));

            // 1. Forward to non-glasses StudioMesh peers (in sender's room + paired /studiomesh-ws:<tok> if sent from glasses)
            const meshPeers = wsRooms.get(`/studiomesh-ws:${client.roomToken}`);
            if (meshPeers) {
              for (const peer of Array.from(meshPeers)) {
                if (peer === client || peer.isGlassesClient) continue;
                safeWriteWsFrame(peer, nonGlassesFrame);
              }
            }

            // 2. Per-role fan-out to all connected bandmate smart-glasses clients (up to 4)
            const isHudFanout = BAND_HUD_FANOUT_TYPES.has(msgType) ||
              Boolean(sanitizedObj.roleFeeds || sanitizedObj.feedsByRole || sanitizedObj.mode);
            for (const gPeer of activeGlasses) {
              if (gPeer === client) continue;
              if (isHudFanout) {
                const shaped = shapeGlassesHudPayloadForRole(sanitizedObj, gPeer.bandRole);
                if (!shaped) continue;
                safeWriteWsFrame(gPeer, encodeWsFrame(0x1, Buffer.from(JSON.stringify(shaped), 'utf8')));
              } else {
                safeWriteWsFrame(gPeer, nonGlassesFrame);
              }
            }
            return;
          }
        }
      }
      broadcastToRoom(client, opcode, payloadBuf);
    }

    function onSocketChunk(chunk) {
      if (client.closed || !chunk || !chunk.length) return;
      client.lastSeenAt = Date.now();
      if (client.recvBuf.length + chunk.length > maxWsPayloadBytes * 2) {
        closeAndRemove(1009);
        return;
      }
      client.recvBuf = client.recvBuf.length ? Buffer.concat([client.recvBuf, chunk]) : chunk;

      try {
        client.recvBuf = tryConsumeWsFrames(client.recvBuf, maxWsPayloadBytes, (opcode, payload, fin) => {
          if (client.closed) return false;
          if ((opcode & 0x08) !== 0 && !fin) {
            closeAndRemove(1002);
            return false;
          }
          if (opcode === 0x9) {
            // Ping -> Pong (RFC 6455 control frames must be <= 125 bytes)
            if (payload.length > 125) {
              closeAndRemove(1002);
              return false;
            }
            if (!safeWriteWsFrame(client, encodeWsFrame(0xA, payload))) {
              return false;
            }
            return;
          }
          if (opcode === 0xA) {
            // Pong
            return;
          }
          if (opcode === 0x8) {
            // Close
            const echoCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
            closeAndRemove(echoCode);
            return false;
          }
          if (opcode === 0x1 || opcode === 0x2) {
            if (client.fragOpcode !== 0) {
              closeAndRemove(1002);
              return false;
            }
            if (fin) {
              dispatchRoomPayload(opcode, payload);
            } else {
              client.fragOpcode = opcode;
              client.fragChunks = [payload];
              client.fragBytes = payload.length;
            }
            return;
          }
          if (opcode === 0x0) {
            if (client.fragOpcode === 0) {
              closeAndRemove(1002);
              return false;
            }
            if (client.fragChunks.length >= 64) {
              closeAndRemove(1009);
              return false;
            }
            client.fragBytes += payload.length;
            if (client.fragBytes > maxWsPayloadBytes) {
              closeAndRemove(1009);
              return false;
            }
            client.fragChunks.push(payload);
            if (fin) {
              const full = Buffer.concat(client.fragChunks);
              const origOp = client.fragOpcode;
              client.fragOpcode = 0;
              client.fragChunks = [];
              client.fragBytes = 0;
              dispatchRoomPayload(origOp, full);
            }
            return;
          }
          // Unknown opcode
          closeAndRemove(1002);
          return false;
        });
      } catch (err) {
        closeAndRemove((err && err.wsCloseCode) || 1002);
      }
    }

    socket.on('data', onSocketChunk);
    socket.on('close', () => { client.closed = true; removeWsClient(client); });
    socket.on('end', () => { client.closed = true; removeWsClient(client); });
    socket.on('error', () => { client.closed = true; removeWsClient(client); });

    if (head && head.length > 0) {
      onSocketChunk(head);
    }
  });

  const wsSweepTimer = setInterval(() => {
    const now = Date.now();
    const pingHalf = Math.floor(wsIdleTimeoutMs / 2);
    for (const [roomKey, peers] of wsRooms.entries()) {
      for (const peer of Array.from(peers)) {
        const idleMs = now - (peer.lastSeenAt || 0);
        if (!peer.socket || peer.socket.destroyed || !peer.socket.writable || idleMs > wsIdleTimeoutMs) {
          peer.closed = true;
          try { peer.socket && peer.socket.destroy(); } catch (_) {}
          removeWsClient(peer);
        } else if (idleMs > pingHalf) {
          safeWriteWsFrame(peer, encodeWsFrame(0x9, Buffer.alloc(0)));
        }
      }
      const curPeers = wsRooms.get(roomKey);
      if (curPeers && curPeers.size === 0) wsRooms.delete(roomKey);
    }
  }, wsCleanupIntervalMs);
  if (typeof wsSweepTimer.unref === 'function') wsSweepTimer.unref();

  const handoffSweepTimer = setInterval(() => {
    sweepExpiredHandoffs(false);
  }, handoffCleanupIntervalMs);
  if (typeof handoffSweepTimer.unref === 'function') handoffSweepTimer.unref();

  function teardownAllWsAndTimers() {
    clearInterval(wsSweepTimer);
    clearInterval(handoffSweepTimer);
    for (const peers of wsRooms.values()) {
      for (const peer of Array.from(peers)) {
        peer.closed = true;
        try { peer.socket.destroy(); } catch (_) {}
      }
    }
    wsRooms.clear();
    wsSocketsByIp.clear();
    for (const sock of Array.from(halfClosingSockets)) {
      try { sock.destroy(); } catch (_) {}
    }
    halfClosingSockets.clear();
  }

  const origServerClose = server.close.bind(server);
  server.close = function closeFlyEdgeServer(cb) {
    teardownAllWsAndTimers();
    if (typeof server.closeIdleConnections === 'function') {
      try { server.closeIdleConnections(); } catch (_) {}
    }
    return origServerClose(cb);
  };

  server.on('close', teardownAllWsAndTimers);

  server.flyConfig = {
    publicDir,
    releasesDir,
    modelsV1Dir,
    modelsNambHdV2Dir,
    handoffsDir,
    maxModelPackBytes,
    maxModelsTotalBytes,
    maxNambHdFileBytes,
    maxNambHdTotalBytes
  };
  server.wsRooms = wsRooms;
  server.wsSocketsByIp = wsSocketsByIp;
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || '0.0.0.0';
  const srv = createFlyEdgeServer();
  srv.listen(port, host, () => {
    console.log(
      `[luthierlabs-suite-fly] listening on http://${host}:${port} ` +
      `(publicDir=${srv.flyConfig.publicDir}, releasesDir=${srv.flyConfig.releasesDir})`
    );
  });

  const shutdown = () => {
    srv.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = Object.assign(createFlyEdgeServer, {
  createFlyEdgeServer,
  isValidSegment,
  verifyBearerToken,
  parseByteRange,
  validateOnnxWireHeader,
  validateNambHdV2WireHeader,
  computeNambHdV2Crc32,
  DEFAULT_MAX_MODEL_PACK_BYTES,
  DEFAULT_MAX_MODELS_TOTAL_BYTES,
  DEFAULT_MAX_NAMB_HD_FILE_BYTES,
  DEFAULT_MAX_NAMB_HD_TOTAL_BYTES,
  encodeWsFrame,
  tryConsumeWsFrames,
  APP_SUBDIRS,
  resolveRetiredEarForgeLocation,
  WS_RELAY_PATHS,
  MAX_BAND_GLASSES_CLIENTS,
  BAND_GLASSES_ROLES,
  BAND_GLASSES_ROLE_FEEDS,
  normalizeBandGlassesRole,
  shapeGlassesHudPayloadForRole,
  buildBandGlassesRosterPayload,
  isAllowedFlyWsHostHeader,
  verifyWsPinHmacToken
});
