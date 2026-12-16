#!/usr/bin/env node
// Baseline diff for Browser QA proof reports (zero dependencies).
// Compares two report.json files from check.mjs and shows what changed:
// verdict movement, findings added/removed, page-field changes, timing
// deltas beyond jitter, and whether the desktop screenshot bytes changed.
//
// Volatile fields are ignored on purpose: checkedAt, durationMs, browser
// path, screenshot paths. Timing numbers inside slow-page / page-weight
// finding details are normalized, so 2600 ms -> 2700 ms is not reported as
// one finding removed plus another added. Counts inside other details
// (e.g. "3 link(s) with empty/# href") are kept: 2 -> 5 is a real change.
//
// CLI: node diff.mjs <baseline-report.json> <new-report.json> [--json]
// Exit: 0 = no regression, 1 = regression (verdict worsened or a new
// fail-level finding appeared), 2 = usage / unreadable input.
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RANK = { pass: 0, warn: 1, fail: 2, unreachable: 3 };

export function normalizeDetail(check, detail) {
  let d = String(detail ?? '');
  if (check === 'slow-page') d = d.replace(/\d[\d,]*\s*ms/g, '<ms>');
  if (check === 'page-weight') d = d.replace(/[\d.]+\s*MB/g, '<MB>');
  // Local fixture ports change between runs; the path is the identity.
  d = d.replace(/https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?/g, 'http://$1');
  return d;
}

const findingKey = f => `${f.level}|${f.check}|${normalizeDetail(f.check, f.detail)}`;

// Multiset difference: duplicate findings (two console errors, two 404s)
// need duplicate counterparts to cancel out.
function multisetDiff(oldList, newList) {
  const counts = new Map();
  for (const f of oldList) counts.set(findingKey(f), (counts.get(findingKey(f)) || 0) + 1);
  const added = [];
  for (const f of newList) {
    const k = findingKey(f);
    if (counts.get(k) > 0) counts.set(k, counts.get(k) - 1);
    else added.push(f);
  }
  const removed = [];
  const seen = new Map();
  const totals = new Map();
  for (const f of oldList) totals.set(findingKey(f), (totals.get(findingKey(f)) || 0) + 1);
  for (const f of oldList) {
    const k = findingKey(f);
    const used = seen.get(k) || 0;
    // The first (total - remaining) occurrences matched a new finding.
    if (used >= totals.get(k) - (counts.get(k) || 0)) removed.push(f);
    seen.set(k, used + 1);
  }
  return { added, removed };
}

const PAGE_FIELDS = ['title', 'metaDescription', 'h1', 'emptyLinks', 'htmlLang',
  'imagesNoAlt', 'unlabeledInputs', 'visibleTextLength', 'bodyTextLength'];

export function diffReports(oldR, newR, opts = {}) {
  const { added, removed } = multisetDiff(oldR.findings || [], newR.findings || []);
  const verdictFrom = oldR.verdict, verdictTo = newR.verdict;
  const rankDelta = (RANK[verdictTo] ?? 2) - (RANK[verdictFrom] ?? 2);

  const pageChanges = [];
  if (oldR.page && newR.page) {
    for (const field of PAGE_FIELDS) {
      if (oldR.page[field] !== newR.page[field])
        pageChanges.push({ field, from: oldR.page[field] ?? null, to: newR.page[field] ?? null });
    }
    const oldBroken = [...(oldR.page.brokenImages || [])].sort();
    const newBroken = [...(newR.page.brokenImages || [])].sort();
    if (JSON.stringify(oldBroken) !== JSON.stringify(newBroken))
      pageChanges.push({ field: 'brokenImages', from: oldBroken, to: newBroken });
    if (JSON.stringify(oldR.page.forms || []) !== JSON.stringify(newR.page.forms || []))
      pageChanges.push({ field: 'forms', from: oldR.page.forms || [], to: newR.page.forms || [] });
  } else if (!!oldR.page !== !!newR.page) {
    pageChanges.push({ field: 'page', from: oldR.page ? 'present' : null, to: newR.page ? 'present' : null });
  }

  // Timing deltas only beyond jitter: >20% AND an absolute floor, so a
  // fast local page wobbling 100 ms -> 130 ms stays silent.
  const timingChanges = [];
  const ot = oldR.page?.timing, nt = newR.page?.timing;
  if (ot && nt) {
    const check = (field, floor, ratio) => {
      const from = ot[field], to = nt[field];
      if (typeof from !== 'number' || typeof to !== 'number' || from === to) return;
      if (Math.abs(to - from) > floor && Math.abs(to - from) > ratio * Math.max(from, 1))
        timingChanges.push({ field, from, to });
    };
    // loadMs floor is 1s: a local page wobbled 620 -> 108 ms between two
    // identical runs (2026-12-16 baseline test), and the slow-page finding
    // already covers crossing the 2.5s threshold.
    check('loadMs', 1000, 0.5);
    check('decodedBytes', 100_000, 0.2);
    check('resources', 2, 0.2);
  }

  const oldShot = opts.oldScreenshot ?? null;
  const newShot = opts.newScreenshot ?? null;
  const screenshotChanged = (oldShot && newShot)
    ? oldShot.sha256 !== newShot.sha256 : null;

  const regression = rankDelta > 0 || added.some(f => f.level === 'fail');
  const improvement = !regression && (rankDelta < 0 || removed.length > 0);
  // A loadMs swing alone never sets `changed`: single-sample load timing is
  // environment noise (cold first run 1287 ms -> warm 164 ms on an identical
  // page, 2026-12-16 MCP test round 1). It stays in timingChanges as
  // information, and crossing 2.5 s still surfaces via the slow-page
  // finding. decodedBytes/resources are page properties, so they count.
  const changed = rankDelta !== 0 || added.length > 0 || removed.length > 0 ||
    pageChanges.length > 0 ||
    timingChanges.some(c => c.field !== 'loadMs') || screenshotChanged === true;

  return {
    baselineUrl: oldR.url ?? null,
    url: newR.url ?? null,
    urlChanged: (oldR.url ?? null) !== (newR.url ?? null),
    verdict: { from: verdictFrom, to: verdictTo, direction: rankDelta > 0 ? 'worse' : rankDelta < 0 ? 'better' : 'same' },
    findingsAdded: added,
    findingsRemoved: removed,
    pageChanges,
    timingChanges,
    screenshot: {
      changed: screenshotChanged,
      baselineBytes: oldShot?.bytes ?? null,
      bytes: newShot?.bytes ?? null,
    },
    changed,
    regression,
    improvement,
  };
}

