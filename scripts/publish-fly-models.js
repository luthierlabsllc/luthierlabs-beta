#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Hybrid Neural ONNX Model Publisher (`scripts/publish-fly-models.js`)
 * --------------------------------------------------------------------------------
 * Streams compact Web/PWA & Mobile INT8 ONNX packs (`<= 50 MB` total:
 * `mdx_net_guitar_int8.onnx` ~18 MB, `htdemucs_6s_int8.onnx` ~32 MB, and
 * `models-manifest.json`) to Fly.io `/api/publish/models/v1/<fileName>` with zero
 * full-file RAM buffering, and prints / optionally runs `gh release upload` for
 * heavy Desktop DirectML FP16 packs (`htdemucs_6s_fp16.onnx` ~55 MB,
 * `mel_band_roformer_fp16.onnx` ~180 MB) on GitHub Releases (`models-v1`).
 *
 * Security rule: NEVER logs or prints `publishToken`.
 *
 * CLI flags:
 *   --dry-run                Validate headers, quotas & SHA-256 with zero network mutations
 *   --models-dir <dir>       Local directory containing .onnx model packs
 *   --pack <ID[,ID2]>        Filter to specific pack ID(s) (e.g. MDX_NET_GUITAR_INT8)
 *   --base-url <url>         Override Fly base URL (default from .tigris-local/fly-publish.json)
 *   --github-release         Execute `gh release upload models-v1 ... --clobber` for FP16 packs
 *   --gh-repo <owner/repo>   GitHub repo slug (default luthierlabsllc/luthierlabs-beta)
 *   --gh-tag <tag>           GitHub release tag (default models-v1)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const {
  validateOnnxWireHeader,
  validateNambHdV2WireHeader,
  DEFAULT_MAX_MODEL_PACK_BYTES,
  DEFAULT_MAX_MODELS_TOTAL_BYTES,
  DEFAULT_MAX_NAMB_HD_FILE_BYTES,
  DEFAULT_MAX_NAMB_HD_TOTAL_BYTES
} = require('../fly-server/server');

const BETA_ROOT = path.resolve(__dirname, '..');
const DEFAULT_FLY_CFG_PATH = path.join(BETA_ROOT, '.tigris-local', 'fly-publish.json');
const DEFAULT_BASE_URL = 'https://luthierlabs-suite.fly.dev';
const DEFAULT_GH_REPO = 'luthierlabsllc/luthierlabs-beta';
const DEFAULT_GH_TAG = 'models-v1';
const DEFAULT_NAMB_HD_GH_TAG = 'namb-hd-v2';

const HYBRID_MODEL_PACKS = Object.freeze([
  {
    id: 'MDX_NET_GUITAR_INT8',
    fileName: 'mdx_net_guitar_int8.onnx',
    hosting: 'FLY',
    approxSizeMb: 18.0,
    role: 'Fast Guitar / Guitarless Backing Isolator INT8'
  },
  {
    id: 'HTDEMUCS_6S_INT8',
    fileName: 'htdemucs_6s_int8.onnx',
    hosting: 'FLY',
    approxSizeMb: 32.0,
    role: '7-Stem Hybrid Transformer Demucs INT8 (Web/Mobile)'
  },
  {
    id: 'BASIC_PITCH_INT8',
    fileName: 'basic_pitch_int8.onnx',
    hosting: 'FLY',
    optionalOnFly: true,
    approxSizeMb: 0.6,
    role: 'Polyphonic Note + Onset + Pitch-Bend Contour INT8'
  },
  {
    id: 'TABCNN_FRETNET_INT8',
    fileName: 'tabcnn_fretnet_int8.onnx',
    hosting: 'FLY',
    optionalOnFly: true,
    approxSizeMb: 2.0,
    role: '6x21 Guitar String-Timbre Disambiguator INT8'
  },
  {
    id: 'HTDEMUCS_6S_FP16',
    fileName: 'htdemucs_6s_fp16.onnx',
    hosting: 'GITHUB_RELEASE',
    approxSizeMb: 55.0,
    role: '7-Stem Hybrid Transformer Demucs FP16 (Desktop DirectML Default)'
  },
  {
    id: 'MEL_BAND_ROFORMER_FP16',
    fileName: 'mel_band_roformer_fp16.onnx',
    hosting: 'GITHUB_RELEASE',
    approxSizeMb: 180.0,
    role: 'Studio Ultra Mel-Band RoFormer FP16 (Desktop DirectML)'
  }
]);

function defaultLocalModelsDir() {
  const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), '.luthierlabs');
  const userDir = path.join(appData, 'LuthierLabs', 'models');
  const siblingDist = path.resolve(BETA_ROOT, '..', 'LuthierLab-Architect', 'dist-models');
  if (fs.existsSync(siblingDist)) return siblingDist;
  return userDir;
}

