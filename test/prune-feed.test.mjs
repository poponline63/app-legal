import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, entry, feed, knownBug } from './helpers/sandbox.mjs';

const SCRIPT = 'prune-feed.mjs';
const ids = (f) => (Array.isArray(f) ? f : f.scholarships).map((s) => s.id);

async function pruneBox(entries, extra = {}) {
  return sandbox({ scripts: [SCRIPT], hosted: feed(entries), ...extra });
}

test('expired rows go, a deadline of today and future deadlines stay', async (t) => {
  const box = await pruneBox([
    entry({ id: 1, deadline: '2026-12-15' }),
    entry({ id: 2, deadline: '2026-12-16' }),
    entry({ id: 3, deadline: '2027-01-01' }),
  ]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal(r.code, 0, r.stderr);
  const h = await box.readHosted();
  assert.deepEqual(ids(h), [2, 3]);
  assert.equal(h.version, 6);
  assert.equal(h.updatedAt, '2026-12-16');
  const saved = await box.readJson(box.path('repo', 'discover', 'pruned-2026-12-16.json'));
  assert.deepEqual(ids(saved.expired), [1]);
  assert.deepEqual(saved.deadLinks, []);
});

test('a row whose deadline is not a YYYY-MM-DD date is kept, never dropped as expired', async (t) => {
  const box = await pruneBox([
    entry({ id: 1, deadline: 'rolling' }),
    entry({ id: 2, deadline: '2026-1-5' }),
    entry({ id: 3, deadline: undefined }),
  ]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.deepEqual(ids(await box.readHosted()), [1, 2, 3]);
});

test('only 404/410 links from the verify-live report are dropped; 403, 429, 5xx and timeouts stay', async (t) => {
  const box = await pruneBox([1, 2, 3, 4, 5, 6].map((id) => entry({ id })));
  t.after(box.cleanup);
  const report = await box.write('report.json', {
    brokenList: [
      { id: 1, status: 404 },
      { id: 2, status: 410 },
    ],
    blockedList: [
      { id: 3, status: 403 },
      { id: 4, status: 429 },
      { id: 5, status: 0, error: 'timeout' },
      { id: 6, status: 503 },
    ],
  });
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--report', report]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(ids(await box.readHosted()), [3, 4, 5, 6]);
  const saved = await box.readJson(box.path('repo', 'discover', 'pruned-2026-12-16.json'));
  assert.deepEqual(ids(saved.deadLinks), [1, 2]);
  assert.equal(saved.deadLinks[0]._reason, 'dead link (404)');
});

test('a report with no brokenList drops nothing', async (t) => {
  const box = await pruneBox([entry({ id: 1 }), entry({ id: 2 })]);
  t.after(box.cleanup);
  const report = await box.write('report.json', { total: 2, broken: 0 });
  await box.run(SCRIPT, ['--date', '2026-12-16', '--report', report]);
  assert.deepEqual(ids(await box.readHosted()), [1, 2]);
});

test('--drop removes the listed ids with their reason', async (t) => {
  const box = await pruneBox([entry({ id: 1 }), entry({ id: 2 })]);
  t.after(box.cleanup);
  const drop = await box.write('drop.json', [{ id: 2, reason: 'sponsor ended program' }]);
  await box.run(SCRIPT, ['--date', '2026-12-16', '--drop', drop]);
  assert.deepEqual(ids(await box.readHosted()), [1]);
  const saved = await box.readJson(box.path('repo', 'discover', 'pruned-2026-12-16.json'));
  assert.equal(saved.deadLinks[0]._reason, 'sponsor ended program');
});

test('--repair re-points a link and wins over a dead-link report for the same id', async (t) => {
  const box = await pruneBox([entry({ id: 1, url: 'https://example.org/old' }), entry({ id: 2 })]);
  t.after(box.cleanup);
  const report = await box.write('report.json', { brokenList: [{ id: 1, status: 404 }] });
  const repair = await box.write('repair.json', [{ id: 1, url: 'https://example.org/new', how: 'sponsor moved page' }]);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--report', report, '--repair', repair]);
  assert.equal(r.code, 0, r.stderr);
  const h = await box.readHosted();
  assert.deepEqual(ids(h), [1, 2]);
  assert.equal(h.scholarships[0].url, 'https://example.org/new');
  const saved = await box.readJson(box.path('repo', 'discover', 'pruned-2026-12-16.json'));
  assert.deepEqual(saved.repaired, [
    { id: 1, name: h.scholarships[0].name, from: 'https://example.org/old', to: 'https://example.org/new', how: 'sponsor moved page' },
  ]);
});

test('on CI with no --date, "today" is the US Pacific day, so a UTC runner after midnight keeps a West Coast deadline', async (t) => {
  // 03:00 UTC on Dec 17 is still Dec 16 in Los Angeles.
  const box = await pruneBox([entry({ id: 1, deadline: '2026-12-15' }), entry({ id: 2, deadline: '2026-12-16' })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, [], { tz: 'UTC', now: '2026-12-17T03:00:00Z', env: { CI: 'true' } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(ids(await box.readHosted()), [2]);
  assert.deepEqual(await box.listDiscover(), ['pruned-2026-12-16.json']);
});

test('off CI with no --date, "today" is the runner\'s local day', async (t) => {
  // 05:00 UTC on Dec 17 is 22:00 on Dec 16 in Phoenix.
  const box = await pruneBox([entry({ id: 1, deadline: '2026-12-16' })]);
  t.after(box.cleanup);
  await box.run(SCRIPT, [], { tz: 'America/Phoenix', now: '2026-12-17T05:00:00Z' });
  const h = await box.readHosted();
  assert.deepEqual(ids(h), [1]);
  assert.equal(h.updatedAt, '2026-12-16');
});

test('--bundled prunes the app copy the same way', async (t) => {
  const rows = [entry({ id: 1, deadline: '2026-01-01' }), entry({ id: 2 })];
  const box = await pruneBox(rows, { bundled: structuredClone(rows) });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--bundled', box.bundledPath]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(ids(await box.readHosted()), [2]);
  const b = await box.readBundled();
  assert.ok(Array.isArray(b), 'bare-array bundled copy stays an array');
  assert.deepEqual(ids(b), [2]);
});

test('if hosted and bundled disagree after pruning, nothing is written and the run fails', async (t) => {
  const box = await pruneBox([entry({ id: 1 }), entry({ id: 2 })], { bundled: [entry({ id: 1 })] });
  t.after(box.cleanup);
  const beforeH = await box.rawHosted();
  const beforeB = await box.rawBundled();
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--bundled', box.bundledPath]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /MISMATCH/);
  assert.equal(await box.rawHosted(), beforeH);
  assert.equal(await box.rawBundled(), beforeB);
  assert.deepEqual(await box.listDiscover(), []);
});

test('--dry writes nothing', async (t) => {
  const box = await pruneBox([entry({ id: 1, deadline: '2026-01-01' }), entry({ id: 2 })]);
  t.after(box.cleanup);
  const before = await box.rawHosted();
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--dry']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await box.rawHosted(), before);
  assert.deepEqual(await box.listDiscover(), []);
});

test('pruning never empties the live feed', knownBug('when every row is expired or dead, prune-feed writes an empty scholarships list and exits 0 (only the later validator step stops it)'), async (t) => {
  const box = await pruneBox([entry({ id: 1, deadline: '2026-01-01' }), entry({ id: 2 })]);
  t.after(box.cleanup);
  const before = await box.rawHosted();
  const report = await box.write('report.json', { brokenList: [{ id: 2, status: 404 }] });
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--report', report]);
  const h = await box.readHosted();
  assert.ok(h.scholarships.length > 0 || (r.code !== 0 && (await box.rawHosted()) === before));
});
