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
const { normalizeCuratedAppItems } = require('./sync-manifest');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.resolve(ROOT, '..');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');
const DETAILS_PATH = path.join(ROOT, 'upcoming-details.json');

const SUITE_REPOS = [
  { appId: 'TONEFORGE', dir: 'ToneForge-Studio' },
  { appId: 'FRETFORGE', dir: 'GuitarTutor-Coach' },
  { appId: 'GUITARFORGE', dir: 'LuthierLab-Architect' },
  { appId: 'PRECISION_STROBE', dir: 'PrecisionStrobe-Tuner' },
  { appId: 'LLABS_STUDIO', dir: 'LLabsSTUDIO' },
  { appId: 'LUTHIER_EQ', dir: 'LuthierEQ', standaloneSwGated: true }
];

function parseSwBuild(swPath) {
  if (!fs.existsSync(swPath)) return null;
  const src = fs.readFileSync(swPath, 'utf8');
  const m = src.match(/CACHE_NAME\s*=\s*['"][^'"]*?-v(\d+)['"]/);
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

function parseNonMetaCommitLogBlocks(out) {
  if (!out) return [];
  const blocks = String(out).split('===COMMIT===').map((b) => b.trim()).filter(Boolean);
  const results = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const [hash, dateIso, ...rest] = lines[0].split('|');
    const subject = rest.join('|').trim();
    const files = lines.slice(1);
    const hasAppCodeChange = files.length === 0 || files.some((fp) => !isMetaOnlyFilePath(fp));
    if (!hasAppCodeChange) continue;
    if (/^(?:SW cache v\d+\s*\+\s*www mirror sync|chore\(sw\):|chore\(release\): bump SW)/i.test(subject)) continue;
    results.push({ hash: (hash || '').trim(), dateIso: (dateIso || '').trim(), subject });
  }
  return results;
}

