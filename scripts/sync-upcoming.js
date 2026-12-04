#!/usr/bin/env node
'use strict';

/**
 * LuthierLabs Beta — Future / Staged Updates Sync (`scripts/sync-upcoming.js`)
 *
 * Inspects local unpushed git commits (`origin/main..HEAD`) and `sw.js` build numbers
 * across all 5 Suite repositories, combines them with curated detailed descriptions in
 * `upcoming-details.json`, and writes `manifest.upcomingUpdates` into `manifest.json`.
 *
 * Automatically omits any app whose local `sw.js` build is already published in `manifest.json`
 * and has 0 unpushed commits, so staged previews never linger after release.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.resolve(ROOT, '..');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');
const DETAILS_PATH = path.join(ROOT, 'upcoming-details.json');

const SUITE_REPOS = [
  { appId: 'TONEFORGE', dir: 'ToneForge-Studio' },
  { appId: 'FRETFORGE', dir: 'GuitarTutor-Coach' },
  { appId: 'GUITARFORGE', dir: 'LuthierLab-Architect' },
  { appId: 'PRECISION_STROBE', dir: 'PrecisionStrobe-Tuner' },
  { appId: 'EARFORGE', dir: 'EarForge-Gym' }
];

function parseSwBuild(swPath) {
  if (!fs.existsSync(swPath)) return null;
  const src = fs.readFileSync(swPath, 'utf8');
  const m = src.match(/CACHE_NAME\s*=\s*['"][^'"]*?-v(\d+)['"]/);
  return m ? parseInt(m[1], 10) : null;
}

function readGitCommitsAhead(repoPath) {
  try {
    const out = execFileSync('git', ['-C', repoPath, 'log', 'origin/main..HEAD', '--pretty=format:%h|%cI|%s'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (!out) return [];
    return out.split(/\r?\n/).filter(Boolean).map((line) => {
      const [hash, dateIso, ...rest] = line.split('|');
      return { hash: hash.trim(), dateIso: (dateIso || '').trim(), subject: rest.join('|').trim() };
    });
  } catch {
    return [];
  }
}

function syncUpcoming() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const curated = fs.existsSync(DETAILS_PATH) ? JSON.parse(fs.readFileSync(DETAILS_PATH, 'utf8')) : { apps: {} };
  const stagedApps = {};
  let totalItems = 0;

  for (const spec of SUITE_REPOS) {
    const repoPath = path.join(PROJECTS_DIR, spec.dir);
    if (!fs.existsSync(repoPath)) continue;
    const commits = readGitCommitsAhead(repoPath);
    const localSwBuild = parseSwBuild(path.join(repoPath, 'sw.js'));
    const pubApp = manifest.apps && manifest.apps[spec.appId];
    const pubHist = (pubApp && Array.isArray(pubApp.releaseHistory)) ? pubApp.releaseHistory : [];
    const pubLatestSw = pubApp && pubApp.swBuild != null
      ? +pubApp.swBuild
      : (pubHist.length && pubHist[pubHist.length - 1].swBuild != null ? +pubHist[pubHist.length - 1].swBuild : null);

    const hasUnbuiltSw = localSwBuild != null && pubLatestSw != null && localSwBuild > pubLatestSw;
    if (!commits.length && !hasUnbuiltSw) {
      continue;
    }

    const curatedItems = (curated.apps && Array.isArray(curated.apps[spec.appId])) ? curated.apps[spec.appId] : [];
    const items = curatedItems.length
      ? curatedItems
      : commits.map((c) => ({
          tag: 'STAGED COMMIT',
          title: c.subject.replace(/^[a-z]+(\([^)]+\))?:\s*/i, ''),
          detail: `Committed locally (${c.hash}) and queued for the next APK build.`
        }));

    if (!items.length) continue;

    stagedApps[spec.appId] = {
      commitsAhead: commits.length,
      commits: commits.map((c) => ({ hash: c.hash, dateIso: c.dateIso, subject: c.subject })),
      publishedSwBuild: pubLatestSw,
      targetSwBuild: localSwBuild,
      updatedAt: (commits[0] && commits[0].dateIso) || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      items
    };
    totalItems += items.length;
  }

  manifest.upcomingUpdates = {
    updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    releaseWindow: curated.releaseWindow || 'Queued for Next Build Wave',
    highlightsTitle: curated.highlightsTitle || '🆕 LATEST STAGED WAVE — NEXT-LEVEL UX, LIVE AUDIO & SUITE HIGHLIGHTS',
    summary: curated.summary || 'Completed and verified locally — awaiting next CI build & release upload.',
    latestHighlights: Array.isArray(curated.latestHighlights) ? curated.latestHighlights : [],
    totalItems,
    apps: stagedApps
  };

  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Synced upcomingUpdates into manifest.json: ${Object.keys(stagedApps).length} apps, ${totalItems} staged feature summaries.`);
  return manifest.upcomingUpdates;
}

if (require.main === module) {
  syncUpcoming();
}

module.exports = { syncUpcoming };
