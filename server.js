"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const BrawlEngine = require("./public/engine.js");

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

// ---------------- Minimal RFC 6455 WebSocket Helpers ----------------

function encodeWsFrame(payloadText) {
  const data = Buffer.from(payloadText, "utf8");
  const len = data.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text opcode
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, data]);
}

function encodeControlFrame(opcode, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(2);
  header[0] = 0x80 | opcode;
  header[1] = payload.length & 0x7f;
  return Buffer.concat([header, payload]);
}

function attachWebSocket(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let closed = false;

  const pingInterval = setInterval(() => {
    if (closed || socket.destroyed) return;
    try {
      socket.write(encodeControlFrame(0x9));
    } catch (_) {}
  }, 25000);
  if (pingInterval.unref) pingInterval.unref();

  function cleanupClose() {
    if (closed) return;
    closed = true;
    clearInterval(pingInterval);
    onClose();
  }

  const client = {
    id: crypto.randomUUID().slice(0, 8),
    send(obj) {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsFrame(JSON.stringify(obj)));
      } catch (_) {
        // Ignore write failures on closing sockets
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(pingInterval);
      try {
        socket.end(encodeControlFrame(0x8));
      } catch (_) {}
    },
  };

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 2) {
      const firstByte = buffer[0];
      const secondByte = buffer[1];
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        payloadLen = Number(buffer.readBigUInt64BE(offset));
        offset += 8;
      }

      if (payloadLen > 1024 * 256) {
        client.close();
        return;
      }

      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      buffer = buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      if (opcode === 0x8) {
        socket.end();
        cleanupClose();
        return;
      } else if (opcode === 0x9) {
        socket.write(encodeControlFrame(0xa, payload));
      } else if (opcode === 0x1) {
        try {
          const parsed = JSON.parse(payload.toString("utf8"));
          onMessage(parsed);
        } catch (_) {
          // Ignore malformed JSON frames
        }
      }
    }
  });

  socket.on("close", cleanupClose);
  socket.on("error", cleanupClose);

  return client;
}

// ---------------- Room & Match Management ----------------

const rooms = new Map();

function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? makeRoomCode() : code;
}

function serializeRoom(room) {
  return {
    type: "room_state",
    code: room.code,
    hostId: room.hostId,
    stageId: room.stageId,
    stocks: room.stocks,
    inGame: Boolean(room.gameState),
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      legend: p.legend,
      isBot: p.isBot,
      ready: p.ready,
    })),
  };
}

function broadcastRoom(room, payload) {
  for (const p of room.players) {
    if (!p.isBot && p.client) {
      p.client.send(payload);
    }
  }
}

function compactSnapshot(state, pendingEvents) {
  return {
    type: "snapshot",
    tick: state.tick,
    stageId: state.stageId,
    countdown: Number(state.countdown.toFixed(2)),
    matchOver: state.matchOver,
    winnerId: state.winnerId,
    fighters: state.fighters.map((f) => ({
      id: f.id,
      slot: f.slot,
      name: f.name,
      legendId: f.legendId,
      isBot: f.isBot,
      x: Math.round(f.x * 10) / 10,
      y: Math.round(f.y * 10) / 10,
      vx: Math.round(f.vx),
      vy: Math.round(f.vy),
      facing: f.facing,
      grounded: f.grounded,
      wallDir: f.wallDir,
      damage: f.damage,
      stocks: f.stocks,
      kos: f.kos,
      deaths: f.deaths,
      damageDealt: f.damageDealt,
      weapon: f.weapon,
      invulnTimer: Number(f.invulnTimer.toFixed(2)),
      respawnTimer: Number(f.respawnTimer.toFixed(2)),
      hitstunTimer: Number(f.hitstunTimer.toFixed(2)),
      dodgeTimer: Number(f.dodgeTimer.toFixed(2)),
      flashTimer: Number(f.flashTimer.toFixed(2)),
      eliminated: f.eliminated,
      attack: f.attack
        ? {
            moveName: f.attack.moveName,
            elapsed: Number(f.attack.elapsed.toFixed(3)),
          }
        : null,
    })),
    weaponDrops: state.weaponDrops.map((d) => ({
      id: d.id,
      x: Math.round(d.x),
      y: Math.round(d.y),
      weapon: d.weapon,
      grounded: d.grounded,
    })),
    thrownWeapons: state.thrownWeapons.map((t) => ({
      id: t.id,
      x: Math.round(t.x),
      y: Math.round(t.y),
      weapon: t.weapon,
      rot: Number(t.rot.toFixed(2)),
    })),
    events: pendingEvents,
  };
}

