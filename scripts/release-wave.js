#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs 5-App Suite — 1-Command Release Wave Publisher (`scripts/release-wave.js`)
 *
 * Automates the full Standing Rule release pipeline across all 5 Suite repositories:
 *   1. Verifies clean git working trees across all 5 Suite repos (pushing 4 sibling apps first
 *      and `LuthierLab-Architect` last so `build-desktop.yml` bundles fresh sibling `main` tips).
 *   2. Pushes `origin main` (NEVER `v*` git tags, which are reserved for Store `.AAB` workflows).
 *   3. Polls `build-apk.yml` GitHub Actions runs on each repo's `HEAD` SHA until green, and
 *      downloads + renames each `app-debug.apk` to its exact `manifest.json` filename.
 *   4. Optionally harvests `LuthierLabs-Studio-Setup-v1.1.0-x64.exe` if `build-desktop.yml`
 *      triggered on `LuthierLab-Architect` (disable with `--skip-desktop`).
 *   5. Uploads (`--clobber`) every APK to both its private `beta-1.1.0` release AND the public
 *      `luthierlabsllc/luthierlabs-beta` `v1.1.0` release.
 *   6. Runs `scripts/sync-manifest.js`, graduates published apps out of `upcoming-details.json`,
 *      runs `scripts/sync-upcoming.js`, and commits & pushes `LuthierLabs-Beta`.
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
const MANIFEST_PATH = path.join(BETA_ROOT, 'manifest.json');
const DETAILS_PATH = path.join(BETA_ROOT, 'upcoming-details.json');
const PUBLIC_BETA_REPO = 'luthierlabsllc/luthierlabs-beta';
const PUBLIC_BETA_TAG = 'v1.1.0';
const PRIVATE_BETA_TAG = 'beta-1.1.0';

