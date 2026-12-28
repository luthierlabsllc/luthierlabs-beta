#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Fly.io Edge Wave Publisher (`scripts/publish-fly-wave.js`)
 * ----------------------------------------------------------------------
 * Deploys the 5-App static web suite to `luthierlabs-suite.fly.dev` and streams
 * all Android `.APK`s, ToneForge `.VST3/.CLAP` plugin `.ZIP`s, and the Windows
 * Desktop `.EXE` installer to the persistent `ll_releases` Fly volume, then
 * publishes the Fly-native `manifest.json`.
 *
 * Security rule: NEVER logs or prints `publishToken` or S3 secret keys.
 *
 * CLI flags:
 *   --skip-deploy            Upload binaries & manifest only (skip flyctl deploy)
 *   --skip-binaries          Stage & deploy static web apps only
 *   --manifest-only          Publish the refreshed Fly-native manifest.json only (skip deploy & binary uploads)
 *   --dry-run                Validate inputs & print planned actions with zero network mutations
 *   --apk-dir <dir>          Local release binaries directory (default ../LuthierLab-Architect/dist-local-release)
 *   --backfill-from-current  Download any missing APK/ZIP/EXE from existing manifest.json URLs, verify SHA-256 prefix, and upload to Fly
 *   --tag <tag>              Release tag segment (default v1.1.0)
 *   --base-url <url>         Override Fly base URL (default from .tigris-local/fly-publish.json)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { stageFlyBundle } = require('./stage-fly-bundle');
const {
  HISTORY_CAP,
  inspectApk,
  inspectDesktopExe,
  inspectPluginZip,
  applyApkInfoToApp,
  applyDesktopExeInfo,
  applyPluginZipInfo,
  refreshIndexHtml,
  PLUGIN_ARCHIVES,
  SUITE_APP_SEEDS,
  notesForApp
} = require('./sync-manifest');

const BETA_ROOT = path.resolve(__dirname, '..');
const DEFAULT_APK_DIR = path.resolve(BETA_ROOT, '..', 'LuthierLab-Architect', 'dist-local-release');
const DEFAULT_FLY_CFG_PATH = path.join(BETA_ROOT, '.tigris-local', 'fly-publish.json');
const DEFAULT_TIGRIS_CREDS_PATH = path.join(BETA_ROOT, '.tigris-local', 'credentials.json');
const DEFAULT_MANIFEST_PATH = path.join(BETA_ROOT, 'manifest.json');
const DEFAULT_INDEX_PATH = path.join(BETA_ROOT, 'index.html');
const DEFAULT_BASE_URL = 'https://luthierlabs-suite.fly.dev';
const DEFAULT_TAG = 'v1.1.0';
const DEFAULT_WIN_EXE_NAME = 'LuthierLabs-Studio-Setup-v1.1.0-x64.exe';

const APP_CARD_IDS = Object.freeze({
  GUITARFORGE: 'guitarforge',
  TONEFORGE: 'toneforge',
  FRETFORGE: 'fretforge',
  PRECISION_STROBE: 'strobe',
  LLABS_STUDIO: 'studio',
  LUTHIER_EQ: 'luthiereq'
});

function parseArgs(argv) {
  const args = {
    skipDeploy: false,
    skipBinaries: false,
    manifestOnly: false,
    dryRun: false,
    allowDowngrade: false,
    backfillFromCurrent: false,
    tigrisS3: false,
    apkDir: DEFAULT_APK_DIR,
    tag: DEFAULT_TAG,
    baseUrl: '',
    notesPath: ''
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-deploy') args.skipDeploy = true;
    else if (a === '--skip-binaries') args.skipBinaries = true;
    else if (a === '--manifest-only') args.manifestOnly = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--allow-downgrade') args.allowDowngrade = true;
    else if (a === '--backfill-from-current') args.backfillFromCurrent = true;
    else if (a === '--tigris-s3') args.tigrisS3 = true;
    else if (a === '--apk-dir' && argv[i + 1]) args.apkDir = path.resolve(argv[++i]);
    else if (a === '--tag' && argv[i + 1]) args.tag = String(argv[++i]).trim();
    else if (a === '--base-url' && argv[i + 1]) args.baseUrl = String(argv[++i]).trim();
    else if (a === '--notes' && argv[i + 1]) args.notesPath = path.resolve(argv[++i]);
  }
  return args;
}

function redactSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of (secrets || [])) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