function stopRoomLoop(room) {
  if (room.interval) {
    clearInterval(room.interval);
    room.interval = null;
  }
  room.gameState = null;
  room.pendingEvents = [];
}

function startRoomMatch(room) {
  stopRoomLoop(room);
  room.gameState = BrawlEngine.createGameState({
    stageId: room.stageId,
    stocks: room.stocks,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      legend: p.legend,
      isBot: p.isBot,
    })),
  });
  room.pendingEvents = [];

  broadcastRoom(room, {
    type: "match_started",
    stageId: room.stageId,
    stocks: room.stocks,
  });

  room.interval = setInterval(() => {
    if (!room.gameState) return;
    BrawlEngine.stepGame(room.gameState);
    if (room.gameState.events.length > 0) {
      room.pendingEvents.push(...room.gameState.events);
    }

    if (room.gameState.tick % 2 === 0 || room.gameState.matchOver) {
      const snap = compactSnapshot(room.gameState, room.pendingEvents);
      room.pendingEvents = [];
      broadcastRoom(room, snap);
    }
  }, 1000 / BrawlEngine.TICK_RATE);
}

function leaveRoom(clientState) {
  if (!clientState.roomCode) return;
  const room = rooms.get(clientState.roomCode);
  clientState.roomCode = null;
  if (!room) return;

  room.players = room.players.filter((p) => p.id !== clientState.id);
  const humanPlayers = room.players.filter((p) => !p.isBot);

  if (humanPlayers.length === 0) {
    stopRoomLoop(room);
    rooms.delete(room.code);
    return;
  }

  if (room.hostId === clientState.id) {
    room.hostId = humanPlayers[0].id;
  }

  if (room.gameState) {
    const fighter = room.gameState.fighters.find((f) => f.id === clientState.id);
    if (fighter) {
      fighter.eliminated = true;
      fighter.stocks = 0;
    }
  }

  broadcastRoom(room, serializeRoom(room));
}

