#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs 5-App Suite — 1-Command Release Wave Publisher (`scripts/release-wave.js`)
 *
 * Defaults to 100% LOCAL BUILD MODE (`opts.local = true`, 0.0 GitHub Actions billable minutes):
 *   1. Verifies clean git working trees (`main`, `behind=0`) across targeted Suite repos.
 *   2. Invokes `LuthierLab-Architect/scripts/build-suite-local.js` locally BEFORE pushing
 *      (signing APKs with the unified upload keystore, compiling VST3/CLAP plugins `.ZIP`,
 *      and packaging the 5-App Windows NSIS `.EXE` installer).
 *   3. Pushes `origin main` in dependency order (4 sibling apps first, `LuthierLab-Architect` last;
 *      NEVER `v*` git tags, and 0 GitHub Actions triggered since workflows are `workflow_dispatch`-only).
 *   4. Uploads (`gh release upload --clobber`) staged `.APK`s to both private `beta-1.1.0` and
 *      public `luthierlabsllc/luthierlabs-beta` `v1.1.0`, plus `ToneForgeStudio-Plugins-Windows.zip`
 *      and `LuthierLabs-Studio-Setup-v1.1.0-x64.exe` to public `v1.1.0`.
 *   5. Runs `scripts/sync-manifest.js`, graduates published apps out of `upcoming-details.json`,
 *      runs `scripts/sync-upcoming.js`, and commits + pushes `LuthierLabs-Beta` `main`.
 *
 * Remote GitHub Actions polling is ONLY used if `--allow-github-actions` is explicitly passed.
 *
 * Usage:
 *   node scripts/release-wave.js --dry-run
 *   node scripts/release-wave.js
 *   node scripts/release-wave.js --skip-desktop
 *   node scripts/release-wave.js --only EARFORGE,PRECISION_STROBE
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BETA_ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.resolve(BETA_ROOT, '..');
const LOCAL_BUILDER_SCRIPT = path.join(PROJECTS_DIR, 'LuthierLab-Architect', 'scripts', 'build-suite-local.js');
const MANIFEST_PATH = path.join(BETA_ROOT, 'manifest.json');
const DETAILS_PATH = path.join(BETA_ROOT, 'upcoming-details.json');
const PUBLIC_BETA_REPO = 'luthierlabsllc/luthierlabs-beta';
const PUBLIC_BETA_TAG = 'v1.1.0';
const PRIVATE_BETA_TAG = 'beta-1.1.0';

