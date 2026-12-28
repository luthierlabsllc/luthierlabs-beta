#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Beta manifest sync.
 *
 * Inspects the published Suite .apk files, extracts android:versionCode,
 * the bundled sw.js CACHE_NAME build number, size and SHA-256, and appends
 * a new releaseHistory entry (with short "What's New" notes) for every app
 * whose APK changed. Also refreshes the static size / SHA fallbacks in index.html.
 *
 * Usage:
 *   node scripts/sync-manifest.js --apk-dir <dir> [--notes notes.json] [--dry-run]
 *
 * notes.json: { "ALL": ["..."], "GUITARFORGE": ["..."], ... }
 *   App-specific notes come first, followed by the shared "ALL" notes.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.resolve(ROOT, '..');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');
const DETAILS_PATH = path.join(ROOT, 'upcoming-details.json');
const INDEX_PATH = path.join(ROOT, 'index.html');
const HISTORY_CAP = 50;
const MAX_NOTES = 6;
const MAX_NOTE_LEN = 220;

const SUITE_APP_REPOS = {
  GUITARFORGE: 'LuthierLab-Architect',
  TONEFORGE: 'ToneForge-Studio',
  FRETFORGE: 'GuitarTutor-Coach',
  PRECISION_STROBE: 'PrecisionStrobe-Tuner',
  LLABS_STUDIO: 'LLabsSTUDIO',
  LUTHIER_EQ: 'LuthierEQ'
};

const APP_CARD_IDS = {
  GUITARFORGE: 'guitarforge',
  TONEFORGE: 'toneforge',
  FRETFORGE: 'fretforge',
  PRECISION_STROBE: 'strobe',
  LLABS_STUDIO: 'studio',
  LUTHIER_EQ: 'luthiereq'
};

function readZipEntry(buf, entryName) {
  if (!buf || buf.length < 22) return null;
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const cdCount = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < cdCount; i++) {
    if (pos < 0 || pos + 46 > buf.length) return null;
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > buf.length) return null;
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name === entryName) {
      if (localOff < 0 || localOff + 30 > buf.length) return null;
      if (buf.readUInt32LE(localOff) !== 0x04034b50) return null;
      const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
      if (dataStart < 0 || dataStart + compSize > buf.length) return null;
      const comp = buf.slice(dataStart, dataStart + compSize);
      if (method === 0) return comp;
      if (method === 8) {
        try { return zlib.inflateRawSync(comp); } catch (_eInf) { return null; }
      }
      return null;
    }
    pos = nextPos;
  }
  return null;
}

// Binary AXML: android:versionCode is resource id 0x0101021b.
function parseAxmlVersionCode(axml) {
  if (!axml || axml.length < 16) return null;
  if (!Buffer.isBuffer(axml)) axml = Buffer.from(axml);
  let vcAttrIdx = -1;
  let pos = 8;
  while (pos + 8 <= axml.length) {
    const type = axml.readUInt16LE(pos);
    const headerSize = axml.readUInt16LE(pos + 2);
    const chunkSize = axml.readUInt32LE(pos + 4);
    if (chunkSize < 8 || pos + chunkSize > axml.length) break;
    const chunkEnd = pos + chunkSize;
    if (headerSize < 8 || pos + headerSize > chunkEnd) break;
    if (type === 0x0180) {
      const count = Math.floor((chunkSize - headerSize) / 4);
      for (let i = 0; i < count; i++) {
        const off = pos + headerSize + i * 4;
        if (off + 4 > chunkEnd) break;
        if (axml.readUInt32LE(off) === 0x0101021b) { vcAttrIdx = i; break; }
      }
    } else if (type === 0x0102 && vcAttrIdx >= 0) {
      const ext = pos + headerSize;
      if (ext + 14 > chunkEnd) break;
      const attrStart = axml.readUInt16LE(ext + 8);
      const attrSize = axml.readUInt16LE(ext + 10);
      const attrCount = axml.readUInt16LE(ext + 12);
      if (attrSize >= 20) {
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          if (a < ext || a + 20 > chunkEnd) break;
          const dataType = axml.readUInt8(a + 15);
          if (axml.readInt32LE(a + 4) === vcAttrIdx && (dataType === 0x10 || dataType === 0x11)) {
            return axml.readInt32LE(a + 16);
          }
        }
      }
    }
    pos = chunkEnd;
  }
  return null;
}

