// Test sandbox for the data/ scripts.
//
// The scripts read and write files next to themselves (data/scholarships.json)
// and one level up (../../scholarme/src/data/scholarships.json for the app's
// bundled copy). To test them without touching the real files, each test copies
// the script it needs into a fresh temp folder laid out the same way:
//
//   <tmp>/repo/data/<script>.mjs
//   <tmp>/repo/data/scholarships.json          hosted feed (fixture)
//   <tmp>/repo/discover/                       prune-feed output
//   <tmp>/scholarme/src/data/scholarships.json bundled feed (fixture)
//
// Scripts run as child processes with a minimal environment (no tokens, no
// proxy settings), a pinned clock and time zone, and the network guard from
// preload.mjs.

import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, '..', '..');
const PRELOAD = pathToFileURL(join(HERE, 'preload.mjs')).href;

/** A valid scholarship entry. Override any field. */
export function entry(overrides = {}) {
  const base = {
    id: 1,
    name: 'Example Science Scholarship',
    organization: 'Example Foundation',
    amount: 1000,
    amountLabel: '$1,000',
    deadline: '2027-03-01',
    description: 'Fixture entry for tests.',
    url: 'https://example.org/apply',
    eligibility: {
      gpa_min: 3,
      grade_levels: ['high_school_senior'],
      states: [],
      ethnicity: null,
      financial_need: false,
      first_gen: false,
      military: false,
      gender: null,
      majors: null,
      community_service: false,
      athletics: false,
    },
    category: 'merit',
    noEssay: false,
    renewable: false,
    tags: ['national'],
  };
  return { ...base, ...overrides };
}

/** A valid hosted feed around the given entries. */
export function feed(scholarships, overrides = {}) {
  return { version: 5, updatedAt: '2026-11-09', scholarships, ...overrides };
}

const json = (v) => JSON.stringify(v, null, 2);

/**
 * Make a sandbox. `scripts` are file names in data/ to copy in. `hosted` and
 * `bundled` are written as the two feeds when given (bundled may be a bare
 * array or an object, like the real app copy can be).
 */
export async function sandbox({ scripts, hosted, bundled } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'feed-test-'));
  const dataDir = join(root, 'repo', 'data');
  const discoverDir = join(root, 'repo', 'discover');
  const bundledPath = join(root, 'scholarme', 'src', 'data', 'scholarships.json');
  const hostedPath = join(dataDir, 'scholarships.json');
  await mkdir(dataDir, { recursive: true });
  await mkdir(discoverDir, { recursive: true });
  for (const s of scripts ?? []) await copyFile(join(REPO, 'data', s), join(dataDir, s));
  if (hosted !== undefined) await writeFile(hostedPath, typeof hosted === 'string' ? hosted : json(hosted));
  if (bundled !== undefined) {
    await mkdir(dirname(bundledPath), { recursive: true });
    await writeFile(bundledPath, json(bundled));
  }

  const box = {
    root,
    dataDir,
    discoverDir,
    hostedPath,
    bundledPath,
    script: (name) => join(dataDir, name),
    path: (...p) => join(root, ...p),
    async write(rel, value) {
      const p = join(root, rel);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, typeof value === 'string' ? value : json(value));
      return p;
    },
    readJson: async (p) => JSON.parse(await readFile(p, 'utf8')),
    readHosted: async () => JSON.parse(await readFile(hostedPath, 'utf8')),
    readBundled: async () => JSON.parse(await readFile(bundledPath, 'utf8')),
    rawHosted: () => readFile(hostedPath, 'utf8'),
    rawBundled: () => readFile(bundledPath, 'utf8'),
    listDiscover: () => readdir(discoverDir),
    cleanup: () => rm(root, { recursive: true, force: true }),
    /** Run data/<name> from inside the sandbox. */
    run: (name, args = [], opts = {}) => runNode(join(dataDir, name), args, { cwd: root, ...opts }),
  };
  return box;
}

/**
 * Run a script with the preload, a pinned clock (`now`) and time zone (`tz`).
 * Resolves with { code, stdout, stderr }; never rejects on a non-zero exit.
 */
export function runNode(scriptPath, args = [], { tz = 'UTC', now, env = {}, cwd, timeoutMs = 60000 } = {}) {
  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TZ: tz,
    NO_PROXY: '*',
    no_proxy: '*',
    ...(now ? { FAKE_NOW: now } : {}),
    ...env,
  };
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', PRELOAD, scriptPath, ...args], {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${scriptPath} did not finish in ${timeoutMs} ms\n${stdout}\n${stderr}`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

/**
 * Options for a test that pins down a real bug. The test is skipped with the
 * reason so the suite stays green, but `RUN_KNOWN_BUGS=1 npm test` runs it, and
 * it should fail until the bug is fixed.
 */
export function knownBug(reason) {
  return process.env.RUN_KNOWN_BUGS ? {} : { skip: `BUG: ${reason}` };
}
