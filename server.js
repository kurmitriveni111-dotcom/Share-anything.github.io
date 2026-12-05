import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const PORT = Number(process.env.PORT || 8080);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
const rooms = new Map();
const clients = new Map();
const MAX_ROOM_SIZE = 12;
const ROOM_TTL = 2 * 60 * 60 * 1000;
const TURN_TTL_SECONDS = Math.max(300, Number(process.env.TURN_TTL_SECONDS || 3600));
const WS_OPEN = 1;

// Minimal RFC 6455 server connection. The browser only sends small JSON signaling messages;
// file bytes use WebRTC DataChannels and never pass through this WebSocket implementation.
class WSConnection extends EventEmitter {
  constructor(socket, head = Buffer.alloc(0), maxPayload = 256 * 1024) {
    super();
    this.socket = socket;
    this.readyState = WS_OPEN;
    this.maxPayload = maxPayload;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = 0;
    socket.setNoDelay(true);
    socket.on('data', chunk => this.consume(chunk));
    socket.on('close', () => this.finish());
    socket.on('error', err => { this.emit('error', err); this.finish(); });
    if (head?.length) queueMicrotask(() => this.consume(head));
  }
  send(value) {
    if (this.readyState !== WS_OPEN) return;
    const data = Buffer.from(String(value));
    this.socket.write(this.frame(0x1, data));
  }
  close(code = 1000, reason = '') {
    if (this.readyState !== WS_OPEN) return;
    const text = Buffer.from(String(reason).slice(0, 100));
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0); text.copy(payload, 2);
    this.readyState = 2;
    try { this.socket.write(this.frame(0x8, payload)); } catch {}
    this.socket.end();
  }
  frame(opcode, payload) {
    const length = payload.length;
    let header;
    if (length < 126) { header = Buffer.alloc(2); header[1] = length; }
    else if (length < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(length, 2); }
    else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(length), 2); }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  }
  consume(chunk) {
    if (this.readyState === 3) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f, masked = !!(b1 & 0x80);
      let length = b1 & 0x7f, offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) { this.close(1009, 'Message too large'); return; }
        length = Number(big); offset = 10;
      }
      if (!masked) { this.close(1002, 'Client frames must be masked'); return; }
      if (length > this.maxPayload) { this.close(1009, 'Message too large'); return; }
      const total = offset + 4 + length;
      if (this.buffer.length < total) return;
      const mask = this.buffer.subarray(offset, offset + 4); offset += 4;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(total);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      if (opcode === 0x8) { this.readyState = 2; try { this.socket.write(this.frame(0x8, payload)); } catch {} this.socket.end(); this.finish(); return; }
      if (opcode === 0x9) { try { this.socket.write(this.frame(0xA, payload)); } catch {} continue; }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragmentOpcode) { this.close(1002, 'Nested fragmented message'); return; }
        if (fin) this.emit('message', payload);
        else { this.fragmentOpcode = opcode; this.fragments = [payload]; }
      } else if (opcode === 0x0) {
        if (!this.fragmentOpcode) { this.close(1002, 'Unexpected continuation'); return; }
        this.fragments.push(payload);
        if (fin) {
          const complete = Buffer.concat(this.fragments);
          const originalOpcode = this.fragmentOpcode;
          this.fragmentOpcode = 0; this.fragments = [];
          if (complete.length > this.maxPayload) { this.close(1009, 'Message too large'); return; }
          if (originalOpcode === 0x1) this.emit('message', complete);
        }
      } else { this.close(1002, 'Unsupported frame'); return; }
    }
  }
  finish() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

