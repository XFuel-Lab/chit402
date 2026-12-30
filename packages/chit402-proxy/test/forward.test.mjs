import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import {
  tmpDir,
  startUpstream,
  startGateway,
  defaultGatewayHandler,
  closeServer,
  jsonCompletion,
  bootProxy,
  postChat,
  httpRequest,
  waitFor,
  readQueue,
  chatBody,
  FAKE_PROVIDER,
} from './helpers.mjs';

async function withServers(handler, fn) {
  const upstream = await startUpstream(handler);
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    await fn({ upstream, gateway, dataDir, ...boot });
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
}

test('response bytes, content-length, keep-alive, request bytes', async () => {
  const payload = Buffer.from(JSON.stringify(jsonCompletion()));
  await withServers((req, res, body) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': payload.length,
    });
    res.end(payload);
    void body;
  }, async ({ port, upstream }) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const once = () => new Promise((resolve, reject) => {
      const body = Buffer.from(chatBody());
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        agent,
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Authorization: FAKE_PROVIDER,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
    const first = await once();
    const second = await once();
    agent.destroy();
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(first.body, payload);
    assert.equal(String(first.headers['content-length']), String(payload.length));
    assert.equal(upstream.seen.length, 2);
    assert.equal(upstream.seen[0].body.toString('utf8'), chatBody());
  });
});

test('host, path tricks, framing, hop-by-hop, sidecar key strip', async () => {
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      Connection: 'keep-alive, x-remove-me',
      'Keep-Alive': 'timeout=5',
      TE: 'trailers',
      Trailer: 'X-Resp-Trailer',
      'X-Remove-Me': 'gone',
      'Set-Cookie': ['a=1', 'b=2'],
    });
    res.end(JSON.stringify(jsonCompletion()));
  }, async ({ port, upstream }) => {
    const badHost = await httpRequest({
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { Host: 'evil.example:80', 'Content-Type': 'application/json' },
      body: chatBody(),
    });
    assert.equal(badHost.status, 400);
    assert.equal(upstream.seen.length, 0);

    const abs = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: 'http://other-host/v1/chat/completions',
        headers: { Host: `127.0.0.1:${port}` },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(abs, 400);

    for (const trick of ['/v1/chat/completions/../secret', '/v1/%2e%2e/x', '/v1/foo\\bar', '/v1/@x', '/v1/%2f']) {
      const res = await httpRequest({ port, method: 'GET', path: trick });
      assert.equal(res.status, 400, trick);
    }

    const framed = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Length': '2',
          'Transfer-Encoding': 'chunked',
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(framed, 400);

    const ok = await postChat(port, {
      headers: {
        Connection: 'x-client-hop',
        'X-Client-Hop': 'nope',
        'X-Chit-Sidecar-Key': 'chit_sc_DUMMY_SHOULD_NOT_FORWARD',
        'Keep-Alive': 'timeout=5',
        TE: 'trailers',
        'Proxy-Authorization': 'Bearer DUMMY_PROXY',
      },
    });
    assert.equal(ok.status, 200);
    assert.equal(upstream.seen.length, 1);
    const up = upstream.seen[0];
    assert.equal(up.headers['x-chit-sidecar-key'], undefined);
    assert.equal(up.headers['x-client-hop'], undefined);
    assert.equal(up.headers['keep-alive'], undefined);
    assert.equal(up.headers.te, undefined);
    assert.equal(up.headers.trailer, undefined);
    assert.equal(up.headers['proxy-authorization'], undefined);
    assert.equal(up.headers.connection === 'x-client-hop', false);
    assert.equal(ok.headers['x-remove-me'], undefined);
    assert.equal(ok.headers.te, undefined);
    assert.equal(ok.headers.trailer, undefined);
    assert.equal(ok.headers['proxy-authenticate'], undefined);
    assert.deepEqual(ok.headers['set-cookie'], ['a=1', 'b=2']);
  });
});

test('upstream redirect is returned and not followed', async () => {
  let redirected = 0;
  const target = http.createServer((req, res) => {
    redirected += 1;
    res.writeHead(200);
    res.end('nope');
  });
  const targetPort = await new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve(target.address().port)));
  try {
    await withServers((req, res) => {
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
      res.end('redirect');
    }, async ({ port, dataDir }) => {
      const res = await postChat(port);
      assert.equal(res.status, 302);
      assert.equal(res.headers.location, `http://127.0.0.1:${targetPort}/steal`);
      assert.equal(res.body.toString('utf8'), 'redirect');
      assert.equal(redirected, 0);
      const rows = await waitFor(() => {
        const queued = readQueue(dataDir);
        return queued.length ? queued : null;
      });
      assert.ok(rows[0]);
      assert.ok(rows[0].row);
      assert.equal(rows[0].row.terminal, 'upstream_error');
    });
  } finally {
    await closeServer(target);
  }
});

test('compressed json and sse are forwarded and decoded for the digest', async () => {
  const json = Buffer.from(JSON.stringify(jsonCompletion({ model: 'served' })));
  const gz = zlib.gzipSync(json);
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length,
    });
    res.end(gz);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.deepEqual(res.body, gz);
    const rows = await waitFor(() => {
      const queued = readQueue(dataDir);
      return queued.length ? queued : null;
    });
    assert.ok(rows[0]);
    assert.ok(rows[0].row);
    assert.equal(rows[0].row.response_model_reported, 'served');
    assert.equal(rows[0].row.response_bytes_len, json.length);
    assert.equal(rows[0].row.content_encoding, 'gzip');
  });

  const deflated = zlib.deflateSync(json);
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'deflate',
    });
    res.end(deflated);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.deepEqual(res.body, deflated);
    const rows = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rows.row);
    assert.equal(rows.row.response_bytes_len, json.length);
  });

  const br = zlib.brotliCompressSync(json);
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'br',
    });
    res.end(br);
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.deepEqual(res.body, br);
    const rows = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rows.row);
    assert.equal(rows.row.response_bytes_len, json.length);
  });
});

test('unknown encoding and corrupt body become metadata_unavailable', async () => {
  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'compress',
    });
    res.end('abc');
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.equal(res.body.toString('utf8'), 'abc');
    const rows = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rows.row);
    assert.equal(rows.row.terminal, 'metadata_unavailable');
    assert.equal(Object.prototype.hasOwnProperty.call(rows.row, 'response_bytes_digest'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rows.row, 'response_bytes_len'), false);
    assert.equal(rows.row.response_digest_salted, false);
  });

  await withServers((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip',
    });
    res.end(Buffer.from('not-gzip'));
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.equal(res.body.toString('utf8'), 'not-gzip');
    const rows = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rows.row);
    assert.equal(rows.row.terminal, 'metadata_unavailable');
  });
});