function loadFlyPublishConfig(cfgPath) {
  const target = cfgPath || DEFAULT_FLY_CFG_PATH;
  let fileCfg = {};
  if (fs.existsSync(target)) {
    fileCfg = JSON.parse(fs.readFileSync(target, 'utf8'));
  }
  const app = String(fileCfg.app || process.env.LL_FLY_APP || 'luthierlabs-suite').trim();
  const baseUrl = String(fileCfg.baseUrl || process.env.LL_FLY_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const region = String(fileCfg.region || 'ord').trim();
  const publishToken = String(fileCfg.publishToken || process.env.LL_FLY_PUBLISH_TOKEN || '').trim();
  return { app, baseUrl, region, publishToken };
}

function resolveFlyctlBin() {
  if (process.env.FLYCTL_BIN && fs.existsSync(process.env.FLYCTL_BIN)) {
    return process.env.FLYCTL_BIN;
  }
  const homeBin = path.join(
    os.homedir(),
    '.fly',
    'bin',
    process.platform === 'win32' ? 'flyctl.exe' : 'flyctl'
  );
  if (fs.existsSync(homeBin)) return homeBin;
  return 'flyctl';
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      sizeBytes += chunk.length;
      hash.update(chunk);
    });
    rs.on('error', reject);
    rs.on('end', () => {
      const sha256 = hash.digest('hex');
      resolve({
        sizeBytes,
        sizeMb: (sizeBytes / 1048576).toFixed(2),
        sha256,
        sha256Short: sha256.slice(0, 12)
      });
    });
  });
}

const TRUSTED_BACKFILL_HTTPS_HOSTS = Object.freeze(new Set([
  'luthierlabs-suite.fly.dev',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'luthierlabsllc.github.io',
  'fly.storage.tigris.dev'
]));

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isTrustedBackfillUrl(parsed, opts) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.username || parsed.password) return false;
  const o = opts || {};
  const allowedOrigins = Array.isArray(o.allowedOrigins) ? o.allowedOrigins : [];
  if (allowedOrigins.includes(parsed.origin)) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }
  if (parsed.protocol !== 'https:') return false;
  const host = String(parsed.hostname || '').trim().toLowerCase();
  if (!host || host.startsWith('.')) return false;
  if (host === 'github.com') {
    const pathname = String(parsed.pathname || '').toLowerCase();
    return pathname.startsWith('/luthierlabsllc/');
  }
  if (TRUSTED_BACKFILL_HTTPS_HOSTS.has(host)) return true;
  if (host.endsWith('.fly.storage.tigris.dev') && host.length > '.fly.storage.tigris.dev'.length) return true;
  return false;
}

function downloadFileWithSha256(sourceUrl, destPath, expectedSha, maxRedirects, opts) {
  const redirectsLeft = maxRedirects === undefined ? 8 : maxRedirects;
  const o = opts && typeof opts === 'object' ? opts : {};
  const isRedirect = Boolean(o._isRedirect);
  return new Promise((resolve, reject) => {
    if (redirectsLeft < 0) {
      reject(new Error(`Too many HTTP redirects while backfilling ${path.basename(destPath)}`));
      return;
    }
    let parsed;
    try {
      parsed = new URL(sourceUrl);
    } catch (err) {
      reject(err);
      return;
    }
    if (!isTrustedBackfillUrl(parsed, o)) {
      reject(new Error(
        `${isRedirect ? 'Blocked untrusted redirect URL' : 'Blocked untrusted backfill URL'}: ${sourceUrl}`
      ));
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(parsed, {
      headers: { 'User-Agent': 'LuthierLabs-FlyWavePublisher/1.0' }
    }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsed).toString();
        } catch (locErr) {
          reject(locErr);
          return;
        }
        downloadFileWithSha256(
          nextUrl,
          destPath,
          expectedSha,
          redirectsLeft - 1,
          Object.assign({}, o, { _isRedirect: true })
        )
          .then(resolve)
          .catch(reject);
        return;
      }
      if (code !== 200) {
        res.resume();
        reject(new Error(`Backfill GET ${sourceUrl} failed with HTTP ${code}`));
        return;
      }

      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(destPath);
      let sizeBytes = 0;

      res.on('data', (chunk) => {
        sizeBytes += chunk.length;
        hash.update(chunk);
      });
      res.pipe(ws);

      const fail = (err) => {
        try { ws.destroy(); } catch (_) {}
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
        reject(err);
      };

      res.on('error', fail);
      ws.on('error', fail);
      ws.on('close', () => {
        const sha256 = hash.digest('hex');
        const sha256Short = sha256.slice(0, 12);
        const normExpected = String(expectedSha || '').trim().toLowerCase().replace(/^sha256:/, '');
        if (normExpected) {
          if (!/^[0-9a-f]{12,64}$/.test(normExpected)) {
            try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
            reject(new Error(`Invalid expected SHA-256 for ${path.basename(destPath)}: ${normExpected}`));
            return;
          }
          const matched = normExpected.length === 64
            ? (sha256 === normExpected)
            : sha256.startsWith(normExpected);
          if (!matched) {
            try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
            reject(new Error(
              `Backfill SHA-256 mismatch for ${path.basename(destPath)}: expected ${normExpected}, got ${normExpected.length === 64 ? sha256 : sha256Short}`
            ));
            return;
          }
        }
        resolve({
          localPath: destPath,
          sizeBytes,
          sizeMb: (sizeBytes / 1048576).toFixed(2),
          sha256,
          sha256Short
        });
      });
    });
    req.on('error', reject);
  });
}

