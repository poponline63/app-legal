import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, entry, feed, knownBug } from './helpers/sandbox.mjs';

const SCRIPT = 'roll-deadlines.mjs';

async function rollBox(hostedEntries, bundledEntries = hostedEntries) {
  return sandbox({
    scripts: [SCRIPT],
    hosted: feed(hostedEntries),
    bundled: feed(structuredClone(bundledEntries)),
  });
}

const deadlines = (f) => Object.fromEntries(f.scholarships.map((s) => [s.id, s.deadline]));

test('a passed deadline rolls forward one year and is tagged deadline-approx, in both copies', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2026-11-01', tags: ['national'] })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal(r.code, 0, r.stderr);
  for (const f of [await box.readHosted(), await box.readBundled()]) {
    assert.equal(f.scholarships[0].deadline, '2027-11-01');
    assert.deepEqual(f.scholarships[0].tags, ['national', 'deadline-approx']);
  }
});

test('a deadline of today is still open and is not rolled', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2026-12-16' })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal(r.code, 0, r.stderr);
  const h = await box.readHosted();
  assert.equal(h.scholarships[0].deadline, '2026-12-16');
  assert.deepEqual(h.scholarships[0].tags, ['national']);
});

test('a future deadline is left alone', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2027-05-01' })]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal((await box.readHosted()).scholarships[0].deadline, '2027-05-01');
});

test('year end: Dec 31 rolls to the next Dec 31 on Jan 1, and Jan 1 stays open', async (t) => {
  const box = await rollBox([
    entry({ id: 1, deadline: '2026-12-31' }),
    entry({ id: 2, deadline: '2027-01-01' }),
  ]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2027-01-01']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(deadlines(await box.readHosted()), { 1: '2027-12-31', 2: '2027-01-01' });
});

test('leap day: Feb 29 rolls to Feb 28 in a non-leap year', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2028-02-29' })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2028-03-01']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await box.readHosted()).scholarships[0].deadline, '2029-02-28');
});

test('leap year: Feb 28 rolls to Feb 28, never Feb 29', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2027-02-28' })]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2027-12-01']);
  assert.equal((await box.readHosted()).scholarships[0].deadline, '2028-02-28');
});

// West of UTC (where the app's users and the CI runner are) and UTC itself.
for (const tz of ['UTC', 'America/Phoenix', 'America/Los_Angeles', 'Pacific/Honolulu', 'America/New_York']) {
  test(`time zone ${tz}: a rolled date keeps its month and day`, async (t) => {
    const box = await rollBox([
      entry({ id: 1, deadline: '2026-03-15' }),
      entry({ id: 2, deadline: '2026-11-30' }),
    ]);
    t.after(box.cleanup);
    const r = await box.run(SCRIPT, ['--date', '2026-12-16'], { tz });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(deadlines(await box.readHosted()), { 1: '2027-03-15', 2: '2027-11-30' });
  });
}

// BUG: nextCycle() parses the new date at local midnight but reads getUTCDate().
// East of UTC that is the previous day, so every rolled deadline becomes the 28th.
for (const tz of ['Asia/Tokyo', 'Europe/Berlin', 'Pacific/Auckland']) {
  test(`time zone ${tz}: a rolled date keeps its month and day`, knownBug('nextCycle uses getUTCDate on a local-midnight date, so east of UTC every rolled deadline lands on the 28th'), async (t) => {
    const box = await rollBox([entry({ id: 1, deadline: '2026-03-15' })]);
    t.after(box.cleanup);
    await box.run(SCRIPT, ['--date', '2026-12-16'], { tz });
    assert.equal((await box.readHosted()).scholarships[0].deadline, '2027-03-15');
  });
}

