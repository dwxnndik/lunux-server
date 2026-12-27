const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 24570;
const LIMIT = 1 << 20;
const MAX_PLAYERS = 8;
const MAX_ROOMS = 200;
const MAX_CLIENTS = 600;
const MAX_RATE = 5000;
const PING_EVERY = 12000;
const SILENCE_LIMIT = 90000;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const rooms = new Map();
const clients = new Set();

function frame(opcode, data) {
  const n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, data]);
}

function send(client, opcode, data) {
  if (client.socket.destroyed) return;
  if (client.socket.writableLength > LIMIT * 16) return drop(client);
  client.socket.write(frame(opcode, data));
}

function say(client, obj) {
  send(client, 1, Buffer.from(JSON.stringify(obj)));
}

function newCode() {
  let code;
  do {
    code = Array.from({ length: 5 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join("");
  } while (rooms.has(code));
  return code;
}

function leave(client) {
  const room = client.room;
  if (!room) return;
  client.room = null;
  room.players.delete(client.id);
  if (client.id === 1) {
    rooms.delete(room.code);
    for (const other of room.players.values()) {
      say(other, { t: "closed" });
      other.room = null;
    }
  } else {
    for (const other of room.players.values()) say(other, { t: "left", id: client.id });
  }
}

function drop(client) {
  if (!clients.delete(client)) return;
  leave(client);
  client.socket.destroy();
}

function control(client, text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return drop(client);
  }
  if (!msg || client.room) return;
  if (msg.t === "create") {
    if (rooms.size >= MAX_ROOMS) return say(client, { t: "error", text: "Сервер заполнен" });
    const room = { code: newCode(), players: new Map(), next: 2 };
    rooms.set(room.code, room);
    client.room = room;
    client.id = 1;
    room.players.set(1, client);
    say(client, { t: "room", code: room.code, id: 1 });
  } else if (msg.t === "join") {
    const room = rooms.get(String(msg.code).toUpperCase());
    if (!room) return say(client, { t: "error", text: "Комната не найдена" });
    if (room.players.size >= MAX_PLAYERS) return say(client, { t: "error", text: "Комната заполнена" });
    client.room = room;
    client.id = room.next++;
    room.players.set(client.id, client);
    say(client, { t: "joined", code: room.code, id: client.id });
  }
}

function relay(client, data) {
  if (!client.room || data.length < 4) return;
  if (++client.count > MAX_RATE) return;
  const target = data.readInt32LE(0);
  const out = Buffer.from(data);
  out.writeInt32LE(client.id, 0);
  if (target === 0) {
    for (const other of client.room.players.values()) if (other !== client) send(other, 2, out);
  } else {
    const other = client.room.players.get(target);
    if (other && other !== client) send(other, 2, out);
  }
}

function read(client, chunk) {
  client.lastSeen = Date.now();
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (client.buffer.length >= 2 && clients.has(client)) {
    const b = client.buffer;
    const fin = b[0] & 0x80;
    const opcode = b[0] & 0x0f;
    const masked = b[1] & 0x80;
    let n = b[1] & 0x7f;
    let at = 2;
    if (n === 126) {
      if (b.length < 4) return;
      n = b.readUInt16BE(2);
      at = 4;
    } else if (n === 127) {
      if (b.length < 10) return;
      n = Number(b.readBigUInt64BE(2));
      at = 10;
    }
    if (!fin || !masked || n > LIMIT) return drop(client);
    if (b.length < at + 4 + n) return;
    const mask = b.subarray(at, at + 4);
    const data = Buffer.from(b.subarray(at + 4, at + 4 + n));
    for (let i = 0; i < n; i++) data[i] ^= mask[i & 3];
    client.buffer = b.length > at + 4 + n ? b.subarray(at + 4 + n) : Buffer.alloc(0);
    if (opcode === 1) control(client, data.toString());
    else if (opcode === 2) relay(client, data);
    else if (opcode === 8) return drop(client);
    else if (opcode === 9) send(client, 10, data);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("ok rooms " + rooms.size + " players " + clients.size);
});

server.on("upgrade", (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || clients.size >= MAX_CLIENTS) return socket.destroy();
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  const client = { socket, buffer: Buffer.alloc(0), room: null, id: 0, lastSeen: Date.now(), count: 0, since: Date.now() };
  clients.add(client);
  socket.on("data", (chunk) => read(client, chunk));
  socket.on("error", () => drop(client));
  socket.on("close", () => drop(client));
  if (head.length) read(client, head);
});

setInterval(() => {
  for (const client of clients) {
    const now = Date.now();
    if (now - client.lastSeen > SILENCE_LIMIT || (!client.room && now - client.since > 60000)) drop(client);
    else send(client, 9, Buffer.alloc(0));
  }
}, PING_EVERY);

setInterval(() => {
  for (const client of clients) client.count = 0;
}, 1000);

server.listen(PORT, () => console.log("relay on " + PORT));
