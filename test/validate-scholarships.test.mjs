import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, entry, feed, knownBug } from './helpers/sandbox.mjs';
import { stubServer, reply } from './helpers/stub-server.mjs';

const SCRIPT = 'validate-scholarships.mjs';
const NOW = '2026-12-16T19:00:00Z'; // noon in Phoenix

let box;
before(async () => {
  box = await sandbox({ scripts: [SCRIPT] });
});
after(() => box.cleanup());

let n = 0;
async function validate(payload, opts = {}) {
  const file = await box.write(`case-${++n}.json`, payload);
  return box.run(SCRIPT, [file], { now: NOW, ...opts });
}

/** Valid feed of two entries, then `mutate` breaks it. */
function broken(mutate) {
  const f = feed([entry({ id: 1 }), entry({ id: 2, name: 'Second Award', url: 'https://example.org/2' })]);
  mutate(f, f.scholarships[0]);
  return f;
}

test('a well-formed feed passes with no warnings', async () => {
  const r = await validate(broken(() => {}));
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /PASS {2}No problems found/);
});

test('optional fields may be absent or null', async () => {
  const r = await validate(
    broken((f, s) => {
      delete s.eligibility.gpa_min;
      s.eligibility.majors = null;
      s.eligibility.ethnicity = null;
      s.eligibility.gender = null;
      for (const k of ['financial_need', 'first_gen', 'military', 'community_service', 'athletics']) delete s.eligibility[k];
    })
  );
  assert.equal(r.code, 0, r.stdout);
});

// Every hard-error rule, each with a payload that breaks only that rule.
const REQUIRED = {
  id: 'number',
  name: 'string',
  organization: 'string',
  amount: 'number',
  amountLabel: 'string',
  deadline: 'string',
  description: 'string',
  url: 'string',
  category: 'string',
  noEssay: 'boolean',
  renewable: 'boolean',
};
const wrongValue = { number: '7', string: 7, boolean: 'false' };

const cases = [
  ['root is not an object', [entry()], /Root must be an object, got array/],
  ['version missing', broken((f) => delete f.version), /"version" must be a positive integer/],
  ['version is zero', broken((f) => (f.version = 0)), /"version" must be a positive integer/],
  ['version is a fraction', broken((f) => (f.version = 1.5)), /"version" must be a positive integer/],
  ['version is a string', broken((f) => (f.version = '5')), /"version" must be a positive integer/],
  ['updatedAt missing', broken((f) => delete f.updatedAt), /"updatedAt" must be a YYYY-MM-DD date/],
  ['updatedAt not zero-padded', broken((f) => (f.updatedAt = '2026-11-9')), /"updatedAt" must be a YYYY-MM-DD date/],
  ['updatedAt impossible day', broken((f) => (f.updatedAt = '2026-02-30')), /"updatedAt" must be a YYYY-MM-DD date/],
  ['scholarships not an array', broken((f) => (f.scholarships = { 1: entry() })), /"scholarships" must be an array/],
  ['scholarships empty', broken((f) => (f.scholarships = [])), /"scholarships" is empty/],
  ['entry is null', broken((f) => (f.scholarships[1] = null)), /scholarships\[1\]: entry must be an object, got null/],
  ['entry is a string', broken((f) => (f.scholarships[1] = 'x')), /entry must be an object, got string/],
  ...Object.keys(REQUIRED).map((k) => [`required field ${k} missing`, broken((f, s) => delete s[k]), new RegExp(`missing required field "${k}"`)]),
  ...Object.keys(REQUIRED).map((k) => [`required field ${k} null`, broken((f, s) => (s[k] = null)), new RegExp(`missing required field "${k}"`)]),
  ...Object.entries(REQUIRED).map(([k, type]) => [
    `required field ${k} wrong type`,
    broken((f, s) => (s[k] = wrongValue[type])),
    new RegExp(`"${k}" must be ${type}`),
  ]),
  ['id zero', broken((f, s) => (s.id = 0)), /"id" must be a positive integer/],
  ['id fraction', broken((f, s) => (s.id = 1.5)), /"id" must be a positive integer/],
  ['duplicate id', broken((f) => (f.scholarships[1].id = 1)), /duplicate id 1, first seen at scholarships\[0\]/],
  ['blank name', broken((f, s) => (s.name = '   ')), /"name" is blank/],
  ['negative amount', broken((f, s) => (s.amount = -5)), /"amount" cannot be negative/],
  ['deadline in US format', broken((f, s) => (s.deadline = '12/31/2026')), /"deadline" must be a YYYY-MM-DD date/],
  ['deadline impossible day', broken((f, s) => (s.deadline = '2027-02-29')), /"deadline" must be a YYYY-MM-DD date/],
  ['url with no scheme', broken((f, s) => (s.url = 'example.org/apply')), /"url" is not a well-formed http or https URL/],
  ['url with ftp scheme', broken((f, s) => (s.url = 'ftp://example.org/apply')), /"url" is not a well-formed http or https URL/],
  ['url with javascript scheme', broken((f, s) => (s.url = 'javascript:alert(1)')), /"url" is not a well-formed http or https URL/],
  ['tags missing', broken((f, s) => delete s.tags), /"tags" must be an array/],
  ['tags not an array', broken((f, s) => (s.tags = 'national')), /"tags" must be an array/],
  ['tags hold a non-string', broken((f, s) => (s.tags = ['ok', 3])), /"tags" must contain only strings/],
  ['eligibility missing', broken((f, s) => delete s.eligibility), /eligibility must be an object, got undefined/],
  ['eligibility is an array', broken((f, s) => (s.eligibility = [])), /eligibility must be an object, got array/],
  ['grade_levels missing', broken((f, s) => delete s.eligibility.grade_levels), /grade_levels must be an array/],
  ['grade_levels a string', broken((f, s) => (s.eligibility.grade_levels = 'high_school_senior')), /grade_levels must be an array/],
  ['states missing', broken((f, s) => delete s.eligibility.states), /states must be an array/],
  ['states a string', broken((f, s) => (s.eligibility.states = 'AZ')), /states must be an array/],
  ['gpa_min a string', broken((f, s) => (s.eligibility.gpa_min = '3.0')), /gpa_min must be a number or null/],
  ['gpa_min above 5', broken((f, s) => (s.eligibility.gpa_min = 5.1)), /gpa_min 5.1 is outside 0 to 5/],
  ['gpa_min below 0', broken((f, s) => (s.eligibility.gpa_min = -1)), /gpa_min -1 is outside 0 to 5/],
  ['majors a string', broken((f, s) => (s.eligibility.majors = 'stem')), /majors must be an array or null/],
  ['ethnicity a string', broken((f, s) => (s.eligibility.ethnicity = 'hispanic')), /ethnicity must be an array or null/],
  ...['financial_need', 'first_gen', 'military', 'community_service', 'athletics'].map((k) => [
    `eligibility.${k} not a boolean`,
    broken((f, s) => (s.eligibility[k] = 'yes')),
    new RegExp(`eligibility\\.${k} must be a boolean when present`),
  ]),
  ['gender a number', broken((f, s) => (s.eligibility.gender = 1)), /gender must be a string or null/],
];