function readGitCommitsAhead(repoPath) {
  try {
    const out = execFileSync(
      'git',
      ['-C', repoPath, '-c', 'core.quotepath=false', 'log', 'origin/main..HEAD', '--pretty=format:===COMMIT===%h|%cI|%s', '--name-only'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    return parseNonMetaCommitLogBlocks(out);
  } catch {
    return [];
  }
}

function readGitCommitsSincePublished(repoPath, pubUpdatedAtIso) {
  const pubMs = pubUpdatedAtIso ? Date.parse(pubUpdatedAtIso) : NaN;
  if (!Number.isFinite(pubMs)) return [];
  const sinceIso = new Date(pubMs + 90 * 1000).toISOString();
  try {
    const out = execFileSync(
      'git',
      ['-C', repoPath, '-c', 'core.quotepath=false', 'log', '--no-merges', `--since=${sinceIso}`, '--pretty=format:===COMMIT===%h|%cI|%s', '--name-only'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    return parseNonMetaCommitLogBlocks(out);
  } catch {
    return [];
  }
}

function hasDirtyAppSource(repoPath) {
  try {
    const out = execFileSync('git', ['-C', repoPath, '-c', 'core.quotepath=false', 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (!out) return false;
    return out.split(/\r?\n/).some((line) => {
      const filePart = line.slice(3).trim();
      return filePart && !isMetaOnlyFilePath(filePart);
    });
  } catch {
    return false;
  }
}

function mergeCommitsUnique(listA, listB) {
  const seen = new Set();
  const out = [];
  for (const c of (listA || []).concat(listB || [])) {
    if (!c || !c.hash || seen.has(c.hash)) continue;
    seen.add(c.hash);
    out.push(c);
  }
  return out;
}

function syncUpcoming(opts) {
  const o = opts || {};
  const manifestPath = o.manifestPath || MANIFEST_PATH;
  const detailsPath = o.detailsPath || DETAILS_PATH;
  const projectsDir = o.projectsDir || PROJECTS_DIR;
  const shouldWrite = o.write !== false;

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const curated = fs.existsSync(detailsPath) ? JSON.parse(fs.readFileSync(detailsPath, 'utf8')) : { apps: {} };
  const stagedApps = {};
  let totalItems = 0;

  for (const spec of SUITE_REPOS) {
    const repoPath = path.join(projectsDir, spec.dir);
    if (!fs.existsSync(repoPath)) continue;
    const pubApp = manifest.apps && manifest.apps[spec.appId];
    const pubHist = (pubApp && Array.isArray(pubApp.releaseHistory)) ? pubApp.releaseHistory : [];
    const pubLatestEntry = pubHist.length ? pubHist[pubHist.length - 1] : null;
    const pubUpdatedAt = (pubLatestEntry && pubLatestEntry.updatedAt) || (pubApp && pubApp.updatedAt) || null;
    const pubLatestSw = pubApp && pubApp.swBuild != null
      ? +pubApp.swBuild
      : (pubLatestEntry && pubLatestEntry.swBuild != null ? +pubLatestEntry.swBuild : null);

    const isGitRepo = !spec.standaloneSwGated && fs.existsSync(path.join(repoPath, '.git'));
    const aheadCommits = isGitRepo ? readGitCommitsAhead(repoPath) : [];
    const unbuiltCommits = isGitRepo ? readGitCommitsSincePublished(repoPath, pubUpdatedAt) : [];
    const commits = mergeCommitsUnique(aheadCommits, unbuiltCommits);
    const dirtyApp = isGitRepo ? hasDirtyAppSource(repoPath) : false;
    const localSwBuild = parseSwBuild(path.join(repoPath, 'sw.js'));

    const hasUnbuiltSw = localSwBuild != null && pubLatestSw != null && localSwBuild > pubLatestSw;
    // A brand-new Suite app (e.g. LLabsSTUDIO or LuthierEQ before its first wave) has no manifest entry yet: stage it.
    const neverPublished = !pubApp;
    if (!commits.length && !hasUnbuiltSw && !dirtyApp && !neverPublished) {
      continue;
    }

    const curatedItems = normalizeCuratedAppItems(curated.apps && curated.apps[spec.appId]);
    const items = curatedItems.length
      ? curatedItems
      : commits.map((c) => ({
          tag: 'QUEUED UPDATE',
          title: c.subject.replace(/^[a-z]+(\([^)]+\))?:\s*/i, ''),
          detail: `Verified in repo (${c.hash}) and queued for the next build & Fly.io wave.`
        }));

    if (!items.length && (hasUnbuiltSw || neverPublished)) {
      items.push({
        tag: 'QUEUED UPDATE',
        title: hasUnbuiltSw
          ? `${spec.dir} Build v${localSwBuild} staged locally`
          : `${spec.dir} initial release staged locally`,
        detail: hasUnbuiltSw
          ? `Local sw.js bumped to v${localSwBuild} (published v${pubLatestSw}) — queued for the next APK & Fly.io wave.`
          : `Prepared in ${spec.dir} and queued for the next APK & Fly.io wave.`
      });
    }

    if (!items.length) continue;

    stagedApps[spec.appId] = {
      commitsAhead: commits.length,
      commits: commits.map((c) => ({ hash: c.hash, dateIso: c.dateIso, subject: c.subject })),
      publishedSwBuild: pubLatestSw,
      targetSwBuild: (hasUnbuiltSw || neverPublished) ? localSwBuild : (localSwBuild != null ? localSwBuild + 1 : null),
      updatedAt: dirtyApp
        ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
        : ((commits[0] && commits[0].dateIso) || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')),
      items
    };
    totalItems += items.length;
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  manifest.upcomingUpdates = {
    updatedAt: nowIso,
    releaseWindow: totalItems > 0 ? (curated.releaseWindow || 'Queued for Next Build Wave') : 'Up to Date — All Verified Changes Published',
    highlightsTitle: totalItems > 0
      ? (curated.highlightsTitle || '🆕 LATEST STAGED WAVE — NEXT-LEVEL UX, LIVE AUDIO & SUITE HIGHLIGHTS')
      : 'All verified updates are live in the current published Suite wave.',
    summary: totalItems > 0
      ? (curated.summary || 'Completed and verified — awaiting next Suite build & Fly.io wave.')
      : 'No unbuilt staged updates pending.',
    latestHighlights: totalItems > 0 && Array.isArray(curated.latestHighlights) ? curated.latestHighlights : [],
    totalItems,
    apps: stagedApps
  };

  if (totalItems > 0) {
    manifest.updatedAt = nowIso;
  }

  if (shouldWrite) {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  if (!o.quiet) {
    console.log(`Synced upcomingUpdates into manifest.json: ${Object.keys(stagedApps).length} apps, ${totalItems} staged feature summaries.`);
  }
  return manifest.upcomingUpdates;
}

if (require.main === module) {
  syncUpcoming();
}

module.exports = { SUITE_REPOS, parseSwBuild, isMetaOnlyFilePath, parseNonMetaCommitLogBlocks, normalizeCuratedAppItems, syncUpcoming };