// Resolve a report's screenshot path: as written (relative to the cwd the
// checker ran in), else relative to the report file's own directory.
export function screenshotInfo(report, reportPath) {
  const p = report?.screenshot;
  if (!p) return null;
  const candidates = isAbsolute(p) ? [p]
    : [resolve(p), reportPath ? join(dirname(resolve(reportPath)), p.split('/').pop()) : null,
       reportPath ? join(dirname(resolve(reportPath)), p) : null].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) {
      const bytes = readFileSync(c);
      return { path: c, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }
  }
  return null;
}

export function formatDiff(d) {
  const lines = [];
  lines.push(`verdict: ${d.verdict.from} -> ${d.verdict.to} (${d.verdict.direction})`);
  if (d.urlChanged) lines.push(`url: ${d.baselineUrl} -> ${d.url} (different URLs compared)`);
  if (!d.changed) lines.push(d.timingChanges.length
    ? 'no page changes vs baseline (load timing moved, see below)'
    : 'no changes vs baseline');
  for (const f of d.findingsAdded) lines.push(`+ [${f.level}] ${f.check}: ${f.detail}`);
  for (const f of d.findingsRemoved) lines.push(`- [${f.level}] ${f.check}: ${f.detail}`);
  for (const c of d.pageChanges)
    lines.push(`~ page.${c.field}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
  for (const c of d.timingChanges)
    lines.push(`~ timing.${c.field}: ${c.from} -> ${c.to}`);
  if (d.screenshot.changed === true)
    lines.push(`~ screenshot changed (${d.screenshot.baselineBytes} -> ${d.screenshot.bytes} bytes)`);
  else if (d.screenshot.changed === false) lines.push('screenshot identical');
  else lines.push('screenshot comparison unavailable (missing file)');
  lines.push(d.regression ? 'REGRESSION vs baseline'
    : d.improvement ? 'improvement vs baseline' : 'no regression vs baseline');
  return lines.join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2).filter(a => a !== '--json');
  const asJson = process.argv.includes('--json');
  if (args.length !== 2) {
    console.error('usage: diff.mjs <baseline-report.json> <new-report.json> [--json]');
    process.exit(2);
  }
  let oldR, newR;
  try {
    oldR = JSON.parse(readFileSync(args[0], 'utf8'));
    newR = JSON.parse(readFileSync(args[1], 'utf8'));
  } catch (e) {
    console.error(`diff: cannot read report: ${e.message}`);
    process.exit(2);
  }
  const d = diffReports(oldR, newR, {
    oldScreenshot: screenshotInfo(oldR, args[0]),
    newScreenshot: screenshotInfo(newR, args[1]),
  });
  console.log(asJson ? JSON.stringify(d, null, 2) : formatDiff(d));
  process.exitCode = d.regression ? 1 : 0;
}
