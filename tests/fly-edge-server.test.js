#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Suite — Fly.io Edge Server, Bundle Stager & Wave Publisher Test Suite
 * ---------------------------------------------------------------------------------
 * Run: `node tests/fly-edge-server.test.js`
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const {
  createFlyEdgeServer,
  isValidSegment,
  verifyBearerToken,
  parseByteRange
} = require('../fly-server/server');
const {
  refreshIndexHtml,
  applyApkInfoToApp,
  applyDesktopExeInfo,
  applyPluginZipInfo,
  detectApkDowngrade,
  readCuratedUpcomingNotes,
  normalizeCuratedAppItems,
  truncateOnWordBoundary,
  resolveAutoNotesForApp
} = require('../scripts/sync-manifest');
const { SUITE_REPOS: UPCOMING_SUITE_REPOS, syncUpcoming } = require('../scripts/sync-upcoming');
const {
  parseArgs: parseReleaseWaveArgs,
  resolveWavePlayTargets,
  buildLocalSuiteBuilderArgs,
  buildWavePlayPublishCalls,
  inspectStandaloneLuthierEqApk,
  buildStandaloneLuthierEqRebuildPlan,
  rebuildStandaloneLuthierEqApk,
  stageStandaloneLuthierEqApk,
  buildReleaseNotesMap,
  graduatePublishedUpcomingDetails
} = require('../scripts/release-wave');
const { stageFlyBundle } = require('../scripts/stage-fly-bundle');
const {
  buildFlyNativeManifest,
  buildAwsSigV4Headers,
  redactSecrets,
  publishFlyWave,
  parseArgs: parseFlyWaveArgs
} = require('../scripts/publish-fly-wave');

const BETA_ROOT = path.resolve(__dirname, '..');

function httpRequestRaw(port, opts) {
  const {
    method = 'GET',
    reqPath = '/',
    headers = {},
    body = null
  } = opts || {};

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawBuffer = Buffer.concat(chunks);
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          buffer: rawBuffer,
          text: () => rawBuffer.toString('utf8'),
          json: () => JSON.parse(rawBuffer.toString('utf8'))
        });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(Buffer.isBuffer(body) ? body : Buffer.from(body));
    }
    req.end();
  });
}

function buildMaskedClientWsFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const maskKey = crypto.randomBytes(4);
  const len = data.length;
  let header;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = b0;
    header[1] = 0x80 | len;
    maskKey.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = b0;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskKey.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = b0;
    header[1] = 0x80 | 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
    maskKey.copy(header, 10);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = data[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function connectTestWsClient(port, wsPath) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n'
      );
    });

    let upgraded = false;
    let buf = Buffer.alloc(0);
    const receivedFrames = [];
    const waiters = [];

    function pushIncomingFrame(frame) {
      if (waiters.length > 0) {
        const w = waiters.shift();
        w(frame);
      } else {
        receivedFrames.push(frame);
      }
    }

    function drainWsFrames() {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = buf.readUInt32BE(2) * 4294967296 + buf.readUInt32BE(6);
          offset = 10;
        }
        if (masked) offset += 4;
        if (buf.length < offset + len) break;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        pushIncomingFrame({ opcode, fin, masked, payload });
      }
    }

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const headerBlock = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        const statusLine = headerBlock.split('\r\n')[0];
        if (!statusLine.includes('101')) {
          socket.destroy();
          reject(new Error(`WS upgrade rejected: ${statusLine}`));
          return;
        }
        assert(
          headerBlock.includes(`Sec-WebSocket-Accept: ${expectedAccept}`),
          'Expected RFC 6455 Sec-WebSocket-Accept header'
        );
        upgraded = true;
        resolve({
          socket,
          sendFrame(opcode, payload, fin = true) {
            socket.write(buildMaskedClientWsFrame(opcode, payload, fin));
          },
          nextFrame(timeoutMs = 2000) {
            if (receivedFrames.length > 0) {
              return Promise.resolve(receivedFrames.shift());
            }
            return new Promise((resFrame, rejFrame) => {
              const timer = setTimeout(() => {
                const i = waiters.indexOf(onFrame);
                if (i >= 0) waiters.splice(i, 1);
                rejFrame(new Error(`Timed out waiting for WS frame on ${wsPath}`));
              }, timeoutMs);
              function onFrame(f) {
                clearTimeout(timer);
                resFrame(f);
              }
              waiters.push(onFrame);
            });
          },
          close() {
            try { socket.destroy(); } catch (_) {}
          }
        });
      }
      if (upgraded && buf.length > 0) {
        drainWsFrames();
      }
    });

    socket.on('error', (err) => {
      if (!upgraded) reject(err);
    });
  });
}

