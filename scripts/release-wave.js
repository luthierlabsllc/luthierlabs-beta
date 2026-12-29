#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs 5-App Suite — 1-Command Release Wave Publisher (`scripts/release-wave.js`)
 *
 * Defaults to 100% LOCAL BUILD + FLY.IO EDGE MODE (`opts.local = true`, 0.0 GitHub Actions billable minutes):
 *   1. Verifies clean git working trees (`main`, `behind=0`) across targeted Suite repos and detects
 *      unpushed commits, pushed-but-unbuilt commits newer than the last published build, or bumped `sw.js`.
 *   2. Auto-bumps `sw.js` `CACHE_NAME` (and GuitarForge HTML `?v=` / Desktop `preload.js` `shellSeq`) +
 *      syncs `www/` mirrors cleanly on `main` whenever a queued app still shares the published `swBuild`.
 *   3. Invokes `LuthierLab-Architect/scripts/build-suite-local.js` locally BEFORE pushing
 *      (signing APKs with the unified upload keystore, compiling VST3/CLAP plugins `.ZIP`,
 *      and packaging the 5-App Windows NSIS `.EXE` installer).
 *   4. Pushes `origin main` in dependency order (4 sibling apps first, `LuthierLab-Architect` last;
 *      NEVER `v*` git tags, and 0 GitHub Actions triggered since workflows are `workflow_dispatch`-only).
 *   5. Uploads (`gh release upload --clobber`) staged `.APK`s to private `beta-1.1.0` & public `v1.1.0`,
 *      plus `ToneForgeStudio-Plugins-Windows.zip` and `LuthierLabs-Studio-Setup-v1.1.0-x64.exe` (unless `--skip-github-upload`).
 *   6. Runs `scripts/sync-manifest.js` (with specific curated/git notes), graduates published apps out of
 *      `upcoming-details.json`, runs `scripts/sync-upcoming.js`, and commits + pushes `LuthierLabs-Beta` `main`.
 *   7. Invokes `scripts/publish-fly-wave.js` to deploy all 5 static PWAs, stream the built `.APK`/`.EXE`/`.ZIP`
 *      binaries to the persistent Fly `ll_releases` volume, and publish Fly-native `manifest.json` to
 *      `https://luthierlabs-suite.fly.dev` (unless `--skip-fly`).
 *
 * Remote GitHub Actions polling is ONLY used if `--allow-github-actions` is explicitly passed.
 *
 * Usage:
 *   node scripts/release-wave.js --dry-run
 *   node scripts/release-wave.js
 *   node scripts/release-wave.js --skip-desktop
 *   node scripts/release-wave.js --skip-fly
 *   node scripts/release-wave.js --only LLABS_STUDIO,PRECISION_STROBE
 *
 * Suite (5 apps): LLabsSTUDIO (flagship DAW), Precision Strobe, FretForge (incl. the Ear Gym that
 * replaced the retired standalone EarForge app), ToneForge, GuitarForge. LLabsSTUDIO's src/ mirrors
 * ToneForge-Studio/src (run LuthierLab-Architect/scripts/sync-studio-from-toneforge.js before a wave).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BETA_ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.resolve(BETA_ROOT, '..');
const LOCAL_BUILDER_SCRIPT = path.join(PROJECTS_DIR, 'LuthierLab-Architect', 'scripts', 'build-suite-local.js');
const ELECTRON_VERIFY_SCRIPT = path.join(PROJECTS_DIR, 'LuthierLab-Architect', 'scripts', 'verify-electron-live.js');
const PLAY_PUBLISHER_SCRIPT = path.join(PROJECTS_DIR, 'LuthierLab-Architect', 'scripts', 'publish-google-play.js');
const PlayPublisher = require(PLAY_PUBLISHER_SCRIPT);
const MANIFEST_PATH = path.join(BETA_ROOT, 'manifest.json');
const DETAILS_PATH = path.join(BETA_ROOT, 'upcoming-details.json');
const PUBLIC_BETA_REPO = 'luthierlabsllc/luthierlabs-beta';
const PUBLIC_BETA_TAG = 'v1.1.0';
const PRIVATE_BETA_TAG = 'beta-1.1.0';

// Ordered intentionally: 4 sibling pillars push FIRST; LuthierLab-Architect pushes LAST.
const SUITE_WAVE_ORDER = [
  {
    appId: 'LLABS_STUDIO',
    dir: 'LLabsSTUDIO',
    ghRepo: 'luthierlabsllc/llabs-studio',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'LLabsSTUDIO-Android-APK',
    apkFileName: 'LLabsSTUDIO-v1.1.0.apk'
  },
  {
    appId: 'PRECISION_STROBE',
    dir: 'PrecisionStrobe-Tuner',
    ghRepo: 'luthierlabsllc/precision-strobe-tuner',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'Precision-Strobe-Tuner-Android-APK',
    apkFileName: 'PrecisionStrobe-Tuner-v1.1.0.apk'
  },
  {
    appId: 'FRETFORGE',
    dir: 'GuitarTutor-Coach',
    ghRepo: 'luthierlabsllc/guitar-tutor-coach',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'FretForge-Guitar-Coach-APK',
    apkFileName: 'FretForge-GuitarCoach-v1.1.0.apk'
  },
  {
    appId: 'TONEFORGE',
    dir: 'ToneForge-Studio',
    ghRepo: 'luthierlabsllc/toneforge-studio',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'ToneForge-Neural-Studio-APK',
    apkFileName: 'ToneForge-NeuralStudio-v1.1.0.apk',
    pluginWorkflow: 'build-vst-clap.yml',
    pluginArtifacts: [
      { artifact: 'ToneForgeStudio-Plugins-Windows', zipName: 'ToneForgeStudio-Plugins-Windows.zip' },
      { artifact: 'ToneForgeStudio-Plugins-macOS', zipName: 'ToneForgeStudio-Plugins-macOS.zip' },
      { artifact: 'ToneForgeStudio-Plugins-Linux', zipName: 'ToneForgeStudio-Plugins-Linux.zip' }
    ]
  },
  {
    appId: 'GUITARFORGE',
    dir: 'LuthierLab-Architect',
    ghRepo: 'luthierlabsllc/guitar-wiring-visualizer',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'LuthierLab-Guitar-Wiring-Architect-APK',
    apkFileName: 'GuitarForge-ToneStudio-v1.1.0.apk',
    desktopWorkflow: 'build-desktop.yml',
    desktopArtifact: 'LuthierLabs-Studio-Windows-Installer',
    desktopExeName: 'LuthierLabs-Studio-Setup-v1.1.0-x64.exe'
  }
];

const STANDALONE_LUTHIER_EQ = Object.freeze({
  appId: 'LUTHIER_EQ',
  dir: 'LuthierEQ',
  apkFileName: 'LuthierEQ-v1.0.0.apk',
  distRelPath: path.join('LuthierEQ', 'dist-release', 'LuthierEQ-v1.0.0.apk')
});

const ALIAS_MAP = {
  GF: 'GUITARFORGE',
  GUITARFORGE: 'GUITARFORGE',
  ARCHITECT: 'GUITARFORGE',
  TF: 'TONEFORGE',
  TONEFORGE: 'TONEFORGE',
  FF: 'FRETFORGE',
  FRETFORGE: 'FRETFORGE',
  COACH: 'FRETFORGE',
  PS: 'PRECISION_STROBE',
  STROBE: 'PRECISION_STROBE',
  PRECISION_STROBE: 'PRECISION_STROBE',
  TUNER: 'PRECISION_STROBE',
  LS: 'LLABS_STUDIO',
  STUDIO: 'LLABS_STUDIO',
  DAW: 'LLABS_STUDIO',
  LLABSSTUDIO: 'LLABS_STUDIO',
  LLABS_STUDIO: 'LLABS_STUDIO',
  LEQ: 'LUTHIER_EQ',
  LUTHIEREQ: 'LUTHIER_EQ',
  LUTHIER_EQ: 'LUTHIER_EQ'
};

const RETIRED_APP_IDS = {
  EF: 'EarForge was retired into FretForge (Ear Gym) — release FRETFORGE instead.',
  EARFORGE: 'EarForge was retired into FretForge (Ear Gym) — release FRETFORGE instead.'
};

function requireWaveOptionValue(flag, nextArg) {
  if (nextArg === undefined || nextArg === null || String(nextArg).trim() === '' || String(nextArg).startsWith('--')) {
    throw new Error(`Option ${flag} requires a non-empty value`);
  }
  return String(nextArg);
}

function parseWaveOnlySet(raw) {
  const resolved = String(raw || '')
    .split(',')
    .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9_]/g, ''))
    .map((s) => ALIAS_MAP[s] || s)
    .filter(Boolean);
  if (resolved.length === 0) {
    throw new Error('Option --only requires at least one Suite app identifier');
  }
  for (const id of resolved) {
    if (RETIRED_APP_IDS[id]) {
      throw new Error('Retired --only app identifier: ' + id + '. ' + RETIRED_APP_IDS[id]);
    }
    if (!SUITE_WAVE_ORDER.some((s) => s.appId === id) && id !== STANDALONE_LUTHIER_EQ.appId) {
      throw new Error('Unknown --only app identifier: ' + id);
    }
  }
  return new Set(resolved);
}

