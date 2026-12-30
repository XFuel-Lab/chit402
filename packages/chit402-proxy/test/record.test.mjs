import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  tmpDir,
  startUpstream,
  startGateway,
  defaultGatewayHandler,
  closeServer,
  jsonCompletion,
  bootProxy,
  postChat,
  waitFor,
  readQueue,
  readArchive,
  chatBody,
  decodeSalt,
  requestDigest,
  responseDigest,
  FAKE_PROVIDER,
  FAKE_SIDECAR,
} from './helpers.mjs';
import { validateRow } from '../src/observe.js';
import fs from 'node:fs';
import path from 'node:path';

async function withServers(handler, fn, gatewayHandler = defaultGatewayHandler) {
  const upstream = await startUpstream(handler);
  const gateway = await startGateway(gatewayHandler);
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

test('non-stream row has two salted digests', async () => {
  const body = Buffer.from(JSON.stringify(jsonCompletion()));
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  }, async ({ port, dataDir }) => {
    const reqBody = Buffer.from(chatBody());
    const res = await postChat(port, { body: reqBody });
    assert.equal(res.status, 200);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.ok(rec.row);
    assert.equal(rec.row.schema, 'chit402.sidecar_call.v1');
    assert.equal(rec.row.request_digest_salted, true);
    assert.equal(rec.row.response_digest_salted, true);
    assert.notEqual(rec.request_salt, rec.response_salt);
    const reqSalt = decodeSalt(rec.request_salt);
    const resSalt = decodeSalt(rec.response_salt);
    assert.equal(rec.row.request_digest, requestDigest(reqSalt, reqBody));
    assert.equal(rec.row.response_bytes_digest, responseDigest(resSalt, body));
    const changed = Buffer.from(body);
    changed[0] ^= 1;
    assert.notEqual(rec.row.response_bytes_digest, responseDigest(resSalt, changed));
    assert.equal(validateRow(rec.row).ok, true);
  });
});

test('stream done reaches client before upstream ends', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const firstEvent = 'data: {"id":"gen_s","model":"demo","choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}\n\n';
  const done = 'data: [DONE]\n\n';
  await withServers(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(firstEvent);
    await gate;
    res.end(done);
  }, async ({ port, dataDir }) => {
    const body = Buffer.from(chatBody({ stream: true }));
    const firstChunk = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Authorization: FAKE_PROVIDER,
        },
      }, (res) => {
        res.once('data', (chunk) => {
          resolve({ chunk: chunk.toString('utf8'), res });
        });
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.match(firstChunk.chunk, /Hi/);
    release();
    await new Promise((resolve) => firstChunk.res.on('end', resolve));
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(readQueue(dataDir).length, 1);
    assert.equal(rec.row.terminal, 'done');
    assert.equal(rec.row.stream, true);
    const full = Buffer.from(firstEvent + done);
    assert.equal(rec.row.response_bytes_digest, responseDigest(decodeSalt(rec.response_salt), full));
    assert.equal(rec.row.response_bytes_len, full.length);
  });
});

test('stream drop before DONE is truncated', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}\n\n');
    setTimeout(() => res.socket.destroy(), 30);
  }, async ({ port, dataDir }) => {
    try {
      await postChat(port, { body: chatBody({ stream: true }) });
    } catch {
      /* incomplete response is expected */
    }
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'truncated');
  });
});