function parseArgs(argv) {
  const args = {
    dryRun: false,
    modelsDir: defaultLocalModelsDir(),
    nambHdDir: '',
    fly: false,
    packs: null,
    baseUrl: '',
    baseUrlExplicit: false,
    githubRelease: false,
    ghRepo: DEFAULT_GH_REPO,
    ghTag: DEFAULT_GH_TAG,
    ghTagExplicit: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--github-release') args.githubRelease = true;
    else if (a === '--fly') args.fly = true;
    else if (a === '--models-dir' && argv[i + 1]) args.modelsDir = path.resolve(argv[++i]);
    else if (a.startsWith('--models-dir=')) args.modelsDir = path.resolve(a.slice('--models-dir='.length));
    else if (a === '--namb-hd-dir' && argv[i + 1]) args.nambHdDir = path.resolve(argv[++i]);
    else if (a.startsWith('--namb-hd-dir=')) args.nambHdDir = path.resolve(a.slice('--namb-hd-dir='.length));
    else if (a === '--pack' && argv[i + 1]) {
      args.packs = new Set(String(argv[++i]).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    } else if (a.startsWith('--pack=')) {
      args.packs = new Set(a.slice('--pack='.length).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean));
    } else if (a === '--base-url' && argv[i + 1]) {
      args.baseUrl = String(argv[++i]).trim();
      args.baseUrlExplicit = true;
    } else if (a.startsWith('--base-url=')) {
      args.baseUrl = a.slice('--base-url='.length).trim();
      args.baseUrlExplicit = true;
    } else if (a === '--gh-repo' && argv[i + 1]) args.ghRepo = String(argv[++i]).trim();
    else if (a.startsWith('--gh-repo=')) args.ghRepo = a.slice('--gh-repo='.length).trim();
    else if (a === '--gh-tag' && argv[i + 1]) {
      args.ghTag = String(argv[++i]).trim();
      args.ghTagExplicit = true;
    } else if (a.startsWith('--gh-tag=')) {
      args.ghTag = a.slice('--gh-tag='.length).trim();
      args.ghTagExplicit = true;
    }
  }
  if (args.nambHdDir && !args.ghTagExplicit) {
    args.ghTag = DEFAULT_NAMB_HD_GH_TAG;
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
  const publishToken = String(fileCfg.publishToken || process.env.LL_FLY_PUBLISH_TOKEN || '').trim();
  return { app, baseUrl, publishToken };
}

function verifyOnnxFileHeaderSync(filePath) {
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < 16) {
    return { valid: false, sizeBytes: st.size || 0, error: 'ONNX file smaller than 16 bytes' };
  }
  const fd = fs.openSync(filePath, 'r');
  const head = Buffer.alloc(16);
  try {
    const readBytes = fs.readSync(fd, head, 0, 16, 0);
    const check = validateOnnxWireHeader(head.subarray(0, readBytes), st.size);
    return { valid: check.valid, sizeBytes: st.size, error: check.error };
  } finally {
    fs.closeSync(fd);
  }
}

function computeFileSha256Streaming(filePath) {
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
        sizeMb: +(sizeBytes / 1048576).toFixed(2),
        sha256,
        sha256Short: sha256.slice(0, 12)
      });
    });
  });
}

function streamPutFlyModelPack(opts) {
  const { baseUrl, fileName, filePath, contentBuffer, sizeBytes, sha256, publishToken } = opts;
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/api/publish/models/v1/${encodeURIComponent(fileName)}`;
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;
  const isJson = fileName.endsWith('.json');

  return new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${publishToken}`,
        'Content-Type': isJson ? 'application/json; charset=utf-8' : 'application/octet-stream',
        'Content-Length': String(sizeBytes),
        'X-Expected-SHA256': sha256,
        'User-Agent': 'LuthierLabs-FlyModelPublisher/1.0'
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

    if (Buffer.isBuffer(contentBuffer)) {
      req.end(contentBuffer);
      return;
    }

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => req.destroy(err));
    rs.pipe(req);
  });
}

function buildGitHubReleaseCommands(ghItems, ghRepo, ghTag) {
  if (!Array.isArray(ghItems) || ghItems.length === 0) return [];
  const repo = ghRepo || DEFAULT_GH_REPO;
  const tag = ghTag || DEFAULT_GH_TAG;
  const quotedFiles = ghItems.map((it) => `"${it.filePath}"`).join(' ');
  return [
    `gh release view ${tag} -R ${repo} *> $null; if ($LASTEXITCODE -ne 0) { gh release create ${tag} -R ${repo} --title "LuthierLabs Neural ONNX Models (${tag})" --notes "Pre-trained FP16 & INT8 ONNX model packs for LuthierLabs Suite" }`,
    `gh release upload ${tag} ${quotedFiles} --clobber -R ${repo}`
  ];
}