// ---------------- HTTP + WebSocket Server ----------------

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  const safePath = path.normalize(urlPath === "/" ? "/index.html" : urlPath).replace(/^(\.\.[/\\])+/, "");
  const fullPath = path.join(PUBLIC_DIR, safePath);

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    res.end(content);
  });
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash("sha1")
    .update(key + WS_MAGIC_GUID)
    .digest("base64");

  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "",
    "",
  ];
  socket.write(headers.join("\r\n"));

  const clientState = {
    id: null,
    roomCode: null,
    client: null,
  };

  const client = attachWebSocket(
    socket,
    (msg) => {
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "create_room") {
        leaveRoom(clientState);
        const code = makeRoomCode();
        const legend = BrawlEngine.LEGENDS[msg.legend] ? msg.legend : "valkyr";
        const name = String(msg.name || "Player 1").slice(0, 14).trim() || "Player 1";

        const room = {
          code,
          hostId: client.id,
          stageId: BrawlEngine.STAGES[msg.stageId] ? msg.stageId : "skyhaven",
          stocks: Math.max(1, Math.min(5, Number(msg.stocks) || 3)),
          players: [
            {
              id: client.id,
              name,
              legend,
              isBot: false,
              ready: true,
              client,
            },
          ],
          gameState: null,
          interval: null,
          pendingEvents: [],
        };

        rooms.set(code, room);
        clientState.roomCode = code;
        client.send({ type: "welcome", id: client.id });
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "join_room") {
        const code = String(msg.code || "").toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) {
          client.send({ type: "error", message: `Room "${code}" not found.` });
          return;
        }
        if (room.gameState) {
          client.send({ type: "error", message: "Match already in progress." });
          return;
        }
        if (room.players.length >= 4) {
          client.send({ type: "error", message: "Room is full (max 4 fighters)." });
          return;
        }

        leaveRoom(clientState);
        const legend = BrawlEngine.LEGENDS[msg.legend] ? msg.legend : "kuro";
        const name = String(msg.name || `Fighter ${room.players.length + 1}`).slice(0, 14).trim() || "Fighter";

        room.players.push({
          id: client.id,
          name,
          legend,
          isBot: false,
          ready: true,
          client,
        });
        clientState.roomCode = code;
        client.send({ type: "welcome", id: client.id });
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "update_player") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.gameState) return;
        const p = room.players.find((pl) => pl.id === client.id);
        if (!p) return;
        if (msg.legend && BrawlEngine.LEGENDS[msg.legend]) p.legend = msg.legend;
        if (typeof msg.name === "string" && msg.name.trim()) p.name = msg.name.trim().slice(0, 14);
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "update_room") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.hostId !== client.id || room.gameState) return;
        if (msg.stageId && BrawlEngine.STAGES[msg.stageId]) room.stageId = msg.stageId;
        if (msg.stocks) room.stocks = Math.max(1, Math.min(5, Number(msg.stocks) || 3));
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "add_bot") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.hostId !== client.id || room.gameState || room.players.length >= 4) return;
        const legendKeys = Object.keys(BrawlEngine.LEGENDS);
        const botIdx = room.players.filter((p) => p.isBot).length + 1;
        const botLegend = legendKeys[(room.players.length + 1) % legendKeys.length];
        room.players.push({
          id: `bot-${crypto.randomUUID().slice(0, 6)}`,
          name: `Bot ${botIdx}`,
          legend: botLegend,
          isBot: true,
          ready: true,
          client: null,
        });
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "remove_bot") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.hostId !== client.id || room.gameState) return;
        const lastBotIdx = room.players.map((p) => p.isBot).lastIndexOf(true);
        if (lastBotIdx >= 0) {
          room.players.splice(lastBotIdx, 1);
          broadcastRoom(room, serializeRoom(room));
        }
      } else if (msg.type === "start_match") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.hostId !== client.id) return;
        if (room.players.length < 2) {
          client.send({ type: "error", message: "Need at least 2 fighters (invite a friend or add a Bot)." });
          return;
        }
        startRoomMatch(room);
      } else if (msg.type === "return_lobby") {
        const room = rooms.get(clientState.roomCode);
        if (!room || room.hostId !== client.id) return;
        stopRoomLoop(room);
        broadcastRoom(room, serializeRoom(room));
      } else if (msg.type === "input") {
        const room = rooms.get(clientState.roomCode);
        if (!room || !room.gameState) return;
        const fighter = room.gameState.fighters.find((f) => f.id === client.id);
        if (!fighter || !msg.input) return;
        fighter.input = {
          left: Boolean(msg.input.left),
          right: Boolean(msg.input.right),
          up: Boolean(msg.input.up),
          down: Boolean(msg.input.down),
          jump: Boolean(msg.input.jump),
          light: Boolean(msg.input.light),
          heavy: Boolean(msg.input.heavy),
          dodge: Boolean(msg.input.dodge),
          pickup: Boolean(msg.input.pickup),
        };
      }
    },
    () => {
      leaveRoom(clientState);
    }
  );

  clientState.id = client.id;
  clientState.client = client;
}
);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`BrawlForge Arena server running on port ${PORT}`);
});