function send(ws, payload) {
  if (ws.readyState === WS_OPEN) ws.send(JSON.stringify(payload));
}
function safeName(value, fallback = 'Device') {
  return String(value || fallback).replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 36) || fallback;
}
function clientIceServers(clientId) {
  const servers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (!process.env.TURN_URL) return servers;
  const urls = process.env.TURN_URL.split(',').map(value => value.trim()).filter(Boolean);
  if (!urls.length) return servers;
  const sharedSecret = process.env.TURN_SHARED_SECRET || '';
  if (sharedSecret) {
    // coturn REST API credentials: only this short-lived credential reaches the browser.
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:${clientId}`;
    const credential = crypto.createHmac('sha1', sharedSecret).update(username).digest('base64');
    servers.push({ urls, username, credential });
  } else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    // Static credentials are supported for private testing only; browsers can read them.
    servers.push({ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
  }
  return servers;
}
function randomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += alphabet[crypto.randomInt(alphabet.length)];
  return code;
}
function createRoomCode() {
  let code;
  do { code = randomCode(); } while (rooms.has(code));
  return code;
}
function getClient(ws) { return clients.get(ws); }
function getRoom(code) { return rooms.get(String(code || '').toUpperCase()); }
function isMember(room, client) { return !!room && room.members.has(client.id); }
function broadcast(room, payload, exceptId = null) {
  for (const member of room.members.values()) if (member.id !== exceptId) send(member.ws, payload);
}
function cleanRoom(code) {
  const room = rooms.get(code);
  if (!room) return;
  for (const pending of room.pending.values()) send(pending.ws, { type: 'join-failed', message: 'The sharing room has closed.' });
  for (const member of room.members.values()) {
    send(member.ws, { type: 'room-closed', reason: 'The sharing room has closed.' });
    const client = clients.get(member.ws);
    if (client) client.roomCode = null;
    try { member.ws.close(1000, 'Room closed'); } catch {}
  }
  rooms.delete(code);
}
function removeClient(ws) {
  const client = clients.get(ws);
  if (!client) return;
  clients.delete(ws);
  const room = getRoom(client.roomCode);
  if (!room) return;
  room.members.delete(client.id);
  for (const [requestId, req] of room.pending.entries()) if (req.client.id === client.id) room.pending.delete(requestId);
  broadcast(room, { type: 'peer-left', peerId: client.id, peerName: client.name });
  if (room.hostId === client.id) cleanRoom(room.code);
  else if (room.members.size === 0 && room.pending.size === 0) rooms.delete(room.code);
}
function leaveRoom(ws) {
  const client = clients.get(ws);
  if (!client || !client.roomCode) return;
  const room = getRoom(client.roomCode);
  if (!room) { client.roomCode = null; return; }
  if (room.hostId === client.id) {
    for (const pending of room.pending.values()) send(pending.ws, { type: 'join-failed', message: 'The room owner closed the sharing room.' });
    for (const member of room.members.values()) {
      if (member.id !== client.id) {
        send(member.ws, { type: 'room-closed', reason: 'The room owner closed the sharing room.' });
        const other = clients.get(member.ws); if (other) other.roomCode = null;
      }
    }
    rooms.delete(room.code);
  } else {
    room.members.delete(client.id);
    broadcast(room, { type: 'peer-left', peerId: client.id, peerName: client.name });
    if (room.members.size === 0 && room.pending.size === 0) rooms.delete(room.code);
  }
  for (const [requestId, pending] of room.pending.entries()) if (pending.client.id === client.id) room.pending.delete(requestId);
  client.roomCode = null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  if (url.pathname === '/health' || url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'share-anything-signaling', websocket: '/signal', rooms: rooms.size, uptime: Math.round(process.uptime()) }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

function handleSocket(ws) {
  const client = { id: crypto.randomUUID(), name: 'Device', roomCode: null, lastMessage: Date.now(), messageCount: 0 };
  clients.set(ws, client);
  send(ws, { type: 'hello', deviceId: client.id, serverTime: Date.now(), iceServers: clientIceServers(client.id) });

  ws.on('message', raw => {
    const current = getClient(ws); if (!current) return;
    current.messageCount++;
    const now = Date.now();
    if (now - current.lastMessage > 10_000) current.messageCount = 1;
    current.lastMessage = now;
    if (current.messageCount > 80) { send(ws, { type: 'error', message: 'Too many signaling messages. Slow down.' }); return; }
    let msg; try { msg = JSON.parse(raw.toString()); } catch { send(ws, { type: 'error', message: 'Invalid signaling message.' }); return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'create-room') {
      if (current.roomCode) { send(ws, { type: 'error', message: 'Leave your current room first.' }); return; }
      current.name = safeName(msg.deviceName);
      const code = createRoomCode();
      const room = { code, hostId: current.id, createdAt: now, members: new Map(), pending: new Map() };
      room.members.set(current.id, { ...current, ws }); rooms.set(code, room); current.roomCode = code;
      send(ws, { type: 'room-created', code, hostId: current.id, maxRoomSize: MAX_ROOM_SIZE, expiresAt: now + ROOM_TTL });
      return;
    }
    if (msg.type === 'join-room') {
      if (current.roomCode) { send(ws, { type: 'error', message: 'Leave your current room first.' }); return; }
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      const room = getRoom(code);
      if (!room) { send(ws, { type: 'join-failed', message: 'That room code is not active.' }); return; }
      if (room.members.size + room.pending.size >= MAX_ROOM_SIZE) { send(ws, { type: 'join-failed', message: 'This room is full.' }); return; }
      if (room.pending.size >= 10) { send(ws, { type: 'join-failed', message: 'Too many pending join requests.' }); return; }
      current.name = safeName(msg.deviceName);
      const requestId = crypto.randomUUID(); room.pending.set(requestId, { client: current, ws, createdAt: now });
      const host = room.members.get(room.hostId);
      if (!host || host.ws.readyState !== WS_OPEN) { room.pending.delete(requestId); send(ws, { type: 'join-failed', message: 'The room owner is offline.' }); return; }
      send(host.ws, { type: 'join-request', requestId, peerId: current.id, peerName: current.name, deviceInfo: msg.deviceInfo || {} });
      send(ws, { type: 'join-pending', requestId, code }); return;
    }
    if (msg.type === 'approve-join' || msg.type === 'deny-join') {
      const room = getRoom(current.roomCode);
      if (!room || room.hostId !== current.id) { send(ws, { type: 'error', message: 'Only the room owner can approve participants.' }); return; }
      const requestId = String(msg.requestId || ''); const pending = room.pending.get(requestId); if (!pending) return;
      room.pending.delete(requestId);
      if (msg.type === 'deny-join') { send(pending.ws, { type: 'join-denied', message: 'The room owner declined the request.' }); send(ws, { type: 'join-request-removed', requestId }); return; }
      if (pending.ws.readyState !== WS_OPEN) return;
      const joined = { ...pending.client, ws: pending.ws, roomCode: room.code };
      room.members.set(joined.id, joined); clients.set(pending.ws, joined);
      send(pending.ws, { type: 'join-approved', code: room.code, hostId: room.hostId, peers: [...room.members.values()].filter(p => p.id !== joined.id).map(p => ({ id: p.id, name: p.name })) });
      broadcast(room, { type: 'peer-joined', peer: { id: joined.id, name: joined.name } }, joined.id);
      send(ws, { type: 'join-request-removed', requestId }); return;
    }
    if (msg.type === 'signal') {
      const room = getRoom(current.roomCode);
      if (!room || !isMember(room, current)) { send(ws, { type: 'error', message: 'You are not in an active room.' }); return; }
      const target = room.members.get(String(msg.target || '')); if (!target || target.id === current.id) return;
      const payload = msg.payload;
      if (!payload || !['offer', 'answer', 'candidate'].includes(payload.kind)) return;
      if (JSON.stringify(payload).length > 180_000) { send(ws, { type: 'error', message: 'Signaling payload is too large.' }); return; }
      send(target.ws, { type: 'signal', from: current.id, fromName: current.name, payload }); return;
    }
    if (msg.type === 'leave-room') { leaveRoom(ws); send(ws, { type: 'left-room' }); return; }
    if (msg.type === 'ping') { send(ws, { type: 'pong', at: Date.now() }); return; }
    send(ws, { type: 'error', message: 'Unsupported signaling action.' });
  });
  ws.on('close', () => removeClient(ws));
  ws.on('error', () => removeClient(ws));
}

server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if (allowedOrigins.length && (!origin || !allowedOrigins.includes(origin))) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (!['/signal', '/ws'].includes(pathname)) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key) { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade',`Sec-WebSocket-Accept: ${accept}`,'\r\n'].join('\r\n'));
  const ws = new WSConnection(socket, head);
  handleSocket(ws);
});

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.createdAt > ROOM_TTL) cleanRoom(code);
    else for (const [id, pending] of room.pending.entries()) if (now - pending.createdAt > 90_000) { room.pending.delete(id); send(pending.ws, { type: 'join-failed', message: 'The approval request expired.' }); }
  }
}, 30_000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`SHARE ANYTHING is running on http://localhost:${PORT}`));
