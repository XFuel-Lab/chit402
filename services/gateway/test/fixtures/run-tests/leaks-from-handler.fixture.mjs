// Fixture for run-tests-limits.test.mjs, not discovered by run-tests.
// setTimeout is called from gateway code while express is still on the stack.
// The immediate caller is this file. A later express frame must not hide it.
import http from 'node:http';
import express from 'express';
import { test } from 'node:test';

function armGatewayTimer() {
  const timer = setTimeout(() => {}, 60_000);
  timer.unref();
}

test('a gateway timer armed inside an express handler is a leak', async () => {
  const app = express();
  app.get('/arm', (_req, res) => {
    armGatewayTimer();
    res.end('ok');
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/arm`);
    if (res.status !== 200) throw new Error(`arm status ${res.status}`);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