function fetchRemoteModelsManifestSafe(baseUrl, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(`${String(baseUrl).replace(/\/+$/, '')}/models/v1/models-manifest.json`);
    } catch (_) {
      resolve(null);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(parsed, { timeout: timeoutMs || 4000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total <= 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        try {
          const obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null);
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function buildDefaultPackManifestMap(baseUrl, ghBaseUrl) {
  const out = {};
  for (const spec of HYBRID_MODEL_PACKS) {
    const isFly = spec.hosting === 'FLY';
    out[spec.id] = {
      id: spec.id,
      fileName: spec.fileName,
      hosting: spec.hosting,
      role: spec.role,
      sizeBytes: Math.round((Number(spec.approxSizeMb) || 0) * 1048576),
      sizeMb: +(Number(spec.approxSizeMb) || 0).toFixed(2),
      sha256: '',
      sourceUrl: isFly ? `${baseUrl}/models/v1/${spec.fileName}` : `${ghBaseUrl}/${spec.fileName}`,
      fallbackUrl: `${ghBaseUrl}/${spec.fileName}`
    };
  }
  return out;
}

function normalizeExistingPacksMap(manifestCandidate) {
  const out = {};
  if (!manifestCandidate || typeof manifestCandidate !== 'object') return out;
  if (manifestCandidate.packs && typeof manifestCandidate.packs === 'object' && !Array.isArray(manifestCandidate.packs)) {
    for (const [k, v] of Object.entries(manifestCandidate.packs)) {
      if (v && typeof v === 'object') out[v.id || k] = Object.assign({}, v);
    }
  } else if (Array.isArray(manifestCandidate.packs)) {
    for (const v of manifestCandidate.packs) {
      if (v && typeof v === 'object' && v.id) out[v.id] = Object.assign({}, v);
    }
  }
  return out;
}

async function publishFlyModels(rawOpts) {
  const opts = Object.assign({
    dryRun: false,
    modelsDir: defaultLocalModelsDir(),
    packs: null,
    baseUrl: '',
    githubRelease: false,
    ghRepo: DEFAULT_GH_REPO,
    ghTag: DEFAULT_GH_TAG,
    cfgPath: DEFAULT_FLY_CFG_PATH,
    silent: false
  }, rawOpts || {});

  const cfg = loadFlyPublishConfig(opts.cfgPath);
  const baseUrl = String(opts.baseUrl || cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const publishToken = String(opts.publishToken !== undefined ? opts.publishToken : cfg.publishToken).trim();
  const ghBaseUrl = `https://github.com/${opts.ghRepo}/releases/download/${opts.ghTag}`;

  if (!opts.dryRun && !publishToken) {
    throw new Error('Missing Fly publishToken (set LL_FLY_PUBLISH_TOKEN or .tigris-local/fly-publish.json)');
  }

  const maxModelPackBytes = Number(opts.maxModelPackBytes) > 0 ? Number(opts.maxModelPackBytes) : DEFAULT_MAX_MODEL_PACK_BYTES;
  const maxModelsTotalBytes = Number(opts.maxModelsTotalBytes) > 0 ? Number(opts.maxModelsTotalBytes) : DEFAULT_MAX_MODELS_TOTAL_BYTES;
  const isFilteredPackSubset = Boolean(opts.packs && opts.packs.size > 0);

  const selectedSpecs = HYBRID_MODEL_PACKS.filter((spec) => {
    if (!isFilteredPackSubset) return true;
    return opts.packs.has(spec.id) || opts.packs.has(spec.fileName.toUpperCase());
  });

  // Load baseline sibling pack metadata when `--pack` filters a subset so sibling entries are preserved
  let baselinePacks = {};
  if (isFilteredPackSubset) {
    baselinePacks = buildDefaultPackManifestMap(baseUrl, ghBaseUrl);
  }
  const localManifestPath = path.join(opts.modelsDir, 'models-manifest.json');
  if (fs.existsSync(localManifestPath)) {
    try {
      const localObj = JSON.parse(fs.readFileSync(localManifestPath, 'utf8'));
      Object.assign(baselinePacks, normalizeExistingPacksMap(localObj));
    } catch (_) {}
  }
  if (opts.existingManifest && typeof opts.existingManifest === 'object') {
    Object.assign(baselinePacks, normalizeExistingPacksMap(opts.existingManifest));
  } else if (!opts.dryRun && isFilteredPackSubset) {
    const remoteManifest = await fetchRemoteModelsManifestSafe(baseUrl, 4000);
    if (remoteManifest) {
      Object.assign(baselinePacks, normalizeExistingPacksMap(remoteManifest));
    }
  }

  const flyUploads = [];
  const ghUploads = [];
  const spilledPacks = [];
  const missingPacks = [];
  const inspectedSpecs = [];

  for (const spec of selectedSpecs) {
    const fp = path.join(opts.modelsDir, spec.fileName);
    if (!fs.existsSync(fp)) {
      missingPacks.push(spec.id);
      continue;
    }
    const hdr = verifyOnnxFileHeaderSync(fp);
    if (!hdr.valid) {
      throw new Error(`Invalid ONNX header in ${fp}: ${hdr.error}`);
    }
    const digest = await computeFileSha256Streaming(fp);
    inspectedSpecs.push({ spec, fp, digest });
  }

  // Reserve quota from non-selected existing Fly packs when running `--pack <ID>` subset updates
  const selectedIdSet = new Set(inspectedSpecs.map((x) => x.spec.id));
  let totalFlyOnnxBytes = 0;
  if (isFilteredPackSubset) {
    for (const [pid, prev] of Object.entries(baselinePacks)) {
      if (selectedIdSet.has(pid)) continue;
      if (prev && prev.hosting === 'FLY' && prev.sha256 && Number(prev.sizeBytes) > 0) {
        totalFlyOnnxBytes += Number(prev.sizeBytes);
      }
    }
  }

  // Prioritize mandatory `!optionalOnFly` Fly INT8 packs first, then spill `optionalOnFly` overflow to GitHub Releases
  const orderedInspected = inspectedSpecs.slice().sort((a, b) => {
    const aOpt = a.spec.optionalOnFly ? 1 : 0;
    const bOpt = b.spec.optionalOnFly ? 1 : 0;
    return aOpt - bOpt;
  });

  const placementById = new Map();
  for (const item of orderedInspected) {
    const { spec, fp, digest } = item;
    if (spec.hosting === 'FLY') {
      const exceedsPackCap = digest.sizeBytes > maxModelPackBytes;
      const exceedsTotalQuota = (totalFlyOnnxBytes + digest.sizeBytes) > maxModelsTotalBytes;
      if (exceedsPackCap || exceedsTotalQuota) {
        if (spec.optionalOnFly) {
          spilledPacks.push(spec.id);
          placementById.set(spec.id, {
            id: spec.id,
            fileName: spec.fileName,
            filePath: fp,
            hosting: 'GITHUB_RELEASE',
            spilledFromFly: true,
            role: spec.role,
            sizeBytes: digest.sizeBytes,
            sizeMb: digest.sizeMb,
            sha256: digest.sha256,
            sha256Short: digest.sha256Short,
            sourceUrl: `${ghBaseUrl}/${spec.fileName}`,
            fallbackUrl: `${ghBaseUrl}/${spec.fileName}`
          });
          continue;
        }
        if (exceedsPackCap) {
          throw new Error(`${spec.fileName} (${digest.sizeMb} MB) exceeds ${(maxModelPackBytes / 1048576).toFixed(0)} MB Fly per-pack guard`);
        }
        throw new Error(`Selected Fly ONNX packs (${((totalFlyOnnxBytes + digest.sizeBytes) / 1048576).toFixed(2)} MB) exceed ${(maxModelsTotalBytes / 1048576).toFixed(0)} MB Fly /models/v1/ quota`);
      }
      totalFlyOnnxBytes += digest.sizeBytes;
      placementById.set(spec.id, {
        id: spec.id,
        fileName: spec.fileName,
        filePath: fp,
        hosting: 'FLY',
        role: spec.role,
        sizeBytes: digest.sizeBytes,
        sizeMb: digest.sizeMb,
        sha256: digest.sha256,
        sha256Short: digest.sha256Short,
        sourceUrl: `${baseUrl}/models/v1/${spec.fileName}`,
        fallbackUrl: `${ghBaseUrl}/${spec.fileName}`
      });
    } else {
      placementById.set(spec.id, {
        id: spec.id,
        fileName: spec.fileName,
        filePath: fp,
        hosting: spec.hosting,
        role: spec.role,
        sizeBytes: digest.sizeBytes,
        sizeMb: digest.sizeMb,
        sha256: digest.sha256,
        sha256Short: digest.sha256Short,
        sourceUrl: `${ghBaseUrl}/${spec.fileName}`,
        fallbackUrl: ''
      });
    }
  }

  for (const item of inspectedSpecs) {
    const entry = placementById.get(item.spec.id);
    if (!entry) continue;
    if (entry.hosting === 'FLY') flyUploads.push(entry);
    else ghUploads.push(entry);
  }

  const mergedPacks = Object.assign({}, baselinePacks);
  for (const item of flyUploads.concat(ghUploads)) {
    mergedPacks[item.id] = {
      id: item.id,
      fileName: item.fileName,
      hosting: item.hosting,
      role: item.role,
      sizeBytes: item.sizeBytes,
      sizeMb: item.sizeMb,
      sha256: item.sha256,
      sourceUrl: item.sourceUrl,
      fallbackUrl: item.fallbackUrl
    };
  }

  const manifestObj = {
    schema: 'luthierlabs-models-manifest/v1',
    updatedAt: new Date().toISOString(),
    flyBaseUrl: `${baseUrl}/models/v1`,
    githubReleaseUrl: ghBaseUrl,
    totalFlyOnnxBytes,
    packs: mergedPacks
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  const manifestSha = crypto.createHash('sha256').update(manifestBuf).digest('hex');

  const ghCommands = buildGitHubReleaseCommands(ghUploads, opts.ghRepo, opts.ghTag);

  if (!opts.silent) {
    console.log(`[publish-fly-models] Mode: ${opts.dryRun ? 'DRY-RUN' : 'LIVE'} | Models Dir: ${opts.modelsDir}`);
    console.log(`[publish-fly-models] Fly Target: ${baseUrl}/models/v1/ (${flyUploads.length} pack(s), ${(totalFlyOnnxBytes / 1048576).toFixed(2)} / 50.00 MB)`);
    for (const f of flyUploads) {
      console.log(`  [FLY] ${f.id} -> ${f.fileName} (${f.sizeMb} MB, sha256=${f.sha256Short})`);
    }
    for (const g of ghUploads) {
      console.log(`  [GH]  ${g.id} -> ${g.fileName} (${g.sizeMb} MB, sha256=${g.sha256Short})`);
    }
    if (ghCommands.length > 0) {
      console.log('[publish-fly-models] Desktop FP16 GitHub Releases helper commands:');
      for (const cmd of ghCommands) console.log('  ' + cmd);
    }
  }

  const uploadedFly = [];
  const uploadedGh = [];

  if (!opts.dryRun) {
    for (const f of flyUploads) {
      const upRes = await streamPutFlyModelPack({
        baseUrl,
        fileName: f.fileName,
        filePath: f.filePath,
        sizeBytes: f.sizeBytes,
        sha256: f.sha256,
        publishToken
      });
      uploadedFly.push(upRes);
    }

    if (flyUploads.length > 0 || ghUploads.length > 0) {
      await streamPutFlyModelPack({
        baseUrl,
        fileName: 'models-manifest.json',
        contentBuffer: manifestBuf,
        sizeBytes: manifestBuf.length,
        sha256: manifestSha,
        publishToken
      });
    }

    if (opts.githubRelease && ghUploads.length > 0) {
      const viewRes = spawnSync('gh', ['release', 'view', opts.ghTag, '-R', opts.ghRepo], { stdio: 'ignore' });
      if (viewRes.status !== 0) {
        const createRes = spawnSync('gh', [
          'release', 'create', opts.ghTag,
          '-R', opts.ghRepo,
          '--title', `LuthierLabs Neural ONNX Models (${opts.ghTag})`,
          '--notes', 'Pre-trained FP16 & INT8 ONNX model packs for LuthierLabs Suite'
        ], { encoding: 'utf8' });
        if (createRes.status !== 0) {
          throw new Error(`gh release create failed: ${createRes.stderr || createRes.stdout}`);
        }
      }
      const uploadArgs = ['release', 'upload', opts.ghTag]
        .concat(ghUploads.map((g) => g.filePath))
        .concat(['--clobber', '-R', opts.ghRepo]);
      const upGh = spawnSync('gh', uploadArgs, { encoding: 'utf8' });
      if (upGh.status !== 0) {
        throw new Error(`gh release upload failed: ${upGh.stderr || upGh.stdout}`);
      }
      for (const g of ghUploads) uploadedGh.push(g.fileName);
    }
  }

  return {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    baseUrl,
    totalFlyOnnxBytes,
    flyPacks: flyUploads,
    ghPacks: ghUploads,
    spilledPacks,
    missingPacks,
    ghCommands,
    manifest: manifestObj,
    uploadedFly,
    uploadedGh
  };
}

const NAMB_CRC32_TABLE = (function buildNambCrcTable() {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function verifyNambHdV2FileStreaming(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const head = Buffer.alloc(32);
    let headFilled = 0;
    let crc = 0xFFFFFFFF;
    let sizeBytes = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      const base = sizeBytes;
      sizeBytes += chunk.length;
      if (headFilled < 32) {
        const toCopy = Math.min(32 - headFilled, chunk.length);
        chunk.copy(head, headFilled, 0, toCopy);
        headFilled += toCopy;
      }
      for (let i = 0; i < chunk.length; i++) {
        const absIdx = base + i;
        const b = (absIdx >= 24 && absIdx < 28) ? 0 : chunk[i];
        crc = NAMB_CRC32_TABLE[(crc ^ b) & 0xFF] ^ (crc >>> 8);
      }
      hash.update(chunk);
    });
    rs.on('error', reject);
    rs.on('end', () => {
      const computedCrc = (crc ^ 0xFFFFFFFF) >>> 0;
      const check = validateNambHdV2WireHeader(head.subarray(0, headFilled), sizeBytes, computedCrc);
      const sha256 = hash.digest('hex');
      resolve({
        valid: check.valid,
        error: check.error,
        crc32: computedCrc,
        crc32Hex: ('00000000' + computedCrc.toString(16)).slice(-8),
        sizeBytes,
        sizeMb: +(sizeBytes / 1048576).toFixed(3),
        sha256,
        sha256Short: sha256.slice(0, 12)
      });
    });
  });
}

function streamPutFlyNambHdAsset(opts) {
  const { baseUrl, fileName, filePath, contentBuffer, sizeBytes, sha256, publishToken } = opts;
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/api/publish/models/namb-hd-v2/${encodeURIComponent(fileName)}`;
  const parsed = new URL(endpoint);
  const transport = parsed.protocol === 'https:' ? https : http;
  const isJson = fileName.endsWith('.json');
  const isSha = fileName.endsWith('.sha256');
  const contentType = isJson
    ? 'application/json; charset=utf-8'
    : (isSha ? 'text/plain; charset=utf-8' : 'application/octet-stream');

  return new Promise((resolve, reject) => {
    const req = transport.request(parsed, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${publishToken}`,
        'Content-Type': contentType,
        'Content-Length': String(sizeBytes),
        'X-Expected-SHA256': sha256,
        'User-Agent': 'LuthierLabs-FlyModelPublisher/1.0'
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

    if (Buffer.isBuffer(contentBuffer)) {
      req.end(contentBuffer);
      return;
    }

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => req.destroy(err));
    rs.pipe(req);
  });
}