// Ordered intentionally: 4 sibling pillars push FIRST; LuthierLab-Architect pushes LAST.
const SUITE_WAVE_ORDER = [
  {
    appId: 'EARFORGE',
    dir: 'EarForge-Gym',
    ghRepo: 'luthierlabsllc/earforge-gym',
    apkWorkflow: 'build-apk.yml',
    apkArtifact: 'EarForge-Gym-Android-APK',
    apkFileName: 'EarForge-GoldenEarGym-v1.1.0.apk'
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
  EF: 'EARFORGE',
  EARFORGE: 'EARFORGE'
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
    if (!SUITE_WAVE_ORDER.some((s) => s.appId === id)) {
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
    forceBuild: false,
    pollIntervalMs: 15000,
    timeoutMinutes: 35,
    only: null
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

function buildLocalSuiteBuilderArgs(stagingDir, opts, toBuild) {
  const args = [LOCAL_BUILDER_SCRIPT, '--staging-dir', stagingDir];
  if (Array.isArray(toBuild) && toBuild.length > 0) {
    if (toBuild.length < SUITE_WAVE_ORDER.length) {
      args.push('--only', toBuild.map((t) => t.appId).join(','));
    }
  } else if (opts && opts.only && opts.only.size > 0 && opts.only.size < SUITE_WAVE_ORDER.length) {
    args.push('--only', Array.from(opts.only).join(','));
  }
  if (opts && opts.skipDesktop) args.push('--skip-desktop');
  if (opts && opts.skipPlugins) args.push('--skip-plugins');
  if (opts && opts.skipTests) args.push('--skip-tests');
  return args;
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
    throw new Error(`${bin} ${args.join(' ')} failed${stderr ? ': ' + stderr : (stdout ? ': ' + stdout : '')}`);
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

function readGitCommitsAheadList(repoPath) {
  const raw = runCmd('git', ['log', 'origin/main..HEAD', '--pretty=format:%s'], repoPath, true);
  if (!raw) return [];
  return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function inspectRepoGitState(spec, manifest) {
  const repoPath = path.join(PROJECTS_DIR, spec.dir);
  if (!fs.existsSync(repoPath)) {
    throw new Error(`Missing sibling repo directory: ${repoPath}`);
  }
  const branch = runCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
  const headSha = runCmd('git', ['rev-parse', 'HEAD'], repoPath);
  const dirty = runCmd('git', ['status', '--porcelain'], repoPath);
  const counts = runCmd('git', ['rev-list', '--left-right', '--count', 'origin/main...HEAD'], repoPath);
  const [behindStr, aheadStr] = (counts || '0\t0').split(/\s+/);
  const commitsBehind = parseInt(behindStr, 10) || 0;
  const commitsAhead = parseInt(aheadStr, 10) || 0;
  const aheadSubjects = commitsAhead > 0 ? readGitCommitsAheadList(repoPath) : [];
  const localSwBuild = parseSwBuildFromFile(path.join(repoPath, 'sw.js'));
  const pubApp = manifest.apps && manifest.apps[spec.appId];
  const pubHist = (pubApp && Array.isArray(pubApp.releaseHistory)) ? pubApp.releaseHistory : [];
  const pubSwBuild = pubApp && pubApp.swBuild != null
    ? +pubApp.swBuild
    : (pubHist.length ? pubHist[pubHist.length - 1].swBuild : null);
  return {
    ...spec,
    repoPath,
    branch,
    headSha,
    shortSha: headSha.slice(0, 7),
    isClean: dirty.length === 0,
    dirtySummary: dirty,
    commitsBehind,
    commitsAhead,
    aheadSubjects,
    localSwBuild,
    pubSwBuild
  };
}

function buildReleaseNotesMap(details, targets) {
  const apps = (details && details.apps) || {};
  const notesMap = {
    ALL: ['Synced LuthierLabs 5-App Suite ecosystem & Studio Brass 2.0 cross-app bridge'],
    DESKTOP_WIN: [
      'Updated 5-App Quartet Desktop Workstation with latest Suite web bundles & low-latency bridge'
    ]
  };
  for (const t of targets) {
    const curatedItems = Array.isArray(apps[t.appId]) ? apps[t.appId] : [];
    let bullets = curatedItems
      .slice(0, 4)
      .map((it) => String(it.title || '').replace(/\s+/g, ' ').trim().slice(0, 118))
      .filter(Boolean);
    if (!bullets.length && Array.isArray(t.aheadSubjects) && t.aheadSubjects.length) {
      bullets = t.aheadSubjects
        .slice(0, 4)
        .map((s) => s.replace(/^[a-z]+(\([^)]+\))?:\s*/i, '').trim().slice(0, 118))
        .filter(Boolean);
    }
    if (bullets.length) notesMap[t.appId] = bullets;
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

function graduatePublishedUpcomingDetails(publishedAppIds) {
  if (!fs.existsSync(DETAILS_PATH) || !publishedAppIds.size) return;
  try {
    const cur = JSON.parse(fs.readFileSync(DETAILS_PATH, 'utf8'));
    if (cur && cur.apps && typeof cur.apps === 'object') {
      for (const id of publishedAppIds) {
        delete cur.apps[id];
      }
    }
    const remainingIds = new Set(Object.keys((cur && cur.apps) || {}).filter((k) => Array.isArray(cur.apps[k]) && cur.apps[k].length > 0));
    if (Array.isArray(cur.latestHighlights)) {
      cur.latestHighlights = remainingIds.size === 0
        ? []
        : cur.latestHighlights.filter((h) => h && h.appId && remainingIds.has(h.appId));
    }
    if (remainingIds.size === 0) {
      cur.releaseWindow = 'Queued for Next Build Wave';
    }
    fs.writeFileSync(DETAILS_PATH, JSON.stringify(cur, null, 2) + '\n');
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

  const notesMap = buildReleaseNotesMap(details, targets);

  console.log('=== LuthierLabs 5-App Suite Release Wave Preflight ===');
  console.log(`Build Mode: ${opts.local ? '100% LOCAL PC BUILD (0.0 GitHub Actions min)' : 'REMOTE GITHUB ACTIONS (--allow-github-actions)'}`);
  for (const t of targets) {
    console.log(
      `• ${t.appId.padEnd(16)} | ${t.dir.padEnd(22)} | ${t.branch}@${t.shortSha} | ` +
      `ahead=${t.commitsAhead} behind=${t.commitsBehind} | sw v${t.pubSwBuild} -> v${t.localSwBuild} | ` +
      `${t.isClean ? 'CLEAN' : 'DIRTY'} | ${t.apkFileName}`
    );
    if (!t.isClean) {
      throw new Error(`${t.dir} has uncommitted changes:\n${t.dirtySummary}`);
    }
    if (t.branch !== 'main') {
      throw new Error(`${t.dir} is on branch "${t.branch}" (expected "main")`);
    }
    if (t.commitsBehind > 0) {
      throw new Error(`${t.dir} is ${t.commitsBehind} commit(s) behind origin/main — rebase before releasing.`);
    }
  }

  const toBuild = targets.filter((t) =>
    opts.forceBuild ||
    t.commitsAhead > 0 ||
    opts.skipPush ||
    (t.localSwBuild && t.pubSwBuild && t.localSwBuild > t.pubSwBuild)
  );

  if (opts.dryRun) {
    console.log(`\n[DRY RUN] Apps queued to build & publish: ${toBuild.length ? toBuild.map((t) => t.appId).join(', ') : 'NONE (all up to date)'}`);
    if (opts.local && toBuild.length > 0) {
      const previewArgs = buildLocalSuiteBuilderArgs('<tempStagingDir>', opts, toBuild);
      console.log(`[DRY RUN] Local builder invocation: node ${previewArgs.map((a) => (a.includes(' ') ? '"' + a + '"' : a)).join(' ')}`);
    }
    console.log('[DRY RUN] Zero network pushes or uploads performed.');
    console.log('[DRY RUN] Preview of auto-compiled What\'s New notes:');
    console.log(JSON.stringify(notesMap, null, 2));
    console.log('\nRun without --dry-run to execute full local Suite build, push & Beta Hub publish:');
    console.log('  node scripts/release-wave.js');
    return;
  }

  if (toBuild.length === 0) {
    console.log('\n✓ All targeted Suite apps are already pushed and up to date in manifest.json — nothing to build.');
    return;
  }

  // Verify GitHub CLI auth before building/uploading
  runCmd('gh', ['auth', 'status'], BETA_ROOT);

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
    if (opts.local) {
      // === DEFAULT 100% LOCAL BUILD PIPELINE (0.0 GitHub Actions minutes) ===
      if (!fs.existsSync(LOCAL_BUILDER_SCRIPT)) {
        throw new Error(`Missing local builder script: ${LOCAL_BUILDER_SCRIPT}`);
      }
      const builderArgs = buildLocalSuiteBuilderArgs(stagingDir, opts, toBuild);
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

      if (!opts.skipPush) {
        console.log('\n=== Step 2: Pushing Targeted Repos to origin/main (0 GitHub Actions Triggered, Zero v* Tags) ===');
        for (const t of toBuild) {
          if (t.commitsAhead > 0) {
            console.log(`→ Pushing ${t.dir} (${t.commitsAhead} commits ahead) -> ${t.ghRepo} main...`);
            runCmd('git', ['push', 'origin', 'main'], t.repoPath);
          } else {
            console.log(`= ${t.dir} already pushed to origin/main (${t.shortSha}).`);
          }
        }
      }

      console.log('\n=== Step 3: Uploading Staged APKs, Plugins .ZIP & Desktop .EXE ===');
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
              runCmd('git', ['push', 'origin', 'main'], t.repoPath);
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
    graduatePublishedUpcomingDetails(publishedIds);
    const upOut = runCmd('node', ['scripts/sync-upcoming.js'], BETA_ROOT);
    console.log(upOut);

    const betaDirty = runCmd('git', ['status', '--porcelain'], BETA_ROOT);
    if (betaDirty) {
      runCmd('git', ['add', 'manifest.json', 'index.html', 'upcoming-details.json'], BETA_ROOT);
      runCmd('git', ['commit', '-m', `chore(beta): publish Suite APK release wave (${Array.from(publishedIds).join(', ')})`], BETA_ROOT);
      runCmd('git', ['push', 'origin', 'main'], BETA_ROOT);
      console.log('✓ LuthierLabs-Beta manifest.json, index.html & upcoming-details.json committed and pushed to origin/main!');
    } else {
      console.log('= LuthierLabs-Beta already clean.');
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_e) {}
  }
}

module.exports = {
  SUITE_WAVE_ORDER,
  ALIAS_MAP,
  parseArgs,
  buildLocalSuiteBuilderArgs,
  buildReleaseNotesMap,
  graduatePublishedUpcomingDetails
};

if (require.main === module) {
  main().catch((err) => {
    console.error('\n[RELEASE WAVE ERROR]', err && err.message ? err.message : err);
    process.exit(1);
  });
}