function streamPutReleaseBinary(opts) {
  const { baseUrl, tag, fileName, filePath, sizeBytes, sha256, publishToken } = opts;
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/api/admin/releases/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${publishToken}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(sizeBytes),
        'X-Expected-SHA256': sha256,
        'User-Agent': 'LuthierLabs-FlyWavePublisher/1.0'
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(rawText); } catch (_) {}
        if (res.statusCode !== 200 || !body || !body.ok) {
          reject(new Error(
            redactSecrets(
              `PUT ${parsed.pathname} failed (HTTP ${res.statusCode}): ${rawText.slice(0, 300)}`,
              [publishToken]
            )
          ));
          return;
        }
        resolve(body);
      });
    });

    req.on('error', (err) => {
      reject(new Error(redactSecrets(err && err.message ? err.message : String(err), [publishToken])));
    });

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => {
      req.destroy(err);
    });
    rs.pipe(req);
  });
}

function putFlyManifest(opts) {
  const { baseUrl, manifest, publishToken } = opts;
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/api/admin/manifest`;
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;
  const payloadBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  return new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${publishToken}`,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(payloadBuf.length),
        'User-Agent': 'LuthierLabs-FlyWavePublisher/1.0'
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(rawText); } catch (_) {}
        if (res.statusCode !== 200 || !body || !body.ok) {
          reject(new Error(
            redactSecrets(
              `PUT /api/admin/manifest failed (HTTP ${res.statusCode}): ${rawText.slice(0, 300)}`,
              [publishToken]
            )
          ));
          return;
        }
        resolve(body);
      });
    });

    req.on('error', (err) => {
      reject(new Error(redactSecrets(err && err.message ? err.message : String(err), [publishToken])));
    });
    req.end(payloadBuf);
  });
}

