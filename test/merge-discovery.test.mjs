import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, entry, feed } from './helpers/sandbox.mjs';

const SCRIPT = 'merge-discovery.mjs';

/** A gate-passed candidate as discover-verify writes it (no id yet). */
function candidate(overrides = {}) {
  const { id, ...rest } = entry({ name: 'New Discovery Award', url: 'https://new.example.org/apply', ...overrides });
  return rest;
}

async function mergeBox({ hosted, bundled = hosted, passed }) {
  const box = await sandbox({
    scripts: [SCRIPT, 'validate-scholarships.mjs'],
    hosted: feed(hosted),
    bundled: feed(structuredClone(bundled)),
  });
  box.passed = await box.write('passed.json', passed);
  return box;
}

const names = (f) => f.scholarships.map((s) => s.name);

test('new candidates are added to both copies with fresh ids and a version bump', async (t) => {
  const box = await mergeBox({
    hosted: [entry({ id: 4 }), entry({ id: 9, name: 'Second', url: 'https://example.org/2' })],
    bundled: [entry({ id: 4 }), entry({ id: 12, name: 'Bundled only', url: 'https://example.org/b' })],
    passed: [candidate({ name: 'A' , url: 'https://a.example.org/' }), candidate({ name: 'B', url: 'https://b.example.org/' })],
  });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, [box.passed]);
  assert.equal(r.code, 0, r.stderr);
  const h = await box.readHosted();
  const b = await box.readBundled();
  assert.equal(h.version, 6);
  // Ids continue after the highest id in EITHER copy, so they never collide.
  assert.deepEqual(h.scholarships.slice(-2).map((s) => [s.id, s.name]), [[13, 'A'], [14, 'B']]);
  assert.deepEqual(b.scholarships.slice(-2).map((s) => [s.id, s.name]), [[13, 'A'], [14, 'B']]);
});

test('re-running the same passed.json adds nothing twice', async (t) => {
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [candidate()] });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  const r = await box.run(SCRIPT, [box.passed]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await box.readHosted()).scholarships.length, 2);
  assert.equal((await box.readBundled()).scholarships.length, 2);
});

test('a candidate matching a live row by name and url (any letter case) is skipped', async (t) => {
  const live = entry({ id: 1, name: 'Example Science Scholarship', url: 'https://example.org/apply' });
  const box = await mergeBox({
    hosted: [live],
    passed: [candidate({ name: 'EXAMPLE science scholarship', url: 'https://EXAMPLE.org/apply' })],
  });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  assert.equal((await box.readHosted()).scholarships.length, 1);
});

test('duplicates inside one discovery batch are merged once', async (t) => {
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [candidate(), candidate(), candidate({ name: 'new discovery award' })] });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  assert.deepEqual(names(await box.readHosted()), ['Example Science Scholarship', 'New Discovery Award']);
});

test('HTML entities are decoded, and an entity-encoded copy of a live row is caught as a duplicate', async (t) => {
  const box = await mergeBox({
    hosted: [entry({ id: 1, name: 'Arts & Letters Award', url: 'https://example.org/a?x=1&y=2' })],
    passed: [
      candidate({ name: 'Arts &amp; Letters Award', url: 'https://example.org/a?x=1&amp;y=2' }),
      candidate({ name: 'Smith &#39;Big&#39; Fund', organization: 'Smith &amp; Sons', url: 'https://smith.example.org/' }),
    ],
  });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  const h = await box.readHosted();
  assert.equal(h.scholarships.length, 2);
  assert.equal(h.scholarships[1].name, "Smith 'Big' Fund");
  assert.equal(h.scholarships[1].organization, 'Smith & Sons');
});

test('lead-gen candidates are never merged', async (t) => {
  const box = await mergeBox({
    hosted: [entry({ id: 1 })],
    passed: [
      candidate({ name: 'X', url: 'https://bold.org/scholarships/x' }),
      candidate({ name: 'Y', url: 'https://www.appily.com/y' }),
      candidate({ name: 'Z', url: 'https://www.goingmerry.com/z' }),
    ],
  });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  assert.equal((await box.readHosted()).scholarships.length, 1);
});