async function runTests() {
  let passed = 0;
  function ok(label) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  }

  console.log('[fly-edge-server.test] Starting verification...');

  // -------------------------------------------------------------------------
  // 1. Unit checks: segment validation, constant-time Bearer check, Range math
  // -------------------------------------------------------------------------
  assert.strictEqual(isValidSegment('v1.1.0'), true);
  assert.strictEqual(isValidSegment('GuitarForge-ToneStudio-v1.1.0.apk'), true);
  assert.strictEqual(isValidSegment('..'), false);
  assert.strictEqual(isValidSegment('.'), false);
  assert.strictEqual(isValidSegment('foo..bar'), false);
  assert.strictEqual(isValidSegment('a/b'), false);
  assert.strictEqual(isValidSegment('a\\b'), false);
  assert.strictEqual(isValidSegment('foo%2fbar'), false);

  assert.strictEqual(verifyBearerToken('Bearer super-secret-token-123', 'super-secret-token-123'), true);
  assert.strictEqual(verifyBearerToken('Bearer wrong-token', 'super-secret-token-123'), false);
  assert.strictEqual(verifyBearerToken('Basic super-secret-token-123', 'super-secret-token-123'), false);
  assert.strictEqual(verifyBearerToken('Bearer anything', ''), false);

  assert.deepStrictEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepStrictEqual(parseByteRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=-200', 1000), { start: 800, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=900-5000', 1000), { start: 900, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=1000-1050', 1000), { unsatisfiable: true });
  assert.deepStrictEqual(parseByteRange('bytes=500-200', 1000), { unsatisfiable: true });
  ok('Unit guards: path segments, constant-time SHA-256 Bearer auth & RFC 9110 Range parser');

  // -------------------------------------------------------------------------
  // 2. Ephemeral Fly Edge Server fixture & HTTP routes
  // -------------------------------------------------------------------------
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-edge-test-'));
  const publicDir = path.join(tmpRoot, 'public');
  const releasesDir = path.join(tmpRoot, 'releases');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(releasesDir, { recursive: true });

  const fallbackManifest = {
    schema: 'luthierlabs-beta-manifest/v1',
    updatedAt: '2026-12-01T00:00:00Z',
    hubUrl: 'https://fallback.example/',
    apps: { GUITARFORGE: { version: '1.1.0' } }
  };
  fs.writeFileSync(path.join(publicDir, 'manifest.json'), JSON.stringify(fallbackManifest, null, 2));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>Hub Root</body></html>');
  fs.writeFileSync(path.join(publicDir, 'sw.js'), "const CACHE_NAME = 'll-test-v1';\n");

  for (const slug of ['guitarforge', 'toneforge', 'fretforge', 'precision-strobe', 'studio', 'luthiereq']) {
    const dir = path.join(publicDir, slug);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><title>${slug}</title>` + 'A'.repeat(2048));
    fs.writeFileSync(path.join(dir, 'app.js'), `window.__APP = "${slug}";\n` + '// pad\n'.repeat(300));
    fs.writeFileSync(path.join(dir, 'sw.js'), `const CACHE_NAME = '${slug}-v10';\n`);
  }
  fs.writeFileSync(path.join(publicDir, 'guitarforge', 'quartet-hub.html'), '<!doctype html><title>Quartet Split Hub</title>');
  fs.writeFileSync(
    path.join(publicDir, 'guitarforge', 'glasses-hud.html'),
    '<!doctype html><html><head><title>LuthierLabs Glasses HUD</title><style>html,body{background:#000000;color:#00FF66;}</style></head><body><script>window.LL_GlassesHud={};</script></body></html>'
  );

  const TEST_TOKEN = 'test_fly_pub_' + crypto.randomBytes(16).toString('hex');
  const server = createFlyEdgeServer({
    publicDir,
    releasesDir,
    publishToken: TEST_TOKEN,
    maxUploadBytes: 2 * 1024 * 1024, // 2 MB cap for fast 413 testing
    wsCleanupIntervalMs: 300
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 2a. /healthz
    const health = await httpRequestRaw(port, { reqPath: '/healthz' });
    assert.strictEqual(health.statusCode, 200);
    assert.deepStrictEqual(health.json(), {
      ok: true,
      service: 'luthierlabs-suite-fly',
      hasPublishSecret: true,
      releasesReady: true
    });
    assert.strictEqual(health.headers['cross-origin-opener-policy'], 'same-origin-allow-popups');
    assert.strictEqual(health.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(health.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    ok('GET /healthz + COOP same-origin-allow-popups & security headers');

    // 2b. /manifest.json fallback -> PUT /api/admin/manifest -> live override
    const manFallback = await httpRequestRaw(port, { reqPath: '/manifest.json' });
    assert.strictEqual(manFallback.statusCode, 200);
    assert.strictEqual(manFallback.headers['cache-control'], 'no-cache, no-store, must-revalidate');
    assert.strictEqual(manFallback.headers['access-control-allow-origin'], '*');
    assert.strictEqual(manFallback.json().hubUrl, 'https://fallback.example/');

    const unauthMan = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/manifest',
      body: JSON.stringify(fallbackManifest)
    });
    assert.strictEqual(unauthMan.statusCode, 401);

    const badSchemaMan = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/manifest',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      body: JSON.stringify({ schema: 'wrong', apps: null })
    });
    assert.strictEqual(badSchemaMan.statusCode, 422);

    const liveManifest = {
      schema: 'luthierlabs-beta-manifest/v1',
      updatedAt: '2026-12-07T10:00:00Z',
      hubUrl: 'https://luthierlabs-suite.fly.dev/',
      apps: {
        GUITARFORGE: {
          version: '1.1.0',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk'
        }
      }
    };
    const putManRes = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/manifest',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(liveManifest)
    });
    assert.strictEqual(putManRes.statusCode, 200);
    assert.deepStrictEqual(putManRes.json(), { ok: true, updatedAt: '2026-12-07T10:00:00Z' });

    const manLive = await httpRequestRaw(port, { reqPath: '/manifest.json' });
    assert.strictEqual(manLive.statusCode, 200);
    assert.strictEqual(manLive.json().hubUrl, 'https://luthierlabs-suite.fly.dev/');
    ok('GET/HEAD /manifest.json fallback & authenticated atomic PUT /api/admin/manifest');

    // 2c. Admin binary upload, SHA-256 verification, 413 cap, traversal rejection & HTTP 206 Range downloads
    const apkPayload = crypto.randomBytes(65536);
    const apkSha = crypto.createHash('sha256').update(apkPayload).digest('hex');

    // Unauthorized PUT
    const unauthPut = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.1.0/TestApp.apk',
      headers: { Authorization: 'Bearer wrong' },
      body: apkPayload
    });
    assert.strictEqual(unauthPut.statusCode, 401);

    // Path traversal rejections
    for (const badPath of [
      '/releases/v1.1.0/../manifest.json',
      '/releases/v1.1.0/%2e%2e%2fmanifest.json',
      '/releases/..%2fv1.1.0/TestApp.apk',
      '/api/admin/releases/v1.1.0/..%2fhack.apk',
      '/../manifest.json'
    ]) {
      const travRes = await httpRequestRaw(port, {
        method: badPath.startsWith('/api/') ? 'PUT' : 'GET',
        reqPath: badPath,
        headers: { Authorization: `Bearer ${TEST_TOKEN}` }
      });
      assert.strictEqual(travRes.statusCode, 400, `Expected 400 for ${badPath}, got ${travRes.statusCode}`);
    }

    // SHA-256 mismatch -> 422 and zero .part-* leftovers
    const badShaPut = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.1.0/TestApp.apk',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'X-Expected-SHA256': '000000000000'
      },
      body: apkPayload
    });
    assert.strictEqual(badShaPut.statusCode, 422);
    const v110Dir = path.join(releasesDir, 'v1.1.0');
    if (fs.existsSync(v110Dir)) {
      assert.strictEqual(fs.readdirSync(v110Dir).length, 0, 'Expected zero leftover .part files after 422');
    }

    // Exceed maxUploadBytes (2 MB test cap) -> 413
    const tooBigRes = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.1.0/Huge.exe',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Length': String(3 * 1024 * 1024)
      }
    });
    assert.strictEqual(tooBigRes.statusCode, 413);

    // Valid streaming upload (64-char SHA-256) + .exe (12-char SHA-256 prefix) + .zip
    const goodApkPut = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'X-Expected-SHA256': apkSha
      },
      body: apkPayload
    });
    assert.strictEqual(goodApkPut.statusCode, 200);
    const putJson = goodApkPut.json();
    assert.strictEqual(putJson.ok, true);
    assert.strictEqual(putJson.fileName, 'GuitarForge-ToneStudio-v1.1.0.apk');
    assert.strictEqual(putJson.sizeBytes, apkPayload.length);
    assert.strictEqual(putJson.sha256, apkSha);
    assert.strictEqual(putJson.sha256Short, apkSha.slice(0, 12));
    assert(fs.existsSync(path.join(v110Dir, 'GuitarForge-ToneStudio-v1.1.0.apk.sha256')));

    const exePayload = crypto.randomBytes(4096);
    const exeShaShort = crypto.createHash('sha256').update(exePayload).digest('hex').slice(0, 12);
    const goodExePut = await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.1.0/Setup-v1.1.0.exe',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'X-Expected-SHA256': exeShaShort
      },
      body: exePayload
    });
    assert.strictEqual(goodExePut.statusCode, 200);

    // Full download + MIME + headers
    const fullGet = await httpRequestRaw(port, {
      reqPath: '/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk'
    });
    assert.strictEqual(fullGet.statusCode, 200);
    assert.strictEqual(fullGet.headers['content-type'], 'application/vnd.android.package-archive');
    assert.strictEqual(fullGet.headers['accept-ranges'], 'bytes');
    assert.strictEqual(fullGet.headers['content-disposition'], 'attachment; filename="GuitarForge-ToneStudio-v1.1.0.apk"');
    assert.strictEqual(fullGet.headers['access-control-allow-origin'], '*');
    assert(fullGet.buffer.equals(apkPayload));

    const exeHead = await httpRequestRaw(port, {
      method: 'HEAD',
      reqPath: '/releases/v1.1.0/Setup-v1.1.0.exe'
    });
    assert.strictEqual(exeHead.statusCode, 200);
    assert.strictEqual(exeHead.headers['content-type'], 'application/vnd.microsoft.portable-executable');
    assert.strictEqual(exeHead.headers['content-length'], String(exePayload.length));
    assert.strictEqual(exeHead.buffer.length, 0);

    // HTTP 206 Partial Content Range requests
    const rangeMid = await httpRequestRaw(port, {
      reqPath: '/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
      headers: { Range: 'bytes=1024-4095' }
    });
    assert.strictEqual(rangeMid.statusCode, 206);
    assert.strictEqual(rangeMid.headers['content-range'], `bytes 1024-4095/${apkPayload.length}`);
    assert.strictEqual(rangeMid.headers['content-length'], '3072');
    assert(rangeMid.buffer.equals(apkPayload.subarray(1024, 4096)));

    const rangeTail = await httpRequestRaw(port, {
      reqPath: '/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
      headers: { Range: 'bytes=-512' }
    });
    assert.strictEqual(rangeTail.statusCode, 206);
    assert(rangeTail.buffer.equals(apkPayload.subarray(apkPayload.length - 512)));

    const range416 = await httpRequestRaw(port, {
      reqPath: '/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
      headers: { Range: 'bytes=999999-1000000' }
    });
    assert.strictEqual(range416.statusCode, 416);
    ok('PUT /api/admin/releases + SHA-256 guard + GET/HEAD /releases + HTTP 206 Partial Content');

    // 2d. Static PWA directory redirects, /quartet-hub.html redirect, /support, Cache-Control & Gzip
    for (const slug of ['guitarforge', 'toneforge', 'fretforge', 'precision-strobe', 'studio', 'luthiereq']) {
      const redir = await httpRequestRaw(port, { reqPath: `/${slug}?from=hub` });
      assert.strictEqual(redir.statusCode, 301);
      assert.strictEqual(redir.headers.location, `/${slug}/?from=hub`);
    }

    const supRes = await httpRequestRaw(port, { reqPath: '/support' });
    assert.strictEqual(supRes.statusCode, 200);
    assert(supRes.text().includes('LuthierEQ') && supRes.text().includes('com.luthierlab.luthiereq'),
      'GET /support must list LuthierEQ (com.luthierlab.luthiereq)');

    // Legacy SoundForge EQ route: HTTP 301 redirect to /luthiereq/ + HTTP 200 kill-switch /soundforge-eq/sw.js
    for (const [reqPath, expectLoc] of [
      ['/soundforge-eq', '/luthiereq/'],
      ['/soundforge-eq/', '/luthiereq/'],
      ['/soundforge-eq/index.html', '/luthiereq/index.html'],
      ['/soundforge-eq/?from=legacy', '/luthiereq/?from=legacy']
    ]) {
      const sfRedir = await httpRequestRaw(port, { reqPath });
      assert.strictEqual(sfRedir.statusCode, 301, `Expected 301 for legacy ${reqPath}`);
      assert.strictEqual(sfRedir.headers.location, expectLoc);
    }
    const sfSw = await httpRequestRaw(port, { reqPath: '/soundforge-eq/sw.js' });
    assert.strictEqual(sfSw.statusCode, 200);
    assert(/javascript/.test(String(sfSw.headers['content-type'])), 'Legacy SoundForge EQ kill-switch SW must be served as JavaScript');
    assert.strictEqual(sfSw.headers['service-worker-allowed'], '/soundforge-eq/');
    const sfSwTxt = sfSw.buffer.toString('utf8');
    assert(sfSwTxt.includes('caches.delete') && sfSwTxt.includes('registration.unregister()') && sfSwTxt.includes("'/luthiereq/'"),
      'Legacy SoundForge EQ kill-switch SW must delete old caches, unregister itself, and navigate to /luthiereq/');

    // Retired EarForge: every /earforge URL lands in the FretForge Ear Gym; its old SW is replaced by a kill-switch.
    for (const [reqPath, expectLoc] of [
      ['/earforge', '/fretforge/#eargym'],
      ['/earforge/', '/fretforge/#eargym'],
      ['/earforge/index.html', '/fretforge/#eargym'],
      ['/earforge/?drill=DRILL_EQ_SNIPER', '/fretforge/#eargym=DRILL_EQ_SNIPER']
    ]) {
      const efRedir = await httpRequestRaw(port, { reqPath });
      assert.strictEqual(efRedir.statusCode, 302, `Expected 302 for retired ${reqPath}`);
      assert.strictEqual(efRedir.headers.location, expectLoc);
    }
    const efSw = await httpRequestRaw(port, { reqPath: '/earforge/sw.js' });
    assert.strictEqual(efSw.statusCode, 200);
    assert(/javascript/.test(String(efSw.headers['content-type'])), 'Kill-switch SW must be served as JavaScript');
    assert(efSw.buffer.toString('utf8').includes('registration.unregister()'), 'Kill-switch SW must unregister the retired EarForge worker');

    const qhRedir = await httpRequestRaw(port, { reqPath: '/quartet-hub.html?split=1' });
    assert.strictEqual(qhRedir.statusCode, 302);
    assert.strictEqual(qhRedir.headers.location, '/guitarforge/quartet-hub.html?split=1');

    const swRes = await httpRequestRaw(port, { reqPath: '/guitarforge/sw.js' });
    assert.strictEqual(swRes.statusCode, 200);
    assert.strictEqual(swRes.headers['cache-control'], 'no-cache');

    const jsGzipRes = await httpRequestRaw(port, {
      reqPath: '/toneforge/app.js',
      headers: { 'Accept-Encoding': 'gzip, deflate' }
    });
    assert.strictEqual(jsGzipRes.statusCode, 200);
    assert.strictEqual(jsGzipRes.headers['cache-control'], 'public, max-age=3600');
    assert.strictEqual(jsGzipRes.headers['content-encoding'], 'gzip');
    const gunzipped = zlib.gunzipSync(jsGzipRes.buffer).toString('utf8');
    assert(gunzipped.includes('window.__APP = "toneforge";'));
    ok('Static 6-PWA 301 redirects, /support, /quartet-hub.html redirect, Cache-Control & gzip compression');

    // 2e. RFC 6455 WebSocket Relay (/studiomesh-ws & /jamlink-ws)
    const wsA = await connectTestWsClient(port, '/studiomesh-ws?pin=4821');
    const wsB = await connectTestWsClient(port, '/studiomesh-ws?pin=4821');
    const wsOtherPin = await connectTestWsClient(port, '/studiomesh-ws?pin=9999');
    const jl1 = await connectTestWsClient(port, '/jamlink-ws?room=duet-alpha');
    const jl2 = await connectTestWsClient(port, '/jamlink-ws?room=duet-alpha');

    // Ping -> Pong
    wsA.sendFrame(0x9, 'hb-42');
    const pong = await wsA.nextFrame();
    assert.strictEqual(pong.opcode, 0xA);
    assert.strictEqual(pong.masked, false);
    assert.strictEqual(pong.payload.toString('utf8'), 'hb-42');

    // Masked text broadcast within pin=4821 only
    const meshPayload = JSON.stringify({ type: 'LIVE_PITCH', payload: { noteName: 'E2', cents: 0.2 } });
    wsA.sendFrame(0x1, meshPayload);
    const fromA = await wsB.nextFrame();
    assert.strictEqual(fromA.opcode, 0x1);
    assert.strictEqual(fromA.masked, false);
    assert.strictEqual(fromA.payload.toString('utf8'), meshPayload);

    // Extended-length (>126 bytes) masked binary broadcast on /jamlink-ws
    const binAudio = crypto.randomBytes(2048);
    jl1.sendFrame(0x2, binAudio);
    const jlRecv = await jl2.nextFrame();
    assert.strictEqual(jlRecv.opcode, 0x2);
    assert(jlRecv.payload.equals(binAudio));

    // Verify wsOtherPin did not receive pin=4821 traffic by pinging it and reading its first frame (Pong)
    wsOtherPin.sendFrame(0x9, 'check-isolation');
    const isoPong = await wsOtherPin.nextFrame();
    assert.strictEqual(isoPong.opcode, 0xA);
    assert.strictEqual(isoPong.payload.toString('utf8'), 'check-isolation');

    wsA.close();
    wsB.close();
    wsOtherPin.close();
    jl1.close();
    jl2.close();

    // Wait >300ms cleanup cycle so closed sockets are swept cleanly
    await new Promise((r) => setTimeout(r, 450));
    assert.strictEqual(server.wsRooms.size, 0, 'Expected WS room sweep to remove closed sockets');
    ok('RFC 6455 WebSocket relay (/studiomesh-ws & /jamlink-ws): room isolation, binary/text, Ping/Pong & cleanup');

    // -----------------------------------------------------------------------
    // 3. End-to-End Wave Publisher + Backfill against local Fly Edge Server
    // -----------------------------------------------------------------------
    const waveTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-wave-test-'));
    const localApkDir = path.join(waveTmp, 'apk-dir');
    fs.mkdirSync(localApkDir, { recursive: true });

    // Host a fake "upstream backfill" binary on our local server first
    const backfillBytes = Buffer.from('FAKE_BACKFILL_LLABS_STUDIO_APK_' + 'X'.repeat(512), 'utf8');
    const backfillSha = crypto.createHash('sha256').update(backfillBytes).digest('hex');
    await httpRequestRaw(port, {
      method: 'PUT',
      reqPath: '/api/admin/releases/v1.0.9/LLabsSTUDIO-v1.1.0.apk',
      headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'X-Expected-SHA256': backfillSha },
      body: backfillBytes
    });

    // Place one local plugin zip in localApkDir
    const localWinZip = Buffer.from('PK\x03\x04FAKE_VST3_ZIP_PAYLOAD', 'utf8');
    const localWinZipSha = crypto.createHash('sha256').update(localWinZip).digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(localApkDir, 'ToneForgeStudio-Plugins-Windows.zip'), localWinZip);

    const testManifestPath = path.join(waveTmp, 'manifest.json');
    const baseUrlLocal = `http://127.0.0.1:${port}`;
    fs.writeFileSync(testManifestPath, JSON.stringify({
      schema: 'luthierlabs-beta-manifest/v1',
      updatedAt: '2026-12-07T00:00:00Z',
      hubUrl: 'https://luthierlabsllc.github.io/luthierlabs-beta/',
      apps: {
        LLABS_STUDIO: {
          version: '1.1.0',
          apkUrl: `${baseUrlLocal}/releases/v1.0.9/LLabsSTUDIO-v1.1.0.apk`,
          hubAnchorUrl: 'https://luthierlabsllc.github.io/luthierlabs-beta/#studio',
          sha256: backfillSha.slice(0, 12),
          sizeMb: '0.00',
          releaseHistory: []
        }
      },
      desktop: {
        win: {
          seq: 18,
          version: '1.1.0',
          exeUrl: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/LuthierLabs-Studio-Setup-v1.1.0-x64.exe',
          sha256: '0de2b246337a',
          sizeMb: '89.74'
        }
      },
      plugins: {
        win: {
          version: '3.8.0',
          label: 'Windows (.VST3 + .CLAP)',
          zipUrl: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/ToneForgeStudio-Plugins-Windows.zip',
          sha256: localWinZipSha,
          sizeMb: '0.00'
        }
      }
    }, null, 2));

    // Delete desktop.win backfill target for this quick test so only LLABS_STUDIO backfills from local
    const testManObj = JSON.parse(fs.readFileSync(testManifestPath, 'utf8'));
    testManObj.desktop.win.exeUrl = '';
    fs.writeFileSync(testManifestPath, JSON.stringify(testManObj, null, 2));

    const waveRes = await publishFlyWave({
      skipDeploy: true,
      backfillFromCurrent: true,
      apkDir: localApkDir,
      baseUrl: baseUrlLocal,
      publishToken: TEST_TOKEN,
      manifestPath: testManifestPath,
      quiet: true
    });

    assert.strictEqual(waveRes.ok, true);
    assert.strictEqual(waveRes.manifestPublished, true);
    assert.strictEqual(waveRes.uploadedBinaries.length, 2);
    assert.strictEqual(waveRes.flyManifest.hubUrl, `${baseUrlLocal}/`);
    assert.strictEqual(
      waveRes.flyManifest.apps.LLABS_STUDIO.apkUrl,
      `${baseUrlLocal}/releases/v1.1.0/LLabsSTUDIO-v1.1.0.apk`
    );
    assert.strictEqual(
      waveRes.flyManifest.apps.LLABS_STUDIO.hubAnchorUrl,
      `${baseUrlLocal}/#studio`
    );
    assert.strictEqual(
      waveRes.flyManifest.plugins.win.zipUrl,
      `${baseUrlLocal}/releases/v1.1.0/ToneForgeStudio-Plugins-Windows.zip`
    );

    const backfilledOnFly = await httpRequestRaw(port, {
      reqPath: '/releases/v1.1.0/LLabsSTUDIO-v1.1.0.apk'
    });
    assert.strictEqual(backfilledOnFly.statusCode, 200);
    assert(backfilledOnFly.buffer.equals(backfillBytes));

    // Verify AWS SigV4 helper & secret redaction
    const sigHdrs = buildAwsSigV4Headers({
      method: 'PUT',
      url: 'https://fly.storage.tigris.dev/ll-bucket/releases/v1.1.0/Test.apk',
      region: 'auto',
      accessKeyId: 'tid_test_key',
      secretAccessKey: 'tsec_super_secret_val',
      payloadSha256: backfillSha,
      contentLength: 1234,
      now: new Date('2026-12-07T09:00:00Z')
    });
    assert(/^AWS4-HMAC-SHA256 Credential=tid_test_key\/20261207\/auto\/s3\/aws4_request/.test(sigHdrs.Authorization));
    assert.strictEqual(redactSecrets('err with secret_abc_123', ['secret_abc_123']), 'err with [REDACTED]');

    fs.rmSync(waveTmp, { recursive: true, force: true });
    ok('publish-fly-wave.js: streaming upload, --backfill-from-current SHA-256 verification, Fly manifest rewrite & AWS SigV4');
  } finally {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      server.close(done);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      setTimeout(done, 400);
    });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  // 4. Beta Hub index.html compatibility w/ sync-manifest.js & Fly DOM hydration
  // -------------------------------------------------------------------------
  const realManifest = JSON.parse(fs.readFileSync(path.join(BETA_ROOT, 'manifest.json'), 'utf8'));
  const realIndexHtml = fs.readFileSync(path.join(BETA_ROOT, 'index.html'), 'utf8');
  assert.strictEqual(
    refreshIndexHtml(realIndexHtml, realManifest),
    realIndexHtml,
    'Expected scripts/sync-manifest.js refreshIndexHtml() to be 100% idempotent on index.html'
  );

  // Verify buildFlyNativeManifest on full real manifest.json
  const fullFlyMan = buildFlyNativeManifest(realManifest, {
    baseUrl: 'https://luthierlabs-suite.fly.dev',
    tag: 'v1.1.0'
  });
  assert.strictEqual(fullFlyMan.hubUrl, 'https://luthierlabs-suite.fly.dev/');
  assert.strictEqual(
    fullFlyMan.apps.GUITARFORGE.apkUrl,
    'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk'
  );
  assert.strictEqual(fullFlyMan.apps.PRECISION_STROBE.hubAnchorUrl, 'https://luthierlabs-suite.fly.dev/#strobe');
  assert.strictEqual(
    fullFlyMan.desktop.win.exeUrl,
    'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierLabs-Studio-Setup-v1.1.0-x64.exe'
  );
  assert.strictEqual(
    fullFlyMan.plugins.win.zipUrl,
    'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForgeStudio-Plugins-Windows.zip'
  );

  // Execute index.html's first script block in a lightweight sandbox for Fly.io vs GitHub Pages hostnames
  const scriptMatches = Array.from(realIndexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g));
  assert(scriptMatches.length >= 2, 'Expected 2 inline <script> blocks in LuthierLabs-Beta/index.html');

  function simulateFirstScriptForHost(hostname) {
    const cards = {};
    const pluginRowObj = { id: 'toneforge-plugins-row' };
    ['desktop-win', 'guitarforge', 'toneforge', 'fretforge', 'strobe', 'studio', 'luthiereq'].forEach((id) => {
      const links = [{
        href: `https://luthierlabs-suite.fly.dev/${id}/`,
        getAttribute(attr) { return attr === 'href' ? this.href : null; },
        closest: () => null
      }];
      if (id === 'toneforge') {
        links.push({
          href: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/ToneForgeStudio-Plugins-Windows.zip',
          getAttribute(attr) { return attr === 'href' ? this.href : null; },
          closest: (sel) => (sel === '#toneforge-plugins-row' ? pluginRowObj : null)
        });
      }
      cards[id] = {
        id,
        querySelectorAll: (sel) => ((sel === '.web-preview-btn' || sel === '.actions > .web-preview-btn') ? links : []),
        _links: links
      };
    });

    const sandbox = {
      window: {
        location: {
          protocol: 'https:',
          hostname,
          origin: `https://${hostname}`,
          pathname: '/'
        }
      },
      navigator: {},
      setTimeout,
      clearTimeout,
      document: {
        getElementById: (id) => cards[id] || { style: {}, addEventListener: () => {} },
        querySelectorAll: () => []
      }
    };
    vm.runInNewContext(scriptMatches[0][1], sandbox);
    return { cards, baseUrl: sandbox.window.__LL_BETA_BASE_URL__ };
  }

  const flySim = simulateFirstScriptForHost('luthierlabs-suite.fly.dev');
  assert.strictEqual(flySim.baseUrl, 'https://luthierlabs-suite.fly.dev/');
  assert.strictEqual(flySim.cards['desktop-win']._links[0].href, './guitarforge/quartet-hub.html');
  assert.strictEqual(flySim.cards.guitarforge._links[0].href, './guitarforge/');
  assert.strictEqual(flySim.cards.toneforge._links[0].href, './toneforge/');
  assert.strictEqual(
    flySim.cards.toneforge._links[1].href,
    'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/ToneForgeStudio-Plugins-Windows.zip',
    'Plugin .ZIP link inside #toneforge-plugins-row must not be overwritten with ./toneforge/'
  );
  assert.strictEqual(flySim.cards.fretforge._links[0].href, './fretforge/');
  assert.strictEqual(flySim.cards.strobe._links[0].href, './precision-strobe/');
  assert.strictEqual(flySim.cards.studio._links[0].href, './studio/');
  assert.strictEqual(flySim.cards.luthiereq._links[0].href, './luthiereq/');

  const ghSim = simulateFirstScriptForHost('luthierlabsllc.github.io');
  assert.strictEqual(ghSim.baseUrl, 'https://luthierlabsllc.github.io/luthierlabs-beta/');
  assert.strictEqual(ghSim.cards.guitarforge._links[0].href, 'https://luthierlabs-suite.fly.dev/guitarforge/');
  assert.strictEqual(ghSim.cards.luthiereq._links[0].href, 'https://luthierlabs-suite.fly.dev/luthiereq/');
  ok('LuthierLabs-Beta/index.html: sync-manifest.js idempotency & Fly.io same-origin preview hydration');

  // -------------------------------------------------------------------------
  // 5. Stage real .fly-stage/public bundle check
  // -------------------------------------------------------------------------
  const staged = stageFlyBundle({ quiet: true });
  assert.strictEqual(staged.ok, true);
  assert.strictEqual(staged.apps.length, 6);
  assert(fs.existsSync(path.join(staged.outDir, 'index.html')));
  assert(fs.existsSync(path.join(staged.outDir, 'manifest.json')));
  assert(fs.existsSync(path.join(staged.outDir, 'guitarforge', 'quartet-hub.html')));
  assert(fs.existsSync(path.join(staged.outDir, 'luthiereq', 'index.html')));
  assert(fs.existsSync(path.join(staged.outDir, 'assets', 'suite-luthiereq.png')));
  assert(!fs.existsSync(path.join(staged.outDir, '.tigris-local')));
  ok(`stage-fly-bundle.js: staged all 6 Suite PWAs (${staged.totalFiles} files, ${staged.totalMb} MB)`);

  // 5b. LuthierEQ wiring: no-.git sync-manifest resilience, Fly manifest rewrite & on-demand APK seeding
  {
    const { resolveAutoNotesForApp, SUITE_APP_SEEDS } = require('../scripts/sync-manifest');
    assert.strictEqual(SUITE_APP_SEEDS.LUTHIER_EQ.apkFileName, 'LuthierEQ-v1.0.0.apk');
    assert.strictEqual(SUITE_APP_SEEDS.LUTHIER_EQ.cardId, 'luthiereq');
    assert(Array.isArray(resolveAutoNotesForApp('LUTHIER_EQ', { manifest: realManifest })));
    const leqFlyMan = buildFlyNativeManifest({
      schema: 'luthierlabs-beta-manifest/v1',
      apps: {
        LUTHIER_EQ: {
          version: '1.0.0',
          apkUrl: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/LuthierEQ-v1.0.0.apk'
        }
      }
    }, { baseUrl: 'https://luthierlabs-suite.fly.dev', tag: 'v1.1.0' });
    assert.strictEqual(leqFlyMan.apps.LUTHIER_EQ.hubAnchorUrl, 'https://luthierlabs-suite.fly.dev/#luthiereq');
    assert.strictEqual(leqFlyMan.apps.LUTHIER_EQ.apkUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk');

    // Dry-run publishFlyWave with LuthierEQ APK present vs absent (clean 5-app fallback)
    const leqTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-leq-'));
    try {
      const leqManPath = path.join(leqTmp, 'manifest.json');
      fs.writeFileSync(leqManPath, JSON.stringify({
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-20T00:00:00Z',
        apps: {
          GUITARFORGE: {
            version: '1.1.0',
            apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
            sha256: '5136d89b9cbc',
            releaseHistory: []
          }
        }
      }, null, 2));
      const emptyDir = path.join(leqTmp, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      const resNoApk = await publishFlyWave({
        skipDeploy: true,
        dryRun: true,
        apkDir: emptyDir,
        manifestPath: leqManPath,
        quiet: true
      });
      assert.strictEqual(resNoApk.uploadedBinaries.length, 0);
      assert.strictEqual(resNoApk.flyManifest.apps.LUTHIER_EQ, undefined, 'Normal 5-app wave without LuthierEQ APK must not emit phantom LUTHIER_EQ entry');

      const withApkDir = path.join(leqTmp, 'with-leq');
      fs.mkdirSync(withApkDir, { recursive: true });
      const realLeqApk = path.resolve(BETA_ROOT, '..', 'LuthierEQ', 'dist-release', 'LuthierEQ-v1.0.0.apk');
      if (fs.existsSync(realLeqApk)) {
        fs.copyFileSync(realLeqApk, path.join(withApkDir, 'LuthierEQ-v1.0.0.apk'));
      } else {
        fs.writeFileSync(path.join(withApkDir, 'LuthierEQ-v1.0.0.apk'), Buffer.from('FAKE_LEQ_APK_PAYLOAD'));
      }
      const resWithApk = await publishFlyWave({
        skipDeploy: true,
        dryRun: true,
        apkDir: withApkDir,
        manifestPath: leqManPath,
        quiet: true
      });
      assert.strictEqual(resWithApk.uploadedBinaries.length, 1);
      assert.strictEqual(resWithApk.uploadedBinaries[0].id, 'LUTHIER_EQ');
      assert.strictEqual(resWithApk.uploadedBinaries[0].fileName, 'LuthierEQ-v1.0.0.apk');
      assert.strictEqual(resWithApk.flyManifest.apps.LUTHIER_EQ.hubAnchorUrl, 'https://luthierlabs-suite.fly.dev/#luthiereq');
      assert.strictEqual(resWithApk.flyManifest.apps.LUTHIER_EQ.apkUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk');
      assert.strictEqual(resWithApk.flyManifest.apps.LUTHIER_EQ.version, '1.0.0');
    } finally {
      fs.rmSync(leqTmp, { recursive: true, force: true });
    }
    ok('LuthierEQ wiring: no-.git resilience, Fly manifest URLs & on-demand APK seeding / 5-app fallback');
  }

  // -------------------------------------------------------------------------
  // 6. Specific release notes guard & --manifest-only CLI flag
  // -------------------------------------------------------------------------
  {
    const { notesForApp } = require('../scripts/sync-manifest');
    const { parseArgs } = require('../scripts/publish-fly-wave');
    assert.strictEqual(parseArgs(['--manifest-only']).manifestOnly, true);
    const autoCurated = notesForApp({}, 'FRETFORGE', {
      autoResolve: true,
      upcomingDetails: {
        apps: {
          FRETFORGE: [
            { title: 'Standard Dot Markers', detail: 'Replaced custom inlays with centered dots while keeping theme colors.' }
          ]
        }
      }
    });
    assert(autoCurated.length === 1 && autoCurated[0].includes('Standard Dot Markers') && !/Stability & maintenance/i.test(autoCurated[0]));

    const liveMan = JSON.parse(fs.readFileSync(path.join(BETA_ROOT, 'manifest.json'), 'utf8'));
    for (const [id, app] of Object.entries(liveMan.apps || {})) {
      for (const h of (app.releaseHistory || [])) {
        assert(
          !(Array.isArray(h.notes) && h.notes.length === 1 && /Stability & maintenance update/i.test(h.notes[0])),
          `Generic "Stability & maintenance update" note found in ${id} seq=${h.seq}`
        );
      }
    }
    for (const h of ((liveMan.desktop && liveMan.desktop.win && liveMan.desktop.win.releaseHistory) || [])) {
      assert(
        !(Array.isArray(h.notes) && h.notes.length === 1 && /Stability & maintenance update/i.test(h.notes[0])),
        `Generic "Stability & maintenance update" note found in DESKTOP_WIN seq=${h.seq}`
      );
    }
    ok('Specific release notes auto-resolver & zero-generic-notes manifest guard');
  }

  // -------------------------------------------------------------------------
  // 7. Zero-Account Encrypted Phone <-> PC Handoff Relay (/api/handoff)
  // -------------------------------------------------------------------------
  {
    const hoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-handoff-'));
    const hoSrv = createFlyEdgeServer({
      publicDir: hoTmp,
      releasesDir: path.join(hoTmp, 'releases'),
      handoffsDir: path.join(hoTmp, 'handoffs'),
      maxHandoffBytes: 4096,
      handoffRateLimits: { POST: 4, GET: 6, DELETE: 6 },
      handoffRateWindowMs: 60000
    });
    await new Promise((r) => hoSrv.listen(0, '127.0.0.1', r));
    const hoPort = hoSrv.address().port;
    try {
      // CORS preflight allows POST & DELETE
      const optRes = await httpRequestRaw(hoPort, { method: 'OPTIONS', reqPath: '/api/handoff' });
      assert.strictEqual(optRes.statusCode, 204);
      assert(String(optRes.headers['access-control-allow-methods'] || '').includes('POST'));
      assert(String(optRes.headers['access-control-allow-methods'] || '').includes('DELETE'));

      // Reject malformed slotId
      const badSlot = await httpRequestRaw(hoPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: 'not-hex', saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'CCCC' })
      });
      assert.strictEqual(badSlot.statusCode, 400);

      // Reject oversized body (> maxHandoffBytes)
      const slotA = crypto.randomBytes(12).toString('hex');
      const tooBig = await httpRequestRaw(hoPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: slotA, saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'A'.repeat(5000) })
      });
      assert.strictEqual(tooBig.statusCode, 413);

      // Valid POST -> GET -> DELETE lifecycle
      const postOk = await httpRequestRaw(hoPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slotId: slotA,
          saltB64: 'c2FsdDEyMzQ1Njc4OTAxMg==',
          ivB64: 'aXYxMjM0NTY3ODkw',
          ciphertextB64: 'Y2lwaGVydGV4dA==',
          appId: 'GUITARFORGE',
          label: 'Custom Strat CAD'
        })
      });
      assert.strictEqual(postOk.statusCode, 200);
      assert.strictEqual(postOk.headers['access-control-allow-origin'], '*');
      const postData = postOk.json();
      assert.strictEqual(postData.ok, true);
      assert.strictEqual(postData.slotId, slotA);
      assert(typeof postData.deleteToken === 'string' && postData.deleteToken.length >= 16, 'POST /api/handoff must issue a per-drop deleteToken');
      assert(postData.expiresAt > Date.now());

      const getOk = await httpRequestRaw(hoPort, { method: 'GET', reqPath: `/api/handoff/${slotA}` });
      assert.strictEqual(getOk.statusCode, 200);
      const getData = getOk.json();
      assert.strictEqual(getData.ciphertextB64, 'Y2lwaGVydGV4dA==');
      assert.strictEqual(getData.appId, 'GUITARFORGE');
      assert.strictEqual(getData.label, 'Custom Strat CAD');
      assert.strictEqual(getData.deleteToken, undefined, 'GET must never leak deleteToken');

      // Delete without valid X-Handoff-Delete-Token must be rejected with 403
      const delNoTok = await httpRequestRaw(hoPort, { method: 'DELETE', reqPath: `/api/handoff/${slotA}` });
      assert.strictEqual(delNoTok.statusCode, 403);

      // Delete with matching X-Handoff-Delete-Token immediately purges drop
      const delOk = await httpRequestRaw(hoPort, {
        method: 'DELETE',
        reqPath: `/api/handoff/${slotA}`,
        headers: { 'X-Handoff-Delete-Token': postData.deleteToken }
      });
      assert.strictEqual(delOk.statusCode, 200);
      assert.strictEqual(delOk.json().deleted, true);

      const getGone = await httpRequestRaw(hoPort, { method: 'GET', reqPath: `/api/handoff/${slotA}` });
      assert.strictEqual(getGone.statusCode, 404);

      // Expired file returns 404 and auto-unlinks
      const slotExp = crypto.randomBytes(12).toString('hex');
      const expFp = path.join(hoTmp, 'handoffs', `${slotExp}.json`);
      fs.writeFileSync(expFp, JSON.stringify({
        slotId: slotExp,
        saltB64: 'AAAA',
        ivB64: 'BBBB',
        ciphertextB64: 'CCCC',
        createdAt: Date.now() - 10000,
        expiresAt: Date.now() - 1000
      }));
      const getExp = await httpRequestRaw(hoPort, { method: 'GET', reqPath: `/api/handoff/${slotExp}` });
      assert.strictEqual(getExp.statusCode, 404);
      assert.strictEqual(fs.existsSync(expFp), false, 'Expired handoff must be auto-unlinked on read');

      // Rate-limit enforcement (limit=4, 3 POSTs already consumed above -> 4th succeeds, 5th returns 429)
      const slotB = crypto.randomBytes(12).toString('hex');
      const post4 = await httpRequestRaw(hoPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: slotB, saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'CCCC' })
      });
      assert.strictEqual(post4.statusCode, 200);
      const post5 = await httpRequestRaw(hoPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: slotB, saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'CCCC' })
      });
      assert.strictEqual(post5.statusCode, 429);
      assert(Number(post5.headers['retry-after']) >= 1);
      ok('Fly.io /api/handoff E2EE relay (POST/GET/DELETE, validation, 413 cap, TTL purge & 429 rate-limit)');
    } finally {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        hoSrv.close(done);
        if (typeof hoSrv.closeAllConnections === 'function') hoSrv.closeAllConnections();
        setTimeout(done, 400);
      });
      fs.rmSync(hoTmp, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 8. EXT-DEBUG Hardening: Framing Headers (CRIT-04), Persistent .handoffs
  //    Isolation (CRIT-06) & StudioMesh MESH_HELLO -> MESH_PEERS (HIGH-14)
  // -------------------------------------------------------------------------
  {
    const extTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-extdebug-'));
    const extPublic = path.join(extTmp, 'public');
    const extRel = path.join(extTmp, 'releases');
    fs.mkdirSync(extPublic, { recursive: true });
    fs.mkdirSync(extRel, { recursive: true });
    fs.writeFileSync(path.join(extPublic, 'index.html'), '<html><body>Hub</body></html>');
    // Omit handoffsDir so default places it inside extRel/.handoffs
    const extSrv = createFlyEdgeServer({ publicDir: extPublic, releasesDir: extRel });
    await new Promise((r) => extSrv.listen(0, '127.0.0.1', r));
    const extPort = extSrv.address().port;
    try {
      // CRIT-04: X-Frame-Options & CSP frame-ancestors 'self'
      const rootRes = await httpRequestRaw(extPort, { reqPath: '/' });
      assert.strictEqual(rootRes.statusCode, 200);
      assert.strictEqual(rootRes.headers['x-frame-options'], 'SAMEORIGIN', 'Expected X-Frame-Options: SAMEORIGIN');
      assert(String(rootRes.headers['content-security-policy'] || '').includes("frame-ancestors 'self'"),
        'Expected CSP frame-ancestors self');

      // CRIT-06: Default handoffsDir is inside releasesDir/.handoffs AND /releases/.handoffs/... is blocked (404)
      const slotH = crypto.randomBytes(12).toString('hex');
      const postH = await httpRequestRaw(extPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: slotH, saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'CCCC' })
      });
      assert.strictEqual(postH.statusCode, 200);
      assert.strictEqual(fs.existsSync(path.join(extRel, '.handoffs', `${slotH}.json`)), true,
        'Default handoffsDir must persist inside mounted releasesDir/.handoffs');
      const leakTry = await httpRequestRaw(extPort, { reqPath: `/releases/.handoffs/${slotH}.json` });
      assert.strictEqual(leakTry.statusCode, 400, '/releases/.handoffs/* must be rejected (400 invalid segment) and NOT publicly downloadable');

      // Pass-7 Handoff: 409 slot-overwrite guard, receiver burnTokenHash auth, & restart hydration
      const slotBurn = crypto.randomBytes(12).toString('hex');
      const receiverBurnTok = crypto.createHash('sha256').update('LL_HANDOFF_BURN_V1|TESTCODE123|AAAA').digest('hex');
      const receiverBurnHash = crypto.createHash('sha256').update(receiverBurnTok).digest('hex');
      const postBurn = await httpRequestRaw(extPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slotId: slotBurn,
          saltB64: 'AAAA',
          ivB64: 'BBBB',
          ciphertextB64: 'CCCC',
          burnTokenHash: receiverBurnHash
        })
      });
      assert.strictEqual(postBurn.statusCode, 200);
      const postConflict = await httpRequestRaw(extPort, {
        method: 'POST',
        reqPath: '/api/handoff',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slotId: slotBurn, saltB64: 'AAAA', ivB64: 'BBBB', ciphertextB64: 'DDDD' })
      });
      assert.strictEqual(postConflict.statusCode, 409, 'Unexpired slot must reject overwrite with 409 Conflict');
      const getBurn = await httpRequestRaw(extPort, { reqPath: `/api/handoff/${slotBurn}` });
      assert.strictEqual(getBurn.statusCode, 200);
      assert.strictEqual(getBurn.json().burnTokenHash, undefined, 'GET must never leak burnTokenHash');
      // Simulate Fly restart with a fresh server instance against the same extRel/.handoffs directory
      const extSrv2 = createFlyEdgeServer({ publicDir: extPublic, releasesDir: extRel });
      await new Promise((r) => extSrv2.listen(0, '127.0.0.1', r));
      const extPort2 = extSrv2.address().port;
      try {
        const delWrongRestart = await httpRequestRaw(extPort2, {
          method: 'DELETE',
          reqPath: `/api/handoff/${slotBurn}`,
          headers: { 'X-Handoff-Delete-Token': 'wrong_token_0000' }
        });
        assert.strictEqual(delWrongRestart.statusCode, 403, 'Hydrated slot must still enforce delete auth after restart');
        const delBurnRestart = await httpRequestRaw(extPort2, {
          method: 'DELETE',
          reqPath: `/api/handoff/${slotBurn}`,
          headers: { 'X-Handoff-Delete-Token': receiverBurnTok }
        });
        assert.strictEqual(delBurnRestart.statusCode, 200, 'Receiver-derived burnToken must authorize DELETE after restart');
      } finally {
        await new Promise((r) => { extSrv2.close(r); if (typeof extSrv2.closeAllConnections === 'function') extSrv2.closeAllConnections(); });
      }

      // HIGH-14: StudioMesh MESH_HELLO synthesizes MESH_PEERS with joined peers
      const wsA = await connectTestWsClient(extPort, '/studiomesh-ws?pin=7712');
      const wsB = await connectTestWsClient(extPort, '/studiomesh-ws?pin=7712');
      wsA.sendFrame(0x1, JSON.stringify({ type: 'MESH_HELLO', payload: { clientId: 'C_HOST', appId: 'TONEFORGE', role: 'HOST' } }));
      const fA = await wsA.nextFrame();
      const msgA = JSON.parse(fA.payload.toString('utf8'));
      assert.strictEqual(msgA.type, 'MESH_PEERS');
      assert.strictEqual(msgA.peers.length, 1);
      wsB.sendFrame(0x1, JSON.stringify({ type: 'MESH_HELLO', payload: { clientId: 'C_TAB', appId: 'QUARTET_HUB', role: 'STAGE_FLOORBOARD' } }));
      // wsB first receives wsA's MESH_HELLO relay or MESH_PEERS; read until MESH_PEERS with 2 peers
      let msgB = null;
      for (let i = 0; i < 4; i++) {
        const fr = await wsB.nextFrame();
        const parsed = JSON.parse(fr.payload.toString('utf8'));
        if (parsed.type === 'MESH_PEERS' && Array.isArray(parsed.peers) && parsed.peers.length === 2) {
          msgB = parsed;
          break;
        }
      }
      assert(msgB && msgB.peers.length === 2, 'Expected MESH_PEERS with 2 joined peers');
      wsA.close();
      wsB.close();
      ok('EXT-DEBUG Fly.io hardening: SAMEORIGIN/CSP frame-ancestors, persistent .handoffs isolation & MESH_PEERS synthesis');

      // P8-CRIT-02: 30 abrupt TCP socket.destroy() disconnects on /studiomesh-ws must NOT leak wsSocketsByIp or trigger HTTP 429
      for (let i = 0; i < 30; i++) {
        const wsTmp = await connectTestWsClient(extPort, `/studiomesh-ws?pin=${5100 + (i % 5)}`);
        wsTmp.socket.destroy();
        await new Promise((r) => setTimeout(r, 8));
      }
      await new Promise((r) => setTimeout(r, 60));
      assert.strictEqual(extSrv.wsSocketsByIp.size, 0,
        `P8-CRIT-02: wsSocketsByIp must be empty after 30 abrupt destroys, got size=${extSrv.wsSocketsByIp.size}`);
      const wsAfter = await connectTestWsClient(extPort, '/studiomesh-ws?pin=5199');
      assert.strictEqual(extSrv.wsSocketsByIp.size, 1);
      wsAfter.socket.destroy();
      await new Promise((r) => setTimeout(r, 40));
      assert.strictEqual(extSrv.wsSocketsByIp.size, 0, 'P8-CRIT-02: wsSocketsByIp must return to 0 after final destroy');
      ok('P8-CRIT-02: 30 abrupt TCP socket destroys on /studiomesh-ws leave 0 leaked IP slots and 0 HTTP 429 lockouts');
    } finally {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        extSrv.close(done);
        if (typeof extSrv.closeAllConnections === 'function') extSrv.closeAllConnections();
        setTimeout(done, 400);
      });
      fs.rmSync(extTmp, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 9. Pass-16 Regressions: B16-01 (If-None-Match before Range + RFC 9110 If-Range)
  //    and B16-02 (buildFlyNativeManifest retired EARFORGE & uploadedFiles guard)
  // -------------------------------------------------------------------------
  {
    const p16Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-p16-'));
    const p16Pub = path.join(p16Tmp, 'public');
    const p16Rel = path.join(p16Tmp, 'releases');
    fs.mkdirSync(p16Pub, { recursive: true });
    fs.mkdirSync(path.join(p16Rel, 'v1.1.0'), { recursive: true });
    const binPayload = Buffer.from('LUTHIERLABS_BINARY_PAYLOAD_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');
    fs.writeFileSync(path.join(p16Rel, 'v1.1.0', 'WaveBin.apk'), binPayload);

    const p16Srv = createFlyEdgeServer({ publicDir: p16Pub, releasesDir: p16Rel });
    await new Promise((r) => p16Srv.listen(0, '127.0.0.1', r));
    const p16Port = p16Srv.address().port;
    try {
      const fullRes = await httpRequestRaw(p16Port, { reqPath: '/releases/v1.1.0/WaveBin.apk' });
      assert.strictEqual(fullRes.statusCode, 200);
      const curEtag = fullRes.headers.etag;
      const curLastMod = fullRes.headers['last-modified'];
      assert(curEtag && curLastMod, 'B16-01: expected ETag and Last-Modified headers');

      // (a) Matching If-None-Match + Range must return 304 Not Modified (NOT 206)
      const inmRangeRes = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { 'If-None-Match': curEtag, Range: 'bytes=0-15' }
      });
      assert.strictEqual(inmRangeRes.statusCode, 304, 'B16-01: matching If-None-Match must preempt Range and return 304');

      // (b) Comma-separated / weak If-None-Match + Range also returns 304
      const weakInmRes = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { 'If-None-Match': `"other", W/${curEtag}`, Range: 'bytes=0-15' }
      });
      assert.strictEqual(weakInmRes.statusCode, 304, 'B16-01: weak/comma If-None-Match must return 304');

      // (c) Stale If-Range must ignore Range and return 200 with FULL binary payload
      const staleIfRange = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { Range: 'bytes=10-25', 'If-Range': '"deadbeef00000000-99999"' }
      });
      assert.strictEqual(staleIfRange.statusCode, 200, 'B16-01: stale If-Range must fall back to 200 full payload');
      assert(staleIfRange.buffer.equals(binPayload), 'B16-01: stale If-Range must stream full unmodified payload');

      // (d) Weak If-Range validator (W/...) is forbidden for Range by RFC 9110 §13.1.5 -> 200 full payload
      const weakIfRange = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { Range: 'bytes=10-25', 'If-Range': `W/${curEtag}` }
      });
      assert.strictEqual(weakIfRange.statusCode, 200, 'B16-01: weak If-Range must fall back to 200 full payload');

      // (e) Matching strong ETag If-Range -> 206 Partial Content
      const matchEtagIfRange = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { Range: 'bytes=10-25', 'If-Range': curEtag }
      });
      assert.strictEqual(matchEtagIfRange.statusCode, 206, 'B16-01: matching strong If-Range must serve 206');
      assert(matchEtagIfRange.buffer.equals(binPayload.subarray(10, 26)));

      // (f) Matching Last-Modified If-Range -> 206 Partial Content
      const matchDateIfRange = await httpRequestRaw(p16Port, {
        reqPath: '/releases/v1.1.0/WaveBin.apk',
        headers: { Range: 'bytes=0-9', 'If-Range': curLastMod }
      });
      assert.strictEqual(matchDateIfRange.statusCode, 206, 'B16-01: matching Last-Modified If-Range must serve 206');
      assert(matchDateIfRange.buffer.equals(binPayload.subarray(0, 10)));
    } finally {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        p16Srv.close(done);
        if (typeof p16Srv.closeAllConnections === 'function') p16Srv.closeAllConnections();
        setTimeout(done, 400);
      });
      fs.rmSync(p16Tmp, { recursive: true, force: true });
    }

    // B16-02: buildFlyNativeManifest retired EARFORGE & partial uploadedFiles guard
    const srcMan = {
      schema: 'luthierlabs-beta-manifest/v1',
      apps: {
        GUITARFORGE: { version: '1.1.0', apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk' },
        TONEFORGE: { version: '1.1.0', apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForge-NeuralAmp-v1.1.0.apk' },
        FRETFORGE: { version: '1.1.0', apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/FretForge-GuitarCoach-v1.1.0.apk' },
        EARFORGE: {
          version: '1.1.0',
          retired: true,
          retiredInto: 'FRETFORGE',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/EarForge-GoldenEarGym-v1.1.0.apk'
        }
      },
      desktop: {
        win: { exeUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierLabs-Studio-Setup-v1.1.0-x64.exe' }
      },
      plugins: {
        win: { zipUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForgeStudio-Plugins-Windows.zip' },
        mac: { zipUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForgeStudio-Plugins-macOS.zip' }
      }
    };
    const partialMan = buildFlyNativeManifest(srcMan, {
      baseUrl: 'https://luthierlabs-suite.fly.dev',
      tag: 'v1.2.0',
      uploadedFiles: new Set(['GuitarForge-ToneStudio-v1.1.0.apk'])
    });
    assert.strictEqual(partialMan.apps.GUITARFORGE.apkUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.2.0/GuitarForge-ToneStudio-v1.1.0.apk',
      'B16-02: uploaded APK must rewrite to new tag');
    assert.strictEqual(partialMan.apps.TONEFORGE.apkUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForge-NeuralAmp-v1.1.0.apk',
      'B16-02: unuploaded APK must keep previous URL (no dead 404 v1.2.0 URL)');
    assert.strictEqual(partialMan.desktop.win.exeUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierLabs-Studio-Setup-v1.1.0-x64.exe',
      'B16-02: unuploaded desktop.win.exeUrl must keep previous URL');
    assert.strictEqual(partialMan.plugins.win.zipUrl, 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForgeStudio-Plugins-Windows.zip',
      'B16-02: unuploaded plugins.win.zipUrl must keep previous URL');
    assert.strictEqual(partialMan.apps.EARFORGE.apkUrl, partialMan.apps.FRETFORGE.apkUrl,
      'B16-02: retired EARFORGE must mirror active FRETFORGE apkUrl instead of dead EarForge-GoldenEarGym APK');
    assert(!/EarForge-GoldenEarGym/i.test(partialMan.apps.EARFORGE.apkUrl || ''),
      'B16-02: retired EARFORGE must never emit dead EarForge-GoldenEarGym release URL');

    ok('Pass-16 B16-01 & B16-02: RFC 9110 If-None-Match/If-Range release streamer & retired/partial-wave manifest guard');
  }

  // ---------------------------------------------------------------------------
  // 8. Pass-24 P24-09: Half-open WS close socket FD leak & immediate protocol-error destroy
  // ---------------------------------------------------------------------------
  {
    const p24Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-p24-'));
    const p24Pub = path.join(p24Tmp, 'public');
    const p24Rel = path.join(p24Tmp, 'releases');
    const p24Hnd = path.join(p24Tmp, 'handoffs');
    fs.mkdirSync(p24Pub, { recursive: true });
    fs.mkdirSync(p24Rel, { recursive: true });
    fs.mkdirSync(p24Hnd, { recursive: true });

    const p24Srv = createFlyEdgeServer({
      publicDir: p24Pub,
      releasesDir: p24Rel,
      handoffsDir: p24Hnd,
      wsIdleTimeoutMs: 60000
    });
    await new Promise((resolve) => p24Srv.listen(0, '127.0.0.1', resolve));
    const p24Port = p24Srv.address().port;
    const getConns = () => new Promise((resolve, reject) => {
      p24Srv.getConnections((err, count) => (err ? reject(err) : resolve(count)));
    });
    const halfOpenSockets = [];
    try {
      // Connect 3 peers with allowHalfOpen-style refusal to send TCP FIN after WS Close frame
      for (let i = 0; i < 3; i++) {
        const key = crypto.randomBytes(16).toString('base64');
        const sock = await new Promise((resolve, reject) => {
          const s = net.createConnection({ host: '127.0.0.1', port: p24Port, allowHalfOpen: true }, () => {
            s.write(
              'GET /studiomesh-ws?room=p24room HTTP/1.1\r\n' +
              `Host: 127.0.0.1:${p24Port}\r\n` +
              'Upgrade: websocket\r\n' +
              'Connection: Upgrade\r\n' +
              `Sec-WebSocket-Key: ${key}\r\n` +
              'Sec-WebSocket-Version: 13\r\n\r\n'
            );
          });
          let head = '';
          const onData = (buf) => {
            head += buf.toString('latin1');
            if (head.includes('\r\n\r\n')) {
              s.removeListener('data', onData);
              resolve(s);
            }
          };
          s.on('data', onData);
          s.on('error', reject);
        });
        halfOpenSockets.push(sock);
      }
      assert.strictEqual(await getConns(), 3, 'P24-09: expected 3 open WS TCP connections');

      // Peer 0 triggers protocol error (opcode 0x5 -> close code 1002): must destroy immediately
      halfOpenSockets[0].write(buildMaskedClientWsFrame(0x5, Buffer.alloc(0)));
      // Peers 1 & 2 send WS Close frame (0x8) while intentionally keeping TCP write-half open (no FIN)
      halfOpenSockets[1].write(buildMaskedClientWsFrame(0x8, Buffer.from([0x03, 0xe8])));
      halfOpenSockets[2].write(buildMaskedClientWsFrame(0x8, Buffer.from([0x03, 0xe8])));

      const deadline = Date.now() + 1500;
      let curConns = await getConns();
      while (curConns > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 75));
        curConns = await getConns();
      }
      assert.strictEqual(curConns, 0, `P24-09: half-open WS sockets leaked past 1.5s timeout (remaining=${curConns})`);
      assert.strictEqual(p24Srv.wsSocketsByIp.size, 0, 'P24-09: wsSocketsByIp must be empty after forced socket destroy');
    } finally {
      for (const s of halfOpenSockets) {
        try { s.destroy(); } catch (_) {}
      }
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        p24Srv.close(done);
        if (typeof p24Srv.closeAllConnections === 'function') p24Srv.closeAllConnections();
        setTimeout(done, 400);
      });
      fs.rmSync(p24Tmp, { recursive: true, force: true });
    }
    ok('Pass-24 P24-09: Fly.io edge WS close force-destroy prevents half-open socket FD leaks');
  }

  // ---------------------------------------------------------------------------
  // 10. Pass-25 Regressions (P25-35 .. P25-42 / BETA-01 .. BETA-08)
  // ---------------------------------------------------------------------------
  function buildMinimalStoredZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, content] of Object.entries(entries)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 6);
      local.writeUInt16LE(0, 8);
      local.writeUInt32LE(dataBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      local.writeUInt16LE(0, 28);
      nameBuf.copy(local, 30);
      locals.push(local, dataBuf);

      const central = Buffer.alloc(46 + nameBuf.length);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0, 8);
      central.writeUInt16LE(0, 10);
      central.writeUInt32LE(dataBuf.length, 20);
      central.writeUInt32LE(dataBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt32LE(offset, 42);
      nameBuf.copy(central, 46);
      centrals.push(central);
      offset += local.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(Object.keys(entries).length, 8);
    eocd.writeUInt16LE(Object.keys(entries).length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat(locals.concat([cdBuf, eocd]));
  }

  function buildFakeApkBuffer(opts) {
    const o = opts || {};
    const swBuild = o.swBuild != null ? o.swBuild : 1;
    const entries = {
      'assets/public/sw.js': `const CACHE_NAME = 'test-app-v${swBuild}';\n// ${o.tag || ''}\n`
    };
    if (o.versionCode != null) {
      // Minimal valid binary AXML chunk: header (8B) + resource map chunk (0x0180, 12B) + start element chunk (0x0102, 44B)
      const resMap = Buffer.alloc(12);
      resMap.writeUInt16LE(0x0180, 0);
      resMap.writeUInt16LE(8, 2);
      resMap.writeUInt32LE(12, 4);
      resMap.writeUInt32LE(0x0101021b, 8); // android:versionCode
      const startElem = Buffer.alloc(56);
      startElem.writeUInt16LE(0x0102, 0);
      startElem.writeUInt16LE(16, 2);
      startElem.writeUInt32LE(56, 4);
      // ext starts at +16: attrStart=20, attrSize=20, attrCount=1
      startElem.writeUInt16LE(20, 16 + 8);
      startElem.writeUInt16LE(20, 16 + 10);
      startElem.writeUInt16LE(1, 16 + 12);
      // attr at 16 + 20 = 36: nameIdx=0 at +4, dataType=0x10 at +15, data=versionCode at +16
      startElem.writeInt32LE(0, 36 + 4);
      startElem.writeUInt8(0x10, 36 + 15);
      startElem.writeInt32LE(o.versionCode, 36 + 16);
      const axml = Buffer.alloc(8 + resMap.length + startElem.length);
      axml.writeUInt16LE(0x0003, 0);
      axml.writeUInt16LE(8, 2);
      axml.writeUInt32LE(axml.length, 4);
      resMap.copy(axml, 8);
      startElem.copy(axml, 8 + resMap.length);
      entries['AndroidManifest.xml'] = axml;
    }
    return buildMinimalStoredZip(entries);
  }

  // 10a. P25-35 (BETA-01): Monotonic APK vc/swBuild guard + .EXE/.ZIP mtime guard
  {
    assert.strictEqual(parseFlyWaveArgs(['--allow-downgrade']).allowDowngrade, true);
    const gfApp = {
      sha256: '9265d4392f54',
      sizeMb: '9.46',
      releaseSeq: 112,
      androidVersionCode: 2226,
      swBuild: 898,
      updatedAt: '2026-12-21T05:34:57Z',
      releaseHistory: [
        { seq: 112, androidVersionCode: 2226, swBuild: 898, sha256: '9265d4392f54', sizeMb: '9.46', updatedAt: '2026-12-21T05:34:57Z', notes: ['Current'] }
      ]
    };
    const oldVcInfo = { sha256: 'old000000001', sha256Full: 'old000000001'.padEnd(64, '0'), sizeMb: '9.00', androidVersionCode: 2170, swBuild: 898 };
    const oldSwInfo = { sha256: 'old000000002', sha256Full: 'old000000002'.padEnd(64, '0'), sizeMb: '9.00', androidVersionCode: 2226, swBuild: 848 };
    assert(detectApkDowngrade(gfApp, oldVcInfo), 'Expected downgrade detection on lower androidVersionCode');
    assert(detectApkDowngrade(gfApp, oldSwInfo), 'Expected downgrade detection on lower swBuild');
    assert.throws(
      () => applyApkInfoToApp(gfApp, oldVcInfo, ['Old'], '2026-12-21T06:00:00Z'),
      (err) => err && err.code === 'APK_DOWNGRADE_REJECTED'
    );
    assert.throws(
      () => applyApkInfoToApp(gfApp, oldSwInfo, ['Old'], '2026-12-21T06:00:00Z'),
      (err) => err && err.code === 'APK_DOWNGRADE_REJECTED'
    );
    assert.strictEqual(gfApp.releaseHistory.length, 1, 'Rejected downgrade must leave releaseHistory untouched');
    assert.strictEqual(gfApp.sha256, '9265d4392f54');
    // Explicit allowDowngrade: true overrides
    const gfOverride = JSON.parse(JSON.stringify(gfApp));
    assert.strictEqual(applyApkInfoToApp(gfOverride, oldVcInfo, ['Rollback'], '2026-12-21T06:00:00Z', { allowDowngrade: true }), true);
    assert.strictEqual(gfOverride.releaseSeq, 113);

    // publishFlyWave({ dryRun: true }) rejects downgraded APK & stale-mtime .EXE/.ZIP unless allowDowngrade
    const p35Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p25-35-'));
    try {
      const p35ManPath = path.join(p35Tmp, 'manifest.json');
      const baseMan = {
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-21T05:34:57Z',
        apps: {
          GUITARFORGE: Object.assign({
            version: '1.1.0',
            apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk'
          }, gfApp)
        },
        desktop: {
          win: {
            seq: 83,
            version: '1.1.0',
            exeUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierLabs-Studio-Setup-v1.1.0-x64.exe',
            sha256: '36120810b193',
            sizeMb: '94.23',
            updatedAt: '2026-12-21T05:34:57Z',
            releaseHistory: [{ seq: 83, version: '1.1.0', sha256: '36120810b193', sizeMb: '94.23', updatedAt: '2026-12-21T05:34:57Z', notes: ['Current'] }]
          }
        },
        plugins: {
          win: {
            version: '3.8.0',
            label: 'Windows (.VST3 + .CLAP)',
            zipUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/ToneForgeStudio-Plugins-Windows.zip',
            sha256: 'abcdef123456',
            sizeMb: '1.00',
            updatedAt: '2026-12-21T05:34:57Z'
          }
        }
      };
      fs.writeFileSync(p35ManPath, JSON.stringify(baseMan, null, 2));

      // 1) Downgraded APK rejected
      const staleApkDir = path.join(p35Tmp, 'stale-apk');
      fs.mkdirSync(staleApkDir, { recursive: true });
      fs.writeFileSync(path.join(staleApkDir, 'GuitarForge-ToneStudio-v1.1.0.apk'), buildFakeApkBuffer({ versionCode: 2170, swBuild: 848, tag: 'dec8' }));
      await assert.rejects(
        () => publishFlyWave({ skipDeploy: true, dryRun: true, apkDir: staleApkDir, manifestPath: p35ManPath, quiet: true }),
        (err) => err && err.code === 'APK_DOWNGRADE_REJECTED'
      );

      // 2) Stale-mtime .EXE rejected unless allowDowngrade
      const staleExeDir = path.join(p35Tmp, 'stale-exe');
      fs.mkdirSync(staleExeDir, { recursive: true });
      const exeFp = path.join(staleExeDir, 'LuthierLabs-Studio-Setup-v1.1.0-x64.exe');
      fs.writeFileSync(exeFp, Buffer.from('OLD_DEC8_EXE_BYTES'));
      const dec8 = new Date('2026-12-08T12:00:00Z');
      fs.utimesSync(exeFp, dec8, dec8);
      await assert.rejects(
        () => publishFlyWave({ skipDeploy: true, dryRun: true, apkDir: staleExeDir, manifestPath: p35ManPath, quiet: true }),
        (err) => err && err.code === 'BINARY_DOWNGRADE_REJECTED'
      );
      const allowRes = await publishFlyWave({ skipDeploy: true, dryRun: true, allowDowngrade: true, apkDir: staleExeDir, manifestPath: p35ManPath, quiet: true });
      assert.strictEqual(allowRes.ok, true);

      // 3) Stale-mtime plugin .ZIP rejected unless allowDowngrade
      const staleZipDir = path.join(p35Tmp, 'stale-zip');
      fs.mkdirSync(staleZipDir, { recursive: true });
      const zipFp = path.join(staleZipDir, 'ToneForgeStudio-Plugins-Windows.zip');
      fs.writeFileSync(zipFp, Buffer.from('OLD_DEC8_PLUGIN_ZIP'));
      fs.utimesSync(zipFp, dec8, dec8);
      await assert.rejects(
        () => publishFlyWave({ skipDeploy: true, dryRun: true, apkDir: staleZipDir, manifestPath: p35ManPath, quiet: true }),
        (err) => err && err.code === 'BINARY_DOWNGRADE_REJECTED'
      );
      assert.strictEqual(JSON.parse(fs.readFileSync(p35ManPath, 'utf8')).apps.GUITARFORGE.releaseHistory.length, 1);
    } finally {
      fs.rmSync(p35Tmp, { recursive: true, force: true });
    }
    ok('Pass-25 P25-35 (BETA-01): Monotonic APK vc/swBuild & stale .EXE/.ZIP mtime downgrade protection');
  }

  // 10b. P25-36 (BETA-02): Standalone LuthierEQ pipeline sync (sync-upcoming, release-wave, publish-fly-wave)
  {
    assert(UPCOMING_SUITE_REPOS.some((r) => r.appId === 'LUTHIER_EQ' && r.dir === 'LuthierEQ'),
      'P25-36: sync-upcoming.js SUITE_REPOS must include LUTHIER_EQ');
    const p36Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p25-36-'));
    try {
      const fakeProjects = path.join(p36Tmp, 'projects');
      const fakeLeqDir = path.join(fakeProjects, 'LuthierEQ');
      fs.mkdirSync(path.join(fakeLeqDir, 'dist-release'), { recursive: true });
      // Non-git directory with bumped sw.js v4 vs published v3
      fs.writeFileSync(path.join(fakeLeqDir, 'sw.js'), "const CACHE_NAME = 'luthiereq-v4';\n");
      const p36ManPath = path.join(p36Tmp, 'manifest.json');
      const p36DetailsPath = path.join(p36Tmp, 'upcoming-details.json');
      const p36Man = {
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-21T05:38:36Z',
        apps: {
          LUTHIER_EQ: {
            version: '1.0.0',
            apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk',
            hubAnchorUrl: 'https://luthierlabs-suite.fly.dev/#luthiereq',
            sha256: '848306c85219',
            sizeMb: '3.43',
            releaseSeq: 1,
            androidVersionCode: 1,
            swBuild: 3,
            updatedAt: '2026-12-21T05:38:36Z',
            releaseHistory: [{ seq: 1, androidVersionCode: 1, swBuild: 3, sha256: '848306c85219', sizeMb: '3.43', updatedAt: '2026-12-21T05:38:36Z', notes: ['Initial'] }]
          }
        },
        upcomingUpdates: { totalItems: 0, apps: {} }
      };
      fs.writeFileSync(p36ManPath, JSON.stringify(p36Man, null, 2));
      fs.writeFileSync(p36DetailsPath, JSON.stringify({ apps: {} }, null, 2));

      const upRes = syncUpcoming({
        manifestPath: p36ManPath,
        detailsPath: p36DetailsPath,
        projectsDir: fakeProjects,
        write: true,
        quiet: true
      });
      assert(upRes.apps && upRes.apps.LUTHIER_EQ, 'P25-36: syncUpcoming must detect bumped sw.js in non-git LuthierEQ');
      assert.strictEqual(upRes.apps.LUTHIER_EQ.targetSwBuild, 4);
      assert(upRes.apps.LUTHIER_EQ.items.length >= 1);

      // release-wave.js auto-staging newer LuthierEQ APK
      const freshLeqApkPath = path.join(fakeLeqDir, 'dist-release', 'LuthierEQ-v1.0.0.apk');
      fs.writeFileSync(freshLeqApkPath, buildFakeApkBuffer({ versionCode: 2, swBuild: 4, tag: 'leq-v4' }));
      const stgDir = path.join(p36Tmp, 'staged');
      const stgRes = stageStandaloneLuthierEqApk(stgDir, p36Man, { projectsDir: fakeProjects });
      assert.strictEqual(stgRes.staged, true);
      assert(fs.existsSync(path.join(stgDir, 'LuthierEQ-v1.0.0.apk')));
      const exclRes = stageStandaloneLuthierEqApk(path.join(p36Tmp, 'staged-excl'), p36Man, { projectsDir: fakeProjects, only: new Set(['GUITARFORGE']) });
      assert.strictEqual(exclRes.staged, false);

      // publishFlyWave clears upcomingUpdates.apps.LUTHIER_EQ on local inspect & reports localManifestMutated
      const flyDry = await publishFlyWave({
        skipDeploy: true,
        dryRun: true,
        apkDir: stgDir,
        manifestPath: p36ManPath,
        quiet: true
      });
      assert.strictEqual(flyDry.flyManifest.upcomingUpdates.apps.LUTHIER_EQ, undefined, 'P25-36: local inspect must clear published upcomingUpdates.apps.LUTHIER_EQ');
      assert.strictEqual(flyDry.flyManifest.upcomingUpdates.totalItems, 0);
      assert.strictEqual(flyDry.localManifestMutated, true);
      assert.strictEqual(flyDry.localManifestSynced, false);

      // Live standalone publishFlyWave persists mutated workingManifest back to on-disk manifest.json (preventing SHA revert)
      const p36Tok = 'tok_p36_' + crypto.randomBytes(8).toString('hex');
      const p36Srv = createFlyEdgeServer({
        publicDir: path.join(p36Tmp, 'pub'),
        releasesDir: path.join(p36Tmp, 'rel'),
        publishToken: p36Tok
      });
      fs.mkdirSync(path.join(p36Tmp, 'pub'), { recursive: true });
      fs.mkdirSync(path.join(p36Tmp, 'rel'), { recursive: true });
      await new Promise((r) => p36Srv.listen(0, '127.0.0.1', r));
      try {
        const flyLive = await publishFlyWave({
          skipDeploy: true,
          dryRun: false,
          apkDir: stgDir,
          baseUrl: `http://127.0.0.1:${p36Srv.address().port}`,
          publishToken: p36Tok,
          manifestPath: p36ManPath,
          quiet: true
        });
        assert.strictEqual(flyLive.manifestPublished, true);
        assert.strictEqual(flyLive.localManifestMutated, true);
        assert.strictEqual(flyLive.localManifestSynced, true);
        const persisted = JSON.parse(fs.readFileSync(p36ManPath, 'utf8'));
        assert.strictEqual(persisted.apps.LUTHIER_EQ.swBuild, 4);
        assert.strictEqual(persisted.apps.LUTHIER_EQ.sha256, flyLive.flyManifest.apps.LUTHIER_EQ.sha256);
        assert.strictEqual(persisted.upcomingUpdates.apps.LUTHIER_EQ, undefined);
      } finally {
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          p36Srv.close(fin);
          if (typeof p36Srv.closeAllConnections === 'function') p36Srv.closeAllConnections();
          setTimeout(fin, 400);
        });
      }
    } finally {
      fs.rmSync(p36Tmp, { recursive: true, force: true });
    }
    ok('Pass-25 P25-36 (BETA-02): Standalone LuthierEQ non-git sync-upcoming, release-wave auto-staging & Fly upcoming clear');
  }

  // 10c. P25-37 (BETA-03 / BETA-01): upcoming-details.json schema normalizer, wave-gated LUTHIER_EQ prune, word-boundary truncation & clean manifest.json
  {
    const realUpcomingDetails = JSON.parse(fs.readFileSync(path.join(BETA_ROOT, 'upcoming-details.json'), 'utf8'));
    const leqRepoSwPath = path.resolve(BETA_ROOT, '..', 'LuthierEQ', 'sw.js');
    let leqHasUnbuiltWave = false;
    if (fs.existsSync(leqRepoSwPath)) {
      const leqSwSrc = fs.readFileSync(leqRepoSwPath, 'utf8');
      const mSw = leqSwSrc.match(/CACHE_NAME\s*=\s*['"][^'"]*-v(\d+)['"]/);
      const localSwBuild = mSw ? parseInt(mSw[1], 10) : 0;
      const pubSwBuild = Number(realManifest && realManifest.apps && realManifest.apps.LUTHIER_EQ && realManifest.apps.LUTHIER_EQ.swBuild) || 0;
      leqHasUnbuiltWave = localSwBuild > pubSwBuild;
    }
    if (!leqHasUnbuiltWave) {
      assert.strictEqual(realUpcomingDetails.apps.LUTHIER_EQ, undefined, 'P25-37: shipped LUTHIER_EQ must be pruned from upcoming-details.json when localSwBuild <= pubSwBuild');
    } else if (realUpcomingDetails.apps.LUTHIER_EQ !== undefined) {
      assert(normalizeCuratedAppItems(realUpcomingDetails.apps.LUTHIER_EQ).length > 0, 'P25-37: staged unbuilt LUTHIER_EQ notes must normalize to >= 1 item');
    }

    const objDetails = {
      apps: {
        LUTHIER_EQ: {
          title: 'LuthierEQ v1.1.0',
          details: [
            '10–15 band parametric EQ with smart anti-clipping auto-preamp',
            '48-device AutoEQ catalog with search & per-device morphing'
          ]
        },
        FRETFORGE: [
          { tag: 'COACH', title: '58 Drills', detail: 'Added scale-to-solo phrasing etudes.' }
        ]
      }
    };
    const fromObj = readCuratedUpcomingNotes('LUTHIER_EQ', objDetails);
    assert.strictEqual(fromObj.length, 2);
    assert(fromObj[0].includes('smart anti-clipping auto-preamp'));
    const fromResolve = resolveAutoNotesForApp('LUTHIER_EQ', { manifest: realManifest, upcomingDetails: objDetails });
    assert.deepStrictEqual(fromResolve, fromObj, 'P25-37: resolveAutoNotesForApp must use object-shaped curated notes without sibling fallback');
    const fromArr = readCuratedUpcomingNotes('FRETFORGE', objDetails);
    assert.strictEqual(fromArr.length, 1);
    assert(fromArr[0].includes('58 Drills'));

    const relNotes = buildReleaseNotesMap(objDetails, [{ appId: 'LUTHIER_EQ' }, { appId: 'FRETFORGE' }]);
    assert.strictEqual(relNotes.LUTHIER_EQ.length, 2);
    assert.strictEqual(relNotes.FRETFORGE.length, 1);
    assert.strictEqual(normalizeCuratedAppItems(objDetails.apps.LUTHIER_EQ).length, 2);

    const p37Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p25-37-'));
    try {
      const detFp = path.join(p37Tmp, 'upcoming-details.json');
      fs.writeFileSync(detFp, JSON.stringify({ apps: { LUTHIER_EQ: objDetails.apps.LUTHIER_EQ, TONEFORGE: [{ title: 'Keep Me' }] } }, null, 2));
      graduatePublishedUpcomingDetails(new Set(['LUTHIER_EQ']), detFp);
      const afterGrad = JSON.parse(fs.readFileSync(detFp, 'utf8'));
      assert.strictEqual(afterGrad.apps.LUTHIER_EQ, undefined);
      assert(Array.isArray(afterGrad.apps.TONEFORGE) && afterGrad.apps.TONEFORGE.length === 1);
    } finally {
      fs.rmSync(p37Tmp, { recursive: true, force: true });
    }

    const trunc = truncateOnWordBoundary('alpha beta gamma delta epsilon', 18);
    assert(trunc.length <= 18 && trunc.endsWith('…') && !trunc.includes('delt'), `Expected clean word-boundary truncation, got: ${trunc}`);

    const leqNote0 = realManifest.apps.LUTHIER_EQ.whatsNew[0];
    const leqHist0 = realManifest.apps.LUTHIER_EQ.releaseHistory[0].notes[0];
    assert(typeof leqNote0 === 'string' && leqNote0.length > 0 && !/anti-clippi$/.test(leqNote0), 'P25-37: manifest LUTHIER_EQ whatsNew[0] must not be truncated mid-word');
    assert(!/anti-clippi$/.test(leqHist0) && leqHist0.includes('anti-clipping auto-preamp'), 'P25-37: manifest LUTHIER_EQ releaseHistory[0] must not be truncated mid-word');
    ok('Pass-25 P25-37 (BETA-03): upcoming-details schema normalizer, pruned LUTHIER_EQ & word-boundary truncation');
  }

  // 10d. P25-38 (BETA-04) & P25-41 (BETA-07): /privacy covers LuthierEQ (+ fallback) & kill-switch SW awaits navigate before unregister
  {
    const p38Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p25-38-'));
    const pubWithPp = path.join(p38Tmp, 'pub-with');
    const pubNoPp = path.join(p38Tmp, 'pub-no');
    fs.mkdirSync(pubWithPp, { recursive: true });
    fs.mkdirSync(pubNoPp, { recursive: true });
    fs.copyFileSync(path.join(BETA_ROOT, 'PRIVACY_POLICY.md'), path.join(pubWithPp, 'PRIVACY_POLICY.md'));

    const srvWith = createFlyEdgeServer({ publicDir: pubWithPp, releasesDir: path.join(p38Tmp, 'rel1') });
    const srvNo = createFlyEdgeServer({ publicDir: pubNoPp, releasesDir: path.join(p38Tmp, 'rel2') });
    await new Promise((r) => srvWith.listen(0, '127.0.0.1', r));
    await new Promise((r) => srvNo.listen(0, '127.0.0.1', r));
    try {
      for (const [label, srv] of [['PRIVACY_POLICY.md', srvWith], ['server.js fallback', srvNo]]) {
        const res = await httpRequestRaw(srv.address().port, { reqPath: '/privacy' });
        assert.strictEqual(res.statusCode, 200);
        const body = res.text();
        assert(body.includes('LuthierEQ') && body.includes('com.luthierlab.luthiereq'), `P25-38 (${label}): /privacy must list LuthierEQ (com.luthierlab.luthiereq)`);
        assert(body.includes('MODIFY_AUDIO_SETTINGS'), `P25-38 (${label}): /privacy must disclose MODIFY_AUDIO_SETTINGS`);
        assert(body.includes('BIND_NOTIFICATION_LISTENER_SERVICE'), `P25-38 (${label}): /privacy must disclose BIND_NOTIFICATION_LISTENER_SERVICE`);
        assert(body.includes('127.0.0.1:8788') && /Voice Lab/i.test(body), `P25-38 (${label}): /privacy must disclose consent-gated Voice Lab & local sidecar`);
      }

      // P25-41 (BETA-07): verify kill-switch SW execution ordering via VM simulation
      for (const [swPath, expectTarget, cacheName] of [
        ['/soundforge-eq/sw.js', '/luthiereq/', 'soundforge-eq-v2'],
        ['/earforge/sw.js', '/fretforge/#eargym', 'earforge-v9']
      ]) {
        const swRes = await httpRequestRaw(srvWith.address().port, { reqPath: swPath });
        assert.strictEqual(swRes.statusCode, 200);
        const swCode = swRes.text();
        const navIdx = swCode.indexOf('.navigate(');
        const unregIdx = swCode.indexOf('registration.unregister()');
        assert(navIdx > 0 && unregIdx > navIdx, `P25-41 (${swPath}): navigate() must precede registration.unregister()`);
        assert(swCode.includes('Promise.all(wins.map('), `P25-41 (${swPath}): must await Promise.all over wins.map(navigate)`);

        const events = [];
        let activatePromise = null;
        const swListeners = {};
        const swCtx = {
          self: {
            addEventListener: (ev, fn) => { swListeners[ev] = fn; },
            skipWaiting: () => { events.push('skipWaiting'); },
            clients: {
              matchAll: async (opts) => {
                events.push(`matchAll:${opts && opts.type}`);
                return [
                  {
                    navigate: (u) => {
                      events.push(`nav1:start:${u}`);
                      return new Promise((resolve) => setTimeout(() => { events.push(`nav1:done:${u}`); resolve(); }, 15));
                    }
                  },
                  {
                    navigate: (u) => {
                      events.push(`nav2:reject:${u}`);
                      return Promise.reject(new Error('nav blocked'));
                    }
                  }
                ];
              }
            },
            registration: {
              unregister: async () => { events.push('unregister'); return true; }
            }
          },
          caches: {
            keys: async () => [cacheName, 'unrelated-cache'],
            delete: async (k) => { events.push(`delete:${k}`); return true; }
          },
          Promise
        };
        vm.runInNewContext(swCode, swCtx);
        swListeners.activate({ waitUntil: (p) => { activatePromise = p; } });
        await activatePromise;
        assert(events.includes(`delete:${cacheName}`) && !events.includes('delete:unrelated-cache'));
        const doneIdx = events.indexOf(`nav1:done:${expectTarget}`);
        const unregEvIdx = events.indexOf('unregister');
        assert(doneIdx > 0 && unregEvIdx > doneIdx, `P25-41 (${swPath}): expected nav1:done before unregister, got ${JSON.stringify(events)}`);
      }
    } finally {
      for (const s of [srvWith, srvNo]) {
        await new Promise((resolve) => {
          let done = false;
          const fin = () => { if (!done) { done = true; resolve(); } };
          s.close(fin);
          if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
          setTimeout(fin, 400);
        });
      }
      fs.rmSync(p38Tmp, { recursive: true, force: true });
    }
    ok('Pass-25 P25-38 (BETA-04) & P25-41 (BETA-07): /privacy 6-app LuthierEQ coverage + kill-switch SW navigate-before-unregister');
  }

  // 10e. P25-39 (BETA-05), P25-40 (BETA-06) & P25-42 (BETA-08): index.html VM simulation, retired manifest alignment & copy checks
  {
    function createBetaHubVmEnv(opts) {
      const o = opts || {};
      const store = Object.assign({}, o.localStorage || {});
      const docListeners = {};
      const winListeners = {};
      const appended = [];

      function makeEl(id, tag, extra) {
        const attrs = Object.assign({}, (extra && extra.attrs) || {});
        const classes = new Set((extra && extra.classes) || []);
        const listeners = {};
        const el = {
          id: id || '',
          tagName: (tag || 'DIV').toUpperCase(),
          style: {},
          hidden: Boolean(extra && extra.hidden),
          textContent: (extra && extra.textContent) || '',
          innerHTML: (extra && extra.innerHTML) || '',
          href: attrs.href || '',
          target: '',
          rel: '',
          children: [],
          parentNode: null,
          classList: {
            add: (...cs) => cs.forEach((c) => classes.add(c)),
            remove: (...cs) => cs.forEach((c) => classes.delete(c)),
            contains: (c) => classes.has(c)
          },
          getAttribute: (k) => (k in attrs ? attrs[k] : (k === 'href' ? el.href : null)),
          setAttribute: (k, v) => { attrs[k] = String(v); if (k === 'href') el.href = String(v); },
          removeAttribute: (k) => { delete attrs[k]; },
          addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
          dispatchEvent: (ev, payload) => {
            const p = Object.assign({ target: el, preventDefault() { p.defaultPrevented = true; }, stopPropagation() {} }, payload || {});
            (listeners[ev] || []).forEach((fn) => fn(p));
            return p;
          },
          appendChild: (child) => { child.parentNode = el; el.children.push(child); return child; },
          removeChild: (child) => {
            const i = el.children.indexOf(child);
            if (i >= 0) el.children.splice(i, 1);
            child.parentNode = null;
          },
          insertBefore: (child) => { child.parentNode = el; el.children.push(child); return child; },
          remove: () => { if (el.parentNode) el.parentNode.removeChild(el); },
          closest: (sel) => {
            if (sel === '.card' && classes.has('card')) return el;
            if (sel === '.card' && el._card) return el._card;
            if (sel === '#play-gate-close' && el.id === 'play-gate-close') return el;
            if (sel === '.upcoming-card-strip[data-upcoming-app]' && classes.has('upcoming-card-strip') && attrs['data-upcoming-app']) return el;
            if (sel === '#open-all-updates-btn' && el.id === 'open-all-updates-btn') return el;
            if (sel === '.hist-app-btn[data-hist-target]' && classes.has('hist-app-btn') && attrs['data-hist-target']) return el;
            return null;
          },
          querySelector: () => null,
          querySelectorAll: () => []
        };
        return el;
      }

      const byId = {};
      const body = makeEl('body', 'BODY');
      body.appendChild = (child) => {
        child.parentNode = body;
        appended.push(child);
        if (child.id) byId[child.id] = child;
        return child;
      };
      body.removeChild = (child) => {
        const i = appended.indexOf(child);
        if (i >= 0) appended.splice(i, 1);
        if (child.id && byId[child.id] === child) delete byId[child.id];
        child.parentNode = null;
      };

      const staticApkUrls = {
        guitarforge: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
        toneforge: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/ToneForge-NeuralStudio-v1.1.0.apk',
        fretforge: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/FretForge-GuitarCoach-v1.1.0.apk',
        strobe: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/PrecisionStrobe-Tuner-v1.1.0.apk',
        studio: 'https://github.com/luthierlabsllc/luthierlabs-beta/releases/download/v1.1.0/LLabsSTUDIO-v1.1.0.apk',
        luthiereq: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk'
      };
      const allDlBtns = [];
      for (const [cid, apkUrl] of Object.entries(staticApkUrls)) {
        const card = makeEl(cid, 'ARTICLE', { classes: ['card'] });
        const meta = makeEl('', 'DIV', { classes: ['meta'] });
        meta.parentNode = card;
        const metaSpans = [makeEl('', 'SPAN'), makeEl('', 'SPAN'), makeEl('', 'SPAN')];
        const dlBtn = makeEl('', 'A', { classes: ['dl-btn'], attrs: { href: apkUrl } });
        dlBtn._card = card;
        allDlBtns.push(dlBtn);
        const histBtn = makeEl('', 'BUTTON', { classes: ['hist-app-btn'], attrs: { 'data-hist-target': cid.toUpperCase() } });
        let statusHost = null;
        card.querySelector = (sel) => {
          if (sel === '.dl-btn') return dlBtn;
          if (sel === '.meta') return meta;
          if (sel === '.ll-status-host') return statusHost;
          if (sel === '.hist-app-btn[data-hist-target]') return histBtn;
          return null;
        };
        card.insertBefore = (child) => {
          child.parentNode = card;
          if (child.className === 'll-status-host') statusHost = child;
          return child;
        };
        card.querySelectorAll = (sel) => (sel === '.meta span' ? metaSpans : []);
        card._dlBtn = dlBtn;
        card._getStatusHost = () => statusHost;
        byId[cid] = card;
      }

      for (const id of ['play-beta-mode-pill', 'play-beta-group-joined-badge', 'dev-direct-apk-drawer', 'dev-direct-apk-links',
        'suite-status-summary', 'share-toast', 'open-all-updates-btn', 'open-upcoming-btn', 'device-smart-bar', 'play-beta-join-group-btn',
        'share-hub-btn', 'share-win-btn', 'desktop-win', 'desktop-win-whatsnew', 'desktop-win-dl-btn', 'toneforge-plugins-row']) {
        byId[id] = makeEl(id, 'DIV', { hidden: id === 'suite-status-summary' });
      }

      const sandbox = {
        URLSearchParams,
        Date,
        Math,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Error,
        Promise,
        setTimeout: (fn) => { if (o.runTimersSync) fn(); return 1; },
        clearTimeout: () => {},
        localStorage: {
          getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
          setItem: (k, v) => { store[k] = String(v); },
          removeItem: (k) => { delete store[k]; }
        },
        history: { replaceState: () => {} },
        navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        fetch: o.fetchImpl,
        window: {
          location: {
            protocol: 'https:',
            hostname: 'luthierlabs-suite.fly.dev',
            origin: 'https://luthierlabs-suite.fly.dev',
            pathname: '/',
            search: o.search || '',
            hash: o.hash || ''
          },
          innerWidth: 1280,
          addEventListener: (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); }
        },
        document: {
          body,
          documentElement: { clientWidth: 1280 },
          getElementById: (id) => byId[id] || null,
          querySelector: () => null,
          querySelectorAll: (sel) => (sel === '.dl-btn' ? allDlBtns : []),
          createElement: (tag) => {
            const node = makeEl('', tag);
            Object.defineProperty(node, 'className', {
              get: () => node._cn || '',
              set: (v) => { node._cn = String(v || ''); }
            });
            return node;
          },
          addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); }
        }
      };
      sandbox.window.document = sandbox.document;
      vm.runInNewContext(scriptMatches[0][1], sandbox);
      vm.runInNewContext(scriptMatches[1][1], sandbox);
      return { sandbox, byId, store, docListeners, makeEl };
    }

    // P25-39 (BETA-05): ?playbeta=1 + rejected fetch still rewrites all 6 cards synchronously & shows offline retry + toast
    const offEnv = createBetaHubVmEnv({
      search: '?playbeta=1',
      fetchImpl: () => Promise.reject(new Error('network offline'))
    });
    for (const [cid, expectedPkg] of [
      ['guitarforge', 'com.luthierlab.wiring'],
      ['toneforge', 'com.luthierlab.toneforge'],
      ['fretforge', 'com.luthierlab.guitartutor'],
      ['strobe', 'io.precisionstrobe.tuner'],
      ['studio', 'com.luthierlab.studio'],
      ['luthiereq', 'com.luthierlab.luthiereq']
    ]) {
      const btn = offEnv.byId[cid]._dlBtn;
      assert.strictEqual(btn.getAttribute('data-play-redirect'), '1', `P25-39: ${cid} must have data-play-redirect=1 synchronously`);
      assert.strictEqual(btn.href, `https://play.google.com/apps/testing/${expectedPkg}`, `P25-39: ${cid} must rewrite to Play URL synchronously`);
      assert(/\.apk$/i.test(btn.getAttribute('data-direct-apk-url') || ''), `P25-39: ${cid} must preserve direct .apk URL in data-direct-apk-url`);
    }
    assert(offEnv.byId['play-beta-mode-pill'].textContent.includes('Play Store Redirect'));
    assert.strictEqual(offEnv.byId['dev-direct-apk-drawer'].style.display, 'block');
    assert(offEnv.byId['dev-direct-apk-links'].innerHTML.includes('LuthierEQ-v1.0.0.apk'));

    await new Promise((r) => setImmediate(r));
    assert.strictEqual(offEnv.byId['suite-status-summary'].hidden, false, 'P25-39: offline fetch failure must unhide #suite-status-summary');
    assert(offEnv.byId['suite-status-summary'].innerHTML.includes('retry-manifest-btn'), 'P25-39: offline summary must render Retry button');
    // Clicking Updates while offline displays helpful toast
    offEnv.docListeners.click.forEach((fn) => fn({ target: offEnv.byId['open-all-updates-btn'] }));
    assert(/offline/i.test(offEnv.byId['share-toast'].textContent), 'P25-39: clicking Updates offline must show toast feedback');

    // P25-40 (BETA-06): isNewer() for LUTHIER_EQ vc=1, vc=2, sw=2 vs 3, Play click ledger guard & Escape/Enter a11y
    const sampleManForP40 = {
      schema: 'luthierlabs-beta-manifest/v1',
      updatedAt: '2026-12-21T05:38:36Z',
      apps: {
        GUITARFORGE: {
          version: '1.1.0',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/GuitarForge-ToneStudio-v1.1.0.apk',
          sha256: '9265d4392f54',
          sizeMb: '9.46',
          releaseSeq: 112,
          androidVersionCode: 2226,
          swBuild: 898,
          updatedAt: '2026-12-21T05:34:57Z',
          releaseHistory: [{ seq: 112, androidVersionCode: 2226, swBuild: 898, sha256: '9265d4392f54', updatedAt: '2026-12-21T05:34:57Z', notes: ['GF current'] }]
        },
        LUTHIER_EQ: {
          version: '1.0.0',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk',
          sha256: '848306c85219',
          sizeMb: '3.43',
          releaseSeq: 1,
          androidVersionCode: 1,
          swBuild: 3,
          updatedAt: '2026-12-21T05:38:36Z',
          releaseHistory: [{ seq: 1, androidVersionCode: 1, swBuild: 3, sha256: '848306c85219', updatedAt: '2026-12-21T05:38:36Z', notes: ['LEQ current'] }]
        },
        SOUNDFORGE_EQ: {
          version: '1.0.0',
          retired: true,
          retiredInto: 'LUTHIER_EQ',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk',
          hubAnchorUrl: 'https://luthierlabs-suite.fly.dev/#luthiereq',
          sha256: 'd5cf0ba2c7bc',
          releaseSeq: 1,
          androidVersionCode: 1,
          swBuild: 2,
          updatedAt: '2026-12-21T04:18:19Z',
          releaseHistory: [{ seq: 1, androidVersionCode: 1, swBuild: 2, sha256: 'd5cf0ba2c7bc', updatedAt: '2026-12-21T04:18:19Z', notes: ['Retired SF'] }]
        },
        EARFORGE: {
          version: '1.1.0',
          retired: true,
          retiredInto: 'FRETFORGE',
          apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/FretForge-GuitarCoach-v1.1.0.apk',
          hubAnchorUrl: 'https://luthierlabs-suite.fly.dev/#fretforge',
          sha256: '5c0edcf9e009',
          releaseSeq: 10,
          androidVersionCode: 2050,
          swBuild: 99,
          updatedAt: '2026-12-10T00:00:00Z',
          releaseHistory: [{ seq: 10, androidVersionCode: 2050, swBuild: 99, sha256: '5c0edcf9e009', updatedAt: '2026-12-10T00:00:00Z', notes: ['Retired EF'] }]
        }
      },
      upcomingUpdates: {
        totalItems: 1,
        apps: {
          LUTHIER_EQ: {
            targetSwBuild: 4,
            items: [{ tag: 'EQ', title: 'Next EQ build', detail: 'Preview' }]
          }
        }
      }
    };

    // (a) ?installed=LEQ:1: (no swBuild) -> UP_TO_DATE; ?installed=GF:2: (debug vc<2000 on CI app) -> UNKNOWN
    const envEqCur = createBetaHubVmEnv({
      search: '?installed=GF:2:,LEQ:1:',
      fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleManForP40) })
    });
    await new Promise((r) => setImmediate(r));
    assert(envEqCur.byId.luthiereq._getStatusHost().innerHTML.includes('Up to Date'), 'P25-40: ?installed=LEQ:1: must evaluate as UP_TO_DATE');
    assert(!envEqCur.byId.guitarforge._getStatusHost().innerHTML.includes('Behind'), 'P25-40: debug vc=2 on CI-numbered GF must stay ignored (not BEHIND)');

    // (b) vc=1 vs vc=2 (same swBuild) -> BEHIND
    const manVc2 = JSON.parse(JSON.stringify(sampleManForP40));
    manVc2.apps.LUTHIER_EQ.androidVersionCode = 2;
    manVc2.apps.LUTHIER_EQ.releaseHistory.push({ seq: 2, androidVersionCode: 2, swBuild: 3, sha256: 'newvc2sha000', updatedAt: '2026-12-22T00:00:00Z', notes: ['Native vc2'] });
    const envEqVc2 = createBetaHubVmEnv({
      search: '?installed=LEQ:1:3',
      fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.resolve(manVc2) })
    });
    await new Promise((r) => setImmediate(r));
    assert(envEqVc2.byId.luthiereq._getStatusHost().innerHTML.includes('1 Update Behind'), 'P25-40: LEQ vc=1 vs manifest vc=2 must be BEHIND');

    // (c) vc=1,sw=2 vs vc=1,sw=3 -> BEHIND
    const envEqSw2 = createBetaHubVmEnv({
      search: '?installed=LEQ:1:2',
      fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleManForP40) })
    });
    await new Promise((r) => setImmediate(r));
    assert(envEqSw2.byId.luthiereq._getStatusHost().innerHTML.includes('1 Update Behind'), 'P25-40: LEQ vc=1,sw=2 vs sw=3 must be BEHIND');

    // (d) Play redirect click with GROUP_JOINED_KEY='1' must NOT write LEDGER_KEY; without it opens gate modal, Escape closes it
    const envPlayJoined = createBetaHubVmEnv({
      search: '?playbeta=1',
      localStorage: { ll_beta_group_joined_v1: '1' },
      fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleManForP40) })
    });
    await new Promise((r) => setImmediate(r));
    envPlayJoined.byId.luthiereq._dlBtn.dispatchEvent('click');
    assert.strictEqual(envPlayJoined.store.ll_beta_hub_dl_ledger_v1, undefined, 'P25-40: Play redirect click must NOT pollute LEDGER_KEY');

    const envPlayGate = createBetaHubVmEnv({
      search: '?playbeta=1',
      fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.resolve(sampleManForP40) })
    });
    await new Promise((r) => setImmediate(r));
    const clickEv = envPlayGate.byId.luthiereq._dlBtn.dispatchEvent('click');
    assert.strictEqual(clickEv.defaultPrevented, true);
    assert(envPlayGate.byId['play-beta-gate-modal'], 'P25-40: unjoined Play click must open #play-beta-gate-modal');
    envPlayGate.docListeners.keydown.forEach((fn) => fn({ key: 'Escape' }));
    assert.strictEqual(envPlayGate.byId['play-beta-gate-modal'], undefined, 'P25-40: Escape must close #play-beta-gate-modal');

    // (e) Enter/Space on .upcoming-card-strip[data-upcoming-app] opens upcoming modal
    const fakeUpStrip = envPlayGate.makeEl('', 'DIV', { classes: ['upcoming-card-strip'], attrs: { 'data-upcoming-app': 'LUTHIER_EQ' } });
    let enterPrevented = false;
    envPlayGate.docListeners.keydown.forEach((fn) => fn({ key: 'Enter', target: fakeUpStrip, preventDefault() { enterPrevented = true; } }));
    assert.strictEqual(enterPrevented, true);
    assert(envPlayGate.byId['wn-history'] && envPlayGate.byId['wn-history'].innerHTML.includes('Next EQ build'),
      'P25-40: Enter on .upcoming-card-strip must open upcoming modal');

    // P25-42 (BETA-08): Retired entries have valid hubAnchorUrl/apkUrl, no 🆕 Latest badge, & 6-app copy clean
    assert.strictEqual(realManifest.apps.EARFORGE.hubAnchorUrl, 'https://luthierlabs-suite.fly.dev/#fretforge');
    assert.strictEqual(realManifest.apps.EARFORGE.apkUrl, realManifest.apps.FRETFORGE.apkUrl);
    assert.strictEqual(realManifest.apps.SOUNDFORGE_EQ.hubAnchorUrl, 'https://luthierlabs-suite.fly.dev/#luthiereq');
    assert.strictEqual(realManifest.apps.SOUNDFORGE_EQ.apkUrl, realManifest.apps.LUTHIER_EQ.apkUrl);
    for (const [id, app] of Object.entries(realManifest.apps)) {
      if (!app || !app.retired) continue;
      const hashPart = String(app.hubAnchorUrl || '').split('#')[1] || '';
      assert(hashPart && realIndexHtml.includes(`id="${hashPart}"`), `P25-42: retired ${id} hubAnchorUrl #${hashPart} must exist in index.html`);
    }

    // Verify combinedHistoryOf does NOT tag retired SOUNDFORGE_EQ / EARFORGE with 🆕 Latest
    envPlayGate.docListeners.click.forEach((fn) => fn({ target: envPlayGate.byId['open-all-updates-btn'] }));
    const histHtml = envPlayGate.byId['wn-history'].innerHTML;
    assert(histHtml.includes('All 6 Suite Apps + Windows PC'), 'P25-42: combined history title must reflect 6 apps');
    const entryBlocks = histHtml.split('<div class="wn-hist-entry').slice(1);
    const sfBlock = entryBlocks.find((b) => b.includes('SoundForge EQ'));
    const efBlock = entryBlocks.find((b) => b.includes('EarForge'));
    const leqBlock = entryBlocks.find((b) => b.includes('LuthierEQ'));
    assert(sfBlock && !sfBlock.includes('wn-chip latest'), 'P25-42: retired SoundForge EQ must NOT render 🆕 Latest chip');
    assert(efBlock && !efBlock.includes('wn-chip latest'), 'P25-42: retired EarForge must NOT render 🆕 Latest chip');
    assert(leqBlock && leqBlock.includes('wn-chip latest'), 'P25-42: active LuthierEQ must render 🆕 Latest chip');

    // Verify 6-app copy updates while preserving Windows 5-app pillar copy & legacy uninstall note
    assert(realIndexHtml.includes('<h1>LuthierLabs 6-App Suite — Windows PC &amp; Android Beta (v1.1.0)</h1>'));
    assert(realIndexHtml.includes('58 Multi-Instrument Drills'));
    assert(realIndexHtml.includes('48-Device AutoEQ'));
    assert(realIndexHtml.includes('All 6 live Web PWAs'));
    assert(realIndexHtml.includes('Windows 10/11 PC Workstation (All 5 Apps)'), 'P25-42: Windows 5-app pillar copy must remain intact');
    assert(realIndexHtml.includes('Uninstall all 5 earlier Beta apps together once') && realIndexHtml.includes('LL EarForge'),
      'P25-42: legacy pre-cutover uninstall note must remain intact');

    const readmeTxt = fs.readFileSync(path.join(BETA_ROOT, 'README.md'), 'utf8');
    assert(readmeTxt.includes('LuthierEQ-v1.0.0.apk') && readmeTxt.includes('LLabsSTUDIO-v1.1.0.apk') && !readmeTxt.includes('EarForge-GoldenEarGym-v1.1.0.apk'),
      'P25-42: README.md must list all 6 current APKs and omit retired EarForge APK');

    ok('Pass-25 P25-39/40/42 (BETA-05/06/08): Play Beta boot resilience, low-VC isNewer, ledger/a11y guards & 6-app copy/retired alignment');
  }

  // 11. Pass-26 Regressions: EQB-04 & EQB-11 (release-wave.js standalone LUTHIER_EQ Play resolution & syncLocalManifest:false)
  {
    const readySa = {
      ready: true,
      source: 'FILE',
      filePath: 'C:\\fake\\play-service-account.json',
      clientEmail: 'bot@test.iam.gserviceaccount.com',
      projectId: 'test'
    };

    // EQB-04 (a): Explicit --only LUTHIER_EQ --play-apps LUTHIER_EQ resolves cleanly with standaloneQueuedIds
    const leqOnlyOpts = parseReleaseWaveArgs(['--only', 'LUTHIER_EQ', '--play-apps', 'LUTHIER_EQ', '--play-track', 'internal']);
    const leqOnlyPlan = resolveWavePlayTargets([], leqOnlyOpts, readySa, { standaloneQueuedIds: ['LUTHIER_EQ'] });
    assert.strictEqual(leqOnlyPlan.enabled, true, 'EQB-04: explicit --play-apps LUTHIER_EQ must resolve as enabled');
    assert.strictEqual(leqOnlyPlan.track, 'internal');
    assert.deepStrictEqual(leqOnlyPlan.targets, ['LUTHIER_EQ']);
    assert.deepStrictEqual(leqOnlyPlan.coreTargets, []);
    assert.deepStrictEqual(leqOnlyPlan.standaloneTargets, ['LUTHIER_EQ']);

    // EQB-04 (b): Default enrolled (no --play-apps) keeps 5 core apps unaffected even when LUTHIER_EQ is standalone-queued
    const defaultPlan = resolveWavePlayTargets([], parseReleaseWaveArgs([]), readySa, { standaloneQueuedIds: ['LUTHIER_EQ'] });
    assert.strictEqual(defaultPlan.enabled, false, 'EQB-04: default 5-app enrolled must NOT auto-include LUTHIER_EQ without --play-apps');
    assert.deepStrictEqual(defaultPlan.targets, []);

    // EQB-04 (c): Mixed core + standalone targets partition cleanly; build-suite-local.js omits LUTHIER_EQ from --aab-apps & --only
    const mixedOpts = parseReleaseWaveArgs(['--only', 'PS,LEQ', '--play-apps', 'PS,LEQ']);
    const mixedPlan = resolveWavePlayTargets([{ appId: 'PRECISION_STROBE' }], mixedOpts, readySa, { standaloneQueuedIds: ['LUTHIER_EQ'] });
    assert.strictEqual(mixedPlan.enabled, true);
    assert.deepStrictEqual(mixedPlan.targets, ['PRECISION_STROBE', 'LUTHIER_EQ']);

    const mixedBuilderArgs = buildLocalSuiteBuilderArgs('C:\\tmp\\stage', mixedOpts, [{ appId: 'PRECISION_STROBE' }], mixedPlan);
    assert.strictEqual(mixedBuilderArgs[mixedBuilderArgs.indexOf('--aab-apps') + 1], 'PRECISION_STROBE',
      'EQB-04: buildLocalSuiteBuilderArgs must omit LUTHIER_EQ from --aab-apps');
    assert(!mixedBuilderArgs.join(' ').includes('LUTHIER_EQ'),
      'EQB-04: buildLocalSuiteBuilderArgs must never pass standalone LUTHIER_EQ to build-suite-local.js');

    const leqOnlyBuilderArgs = buildLocalSuiteBuilderArgs('C:\\tmp\\stage', leqOnlyOpts, [], leqOnlyPlan);
    assert(!leqOnlyBuilderArgs.includes('--aab-apps'), 'EQB-04: standalone-only Play plan must omit --aab-apps');
    assert(!leqOnlyBuilderArgs.join(' ').includes('LUTHIER_EQ'), 'EQB-04: standalone-only builder args must omit LUTHIER_EQ');

    // EQB-04 (d): Play publish calls pass build: true for standalone LUTHIER_EQ and build: false for core apps built in Step 1
    const leqCalls = buildWavePlayPublishCalls(leqOnlyPlan, leqOnlyOpts, { LUTHIER_EQ: ['Fix'] });
    assert.strictEqual(leqCalls.length, 1);
    assert.deepStrictEqual(Array.from(leqCalls[0].only), ['LUTHIER_EQ']);
    assert.strictEqual(leqCalls[0].build, true, 'EQB-04: standalone LUTHIER_EQ Play publish call must pass build: true');

    const mixedCalls = buildWavePlayPublishCalls(mixedPlan, mixedOpts, { PRECISION_STROBE: ['A'], LUTHIER_EQ: ['B'] });
    assert.strictEqual(mixedCalls.length, 2);
    assert.deepStrictEqual(Array.from(mixedCalls[0].only), ['PRECISION_STROBE']);
    assert.strictEqual(mixedCalls[0].build, false, 'EQB-04: core Suite apps already built in Step 1 must pass build: false');
    assert.deepStrictEqual(Array.from(mixedCalls[1].only), ['LUTHIER_EQ']);
    assert.strictEqual(mixedCalls[1].build, true, 'EQB-04: standalone LUTHIER_EQ co-published with core apps must pass build: true');

    // EQB-11: release-wave.js passes syncLocalManifest: false to publishFlyWave() & publishFlyWave leaves disk manifest clean
    const rwSrc = fs.readFileSync(path.join(BETA_ROOT, 'scripts', 'release-wave.js'), 'utf8');
    const flyCallIdx = rwSrc.indexOf('await publishFlyWave({');
    assert(flyCallIdx > 0);
    const flyCallSnippet = rwSrc.slice(flyCallIdx, rwSrc.indexOf('});', flyCallIdx) + 3);
    assert(/syncLocalManifest\s*:\s*false/.test(flyCallSnippet),
      'EQB-11: release-wave.js must pass syncLocalManifest: false to publishFlyWave() so post-commit Fly publish never dirties LuthierLabs-Beta');

    const eqb11Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p26-eqb11-'));
    const eqb11Tok = 'tok_eqb11_' + crypto.randomBytes(8).toString('hex');
    const eqb11Srv = createFlyEdgeServer({
      publicDir: path.join(eqb11Tmp, 'pub'),
      releasesDir: path.join(eqb11Tmp, 'rel'),
      publishToken: eqb11Tok
    });
    fs.mkdirSync(path.join(eqb11Tmp, 'pub'), { recursive: true });
    fs.mkdirSync(path.join(eqb11Tmp, 'rel'), { recursive: true });
    await new Promise((r) => eqb11Srv.listen(0, '127.0.0.1', r));
    try {
      const manPath = path.join(eqb11Tmp, 'manifest.json');
      const stgDir = path.join(eqb11Tmp, 'staged');
      fs.mkdirSync(stgDir, { recursive: true });
      const initMan = {
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-21T05:38:36Z',
        apps: {
          LUTHIER_EQ: {
            version: '1.0.0',
            apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk',
            hubAnchorUrl: 'https://luthierlabs-suite.fly.dev/#luthiereq',
            sha256: '111111111111',
            sizeMb: '3.43',
            releaseSeq: 1,
            androidVersionCode: 1,
            swBuild: 3,
            updatedAt: '2026-12-21T05:38:36Z',
            releaseHistory: [{ seq: 1, androidVersionCode: 1, swBuild: 3, sha256: '111111111111', sizeMb: '3.43', updatedAt: '2026-12-21T05:38:36Z', notes: ['Init'] }]
          }
        },
        upcomingUpdates: { totalItems: 0, apps: {} }
      };
      const origManStr = JSON.stringify(initMan, null, 2) + '\n';
      fs.writeFileSync(manPath, origManStr, 'utf8');
      fs.writeFileSync(path.join(stgDir, 'LuthierEQ-v1.0.0.apk'), buildFakeApkBuffer({ versionCode: 2, swBuild: 4, tag: 'eqb11' }));

      const flyNoSync = await publishFlyWave({
        skipDeploy: true,
        dryRun: false,
        apkDir: stgDir,
        baseUrl: `http://127.0.0.1:${eqb11Srv.address().port}`,
        publishToken: eqb11Tok,
        manifestPath: manPath,
        syncLocalManifest: false,
        quiet: true
      });
      assert.strictEqual(flyNoSync.manifestPublished, true);
      assert.strictEqual(flyNoSync.localManifestMutated, true);
      assert.strictEqual(flyNoSync.localManifestSynced, false);
      assert.strictEqual(fs.readFileSync(manPath, 'utf8'), origManStr,
        'EQB-11: publishFlyWave with syncLocalManifest:false must leave on-disk manifest.json completely untouched');
    } finally {
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        eqb11Srv.close(fin);
        if (typeof eqb11Srv.closeAllConnections === 'function') eqb11Srv.closeAllConnections();
        setTimeout(fin, 400);
      });
      fs.rmSync(eqb11Tmp, { recursive: true, force: true });
    }

    ok('Pass-26 P26-49/84 (EQB-04, EQB-11): release-wave.js standalone LUTHIER_EQ Play resolution/AAB partitioning & syncLocalManifest:false');
  }

  // 12. Pass-27 Regressions: P27-A4, P27-A5, P27-D2, P27-D4 (Fly model quota reservation, aborted-upload unlink, spillover & release-wave meta/query-bump)
  {
    const http = require('http');
    const { publishFlyModels, buildGitHubReleaseCommands } = require('../scripts/publish-fly-models');
    const { bumpSwBuildInRepo, isMetaOnlyFilePath, parseNonMetaGitCommitBlocks } = require('../scripts/release-wave');

    // Valid minimal ONNX protobuf header (ir_version=8, opset_import={version:17})
    const makeFakeOnnx = (byteLen, tagByte) => {
      const buf = Buffer.alloc(Math.max(32, byteLen), tagByte || 0x2a);
      const hdr = Buffer.from([0x08, 0x08, 0x42, 0x04, 0x08, 0x00, 0x10, 0x11, 0x3a, 0x04, 0x12, 0x02, 0x67, 0x31]);
      hdr.copy(buf, 0);
      return buf;
    };

    // P27-A4: Concurrent PUT /api/admin/publish-model/v1/* enforces total quota reservation & aborted stream unlinks .tmp
    const a4Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p27-a4-'));
    const a4Pub = path.join(a4Tmp, 'pub');
    const a4Rel = path.join(a4Tmp, 'rel');
    const a4Mod = path.join(a4Tmp, 'models');
    fs.mkdirSync(a4Pub, { recursive: true });
    fs.mkdirSync(a4Rel, { recursive: true });
    fs.mkdirSync(a4Mod, { recursive: true });
    const a4Tok = 'tok_p27a4_' + crypto.randomBytes(8).toString('hex');
    const a4Srv = createFlyEdgeServer({
      publicDir: a4Pub,
      releasesDir: a4Rel,
      modelsDir: a4Mod,
      publishToken: a4Tok,
      maxModelPackBytes: 2048,
      maxModelsTotalBytes: 3000
    });
    await new Promise((r) => a4Srv.listen(0, '127.0.0.1', r));
    const a4Port = a4Srv.address().port;
    try {
      const buf1 = makeFakeOnnx(1800, 0x11);
      const buf2 = makeFakeOnnx(1800, 0x22);
      const slowPut = (fileName, payload) => new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: a4Port,
          method: 'PUT',
          path: `/api/publish/models/v1/${fileName}`,
          headers: {
            Authorization: `Bearer ${a4Tok}`,
            'Content-Length': String(payload.length),
            'X-Expected-SHA256': crypto.createHash('sha256').update(payload).digest('hex')
          }
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.write(payload.subarray(0, 400));
        setTimeout(() => req.end(payload.subarray(400)), 25);
      });

      const [r1, r2] = await Promise.all([
        slowPut('mdx_net_guitar_int8.onnx', buf1),
        slowPut('htdemucs_6s_int8.onnx', buf2)
      ]);
      const codes = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
      assert.deepStrictEqual(codes, [200, 413], `P27-A4: concurrent uploads exceeding 3000B total quota must yield [200, 413], got ${JSON.stringify(codes)}`);

      // Aborted mid-stream upload must leave zero .tmp.* orphan files
      await new Promise((resolve) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: a4Port,
          method: 'PUT',
          path: '/api/publish/models/v1/basic_pitch_int8.onnx',
          headers: {
            Authorization: `Bearer ${a4Tok}`,
            'Content-Length': '512'
          }
        });
        req.on('error', () => {});
        req.write(makeFakeOnnx(128, 0x33));
        setTimeout(() => {
          req.destroy();
          setTimeout(resolve, 40);
        }, 15);
      });

      const v1Files = fs.existsSync(a4Mod) ? fs.readdirSync(a4Mod) : [];
      assert.strictEqual(v1Files.filter((f) => f.includes('.tmp.')).length, 0,
        `P27-A4: zero .tmp.* files may remain after quota rejection or aborted socket, got ${JSON.stringify(v1Files)}`);
    } finally {
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        a4Srv.close(fin);
        if (typeof a4Srv.closeAllConnections === 'function') a4Srv.closeAllConnections();
        setTimeout(fin, 400);
      });
      fs.rmSync(a4Tmp, { recursive: true, force: true });
    }

    // P27-A5: publish-fly-models spillover prioritization, non-destructive --pack manifest merge, & PowerShell-safe GH commands
    const a5Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p27-a5-'));
    try {
      fs.writeFileSync(path.join(a5Tmp, 'mdx_net_guitar_int8.onnx'), makeFakeOnnx(180, 0x41));
      fs.writeFileSync(path.join(a5Tmp, 'htdemucs_6s_int8.onnx'), makeFakeOnnx(220, 0x42));
      fs.writeFileSync(path.join(a5Tmp, 'basic_pitch_int8.onnx'), makeFakeOnnx(120, 0x43));
      fs.writeFileSync(path.join(a5Tmp, 'tabcnn_fretnet_int8.onnx'), makeFakeOnnx(160, 0x44));

      const drySpill = await publishFlyModels({
        dryRun: true,
        silent: true,
        modelsDir: a5Tmp,
        maxModelsTotalBytes: 450
      });
      assert.strictEqual(drySpill.ok, true);
      assert(drySpill.spilledPacks.includes('BASIC_PITCH_INT8') && drySpill.spilledPacks.includes('TABCNN_FRETNET_INT8'),
        'P27-A5: optional BASIC_PITCH_INT8 & TABCNN_FRETNET_INT8 must spill to GitHub Release when Fly quota fills');
      assert(drySpill.flyPacks.some((p) => p.id === 'MDX_NET_GUITAR_INT8') && drySpill.flyPacks.some((p) => p.id === 'HTDEMUCS_6S_INT8'),
        'P27-A5: mandatory !optionalOnFly INT8 packs must take priority on Fly volume ahead of optional packs');

      // Non-destructive --pack subset merge preserves sibling pack entries
      const subRes = await publishFlyModels({
        dryRun: true,
        silent: true,
        modelsDir: a5Tmp,
        packs: new Set(['BASIC_PITCH_INT8'])
      });
      assert(subRes.manifest.packs && subRes.manifest.packs.TABCNN_FRETNET_INT8 && subRes.manifest.packs.MDX_NET_GUITAR_INT8,
        'P27-A5: --pack subset dry-run must preserve sibling pack metadata in models-manifest.json');

      const ghCmds = buildGitHubReleaseCommands([{ filePath: path.join(a5Tmp, 'tabcnn_fretnet_int8.onnx') }], 'luthierlabsllc/luthierlabs-beta', 'models-v1');
      assert(ghCmds.length === 2 && !ghCmds.some((c) => c.includes('||')), 'P27-A5: PowerShell-safe ghCommands must never use bash || chaining');
    } finally {
      fs.rmSync(a5Tmp, { recursive: true, force: true });
    }

    // P27-D2 & P27-D4: bumpSwBuildInRepo syncs ?v= across any app's index.html & isMetaOnlyFilePath filters youtube-scripts/ & docs/
    assert.strictEqual(isMetaOnlyFilePath('youtube-scripts/guitarforge/01-overview.md'), true);
    assert.strictEqual(isMetaOnlyFilePath('docs/architecture.md'), true);
    assert.strictEqual(isMetaOnlyFilePath('src/app.js'), false);

    const parsedBlocks = parseNonMetaGitCommitBlocks([
      '===COMMIT===1111111|Docs: add YouTube script',
      'youtube-scripts/toneforge/01-overview.md',
      'TODO.md',
      '===COMMIT===2222222|Fix: UPOLS stereo hot-swap',
      'src/tf-live-scenes-fx.js'
    ].join('\n'));
    assert.strictEqual(parsedBlocks.length, 1);
    assert.strictEqual(parsedBlocks[0].hash, '2222222');

    const d2Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p27-d2-'));
    try {
      const { execFileSync } = require('child_process');
      fs.mkdirSync(path.join(d2Tmp, 'www'), { recursive: true });
      fs.writeFileSync(path.join(d2Tmp, 'package.json'), JSON.stringify({ name: 'tmp-d2', scripts: { 'sync:www': 'node -e 0' } }), 'utf8');
      fs.writeFileSync(path.join(d2Tmp, 'sw.js'), "const CACHE_NAME = 'toneforge-neural-studio-v602';\n", 'utf8');
      fs.writeFileSync(path.join(d2Tmp, 'index.html'), '<link rel="stylesheet" href="./styles.css?v=602"><script src="./src/app.js?v=602"></script>\n', 'utf8');
      execFileSync('git', ['init'], { cwd: d2Tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@luthierlabs.local'], { cwd: d2Tmp, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: d2Tmp, stdio: 'ignore' });
      execFileSync('git', ['add', '-A'], { cwd: d2Tmp, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: d2Tmp, stdio: 'ignore' });
      const bumped = bumpSwBuildInRepo({ appId: 'TONEFORGE', repoPath: d2Tmp, localSwBuild: 602, pubSwBuild: 602 });
      assert.strictEqual(bumped.nextSw, 603);
      const nextHtml = fs.readFileSync(path.join(d2Tmp, 'index.html'), 'utf8');
      assert(nextHtml.includes('styles.css?v=603') && nextHtml.includes('app.js?v=603'),
        `P27-D2: bumpSwBuildInRepo must sync ?v= query strings across all apps, got ${nextHtml}`);
    } finally {
      fs.rmSync(d2Tmp, { recursive: true, force: true });
    }

    ok('Pass-27 P27-A4/A5/D2/D4: Fly model quota reservation & aborted .tmp cleanup, spillover priority & non-destructive --pack merge, ?v= bump & meta-only commit filter');
  }

  // 13. Pass-30 P30-B3 (WS slow-reader backpressure cap) & P30-B14 (retired alias checksum sync + manifest parity)
  {
    const { syncRetiredAliasChecksums } = require('../scripts/sync-manifest');
    const p30Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p30-ws-'));
    const p30Pub = path.join(p30Dir, 'public');
    const p30Rel = path.join(p30Dir, 'releases');
    fs.mkdirSync(p30Pub, { recursive: true });
    fs.mkdirSync(p30Rel, { recursive: true });
    // 128 KB maxWsBackpressureBytes (> 48 KB single frame) so healthy peers pass while a stalled slow reader overflows on frame 3
    const p30Srv = createFlyEdgeServer({
      publicDir: p30Pub,
      releasesDir: p30Rel,
      maxWsBackpressureBytes: 128 * 1024
    });
    await new Promise((resolve) => p30Srv.listen(0, '127.0.0.1', resolve));
    const p30Port = p30Srv.address().port;
    try {
      const sender = await connectTestWsClient(p30Port, '/studiomesh-ws?pin=3030');
      const slowReader = await connectTestWsClient(p30Port, '/studiomesh-ws?pin=3030');
      const healthyReader = await connectTestWsClient(p30Port, '/studiomesh-ws?pin=3030');

      const roomSet = p30Srv.wsRooms.get('/studiomesh-ws:3030') || Array.from(p30Srv.wsRooms.values())[0];
      assert(roomSet && roomSet.size === 3, `P30-B3: expected 3 peers in room, got ${roomSet ? roomSet.size : 0}`);
      const slowPeer = Array.from(roomSet).find((p) => p && p.socket && p.socket.remotePort === slowReader.socket.localPort);
      assert(slowPeer, 'P30-B3: must locate slowReader server peer in wsRooms');

      let slowClosed = false;
      slowReader.socket.on('close', () => { slowClosed = true; });
      // Cork the server-side socket for slowReader to simulate a saturated TCP send buffer deterministically across OSes
      slowPeer.socket.cork();

      // Send 4 x 48 KB frames; healthyReader drains each one while slowPeer overflows 128 KB backpressure cap on frame 3
      const bigChunk = JSON.stringify({ type: 'P30_BURST', pad: 'A'.repeat(48 * 1024) });
      for (let i = 0; i < 4; i++) {
        sender.sendFrame(0x1, bigChunk);
        const f = await healthyReader.nextFrame(4000);
        assert(f && f.payload && f.payload.toString('utf8').includes('P30_BURST'),
          `P30-B3: healthyReader must receive broadcast burst frame ${i}`);
      }
      for (let w = 0; w < 50 && !slowClosed; w++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(slowPeer.closed, true, 'P30-B3: stalled slow-reader server peer must be marked closed on backpressure overflow');
      assert.strictEqual(slowPeer.socket.destroyed, true, 'P30-B3: stalled slow-reader server socket must be destroyed on backpressure overflow');
      assert.strictEqual(roomSet.size, 2, 'P30-B3: stalled slow-reader must be evicted from wsRooms');
      assert.strictEqual(slowClosed, true, 'P30-B3: slow-reader client must observe TCP close after server eviction');

      // Healthy reader stays alive and continues receiving messages after slow-reader eviction
      sender.sendFrame(0x1, JSON.stringify({ type: 'P30_HEALTHY_PING', ok: true }));
      const pingFrame = await healthyReader.nextFrame(4000);
      assert(pingFrame && pingFrame.payload && pingFrame.payload.toString('utf8').includes('P30_HEALTHY_PING'),
        'P30-B3: healthy WS peer must remain connected and receive frames after slow-reader eviction');

      sender.close();
      healthyReader.close();
      try { slowReader.socket.destroy(); } catch (_e) {}
    } finally {
      await new Promise((resolve) => {
        let done = false;
        const fin = () => { if (!done) { done = true; resolve(); } };
        p30Srv.close(fin);
        if (typeof p30Srv.closeAllConnections === 'function') p30Srv.closeAllConnections();
        setTimeout(fin, 400);
      });
      fs.rmSync(p30Dir, { recursive: true, force: true });
    }

    // P30-B14: syncRetiredAliasChecksums & live manifest.json retired alias parity
    const synthManifest = {
      apps: {
        LUTHIER_EQ: { apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk', sha256: '2bfcc2be472e', sha256Full: '2bfcc2be472e' + '0'.repeat(52), sizeMb: '3.47' },
        SOUNDFORGE_EQ: { retired: true, retiredInto: 'LUTHIER_EQ', apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk', sha256: 'deadbeef0000', sha256Full: 'deadbeef' + '0'.repeat(56), sizeMb: '3.39' }
      }
    };
    const synced = syncRetiredAliasChecksums(synthManifest);
    assert(synced.includes('SOUNDFORGE_EQ'), 'P30-B14: syncRetiredAliasChecksums must detect & update SOUNDFORGE_EQ');
    assert.strictEqual(synthManifest.apps.SOUNDFORGE_EQ.sha256, synthManifest.apps.LUTHIER_EQ.sha256);
    assert.strictEqual(synthManifest.apps.SOUNDFORGE_EQ.sha256Full, synthManifest.apps.LUTHIER_EQ.sha256Full);
    assert.strictEqual(synthManifest.apps.SOUNDFORGE_EQ.sizeMb, synthManifest.apps.LUTHIER_EQ.sizeMb);

    // Verify real LuthierLabs-Beta/manifest.json has zero checksum/size drift on any retired alias sharing apkUrl
    const liveMan = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
    for (const [id, app] of Object.entries(liveMan.apps || {})) {
      if (!app || !app.retired || !app.retiredInto) continue;
      const tgt = liveMan.apps[app.retiredInto];
      if (!tgt) continue;
      assert.strictEqual(app.apkUrl, tgt.apkUrl, `P30-B14: ${id}.apkUrl must match ${app.retiredInto}`);
      assert.strictEqual(app.sha256, tgt.sha256, `P30-B14: ${id}.sha256 must match ${app.retiredInto}`);
      if (tgt.sha256Full) {
        assert.strictEqual(app.sha256Full, tgt.sha256Full, `P30-B14: ${id}.sha256Full must match ${app.retiredInto}`);
      }
      assert.strictEqual(app.sizeMb, tgt.sizeMb, `P30-B14: ${id}.sizeMb must match ${app.retiredInto}`);
    }

    ok('Pass-30 P30-B3 & P30-B14: WebSocket slow-reader backpressure eviction & retired manifest alias SHA-256 parity');

    // Pass 31 P31-13 & P31-14: HTML ?v= sync on pre-bumped sw.js + empty upcomingUpdates graduation clearing highlightsTitle/summary
    const rwSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'release-wave.js'), 'utf8');
    assert(rwSrc.includes('const preBumped = target.localSwBuild > target.pubSwBuild;'),
      'P31-13: release-wave.js must sync HTML ?v= even when sw.js was pre-bumped');
    assert(rwSrc.includes('.replace(/data-gf-build="\\d+"/g, `data-gf-build="${nextSw}"`)') &&
      rwSrc.includes('.replace(/Build \\d+(?=<)/g, `Build ${nextSw}`)'),
      'P31-13: release-wave.js must sync GuitarForge data-gf-build & Build NNN even when preBumped (oldSw === nextSw)');
    assert(rwSrc.includes('delete cur.highlightsTitle;') && rwSrc.includes('delete cur.summary;'),
      'P31-14: graduatePublishedUpcomingDetails must clear stale highlightsTitle & summary on empty graduation');

    const suSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'sync-upcoming.js'), 'utf8');
    assert(suSrc.includes('highlightsTitle: totalItems > 0') && suSrc.includes('summary: totalItems > 0'),
      'P31-14: sync-upcoming.js must gate curated highlightsTitle & summary on totalItems > 0');

    // Functional dry test of sync-upcoming.js with empty staged state & stale curated highlightsTitle/summary
    const p31Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p31-upcoming-'));
    try {
      const mPath = path.join(p31Tmp, 'manifest.json');
      const dPath = path.join(p31Tmp, 'upcoming-details.json');
      fs.writeFileSync(mPath, JSON.stringify({
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-26T00:00:00Z',
        apps: {}
      }, null, 2));
      fs.writeFileSync(dPath, JSON.stringify({
        releaseWindow: 'Old Wave',
        highlightsTitle: 'STALE OLD WAVE TITLE',
        summary: 'STALE OLD SUMMARY',
        latestHighlights: [{ appId: 'TONEFORGE', title: 'Old' }],
        apps: {}
      }, null, 2));
      const { syncUpcoming } = require(path.join(__dirname, '..', 'scripts', 'sync-upcoming.js'));
      const up = syncUpcoming({ manifestPath: mPath, detailsPath: dPath, projectsDir: p31Tmp, write: true, quiet: true });
      assert.strictEqual(up.totalItems, 0);
      assert(!up.highlightsTitle.includes('STALE OLD WAVE TITLE'), 'P31-14: stale highlightsTitle leaked when totalItems === 0');
      assert(!up.summary.includes('STALE OLD SUMMARY'), 'P31-14: stale summary leaked when totalItems === 0');
      assert.deepStrictEqual(up.latestHighlights, []);
    } finally {
      fs.rmSync(p31Tmp, { recursive: true, force: true });
    }
    ok('Pass-31 P31-13 & P31-14: pre-bumped HTML ?v= sync & empty upcomingUpdates graduation hygiene');

    // Pass 32 P32-06: Standalone LuthierEQ swBuild > pubSwBuild detection, monotonic --version-code rebuild & --dry-run safety
    const p32Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-p32-leq-'));
    try {
      const fakeProjects = path.join(p32Tmp, 'projects');
      const fakeLeq = path.join(fakeProjects, 'LuthierEQ');
      fs.mkdirSync(path.join(fakeLeq, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(fakeLeq, 'dist-release'), { recursive: true });
      fs.writeFileSync(path.join(fakeLeq, 'sw.js'), "const CACHE_NAME = 'luthiereq-v7';\n", 'utf8');
      fs.writeFileSync(path.join(fakeLeq, 'scripts', 'sync-www.js'), '// stub\n', 'utf8');
      fs.writeFileSync(path.join(fakeLeq, 'scripts', 'build-apk.js'), '// stub\n', 'utf8');
      const staleApkPath = path.join(fakeLeq, 'dist-release', 'LuthierEQ-v1.0.0.apk');
      const staleApkBuf = buildFakeApkBuffer({ versionCode: 2, swBuild: 6, tag: 'leq-v6-stale' });
      fs.writeFileSync(staleApkPath, staleApkBuf);
      const staleShaFull = crypto.createHash('sha256').update(staleApkBuf).digest('hex');

      const p32ManPath = path.join(p32Tmp, 'manifest.json');
      const p32DetailsPath = path.join(p32Tmp, 'upcoming-details.json');
      const p32Man = {
        schema: 'luthierlabs-beta-manifest/v1',
        updatedAt: '2026-12-26T00:00:00Z',
        apps: {
          LUTHIER_EQ: {
            version: '1.0.0',
            apkUrl: 'https://luthierlabs-suite.fly.dev/releases/v1.1.0/LuthierEQ-v1.0.0.apk',
            sha256: staleShaFull.slice(0, 12),
            sha256Full: staleShaFull,
            sizeMb: '0.01',
            releaseSeq: 4,
            androidVersionCode: 2,
            swBuild: 6,
            updatedAt: '2026-12-22T17:04:55Z',
            releaseHistory: [{ seq: 4, androidVersionCode: 2, swBuild: 6, sha256: staleShaFull.slice(0, 12), sizeMb: '0.01', updatedAt: '2026-12-22T17:04:55Z', notes: ['v6'] }]
          }
        },
        upcomingUpdates: { totalItems: 1, apps: { LUTHIER_EQ: { targetSwBuild: 7, items: [{ title: 'sw7' }] } } }
      };
      fs.writeFileSync(p32ManPath, JSON.stringify(p32Man, null, 2));
      fs.writeFileSync(p32DetailsPath, JSON.stringify({ apps: { LUTHIER_EQ: [{ title: 'v7' }] } }, null, 2));

      // 1. Detect localSwBuild (7) > pubSwBuild (6) with stale vc2/sw6 APK
      const insp = inspectStandaloneLuthierEqApk(p32Man, { projectsDir: fakeProjects });
      assert.strictEqual(insp.exists, true);
      assert.strictEqual(insp.needsRebuild, true, 'P32-06: must flag needsRebuild when LuthierEQ/sw.js (v7) > pubSwBuild (v6)');
      assert.strictEqual(insp.reason, 'sw-bumped-rebuild');
      assert.strictEqual(insp.localSwBuild, 7);
      assert.strictEqual(insp.pubSwBuild, 6);
      assert.strictEqual(insp.nextVersionCode, 3, 'P32-06: nextVersionCode must be monotonic curVc + 1 = 3');

      // 2. --dry-run safety: zero commands executed, on-disk APK byte-identical
      const dryExecCalls = [];
      const dryRes = rebuildStandaloneLuthierEqApk(p32Man, {
        projectsDir: fakeProjects,
        dryRun: true,
        execImpl: (...args) => { dryExecCalls.push(args); }
      });
      assert.strictEqual(dryRes.dryRun, true);
      assert.strictEqual(dryRes.rebuilt, false);
      assert.strictEqual(dryRes.wouldRebuild, true);
      assert.strictEqual(dryExecCalls.length, 0, 'P32-06: --dry-run must execute zero build commands');
      assert(fs.readFileSync(staleApkPath).equals(staleApkBuf), 'P32-06: --dry-run must not mutate on-disk APK');
      assert.deepStrictEqual(
        dryRes.plan.buildCmd.args.slice(-3),
        ['--beta', '--version-code', '3'],
        'P32-06: rebuild plan must pass --beta --version-code 3'
      );

      // 2b. Fail loudly if build script exits 0 without actually updating the stale APK (prevents silent skip!)
      assert.throws(() => {
        rebuildStandaloneLuthierEqApk(p32Man, {
          projectsDir: fakeProjects,
          dryRun: false,
          quiet: true,
          execImpl: () => { /* no-op leaves stale vc2/sw6 APK on disk */ }
        });
      }, /still stale/i, 'P32-06: rebuildStandaloneLuthierEqApk() must throw if rebuilt APK remains stale');

      // 3. Real rebuild invocation passes --beta --version-code 3, passes detectApkDowngrade(), stages cleanly & graduates upcomingUpdates to 0
      const liveExecCalls = [];
      const rebuilt = rebuildStandaloneLuthierEqApk(p32Man, {
        projectsDir: fakeProjects,
        dryRun: false,
        quiet: true,
        execImpl: (bin, args) => {
          liveExecCalls.push({ bin, args });
          const vcFlagIdx = args.indexOf('--version-code');
          if (vcFlagIdx >= 0) {
            const passedVc = parseInt(args[vcFlagIdx + 1], 10);
            fs.writeFileSync(staleApkPath, buildFakeApkBuffer({ versionCode: passedVc, swBuild: 7, tag: 'leq-v7-rebuilt' }));
          }
        }
      });
      assert.strictEqual(liveExecCalls.length, 2, 'P32-06: rebuild must invoke sync:www then build-apk.js');
      assert(liveExecCalls[0].args[0].endsWith('sync-www.js'));
      assert.deepStrictEqual(liveExecCalls[1].args.slice(-3), ['--beta', '--version-code', '3']);
      assert.strictEqual(rebuilt.rebuilt, true);
      assert.strictEqual(rebuilt.after.isNewer, true);
      assert.strictEqual(rebuilt.after.needsRebuild, false);
      assert.strictEqual(rebuilt.after.info.androidVersionCode, 3);
      assert.strictEqual(rebuilt.after.info.swBuild, 7);
      assert.strictEqual(detectApkDowngrade(p32Man.apps.LUTHIER_EQ, rebuilt.after.info), null,
        'P32-06: rebuilt vc3/sw7 APK must pass detectApkDowngrade()');

      const stgDir = path.join(p32Tmp, 'staged');
      const stg = stageStandaloneLuthierEqApk(stgDir, p32Man, { projectsDir: fakeProjects });
      assert.strictEqual(stg.staged, true);

      // Update manifest with rebuilt APK & graduate -> syncUpcoming() must reach totalItems === 0!
      applyApkInfoToApp(p32Man.apps.LUTHIER_EQ, rebuilt.after.info, ['LuthierEQ v7 rebuild']);
      fs.writeFileSync(p32ManPath, JSON.stringify(p32Man, null, 2));
      graduatePublishedUpcomingDetails(new Set(['LUTHIER_EQ']), p32DetailsPath);
      const afterUp = syncUpcoming({ manifestPath: p32ManPath, detailsPath: p32DetailsPath, projectsDir: fakeProjects, write: true, quiet: true });
      assert.strictEqual(afterUp.totalItems, 0, 'P32-06: After rebuilding & publishing LuthierEQ vc3/sw7, upcomingUpdates.totalItems must be 0');
    } finally {
      fs.rmSync(p32Tmp, { recursive: true, force: true });
    }
    ok('Pass-32 P32-06: Standalone LuthierEQ swBuild > pubSwBuild detection, monotonic --version-code rebuild, --dry-run safety & upcomingUpdates graduation');
  }

  // -------------------------------------------------------------------------
  // P1-HW-FLY-104A-GLASSES-HUD-404-01: GET/HEAD /glasses-hud & /glasses-hud.html
  // -------------------------------------------------------------------------
  {
    const hudTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-glasses-hud-'));
    const hudPub = path.join(hudTmp, 'public');
    const hudRel = path.join(hudTmp, 'releases');
    fs.mkdirSync(path.join(hudPub, 'guitarforge'), { recursive: true });
    fs.mkdirSync(hudRel, { recursive: true });
    const realHudSrc = fs.readFileSync(path.resolve(__dirname, '..', '..', 'LuthierLab-Architect', 'glasses-hud.html'), 'utf8');
    const realBridgeSrc = fs.readFileSync(path.resolve(__dirname, '..', '..', 'LuthierLab-Architect', 'll-glasses-bridge.js'), 'utf8');
    fs.writeFileSync(path.join(hudPub, 'guitarforge', 'glasses-hud.html'), realHudSrc, 'utf8');
    fs.writeFileSync(path.join(hudPub, 'guitarforge', 'll-glasses-bridge.js'), realBridgeSrc, 'utf8');
    const hudSrv = createFlyEdgeServer({ publicDir: hudPub, releasesDir: hudRel, publishToken: 'tok_hud_test_123456' });
    await new Promise((r) => hudSrv.listen(0, '127.0.0.1', r));
    const hudPort = hudSrv.address().port;
    try {
      for (const reqPath of ['/glasses-hud', '/glasses-hud?mode=DAW_PUNCH', '/glasses-hud.html']) {
        const rGet = await httpRequestRaw(hudPort, { reqPath });
        assert.strictEqual(rGet.statusCode, 200, `Expected HTTP 200 for ${reqPath}, got ${rGet.statusCode}`);
        assert(String(rGet.headers['cache-control'] || '').includes('no-cache'), `Expected no-cache header on ${reqPath}`);
        const bodyTxt = rGet.text();
        assert(bodyTxt.includes('LL_GlassesHud') && bodyTxt.includes('#000000') && !/https?:\/\//i.test(bodyTxt),
          `Expected pure-#000000 0-CDN LL_GlassesHud HTML on ${reqPath}`);
      }
      const rHead = await httpRequestRaw(hudPort, { method: 'HEAD', reqPath: '/glasses-hud?mode=STROBE_CHEVRON' });
      assert.strictEqual(rHead.statusCode, 200, `Expected HEAD /glasses-hud HTTP 200, got ${rHead.statusCode}`);

      // BETA-02: GET/HEAD /ll-glasses-bridge.js must resolve cleanly at root alongside /glasses-hud
      const rBridgeGet = await httpRequestRaw(hudPort, { reqPath: '/ll-glasses-bridge.js' });
      assert.strictEqual(rBridgeGet.statusCode, 200, `BETA-02: Expected HTTP 200 for /ll-glasses-bridge.js, got ${rBridgeGet.statusCode}`);
      assert(String(rBridgeGet.headers['content-type'] || '').includes('javascript'), 'BETA-02: Expected application/javascript Content-Type');
      assert(String(rBridgeGet.headers['cache-control'] || '').includes('no-cache'), 'BETA-02: Expected no-cache header');
      assert(rBridgeGet.text().includes('LL_GlassesBridge'), 'BETA-02: Expected LL_GlassesBridge source payload');
      const rBridgeHead = await httpRequestRaw(hudPort, { method: 'HEAD', reqPath: '/ll-glasses-bridge.js' });
      assert.strictEqual(rBridgeHead.statusCode, 200, `BETA-02: Expected HEAD /ll-glasses-bridge.js HTTP 200, got ${rBridgeHead.statusCode}`);

      const wsClient = await connectTestWsClient(hudPort, '/studiomesh-glasses-ws?room=HUDROOM1');
      wsClient.close();
    } finally {
      await new Promise((r) => {
        hudSrv.close(r);
        if (typeof hudSrv.closeAllConnections === 'function') hudSrv.closeAllConnections();
      });
      fs.rmSync(hudTmp, { recursive: true, force: true });
    }
    ok('P1-HW-FLY-104A-GLASSES-HUD-404-01: GET/HEAD /glasses-hud & /glasses-hud.html return HTTP 200 (#000000 0-CDN LL_GlassesHud) + /studiomesh-glasses-ws relay');
  }

  // -------------------------------------------------------------------------
  // Track 127A: 4-Pair Band Smart-Glasses HUD WebSocket Role Fan-Out, Roster,
  //             403 BAND_ROSTER_FULL 5th-Client Guard, RFC 9110 Host & PIN/HMAC,
  //             and Zero Frame / Cloud Persistence (Fly Edge + LAN StudioMesh)
  // -------------------------------------------------------------------------
  {
    function rawWsUpgradeProbe(port, reqPath, extraHeaders = {}, hostOverride = null) {
      return new Promise((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        let settled = false;
        let raw = Buffer.alloc(0);
        function finishProbe() {
          if (settled) return;
          settled = true;
          const txt = raw.toString('utf8');
          const sep = txt.indexOf('\r\n\r\n');
          const headTxt = sep >= 0 ? txt.slice(0, sep) : txt;
          const bodyTxt = sep >= 0 ? txt.slice(sep + 4) : '';
          const statusMatch = headTxt.split('\r\n')[0].match(/^HTTP\/1\.1\s+(\d{3})/);
          resolve({
            statusCode: statusMatch ? Number(statusMatch[1]) : 0,
            headerBlock: headTxt,
            bodyText: bodyTxt
          });
        }
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          const hdrLines = [
            `GET ${reqPath} HTTP/1.1`,
            `Host: ${hostOverride !== null ? hostOverride : `127.0.0.1:${port}`}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13'
          ];
          for (const [hk, hv] of Object.entries(extraHeaders)) {
            hdrLines.push(`${hk}: ${hv}`);
          }
          sock.write(hdrLines.join('\r\n') + '\r\n\r\n');
        });
        sock.on('data', (chunk) => {
          raw = Buffer.concat([raw, chunk]);
        });
        sock.on('end', finishProbe);
        sock.on('close', finishProbe);
        sock.on('error', (err) => {
          if (raw.length > 0) finishProbe();
          else if (!settled) {
            settled = true;
            reject(err);
          }
        });
      });
    }

    async function nextJsonMatching(wsClient, predicate, timeoutMs = 2500) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rem = Math.max(50, deadline - Date.now());
        const f = await wsClient.nextFrame(rem);
        if (f && f.opcode === 0x1) {
          const obj = JSON.parse(f.payload.toString('utf8'));
          if (predicate(obj)) return obj;
        }
      }
      throw new Error('Timed out waiting for matching WS JSON frame');
    }

    // --- Part A: Fly Edge Server (/studiomesh-glasses-ws + /studiomesh-ws bridge) ---
    const bandTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'll-fly-127a-band-'));
    const bandPub = path.join(bandTmp, 'public');
    const bandRel = path.join(bandTmp, 'releases');
    fs.mkdirSync(bandPub, { recursive: true });
    fs.mkdirSync(bandRel, { recursive: true });

    const bandSrv = createFlyEdgeServer({ publicDir: bandPub, releasesDir: bandRel });
    await new Promise((r) => bandSrv.listen(0, '127.0.0.1', r));
    const bandPort = bandSrv.address().port;

    try {
      // A1. Strict RFC 9110 Host, Origin, and PIN/HMAC guards
      const badHostRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-glasses-ws?pin=7788', {}, 'evil.attacker.example');
      assert.strictEqual(badHostRes.statusCode, 403, `127A: Spoofed RFC 9110 Host must return 403, got ${badHostRes.statusCode}`);
      assert(badHostRes.bodyText.includes('UNTRUSTED_HOST'), '127A: Spoofed Host response must include UNTRUSTED_HOST');

      const commaHostRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-glasses-ws?pin=7788', {}, `127.0.0.1:${bandPort}, evil.com`);
      assert.strictEqual(commaHostRes.statusCode, 403, '127A: Multi-valued RFC 9110 Host header must return 403');

      const badPortHostRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-glasses-ws?pin=7788', {}, '127.0.0.1:99999');
      assert.strictEqual(badPortHostRes.statusCode, 403, '127A: Out-of-range Host port must return 403');

      const badOriginRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-glasses-ws?pin=7788', { Origin: 'https://evil.attacker.example' });
      assert.strictEqual(badOriginRes.statusCode, 403, '127A: Untrusted Origin on /studiomesh-glasses-ws must return 403');

      const badHmacRes = await rawWsUpgradeProbe(
        bandPort,
        '/studiomesh-glasses-ws?room=7788&hmac=hmac:nonce1234:' + '0'.repeat(64)
      );
      assert.strictEqual(badHmacRes.statusCode, 401, `127A: Tampered HMAC token must return 401, got ${badHmacRes.statusCode}`);

      // A2. Connect DAW Host on /studiomesh-ws + 4 simultaneous bandmate smart-glasses clients
      const hostDaw = await connectTestWsClient(bandPort, '/studiomesh-ws?pin=7788&appId=LLABS_STUDIO&role=HOST');
      const gGuitar = await connectTestWsClient(bandPort, '/studiomesh-glasses-ws?pin=7788&clientId=g_gtr&bandRole=GUITARIST&name=LeadGtr&glassesProfile=EVEN_G1_G2');
      const gBass = await connectTestWsClient(bandPort, '/studiomesh-glasses-ws?pin=7788&clientId=g_bass&bandRole=BASSIST&name=PocketBass');

      // 3rd bandmate authenticates with cryptographic HMAC-SHA256 against room token 7788
      const vNonce = 'vocalNonce99';
      const vMac = crypto.createHmac('sha256', Buffer.from('7788', 'utf8')).update(vNonce).digest('hex');
      const gVocal = await connectTestWsClient(
        bandPort,
        `/studiomesh-glasses-ws?room=7788&hmac=${encodeURIComponent(`hmac:${vNonce}:${vMac}`)}&clientId=g_voc&bandRole=VOCALIST&name=LeadVox`
      );

      // 4th bandmate omits bandRole -> auto-assigned remaining unoccupied role ('DRUMMER')
      const gDrums = await connectTestWsClient(bandPort, '/studiomesh-glasses-ws?pin=7788&clientId=g_drm&name=PocketDrums');

      const fullRosterOnDaw = await nextJsonMatching(
        hostDaw,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.activeCount === 4
      );
      const fullRosterOnDrums = await nextJsonMatching(
        gDrums,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.activeCount === 4
      );
      for (const rMsg of [fullRosterOnDaw, fullRosterOnDrums]) {
        assert.strictEqual(rMsg.maxClients, 4);
        assert.strictEqual(rMsg.activeCount, 4);
        assert.strictEqual(rMsg.availableSlots, 0);
        assert.strictEqual(rMsg.isFull, true);
        assert.strictEqual(rMsg.privacy.ramOnly, true);
        assert.strictEqual(rMsg.privacy.zeroCloudUploads, true);
        assert.strictEqual(rMsg.privacy.zeroFrameStorage, true);
        assert.deepStrictEqual(rMsg.roleDefinitions, {
          GUITARIST: ['TAB', 'SCENE'],
          BASSIST: ['CHORD', 'POCKET'],
          VOCALIST: ['LYRIC', 'PITCH'],
          DRUMMER: ['TEMPO', 'PUNCH']
        });
        const byRole = Object.fromEntries(rMsg.roster.map((s) => [s.bandRole, s]));
        assert.strictEqual(byRole.GUITARIST.feedSummary, 'TAB/SCENE');
        assert.strictEqual(byRole.BASSIST.feedSummary, 'CHORD/POCKET');
        assert.strictEqual(byRole.VOCALIST.feedSummary, 'LYRIC/PITCH');
        assert.strictEqual(byRole.DRUMMER.feedSummary, 'TEMPO/PUNCH');
      }

      // A3. 5th smart-glasses client MUST be cleanly rejected with HTTP 403 / BAND_ROSTER_FULL
      const fifthGlassesRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-glasses-ws?pin=7788&clientId=g_fifth&bandRole=GUITARIST');
      assert.strictEqual(fifthGlassesRes.statusCode, 403, `127A: 5th glasses client must receive HTTP 403, got ${fifthGlassesRes.statusCode}`);
      assert(fifthGlassesRes.headerBlock.includes('BAND_ROSTER_FULL'), '127A: 5th glasses rejection header must include BAND_ROSTER_FULL');
      const fifthBody = JSON.parse(fifthGlassesRes.bodyText);
      assert.strictEqual(fifthBody.ok, false);
      assert.strictEqual(fifthBody.code, 'BAND_ROSTER_FULL');

      // 5th glasses client via /studiomesh-ws?glasses=1 must ALSO be rejected with 403 BAND_ROSTER_FULL
      const fifthMeshRelayRes = await rawWsUpgradeProbe(bandPort, '/studiomesh-ws?pin=7788&glasses=1&bandRole=BASSIST');
      assert.strictEqual(fifthMeshRelayRes.statusCode, 403);
      assert.strictEqual(JSON.parse(fifthMeshRelayRes.bodyText).code, 'BAND_ROSTER_FULL');

      // Reconnecting an existing clientId ('g_gtr') must replace its slot cleanly (NOT hit BAND_ROSTER_FULL)
      const gGuitarReconn = await connectTestWsClient(
        bandPort,
        '/studiomesh-glasses-ws?pin=7788&clientId=g_gtr&bandRole=GUITARIST&name=LeadGtrReconnected'
      );
      gGuitar.close();
      await nextJsonMatching(gGuitarReconn, (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.activeCount === 4);

      // Drain any pending roster frames on the 4 glasses sockets via Ping/Pong barrier
      for (const gc of [gGuitarReconn, gBass, gVocal, gDrums]) {
        gc.sendFrame(0x9, 'sync');
        while (true) {
          const f = await gc.nextFrame(2000);
          if (f.opcode === 0xA && f.payload.toString('utf8') === 'sync') break;
        }
      }

      // A4. Per-role HUD feed fan-out + forbidden raw frame/cloud field stripping
      hostDaw.sendFrame(0x1, JSON.stringify({
        type: 'LL_GLASSES_HUD_UPDATE',
        songTitle: 'Brass Midnight Take 4',
        bar: 33,
        bpm: 122,
        key: 'Em',
        rgba: [255, 128, 0, 255],
        imageBase64: 'FORBIDDEN_CAMERA_JPEG',
        frameBytes: [1, 2, 3, 4],
        cloudUrl: 'https://forbidden.cloud.upload/frame.jpg',
        roleFeeds: {
          GUITARIST: { tab: 'e|--12b14r12--|', scene: 'SOLO_BRASS_LEAD' },
          BASSIST: { chord: 'Em9 -> A13', pocket: '-1.2 ms (IN POCKET)' },
          VOCALIST: { lyric: 'Step into the studio light', pitch: 'B4 (+1.4c)' },
          DRUMMER: { tempo: '122.0 BPM (4/4)', punch: 'AUTO-PUNCH BAR 33-41' }
        }
      }));

      const gtrHud = await nextJsonMatching(gGuitarReconn, (m) => m.type === 'LL_GLASSES_HUD_UPDATE');
      const bassHud = await nextJsonMatching(gBass, (m) => m.type === 'LL_GLASSES_HUD_UPDATE');
      const vocHud = await nextJsonMatching(gVocal, (m) => m.type === 'LL_GLASSES_HUD_UPDATE');
      const drmHud = await nextJsonMatching(gDrums, (m) => m.type === 'LL_GLASSES_HUD_UPDATE');

      assert.strictEqual(gtrHud.bandRole, 'GUITARIST');
      assert.strictEqual(gtrHud.feedSummary, 'TAB/SCENE');
      assert.strictEqual(gtrHud.tab, 'e|--12b14r12--|');
      assert.strictEqual(gtrHud.scene, 'SOLO_BRASS_LEAD');
      assert.strictEqual(gtrHud.lyric, undefined, '127A: GUITARIST HUD must not receive VOCALIST lyric feed');
      assert.strictEqual(gtrHud.pocket, undefined, '127A: GUITARIST HUD must not receive BASSIST pocket feed');
      assert.strictEqual(gtrHud.punch, undefined, '127A: GUITARIST HUD must not receive DRUMMER punch feed');
      assert.strictEqual(gtrHud.roleFeeds, undefined, '127A: Outgoing per-glasses frame must omit full 4-role map');

      assert.strictEqual(bassHud.bandRole, 'BASSIST');
      assert.strictEqual(bassHud.feedSummary, 'CHORD/POCKET');
      assert.strictEqual(bassHud.chord, 'Em9 -> A13');
      assert.strictEqual(bassHud.pocket, '-1.2 ms (IN POCKET)');
      assert.strictEqual(bassHud.tab, undefined);
      assert.strictEqual(bassHud.lyric, undefined);
      assert.strictEqual(bassHud.punch, undefined);

      assert.strictEqual(vocHud.bandRole, 'VOCALIST');
      assert.strictEqual(vocHud.feedSummary, 'LYRIC/PITCH');
      assert.strictEqual(vocHud.lyric, 'Step into the studio light');
      assert.strictEqual(vocHud.pitch, 'B4 (+1.4c)');
      assert.strictEqual(vocHud.tab, undefined);
      assert.strictEqual(vocHud.pocket, undefined);
      assert.strictEqual(vocHud.punch, undefined);

      assert.strictEqual(drmHud.bandRole, 'DRUMMER');
      assert.strictEqual(drmHud.feedSummary, 'TEMPO/PUNCH');
      assert.strictEqual(drmHud.tempo, '122.0 BPM (4/4)');
      assert.strictEqual(drmHud.punch, 'AUTO-PUNCH BAR 33-41');
      assert.strictEqual(drmHud.tab, undefined);
      assert.strictEqual(drmHud.lyric, undefined);
      assert.strictEqual(drmHud.pocket, undefined);

      for (const hudFrame of [gtrHud, bassHud, vocHud, drmHud]) {
        assert.strictEqual(hudFrame.rgba, undefined, '127A: Raw rgba bytes must be stripped in RAM');
        assert.strictEqual(hudFrame.imageBase64, undefined, '127A: Raw imageBase64 must be stripped in RAM');
        assert.strictEqual(hudFrame.frameBytes, undefined, '127A: Raw frameBytes must be stripped in RAM');
        assert.strictEqual(hudFrame.cloudUrl, undefined, '127A: cloudUrl must be stripped in RAM');
        assert.strictEqual(hudFrame.privacy && hudFrame.privacy.zeroFrameStorage, true);
      }

      // A5. Single-role targeted cue (targetRole: 'BASSIST') delivers ONLY to BASSIST
      hostDaw.sendFrame(0x1, JSON.stringify({
        type: 'GLASSES_HUD_STATE',
        targetRole: 'BASSIST',
        chord: 'C#m7b5 -> F#7alt',
        pocket: '+0.3 ms'
      }));
      const targetedBass = await nextJsonMatching(gBass, (m) => m.type === 'GLASSES_HUD_STATE');
      assert.strictEqual(targetedBass.chord, 'C#m7b5 -> F#7alt');

      // Ping non-targeted bandmates; their very next frame must be Pong (0xA), proving zero cross-role leakage
      for (const otherClient of [gGuitarReconn, gVocal, gDrums]) {
        otherClient.sendFrame(0x9, 'no-leak');
        const nextF = await otherClient.nextFrame(1500);
        assert.strictEqual(nextF.opcode, 0xA, '127A: Non-targeted bandmate must receive 0 leaked targetRole frames');
      }

      // A6. Reverse bandmate command (DRUMMER -> DAW KEEP_TAKE) + dynamic GLASSES_ROLE_CLAIM
      gDrums.sendFrame(0x1, JSON.stringify({ type: 'LL_GLASSES_DAW_PUNCH', cmd: 'KEEP_TAKE', bar: 41 }));
      const dawCmd = await nextJsonMatching(hostDaw, (m) => m.type === 'LL_GLASSES_DAW_PUNCH');
      assert.strictEqual(dawCmd.cmd, 'KEEP_TAKE');
      assert.strictEqual(dawCmd.fromBandRole, 'DRUMMER');

      gDrums.sendFrame(0x1, JSON.stringify({ type: 'GLASSES_ROLE_CLAIM', bandRole: 'GUITARIST' }));
      const claimedRoster = await nextJsonMatching(
        hostDaw,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.roster.filter((s) => s.bandRole === 'GUITARIST').length === 2
      );
      await nextJsonMatching(
        gDrums,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.roster.filter((s) => s.bandRole === 'GUITARIST').length === 2
      );
      assert.strictEqual(claimedRoster.activeCount, 4);

      // A7. Reject raw binary frame (opcode 0x2) on /studiomesh-glasses-ws with RFC 6455 1003 & verify slot frees for new 4th client
      gDrums.sendFrame(0x2, Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      let close1003 = null;
      for (let tries = 0; tries < 5; tries++) {
        const f = await gDrums.nextFrame(2000);
        if (f && f.opcode === 0x8) {
          close1003 = f;
          break;
        }
      }
      assert(close1003 && close1003.opcode === 0x8, '127A: Binary frame on /studiomesh-glasses-ws must trigger WS Close');
      assert.strictEqual(close1003.payload.readUInt16BE(0), 1003, '127A: Binary frame close code must be 1003');

      const rosterAfterDrop = await nextJsonMatching(
        hostDaw,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.activeCount === 3
      );
      assert.strictEqual(rosterAfterDrop.availableSlots, 1);
      assert.strictEqual(rosterAfterDrop.isFull, false);

      // New 4th smart-glasses client can join immediately after slot frees
      const gNewFourth = await connectTestWsClient(bandPort, '/studiomesh-glasses-ws?pin=7788&bandRole=DRUMMER');
      const rosterReFilled = await nextJsonMatching(
        hostDaw,
        (m) => m.type === 'LL_GLASSES_BAND_ROSTER' && m.activeCount === 4
      );
      assert.strictEqual(rosterReFilled.isFull, true);

      // A8. Zero disk / frame / cloud persistence check
      assert.deepStrictEqual(fs.readdirSync(bandPub), [], '127A: publicDir must have 0 persisted glasses files');
      assert.deepStrictEqual(fs.readdirSync(bandRel), [], '127A: releasesDir must have 0 persisted glasses files');

      gNewFourth.close();
      gGuitarReconn.close();
      gBass.close();
      gVocal.close();
      hostDaw.close();
    } finally {
      await new Promise((r) => {
        bandSrv.close(r);
        if (typeof bandSrv.closeAllConnections === 'function') bandSrv.closeAllConnections();
      });
      fs.rmSync(bandTmp, { recursive: true, force: true });
    }

    // --- Part B: LAN StudioMesh Server (LuthierLab-Architect/scripts/serve-lan-https.js) Parity ---
    const LanHttps = require(path.resolve(__dirname, '..', '..', 'LuthierLab-Architect', 'scripts', 'serve-lan-https.js'));
    const lanSrv = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    const lanMesh = LanHttps.attachStudioMeshServer(lanSrv, { pin: '6420' });
    await new Promise((r) => lanSrv.listen(0, '127.0.0.1', r));
    const lanPort = lanSrv.address().port;
    try {
      const lanBadHost = await rawWsUpgradeProbe(lanPort, '/studiomesh-glasses-ws?pin=6420', {}, 'attacker.invalid');
      assert.strictEqual(lanBadHost.statusCode, 403, '127A LAN: Spoofed Host must return 403');

      const lanHmac = LanHttps.signStudioMeshPinHmac('6420', 'lanBandNonce1');
      const lanHost = await connectTestWsClient(lanPort, '/studiomesh-ws?pin=6420&clientId=lan_daw&role=HOST');
      const lanG1 = await connectTestWsClient(lanPort, `/studiomesh-glasses-ws?pin=${encodeURIComponent(lanHmac)}&clientId=lg1&bandRole=GUITARIST`);
      const lanG2 = await connectTestWsClient(lanPort, '/studiomesh-glasses-ws?pin=6420&clientId=lg2&bandRole=BASSIST');
      const lanG3 = await connectTestWsClient(lanPort, '/studiomesh-glasses-ws?pin=6420&clientId=lg3&bandRole=VOCALIST');
      const lanG4 = await connectTestWsClient(lanPort, '/studiomesh-ws?pin=6420&glasses=1&clientId=lg4&bandRole=DRUMMER');

      assert.strictEqual(lanMesh.getBandRoster().activeCount, 4);
      assert.strictEqual(lanMesh.getBandRoster().isFull, true);

      const lanFifth = await rawWsUpgradeProbe(lanPort, '/studiomesh-glasses-ws?pin=6420&clientId=lg5');
      assert.strictEqual(lanFifth.statusCode, 403, '127A LAN: 5th glasses client must return HTTP 403');
      assert.strictEqual(JSON.parse(lanFifth.bodyText).code, 'BAND_ROSTER_FULL');

      lanHost.sendFrame(0x1, JSON.stringify({
        type: 'GLASSES_HUD_STATE',
        songTitle: 'LAN Studio Session',
        rgba: [1, 2, 3],
        roleFeeds: {
          GUITARIST: { tab: 'B|--8b10--|', scene: 'CLEAN_CHORUS' },
          BASSIST: { chord: 'Fmaj7', pocket: '+0.0 ms' },
          VOCALIST: { lyric: 'Golden brass glow', pitch: 'C5 (0c)' },
          DRUMMER: { tempo: '96 BPM', punch: 'BAR 9 PUNCH' }
        }
      }));
      const lanVoxMsg = await nextJsonMatching(lanG3, (m) => m.type === 'GLASSES_HUD_STATE');
      const lanDrmMsg = await nextJsonMatching(lanG4, (m) => m.type === 'GLASSES_HUD_STATE');
      assert.strictEqual(lanVoxMsg.bandRole, 'VOCALIST');
      assert.strictEqual(lanVoxMsg.lyric, 'Golden brass glow');
      assert.strictEqual(lanVoxMsg.tab, undefined);
      assert.strictEqual(lanVoxMsg.rgba, undefined);
      assert.strictEqual(lanDrmMsg.bandRole, 'DRUMMER');
      assert.strictEqual(lanDrmMsg.punch, 'BAR 9 PUNCH');
      assert.strictEqual(lanDrmMsg.lyric, undefined);

      // Zero POV frame retention in LAN mesh state
      lanG1.sendFrame(0x1, JSON.stringify({ type: 'GLASSES_POV_EVENT', gesture: 'NOD', imageBase64: 'DROP_ME' }));
      await nextJsonMatching(lanHost, (m) => m.type === 'GLASSES_POV_EVENT');
      assert.strictEqual(lanMesh.getState().lastByType.GLASSES_POV_EVENT, undefined,
        '127A LAN: GLASSES_POV_EVENT must never be retained in lastByType');

      lanG1.close();
      lanG2.close();
      lanG3.close();
      lanG4.close();
      lanHost.close();
    } finally {
      lanMesh.close();
      await new Promise((r) => lanSrv.close(r));
    }

    ok('Track 127A: 4-Pair Band Smart-Glasses HUD WS role fan-out (GUITARIST/BASSIST/VOCALIST/DRUMMER), LL_GLASSES_BAND_ROSTER, 403 BAND_ROSTER_FULL, RFC 9110 Host + PIN/HMAC & 0-persistence');
  }

  console.log(`\n[fly-edge-server.test] ALL ${passed} TEST GROUPS PASSED!`);
}

runTests().catch((err) => {
  console.error('[fly-edge-server.test] FAILED:', err);
  process.exit(1);
});