// Ordered intentionally: 4 sibling pillars push FIRST; LuthierLab-Architect pushes LAST so
// `build-desktop.yml` checks out the freshly pushed sibling `main` branches.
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
    apkFileName: 'ToneForge-NeuralStudio-v1.1.0.apk'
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

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    skipPush: false,
    skipDesktop: false,
    pollIntervalMs: 15000,
    timeoutMinutes: 35,
    only: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--skip-push') opts.skipPush = true;
    else if (a === '--skip-desktop') opts.skipDesktop = true;
    else if (a === '--only' && argv[i + 1]) {
      const resolved = argv[++i]
        .split(',')
        .map((s) => s.trim().toUpperCase().replace(/[^A-Z_]/g, ''))
        .map((s) => ALIAS_MAP[s] || s)
        .filter(Boolean);
      opts.only = new Set(resolved);
    } else if (a === '--timeout-min' && argv[i + 1]) {
      opts.timeoutMinutes = Math.max(5, parseInt(argv[++i], 10) || 35);
    }
  }
  return opts;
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

  const toBuild = targets.filter((t) => t.commitsAhead > 0 || opts.skipPush || (t.localSwBuild && t.pubSwBuild && t.localSwBuild > t.pubSwBuild));

  if (opts.dryRun) {
    console.log(`\n[DRY RUN] Apps queued to build & publish: ${toBuild.length ? toBuild.map((t) => t.appId).join(', ') : 'NONE (all up to date)'}`);
    console.log('[DRY RUN] Zero network pushes or uploads performed.');
    console.log('[DRY RUN] Preview of auto-compiled What\'s New notes:');
    console.log(JSON.stringify(notesMap, null, 2));
    console.log('\nRun without --dry-run to execute full Suite push, APK harvest & Beta Hub publish:');
    console.log('  node scripts/release-wave.js');
    return;
  }

  if (toBuild.length === 0) {
    console.log('\n✓ All targeted Suite apps are already pushed and up to date in manifest.json — nothing to build.');
    return;
  }

  // Verify GitHub CLI auth before pushing anything
  runCmd('gh', ['auth', 'status'], BETA_ROOT);

  // Step 1: Push origin/main in dependency order (siblings first, LuthierLab-Architect last; NEVER v* tags)
  if (!opts.skipPush) {
    console.log('\n=== Step 1: Pushing main branches (zero v* tags) ===');
    for (const t of toBuild) {
      if (t.commitsAhead > 0) {
        console.log(`→ Pushing ${t.dir} (${t.commitsAhead} commits ahead) -> ${t.ghRepo} main...`);
        runCmd('git', ['push', 'origin', 'main'], t.repoPath);
      } else {
        console.log(`= ${t.dir} already pushed to origin/main (${t.shortSha}).`);
      }
    }
  }

  // Give GitHub Actions 8s to register push webhook runs
  await sleep(8000);

  // Step 2: Poll all APK workflows in parallel and stage artifacts
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'll-release-wave-'));
  const stagingDir = path.join(tmpRoot, 'staged-apks');
  fs.mkdirSync(stagingDir, { recursive: true });
  const notesPath = path.join(tmpRoot, 'release-notes.json');
  fs.writeFileSync(notesPath, JSON.stringify(notesMap, null, 2) + '\n');

  console.log(`\n=== Step 2: Waiting for GitHub Actions APK Builds (staging in ${stagingDir}) ===`);
  await Promise.all(toBuild.map(async (t) => {
    const run = await waitForWorkflowSuccess(t.ghRepo, t.apkWorkflow, t.headSha, opts);
    const dlDir = path.join(tmpRoot, `dl-${t.appId.toLowerCase()}`);
    fs.mkdirSync(dlDir, { recursive: true });
    runCmd('gh', ['run', 'download', String(run.databaseId), '--repo', t.ghRepo, '-n', t.apkArtifact, '-D', dlDir], BETA_ROOT);
    const builtApk = findFileRecursive(dlDir, 'app-debug.apk');
    if (!builtApk) {
      throw new Error(`Downloaded artifact ${t.apkArtifact} for ${t.appId}, but app-debug.apk was not found`);
    }
    const destApk = path.join(stagingDir, t.apkFileName);
    fs.copyFileSync(builtApk, destApk);
    console.log(`  [${t.appId}] Staged ${t.apkFileName} (${(fs.statSync(destApk).size / 1048576).toFixed(2)} MB)`);
  }));

  // Optional Desktop Windows .EXE harvest if triggered on LuthierLab-Architect
  const gfTarget = toBuild.find((t) => t.appId === 'GUITARFORGE' && t.desktopWorkflow);
  if (gfTarget && !opts.skipDesktop) {
    const deskCheckRaw = runCmd('gh', [
      'run', 'list',
      '--repo', gfTarget.ghRepo,
      '--workflow', gfTarget.desktopWorkflow,
      '--commit', gfTarget.headSha,
      '--limit', '2',
      '--json', 'databaseId,status'
    ], BETA_ROOT, true);
    const deskRuns = deskCheckRaw ? JSON.parse(deskCheckRaw) : [];
    if (deskRuns.length > 0) {
      console.log(`\n=== Step 2b: Waiting for Windows Desktop Installer (${gfTarget.desktopExeName}) ===`);
      const deskRun = await waitForWorkflowSuccess(gfTarget.ghRepo, gfTarget.desktopWorkflow, gfTarget.headSha, opts);
      const deskDlDir = path.join(tmpRoot, 'dl-desktop-win');
      fs.mkdirSync(deskDlDir, { recursive: true });
      runCmd('gh', ['run', 'download', String(deskRun.databaseId), '--repo', gfTarget.ghRepo, '-n', gfTarget.desktopArtifact, '-D', deskDlDir], BETA_ROOT);
      const builtExe = findFileRecursive(deskDlDir, gfTarget.desktopExeName);
      if (builtExe) {
        const destExe = path.join(stagingDir, gfTarget.desktopExeName);
        fs.copyFileSync(builtExe, destExe);
        console.log(`  [DESKTOP_WIN] Staged ${gfTarget.desktopExeName} (${(fs.statSync(destExe).size / 1048576).toFixed(2)} MB)`);
      }
    }
  }

  // Step 3: Upload (--clobber) to private beta-1.1.0 + public luthierlabs-beta v1.1.0
  console.log('\n=== Step 3: Uploading APKs to Private beta-1.1.0 & Public luthierlabs-beta v1.1.0 ===');
  const publishedIds = new Set();
  for (const t of toBuild) {
    const stagedApk = path.join(stagingDir, t.apkFileName);
    if (!fs.existsSync(stagedApk)) continue;
    ensurePrivateBetaReleaseExists(t.ghRepo, t.appId);
    console.log(`→ Uploading ${t.apkFileName} -> ${t.ghRepo} (${PRIVATE_BETA_TAG})...`);
    runCmd('gh', ['release', 'upload', PRIVATE_BETA_TAG, stagedApk, '--repo', t.ghRepo, '--clobber'], BETA_ROOT);
    console.log(`→ Uploading ${t.apkFileName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
    runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedApk, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
    publishedIds.add(t.appId);
  }

  if (gfTarget && gfTarget.desktopExeName) {
    const stagedExe = path.join(stagingDir, gfTarget.desktopExeName);
    if (fs.existsSync(stagedExe)) {
      console.log(`→ Uploading ${gfTarget.desktopExeName} -> ${PUBLIC_BETA_REPO} (${PUBLIC_BETA_TAG})...`);
      runCmd('gh', ['release', 'upload', PUBLIC_BETA_TAG, stagedExe, '--repo', PUBLIC_BETA_REPO, '--clobber'], BETA_ROOT);
    }
  }

  // Step 4: Sync manifest.json, graduate published apps out of upcoming-details.json, sync upcoming, commit & push
  console.log('\n=== Step 4: Syncing manifest.json & Pushing LuthierLabs-Beta ===');
  const syncOut = runCmd('node', ['scripts/sync-manifest.js', '--apk-dir', stagingDir, '--notes', notesPath], BETA_ROOT);
  console.log(syncOut);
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
}

main().catch((err) => {
  console.error('\n[RELEASE WAVE ERROR]', err && err.message ? err.message : err);
  process.exit(1);
});