function parseArgs(argv) {
  const opts = {
    local: true,
    allowGithubActions: false,
    dryRun: false,
    skipPush: false,
    skipDesktop: false,
    skipPlugins: false,
    skipTests: false,
    skipFly: false,
    skipGithubUpload: false,
    verifyElectron: false,
    autoBumpSw: true,
    forceBuild: false,
    pollIntervalMs: 15000,
    timeoutMinutes: 35,
    only: null,
    playTrack: 'internal',
    playTrackExplicit: false,
    skipPlay: false,
    playApps: null,
    syncPlayMetadata: false,
    playStatus: 'auto'
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--local') {
      opts.local = true;
      opts.allowGithubActions = false;
    } else if (a === '--allow-github-actions') {
      opts.allowGithubActions = true;
      opts.local = false;
    } else if (a === '--skip-push') opts.skipPush = true;
    else if (a === '--skip-desktop') opts.skipDesktop = true;
    else if (a === '--skip-plugins') opts.skipPlugins = true;
    else if (a === '--skip-tests') opts.skipTests = true;
    else if (a === '--skip-fly') opts.skipFly = true;
    else if (a === '--skip-github-upload') opts.skipGithubUpload = true;
    else if (a === '--verify-electron') opts.verifyElectron = true;
    else if (a === '--skip-play') opts.skipPlay = true;
    else if (a === '--sync-play-metadata') opts.syncPlayMetadata = true;
    else if (a === '--play-track') {
      opts.playTrack = PlayPublisher.normalizePlayTrack(requireWaveOptionValue('--play-track', args[++i]));
      opts.playTrackExplicit = true;
    } else if (a.startsWith('--play-track=')) {
      opts.playTrack = PlayPublisher.normalizePlayTrack(requireWaveOptionValue('--play-track', a.slice('--play-track='.length)));
      opts.playTrackExplicit = true;
    } else if (a === '--play-apps') {
      opts.playApps = parseWaveOnlySet(requireWaveOptionValue('--play-apps', args[++i]));
    } else if (a.startsWith('--play-apps=')) {
      opts.playApps = parseWaveOnlySet(a.slice('--play-apps='.length));
    } else if (a === '--play-status') {
      opts.playStatus = PlayPublisher.normalizePlayStatus(requireWaveOptionValue('--play-status', args[++i]));
    } else if (a.startsWith('--play-status=')) {
      opts.playStatus = PlayPublisher.normalizePlayStatus(requireWaveOptionValue('--play-status', a.slice('--play-status='.length)));
    } else if (a === '--no-bump-sw') opts.autoBumpSw = false;
    else if (a === '--force-build') opts.forceBuild = true;
    else if (a === '--only') {
      opts.only = parseWaveOnlySet(requireWaveOptionValue('--only', args[++i]));
    } else if (a.startsWith('--only=')) {
      opts.only = parseWaveOnlySet(a.slice('--only='.length));
    } else if (a === '--timeout-min') {
      const n = parseInt(requireWaveOptionValue('--timeout-min', args[++i]), 10);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid --timeout-min value');
      opts.timeoutMinutes = Math.max(5, n);
    } else if (a.startsWith('--timeout-min=')) {
      const n = parseInt(a.slice('--timeout-min='.length).trim(), 10);
      if (!Number.isFinite(n) || n <= 0) throw new Error('Invalid --timeout-min value');
      opts.timeoutMinutes = Math.max(5, n);
    } else {
      throw new Error('Unknown CLI option: ' + a);
    }
  }
  return opts;
}

function isCoreSuiteAppId(appId) {
  return SUITE_WAVE_ORDER.some((s) => s.appId === appId);
}

function resolveWavePlayTargets(toBuild, opts, saStatusOverride, extraOpts) {
  const o = opts || {};
  const extra = extraOpts || {};
  const track = o.playTrack || 'internal';
  const saStatus = saStatusOverride || PlayPublisher.inspectPlayServiceAccount();

  if (o.skipPlay) {
    return { enabled: false, reason: 'SKIPPED (--skip-play)', track, targets: [], saStatus };
  }
  if (o.local === false) {
    return { enabled: false, reason: 'SKIPPED (--allow-github-actions mode)', track, targets: [], saStatus };
  }

  const queuedIds = new Set((Array.isArray(toBuild) ? toBuild : []).map((t) => (typeof t === 'string' ? t : t.appId)));
  const standaloneQueued = extra.standaloneQueuedIds
    ? (extra.standaloneQueuedIds instanceof Set ? Array.from(extra.standaloneQueuedIds) : (Array.isArray(extra.standaloneQueuedIds) ? extra.standaloneQueuedIds : []))
    : [];
  for (const sid of standaloneQueued) {
    const id = typeof sid === 'string' ? sid : (sid && sid.appId);
    if (id) queuedIds.add(id);
  }
  const enrolled = o.playApps ? Array.from(o.playApps) : PlayPublisher.getReleasedStoreAppIds(PROJECTS_DIR, track);
  const candidates = enrolled.filter((id) => queuedIds.has(id));

  if (candidates.length === 0) {
    return { enabled: false, reason: 'NONE QUEUED (no Play-enrolled app in wave)', track, targets: [], saStatus };
  }

  if (!saStatus.ready) {
    if (o.playTrackExplicit || o.playApps || o.syncPlayMetadata) {
      throw new Error(
        `Google Play publishing was explicitly requested (${o.playTrackExplicit ? `--play-track ${track}` : (o.playApps ? '--play-apps' : '--sync-play-metadata')}), ` +
        `but ${saStatus.filePath} is not provisioned yet. Save your Google Cloud Service Account JSON there first.`
      );
    }
    return {
      enabled: false,
      reason: 'SKIPPED (.signing-local/play-service-account.json not provisioned yet)',
      track,
      targets: [],
      saStatus
    };
  }

  return {
    enabled: true,
    reason: 'ENABLED',
    track,
    targets: candidates,
    coreTargets: candidates.filter(isCoreSuiteAppId),
    standaloneTargets: candidates.filter((id) => !isCoreSuiteAppId(id)),
    saStatus
  };
}

function buildLocalSuiteBuilderArgs(stagingDir, opts, toBuild, playPlan) {
  const args = [LOCAL_BUILDER_SCRIPT, '--staging-dir', stagingDir];
  const coreToBuild = Array.isArray(toBuild)
    ? toBuild.filter((t) => isCoreSuiteAppId(typeof t === 'string' ? t : (t && t.appId)))
    : [];
  if (coreToBuild.length > 0) {
    if (coreToBuild.length < SUITE_WAVE_ORDER.length) {
      args.push('--only', coreToBuild.map((t) => (typeof t === 'string' ? t : t.appId)).join(','));
    }
  } else if (opts && opts.only && opts.only.size > 0) {
    const coreOnly = Array.from(opts.only).filter(isCoreSuiteAppId);
    if (coreOnly.length > 0 && coreOnly.length < SUITE_WAVE_ORDER.length) {
      args.push('--only', coreOnly.join(','));
    }
  }
  if (playPlan && playPlan.enabled && Array.isArray(playPlan.targets) && playPlan.targets.length > 0) {
    const coreAabTargets = playPlan.targets.filter(isCoreSuiteAppId);
    if (coreAabTargets.length > 0) {
      args.push('--aab-apps', coreAabTargets.join(','));
    }
  }
  if (opts && opts.skipDesktop) args.push('--skip-desktop');
  if (opts && opts.skipPlugins) args.push('--skip-plugins');
  if (opts && opts.skipTests) args.push('--skip-tests');
  return args;
}

function buildElectronVerifyPlan(opts, toBuild, scriptPathOverride) {
  const o = opts || {};
  const scriptPath = path.resolve(scriptPathOverride || ELECTRON_VERIFY_SCRIPT);
  const scriptExists = fs.existsSync(scriptPath);
  if (!o.verifyElectron) {
    return {
      enabled: false,
      scriptPath,
      scriptExists,
      args: [scriptPath],
      reason: 'OPT-IN (pass --verify-electron to run live Electron boot & EADDRINUSE smoke)'
    };
  }
  if (o.skipDesktop) {
    return {
      enabled: false,
      scriptPath,
      scriptExists,
      args: [scriptPath],
      reason: 'SKIPPED (--skip-desktop)'
    };
  }
  const hasGfTarget = !Array.isArray(toBuild) || toBuild.length === 0 || toBuild.some((t) => (typeof t === 'string' ? t : (t && t.appId)) === 'GUITARFORGE');
  if (!hasGfTarget && !o.dryRun) {
    return {
      enabled: false,
      scriptPath,
      scriptExists,
      args: [scriptPath],
      reason: 'SKIPPED (GUITARFORGE / Desktop not in wave)'
    };
  }
  if (!scriptExists) {
    throw new Error(`--verify-electron requested, but script not found: ${scriptPath}`);
  }
  return {
    enabled: true,
    scriptPath,
    scriptExists,
    args: [scriptPath],
    reason: 'ENABLED'
  };
}

function buildWavePlayPublishCalls(playPlan, opts, notesMap) {
  if (!playPlan || !playPlan.enabled || !Array.isArray(playPlan.targets) || playPlan.targets.length === 0) {
    return [];
  }
  const o = opts || {};
  const coreTargets = playPlan.targets.filter(isCoreSuiteAppId);
  const standaloneTargets = playPlan.targets.filter((id) => !isCoreSuiteAppId(id));
  const calls = [];
  if (coreTargets.length > 0) {
    calls.push({
      only: new Set(coreTargets),
      track: playPlan.track,
      status: o.playStatus || 'auto',
      syncMetadata: Boolean(o.syncPlayMetadata),
      build: false,
      notesMap
    });
  }
  if (standaloneTargets.length > 0) {
    calls.push({
      only: new Set(standaloneTargets),
      track: playPlan.track,
      status: o.playStatus || 'auto',
      syncMetadata: Boolean(o.syncPlayMetadata),
      build: true,
      notesMap
    });
  }
  return calls;
}

