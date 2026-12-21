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
const { refreshIndexHtml } = require('../scripts/sync-manifest');
const { stageFlyBundle } = require('../scripts/stage-fly-bundle');
const {
  buildFlyNativeManifest,
  buildAwsSigV4Headers,
  redactSecrets,
  publishFlyWave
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

  console.log(`\n[fly-edge-server.test] ALL ${passed} TEST GROUPS PASSED!`);
}

runTests().catch((err) => {
  console.error('[fly-edge-server.test] FAILED:', err);
  process.exit(1);
});
