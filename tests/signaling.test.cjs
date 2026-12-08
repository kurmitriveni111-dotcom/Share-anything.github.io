'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { WebSocket } = require('ws');

const root = path.resolve(__dirname, '..');
const port = 3400 + Math.floor(Math.random() * 500);
const baseUrl = `http://127.0.0.1:${port}`;
const wsUrl = `ws://127.0.0.1:${port}/signal`;

function onceType(socket, type, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error(`Timed out waiting for ${type}`)); }, timeout);
    const handler = raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.type === type) { cleanup(); resolve(message); }
    };
    const cleanup = () => { clearTimeout(timer); socket.off('message', handler); };
    socket.on('message', handler);
  });
}

async function openSocket() {
  const socket = new WebSocket(wsUrl);
  const helloPromise = onceType(socket, 'hello');
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const hello = await helloPromise;
  assert.ok(hello.deviceId);
  return { socket, hello };
}

function send(socket, value) { socket.send(JSON.stringify(value)); }

let server;
test('server health, room creation, approval, and signaling', async t => {
  server = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ROOM_TTL_MS: '60000' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { server?.kill('SIGTERM'); });

  let healthy = false;
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) { healthy = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(healthy, true, 'health endpoint did not start');

  const host = await openSocket();
  const guest = await openSocket();
  t.after(() => { host.socket.close(); guest.socket.close(); });

  const roomCreated = onceType(host.socket, 'room-created');
  send(host.socket, { type: 'create-room', deviceName: 'Test host' });
  const room = await roomCreated;
  assert.match(room.code, /^[A-Z0-9]{6}$/);

  const guestPending = onceType(guest.socket, 'join-pending');
  const hostRequest = onceType(host.socket, 'join-request');
  send(guest.socket, { type: 'join-room', code: room.code, deviceName: 'Test guest', deviceInfo: { platform: 'test' } });
  const pending = await guestPending;
  const request = await hostRequest;
  assert.equal(pending.code, room.code);

  const approved = onceType(guest.socket, 'join-approved');
  const joined = onceType(host.socket, 'peer-joined');
  send(host.socket, { type: 'approve-join', requestId: request.requestId });
  const [approvedMessage, joinedMessage] = await Promise.all([approved, joined]);
  assert.equal(approvedMessage.code, room.code);
  assert.equal(joinedMessage.peerId, guest.hello.deviceId);

  const signal = onceType(guest.socket, 'signal');
  send(host.socket, {
    type: 'signal',
    target: guest.hello.deviceId,
    payload: { kind: 'offer', sdp: { type: 'offer', sdp: 'test-sdp' } }
  });
  const relayed = await signal;
  assert.equal(relayed.from, host.hello.deviceId);
  assert.equal(relayed.payload.kind, 'offer');

  const closed = onceType(guest.socket, 'room-closed');
  send(host.socket, { type: 'leave-room' });
  assert.match((await closed).reason, /owner/i);
});
