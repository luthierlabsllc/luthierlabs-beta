#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Fly.io Static Web Bundle Stager (`scripts/stage-fly-bundle.js`)
 * ---------------------------------------------------------------------------
 * Assembles `.fly-stage/public/` for `Dockerfile` (`COPY .fly-stage/public ./public`):
 *  - Beta Hub root (`index.html`, `manifest.json`, `PRIVACY_POLICY.md`, `assets/*`)
 *  - 6 Offline Suite PWAs:
 *      /guitarforge/      <- ../LuthierLab-Architect/www (incl. quartet-hub.html)
 *      /toneforge/        <- ../ToneForge-Studio/www
 *      /fretforge/        <- ../GuitarTutor-Coach/www
 *      /precision-strobe/ <- ../PrecisionStrobe-Tuner/www
 *      /studio/           <- ../LLabsSTUDIO/www
 *      /luthiereq/        <- ../LuthierEQ/www
 *    (/earforge/ is retired -> /fretforge/#eargym; /soundforge-eq/ is retired -> 301 /luthiereq/)
 */

const fs = require('fs');
const path = require('path');

const BETA_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PROJECTS_DIR = path.resolve(BETA_ROOT, '..');
const DEFAULT_OUT_DIR = path.join(BETA_ROOT, '.fly-stage', 'public');

const APP_BUNDLES = Object.freeze([
  { slug: 'guitarforge',      repoDir: 'LuthierLab-Architect',  requireFiles: ['index.html', 'quartet-hub.html'] },
  { slug: 'toneforge',        repoDir: 'ToneForge-Studio',      requireFiles: ['index.html'] },
  { slug: 'fretforge',        repoDir: 'GuitarTutor-Coach',     requireFiles: ['index.html'] },
  { slug: 'precision-strobe', repoDir: 'PrecisionStrobe-Tuner', requireFiles: ['index.html'] },
  { slug: 'studio',           repoDir: 'LLabsSTUDIO',           requireFiles: ['index.html'] },
  { slug: 'luthiereq',        repoDir: 'LuthierEQ',             requireFiles: ['index.html'] }
]);

const SKIP_NAMES = new Set([
  '.git',
  '.tigris-local',
  'node_modules',
  '.DS_Store',
  'Thumbs.db'
]);

const SKIP_EXTS = new Set([
  '.apk',
  '.aab',
  '.exe',
  '.jks',
  '.keystore'
]);

function shouldSkipEntry(entryName) {
  if (SKIP_NAMES.has(entryName)) return true;
  if (/^\.env(\.|$)/i.test(entryName)) return true;
  const ext = path.extname(entryName).toLowerCase();
  return SKIP_EXTS.has(ext);
}

function copyDirFiltered(srcDir, destDir, statsAcc) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (shouldSkipEntry(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, statsAcc);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      const st = fs.statSync(destPath);
      statsAcc.files += 1;
      statsAcc.bytes += st.size;
    }
  }
}

function copySingleFile(srcPath, destPath, statsAcc) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
  const st = fs.statSync(destPath);
  statsAcc.files += 1;
  statsAcc.bytes += st.size;
}

function stageFlyBundle(opts) {
  const o = opts || {};
  const betaRoot = path.resolve(o.betaRoot || BETA_ROOT);
  const projectsDir = path.resolve(o.projectsDir || DEFAULT_PROJECTS_DIR);
  const outDir = path.resolve(o.outDir || path.join(betaRoot, '.fly-stage', 'public'));
  const quiet = Boolean(o.quiet);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const totalStats = { files: 0, bytes: 0 };

  // 1. Beta Hub root files
  const rootIndex = path.join(betaRoot, 'index.html');
  const rootManifest = path.join(betaRoot, 'manifest.json');
  if (!fs.existsSync(rootIndex)) {
    throw new Error(`Missing Beta Hub index.html at ${rootIndex}`);
  }
  if (!fs.existsSync(rootManifest)) {
    throw new Error(`Missing Beta Hub manifest.json at ${rootManifest}`);
  }
  copySingleFile(rootIndex, path.join(outDir, 'index.html'), totalStats);
  copySingleFile(rootManifest, path.join(outDir, 'manifest.json'), totalStats);

  const privacyCandidates = [
    path.join(betaRoot, 'PRIVACY_POLICY.md'),
    path.join(projectsDir, 'LuthierLab-Architect', 'www', 'PRIVACY_POLICY.md')
  ];
  for (const candidate of privacyCandidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      copySingleFile(candidate, path.join(outDir, 'PRIVACY_POLICY.md'), totalStats);
      break;
    }
  }

  const betaAssetsDir = path.join(betaRoot, 'assets');
  if (fs.existsSync(betaAssetsDir) && fs.statSync(betaAssetsDir).isDirectory()) {
    copyDirFiltered(betaAssetsDir, path.join(outDir, 'assets'), totalStats);
  }

  // 2. Stage all 6 sibling apps' www/ directories
  const appSummaries = [];
  for (const app of APP_BUNDLES) {
    const srcWww = path.join(projectsDir, app.repoDir, 'www');
    if (!fs.existsSync(srcWww) || !fs.statSync(srcWww).isDirectory()) {
      throw new Error(`Missing sibling www/ directory for ${app.slug}: ${srcWww}`);
    }
    const destAppDir = path.join(outDir, app.slug);
    const appStats = { files: 0, bytes: 0 };
    copyDirFiltered(srcWww, destAppDir, appStats);

    for (const reqFile of app.requireFiles) {
      const checkPath = path.join(destAppDir, reqFile);
      if (!fs.existsSync(checkPath)) {
        throw new Error(`Staged bundle ${app.slug} is missing required file ${reqFile} (${checkPath})`);
      }
    }

    totalStats.files += appStats.files;
    totalStats.bytes += appStats.bytes;
    appSummaries.push({
      slug: app.slug,
      repoDir: app.repoDir,
      files: appStats.files,
      sizeMb: (appStats.bytes / 1048576).toFixed(2)
    });
  }

  const totalMb = (totalStats.bytes / 1048576).toFixed(2);
  if (!quiet) {
    console.log(`[stage-fly-bundle] Staged ${totalStats.files} files (${totalMb} MB) -> ${outDir}`);
    for (const s of appSummaries) {
      console.log(`  - /${s.slug}/ (${s.repoDir}/www): ${s.files} files · ${s.sizeMb} MB`);
    }
  }

  return {
    ok: true,
    outDir,
    totalFiles: totalStats.files,
    totalBytes: totalStats.bytes,
    totalMb,
    apps: appSummaries
  };
}

if (require.main === module) {
  try {
    stageFlyBundle();
  } catch (err) {
    console.error('[stage-fly-bundle] FAILED:', err && err.message ? err.message : err);
    process.exit(1);
  }
}

module.exports = {
  APP_BUNDLES,
  DEFAULT_OUT_DIR,
  stageFlyBundle
};