function parseSwBuild(swSrc) {
  const m = String(swSrc || '').match(/CACHE_NAME\s*=\s*['"][^'"]*?-v(\d+)['"]/);
  return m ? parseInt(m[1], 10) : null;
}

function inspectApk(apkPath) {
  const buf = fs.readFileSync(apkPath);
  const sw = readZipEntry(buf, 'assets/public/sw.js');
  const fullSha = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    sha256: fullSha.slice(0, 12),
    sha256Full: fullSha,
    sizeMb: (buf.length / 1048576).toFixed(2),
    androidVersionCode: parseAxmlVersionCode(readZipEntry(buf, 'AndroidManifest.xml')),
    swBuild: sw ? parseSwBuild(sw.toString('utf8')) : null
  };
}

function truncateOnWordBoundary(raw, maxLen) {
  const limit = Number.isFinite(+maxLen) && +maxLen > 0 ? +maxLen : MAX_NOTE_LEN;
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (s.length <= limit) return s;
  const slice = s.slice(0, Math.max(1, limit - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(limit * 0.5) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\-–—(&\s]+$/, '').trim() + '…';
}

function cleanNotes(list) {
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    const s = truncateOnWordBoundary(raw, MAX_NOTE_LEN);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= MAX_NOTES) break;
  }
  return out;
}

function normalizeCuratedAppItems(rawEntry) {
  if (!rawEntry) return [];
  if (Array.isArray(rawEntry)) {
    return rawEntry
      .map((it) => {
        if (typeof it === 'string') {
          const title = it.replace(/\s+/g, ' ').trim();
          return title ? { tag: '', title, detail: '' } : null;
        }
        if (!it || typeof it !== 'object') return null;
        const tag = String(it.tag || '').replace(/\s+/g, ' ').trim();
        const title = String(it.title || '').replace(/\s+/g, ' ').trim();
        const detail = String(it.detail || '').replace(/\s+/g, ' ').trim();
        if (!title && !detail) return null;
        return { tag, title, detail };
      })
      .filter(Boolean);
  }
  if (typeof rawEntry === 'object') {
    const defaultTag = String(rawEntry.tag || 'QUEUED UPDATE').replace(/\s+/g, ' ').trim();
    if (Array.isArray(rawEntry.details) && rawEntry.details.length) {
      return rawEntry.details
        .map((d) => {
          if (typeof d === 'string') {
            const text = d.replace(/\s+/g, ' ').trim();
            return text ? { tag: defaultTag, title: text, detail: '' } : null;
          }
          if (d && typeof d === 'object') {
            const tag = String(d.tag || defaultTag).replace(/\s+/g, ' ').trim();
            const title = String(d.title || '').replace(/\s+/g, ' ').trim();
            const detail = String(d.detail || '').replace(/\s+/g, ' ').trim();
            if (!title && !detail) return null;
            return { tag, title, detail };
          }
          return null;
        })
        .filter(Boolean);
    }
    const fallbackTitle = String(rawEntry.title || '').replace(/\s+/g, ' ').trim();
    const fallbackDetail = String(rawEntry.detail || '').replace(/\s+/g, ' ').trim();
    if (fallbackTitle || fallbackDetail) {
      return [{ tag: defaultTag, title: fallbackTitle, detail: fallbackDetail }];
    }
  }
  return [];
}