for (const [name, payload, message] of cases) {
  test(`fails: ${name}`, async () => {
    const r = await validate(payload);
    assert.equal(r.code, 1, `expected a hard error\n${r.stdout}`);
    assert.match(r.stdout, message);
    assert.match(r.stdout, /FAIL {2}Do not publish this file\./);
  });
}

test('the error points at the entry by index and id', async () => {
  const r = await validate(broken((f) => (f.scholarships[1].amount = -1)));
  assert.match(r.stdout, /scholarships\[1\] \(id 2\): "amount" cannot be negative/);
});

test('warnings only: past deadline, unknown grade level and unknown major still pass', async () => {
  const r = await validate(
    broken((f, s) => {
      s.deadline = '2026-12-15';
      s.eligibility.grade_levels = ['middle_school'];
      s.eligibility.majors = ['astrology'];
    })
  );
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /expired {4}1/);
  assert.match(r.stdout, /deadline 2026-12-15 has already passed/);
  assert.match(r.stdout, /unknown grade level "middle_school"/);
  assert.match(r.stdout, /unknown major "astrology"/);
  assert.match(r.stdout, /PASS {2}Publishable, but review the warnings above\./);
});

test('a deadline of today is not counted as expired', async () => {
  const r = await validate(broken((f, s) => (s.deadline = '2026-12-16')), { tz: 'America/Phoenix' });
  assert.equal(r.code, 0, r.stdout);
  assert.match(r.stdout, /expired {4}0/);
});

test('a file that is not JSON fails', async () => {
  const file = await box.write('not-json.json', '{"version": 1, "scholarships": [');
  const r = await box.run(SCRIPT, [file], { now: NOW });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /FAIL {2}Could not read the dataset/);
});

test('a missing file fails', async () => {
  const r = await box.run(SCRIPT, [box.path('nope.json')], { now: NOW });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not read the dataset/);
});

test('with no path it validates data/scholarships.json next to the script', async (t) => {
  const own = await sandbox({ scripts: [SCRIPT], hosted: feed([]) });
  t.after(own.cleanup);
  const r = await own.run(SCRIPT, [], { now: NOW });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /"scholarships" is empty/);
});

test('--url validates a fetched feed (local stub) and fails on an HTTP error', async (t) => {
  const server = await stubServer({
    '/good.json': reply.status(200, JSON.stringify(feed([entry()])), { 'content-type': 'application/json' }),
    '/gone.json': reply.status(404),
  });
  t.after(() => server.close());
  const good = await box.run(SCRIPT, ['--url', server.url('/good.json')], { now: NOW });
  assert.equal(good.code, 0, good.stdout + good.stderr);
  const gone = await box.run(SCRIPT, ['--url', server.url('/gone.json')], { now: NOW });
  assert.equal(gone.code, 1);
  assert.match(gone.stderr, /Fetch failed: 404/);
  assert.doesNotMatch(good.stderr + gone.stderr, /NETWORK-GUARD/);
});

for (const tz of ['UTC', 'America/Phoenix', 'Pacific/Honolulu']) {
  test(`time zone ${tz}: a valid feed passes`, async () => {
    const r = await validate(broken(() => {}), { tz });
    assert.equal(r.code, 0, r.stdout);
  });
}

for (const tz of ['Asia/Tokyo', 'Europe/Berlin']) {
  test(`time zone ${tz}: a valid feed passes`, knownBug('isIsoDate builds a local-midnight Date and compares its UTC date, so east of UTC every valid date (updatedAt and all deadlines) is rejected'), async () => {
    const r = await validate(broken(() => {}), { tz });
    assert.equal(r.code, 0, r.stdout);
  });
}