function runCmd(bin, args, cwd, allowFail) {
  try {
    return execFileSync(bin, args, {
      cwd: cwd || BETA_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    const stderr = (err && err.stderr ? String(err.stderr) : '').trim();
    const stdout = (err && err.stdout ? String(err.stdout) : '').trim();
    const detail = stderr || stdout || (err && err.message ? String(err.message) : '');
    throw new Error(`${bin} ${args.join(' ')} failed${detail ? ': ' + detail : ''}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseSwBuildFromFile(swPath) {
  if (!fs.existsSync(swPath)) return null;
  const m = fs.readFileSync(swPath, 'utf8').match(/CACHE_NAME\s*=\s*['"][^'"]*?-v(\d+)['"]/);
  return m ? parseInt(m[1], 10) : null;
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

function parseNonMetaGitCommitBlocks(raw) {
  if (!raw) return [];
  const blocks = String(raw).split('===COMMIT===').map((b) => b.trim()).filter(Boolean);
  const out = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const sepIdx = lines[0].indexOf('|');
    const hash = sepIdx >= 0 ? lines[0].slice(0, sepIdx).trim() : '';
    const subject = sepIdx >= 0 ? lines[0].slice(sepIdx + 1).trim() : lines[0];
    const files = lines.slice(1);
    const hasAppCode = files.length === 0 || files.some((fp) => !isMetaOnlyFilePath(fp));
    if (!hasAppCode) continue;
    out.push({ hash, subject });
  }
  return out;
}

function readGitCommitsAheadList(repoPath) {
  const raw = runCmd(
    'git',
    ['-c', 'core.quotepath=false', 'log', 'origin/main..HEAD', '--pretty=format:===COMMIT===%h|%s', '--name-only'],
    repoPath,
    true
  );
  return parseNonMetaGitCommitBlocks(raw).map((c) => c.subject).filter(Boolean);
}

function readUnbuiltCommitsSincePublished(repoPath, pubUpdatedAtIso) {
  const pubMs = pubUpdatedAtIso ? Date.parse(pubUpdatedAtIso) : NaN;
  if (!Number.isFinite(pubMs)) return [];
  const sinceIso = new Date(pubMs + 90 * 1000).toISOString();
  const raw = runCmd(
    'git',
    ['-c', 'core.quotepath=false', 'log', '--no-merges', `--since=${sinceIso}`, '--pretty=format:===COMMIT===%h|%s', '--name-only'],
    repoPath,
    true
  );
  return parseNonMetaGitCommitBlocks(raw).filter(
    (c) => !/^(?:SW cache v\d+\s*\+\s*www mirror sync|chore\(sw\):|chore\(release\): bump SW)/i.test(c.subject)
  );
}

function bumpDesktopShellSeqIfNeeded(guitarForgeRepoPath, manifest, opts) {
  if (opts && opts.skipDesktop) return null;
  if (!guitarForgeRepoPath || !fs.existsSync(guitarForgeRepoPath)) return null;
  const preloadPath = path.join(guitarForgeRepoPath, 'desktop', 'preload.js');
  if (!fs.existsSync(preloadPath)) return null;
  const preSrc = fs.readFileSync(preloadPath, 'utf8');
  const curDeskSeq = Number(manifest && manifest.desktop && manifest.desktop.win && manifest.desktop.win.seq) || 0;
  const mPre = preSrc.match(/shellSeq:\s*(\d+)/);
  const localSeq = mPre ? parseInt(mPre[1], 10) : 0;
  if (localSeq > curDeskSeq) {
    return { alreadyBumped: true, prevSeq: localSeq, nextSeq: localSeq, changed: false };
  }
  const nextSeq = curDeskSeq + 1;
  const nextPre = preSrc.replace(/shellSeq:\s*\d+/, `shellSeq: ${nextSeq}`);
  let changed = false;
  if (nextPre !== preSrc) {
    fs.writeFileSync(preloadPath, nextPre, 'utf8');
    changed = true;
  }
  const updaterPath = path.join(guitarForgeRepoPath, 'desktop', 'live-pillar-updater.js');
  if (fs.existsSync(updaterPath)) {
    const upSrc = fs.readFileSync(updaterPath, 'utf8');
    const nextUp = upSrc.replace(/const DESKTOP_SHELL_SEQ_FALLBACK\s*=\s*\d+;/, `const DESKTOP_SHELL_SEQ_FALLBACK = ${nextSeq};`);
    if (nextUp !== upSrc) {
      fs.writeFileSync(updaterPath, nextUp, 'utf8');
      changed = true;
    }
  }
  return { alreadyBumped: false, prevSeq: localSeq, nextSeq, changed };
}

function bumpSwBuildInRepo(target, manifest, opts) {
  if (!target || target.localSwBuild == null || target.pubSwBuild == null) return null;
  const swPath = path.join(target.repoPath, 'sw.js');
  if (!fs.existsSync(swPath)) return null;

  const preBumped = target.localSwBuild > target.pubSwBuild;
  const oldSw = target.localSwBuild;
  const nextSw = preBumped ? target.localSwBuild : (target.pubSwBuild + 1);
  let anyChanged = false;

  if (!preBumped) {
    const swSrc = fs.readFileSync(swPath, 'utf8');
    const nextSwSrc = swSrc.replace(/(CACHE_NAME\s*=\s*['"][^'"]*?-v)\d+(['"])/, `$1${nextSw}$2`);
    if (nextSwSrc === swSrc) return null;
    fs.writeFileSync(swPath, nextSwSrc, 'utf8');
    anyChanged = true;
  }

  let bumpedShellSeq = null;
  const htmlTargets = target.appId === 'GUITARFORGE' ? ['index.html', 'quartet-hub.html'] : ['index.html'];
  for (const htmlFile of htmlTargets) {
    const hp = path.join(target.repoPath, htmlFile);
    if (!fs.existsSync(hp)) continue;
    const origHtml = fs.readFileSync(hp, 'utf8');
    let html = origHtml.replace(/(\.(?:js|css|webmanifest)\?v=)\d+(?=["'\s>])/g, `$1${nextSw}`);
    if (target.appId === 'GUITARFORGE') {
      html = html
        .replace(new RegExp(`\\?v=${oldSw}\\b`, 'g'), `?v=${nextSw}`)
        .replace(/data-gf-build="\d+"/g, `data-gf-build="${nextSw}"`)
        .replace(/Build \d+(?=<)/g, `Build ${nextSw}`);
    }
    if (html !== origHtml) {
      fs.writeFileSync(hp, html, 'utf8');
      anyChanged = true;
    }
  }
  if (!anyChanged) return null;
  if (target.appId === 'GUITARFORGE') {
    const seqRes = bumpDesktopShellSeqIfNeeded(target.repoPath, manifest, opts);
    if (seqRes && seqRes.changed) bumpedShellSeq = seqRes.nextSeq;
  }

  const syncScript = target.appId === 'GUITARFORGE' ? 'build:offline' : 'sync:www';
  if (process.platform === 'win32') {
    runCmd('cmd.exe', ['/d', '/s', '/c', 'npm', 'run', syncScript], target.repoPath);
  } else {
    runCmd('npm', ['run', syncScript], target.repoPath);
  }

  runCmd('git', ['add', '-A'], target.repoPath);
  const msg = bumpedShellSeq != null
    ? `chore(release): bump SW v${nextSw}, shellSeq ${bumpedShellSeq} & www mirror sync [skip ci]`
    : `chore(release): bump SW v${nextSw} & www mirror sync [skip ci]`;
  runCmd('git', ['commit', '-m', msg], target.repoPath);

  target.localSwBuild = nextSw;
  target.headSha = runCmd('git', ['rev-parse', 'HEAD'], target.repoPath);
  target.shortSha = target.headSha.slice(0, 7);
  target.commitsAhead = (target.commitsAhead || 0) + 1;
  target.rawCommitsAhead = (target.rawCommitsAhead || 0) + 1;
  return { oldSw, nextSw, bumpedShellSeq };
}

function inspectRepoGitState(spec, manifest) {
  const repoPath = path.join(PROJECTS_DIR, spec.dir);
  if (!fs.existsSync(repoPath)) {
    throw new Error(`Missing sibling repo directory: ${repoPath}`);
  }
  const branch = runCmd('git', ['symbolic-ref', '--short', 'HEAD'], repoPath, true) ||
    runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
  const headSha = runCmd('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], repoPath, true) || '';
  const dirty = runCmd('git', ['status', '--porcelain'], repoPath);
  // New repos (e.g. LLabsSTUDIO's first wave) have no origin/main yet: everything local is "ahead".
  const hasUpstream = Boolean(runCmd('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], repoPath, true));
  let commitsBehind = 0;
  let commitsAhead = 0;
  let rawCommitsAhead = 0;
  let aheadSubjects = [];
  if (hasUpstream) {
    const counts = runCmd('git', ['rev-list', '--left-right', '--count', 'origin/main...HEAD'], repoPath);
    const [behindStr, aheadStr] = (counts || '0\t0').split(/\s+/);
    commitsBehind = parseInt(behindStr, 10) || 0;
    rawCommitsAhead = parseInt(aheadStr, 10) || 0;
    aheadSubjects = rawCommitsAhead > 0 ? readGitCommitsAheadList(repoPath) : [];
    commitsAhead = aheadSubjects.length;
  } else if (headSha) {
    rawCommitsAhead = parseInt(runCmd('git', ['rev-list', '--count', 'HEAD'], repoPath, true) || '0', 10) || 0;
    const rawBlocks = runCmd('git', ['-c', 'core.quotepath=false', 'log', '-n', '20', '--pretty=format:===COMMIT===%h|%s', '--name-only'], repoPath, true);
    aheadSubjects = parseNonMetaGitCommitBlocks(rawBlocks).map((c) => c.subject).filter(Boolean);
    commitsAhead = aheadSubjects.length || rawCommitsAhead;
  }
  const localSwBuild = parseSwBuildFromFile(path.join(repoPath, 'sw.js'));
  const pubApp = manifest.apps && manifest.apps[spec.appId];
  const pubHist = (pubApp && Array.isArray(pubApp.releaseHistory)) ? pubApp.releaseHistory : [];
  const pubLatestEntry = pubHist.length ? pubHist[pubHist.length - 1] : null;
  const pubSwBuild = pubApp && pubApp.swBuild != null
    ? +pubApp.swBuild
    : (pubLatestEntry ? pubLatestEntry.swBuild : null);
  const pubUpdatedAt = (pubLatestEntry && pubLatestEntry.updatedAt) || (pubApp && pubApp.updatedAt) || null;
  const unbuiltCommits = readUnbuiltCommitsSincePublished(repoPath, pubUpdatedAt);
  return {
    ...spec,
    repoPath,
    branch,
    headSha,
    hasUpstream,
    shortSha: headSha ? headSha.slice(0, 7) : '(no commits)',
    isClean: dirty.length === 0,
    dirtySummary: dirty,
    commitsBehind,
    commitsAhead,
    rawCommitsAhead,
    aheadSubjects,
    unbuiltCommits,
    pubUpdatedAt,
    localSwBuild,
    pubSwBuild,
    // First wave for a brand-new Suite app (no manifest entry yet) must always build & publish.
    neverPublished: !pubApp
  };
}

function inspectStandaloneLuthierEqApk(manifest, opts) {
  const o = opts || {};
  if (o.only && !o.only.has(STANDALONE_LUTHIER_EQ.appId)) {
    return {
      exists: false,
      isNewer: false,
      needsRebuild: false,
      hasLocalSource: false,
      reason: 'excluded-by-only',
      apkPath: '',
      leqDir: '',
      localSwBuild: null,
      pubSwBuild: null,
      nextVersionCode: null
    };
  }
  const projectsDir = o.projectsDir || PROJECTS_DIR;
  const leqDir = o.leqDir || path.join(projectsDir, STANDALONE_LUTHIER_EQ.dir);
  const apkPath = o.apkPath || path.join(projectsDir, STANDALONE_LUTHIER_EQ.distRelPath);
  const pubApp = manifest && manifest.apps && manifest.apps[STANDALONE_LUTHIER_EQ.appId];
  const curVc = Number(pubApp && pubApp.androidVersionCode) || 0;
  const pubSwBuild = (pubApp && pubApp.swBuild != null) ? Number(pubApp.swBuild) : null;
  const nextVersionCode = Math.max(curVc + 1, 1);
  const localSwBuild = parseSwBuildFromFile(path.join(leqDir, 'sw.js'));
  const hasLocalSource = fs.existsSync(path.join(leqDir, 'scripts', 'build-apk.js')) && fs.existsSync(path.join(leqDir, 'sw.js'));
  const sourceAheadOfPub = hasLocalSource && localSwBuild != null && (pubSwBuild == null || localSwBuild > pubSwBuild);

  if (!fs.existsSync(apkPath) || !fs.statSync(apkPath).isFile()) {
    const needsRebuild = Boolean(hasLocalSource && (!pubApp || sourceAheadOfPub));
    return {
      exists: false,
      isNewer: false,
      needsRebuild,
      hasLocalSource,
      reason: needsRebuild ? 'missing-rebuild' : 'missing',
      apkPath,
      leqDir,
      localSwBuild,
      pubSwBuild,
      nextVersionCode
    };
  }
  const { inspectApk, detectApkDowngrade } = require('./sync-manifest');
  const info = inspectApk(apkPath);
  const stat = fs.statSync(apkPath);
  const newVc = Number(info.androidVersionCode) || 0;
  const newSw = Number(info.swBuild) || 0;
  const sourceAheadOfApk = hasLocalSource && localSwBuild != null && localSwBuild > newSw;

  if (sourceAheadOfApk && (!pubApp || sourceAheadOfPub)) {
    return {
      exists: true,
      isNewer: false,
      needsRebuild: true,
      hasLocalSource,
      reason: 'sw-bumped-rebuild',
      apkPath,
      leqDir,
      info,
      localSwBuild,
      pubSwBuild,
      nextVersionCode
    };
  }
  if (!pubApp || !pubApp.sha256) {
    return {
      exists: true,
      isNewer: true,
      needsRebuild: false,
      hasLocalSource,
      reason: 'first-publish',
      apkPath,
      leqDir,
      info,
      localSwBuild,
      pubSwBuild,
      nextVersionCode
    };
  }
  if (pubApp.sha256 === info.sha256) {
    return {
      exists: true,
      isNewer: false,
      needsRebuild: sourceAheadOfPub,
      hasLocalSource,
      reason: sourceAheadOfPub ? 'sw-bumped-rebuild' : 'unchanged',
      apkPath,
      leqDir,
      info,
      localSwBuild,
      pubSwBuild,
      nextVersionCode
    };
  }
  const downgrade = detectApkDowngrade(pubApp, info);
  if (downgrade) {
    return {
      exists: true,
      isNewer: false,
      needsRebuild: sourceAheadOfPub,
      hasLocalSource,
      reason: sourceAheadOfPub ? 'downgrade-rebuild' : 'downgrade',
      downgrade,
      apkPath,
      leqDir,
      info,
      localSwBuild,
      pubSwBuild,
      nextVersionCode
    };
  }
  const curSw = pubSwBuild || 0;
  const pubMs = Date.parse(pubApp.updatedAt || '');
  const strictlyNewer = (newVc > curVc) || (newSw > curSw) || !Number.isFinite(pubMs) || stat.mtimeMs > pubMs;
  return {
    exists: true,
    isNewer: strictlyNewer,
    needsRebuild: false,
    hasLocalSource,
    reason: strictlyNewer ? 'newer' : 'older-mtime',
    apkPath,
    leqDir,
    info,
    localSwBuild,
    pubSwBuild,
    nextVersionCode
  };
}

function buildStandaloneLuthierEqRebuildPlan(inspected) {
  const info = inspected || {};
  const leqDir = info.leqDir || path.join(PROJECTS_DIR, STANDALONE_LUTHIER_EQ.dir);
  const versionCode = Math.max(Number(info.nextVersionCode) || 1, 1);
  const syncScript = path.join(leqDir, 'scripts', 'sync-www.js');
  const useNodeSync = fs.existsSync(syncScript);
  const syncCmd = useNodeSync
    ? { bin: process.execPath, args: [syncScript], cwd: leqDir, shell: false }
    : {
        bin: process.platform === 'win32' ? 'npm.cmd' : 'npm',
        args: ['--prefix', leqDir, 'run', 'sync:www'],
        cwd: PROJECTS_DIR,
        shell: process.platform === 'win32'
      };
  const buildScript = path.join(leqDir, 'scripts', 'build-apk.js');
  const buildCmd = {
    bin: process.execPath,
    args: [buildScript, '--beta', '--version-code', String(versionCode)],
    cwd: leqDir,
    shell: false
  };
  return {
    appId: STANDALONE_LUTHIER_EQ.appId,
    leqDir,
    apkPath: info.apkPath || path.join(leqDir, 'dist-release', STANDALONE_LUTHIER_EQ.apkFileName),
    localSwBuild: info.localSwBuild != null ? info.localSwBuild : null,
    pubSwBuild: info.pubSwBuild != null ? info.pubSwBuild : null,
    versionCode,
    syncCmd,
    buildCmd
  };
}

function rebuildStandaloneLuthierEqApk(manifest, opts) {
  const o = opts || {};
  const inspected = inspectStandaloneLuthierEqApk(manifest, o);
  const shouldRebuild = Boolean(
    inspected.needsRebuild ||
    (o.forceBuild && inspected.hasLocalSource && (!o.only || o.only.has(STANDALONE_LUTHIER_EQ.appId)))
  );
  const plan = buildStandaloneLuthierEqRebuildPlan(inspected);
  if (!shouldRebuild || o.dryRun) {
    return {
      rebuilt: false,
      wouldRebuild: shouldRebuild,
      dryRun: Boolean(o.dryRun),
      plan,
      before: inspected,
      after: inspected
    };
  }
  const runExec = typeof o.execImpl === 'function' ? o.execImpl : execFileSync;
  runExec(plan.syncCmd.bin, plan.syncCmd.args, {
    cwd: plan.syncCmd.cwd,
    stdio: o.quiet ? 'pipe' : 'inherit',
    shell: !!plan.syncCmd.shell
  });
  runExec(plan.buildCmd.bin, plan.buildCmd.args, {
    cwd: plan.buildCmd.cwd,
    stdio: o.quiet ? 'pipe' : 'inherit',
    shell: !!plan.buildCmd.shell
  });
  const after = inspectStandaloneLuthierEqApk(manifest, o);
  if (!after.exists) {
    throw new Error(`LuthierEQ rebuild completed but expected APK missing at ${plan.apkPath}`);
  }
  if (after.downgrade) {
    throw new Error(`LuthierEQ rebuild produced downgrade APK (${after.downgrade.reason}): vc${after.info && after.info.androidVersionCode}`);
  }
  if (after.needsRebuild || !after.isNewer) {
    throw new Error(
      `LuthierEQ rebuild completed but APK at ${plan.apkPath} is still stale ` +
      `(reason=${after.reason}, vc${after.info && after.info.androidVersionCode}, sw v${after.info && after.info.swBuild}, expected sw v${after.localSwBuild})`
    );
  }
  return {
    rebuilt: true,
    wouldRebuild: true,
    dryRun: false,
    plan,
    before: inspected,
    after
  };
}

function stageStandaloneLuthierEqApk(stagingDir, manifest, opts) {
  const inspected = inspectStandaloneLuthierEqApk(manifest, opts);
  if (!inspected.isNewer) {
    return Object.assign({ staged: false, destPath: '' }, inspected);
  }
  fs.mkdirSync(stagingDir, { recursive: true });
  const destPath = path.join(stagingDir, STANDALONE_LUTHIER_EQ.apkFileName);
  fs.copyFileSync(inspected.apkPath, destPath);
  return Object.assign({ staged: true, destPath }, inspected);
}

function inspectStandaloneLuthierEqReadiness(manifest, opts) {
  const o = opts || {};
  const inspected = inspectStandaloneLuthierEqApk(manifest, o);
  const projectsDir = path.resolve(o.projectsDir || PROJECTS_DIR);
  const leqDir = inspected.leqDir || path.join(projectsDir, STANDALONE_LUTHIER_EQ.dir);
  const aabStageDir = path.resolve(o.aabDir || path.join(projectsDir, 'LuthierLab-Architect', 'dist-store-aab'));
  let stagedAab = null;
  let nextPlayVersionCode = null;
  let hasTests = false;
  let gitBranch = 'standalone';
  let gitShortSha = '';
  let gitIsClean = true;

  if (fs.existsSync(leqDir)) {
    const pkgPath = path.join(leqDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        hasTests = Boolean(pkg && pkg.scripts && typeof pkg.scripts.test === 'string' && pkg.scripts.test.trim());
      } catch (_ePkg) {}
    }
    try {
      const leqSpec = PlayPublisher.resolveSuitePlayAppSpec(STANDALONE_LUTHIER_EQ.appId, projectsDir);
      const extraDirs = leqSpec.defaultAabSubdir ? [path.join(leqDir, leqSpec.defaultAabSubdir)] : [];
      stagedAab = PlayPublisher.findLatestStagedAab(aabStageDir, leqSpec.appSlug, null, extraDirs);
      nextPlayVersionCode = PlayPublisher.resolveStandaloneNextVersionCode(leqSpec, leqDir, aabStageDir, process.env);
    } catch (_eAab) {
      try {
        const leqSpec = PlayPublisher.resolveSuitePlayAppSpec(STANDALONE_LUTHIER_EQ.appId, projectsDir);
        nextPlayVersionCode = PlayPublisher.resolveStandaloneNextVersionCode(leqSpec, leqDir, aabStageDir, process.env);
      } catch (_eVc) {}
    }
    if (fs.existsSync(path.join(leqDir, '.git'))) {
      const br = runCmd('git', ['symbolic-ref', '--short', 'HEAD'], leqDir, true);
      const sha = runCmd('git', ['rev-parse', '--short', 'HEAD'], leqDir, true);
      const dirty = runCmd('git', ['status', '--porcelain'], leqDir, true);
      if (br) gitBranch = br;
      if (sha) gitShortSha = sha;
      if (dirty != null) gitIsClean = dirty.length === 0;
    }
  }

  return Object.assign({}, inspected, {
    stagedAab,
    nextPlayVersionCode,
    hasTests,
    flyStaticPath: '/luthiereq/',
    gitBranch,
    gitShortSha,
    gitIsClean
  });
}

function buildReleaseNotesMap(details, targets) {
  const {
    resolveAutoNotesForApp,
    cleanCommitSubject,
    normalizeCuratedAppItems,
    truncateOnWordBoundary
  } = require('./sync-manifest');
  const apps = (details && details.apps) || {};
  const notesMap = {};
  const desktopHighlights = [];
  for (const t of targets) {
    const curatedItems = normalizeCuratedAppItems(apps[t.appId]);
    let bullets = curatedItems
      .slice(0, 6)
      .map((it) => {
        const title = String((it && it.title) || '').replace(/\s+/g, ' ').trim();
        const detail = String((it && it.detail) || '').replace(/\s+/g, ' ').trim();
        if (title && detail) {
          const full = `${title} — ${detail}`;
          return full.length <= 215 ? full : truncateOnWordBoundary(title, 215);
        }
        return truncateOnWordBoundary(title || detail, 215);
      })
      .filter(Boolean);
    if (!bullets.length && Array.isArray(t.aheadSubjects) && t.aheadSubjects.length) {
      bullets = t.aheadSubjects
        .slice(0, 6)
        .map((s) => truncateOnWordBoundary(cleanCommitSubject(s), 215))
        .filter(Boolean);
    }
    if (!bullets.length) {
      bullets = resolveAutoNotesForApp(t.appId, { upcomingDetails: details });
    }
    if (bullets.length) {
      notesMap[t.appId] = bullets;
      desktopHighlights.push(bullets[0]);
    }
  }
  const curatedHl = (details && Array.isArray(details.latestHighlights))
    ? details.latestHighlights.map((h) => String((h && (h.text || h.title)) || '').trim()).filter(Boolean)
    : [];
  const desktopNotes = curatedHl.length
    ? curatedHl.slice(0, 5)
    : Array.from(new Set(desktopHighlights)).slice(0, 5);
  if (desktopNotes.length) {
    notesMap.DESKTOP_WIN = desktopNotes;
  }
  return notesMap;
}

function findFileRecursive(rootDir, targetBaseName) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isFile() && ent.name === targetBaseName) return full;
    if (ent.isDirectory()) {
      const nested = findFileRecursive(full, targetBaseName);
      if (nested) return nested;
    }
  }
  return null;
}

async function waitForWorkflowSuccess(ghRepo, workflowFile, headSha, opts) {
  const deadline = Date.now() + opts.timeoutMinutes * 60 * 1000;
  let announcedRunId = null;
  while (Date.now() < deadline) {
    const raw = runCmd('gh', [
      'run', 'list',
      '--repo', ghRepo,
      '--workflow', workflowFile,
      '--commit', headSha,
      '--limit', '5',
      '--json', 'databaseId,status,conclusion,url,displayTitle'
    ], BETA_ROOT, true);
    const runs = raw ? JSON.parse(raw) : [];
    if (runs.length > 0) {
      const run = runs[0];
      if (announcedRunId !== run.databaseId) {
        announcedRunId = run.databaseId;
        console.log(`  [${ghRepo}] Watching ${workflowFile} run #${run.databaseId} (${run.url})`);
      }
      if (run.status === 'completed') {
        if (run.conclusion === 'success') {
          console.log(`  [${ghRepo}] ✓ ${workflowFile} run #${run.databaseId} succeeded.`);
          return run;
        }
        throw new Error(`[${ghRepo}] ${workflowFile} run #${run.databaseId} finished with conclusion="${run.conclusion}" (${run.url})`);
      }
    }
    await sleep(opts.pollIntervalMs);
  }
  throw new Error(`[${ghRepo}] Timed out after ${opts.timeoutMinutes} min waiting for ${workflowFile} @ ${headSha.slice(0, 7)}`);
}

function ensurePrivateBetaReleaseExists(ghRepo, appId) {
  const exists = runCmd('gh', ['release', 'view', PRIVATE_BETA_TAG, '--repo', ghRepo], BETA_ROOT, true);
  if (exists !== null) return;
  console.log(`  [${ghRepo}] Creating private release ${PRIVATE_BETA_TAG} (non-v* tag)...`);
  runCmd('gh', [
    'release', 'create', PRIVATE_BETA_TAG,
    '--repo', ghRepo,
    '--title', `${appId} Beta v1.1.0`,
    '--notes', 'Shared-keystore LuthierLabs Suite in-place beta APK channel.'
  ], BETA_ROOT);
}

function graduatePublishedUpcomingDetails(publishedAppIds, detailsPathOverride) {
  const targetPath = detailsPathOverride || DETAILS_PATH;
  if (!fs.existsSync(targetPath) || !publishedAppIds.size) return;
  try {
    const { normalizeCuratedAppItems } = require('./sync-manifest');
    const cur = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
    if (cur && cur.apps && typeof cur.apps === 'object') {
      for (const id of publishedAppIds) {
        delete cur.apps[id];
      }
    }
    const remainingIds = new Set(Object.keys((cur && cur.apps) || {}).filter((k) => normalizeCuratedAppItems(cur.apps[k]).length > 0));
    if (Array.isArray(cur.latestHighlights)) {
      cur.latestHighlights = remainingIds.size === 0
        ? []
        : cur.latestHighlights.filter((h) => h && h.appId && remainingIds.has(h.appId));
    }
    if (remainingIds.size === 0) {
      cur.releaseWindow = 'Queued for Next Build Wave';
      delete cur.highlightsTitle;
      delete cur.summary;
    }
    fs.writeFileSync(targetPath, JSON.stringify(cur, null, 2) + '\n');
  } catch (e) {
    console.warn('Warning: unable to prune upcoming-details.json after release:', e.message);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const details = fs.existsSync(DETAILS_PATH) ? JSON.parse(fs.readFileSync(DETAILS_PATH, 'utf8')) : { apps: {} };

  const targets = SUITE_WAVE_ORDER
    .filter((s) => !opts.only || opts.only.has(s.appId))
    .map((s) => inspectRepoGitState(s, manifest));

  const leqPreflight = inspectStandaloneLuthierEqReadiness(manifest, { only: opts.only });
  const leqShouldRebuild = Boolean(
    leqPreflight.needsRebuild ||
    (opts.forceBuild && leqPreflight.hasLocalSource && (!opts.only || opts.only.has(STANDALONE_LUTHIER_EQ.appId)))
  );
  const leqQueued = Boolean(leqPreflight.isNewer || leqShouldRebuild);
  const notesTargets = leqQueued
    ? targets.concat([{ appId: STANDALONE_LUTHIER_EQ.appId, aheadSubjects: [] }])
    : targets;
  const notesMap = buildReleaseNotesMap(details, notesTargets);

  console.log('=== LuthierLabs 6-App Suite Release Wave Preflight ===');
  console.log(`Build Mode: ${opts.local ? '100% LOCAL PC BUILD (0.0 GitHub Actions min)' : 'REMOTE GITHUB ACTIONS (--allow-github-actions)'}`);
  const preflightErrors = [];
  const dirtyAppIds = [];
  for (const t of targets) {
    const unbuiltCount = Array.isArray(t.unbuiltCommits) ? t.unbuiltCommits.length : 0;
    console.log(
      `• ${t.appId.padEnd(16)} | ${t.dir.padEnd(22)} | ${t.branch}@${t.shortSha} | ` +
      `ahead=${t.commitsAhead} unbuilt=${unbuiltCount} behind=${t.commitsBehind} | sw v${t.pubSwBuild} -> v${t.localSwBuild} | ` +
      `${t.isClean ? 'CLEAN' : 'DIRTY'} | ${t.apkFileName}`
    );
    if (!t.isClean) {
      dirtyAppIds.push(t.appId);
      preflightErrors.push(`${t.dir} has uncommitted changes:\n${t.dirtySummary}`);
    } else if (t.branch !== 'main') {
      preflightErrors.push(`${t.dir} is on branch "${t.branch}" (expected "main")`);
    } else if (t.commitsBehind > 0) {
      preflightErrors.push(`${t.dir} is ${t.commitsBehind} commit(s) behind origin/main — rebase before releasing.`);
    } else if (!t.headSha) {
      preflightErrors.push(`${t.dir} has no commits yet — commit before releasing.`);
    }
  }

  if (leqPreflight.exists || leqPreflight.needsRebuild || leqPreflight.hasLocalSource) {
    const apkVcLabel = leqPreflight.info ? `vc${leqPreflight.info.androidVersionCode}` : 'missing';
    const apkSwLabel = leqPreflight.info ? `v${leqPreflight.info.swBuild}` : 'none';
    const aabLabel = leqPreflight.stagedAab ? `aab=vc${leqPreflight.stagedAab.versionCode}` : 'aab=none';
    const nextPlayLabel = leqPreflight.nextPlayVersionCode ? `(nextPlay=vc${leqPreflight.nextPlayVersionCode})` : '';
    const gitLabel = leqPreflight.gitShortSha ? `${leqPreflight.gitBranch}@${leqPreflight.gitShortSha}` : 'standalone';
    const cleanLabel = leqPreflight.gitIsClean ? 'CLEAN' : 'DIRTY';
    const rebuildTag = leqShouldRebuild
      ? ` -> rebuild vc${leqPreflight.nextVersionCode}/sw v${leqPreflight.localSwBuild}`
      : '';
    console.log(
      `• ${STANDALONE_LUTHIER_EQ.appId.padEnd(16)} | ${STANDALONE_LUTHIER_EQ.dir.padEnd(22)} | ${gitLabel} | ` +
      `status=${leqPreflight.reason} | apk=${apkVcLabel}/${apkSwLabel} ${aabLabel}${nextPlayLabel} | sw v${leqPreflight.pubSwBuild} -> v${leqPreflight.localSwBuild}${rebuildTag} | ` +
      `${cleanLabel} | ${STANDALONE_LUTHIER_EQ.apkFileName}`
    );
  }

  if (preflightErrors.length && !opts.dryRun) {
    throw new Error(preflightErrors.join('\n\n'));
  }

  const toBuild = targets.filter((t) =>
    opts.forceBuild ||
    t.neverPublished ||
    t.commitsAhead > 0 ||
    (Array.isArray(t.unbuiltCommits) && t.unbuiltCommits.length > 0) ||
    opts.skipPush ||
    (t.localSwBuild && t.pubSwBuild && t.localSwBuild > t.pubSwBuild)
  );

  const standaloneQueuedIds = leqQueued ? [STANDALONE_LUTHIER_EQ.appId] : [];
  const playPlan = resolveWavePlayTargets(toBuild, opts, undefined, { standaloneQueuedIds });
  const electronVerifyPlan = buildElectronVerifyPlan(opts, toBuild);

  if (opts.dryRun) {
    const leqDryLabel = leqShouldRebuild
      ? `LUTHIER_EQ (rebuild vc${leqPreflight.nextVersionCode}/sw v${leqPreflight.localSwBuild})`
      : (leqPreflight.isNewer ? 'LUTHIER_EQ (auto-staged)' : null);
    const queuedLabels = toBuild.map((t) => t.appId).concat(leqDryLabel ? [leqDryLabel] : []);
    if (preflightErrors.length) {
      console.log(
        `\n[DRY RUN] Live-release preflight blockers (${preflightErrors.length} repo(s) not ready — commit/clean before live wave): ` +
        `${dirtyAppIds.length ? dirtyAppIds.join(', ') : 'see repo state above'}`
      );
    }
    console.log(`\n[DRY RUN] Apps queued to build & publish: ${queuedLabels.length ? queuedLabels.join(', ') : 'NONE (all committed repos up to date)'}`);
    if (opts.autoBumpSw && toBuild.length > 0) {
      const plannedBumps = toBuild
        .filter((t) => t.localSwBuild != null && t.pubSwBuild != null && t.localSwBuild <= t.pubSwBuild)
        .map((t) => `${t.appId} v${t.localSwBuild} -> v${t.pubSwBuild + 1}`);
      if (plannedBumps.length) {
        console.log(`[DRY RUN] Planned SW build bumps: ${plannedBumps.join(', ')}`);
      }
    }
    if (opts.local && toBuild.length > 0) {
      const previewArgs = buildLocalSuiteBuilderArgs('<tempStagingDir>', opts, toBuild, playPlan);
      console.log(`[DRY RUN] Local builder invocation: node ${previewArgs.map((a) => (a.includes(' ') ? '"' + a + '"' : a)).join(' ')}`);
    }
    if (leqPreflight.hasLocalSource || leqPreflight.exists) {
      const leqPlan = buildStandaloneLuthierEqRebuildPlan(leqPreflight);
      const leqTestTag = opts.skipTests ? 'SKIPPED (--skip-tests)' : (leqPreflight.hasTests ? 'ENABLED (npm --prefix LuthierEQ test)' : 'NONE');
      console.log(
        `[DRY RUN] Standalone LuthierEQ pipeline: status=${leqPreflight.reason} | tests=${leqTestTag} | fly=${leqPreflight.flyStaticPath}` +
        (leqShouldRebuild
          ? ` | rebuild=sync:www + node ${leqPlan.buildCmd.args.map((a) => (a.includes(' ') ? '"' + a + '"' : a)).join(' ')}`
          : '')
      );
    }
    console.log(
      `[DRY RUN] Electron live smoke gate: ${
        electronVerifyPlan.enabled
          ? `ENABLED (node ${electronVerifyPlan.scriptPath})`
          : electronVerifyPlan.reason
      }`
    );
    if (playPlan.enabled && Array.isArray(playPlan.standaloneTargets) && playPlan.standaloneTargets.length > 0) {
      console.log(`[DRY RUN] Standalone Play AAB build: ${playPlan.standaloneTargets.join(', ')} (via PlayPublisher build: true)`);
    }
    console.log(`[DRY RUN] Fly.io edge publish: ${opts.skipFly ? 'SKIPPED (--skip-fly)' : 'ENABLED (static 6-PWA deploy incl. /luthiereq/ + release binaries + Fly-native manifest.json)'}`);
    console.log(
      `[DRY RUN] Google Play Store publish: ${
        playPlan.enabled
          ? `ENABLED -> track=${playPlan.track} apps=${playPlan.targets.join(',')} (status=${opts.playStatus}, metadata=${opts.syncPlayMetadata ? 'SYNC' : 'OFF'}, serviceAccount=${playPlan.saStatus.clientEmail})`
          : playPlan.reason
      }`
    );
    console.log('[DRY RUN] Zero network pushes or uploads performed.');
    console.log('[DRY RUN] Preview of auto-compiled What\'s New notes:');
    console.log(JSON.stringify(notesMap, null, 2));
    console.log('\nRun without --dry-run to execute full local Suite build, push, Fly.io deploy & Beta Hub publish:');
    console.log('  node scripts/release-wave.js');
    return;
  }

  if (toBuild.length === 0 && !leqQueued && !playPlan.enabled) {
    console.log('\n✓ All targeted Suite apps are already pushed and up to date in manifest.json — nothing to build.');
    return;
  }

  // Verify GitHub CLI auth before building/uploading (unless --skip-github-upload)
  if (!opts.skipGithubUpload) {
    runCmd('gh', ['auth', 'status'], BETA_ROOT);
  }

  // Auto-bump sw.js (and GuitarForge HTML/preload shellSeq) when queued apps still match published swBuild
  let desktopSeqAlreadyBumped = false;
  if (opts.autoBumpSw) {
    console.log('\n=== Step 0: Auto-Bumping SW Cache & Desktop Shell Build Numbers ===');
    for (const t of toBuild) {
      const bumped = bumpSwBuildInRepo(t, manifest, opts);
      if (bumped) {
        if (bumped.bumpedShellSeq != null) desktopSeqAlreadyBumped = true;
        console.log(`  [${t.appId}] Bumped sw.js v${bumped.oldSw} -> v${bumped.nextSw}${bumped.bumpedShellSeq != null ? ` (Desktop shellSeq ${bumped.bumpedShellSeq})` : ''} & committed mirror.`);
      }
    }
  }
  // Ensure Desktop preload.js shellSeq stays aligned with manifest.desktop.win.seq even if sw.js was pre-bumped or --no-bump-sw was passed
  const gfTarget = toBuild.find((t) => t.appId === 'GUITARFORGE');
  if (gfTarget && !opts.skipDesktop && !desktopSeqAlreadyBumped) {
    const gfRepoPath = path.join(PROJECTS_DIR, 'LuthierLab-Architect');
    const seqRes = bumpDesktopShellSeqIfNeeded(gfRepoPath, manifest, opts);
    if (seqRes && seqRes.changed) {
      console.log(`  [DESKTOP_WIN] Bumped Desktop preload.js / live-pillar-updater.js shellSeq ${seqRes.prevSeq} -> ${seqRes.nextSeq}.`);
      try {
        runCmd('git', ['add', 'desktop/preload.js', 'desktop/live-pillar-updater.js'], gfRepoPath);
        runCmd('git', ['commit', '-m', `chore(desktop): bump Desktop shellSeq to ${seqRes.nextSeq}`], gfRepoPath);
        gfTarget.commitsAhead = (gfTarget.commitsAhead || 0) + 1;
        gfTarget.rawCommitsAhead = (gfTarget.rawCommitsAhead || 0) + 1;
        gfTarget.headSha = runCmd('git', ['rev-parse', 'HEAD'], gfRepoPath);
        gfTarget.shortSha = gfTarget.headSha.slice(0, 7);
      } catch (_eCommitSeq) {}
    }
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'll-release-wave-'));
  const stagingDir = path.join(tmpRoot, 'staged-apks');
  fs.mkdirSync(stagingDir, { recursive: true });
  const notesPath = path.join(tmpRoot, 'release-notes.json');
  fs.writeFileSync(notesPath, JSON.stringify(notesMap, null, 2) + '\n');
  const publishedIds = new Set();

  function uploadTargetApk(t) {
    const stagedApk = path.join(stagingDir, t.apkFileName);
    if (!fs.existsSync(stagedApk)) {
      throw new Error(`Expected staged APK missing at ${stagedApk}`);
    }
    ensurePrivateBetaReleaseExists(t.ghRepo, t.appId);
    console.log(`→ Uploading ${t.apkFileName} -> ${t.ghRepo} (${PRIVATE_BETA_TAG})...`);
    runCmd('gh', ['release', 'upload', PRIVATE_BETA_TAG, stagedApk, '--repo', t.ghRepo, '--clobber'], BETA_ROOT);
    console.log(`→ Uploading ${t.apkFileName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
    runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedApk, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
    publishedIds.add(t.appId);
  }

  try {
    if (toBuild.length > 0 && opts.local) {
      // === DEFAULT 100% LOCAL BUILD PIPELINE (0.0 GitHub Actions minutes) ===
      if (!fs.existsSync(LOCAL_BUILDER_SCRIPT)) {
        throw new Error(`Missing local builder script: ${LOCAL_BUILDER_SCRIPT}`);
      }
      const builderArgs = buildLocalSuiteBuilderArgs(stagingDir, opts, toBuild, playPlan);
      console.log('\n=== Step 1: Building Targeted Suite Artifacts Locally Before Push ===');
      execFileSync(process.execPath, builderArgs, {
        cwd: PROJECTS_DIR,
        stdio: 'inherit'
      });

      for (const t of toBuild) {
        const postBuildDirty = runCmd('git', ['status', '--porcelain'], t.repoPath);
        if (postBuildDirty.length > 0) {
          throw new Error(`${t.dir} became dirty during local build:\n${postBuildDirty}`);
        }
      }

      if (electronVerifyPlan.enabled) {
        console.log('\n=== Step 1.5: Running Opt-In Live Electron Boot & EADDRINUSE Smoke Gate (--verify-electron) ===');
        execFileSync(process.execPath, electronVerifyPlan.args, {
          cwd: path.join(PROJECTS_DIR, 'LuthierLab-Architect'),
          stdio: 'inherit'
        });
      }

      if (!opts.skipPush) {
        console.log('\n=== Step 2: Pushing Targeted Repos to origin/main (0 GitHub Actions Triggered, Zero v* Tags) ===');
        for (const t of toBuild) {
          const pushAhead = Math.max(t.commitsAhead || 0, t.rawCommitsAhead || 0);
          if (pushAhead > 0) {
            console.log(`→ Pushing ${t.dir} (${pushAhead} commits ahead) -> ${t.ghRepo} main...`);
            runCmd('git', t.hasUpstream === false ? ['push', '-u', 'origin', 'main'] : ['push', 'origin', 'main'], t.repoPath);
          } else {
            console.log(`= ${t.dir} already pushed to origin/main (${t.shortSha}).`);
          }
        }
      }

      if (!opts.skipGithubUpload) {
        console.log('\n=== Step 3: Uploading Staged APKs, Plugins .ZIP & Desktop .EXE to GitHub Releases ===');
        for (const t of toBuild) {
          uploadTargetApk(t);
        }

        const tfTarget = toBuild.find((t) => t.appId === 'TONEFORGE');
        if (tfTarget && Array.isArray(tfTarget.pluginArtifacts) && !opts.skipPlugins) {
          for (const pSpec of tfTarget.pluginArtifacts) {
            const stagedZip = path.join(stagingDir, pSpec.zipName);
            if (fs.existsSync(stagedZip)) {
              console.log(`→ Uploading ${pSpec.zipName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
              runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedZip, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
            }
          }
        }

        const gfTarget = toBuild.find((t) => t.appId === 'GUITARFORGE');
        if (gfTarget && gfTarget.desktopExeName && !opts.skipDesktop) {
          const stagedExe = path.join(stagingDir, gfTarget.desktopExeName);
          if (fs.existsSync(stagedExe)) {
            console.log(`→ Uploading ${gfTarget.desktopExeName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
            runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedExe, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
          }
        }
      } else {
        for (const t of toBuild) {
          if (fs.existsSync(path.join(stagingDir, t.apkFileName))) publishedIds.add(t.appId);
        }
      }
    } else if (toBuild.length > 0) {
      // === EXPLICIT OPT-IN LEGACY GITHUB ACTIONS MODE (--allow-github-actions) ===
      const siblingTargets = toBuild.filter((t) => t.appId !== 'GUITARFORGE');
      const gfTarget = toBuild.find((t) => t.appId === 'GUITARFORGE');

      async function findTriggeredRunsWithRetry(ghRepo, workflowFile, headSha, retries) {
        const tries = Math.max(1, retries || 1);
        for (let i = 0; i < tries; i++) {
          const raw = runCmd('gh', [
            'run', 'list',
            '--repo', ghRepo,
            '--workflow', workflowFile,
            '--commit', headSha,
            '--limit', '2',
            '--json', 'databaseId,status'
          ], BETA_ROOT, true);
          const runs = raw ? JSON.parse(raw) : [];
          if (runs.length > 0) return runs;
          if (i + 1 < tries) await sleep(5000);
        }
        return [];
      }

      async function harvestTargetApk(t) {
        const run = await waitForWorkflowSuccess(t.ghRepo, t.apkWorkflow, t.headSha, opts);
        const dlDir = path.join(tmpRoot, `dl-${t.appId.toLowerCase()}`);
        fs.mkdirSync(dlDir, { recursive: true });
        runCmd('gh', ['run', 'download', String(run.databaseId), '--repo', t.ghRepo, '-n', t.apkArtifact, '-D', dlDir], BETA_ROOT);
        const builtApk = findFileRecursive(dlDir, 'app-debug.apk') || findFileRecursive(dlDir, 'app-release.apk');
        if (!builtApk) {
          throw new Error(`Downloaded artifact ${t.apkArtifact} for ${t.appId}, but APK was not found`);
        }
        const destApk = path.join(stagingDir, t.apkFileName);
        fs.copyFileSync(builtApk, destApk);
        console.log(`  [${t.appId}] Staged ${t.apkFileName} (${(fs.statSync(destApk).size / 1048576).toFixed(2)} MB)`);
      }

      if (siblingTargets.length > 0) {
        if (!opts.skipPush) {
          console.log('\n=== Phase A1: Pushing Sibling Pillars (zero v* tags) ===');
          for (const t of siblingTargets) {
            if (t.commitsAhead > 0) {
              console.log(`→ Pushing ${t.dir} (${t.commitsAhead} commits ahead) -> ${t.ghRepo} main...`);
              runCmd('git', t.hasUpstream === false ? ['push', '-u', 'origin', 'main'] : ['push', 'origin', 'main'], t.repoPath);
            }
          }
          await sleep(8000);
        }

        console.log(`\n=== Phase A2: Waiting for Sibling APK & Native Plugin Builds (staging in ${stagingDir}) ===`);
        const phaseATasks = siblingTargets.map((t) => harvestTargetApk(t));
        const tfTarget = siblingTargets.find((t) => t.appId === 'TONEFORGE' && t.pluginWorkflow && Array.isArray(t.pluginArtifacts));
        const stagedPluginZips = [];
        if (tfTarget) {
          phaseATasks.push((async () => {
            const pluginRuns = await findTriggeredRunsWithRetry(tfTarget.ghRepo, tfTarget.pluginWorkflow, tfTarget.headSha, 2);
            if (!pluginRuns.length) return;
            const pRun = await waitForWorkflowSuccess(tfTarget.ghRepo, tfTarget.pluginWorkflow, tfTarget.headSha, opts);
            for (const pSpec of tfTarget.pluginArtifacts) {
              const pDlDir = path.join(tmpRoot, `dl-plugin-${pSpec.artifact.toLowerCase()}`);
              fs.mkdirSync(pDlDir, { recursive: true });
              const dlOk = runCmd('gh', ['run', 'download', String(pRun.databaseId), '--repo', tfTarget.ghRepo, '-n', pSpec.artifact, '-D', pDlDir], BETA_ROOT, true);
              if (dlOk === null) continue;
              const builtZip = findFileRecursive(pDlDir, pSpec.zipName);
              if (builtZip) {
                const destZip = path.join(stagingDir, pSpec.zipName);
                fs.copyFileSync(builtZip, destZip);
                stagedPluginZips.push(destZip);
              }
            }
          })());
        }
        await Promise.all(phaseATasks);

        for (const t of siblingTargets) uploadTargetApk(t);
        for (const zPath of stagedPluginZips) {
          runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, zPath, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
        }
      }

      if (gfTarget) {
        if (!opts.skipPush && gfTarget.commitsAhead > 0) {
          runCmd('git', ['push', 'origin', 'main'], gfTarget.repoPath);
          await sleep(10000);
        }
        const phaseBTasks = [harvestTargetApk(gfTarget)];
        if (!opts.skipDesktop && gfTarget.desktopWorkflow) {
          phaseBTasks.push((async () => {
            const deskRuns = await findTriggeredRunsWithRetry(gfTarget.ghRepo, gfTarget.desktopWorkflow, gfTarget.headSha, 2);
            if (!deskRuns.length) return;
            const deskRun = await waitForWorkflowSuccess(gfTarget.ghRepo, gfTarget.desktopWorkflow, gfTarget.headSha, opts);
            const deskDlDir = path.join(tmpRoot, 'dl-desktop-win');
            fs.mkdirSync(deskDlDir, { recursive: true });
            runCmd('gh', ['run', 'download', String(deskRun.databaseId), '--repo', gfTarget.ghRepo, '-n', gfTarget.desktopArtifact, '-D', deskDlDir], BETA_ROOT);
            const builtExe = findFileRecursive(deskDlDir, gfTarget.desktopExeName);
            if (builtExe) {
              fs.copyFileSync(builtExe, path.join(stagingDir, gfTarget.desktopExeName));
            }
          })());
        }
        await Promise.all(phaseBTasks);
        uploadTargetApk(gfTarget);
        if (gfTarget.desktopExeName) {
          const stagedExe = path.join(stagingDir, gfTarget.desktopExeName);
          if (fs.existsSync(stagedExe)) {
            runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedExe, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
          }
        }
      }
    }

    // Rebuild standalone LuthierEQ APK whenever local sw.js is newer than published/on-disk APK (or --force-build)
    if (leqShouldRebuild) {
      const leqPlan = buildStandaloneLuthierEqRebuildPlan(leqPreflight);
      if (!opts.skipTests && leqPreflight.hasTests) {
        console.log('\n=== Standalone LuthierEQ Test Gate: npm test ===');
        if (process.platform === 'win32') {
          execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', 'test'], { cwd: leqPlan.leqDir, stdio: 'inherit' });
        } else {
          execFileSync('npm', ['test'], { cwd: leqPlan.leqDir, stdio: 'inherit' });
        }
      }
      console.log(
        `\n=== Standalone LuthierEQ Build: sync:www + build-apk.js --beta --version-code ${leqPlan.versionCode} ` +
        `(sw v${leqPreflight.pubSwBuild} -> v${leqPreflight.localSwBuild}) ===`
      );
      const rebuiltLeq = rebuildStandaloneLuthierEqApk(manifest, {
        only: opts.only,
        forceBuild: opts.forceBuild,
        dryRun: false
      });
      if (rebuiltLeq.rebuilt && rebuiltLeq.after && rebuiltLeq.after.info) {
        console.log(
          `  [LUTHIER_EQ] Rebuilt ${STANDALONE_LUTHIER_EQ.apkFileName} ` +
          `(vc${rebuiltLeq.after.info.androidVersionCode}, sw v${rebuiltLeq.after.info.swBuild}, ${rebuiltLeq.after.info.sizeMb} MB).`
        );
      }
    }

    // Auto-stage standalone LuthierEQ APK whenever present and newer than manifest.apps.LUTHIER_EQ
    const leqStaged = stageStandaloneLuthierEqApk(stagingDir, manifest, { only: opts.only });
    if (leqStaged.staged) {
      console.log(
        `  [LUTHIER_EQ] Auto-staged standalone ${STANDALONE_LUTHIER_EQ.apkFileName} ` +
        `(vc${leqStaged.info.androidVersionCode}, sw v${leqStaged.info.swBuild}, ${leqStaged.info.sizeMb} MB, ${leqStaged.info.sha256}).`
      );
      if (!opts.skipGithubUpload) {
        console.log(`→ Uploading ${STANDALONE_LUTHIER_EQ.apkFileName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
        runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, leqStaged.destPath, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
      }
      publishedIds.add(STANDALONE_LUTHIER_EQ.appId);
    }

    // Final Beta Hub Sync: Sync manifest.json, graduate published apps out of upcoming-details.json, sync upcoming, commit & push
    console.log('\n=== Final Sync: manifest.json, Upcoming Graduation & Pushing LuthierLabs-Beta ===');
    const syncOut = runCmd('node', ['scripts/sync-manifest.js', '--apk-dir', stagingDir, '--notes', notesPath], BETA_ROOT);
    console.log(syncOut);
    const syncedManifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const refreshedTargets = SUITE_WAVE_ORDER
      .filter((s) => !opts.only || opts.only.has(s.appId))
      .map((s) => inspectRepoGitState(s, syncedManifest));
    for (const rt of refreshedTargets) {
      if (rt.commitsAhead === 0 && rt.pubSwBuild != null && rt.localSwBuild != null && rt.pubSwBuild >= rt.localSwBuild) {
        publishedIds.add(rt.appId);
      }
    }
    const leqPubApp = syncedManifest.apps && syncedManifest.apps[STANDALONE_LUTHIER_EQ.appId];
    const leqLocalSw = parseSwBuildFromFile(path.join(PROJECTS_DIR, STANDALONE_LUTHIER_EQ.dir, 'sw.js'));
    if (leqPubApp && leqPubApp.swBuild != null && leqLocalSw != null && +leqPubApp.swBuild >= leqLocalSw) {
      publishedIds.add(STANDALONE_LUTHIER_EQ.appId);
    }
    graduatePublishedUpcomingDetails(publishedIds);
    const upOut = runCmd('node', ['scripts/sync-upcoming.js'], BETA_ROOT);
    console.log(upOut);

    const betaDirty = runCmd('git', ['status', '--porcelain', '--', 'manifest.json', 'index.html', 'upcoming-details.json'], BETA_ROOT);
    if (betaDirty) {
      runCmd('git', ['add', 'manifest.json', 'index.html', 'upcoming-details.json'], BETA_ROOT);
      const stagedBeta = runCmd('git', ['diff', '--cached', '--name-only'], BETA_ROOT);
      if (stagedBeta) {
        runCmd('git', ['commit', '-m', `chore(beta): publish Suite APK release wave (${Array.from(publishedIds).join(', ')})`], BETA_ROOT);
        runCmd('git', ['push', 'origin', 'main'], BETA_ROOT);
        console.log('✓ LuthierLabs-Beta manifest.json, index.html & upcoming-details.json committed and pushed to origin/main!');
      } else {
        console.log('= LuthierLabs-Beta release files unchanged after staging.');
      }
    } else {
      console.log('= LuthierLabs-Beta already clean.');
    }

    if (!opts.skipFly) {
      console.log('\n=== Final Fly.io Edge Publish: 5 Static PWAs + Release Binaries + Fly-Native manifest.json ===');
      const { publishFlyWave } = require('./publish-fly-wave');
      const flyRes = await publishFlyWave({
        apkDir: stagingDir,
        notesPath,
        skipDeploy: false,
        skipBinaries: false,
        syncLocalManifest: false
      });
      console.log(`✓ Fly.io edge wave live at ${flyRes.baseUrl} (deployedStatic=${flyRes.deployedStatic}, binaries=${flyRes.uploadedBinaries.length}, manifestPublished=${flyRes.manifestPublished})`);
    }

    if (playPlan.enabled) {
      console.log(`\n=== Final Google Play Console Publish: track=${playPlan.track} (${playPlan.targets.join(', ')}) ===`);
      const playCalls = buildWavePlayPublishCalls(playPlan, opts, notesMap);
      for (const playCallOpts of playCalls) {
        const playRes = await PlayPublisher.runGooglePlayPublish(playCallOpts);
        for (const r of playRes.published) {
          console.log(
            `✓ [Play Store] ${r.appId} (${r.packageName}) vc${r.versionCode} -> track=${r.track} status=${r.releaseStatus}` +
            (r.changesNotSentForReview ? ' (changesNotSentForReview=true)' : '') +
            ` editId=${r.editId}`
          );
        }
      }
    } else {
      console.log(`\n[Play Store] ${playPlan.reason}`);
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_e) {}
  }
}

module.exports = {
  SUITE_WAVE_ORDER,
  STANDALONE_LUTHIER_EQ,
  ELECTRON_VERIFY_SCRIPT,
  ALIAS_MAP,
  parseArgs,
  resolveWavePlayTargets,
  buildLocalSuiteBuilderArgs,
  buildElectronVerifyPlan,
  buildWavePlayPublishCalls,
  inspectStandaloneLuthierEqApk,
  inspectStandaloneLuthierEqReadiness,
  buildStandaloneLuthierEqRebuildPlan,
  rebuildStandaloneLuthierEqApk,
  stageStandaloneLuthierEqApk,
  buildReleaseNotesMap,
  bumpSwBuildInRepo,
  graduatePublishedUpcomingDetails,
  isMetaOnlyFilePath,
  parseNonMetaGitCommitBlocks,
  readGitCommitsAheadList
};

if (require.main === module) {
  main().catch((err) => {
    console.error('\n[RELEASE WAVE ERROR]', err && err.message ? err.message : err);
    process.exit(1);
  });
}
