// verify-live.mjs against a local stub server only. Every fixture URL points at
// 127.0.0.1, and the preload's network guard blocks anything else.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sandbox, entry, feed, knownBug } from './helpers/sandbox.mjs';
import { stubServer, reply } from './helpers/stub-server.mjs';

const SCRIPT = 'verify-live.mjs';
const NOW = '2026-12-16T19:00:00Z';

let server;
let box;
let run;
let report;
let md;

const ROUTES = {
  '/ok': reply.status(200, '<h1>Apply</h1>'),
  '/gone': reply.status(404),
  '/gone-410': reply.status(410),
  '/forbidden': reply.status(403),
  '/head-403': reply.byMethod({ HEAD: reply.status(403), GET: reply.status(200, 'ok') }),
  '/head-405': reply.byMethod({ HEAD: reply.status(405), GET: reply.status(200, 'ok') }),
  '/head-501': reply.byMethod({ HEAD: reply.status(501), GET: reply.status(206, 'ok') }),
  '/rate-limited': reply.status(429, '', { 'retry-after': '120' }),
  '/unauthorized': reply.status(401),
  '/server-error': reply.status(503),
  '/moved': reply.redirect(301, '/ok'),
  '/moved-to-gone': reply.redirect(302, '/gone'),
  '/moved-to-403': reply.redirect(302, '/forbidden'),
  '/slash': reply.redirect(301, '/slash/'),
  '/slash/': reply.status(200, 'ok'),
  '/loop': reply.redirect(302, '/loop'),
  '/reset': reply.reset(),
  '/hang': reply.hang(),
  '/head-404-get-200': reply.byMethod({ HEAD: reply.status(404), GET: reply.status(200, 'alive') }),
};

// id -> path. Deadlines are open unless set below.
const PATHS = Object.keys(ROUTES).filter((p) => p !== '/slash/');
const byId = Object.fromEntries(PATHS.map((p, i) => [p, i + 1]));

before(async () => {
  server = await stubServer(ROUTES);
  const rows = PATHS.map((p) => entry({ id: byId[p], name: `Award ${p}`, url: server.url(p), deadline: '2027-06-01' }));
  rows.push(entry({ id: 100, name: 'Past', url: server.url('/ok'), deadline: '2026-12-15' }));
  rows.push(entry({ id: 101, name: 'Due today', url: server.url('/ok'), deadline: '2026-12-16' }));
  box = await sandbox({ scripts: [SCRIPT], hosted: feed(rows) });
  run = await box.run(SCRIPT, ['--json', box.path('report.json')], { now: NOW });
  report = await box.readJson(box.path('report.json'));
  md = await readFile(box.path('repo', 'data', 'freshness-report.md'), 'utf8');
});

after(async () => {
  await server?.close();
  await box?.cleanup();
});

const idsOf = (list) => list.map((r) => r.id).sort((a, b) => a - b);
// The HEAD-404/GET-200 row has its own known-bug test below; keep it out of the
// other assertions so they hold whether or not that bug is fixed.
const KNOWN = () => byId['/head-404-get-200'];
const brokenIds = () => idsOf(report.brokenList).filter((id) => id !== KNOWN());
const ids = (...paths) => paths.map((p) => byId[p]).sort((a, b) => a - b);

test('always exits 0 and never touches the real network', () => {
  assert.equal(run.code, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /NETWORK-GUARD/);
});

test('every entry is checked and the totals add up', () => {
  assert.equal(report.total, PATHS.length + 2);
  assert.equal(report.checkedAt, '2026-12-16');
  assert.equal(report.broken, report.brokenList.length);
  assert.equal(report.needsManualCheck, report.blockedList.length);
  assert.equal(report.redirected, report.redirectedList.length);
});

test('only 404 and 410 (including after a redirect) count as broken', () => {
  assert.deepEqual(brokenIds(), ids('/gone', '/gone-410', '/moved-to-gone'));
  const statuses = report.brokenList.filter((b) => b.id !== KNOWN()).map((b) => b.status).sort();
  assert.deepEqual(statuses, [404, 404, 410]);
});

test('403, 401, 429, 5xx, redirect loops, resets and timeouts go to the manual-check list, not broken', () => {
  const blocked = idsOf(report.blockedList);
  assert.deepEqual(
    blocked,
    ids('/forbidden', '/rate-limited', '/unauthorized', '/server-error', '/moved-to-403', '/loop', '/reset', '/hang')
  );
  const hang = report.blockedList.find((b) => b.id === byId['/hang']);
  assert.equal(hang.status, 0);
  assert.equal(hang.error, 'timeout');
  const rate = report.blockedList.find((b) => b.id === byId['/rate-limited']);
  assert.equal(rate.status, 429);
});

test('a host that rejects HEAD (403, 405, 501) is retried with GET and counts as alive', () => {
  const flagged = new Set([...idsOf(report.brokenList), ...idsOf(report.blockedList)]);
  for (const p of ['/head-403', '/head-405', '/head-501']) assert.ok(!flagged.has(byId[p]), `${p} was flagged`);
  const gets = server.requests.filter((r) => r.method === 'GET').map((r) => r.path);
  for (const p of ['/head-403', '/head-405', '/head-501']) assert.ok(gets.includes(p), `${p} got no GET retry`);
});

test('a 200 or 3xx-to-200 link is never flagged', () => {
  const flagged = new Set([...idsOf(report.brokenList), ...idsOf(report.blockedList)]);
  for (const p of ['/ok', '/moved', '/slash']) assert.ok(!flagged.has(byId[p]), `${p} was flagged`);
});

test('a redirect to a live page is listed as moved with its new URL; a trailing-slash redirect is not', () => {
  assert.deepEqual(report.redirectedList, [
    { id: byId['/moved'], name: 'Award /moved', from: server.url('/moved'), to: server.url('/ok') },
  ]);
});

test('past deadlines are listed; a deadline of today is not', () => {
  assert.deepEqual(report.expiredList, [{ id: 100, name: 'Past', deadline: '2026-12-15' }]);
});

test('the checker identifies itself with its user agent', () => {
  assert.ok(server.requests.length > 0);
  for (const r of server.requests) assert.match(r.headers['user-agent'], /^ScholarMeLinkCheck\//);
});

test('the markdown report carries the same counts', () => {
  assert.ok(md.includes(`Broken (404/410, fix these): **${report.broken}**`));
  assert.ok(report.broken >= 3);
  assert.match(md, /Needs a manual look .*: \*\*8\*\*/);
  for (const id of ids('/gone', '/gone-410', '/moved-to-gone')) assert.match(md, new RegExp(`- \\[${id}\\] `));
  assert.match(md, /Past deadline: \*\*1\*\*/);
  assert.match(md, /Redirected \(URL moved\): \*\*1\*\*/);
});

test('a page that answers HEAD with 404 but GET with 200 is not reported broken', knownBug('HEAD 404/410 is trusted without a GET retry, so a live page on a host that mishandles HEAD is reported dead and the weekly prune deletes it'), () => {
  assert.ok(!idsOf(report.brokenList).includes(byId['/head-404-get-200']));
});