function cleanCommitSubject(subject) {
  let s = String(subject || '')
    .replace(/\s*\[skip ci\]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (/^(?:SW cache v\d+\s*\+\s*www mirror sync|chore\(sw\):|chore\(release\): bump SW|ci:\s*set explicit artifact|chore:\s*mark .*TODO|Add TODO\.md)/i.test(s)) {
    return '';
  }
  s = s.replace(/^(?:feat|fix|chore|perf|refactor|docs|style|test)(?:\([^)]+\))?:\s*/i, '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function readCuratedDetailsSafe(detailsObj) {
  if (detailsObj && typeof detailsObj === 'object') return detailsObj;
  try {
    if (fs.existsSync(DETAILS_PATH)) {
      return JSON.parse(fs.readFileSync(DETAILS_PATH, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function readCuratedUpcomingNotes(appId, detailsObj) {
  const curated = readCuratedDetailsSafe(detailsObj);
  if (!curated) return [];
  const apps = curated.apps && typeof curated.apps === 'object' ? curated.apps : {};
  if (appId === 'DESKTOP_WIN') {
    const hl = Array.isArray(curated.latestHighlights) ? curated.latestHighlights : [];
    const fromHl = hl
      .map((h) => {
        if (!h) return '';
        const text = String(h.text || [h.title, h.detail].filter(Boolean).join(' — ')).trim();
        return text;
      })
      .filter(Boolean);
    if (fromHl.length) return cleanNotes(fromHl);
    const combined = [];
    for (const rawItems of Object.values(apps)) {
      const normalized = normalizeCuratedAppItems(rawItems);
      for (const it of normalized) {
        if (it && it.title) combined.push(it.title);
      }
    }
    return cleanNotes(combined);
  }
  const items = normalizeCuratedAppItems(apps[appId]);
  return cleanNotes(items.map((it) => {
    if (!it) return '';
    const t = String(it.title || '').trim();
    const d = String(it.detail || '').trim();
    if (t && d) {
      const combined = `${t} — ${d}`;
      return combined.length <= MAX_NOTE_LEN ? combined : t;
    }
    return t || d;
  }));
}

function isMetaOnlyFilePath(filePath) {
  let f = String(filePath || '').replace(/\\/g, '/').trim();
  if (f.includes(' -> ')) f = f.split(' -> ').pop().trim();
  if (f.startsWith('"') && f.endsWith('"')) f = f.slice(1, -1);
  if (!f) return true;
  return (
    f === 'TODO.md' ||
    f === 'GEMINI.md' ||
    f === 'README.md' ||
    f === '.github' || f.startsWith('.github/') ||
    f === '.agents' || f.startsWith('.agents/') ||
    f === 'youtube-scripts' || f.startsWith('youtube-scripts/') ||
    f === 'docs' || f.startsWith('docs/')
  );
}

function parseNonMetaCommitNotesFromLog(raw, maxCount) {
  if (!raw) return [];
  const cap = maxCount || MAX_NOTES;
  const blocks = String(raw).split('===COMMIT===').map((b) => b.trim()).filter(Boolean);
  const notes = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const idx = lines[0].indexOf('|');
    const subj = idx >= 0 ? lines[0].slice(idx + 1) : lines[0];
    const files = lines.slice(1);
    const hasAppCode = files.length === 0 || files.some((fp) => !isMetaOnlyFilePath(fp));
    if (!hasAppCode) continue;
    const cleaned = cleanCommitSubject(subj);
    if (cleaned) notes.push(cleaned);
    if (notes.length >= cap) break;
  }
  return cleanNotes(notes);
}

function readRepoCommitNotesSince(repoDirName, sinceIso, maxCount, repoPathOverride) {
  const repoPath = repoPathOverride || path.join(PROJECTS_DIR, repoDirName);
  if (!fs.existsSync(repoPath) || !fs.existsSync(path.join(repoPath, '.git'))) return [];
  const cap = maxCount || MAX_NOTES;
  try {
    const args = ['-C', repoPath, '-c', 'core.quotepath=false', 'log', '--no-merges', '-n', '20', '--pretty=format:===COMMIT===%cI|%s', '--name-only'];
    if (sinceIso) {
      const sinceMs = Date.parse(sinceIso);
      if (Number.isFinite(sinceMs)) {
        args.splice(5, 0, `--since=${new Date(sinceMs + 90 * 1000).toISOString()}`);
      }
    }
    const raw = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return parseNonMetaCommitNotesFromLog(raw, cap);
  } catch (_) {
    return [];
  }
}

function getPrevUpdatedAtForApp(manifest, appId) {
  if (!manifest || typeof manifest !== 'object') return null;
  if (appId === 'DESKTOP_WIN') {
    const win = manifest.desktop && manifest.desktop.win;
    const hist = win && Array.isArray(win.releaseHistory) ? win.releaseHistory : [];
    const last = hist[hist.length - 1];
    return (last && last.updatedAt) || (win && win.updatedAt) || null;
  }
  const app = manifest.apps && manifest.apps[appId];
  const hist = app && Array.isArray(app.releaseHistory) ? app.releaseHistory : [];
  const last = hist[hist.length - 1];
  return (last && last.updatedAt) || (app && app.updatedAt) || null;
}

function resolveAutoNotesForApp(appId, opts) {
  const o = opts || {};
  const fromCurated = readCuratedUpcomingNotes(appId, o.upcomingDetails);
  if (fromCurated.length) return fromCurated;

  const prevUpdatedAt = o.sinceIso !== undefined ? o.sinceIso : getPrevUpdatedAtForApp(o.manifest, appId);
  if (appId === 'DESKTOP_WIN') {
    const agg = [];
    for (const dir of Object.values(SUITE_APP_REPOS)) {
      agg.push(...readRepoCommitNotesSince(dir, prevUpdatedAt, 2));
    }
    const cleaned = cleanNotes(agg);
    if (cleaned.length) return cleaned;
  } else if (SUITE_APP_REPOS[appId]) {
    const ownCommits = readRepoCommitNotesSince(SUITE_APP_REPOS[appId], prevUpdatedAt, MAX_NOTES);
    if (ownCommits.length) return ownCommits;
    // Fallback to sibling wave commits when rebuilt for Suite parity
    const waveCommits = [];
    for (const [otherId, dir] of Object.entries(SUITE_APP_REPOS)) {
      if (otherId === appId) continue;
      waveCommits.push(...readRepoCommitNotesSince(dir, prevUpdatedAt, 2));
    }
    const cleanedWave = cleanNotes(waveCommits);
    if (cleanedWave.length) {
      return cleanNotes([`Synced Suite wave: ${cleanedWave[0]}`].concat(cleanedWave.slice(1, 3)));
    }
  }
  return [];
}

function notesForApp(notesMap, appId, opts) {
  const own = (notesMap && notesMap[appId]) || [];
  const shared = (notesMap && notesMap.ALL) || [];
  const merged = cleanNotes(own.concat(shared));
  if (merged.length) return merged;
  if (opts && opts.autoResolve) {
    const autoNotes = resolveAutoNotesForApp(appId, opts);
    if (autoNotes.length) return autoNotes;
  }
  return ['Stability & maintenance update'];
}

const DEFAULT_WIN_EXE_NAME = 'LuthierLabs-Studio-Setup-v1.1.0-x64.exe';
const DEFAULT_WIN_EXE_URL = 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/' + DEFAULT_WIN_EXE_NAME;
const DEFAULT_PLUGIN_BASE_URL = 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/';
const PLUGIN_ARCHIVES = {
  win: { fileName: 'ToneForgeStudio-Plugins-Windows.zip', label: 'Windows (.VST3 + .CLAP)' },
  mac: { fileName: 'ToneForgeStudio-Plugins-macOS.zip', label: 'macOS (.VST3 + .CLAP + .AU)' },
  linux: { fileName: 'ToneForgeStudio-Plugins-Linux.zip', label: 'Linux (.VST3 + .CLAP)' }
};

function detectPluginVersion() {
  const cmakePath = path.resolve(ROOT, '..', 'ToneForge-Studio', 'vst3-plugin', 'CMakeLists.txt');
  try {
    if (fs.existsSync(cmakePath)) {
      const m = fs.readFileSync(cmakePath, 'utf8').match(/project\s*\([^)]*?\bVERSION\s+(\d+\.\d+\.\d+)/i);
      if (m) return m[1];
    }
  } catch (_) {}
  return '3.0.0';
}

function inspectPluginZip(zipPath) {
  const stat = fs.statSync(zipPath);
  const buf = fs.readFileSync(zipPath);
  const fullSha = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    sha256: fullSha.slice(0, 12),
    sha256Full: fullSha,
    sizeMb: (buf.length / 1048576).toFixed(2),
    version: detectPluginVersion(),
    mtimeMs: stat.mtimeMs
  };
}

function detectBinaryMtimeDowngrade(existing, manifest, info) {
  if (!existing || !info) return null;
  if (!existing.sha256 || !info.sha256 || existing.sha256 === info.sha256) return null;
  if (!Number.isFinite(info.mtimeMs)) return null;
  const refIso = existing.updatedAt || (manifest && manifest.updatedAt) || '';
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) return null;
  if (info.mtimeMs < refMs) {
    const fileMtimeIso = new Date(info.mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return {
      fileMtimeIso,
      manifestUpdatedAt: refIso,
      reason: `file mtime ${fileMtimeIso} predates published ${refIso}`
    };
  }
  return null;
}

function detectApkDowngrade(app, info) {
  if (!app || !info) return null;
  const history = Array.isArray(app.releaseHistory) ? app.releaseHistory : [];
  const last = history[history.length - 1];
  if (last && last.sha256 && info.sha256 && last.sha256 === info.sha256) return null;
  if (!last && app.sha256 && info.sha256 && app.sha256 === info.sha256) return null;
  const curVc = Number(app.androidVersionCode) > 0
    ? Number(app.androidVersionCode)
    : (last && Number(last.androidVersionCode) > 0 ? Number(last.androidVersionCode) : 0);
  const newVc = Number(info.androidVersionCode) > 0 ? Number(info.androidVersionCode) : 0;
  const curSw = Number(app.swBuild) > 0
    ? Number(app.swBuild)
    : (last && Number(last.swBuild) > 0 ? Number(last.swBuild) : 0);
  const newSw = Number(info.swBuild) > 0 ? Number(info.swBuild) : 0;
  const reasons = [];
  if (curVc > 0 && newVc > 0 && newVc < curVc) {
    reasons.push(`androidVersionCode ${newVc} < published ${curVc}`);
  }
  if (curSw > 0 && newSw > 0 && newSw < curSw) {
    reasons.push(`swBuild v${newSw} < published v${curSw}`);
  }
  if (!reasons.length) return null;
  return { curVc, newVc, curSw, newSw, reason: reasons.join(', ') };
}

function applyPluginZipInfo(manifest, osKey, meta, info, stampIso, opts) {
  if (!manifest.plugins || typeof manifest.plugins !== 'object') manifest.plugins = {};
  const existing = (manifest.plugins[osKey] && typeof manifest.plugins[osKey] === 'object') ? manifest.plugins[osKey] : {};
  if (existing.sha256 === info.sha256 && (!info.sha256Full || existing.sha256Full === info.sha256Full)) return false;
  const mtimeDowngrade = detectBinaryMtimeDowngrade(existing, manifest, info);
  if (mtimeDowngrade && !(opts && opts.allowDowngrade)) {
    const err = new Error(`Refusing stale plugin archive for ${osKey} (${mtimeDowngrade.reason}). Pass --allow-downgrade to override.`);
    err.code = 'BINARY_DOWNGRADE_REJECTED';
    err.downgrade = mtimeDowngrade;
    throw err;
  }
  manifest.plugins[osKey] = {
    version: info.version,
    label: meta.label,
    zipUrl: existing.zipUrl || (DEFAULT_PLUGIN_BASE_URL + meta.fileName),
    sha256: info.sha256,
    sha256Full: info.sha256Full || existing.sha256Full || '',
    sizeMb: info.sizeMb,
    updatedAt: stampIso
  };
  return true;
}

function inspectDesktopExe(exePath) {
  const stat = fs.statSync(exePath);
  const buf = fs.readFileSync(exePath);
  const verMatch = path.basename(exePath).match(/-v(\d+\.\d+\.\d+)/);
  const fullSha = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    sha256: fullSha.slice(0, 12),
    sha256Full: fullSha,
    sizeMb: (buf.length / 1048576).toFixed(2),
    version: verMatch ? verMatch[1] : '1.1.0',
    mtimeMs: stat.mtimeMs
  };
}

function applyDesktopExeInfo(manifest, info, notes, stampIso, exeUrl, opts) {
  if (!manifest.desktop || typeof manifest.desktop !== 'object') manifest.desktop = {};
  const win = (manifest.desktop.win && typeof manifest.desktop.win === 'object') ? manifest.desktop.win : {};
  const history = Array.isArray(win.releaseHistory) ? win.releaseHistory.slice() : [];
  const last = history[history.length - 1];
  if (last && last.sha256 === info.sha256) {
    if (info.sha256Full && win.sha256Full !== info.sha256Full) {
      win.sha256Full = info.sha256Full;
      last.sha256Full = info.sha256Full;
      manifest.desktop.win = win;
      return true;
    }
    return false;
  }
  const mtimeDowngrade = detectBinaryMtimeDowngrade(win, manifest, info);
  if (mtimeDowngrade && !(opts && opts.allowDowngrade)) {
    const err = new Error(`Refusing stale desktop installer (${mtimeDowngrade.reason}). Pass --allow-downgrade to override.`);
    err.code = 'BINARY_DOWNGRADE_REJECTED';
    err.downgrade = mtimeDowngrade;
    throw err;
  }
  const seq = (last && Number.isFinite(+last.seq)) ? (+last.seq + 1) : (Number.isFinite(+win.seq) ? (+win.seq + 1) : 1);
  history.push({
    seq,
    version: info.version,
    sha256: info.sha256,
    sha256Full: info.sha256Full || '',
    sizeMb: info.sizeMb,
    updatedAt: stampIso,
    notes
  });
  win.seq = seq;
  win.version = info.version;
  win.exeUrl = exeUrl || win.exeUrl || DEFAULT_WIN_EXE_URL;
  win.sha256 = info.sha256;
  win.sha256Full = info.sha256Full || '';
  win.sizeMb = info.sizeMb;
  win.updatedAt = stampIso;
  win.notes = notes;
  win.releaseHistory = history.slice(-HISTORY_CAP);
  manifest.desktop.win = win;
  return true;
}

function applyApkInfoToApp(app, info, notes, stampIso, opts) {
  const history = Array.isArray(app.releaseHistory) ? app.releaseHistory.slice() : [];
  const last = history[history.length - 1];
  if (last && last.sha256 === info.sha256) {
    if (info.sha256Full && app.sha256Full !== info.sha256Full) {
      app.sha256Full = info.sha256Full;
      last.sha256Full = info.sha256Full;
      return true;
    }
    return false;
  }
  const downgrade = detectApkDowngrade(app, info);
  if (downgrade && !(opts && opts.allowDowngrade)) {
    const err = new Error(`Refusing APK downgrade (${downgrade.reason}). Pass allowDowngrade: true / --allow-downgrade to override.`);
    err.code = 'APK_DOWNGRADE_REJECTED';
    err.downgrade = downgrade;
    throw err;
  }
  const seq = (last && Number.isFinite(+last.seq)) ? (+last.seq + 1) : 1;
  history.push({
    seq,
    androidVersionCode: info.androidVersionCode,
    swBuild: info.swBuild,
    sha256: info.sha256,
    sha256Full: info.sha256Full || '',
    sizeMb: info.sizeMb,
    updatedAt: stampIso,
    notes
  });
  app.releaseHistory = history.slice(-HISTORY_CAP);
  app.sha256 = info.sha256;
  app.sha256Full = info.sha256Full || '';
  app.sizeMb = info.sizeMb;
  app.androidVersionCode = info.androidVersionCode;
  app.swBuild = info.swBuild;
  app.releaseSeq = seq;
  app.updatedAt = stampIso;
  app.whatsNew = notes;
  return true;
}

// Apps that may not have a manifest entry yet (first release wave). Entries are created on demand so
// the live manifest never advertises an app before its first APK is published.
const SUITE_APP_SEEDS = {
  LLABS_STUDIO: { apkFileName: 'LLabsSTUDIO-v1.1.0.apk', cardId: 'studio', version: '1.1.0' },
  LUTHIER_EQ: { apkFileName: 'LuthierEQ-v1.0.0.apk', cardId: 'luthiereq', version: '1.0.0' }
};

function syncRetiredAliasChecksums(manifest) {
  if (!manifest || !manifest.apps || typeof manifest.apps !== 'object') return [];
  const synced = [];
  for (const [appId, app] of Object.entries(manifest.apps)) {
    if (!app || !app.retired || !app.retiredInto) continue;
    const target = manifest.apps[app.retiredInto];
    if (!target || target.retired) continue;
    let updated = false;
    if (target.apkUrl && app.apkUrl !== target.apkUrl) { app.apkUrl = target.apkUrl; updated = true; }
    if (target.sha256 && app.sha256 !== target.sha256) { app.sha256 = target.sha256; updated = true; }
    if (target.sha256Full && app.sha256Full !== target.sha256Full) { app.sha256Full = target.sha256Full; updated = true; }
    if (target.sizeMb && app.sizeMb !== target.sizeMb) { app.sizeMb = target.sizeMb; updated = true; }
    if (updated) synced.push(appId);
  }
  return synced;
}

function ensureSuiteAppSeeds(manifest) {
  if (!manifest.apps || typeof manifest.apps !== 'object') manifest.apps = {};
  for (const [appId, seed] of Object.entries(SUITE_APP_SEEDS)) {
    if (manifest.apps[appId]) continue;
    manifest.apps[appId] = {
      version: seed.version || '1.1.0',
      apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/' + seed.apkFileName,
      hubAnchorUrl: 'https://luthierlabs-suite.fly.dev/#' + seed.cardId,
      sha256: '',
      sizeMb: '',
      releaseSeq: 0,
      androidVersionCode: 0,
      swBuild: 0,
      updatedAt: null,
      whatsNew: [],
      releaseHistory: []
    };
  }
  return manifest;
}

function refreshIndexHtml(html, manifest) {
  let out = html;
  for (const [appId, cardId] of Object.entries(APP_CARD_IDS)) {
    const app = manifest.apps[appId];
    if (!app || app.retired || !app.sizeMb || !app.sha256) continue;
    const re = new RegExp('(<article class="card" id="' + cardId + '"[\\s\\S]*?</article>)');
    out = out.replace(re, (block) => block
      .replace(/<span>(?:[\d.]+ MB|Pending first wave)<\/span>/, '<span>' + app.sizeMb + ' MB</span>')
      .replace(/SHA256: (?:[0-9a-f]{6,64}|pending)/, 'SHA256: ' + app.sha256));
  }
  const win = manifest.desktop && manifest.desktop.win;
  if (win && win.sizeMb && win.sha256) {
    const winRe = /(<article class="card[^"]*" id="desktop-win"[\s\S]*?<\/article>)/;
    out = out.replace(winRe, (block) => block
      .replace(/<span>(?:[\d.]+ MB|Pending CI)<\/span>/, '<span>' + win.sizeMb + ' MB</span>')
      .replace(/SHA256: (?:[0-9a-f]{6,64}|pending)/, 'SHA256: ' + win.sha256)
      .replace(/Shell Seq: (?:\d+|pending)/, 'Shell Seq: ' + win.seq));
  }
  return out;
}

function parseArgs(argv) {
  const args = { apkDir: '', notes: '', dryRun: false, allowDowngrade: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apk-dir') args.apkDir = argv[++i];
    else if (argv[i] === '--notes') args.notes = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--allow-downgrade') args.allowDowngrade = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.apkDir) {
    console.error('Usage: node scripts/sync-manifest.js --apk-dir <dir> [--notes notes.json] [--dry-run] [--allow-downgrade]');
    process.exit(2);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const notesMap = args.notes ? JSON.parse(fs.readFileSync(args.notes, 'utf8')) : {};
  const upcomingDetails = readCuratedDetailsSafe(null);
  const stampIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const changed = [];
  ensureSuiteAppSeeds(manifest);

  for (const [appId, app] of Object.entries(manifest.apps)) {
    if (!app || app.retired) {
      console.log(`- ${appId}: retired${app && app.retiredInto ? ' into ' + app.retiredInto : ''}, skipped`);
      continue;
    }
    const fileName = path.basename(String(app.apkUrl || ''));
    const apkPath = path.join(args.apkDir, fileName);
    if (!fileName || !fs.existsSync(apkPath)) {
      console.log(`- ${appId}: ${fileName || '(no apkUrl)'} not found, skipped`);
      continue;
    }
    const info = inspectApk(apkPath);
    if (applyApkInfoToApp(app, info, notesForApp(notesMap, appId, { autoResolve: true, manifest, upcomingDetails }), stampIso, { allowDowngrade: args.allowDowngrade })) {
      changed.push(appId);
      if (manifest.upcomingUpdates && manifest.upcomingUpdates.apps && manifest.upcomingUpdates.apps[appId]) {
        const stg = manifest.upcomingUpdates.apps[appId];
        if (!stg.targetSwBuild || !info.swBuild || info.swBuild >= stg.targetSwBuild) {
          delete manifest.upcomingUpdates.apps[appId];
        }
      }
      console.log(`+ ${appId}: seq ${app.releaseSeq} · versionCode ${info.androidVersionCode} · sw v${info.swBuild} · ${info.sizeMb} MB · ${info.sha256}`);
    } else {
      console.log(`= ${appId}: unchanged (${info.sha256})`);
    }
  }

  const syncedAliases = syncRetiredAliasChecksums(manifest);
  for (const aliasId of syncedAliases) {
    changed.push(aliasId + '(alias)');
    console.log(`~ ${aliasId}: synced retired alias checksum/size from ${manifest.apps[aliasId].retiredInto}`);
  }

  const existingWinUrl = manifest.desktop && manifest.desktop.win && manifest.desktop.win.exeUrl;
  const winFileName = path.basename(String(existingWinUrl || DEFAULT_WIN_EXE_NAME));
  const winExePath = path.join(args.apkDir, winFileName);
  if (fs.existsSync(winExePath)) {
    const winInfo = inspectDesktopExe(winExePath);
    if (applyDesktopExeInfo(manifest, winInfo, notesForApp(notesMap, 'DESKTOP_WIN', { autoResolve: true, manifest, upcomingDetails }), stampIso, existingWinUrl || DEFAULT_WIN_EXE_URL, { allowDowngrade: args.allowDowngrade })) {
      const winObj = manifest.desktop.win;
      changed.push('DESKTOP_WIN');
      console.log(`+ DESKTOP_WIN: seq ${winObj.seq} · v${winObj.version} · ${winInfo.sizeMb} MB · ${winInfo.sha256}`);
    } else {
      console.log(`= DESKTOP_WIN: unchanged (${winInfo.sha256})`);
    }
  } else {
    console.log(`- DESKTOP_WIN: ${winFileName} not found, skipped`);
  }

  for (const [osKey, meta] of Object.entries(PLUGIN_ARCHIVES)) {
    const zipPath = path.join(args.apkDir, meta.fileName);
    if (!fs.existsSync(zipPath)) {
      console.log(`- PLUGINS_${osKey.toUpperCase()}: ${meta.fileName} not found, skipped`);
      continue;
    }
    const pInfo = inspectPluginZip(zipPath);
    if (applyPluginZipInfo(manifest, osKey, meta, pInfo, stampIso, { allowDowngrade: args.allowDowngrade })) {
      changed.push('PLUGINS_' + osKey.toUpperCase());
      console.log(`+ PLUGINS_${osKey.toUpperCase()}: v${pInfo.version} · ${pInfo.sizeMb} MB · ${pInfo.sha256}`);
    } else {
      console.log(`= PLUGINS_${osKey.toUpperCase()}: unchanged (${pInfo.sha256})`);
    }
  }

  for (const appId of Object.keys(SUITE_APP_SEEDS)) {
    const seeded = manifest.apps[appId];
    if (seeded && !seeded.sha256 && !(seeded.releaseSeq > 0)) delete manifest.apps[appId];
  }

  if (!changed.length) {
    console.log('No APK or Desktop installer changes detected — manifest.json left untouched.');
    return;
  }
  manifest.updatedAt = stampIso;
  manifest.historyCap = HISTORY_CAP;
  if (manifest.upcomingUpdates && manifest.upcomingUpdates.apps) {
    let rem = 0;
    for (const v of Object.values(manifest.upcomingUpdates.apps)) {
      rem += Array.isArray(v && v.items) ? v.items.length : 0;
    }
    manifest.upcomingUpdates.totalItems = rem;
    manifest.upcomingUpdates.updatedAt = stampIso;
  }
  if (args.dryRun) {
    console.log(JSON.stringify(manifest, null, 2));
    return;
  }
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
  if (fs.existsSync(INDEX_PATH)) {
    fs.writeFileSync(INDEX_PATH, refreshIndexHtml(fs.readFileSync(INDEX_PATH, 'utf8'), manifest));
  }
  console.log(`Updated manifest.json (${changed.join(', ')}) at ${stampIso}`);
}

module.exports = {
  HISTORY_CAP,
  SUITE_APP_REPOS,
  readZipEntry,
  parseAxmlVersionCode,
  parseSwBuild,
  inspectApk,
  inspectDesktopExe,
  applyDesktopExeInfo,
  PLUGIN_ARCHIVES,
  inspectPluginZip,
  applyPluginZipInfo,
  truncateOnWordBoundary,
  normalizeCuratedAppItems,
  readCuratedUpcomingNotes,
  detectApkDowngrade,
  detectBinaryMtimeDowngrade,
  cleanNotes,
  cleanCommitSubject,
  isMetaOnlyFilePath,
  parseNonMetaCommitNotesFromLog,
  readRepoCommitNotesSince,
  resolveAutoNotesForApp,
  notesForApp,
  applyApkInfoToApp,
  syncRetiredAliasChecksums,
  ensureSuiteAppSeeds,
  SUITE_APP_SEEDS,
  refreshIndexHtml
};

if (require.main === module) main();