test('fields are normalized: category aliases, unknown majors and ethnicities, gender arrays, missing amount, source notes', async (t) => {
  const c = candidate({
    category: 'diversity',
    amount: 0,
    source_note: 'found on the state agency page',
  });
  c.eligibility = { ...c.eligibility, majors: ['astrology'], ethnicity: ['hispanic', 'martian'], gender: ['female', 'male'] };
  const c2 = candidate({ name: 'Field', url: 'https://f.example.org/', category: 'field_specific' });
  c2.eligibility = { ...c2.eligibility, majors: ['stem', 'nope'], gender: 'male' };
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [c, c2] });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, [box.passed]);
  assert.equal(r.code, 0, r.stderr);
  const [, a, b] = (await box.readHosted()).scholarships;
  assert.equal(a.category, 'identity');
  assert.equal(a.amount, 2500);
  assert.equal('source_note' in a, false);
  assert.equal(a.eligibility.majors, null);
  assert.deepEqual(a.eligibility.ethnicity, ['hispanic']);
  assert.equal(a.eligibility.gender, 'female');
  assert.equal(b.category, 'stem');
  assert.deepEqual(b.eligibility.majors, ['stem']);
  assert.equal(b.eligibility.gender, 'male');
});

test('a candidate with no eligibility block stops the merge before anything is written', async (t) => {
  const bad = candidate({ name: 'No eligibility' });
  delete bad.eligibility;
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [candidate(), bad] });
  t.after(box.cleanup);
  const beforeH = await box.rawHosted();
  const beforeB = await box.rawBundled();
  const r = await box.run(SCRIPT, [box.passed]);
  assert.notEqual(r.code, 0);
  assert.equal(await box.rawHosted(), beforeH);
  assert.equal(await box.rawBundled(), beforeB);
});

test('without a passed.json argument it prints usage and fails', async (t) => {
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [] });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, []);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /usage/);
});

test('a near-duplicate URL of a live row is not added as a second scholarship', async (t) => {
  const live = entry({ id: 1, name: 'Example Science Scholarship', url: 'https://example.org/apply' });
  const variants = [
    'https://example.org/apply/',
    'http://example.org/apply',
    'https://www.example.org/apply',
    'https://example.org/apply?utm_source=newsletter',
    'https://example.org/apply#form',
  ];
  const box = await mergeBox({ hosted: [live], passed: variants.map((url) => candidate({ name: live.name, url })) });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  assert.equal((await box.readHosted()).scholarships.length, 1);
});

test('a URL that differs from a live row only in a non-tracking query value is a new scholarship', async (t) => {
  const live = entry({ id: 1, name: 'Example Science Scholarship', url: 'https://example.org/apply?award=7' });
  const box = await mergeBox({ hosted: [live], passed: [candidate({ name: live.name, url: 'https://example.org/apply?award=8&utm_source=x' })] });
  t.after(box.cleanup);
  const r = await box.run(SCRIPT, [box.passed]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await box.readHosted()).scholarships.length, 2);
});

test('the merged feed still passes the validator when a candidate is missing a required field', async (t) => {
  const missingDeadline = candidate({ name: 'No deadline', url: 'https://nd.example.org/' });
  delete missingDeadline.deadline;
  const missingLabel = candidate({ name: 'No label', url: 'https://nl.example.org/' });
  delete missingLabel.amountLabel;
  const box = await mergeBox({ hosted: [entry({ id: 1 })], passed: [missingDeadline, missingLabel] });
  t.after(box.cleanup);
  await box.run(SCRIPT, [box.passed]);
  const v = await box.run('validate-scholarships.mjs', [], { now: '2026-12-16T12:00:00Z' });
  assert.equal(v.code, 0, v.stdout);
});
