'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const WS_PATH = process.env.WS_PATH || '/signal';
const ROOM_TTL_MS = intEnv('ROOM_TTL_MS', 6 * 60 * 60 * 1000, 60_000, 7 * 24 * 60 * 60 * 1000);
const PENDING_TTL_MS = intEnv('PENDING_TTL_MS', 2 * 60 * 1000, 15_000, 15 * 60 * 1000);
const MAX_ROOM_SIZE = intEnv('MAX_ROOM_SIZE', 8, 2, 20);
const MAX_PENDING_PER_ROOM = intEnv('MAX_PENDING_PER_ROOM', 12, 1, 30);
const MAX_ACTIVE_ROOMS = intEnv('MAX_ACTIVE_ROOMS', 2000, 10, 100_000);
const MAX_MESSAGE_BYTES = intEnv('MAX_MESSAGE_BYTES', 256 * 1024, 1024, 2 * 1024 * 1024);
const MAX_MESSAGES_PER_MINUTE = intEnv('MAX_MESSAGES_PER_MINUTE', 180, 20, 2000);
const MAX_ROOM_ACTIONS_PER_MINUTE = intEnv('MAX_ROOM_ACTIONS_PER_MINUTE', 30, 5, 300);
const MAX_CONNECTIONS_PER_IP = intEnv('MAX_CONNECTIONS_PER_IP', 60, 1, 500);
const MAX_TOTAL_CONNECTIONS = intEnv('MAX_TOTAL_CONNECTIONS', 250, 10, 10_000);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);

const rooms = new Map();
const clients = new Map();
const ipConnections = new Map();
const ipRoomActions = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function intEnv(name, fallback, min, max) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) ? Math.min(max, Math.max(min, raw)) : fallback;
}