test('without --date, "today" is the local calendar day of the runner', async (t) => {
  // 06:30 UTC on Dec 16 is still 23:30 on Dec 15 in Phoenix, so a Dec 15
  // deadline is due today there and must not roll.
  const box = await rollBox([entry({ id: 1, deadline: '2026-12-15' }), entry({ id: 2, deadline: '2026-12-14' })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, [], { tz: 'America/Phoenix', now: '2026-12-16T06:30:00Z' });
  assert.equal(r.code, 0, r.stderr);
  const h = await box.readHosted();
  assert.deepEqual(deadlines(h), { 1: '2026-12-15', 2: '2027-12-14' });
  assert.equal(h.updatedAt, '2026-12-15');
});

test('the deadline-approx tag is added once and a missing tags array is created', async (t) => {
  const box = await rollBox([
    entry({ id: 1, deadline: '2026-01-10', tags: ['deadline-approx'] }),
    entry({ id: 2, deadline: '2026-01-10', tags: undefined }),
  ]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2026-12-16']);
  const [a, b] = (await box.readHosted()).scholarships;
  assert.deepEqual(a.tags, ['deadline-approx']);
  assert.deepEqual(b.tags, ['deadline-approx']);
});

test('lead-gen rows are dropped from both copies; look-alike legitimate hosts are kept', async (t) => {
  const rows = [
    entry({ id: 1, url: 'https://bold.org/scholarships/x' }),
    entry({ id: 2, url: 'https://www.niche.com/colleges/scholarships/y' }),
    entry({ id: 3, url: 'https://www.fastweb.com/z' }),
    entry({ id: 4, url: 'https://www.unigo.com/scholarships/q' }),
    entry({ id: 5, url: 'https://bold-ideas.example.org/apply' }),
    entry({ id: 6, url: 'https://example.org/apply' }),
  ];
  const box = await rollBox(rows);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual((await box.readHosted()).scholarships.map((s) => s.id), [5, 6]);
  assert.deepEqual((await box.readBundled()).scholarships.map((s) => s.id), [5, 6]);
});

test('updatedAt is set to the run date', async (t) => {
  const box = await rollBox([entry({ id: 1 })]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal((await box.readHosted()).updatedAt, '2026-12-16');
});

test('--dry writes nothing', async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2026-01-01' }), entry({ id: 2, url: 'https://bold.org/x' })]);
  t.after(box.cleanup);
  const beforeH = await box.rawHosted();
  const beforeB = await box.rawBundled();
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--dry']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /dry run/);
  assert.equal(await box.rawHosted(), beforeH);
  assert.equal(await box.rawBundled(), beforeB);
});

test('a bundled copy stored as a bare array stays a bare array', async (t) => {
  const box = await sandbox({
    scripts: [SCRIPT],
    hosted: feed([entry({ id: 1, deadline: '2026-01-01' })]),
    bundled: [entry({ id: 1, deadline: '2026-01-01' })],
  });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.equal(r.code, 0, r.stderr);
  const b = await box.readBundled();
  assert.ok(Array.isArray(b));
  assert.equal(b[0].deadline, '2027-01-01');
});

test('hosted and bundled counts that differ make the run fail', async (t) => {
  const box = await rollBox([entry({ id: 1 }), entry({ id: 2 })], [entry({ id: 1 })]);
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, ['--date', '2026-12-16', '--dry']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /MISMATCH/);
});

test('a deadline more than a year old ends up in the future after rolling', knownBug('rolls only one year, so a deadline two or more cycles old stays in the past (and stays expired in the app)'), async (t) => {
  const box = await rollBox([entry({ id: 1, deadline: '2024-05-01' })]);
  t.after(box.cleanup);
  await box.run(SCRIPT, ['--date', '2026-12-16']);
  assert.ok((await box.readHosted()).scholarships[0].deadline >= '2026-12-16');
});

test('a malformed --date never writes an invalid updatedAt', knownBug('a bad --date value (e.g. 2026-13-01) is not rejected; the script writes updatedAt "NaN-NaN-NaN" and exits 0'), async (t) => {
  const box = await rollBox([entry({ id: 1 })]);
  t.after(box.cleanup);
  const before = await box.rawHosted();
  const r = await box.run(SCRIPT, ['--date', '2026-13-01']);
  const after = await box.readHosted();
  assert.ok(r.code !== 0 || /^\d{4}-\d{2}-\d{2}$/.test(after.updatedAt));
  if (r.code !== 0) assert.equal(await box.rawHosted(), before);
});