test('requested and reported models, usage, tools, idempotency', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion({
      model: 'served-model',
      usage: { prompt_tokens: 900000, completion_tokens: 800000, total_tokens: 1700000, cost: 0.012 },
      choices: [
        { finish_reason: 'tool_calls', message: { tool_calls: [{ id: '1' }] } },
        { finish_reason: 'stop', message: { content: 'x' } },
      ],
    })));
  }, async ({ port, dataDir }) => {
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.requested_model, 'demo');
    assert.equal(rec.row.response_model_reported, 'served-model');
    assert.equal(rec.row.usage_reported.prompt_tokens, 900000);
    assert.equal(rec.row.usage_reported.source, 'upstream_reported');
    assert.equal(Object.prototype.hasOwnProperty.call(rec.row, 'payment'), false);
    assert.equal(rec.row.cost_reported.amount, '0.012');
    assert.equal(rec.row.finish_reason, 'tool_calls');
  });

  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', model: 'demo', choices: [{ finish_reason: 'stop' }] }));
  }, async ({ port, dataDir }) => {
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.usage_reported.prompt_tokens, null);
    assert.equal(rec.row.usage_reported.completion_tokens, null);
    assert.equal(rec.row.usage_reported.total_tokens, null);
  });

  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion()));
  }, async ({ port, dataDir }) => {
    await postChat(port, { headers: { 'Idempotency-Key': 'retry-1' } });
    await postChat(port, { headers: { 'Idempotency-Key': 'retry-1' } });
    const rows = await waitFor(() => {
      const queued = readQueue(dataDir);
      return queued.length >= 2 ? queued : null;
    });
    assert.equal(rows[0].row.call_id, rows[1].row.call_id);
    assert.equal(rows[0].row.attempt_index, 1);
    assert.equal(rows[1].row.attempt_index, 2);
    assert.equal(rows[0].row.idempotency_key, 'retry-1');

    await Promise.all([
      postChat(port, { headers: { 'Idempotency-Key': 'conc-1' } }),
      postChat(port, { headers: { 'Idempotency-Key': 'conc-1' } }),
    ]);
    const all = await waitFor(() => {
      const queued = readQueue(dataDir);
      return queued.length >= 4 ? queued : null;
    });
    const conc = all.filter((item) => item.row.idempotency_key === 'conc-1');
    assert.equal(conc.length, 2);
    assert.equal(conc[0].row.call_id, conc[1].row.call_id);

    await postChat(port, { headers: { 'Idempotency-Key': 'bad key!' } });
    const last = await waitFor(() => {
      const queued = readQueue(dataDir);
      return queued.length >= 5 ? queued[queued.length - 1] : null;
    });
    assert.equal(Object.prototype.hasOwnProperty.call(last.row, 'idempotency_key'), false);
  });
});

test('recompute digests and proof archive survives restart', async () => {
  const resp = Buffer.from(JSON.stringify(jsonCompletion()));
  const upstream = await startUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(resp);
  });
  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  const reqBody = Buffer.from(chatBody());
  let boot;
  try {
    boot = await bootProxy({
    upstream: `${upstream.origin}/v1`,
    gateway: gateway.origin,
    dataDir,
  });
    await postChat(boot.port, { body: reqBody });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.request_digest, requestDigest(decodeSalt(rec.request_salt), reqBody));
    assert.equal(rec.row.response_bytes_digest, responseDigest(decodeSalt(rec.response_salt), resp));
    await boot.proxy.flush();
    await waitFor(() => readArchive(dataDir)[0] || null);
    const archived = readArchive(dataDir)[0];
    assert.equal(typeof archived.receipt_id, 'string');
    assert.ok(archived.receipt_id.length > 0);
    if (boot) await boot.proxy.close();
    boot = await bootProxy({
      upstream: `${upstream.origin}/v1`,
      gateway: gateway.origin,
      dataDir,
    });
    const again = readArchive(dataDir)[0];
    assert.equal(again.receipt_id, archived.receipt_id);
    assert.equal(again.request_salt, archived.request_salt);
    assert.equal(readQueue(dataDir).length, 0);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(upstream.server);
    await closeServer(gateway.server);
  }
});