function send(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function safeName(value, fallback = 'Device') {
  const result = String(value ?? '')
    .replace(/[<>\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 36);
  return result || fallback;
}

function safeDeviceInfo(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const output = {};
  for (const key of ['platform', 'browser', 'deviceType']) {
    if (typeof value[key] === 'string') {
      output[key] = value[key].replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48);
    }
  }
  return output;
}

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function peerSummary(peer) {
  return { peerId: peer.id, peerName: peer.name, deviceInfo: peer.deviceInfo || {} };
}

function roomFor(peer) {
  return peer?.roomCode ? rooms.get(peer.roomCode) || null : null;
}

function notifyRoom(room, exceptId, payload) {
  for (const member of room.peers.values()) {
    if (member.id !== exceptId) send(member.ws, payload);
  }
}

function limitRoomAction(ip) {
  const now = Date.now();
  let entry = ipRoomActions.get(ip);
  if (!entry || now - entry.startedAt >= 60_000) {
    entry = { startedAt: now, count: 0 };
    ipRoomActions.set(ip, entry);
  }
  entry.count += 1;
  return entry.count <= MAX_ROOM_ACTIONS_PER_MINUTE;
}

function cancelPending(peer, reason = 'The join request was cancelled.') {
  if (!peer?.requestedRoomCode) return;
  const room = rooms.get(peer.requestedRoomCode);
  if (room) {
    for (const [requestId, request] of room.pending) {
      if (request.peerId === peer.id) {
        room.pending.delete(requestId);
        send(room.peers.get(room.hostId)?.ws, { type: 'join-request-removed', requestId });
      }
    }
    room.lastActivity = Date.now();
  }
  peer.requestedRoomCode = null;
  if (reason && peer.ws.readyState === WebSocket.OPEN) {
    send(peer.ws, { type: 'join-failed', reason });
  }
}

function detachPeer(peer, reason = 'left') {
  const room = roomFor(peer);
  if (!room) return;

  if (peer.isHost) {
    rooms.delete(room.code);
    for (const member of room.peers.values()) {
      member.roomCode = null;
      member.isHost = false;
      if (member.id !== peer.id) {
        send(member.ws, { type: 'room-closed', reason: 'The room owner closed the room.' });
      }
    }
    for (const [requestId, request] of room.pending) {
      const joining = clients.get(request.peerId);
      if (joining) joining.requestedRoomCode = null;
      send(joining?.ws, { type: 'join-failed', reason: 'The room owner closed the room.' });
      send(peer.ws, { type: 'join-request-removed', requestId });
    }
    room.peers.clear();
    room.pending.clear();
    peer.roomCode = null;
    peer.isHost = false;
    return;
  }

  room.peers.delete(peer.id);
  peer.roomCode = null;
  peer.isHost = false;
  room.lastActivity = Date.now();
  notifyRoom(room, peer.id, {
    type: 'peer-left',
    peerId: peer.id,
    peerName: peer.name,
    reason
  });
  if (room.peers.size === 0 && room.pending.size === 0) rooms.delete(room.code);
}

function removeClient(peer, reason = 'disconnected') {
  if (!peer || !clients.has(peer.id)) return;
  cancelPending(peer, null);
  detachPeer(peer, reason);
  clients.delete(peer.id);
  const remaining = (ipConnections.get(peer.ip) || 1) - 1;
  if (remaining <= 0) ipConnections.delete(peer.ip);
  else ipConnections.set(peer.ip, remaining);
}

function error(ws, message, code = 'BAD_REQUEST') {
  send(ws, { type: 'error', code, message });
}

function resolvePublicFile(urlPath) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(urlPath, 'http://local').pathname);
  } catch {
    return null;
  }
  if (pathname === '/') pathname = '/index.html';
  const target = path.resolve(PUBLIC_DIR, `.${pathname}`);
  const relative = path.relative(PUBLIC_DIR, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try {
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Bad request');
  }

  if (url.pathname === '/health' || url.pathname === '/healthz') {
    const body = JSON.stringify({
      ok: true,
      service: 'share-anything-network',
      websocketPath: WS_PATH,
      rooms: rooms.size,
      connectedDevices: clients.size,
      timestamp: new Date().toISOString()
    });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    return res.end(body);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Method not allowed');
  }

  const file = resolvePublicFile(req.url);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
    return res.end('Not found');
  }

  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    res.writeHead(404);
    return res.end('Not found');
  }

  const basename = path.basename(file);
  const noCache = ['index.html', 'runtime-config.js', 'manifest.webmanifest', 'sw.js'].includes(basename);
  res.writeHead(200, {
    'content-type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': stat.size,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss: stun: turn: turns:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    'referrer-policy': 'strict-origin-when-cross-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'cross-origin-opener-policy': 'same-origin',
    'cache-control': noCache ? 'no-cache' : 'public, max-age=3600'
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false
});

