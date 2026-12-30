/**
 * Headless Chrome page helper for offline layout checks.
 * Node 20 has no global WebSocket, so the debugger socket falls back to a small client.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function chromeBin() {
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = spawnSync('which', [name], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  return '';
}

async function waitForJson(url) {
  const start = Date.now();
  while (Date.now() - start < 8000) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`chrome debugger did not start at ${url}`);
}

async function waitForDebuggerPort(profile) {
  const portFile = join(profile, 'DevToolsActivePort');
  const start = Date.now();
  while (Date.now() - start < 8000) {
    try {
      const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`chrome debugger did not start in ${profile}`);
}

function encodeFrame(text, opcode = 0x1) {
  const payload = Buffer.isBuffer(text) ? text : Buffer.from(text);
  const mask = randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | payload.length;
    mask.copy(header, 2);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
    mask.copy(header, 10);
  }
  return Buffer.concat([header, masked]);
}

function openDebuggerSocket(url) {
  if (typeof WebSocket === 'function') {
    const ws = new WebSocket(url);
    const listeners = [];
    ws.addEventListener('message', (event) => {
      for (const listener of listeners) listener(String(event.data));
    });
    return {
      opened: new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve);
        ws.addEventListener('error', reject);
      }),
      send(text) { ws.send(text); },
      onMessage(listener) { listeners.push(listener); },
      close() { ws.close(); },
    };
  }

  const target = new URL(url);
  const socket = connect({ host: target.hostname, port: Number(target.port) });
  const key = randomBytes(16).toString('base64');
  const listeners = [];
  let buffer = Buffer.alloc(0);
  let handshake = '';
  let ready = false;
  let fragments = [];

  const opened = new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.on('connect', () => {
      socket.write(
        `GET ${target.pathname}${target.search} HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    socket.on('data', (chunk) => {
      if (!ready) {
        handshake += chunk.toString('binary');
        const split = handshake.indexOf('\r\n\r\n');
        if (split < 0) return;
        const head = handshake.slice(0, split);
        const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        if (!head.startsWith('HTTP/1.1 101') || !head.includes(accept)) {
          reject(new Error('chrome debugger websocket handshake failed'));
          socket.destroy();
          return;
        }
        ready = true;
        buffer = Buffer.from(handshake.slice(split + 4), 'binary');
        resolve();
      } else {
        buffer = Buffer.concat([buffer, chunk]);
      }
      drain();
    });
  });

  function drain() {
    while (ready && buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const fin = (buffer[0] & 0x80) !== 0;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let payload = buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        payload = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
      }
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeFrame(payload, 0xA));
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        fragments.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(fragments).toString();
        fragments = [];
        for (const listener of listeners) listener(text);
      }
    }
  }

  return {
    opened,
    send(text) { socket.write(encodeFrame(text)); },
    onMessage(listener) { listeners.push(listener); },
    close() { socket.end(); },
  };
}

async function removeTree(path) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 19 || (err && err.code !== 'ENOTEMPTY' && err.code !== 'EBUSY' && err.code !== 'EPERM')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function stopChrome(chrome) {
  if (chrome.exitCode == null && chrome.signalCode == null) {
    try { process.kill(-chrome.pid, 'SIGKILL'); } catch {
      try { chrome.kill('SIGKILL'); } catch {}
    }
    await new Promise((resolve) => {
      if (chrome.exitCode != null || chrome.signalCode != null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 2000);
      chrome.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function withChromePage(html, viewport, run, label = 'chrome layout check') {
  const bin = chromeBin();
  assert.notEqual(bin, '', `chrome is required for the ${label}`);
  const dir = mkdtempSync(join(tmpdir(), 'chrome-page-'));
  const file = join(dir, 'page.html');
  writeFileSync(file, html);
  const profile = mkdtempSync(join(tmpdir(), 'chrome-profile-'));
  const chrome = spawn(bin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    `--window-size=${viewport.width},${viewport.height}`,
    'about:blank',
  ], { stdio: 'ignore', detached: true });
  let socket;
  try {
    const port = await waitForDebuggerPort(profile);
    await waitForJson(`http://127.0.0.1:${port}/json/version`);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const pageTarget = targets.find((item) => item.type === 'page') || targets[0];
    socket = openDebuggerSocket(pageTarget.webSocketDebuggerUrl);
    await socket.opened;
    let nextId = 0;
    const pending = new Map();
    socket.onMessage((text) => {
      const msg = JSON.parse(text);
      if (msg.id && pending.has(msg.id)) pending.get(msg.id)(msg);
    });
    const send = (method, params = {}) => new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await send('Page.navigate', { url: pathToFileURL(file).href });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const widthCheck = await send('Runtime.evaluate', { expression: 'innerWidth', returnByValue: true });
    assert.equal(widthCheck.result.result.value, viewport.width);
    return await run(send);
  } finally {
    if (socket) socket.close();
    await stopChrome(chrome);
    await removeTree(dir);
    await removeTree(profile);
  }
}