test('client abort, upstream 500, connection refused', async () => {
  await withServers(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    await new Promise((resolve) => setTimeout(resolve, 400));
    res.end(JSON.stringify(jsonCompletion()));
  }, async ({ port, dataDir }) => {
    await new Promise((resolve) => {
      const body = Buffer.from(chatBody());
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: {
          Host: `127.0.0.1:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': body.length,
        },
      });
      req.on('error', () => resolve());
      req.end(body);
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 50);
    });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'client_abort');
  });

  await withServers((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"nope"}');
  }, async ({ port, dataDir }) => {
    const res = await postChat(port);
    assert.equal(res.status, 500);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'upstream_error');
    assert.equal(rec.row.http_status, 500);
  });

  const gateway = await startGateway(defaultGatewayHandler);
  const dataDir = tmpDir();
  let boot;
  try {
    boot = await bootProxy({
    upstream: 'http://127.0.0.1:1/v1',
    gateway: gateway.origin,
    dataDir,
  });
    const res = await postChat(boot.port);
    assert.equal(res.status, 502);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'upstream_error');
    assert.equal(rec.row.http_status, 0);
  } finally {
    if (boot) await boot.proxy.close();
    await closeServer(gateway.server);
  }
});

test('sse without DONE uses finish_reason; split events', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"finish_reason":"stop"}]');
    res.end('}\n\n');
  }, async ({ port, dataDir }) => {
    await postChat(port, { body: chatBody({ stream: true }) });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'done');
    assert.equal(rec.row.finish_reason, 'stop');
  });

  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"x"},"finish_reason":null}]}\n\n');
  }, async ({ port, dataDir }) => {
    await postChat(port, { body: chatBody({ stream: true }) });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.terminal, 'truncated');
  });
});

test('privacy: secrets stay out of logs, files, and uploads', async () => {
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jsonCompletion({
      choices: [{ finish_reason: 'stop', message: { content: 'SECRET_BODY_TEXT_messages_prompt' } }],
    })));
  }, async ({ port, dataDir, logs, upstream, gateway, proxy }) => {
    await postChat(port, {
      body: JSON.stringify({
        model: 'demo',
        messages: [{ role: 'user', content: 'SECRET_BODY_TEXT_messages_prompt' }],
        prompt: 'SECRET_BODY_TEXT_messages_prompt',
        payment_ref_asserted: 'pay_dummy',
      }),
      headers: {
        'api-key': 'DUMMY_API_KEY',
        'x-api-key': 'DUMMY_X_API_KEY',
        'x-goog-api-key': 'DUMMY_GOOG_KEY',
      },
    });
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    await proxy.flush();
    const uploaded = JSON.stringify(gateway.seen);
    assert.equal(uploaded.includes('SECRET_BODY_TEXT_messages_prompt'), false);
    assert.equal(uploaded.includes('messages'), false);
    assert.equal(uploaded.includes('payment_ref_asserted'), false);
    assert.equal(uploaded.includes(FAKE_PROVIDER), false);
    assert.equal(upstream.seen[0].headers.authorization, FAKE_PROVIDER);
    const disk = walk(dataDir);
    assert.equal(disk.includes(FAKE_PROVIDER), false);
    assert.equal(disk.includes('DUMMY_PROVIDER_KEY_abc'), false);
    const logText = logs.text();
    assert.equal(logText.includes(FAKE_PROVIDER), false);
    assert.equal(logText.includes(rec.request_salt), false);
    const cfg = fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8');
    assert.equal(cfg.includes(FAKE_SIDECAR), true);
    for (const file of fs.readdirSync(dataDir)) {
      if (file === 'config.json') continue;
      const text = fs.readFileSync(path.join(dataDir, file), 'utf8');
      assert.equal(text.includes(FAKE_SIDECAR), false, file);
    }
  });
});

function walk(dir) {
  let out = '';
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out += walk(full);
    else out += fs.readFileSync(full, 'utf8');
  }
  return out;
}

test('null usage tokens pass the gateway sidecar validator', async () => {
  const { parseSidecarBatch } = await import('../../../services/gateway/src/sidecar-rows.js');
  await withServers((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'x', model: 'demo', choices: [{ finish_reason: 'stop' }] }));
  }, async ({ port, dataDir, gateway, proxy }) => {
    await postChat(port);
    const rec = await waitFor(() => readQueue(dataDir)[0] || null);
    assert.equal(rec.row.usage_reported.prompt_tokens, null);
    assert.equal(rec.row.usage_reported.completion_tokens, null);
    assert.equal(rec.row.usage_reported.total_tokens, null);
    assert.equal(rec.row.usage_reported.source, 'upstream_reported');
    assert.equal(validateRow(rec.row).ok, true);

    const queued = parseSidecarBatch({ rows: [rec.row] });
    assert.equal(queued.ok, true);
    assert.equal(queued.rows[0].usage_reported.prompt_tokens, null);
    assert.equal(queued.rows[0].usage_reported.completion_tokens, null);
    assert.equal(queued.rows[0].usage_reported.total_tokens, null);

    await proxy.flush();
    const uploaded = await waitFor(() => gateway.seen[0] || null);
    const parsed = parseSidecarBatch(uploaded.json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.rows[0].usage_reported.prompt_tokens, null);
    assert.equal(parsed.rows[0].usage_reported.completion_tokens, null);
    assert.equal(parsed.rows[0].usage_reported.total_tokens, null);
  });
});