function buildNambHdGitHubReleaseCommands(filePaths, ghRepo, ghTag) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return [];
  const repo = ghRepo || DEFAULT_GH_REPO;
  const tag = ghTag || DEFAULT_NAMB_HD_GH_TAG;
  const quotedFiles = filePaths.map((fp) => `"${fp}"`).join(' ');
  return [
    `gh release view ${tag} -R ${repo} *> $null; if ($LASTEXITCODE -ne 0) { gh release create ${tag} -R ${repo} --title "ToneForge Ultra 96kHz C=24 .NAMB-HD v2 Models (${tag})" --notes "24 GPU-trained 96 kHz C=24 FP16 .NAMB-HD v2 liquid-conditioned amp models for ToneForge Ultra" }`,
    `gh release upload ${tag} ${quotedFiles} --clobber -R ${repo}`
  ];
}

async function publishNambHdV2Models(rawOpts) {
  const opts = Object.assign({
    dryRun: false,
    nambHdDir: '',
    fly: false,
    baseUrl: '',
    baseUrlExplicit: false,
    githubRelease: false,
    ghRepo: DEFAULT_GH_REPO,
    ghTag: DEFAULT_NAMB_HD_GH_TAG,
    cfgPath: DEFAULT_FLY_CFG_PATH,
    silent: false
  }, rawOpts || {});

  const nambDir = path.resolve(opts.nambHdDir || '');
  if (!opts.nambHdDir || !fs.existsSync(nambDir) || !fs.statSync(nambDir).isDirectory()) {
    throw new Error(`NAMB-HD v2 directory not found: ${nambDir || '(empty)'}`);
  }

  const cfg = loadFlyPublishConfig(opts.cfgPath);
  const baseUrl = String(opts.baseUrl || cfg.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const publishToken = String(opts.publishToken !== undefined ? opts.publishToken : cfg.publishToken).trim();
  const shouldPutFly = !opts.dryRun && (Boolean(opts.fly) || Boolean(opts.baseUrlExplicit) || !opts.githubRelease);
  const ghBaseUrl = `https://github.com/${opts.ghRepo}/releases/download/${opts.ghTag}`;

  if (shouldPutFly && !publishToken) {
    throw new Error('Missing Fly publishToken (set LL_FLY_PUBLISH_TOKEN or .tigris-local/fly-publish.json)');
  }

  const maxNambHdFileBytes = Number(opts.maxNambHdFileBytes) > 0 ? Number(opts.maxNambHdFileBytes) : DEFAULT_MAX_NAMB_HD_FILE_BYTES;
  const maxNambHdTotalBytes = Number(opts.maxNambHdTotalBytes) > 0 ? Number(opts.maxNambHdTotalBytes) : DEFAULT_MAX_NAMB_HD_TOTAL_BYTES;

  const entries = fs.readdirSync(nambDir).sort();
  const namb2Files = entries.filter((f) => f.toLowerCase().endsWith('.namb2'));
  if (namb2Files.length === 0) {
    throw new Error(`No .namb2 model files found in ${nambDir}`);
  }

  const verifiedModels = [];
  let totalNambHdBytes = 0;
  for (const fileName of namb2Files) {
    const fp = path.join(nambDir, fileName);
    const info = await verifyNambHdV2FileStreaming(fp);
    if (!info.valid) {
      throw new Error(`Invalid .namb2 binary ${fileName}: ${info.error}`);
    }
    if (info.sizeBytes > maxNambHdFileBytes) {
      throw new Error(`${fileName} (${info.sizeMb} MB) exceeds ${(maxNambHdFileBytes / 1048576).toFixed(2)} MB per-file limit`);
    }
    totalNambHdBytes += info.sizeBytes;
    if (totalNambHdBytes > maxNambHdTotalBytes) {
      throw new Error(`Total .namb2 pack size (${(totalNambHdBytes / 1048576).toFixed(2)} MB) exceeds ${(maxNambHdTotalBytes / 1048576).toFixed(2)} MB /models/namb-hd-v2/ sub-quota`);
    }
    verifiedModels.push({
      fileName,
      filePath: fp,
      sizeBytes: info.sizeBytes,
      sizeMb: info.sizeMb,
      sha256: info.sha256,
      sha256Short: info.sha256Short,
      crc32Hex: info.crc32Hex,
      flyUrl: `${baseUrl}/models/namb-hd-v2/${fileName}`,
      githubUrl: `${ghBaseUrl}/${fileName}`
    });
  }

  const manifestFileName = 'namb-hd-v2-manifest.json';
  const localManifestPath = path.join(nambDir, manifestFileName);
  let manifestBuf;
  let manifestObj;
  if (fs.existsSync(localManifestPath)) {
    const rawManifestText = fs.readFileSync(localManifestPath, 'utf8');
    manifestObj = JSON.parse(rawManifestText);
    if (!manifestObj || typeof manifestObj !== 'object' || Array.isArray(manifestObj)) {
      throw new Error(`Malformed ${manifestFileName} in ${nambDir}`);
    }
    manifestBuf = Buffer.from(rawManifestText, 'utf8');
  } else {
    manifestObj = {
      schema: 'luthierlabs-namb-hd-v2-manifest/v1',
      updatedAt: new Date().toISOString(),
      flyBaseUrl: `${baseUrl}/models/namb-hd-v2`,
      githubReleaseUrl: ghBaseUrl,
      totalBytes: totalNambHdBytes,
      modelCount: verifiedModels.length,
      models: verifiedModels.map((m) => ({
        fileName: m.fileName,
        sizeBytes: m.sizeBytes,
        sha256: m.sha256,
        crc32: m.crc32Hex,
        flyUrl: m.flyUrl,
        githubUrl: m.githubUrl
      }))
    };
    manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8');
  }
  const manifestSha = crypto.createHash('sha256').update(manifestBuf).digest('hex');

  const extraShaFiles = entries
    .filter((f) => f.toLowerCase().endsWith('.sha256'))
    .map((fileName) => ({ fileName, filePath: path.join(nambDir, fileName) }));

  const ghUploadPaths = verifiedModels.map((m) => m.filePath);
  if (fs.existsSync(localManifestPath)) {
    ghUploadPaths.push(localManifestPath);
  }
  for (const s of extraShaFiles) ghUploadPaths.push(s.filePath);
  const ghCommands = buildNambHdGitHubReleaseCommands(ghUploadPaths, opts.ghRepo, opts.ghTag);

  if (!opts.silent) {
    console.log(`[publish-fly-models] Mode: ${opts.dryRun ? 'DRY-RUN' : 'LIVE'} | NAMB-HD v2 Dir: ${nambDir}`);
    console.log(`[publish-fly-models] Verified ${verifiedModels.length} .namb2 model(s), ${(totalNambHdBytes / 1048576).toFixed(2)} / ${(maxNambHdTotalBytes / 1048576).toFixed(2)} MB sub-quota`);
    for (const m of verifiedModels) {
      console.log(`  [NAMB2] ${m.fileName} (${m.sizeMb} MB, crc32=${m.crc32Hex}, sha256=${m.sha256Short})`);
    }
    if (ghCommands.length > 0 && (opts.dryRun || opts.githubRelease)) {
      console.log('[publish-fly-models] GitHub Releases helper commands:');
      for (const cmd of ghCommands) console.log('  ' + cmd);
    }
  }

  const uploadedFly = [];
  const uploadedGh = [];

  if (shouldPutFly) {
    for (const m of verifiedModels) {
      const upRes = await streamPutFlyNambHdAsset({
        baseUrl,
        fileName: m.fileName,
        filePath: m.filePath,
        sizeBytes: m.sizeBytes,
        sha256: m.sha256,
        publishToken
      });
      uploadedFly.push(upRes);
    }
    const manRes = await streamPutFlyNambHdAsset({
      baseUrl,
      fileName: manifestFileName,
      contentBuffer: manifestBuf,
      sizeBytes: manifestBuf.length,
      sha256: manifestSha,
      publishToken
    });
    uploadedFly.push(manRes);
    for (const s of extraShaFiles) {
      const dig = await computeFileSha256Streaming(s.filePath);
      const sRes = await streamPutFlyNambHdAsset({
        baseUrl,
        fileName: s.fileName,
        filePath: s.filePath,
        sizeBytes: dig.sizeBytes,
        sha256: dig.sha256,
        publishToken
      });
      uploadedFly.push(sRes);
    }
  }

  if (!opts.dryRun && opts.githubRelease) {
    let tempManifestPath = '';
    const filesToUpload = ghUploadPaths.slice();
    if (!fs.existsSync(localManifestPath)) {
      tempManifestPath = path.join(os.tmpdir(), `ll-namb-hd-v2-manifest-${process.pid}-${Date.now()}.json`);
      fs.writeFileSync(tempManifestPath, manifestBuf);
      // Rename to exact manifestFileName inside an isolated temp dir so gh release upload uses the exact asset name
      const tmpDir = path.join(os.tmpdir(), `ll-namb-hd-v2-rel-${process.pid}-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });
      const namedPath = path.join(tmpDir, manifestFileName);
      fs.renameSync(tempManifestPath, namedPath);
      tempManifestPath = tmpDir;
      filesToUpload.push(namedPath);
    }
    try {
      const viewRes = spawnSync('gh', ['release', 'view', opts.ghTag, '-R', opts.ghRepo], { stdio: 'ignore' });
      if (viewRes.status !== 0) {
        const createRes = spawnSync('gh', [
          'release', 'create', opts.ghTag,
          '-R', opts.ghRepo,
          '--title', `ToneForge Ultra 96kHz C=24 .NAMB-HD v2 Models (${opts.ghTag})`,
          '--notes', '24 GPU-trained 96 kHz C=24 FP16 .NAMB-HD v2 liquid-conditioned amp models for ToneForge Ultra'
        ], { encoding: 'utf8' });
        if (createRes.status !== 0) {
          throw new Error(`gh release create failed: ${createRes.stderr || createRes.stdout}`);
        }
      }
      const uploadArgs = ['release', 'upload', opts.ghTag]
        .concat(filesToUpload)
        .concat(['--clobber', '-R', opts.ghRepo]);
      const upGh = spawnSync('gh', uploadArgs, { encoding: 'utf8' });
      if (upGh.status !== 0) {
        throw new Error(`gh release upload failed: ${upGh.stderr || upGh.stdout}`);
      }
      for (const fp of filesToUpload) uploadedGh.push(path.basename(fp));
    } finally {
      if (tempManifestPath) {
        try { fs.rmSync(tempManifestPath, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }

  return {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    mode: 'NAMB_HD_V2',
    baseUrl,
    nambHdDir: nambDir,
    totalNambHdBytes,
    models: verifiedModels,
    manifest: manifestObj,
    manifestSha256: manifestSha,
    ghCommands,
    uploadedFly,
    uploadedGh
  };
}

if (require.main === module) {
  const cliArgs = parseArgs(process.argv.slice(2));
  const runner = cliArgs.nambHdDir ? publishNambHdV2Models(cliArgs) : publishFlyModels(cliArgs);
  runner.catch((err) => {
    const cfg = loadFlyPublishConfig();
    console.error('[publish-fly-models] ERROR:', redactSecrets(err && err.message ? err.message : String(err), [cfg.publishToken]));
    process.exit(1);
  });
}

module.exports = {
  HYBRID_MODEL_PACKS,
  parseArgs,
  redactSecrets,
  loadFlyPublishConfig,
  verifyOnnxFileHeaderSync,
  verifyNambHdV2FileStreaming,
  computeFileSha256Streaming,
  streamPutFlyModelPack,
  streamPutFlyNambHdAsset,
  buildGitHubReleaseCommands,
  buildNambHdGitHubReleaseCommands,
  publishFlyModels,
  publishNambHdV2Models
};
