// Fixture for run-tests-limits.test.mjs, not discovered by run-tests (no .test.mjs suffix).
// Cleanup in afterEach and in t.after runs before the leak guard looks.
import { afterEach, test } from 'node:test';
import { createServer } from 'node:http';

let shared;

test('closes the server in afterEach', async () => {
  shared = createServer(() => {});
  await new Promise((done) => shared.listen(0, '127.0.0.1', done));
});

afterEach(() => new Promise((done) => {
  const server = shared;
  shared = null;
  if (!server || !server.listening) return done();
  server.close(() => done());
}));

test('closes the server in t.after', async (t) => {
  const server = createServer(() => {});
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(() => done())));
});

test('clears an interval in t.after', (t) => {
  const timer = setInterval(() => {}, 60_000);
  timer.unref();
  t.after(() => clearInterval(timer));
});
