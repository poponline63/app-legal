// Loaded with `node --import` into every script the tests run. Two jobs:
//
// 1. FAKE_NOW (any Date.parse-able string) pins the clock, so "today" in the
//    scripts is whatever the test says, in whatever TZ the test sets.
// 2. A network guard: fetch() to anything but the local stub server throws
//    before a socket opens, so a test can never reach a real scholarship site.
//    The guard prints NETWORK-GUARD to stderr so tests can assert it never fired.

const fixed = process.env.FAKE_NOW;
if (fixed) {
  const t = Date.parse(fixed);
  if (Number.isNaN(t)) throw new Error(`FAKE_NOW is not a date: ${fixed}`);
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(t);
      else super(...args);
    }
    static now() {
      return t;
    }
  }
  globalThis.Date = FakeDate;
}

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (!LOCAL.has(url.hostname)) {
    process.stderr.write(`NETWORK-GUARD blocked ${url.hostname}\n`);
    return Promise.reject(new Error(`network guard: ${url.hostname} is not the local stub`));
  }
  return realFetch(input, init);
};