function buildFlyNativeManifest(sourceManifest, opts) {
  const o = opts || {};
  const cleanBaseUrl = String(o.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const tag = String(o.tag || DEFAULT_TAG).trim();
  const uploadedFiles = o.uploadedFiles instanceof Set ? o.uploadedFiles : null;
  const manifest = JSON.parse(JSON.stringify(sourceManifest));

  manifest.hubUrl = `${cleanBaseUrl}/`;

  if (manifest.apps && typeof manifest.apps === 'object') {
    for (const [appId, app] of Object.entries(manifest.apps)) {
      if (!app || typeof app !== 'object') continue;
      const cardId = APP_CARD_IDS[appId] || (app.retired && app.retiredInto ? APP_CARD_IDS[app.retiredInto] : '');
      if (cardId) {
        app.hubAnchorUrl = `${cleanBaseUrl}/#${cardId}`;
      }
      if (app.retired) continue;
      const apkFile = path.basename(String(app.apkUrl || ''));
      if (apkFile && (!uploadedFiles || uploadedFiles.has(apkFile))) {
        app.apkUrl = `${cleanBaseUrl}/releases/${tag}/${apkFile}`;
      }
    }
    for (const [, app] of Object.entries(manifest.apps)) {
      if (!app || typeof app !== 'object' || !app.retired) continue;
      const targetApp = app.retiredInto && manifest.apps[app.retiredInto];
      if (targetApp && targetApp.apkUrl) {
        app.apkUrl = targetApp.apkUrl;
        if (targetApp.sha256) app.sha256 = targetApp.sha256;
        if (targetApp.sha256Full) app.sha256Full = targetApp.sha256Full;
        if (targetApp.sizeMb) app.sizeMb = targetApp.sizeMb;
      } else {
        delete app.apkUrl;
      }
    }
  }

  if (manifest.desktop && manifest.desktop.win && typeof manifest.desktop.win === 'object') {
    const exeFile = path.basename(String(manifest.desktop.win.exeUrl || DEFAULT_WIN_EXE_NAME));
    if (exeFile && (!uploadedFiles || uploadedFiles.has(exeFile))) {
      manifest.desktop.win.exeUrl = `${cleanBaseUrl}/releases/${tag}/${exeFile}`;
    }
  }

  if (manifest.plugins && typeof manifest.plugins === 'object') {
    for (const [osKey, pluginObj] of Object.entries(manifest.plugins)) {
      if (!pluginObj || typeof pluginObj !== 'object') continue;
      const meta = PLUGIN_ARCHIVES[osKey];
      const zipFile = path.basename(String(pluginObj.zipUrl || (meta && meta.fileName) || ''));
      if (!zipFile) continue;
      if (!uploadedFiles || uploadedFiles.has(zipFile)) {
        pluginObj.zipUrl = `${cleanBaseUrl}/releases/${tag}/${zipFile}`;
      }
    }
  }

  return manifest;
}

// =========================================================================
// Optional AWS Signature V4 S3 PUT Helper (Tigris Object Storage)
// =========================================================================
function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function buildAwsSigV4Headers(opts) {
  const {
    method = 'PUT',
    url,
    region = 'auto',
    service = 's3',
    accessKeyId,
    secretAccessKey,
    payloadSha256 = 'UNSIGNED-PAYLOAD',
    contentType = 'application/octet-stream',
    contentLength,
    now = new Date()
  } = opts;

  const parsed = new URL(url);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    'host': parsed.host,
    'content-type': contentType,
    'x-amz-content-sha256': payloadSha256,
    'x-amz-date': amzDate
  };
  if (contentLength !== undefined && contentLength !== null) {
    headers['content-length'] = String(contentLength);
  }

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${String(headers[k]).trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalUri = parsed.pathname.split('/').map((seg) => encodeURIComponent(decodeURIComponent(seg))).join('/');
  const sortedQuery = Array.from(parsed.searchParams.entries())
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri || '/',
    sortedQuery,
    canonicalHeaders,
    signedHeaders,
    payloadSha256
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8'))
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  return Object.assign({}, headers, {
    'Authorization': `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  });
}

function uploadToTigrisS3(opts) {
  const {
    filePath,
    objectKey,
    bucket,
    endpointUrl,
    region = 'auto',
    accessKeyId,
    secretAccessKey,
    payloadSha256,
    contentType = 'application/octet-stream'
  } = opts;

  if (!accessKeyId || !secretAccessKey || !bucket || !endpointUrl) {
    throw new Error('uploadToTigrisS3 requires bucket, endpointUrl, accessKeyId, and secretAccessKey');
  }
  const stat = fs.statSync(filePath);
  const cleanEndpoint = String(endpointUrl).replace(/\/+$/, '');
  const cleanKey = String(objectKey).replace(/^\/+/, '');
  const targetUrl = `${cleanEndpoint}/${encodeURIComponent(bucket)}/${cleanKey}`;

  const sigHeaders = buildAwsSigV4Headers({
    method: 'PUT',
    url: targetUrl,
    region,
    service: 's3',
    accessKeyId,
    secretAccessKey,
    payloadSha256: payloadSha256 || 'UNSIGNED-PAYLOAD',
    contentType,
    contentLength: stat.size
  });

  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method: 'PUT',
      headers: sigHeaders
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ ok: true, statusCode: res.statusCode, objectKey: cleanKey, sizeBytes: stat.size });
          return;
        }
        const errBody = Buffer.concat(chunks).toString('utf8').slice(0, 300);
        reject(new Error(
          redactSecrets(`Tigris S3 PUT failed (HTTP ${res.statusCode}): ${errBody}`, [secretAccessKey, accessKeyId])
        ));
      });
    });

    req.on('error', (err) => {
      reject(new Error(redactSecrets(err && err.message ? err.message : String(err), [secretAccessKey, accessKeyId])));
    });

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => req.destroy(err));
    rs.pipe(req);
  });
}

function clearPublishedUpcoming(manifest, appId, swBuild, stampIso) {
  if (!manifest || !manifest.upcomingUpdates || !manifest.upcomingUpdates.apps || !manifest.upcomingUpdates.apps[appId]) {
    return false;
  }
  const stg = manifest.upcomingUpdates.apps[appId];
  if (!stg.targetSwBuild || !swBuild || swBuild >= stg.targetSwBuild) {
    delete manifest.upcomingUpdates.apps[appId];
    let rem = 0;
    for (const v of Object.values(manifest.upcomingUpdates.apps)) {
      rem += Array.isArray(v && v.items) ? v.items.length : 0;
    }
    manifest.upcomingUpdates.totalItems = rem;
    manifest.upcomingUpdates.updatedAt = stampIso;
    return true;
  }
  return false;
}

async function collectReleaseTargets(manifest, opts) {
  const { apkDir, backfillFromCurrent, dryRun, allowDowngrade, tempBackfillDir, notesMap, stampIso, quiet, allowedBackfillOrigins } = opts;
  const targets = [];

  // Seed first-wave apps (e.g. LUTHIER_EQ) on demand only when their APK is present in apkDir
  if (apkDir && SUITE_APP_SEEDS && typeof SUITE_APP_SEEDS === 'object') {
    if (!manifest.apps || typeof manifest.apps !== 'object') manifest.apps = {};
    for (const [appId, seed] of Object.entries(SUITE_APP_SEEDS)) {
      if (manifest.apps[appId] || !seed || !seed.apkFileName) continue;
      const seedPath = path.join(apkDir, seed.apkFileName);
      if (fs.existsSync(seedPath) && fs.statSync(seedPath).isFile()) {
        manifest.apps[appId] = {
          version: seed.version || '1.1.0',
          apkUrl: `${DEFAULT_BASE_URL}/releases/${DEFAULT_TAG}/${seed.apkFileName}`,
          hubAnchorUrl: `${DEFAULT_BASE_URL}/#${seed.cardId}`,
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
    }
  }

  // 1. Android APKs (5 Suite apps + optional first-wave companion APKs when present)
  for (const [appId, app] of Object.entries(manifest.apps || {})) {
    if (!app || app.retired) continue;
    const fileName = path.basename(String((app && app.apkUrl) || ''));
    if (!fileName) continue;
    targets.push({
      kind: 'APK',
      id: appId,
      fileName,
      currentUrl: app.apkUrl,
      expectedSha: app.sha256Full || app.sha256,
      onLocalInspect(localPath) {
        const info = inspectApk(localPath);
        if (applyApkInfoToApp(app, info, notesForApp(notesMap, appId, { autoResolve: true, manifest }), stampIso, { allowDowngrade })) {
          manifest.updatedAt = stampIso;
          manifest.historyCap = HISTORY_CAP;
        }
        clearPublishedUpcoming(manifest, appId, info.swBuild, stampIso);
      }
    });
  }

  // 2. Windows Desktop .EXE
  const winObj = manifest.desktop && manifest.desktop.win;
  if (winObj) {
    const exeName = path.basename(String(winObj.exeUrl || DEFAULT_WIN_EXE_NAME));
    targets.push({
      kind: 'DESKTOP_EXE',
      id: 'DESKTOP_WIN',
      fileName: exeName,
      currentUrl: winObj.exeUrl,
      expectedSha: winObj.sha256Full || winObj.sha256,
      onLocalInspect(localPath) {
        const info = inspectDesktopExe(localPath);
        if (applyDesktopExeInfo(manifest, info, notesForApp(notesMap, 'DESKTOP_WIN', { autoResolve: true, manifest }), stampIso, winObj.exeUrl, { allowDowngrade })) {
          manifest.updatedAt = stampIso;
          manifest.historyCap = HISTORY_CAP;
        }
      }
    });
  }

  // 3. DAW Plugin .ZIPs (win + mac/linux if present)
  for (const [osKey, meta] of Object.entries(PLUGIN_ARCHIVES)) {
    const existing = manifest.plugins && manifest.plugins[osKey];
    const fileName = path.basename(String((existing && existing.zipUrl) || meta.fileName));
    targets.push({
      kind: 'PLUGIN_ZIP',
      id: `PLUGINS_${osKey.toUpperCase()}`,
      fileName,
      currentUrl: existing && existing.zipUrl,
      expectedSha: existing && (existing.sha256Full || existing.sha256),
      onLocalInspect(localPath) {
        const info = inspectPluginZip(localPath);
        if (applyPluginZipInfo(manifest, osKey, meta, info, stampIso, { allowDowngrade })) {
          manifest.updatedAt = stampIso;
        }
      }
    });
  }

  const resolved = [];
  for (const t of targets) {
    const localCandidate = path.join(apkDir, t.fileName);
    if (fs.existsSync(localCandidate) && fs.statSync(localCandidate).isFile()) {
      t.onLocalInspect(localCandidate);
      const hashInfo = await computeFileSha256(localCandidate);
      resolved.push({
        kind: t.kind,
        id: t.id,
        fileName: t.fileName,
        localPath: localCandidate,
        source: 'LOCAL',
        ...hashInfo
      });
      continue;
    }

    if (backfillFromCurrent && t.currentUrl && /^https?:\/\//i.test(t.currentUrl)) {
      if (dryRun) {
        resolved.push({
          kind: t.kind,
          id: t.id,
          fileName: t.fileName,
          localPath: null,
          backfillUrl: t.currentUrl,
          source: 'BACKFILL_PLANNED',
          sizeBytes: 0,
          sizeMb: 'backfill',
          sha256: t.expectedSha || '',
          sha256Short: t.expectedSha || ''
        });
        continue;
      }

      const destTemp = path.join(tempBackfillDir, t.fileName);
      if (!quiet) console.log(`[publish-fly-wave] Backfilling ${t.fileName} from current manifest URL...`);
      const dlOpts = Array.isArray(allowedBackfillOrigins) && allowedBackfillOrigins.length > 0
        ? { allowedOrigins: allowedBackfillOrigins }
        : undefined;
      const dlInfo = await downloadFileWithSha256(t.currentUrl, destTemp, t.expectedSha, undefined, dlOpts);
      resolved.push({
        kind: t.kind,
        id: t.id,
        fileName: t.fileName,
        localPath: dlInfo.localPath,
        source: 'BACKFILL',
        sizeBytes: dlInfo.sizeBytes,
        sizeMb: dlInfo.sizeMb,
        sha256: dlInfo.sha256,
        sha256Short: dlInfo.sha256Short
      });
      continue;
    }

    if (!quiet) console.log(`[publish-fly-wave] - ${t.id} (${t.fileName}) not in ${apkDir}, skipped`);
  }

  return resolved;
}

function syncManifestUpdatedAt(manifest) {
  if (!manifest || typeof manifest !== 'object') return;
  let maxTs = Date.parse(manifest.updatedAt || '') || 0;
  const bumpTs = (iso) => {
    const t = Date.parse(iso || '');
    if (Number.isFinite(t) && t > maxTs) maxTs = t;
  };
  for (const app of Object.values(manifest.apps || {})) {
    bumpTs(app && app.updatedAt);
    const hist = app && Array.isArray(app.releaseHistory) ? app.releaseHistory : [];
    if (hist.length) bumpTs(hist[hist.length - 1].updatedAt);
  }
  if (manifest.desktop && manifest.desktop.win) {
    bumpTs(manifest.desktop.win.updatedAt);
    const dHist = Array.isArray(manifest.desktop.win.releaseHistory) ? manifest.desktop.win.releaseHistory : [];
    if (dHist.length) bumpTs(dHist[dHist.length - 1].updatedAt);
  }
  if (manifest.upcomingUpdates && manifest.upcomingUpdates.totalItems > 0) {
    bumpTs(manifest.upcomingUpdates.updatedAt);
  }
  if (maxTs > 0) {
    manifest.updatedAt = new Date(maxTs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
}

async function publishFlyWave(rawOpts) {
  const o = Object.assign({
    skipDeploy: false,
    skipBinaries: false,
    manifestOnly: false,
    dryRun: false,
    allowDowngrade: false,
    syncLocalManifest: true,
    backfillFromCurrent: false,
    tigrisS3: false,
    apkDir: DEFAULT_APK_DIR,
    tag: DEFAULT_TAG,
    baseUrl: '',
    notesPath: '',
    flyConfigPath: DEFAULT_FLY_CFG_PATH,
    manifestPath: DEFAULT_MANIFEST_PATH,
    indexPath: '',
    betaRoot: BETA_ROOT
  }, rawOpts || {});

  const flyCfg = loadFlyPublishConfig(o.flyConfigPath);
  const baseUrl = String(o.baseUrl || flyCfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const publishToken = String(o.publishToken !== undefined ? o.publishToken : flyCfg.publishToken);

  if (!o.dryRun && (!o.skipBinaries || o.manifestOnly) && !publishToken) {
    throw new Error('Missing publishToken in .tigris-local/fly-publish.json (or LL_FLY_PUBLISH_TOKEN)');
  }

  const results = {
    ok: true,
    dryRun: Boolean(o.dryRun),
    baseUrl,
    tag: o.tag,
    deployedStatic: false,
    uploadedBinaries: [],
    tigrisUploads: [],
    manifestPublished: false,
    localManifestMutated: false,
    localManifestSynced: false,
    flyManifest: null
  };

  if (o.manifestOnly) {
    const workingManifest = JSON.parse(fs.readFileSync(o.manifestPath, 'utf8'));
    syncManifestUpdatedAt(workingManifest);
    const flyManifest = buildFlyNativeManifest(workingManifest, { baseUrl, tag: o.tag });
    results.flyManifest = flyManifest;
    if (o.dryRun) {
      if (!o.quiet) {
        console.log(`[publish-fly-wave] [DRY-RUN] Would PUT ${baseUrl}/api/admin/manifest (updatedAt=${flyManifest.updatedAt})`);
      }
    } else {
      const manRes = await putFlyManifest({ baseUrl, manifest: flyManifest, publishToken });
      results.manifestPublished = Boolean(manRes && manRes.ok);
      if (!o.quiet) {
        console.log(`[publish-fly-wave] Published Fly-native manifest.json (updatedAt=${manRes.updatedAt})`);
      }
    }
    return results;
  }

  // Step 1: Stage static 5-app bundle & deploy to Fly.io
  if (!o.skipDeploy) {
    const staged = stageFlyBundle({ betaRoot: o.betaRoot, quiet: Boolean(o.quiet) });
    if (o.dryRun) {
      if (!o.quiet) {
        console.log(`[publish-fly-wave] [DRY-RUN] Would deploy ${staged.totalFiles} files (${staged.totalMb} MB) to Fly app ${flyCfg.app}`);
      }
    } else {
      const flyctlBin = resolveFlyctlBin();
      const deployArgs = ['deploy', '--remote-only', '--ha=false', '--yes'];
      if (!o.quiet) {
        console.log(`[publish-fly-wave] Running: ${flyctlBin} ${deployArgs.join(' ')}`);
      }
      const proc = spawnSync(flyctlBin, deployArgs, {
        cwd: o.betaRoot,
        stdio: 'inherit'
      });
      if (proc.error) throw proc.error;
      if (proc.status !== 0) {
        throw new Error(`flyctl deploy exited with status ${proc.status}`);
      }
      results.deployedStatic = true;
    }
  }

  // Step 2: Stream release binaries + Fly-native manifest.json
  if (!o.skipBinaries) {
    const workingManifest = JSON.parse(fs.readFileSync(o.manifestPath, 'utf8'));
    const initialManifestSnapshot = JSON.stringify(workingManifest);
    const notesMap = (o.notesPath && fs.existsSync(o.notesPath))
      ? JSON.parse(fs.readFileSync(o.notesPath, 'utf8'))
      : {};
    const stampIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const tempBackfillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-backfill-'));

    try {
      const allowedBackfillOrigins = [];
      try {
        const parsedBase = new URL(baseUrl);
        if (isLoopbackHost(parsedBase.hostname)) {
          allowedBackfillOrigins.push(parsedBase.origin);
        }
      } catch (_) {}
      const targets = await collectReleaseTargets(workingManifest, {
        apkDir: o.apkDir,
        backfillFromCurrent: Boolean(o.backfillFromCurrent),
        dryRun: Boolean(o.dryRun),
        allowDowngrade: Boolean(o.allowDowngrade),
        quiet: Boolean(o.quiet),
        tempBackfillDir,
        notesMap,
        stampIso,
        allowedBackfillOrigins
      });

      const uploadedFileNames = new Set();
      for (const item of targets) {
        uploadedFileNames.add(item.fileName);
        if (o.dryRun) {
          if (!o.quiet) {
            console.log(
              `[publish-fly-wave] [DRY-RUN] Would PUT ${baseUrl}/api/admin/releases/${o.tag}/${item.fileName} ` +
              `(${item.source}, ${item.sizeMb} MB, sha256=${item.sha256Short})`
            );
          }
          results.uploadedBinaries.push({
            id: item.id,
            fileName: item.fileName,
            source: item.source,
            sizeMb: item.sizeMb,
            sha256Short: item.sha256Short
          });
          continue;
        }

        if (!o.quiet) {
          console.log(
            `[publish-fly-wave] Uploading ${item.fileName} (${item.source}, ${item.sizeMb} MB, sha256=${item.sha256Short})...`
          );
        }
        const putRes = await streamPutReleaseBinary({
          baseUrl,
          tag: o.tag,
          fileName: item.fileName,
          filePath: item.localPath,
          sizeBytes: item.sizeBytes,
          sha256: item.sha256,
          publishToken
        });
        results.uploadedBinaries.push(Object.assign({ id: item.id, source: item.source }, putRes));

        // Optional Tigris S3 mirror when .tigris-local/credentials.json is present & --tigris-s3 enabled
        const tigrisPath = o.tigrisCredsPath || DEFAULT_TIGRIS_CREDS_PATH;
        if (o.tigrisS3 && fs.existsSync(tigrisPath)) {
          const tCreds = JSON.parse(fs.readFileSync(tigrisPath, 'utf8'));
          const s3Res = await uploadToTigrisS3({
            filePath: item.localPath,
            objectKey: `releases/${o.tag}/${item.fileName}`,
            bucket: tCreds.bucket,
            endpointUrl: tCreds.endpointUrl || 'https://fly.storage.tigris.dev',
            region: tCreds.region || 'auto',
            accessKeyId: tCreds.accessKeyId,
            secretAccessKey: tCreds.secretAccessKey,
            payloadSha256: item.sha256
          });
          results.tigrisUploads.push(s3Res);
        }
      }

      syncManifestUpdatedAt(workingManifest);
      const localManifestMutated = JSON.stringify(workingManifest) !== initialManifestSnapshot;
      results.localManifestMutated = localManifestMutated;

      const flyManifest = buildFlyNativeManifest(workingManifest, {
        baseUrl,
        tag: o.tag,
        uploadedFiles: uploadedFileNames
      });
      results.flyManifest = flyManifest;

      if (o.dryRun) {
        if (localManifestMutated && !o.quiet) {
          console.warn(
            `[publish-fly-wave] WARNING: workingManifest mutated in memory vs on-disk ${path.basename(o.manifestPath)} ` +
            '(dry-run leaves disk untouched; a live run will sync local manifest.json).'
          );
        }
        if (!o.quiet) {
          console.log(`[publish-fly-wave] [DRY-RUN] Would PUT ${baseUrl}/api/admin/manifest (hubUrl=${flyManifest.hubUrl})`);
        }
      } else {
        const manRes = await putFlyManifest({
          baseUrl,
          manifest: flyManifest,
          publishToken
        });
        results.manifestPublished = Boolean(manRes && manRes.ok);
        if (!o.quiet) {
          console.log(`[publish-fly-wave] Published Fly-native manifest.json (updatedAt=${manRes.updatedAt})`);
        }
        if (localManifestMutated && results.manifestPublished) {
          if (o.syncLocalManifest !== false) {
            fs.writeFileSync(o.manifestPath, JSON.stringify(workingManifest, null, 2) + '\n');
            const targetIndexPath = o.indexPath || (
              path.resolve(o.manifestPath) === path.resolve(DEFAULT_MANIFEST_PATH) ? DEFAULT_INDEX_PATH : ''
            );
            if (targetIndexPath && fs.existsSync(targetIndexPath)) {
              fs.writeFileSync(targetIndexPath, refreshIndexHtml(fs.readFileSync(targetIndexPath, 'utf8'), workingManifest));
            }
            results.localManifestSynced = true;
            if (!o.quiet) {
              console.log(`[publish-fly-wave] Synced mutated manifest back to local ${path.basename(o.manifestPath)} (prevents SHA revert on next wave).`);
            }
          } else if (!o.quiet) {
            console.warn(
              `[publish-fly-wave] WARNING: workingManifest mutated vs on-disk ${path.basename(o.manifestPath)} ` +
              '(syncLocalManifest=false) — sync local manifest.json before next release wave to avoid reverting Fly SHAs.'
            );
          }
        }
      }
    } finally {
      try {
        fs.rmSync(tempBackfillDir, { recursive: true, force: true });
      } catch (_) {}
    }
  }

  return results;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  publishFlyWave(args)
    .then((res) => {
      console.log(
        `[publish-fly-wave] Done (dryRun=${res.dryRun}, deployedStatic=${res.deployedStatic}, ` +
        `binaries=${res.uploadedBinaries.length}, manifestPublished=${res.manifestPublished})`
      );
    })
    .catch((err) => {
      console.error('[publish-fly-wave] FAILED:', err && err.message ? err.message : String(err));
      process.exit(1);
    });
}

module.exports = {
  APP_CARD_IDS,
  parseArgs,
  redactSecrets,
  loadFlyPublishConfig,
  resolveFlyctlBin,
  computeFileSha256,
  downloadFileWithSha256,
  streamPutReleaseBinary,
  putFlyManifest,
  buildFlyNativeManifest,
  buildAwsSigV4Headers,
  uploadToTigrisS3,
  publishFlyWave
};