server.on('upgrade', (req, socket, head) => {
  let pathname;
  try {
    pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    return socket.destroy();
  }
  if (pathname !== WS_PATH) {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    return socket.destroy();
  }

  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.length && origin && !ALLOWED_ORIGINS.includes(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    return socket.destroy();
  }

  if (clients.size >= MAX_TOTAL_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 30\r\n\r\n');
    return socket.destroy();
  }

  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket.remoteAddress || 'unknown';
  if ((ipConnections.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    return socket.destroy();
  }

  wss.handleUpgrade(req, socket, head, ws => {
    ws.clientIp = ip;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', ws => {
  const id = crypto.randomUUID();
  const peer = {
    id,
    ws,
    ip: ws.clientIp || 'unknown',
    name: 'Device',
    deviceInfo: {},
    roomCode: null,
    requestedRoomCode: null,
    isHost: false,
    alive: true,
    messageTimes: []
  };
  clients.set(id, peer);
  ws.peer = peer;
  ipConnections.set(peer.ip, (ipConnections.get(peer.ip) || 0) + 1);

  const iceServers = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }
  ];
  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map(x => x.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL
    });
  }

  send(ws, {
    type: 'hello',
    deviceId: id,
    serverTime: Date.now(),
    iceServers,
    maxRoomSize: MAX_ROOM_SIZE
  });

  ws.on('pong', () => { peer.alive = true; });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return error(ws, 'Signaling messages must be JSON text.');
    const now = Date.now();
    peer.messageTimes = peer.messageTimes.filter(time => now - time < 60_000);
    if (peer.messageTimes.length >= MAX_MESSAGES_PER_MINUTE) {
      return error(ws, 'Message rate limit exceeded. Slow down and try again.', 'RATE_LIMIT');
    }
    peer.messageTimes.push(now);

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return error(ws, 'Invalid message format.');
    }
    if (!msg || typeof msg.type !== 'string') return error(ws, 'Message type is required.');

    const currentRoom = roomFor(peer);
    if (currentRoom) currentRoom.lastActivity = now;

    switch (msg.type) {
      case 'ping':
        return send(ws, { type: 'pong', time: now });

      case 'create-room': {
        if (peer.roomCode || peer.requestedRoomCode) return error(ws, 'Leave your current room or cancel your pending request first.');
        if (!limitRoomAction(peer.ip)) return error(ws, 'Too many room actions. Please wait one minute.', 'RATE_LIMIT');
        if (rooms.size >= MAX_ACTIVE_ROOMS) return error(ws, 'The server is currently full. Try again later.', 'SERVER_BUSY');
        peer.name = safeName(msg.deviceName, 'Host device');
        const code = makeCode();
        const room = {
          code,
          hostId: id,
          peers: new Map(),
          pending: new Map(),
          createdAt: now,
          lastActivity: now
        };
        peer.roomCode = code;
        peer.isHost = true;
        room.peers.set(id, peer);
        rooms.set(code, room);
        return send(ws, {
          type: 'room-created',
          code,
          hostId: id,
          maxRoomSize: MAX_ROOM_SIZE,
          expiresAt: now + ROOM_TTL_MS
        });
      }

      case 'join-room': {
        if (peer.roomCode || peer.requestedRoomCode) return error(ws, 'Leave your current room or cancel your pending request first.');
        if (!limitRoomAction(peer.ip)) return error(ws, 'Too many room actions. Please wait one minute.', 'RATE_LIMIT');
        const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (code.length !== 6) return send(ws, { type: 'join-failed', reason: 'Enter a valid six-character room code.' });
        const room = rooms.get(code);
        if (!room) return send(ws, { type: 'join-failed', reason: 'That room code was not found. Check the code and try again.' });
        if (room.peers.size >= MAX_ROOM_SIZE) return send(ws, { type: 'join-failed', reason: 'This room is full.' });
        if (room.pending.size >= MAX_PENDING_PER_ROOM) return send(ws, { type: 'join-failed', reason: 'This room has too many pending requests.' });
        if ([...room.pending.values()].some(request => request.peerId === id)) return error(ws, 'You already requested this room.');

        peer.name = safeName(msg.deviceName, 'Guest device');
        peer.deviceInfo = safeDeviceInfo(msg.deviceInfo);
        const requestId = crypto.randomUUID();
        peer.requestedRoomCode = code;
        room.pending.set(requestId, {
          requestId,
          peerId: id,
          peerName: peer.name,
          deviceInfo: peer.deviceInfo,
          createdAt: now
        });
        room.lastActivity = now;
        send(ws, { type: 'join-pending', code, requestId });
        const host = room.peers.get(room.hostId);
        send(host?.ws, {
          type: 'join-request',
          requestId,
          peerId: id,
          peerName: peer.name,
          deviceInfo: peer.deviceInfo
        });
        return;
      }

      case 'approve-join':
      case 'deny-join': {
        const room = roomFor(peer);
        if (!room || !peer.isHost) return error(ws, 'Only the room owner can approve or deny devices.');
        const requestId = String(msg.requestId || '');
        const request = room.pending.get(requestId);
        if (!request) return error(ws, 'That join request has expired.');
        room.pending.delete(requestId);
        const joining = clients.get(request.peerId);
        if (joining) joining.requestedRoomCode = null;
        send(ws, { type: 'join-request-removed', requestId });
        if (!joining || joining.ws.readyState !== WebSocket.OPEN) return;

        if (msg.type === 'deny-join') {
          return send(joining.ws, { type: 'join-denied', reason: 'The room owner declined your request.' });
        }
        if (room.peers.size >= MAX_ROOM_SIZE) {
          return send(joining.ws, { type: 'join-failed', reason: 'The room is now full.' });
        }

        joining.roomCode = room.code;
        joining.isHost = false;
        room.peers.set(joining.id, joining);
        room.lastActivity = Date.now();
        const existingPeers = [...room.peers.values()]
          .filter(member => member.id !== joining.id)
          .map(peerSummary);
        send(joining.ws, {
          type: 'join-approved',
          code: room.code,
          hostId: room.hostId,
          peers: existingPeers,
          maxRoomSize: MAX_ROOM_SIZE
        });
        notifyRoom(room, joining.id, { type: 'peer-joined', ...peerSummary(joining) });
        return;
      }

      case 'signal': {
        const room = roomFor(peer);
        const targetId = String(msg.target || '');
        const target = clients.get(targetId);
        if (!room || !target || target.roomCode !== room.code) {
          return error(ws, 'Signal recipient is not in your room.');
        }
        if (!msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) {
          return error(ws, 'Signal payload is invalid.');
        }
        const kind = String(msg.payload.kind || '');
        if (!['offer', 'answer', 'candidate'].includes(kind)) {
          return error(ws, 'Unsupported signaling message.');
        }
        send(target.ws, {
          type: 'signal',
          from: peer.id,
          fromName: peer.name,
          payload: msg.payload
        });
        room.lastActivity = now;
        return;
      }

      case 'leave-room': {
        cancelPending(peer, null);
        if (peer.roomCode) detachPeer(peer, 'left');
        return send(ws, { type: 'left-room' });
      }

      default:
        return error(ws, `Unknown message type: ${msg.type}`);
    }
  });

  ws.on('close', () => removeClient(peer, 'disconnected'));
  ws.on('error', () => removeClient(peer, 'connection error'));
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    const peer = ws.peer;
    if (!peer || !clients.has(peer.id)) continue;
    if (!peer.alive) {
      ws.terminate();
      continue;
    }
    peer.alive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, 30_000);

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    for (const [requestId, request] of room.pending) {
      if (now - request.createdAt > PENDING_TTL_MS) {
        room.pending.delete(requestId);
        const joining = clients.get(request.peerId);
        if (joining) joining.requestedRoomCode = null;
        send(joining?.ws, { type: 'join-failed', reason: 'Your join request expired. Please request again.' });
        send(room.peers.get(room.hostId)?.ws, { type: 'join-request-removed', requestId });
      }
    }
    if (now - room.lastActivity > ROOM_TTL_MS) {
      rooms.delete(code);
      for (const member of room.peers.values()) {
        member.roomCode = null;
        member.isHost = false;
        send(member.ws, { type: 'room-closed', reason: 'This room expired because it was inactive.' });
      }
      for (const request of room.pending.values()) {
        const joining = clients.get(request.peerId);
        if (joining) joining.requestedRoomCode = null;
        send(joining?.ws, { type: 'join-failed', reason: 'The room expired before your request was approved.' });
      }
    }
  }
  for (const [ip, entry] of ipRoomActions) {
    if (now - entry.startedAt > 60_000) ipRoomActions.delete(ip);
  }
}, 30_000);

server.listen(PORT, HOST, () => {
  console.log(`SHARE ANYTHING listening at http://${HOST}:${PORT} (WebSocket ${WS_PATH})`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: shutting down SHARE ANYTHING`);
  clearInterval(heartbeatTimer);
  clearInterval(cleanupTimer);
  for (const ws of wss.clients) {
    try { ws.close(1001, 'Server shutting down'); } catch { ws.terminate(); }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
