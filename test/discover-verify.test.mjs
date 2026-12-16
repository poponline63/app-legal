// discover-verify.mjs against a local stub server only. Every fixture URL points
// at 127.0.0.1 (lead-gen ones are never fetched), and the preload's network
// guard blocks anything else.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { sandbox, entry, feed } from './helpers/sandbox.mjs';
import { stubServer, reply } from './helpers/stub-server.mjs';

const SCRIPT = 'discover-verify.mjs';
const PAGE = (text) => `<html><body><h1>${text}</h1><p>Apply by March.</p></body></html>`;

let server;
let box;
let run;
let report;
let passed;
let quarantine;

function cand(name, path, extra = {}) {
  const { id, ...rest } = entry({ name, organization: 'Zephyrine Institute', url: server.url(path), ...extra });
  return rest;
}

before(async () => {
  server = await stubServer({
    '/match': reply.status(200, PAGE('The Quillfeather Writing Prize is open')),
    '/org-match': reply.status(200, PAGE('Run by the zephyrine institute since 1990')),
    '/parked': reply.status(200, PAGE('This domain is for sale')),
    '/gone': reply.status(404),
    '/gone-410': reply.status(410),
    '/forbidden': reply.status(403),
    '/rate-limited': reply.status(429),
    '/server-error': reply.status(503),
    '/moved': reply.redirect(301, '/moved-target'),
    '/moved-target': reply.status(200, PAGE('Brightwater Engineering Grant')),
    '/moved-to-gone': reply.redirect(302, '/gone'),
    '/reset': reply.reset(),
    '/hang': reply.hang(),
    '/live-row': reply.status(200, PAGE('Existing')),
  });

  box = await sandbox({
    scripts: [SCRIPT],
    hosted: feed([entry({ id: 1, name: 'Existing Live Award', url: server.url('/live-row') })]),
  });
  const dir = box.path('candidates');

  // Org name differs per row so only the intended token can match.
  await box.write('candidates/stem.json', [
    cand('Quillfeather Writing Prize', '/match', { organization: 'Quillfeather Trust' }),
    cand('Brightwater Engineering Grant', '/moved', { organization: 'Brightwater Group' }),
    cand('Hollowmere Award', '/org-match'),
    cand('Ostrander Prize', '/parked', { organization: 'Ostrander Trust' }),
    cand('Gone Award', '/gone', { organization: 'Gone Trust' }),
    cand('Gone Forever Award', '/gone-410', { organization: 'Gone Trust' }),
    cand('Redirect Gone Award', '/moved-to-gone', { organization: 'Gone Trust' }),
    // A repeat within the batch (same file, so which copy comes first is fixed).
    cand('quillfeather writing prize', '/match', { organization: 'Quillfeather Trust' }),
  ]);
  await box.write('candidates/state.json', [
    cand('Forbidden Award', '/forbidden'),
    cand('Rate Limited Award', '/rate-limited'),
    cand('Server Error Award', '/server-error'),
    cand('Reset Award', '/reset'),
    cand('Hanging Award', '/hang'),
    cand('Lead Gen Award', '/x', { url: 'https://bold.org/scholarships/lead-gen-award' }),
    cand('Another Lead Gen', '/x', { url: 'https://www.niche.com/colleges/scholarships/x' }),
    // Already live (same name and url, different case).
    cand('EXISTING LIVE AWARD', '/live-row'),
  ]);
  // Output files from an earlier run and an unreadable file are not candidates.
  await box.write('candidates/passed.json', [cand('Old Passed', '/match')]);
  await box.write('candidates/quarantine.json', [cand('Old Quarantine', '/match')]);
  await box.write('candidates/report.json', [cand('Old Report', '/match')]);
  await writeFile(box.path('candidates', 'broken.json'), '[{"name": ');

  run = await box.run(SCRIPT, [dir, '--out', box.path('out')], { now: '2026-12-16T19:00:00Z' });
  report = await box.readJson(box.path('out', 'report.json'));
  passed = await box.readJson(box.path('out', 'passed.json'));
  quarantine = await box.readJson(box.path('out', 'quarantine.json'));
});

after(async () => {
  await server?.close();
  await box?.cleanup();
});

const names = (list) => list.map((c) => c.name).sort();
const verdict = (name) => quarantine.find((c) => c.name === name)?.__verdict;

test('always exits 0, skips unreadable files, never touches the real network', () => {
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /skip unreadable broken\.json/);
  assert.doesNotMatch(run.stderr, /NETWORK-GUARD/);
});

test('earlier passed/quarantine/report files are not read as candidates', () => {
  assert.equal(report.candidatesFound, 16);
  const all = [...names(passed), ...names(quarantine)];
  for (const n of ['Old Passed', 'Old Quarantine', 'Old Report']) assert.ok(!all.includes(n));
});

test('live pages that mention the award by name or organization pass, also after a redirect', () => {
  assert.deepEqual(names(passed), ['Brightwater Engineering Grant', 'Hollowmere Award', 'Quillfeather Writing Prize']);
  assert.equal(report.passed, 3);
});

test('a live page that never mentions the award is quarantined, not passed', () => {
  assert.equal(verdict('Ostrander Prize'), 'quarantine-nomatch');
});

test('404 and 410 (also after a redirect) are dead, not passed', () => {
  for (const n of ['Gone Award', 'Gone Forever Award', 'Redirect Gone Award']) assert.equal(verdict(n), 'dead', n);
  assert.equal(report.dead, 3);
});

test('403, 429, 5xx, resets and timeouts are quarantined as blocked, never called dead', () => {
  for (const n of ['Forbidden Award', 'Rate Limited Award', 'Server Error Award', 'Reset Award', 'Hanging Award']) {
    assert.equal(verdict(n), 'quarantine-blocked', n);
  }
  assert.equal(quarantine.find((c) => c.name === 'Hanging Award').__error, 'timeout');
  assert.equal(quarantine.find((c) => c.name === 'Rate Limited Award').__status, 429);
  assert.equal(report.quarantined, 6);
});

test('lead-gen candidates are dropped without being fetched', () => {
  assert.equal(report.leadgenDropped, 2);
  const all = [...names(passed), ...names(quarantine)];
  assert.ok(!all.includes('Lead Gen Award') && !all.includes('Another Lead Gen'));
});

test('a candidate already in the live list, or repeated in the batch, is checked once at most', () => {
  assert.equal(report.alreadyInList, 2);
  assert.equal(report.checkedLive, 12);
  assert.equal(server.requests.filter((r) => r.path === '/match').length, 1);
  assert.equal(server.requests.filter((r) => r.path === '/live-row').length, 0);
});

test('passed.json holds clean rows, with no internal __ fields', () => {
  for (const c of passed) for (const k of Object.keys(c)) assert.ok(!k.startsWith('__'), k);
  assert.deepEqual(Object.keys(passed[0]).sort(), Object.keys(cand('x', '/x')).sort());
});

test('report counts per beat', () => {
  assert.deepEqual(report.byBeat, { stem: { found: 8, pass: 3 }, state: { found: 8, pass: 0 } });
});
