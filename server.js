const express = require("express");
const path = require("path");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");

const app = express();
app.use(cors({ origin: process.env.CLIENT_ORIGIN || "*" }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
const httpServer = http.createServer(app);
const io = new Server(httpServer, { cors: { origin: process.env.CLIENT_ORIGIN || "*", methods: ["GET", "POST"] } });

const rooms = new Map();
const queue = [];
const ratings = new Map();
const STARTS = [0, 13, 26, 39];
const SAFE = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const MAX_PLAYERS = 4;

function cleanName(value) {
  const name = String(value || "لاعب").replace(/[<>]/g, "").trim().slice(0, 18);
  return name || "لاعب";
}
function ratingFor(id) {
  if (!ratings.has(id)) ratings.set(id, { rating: 1000, wins: 0, losses: 0, played: 0, name: "لاعب" });
  return ratings.get(id);
}
function publicRoom(room) {
  return { id: room.id, status: room.status, players: room.players.map(p => ({
    name: p.name, seat: p.seat, rating: ratingFor(p.userId).rating, connected: p.connected
  })) };
}
function trackIndex(seat, step) {
  return step >= 0 && step <= 50 ? (STARTS[seat] + step) % 52 : null;
}
function legalPieces(room, seat, die) {
  return room.state.pieces[seat].map((step, piece) =>
    step !== 56 && (step === -1 ? die === 6 : step + die <= 56) ? piece : -1
  ).filter(piece => piece >= 0);
}
function snapshot(room) {
  return {
    id: room.id,
    status: room.status,
    players: room.players.map(p => ({ name: p.name, seat: p.seat, rating: ratingFor(p.userId).rating, connected: p.connected })),
    turn: room.state.turn,
    die: room.state.die,
    pieces: room.state.pieces.map(row => row.slice()),
    legal: room.state.die === null ? [] : legalPieces(room, room.state.turn, room.state.die),
    winner: room.state.winner
  };
}
function emitState(room) {
  io.to(room.id).emit("game:state", snapshot(room));
}
function finishMatch(room, winnerSeat) {
  if (room.status === "finished") return;
  room.status = "finished";
  room.state.winner = winnerSeat;
  room.players.forEach((p, i) => {
    const r = ratingFor(p.userId);
    r.played += 1;
    if (i === winnerSeat) { r.wins += 1; r.rating += 24; }
    else { r.losses += 1; r.rating = Math.max(100, r.rating - 8); }
  });
  const result = {
    winner: room.players[winnerSeat].name,
    players: room.players.map(p => ({ name: p.name, rating: ratingFor(p.userId).rating, wins: ratingFor(p.userId).wins, losses: ratingFor(p.userId).losses }))
  };
  room.players.forEach(p => { const activeSocket = io.sockets.sockets.get(p.id); if (activeSocket) activeSocket.data.roomId = null; });
  io.to(room.id).emit("match:finished", result);
  emitState(room);
}
function startMatches() {
  while (queue.length >= MAX_PLAYERS) {
    const group = queue.splice(0, MAX_PLAYERS).filter(entry => entry.socket.connected);
    if (group.length !== MAX_PLAYERS) { group.forEach(e => queue.push(e)); continue; }
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    const players = group.map((entry, seat) => {
      const r = ratingFor(entry.userId);
      r.name = entry.name;
      return { id: entry.socket.id, userId: entry.userId, name: entry.name, seat, connected: true };
    });
    const room = { id, status: "playing", players, state: { turn: 0, die: null, pieces: Array.from({ length: 4 }, () => [-1, -1, -1, -1]), winner: null } };
    rooms.set(id, room);
    players.forEach(p => {
      const s = group[p.seat].socket;
      s.data.roomId = id;
      s.join(id);
      s.emit("ranked:matched", { ...snapshot(room), mySeat: p.seat });
    });
    emitState(room);
  }
}
function findRoom(socket) {
  const id = socket.data.roomId;
  return id ? rooms.get(id) : null;
}

app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size, queued: queue.length }));
app.get("/api/leaderboard", (_req, res) => {
  const top = [...ratings.entries()].map(([userId, r]) => ({ userId, name: r.name, rating: r.rating, wins: r.wins, losses: r.losses, played: r.played }))
    .sort((a, b) => b.rating - a.rating || b.wins - a.wins).slice(0, 20);
  res.json({ leaderboard: top, persistence: "memory" });
});

io.on("connection", socket => {
  socket.on("ranked:queue", ({ name, userId } = {}, reply = () => {}) => {
    if (socket.data.roomId) return reply({ ok: false, error: "ALREADY_IN_MATCH" });
    if (queue.some(e => e.socket.id === socket.id)) return reply({ ok: true, queued: true });
    const safeId = String(userId || socket.handshake.auth?.userId || socket.id).slice(0, 80);
    const safeName = cleanName(name);
    ratingFor(safeId).name = safeName;
    queue.push({ socket, userId: safeId, name: safeName });
    reply({ ok: true, queued: true, position: queue.length });
    io.emit("ranked:queue-count", { count: queue.length });
    startMatches();
  });
  socket.on("ranked:cancel", (_data, reply = () => {}) => {
    const before = queue.length;
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].socket.id === socket.id) queue.splice(i, 1);
    reply({ ok: true, cancelled: queue.length !== before });
    io.emit("ranked:queue-count", { count: queue.length });
  });
  socket.on("game:roll", (_data, reply = () => {}) => {
    const room = findRoom(socket);
    if (!room || room.status !== "playing") return reply({ ok: false, error: "NO_ACTIVE_MATCH" });
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.seat !== room.state.turn) return reply({ ok: false, error: "NOT_YOUR_TURN" });
    if (room.state.die !== null) return reply({ ok: false, error: "MOVE_FIRST" });
    const die = Math.floor(Math.random() * 6) + 1;
    room.state.die = die;
    const legal = legalPieces(room, player.seat, die);
    if (!legal.length) {
      room.state.die = null;
      if (die !== 6) room.state.turn = (room.state.turn + 1) % 4;
      emitState(room);
      return reply({ ok: true, die, noMoves: true });
    }
    emitState(room);
    reply({ ok: true, die, legal });
  });
  socket.on("game:move", ({ piece } = {}, reply = () => {}) => {
    const room = findRoom(socket);
    if (!room || room.status !== "playing") return reply({ ok: false, error: "NO_ACTIVE_MATCH" });
    const player = room.players.find(p => p.id === socket.id);
    if (!player || player.seat !== room.state.turn) return reply({ ok: false, error: "NOT_YOUR_TURN" });
    const die = room.state.die;
    const index = Number(piece);
    if (!Number.isInteger(index) || index < 0 || index > 3 || die === null || !legalPieces(room, player.seat, die).includes(index))
      return reply({ ok: false, error: "INVALID_MOVE" });
    const seat = player.seat;
    const previous = room.state.pieces[seat][index];
    const next = previous === -1 ? 0 : previous + die;
    room.state.pieces[seat][index] = next;
    let captured = 0;
    const landed = trackIndex(seat, next);
    if (landed !== null && !SAFE.has(landed)) {
      room.state.pieces.forEach((pieces, otherSeat) => {
        if (otherSeat === seat) return;
        pieces.forEach((step, otherPiece) => {
          if (step >= 0 && step <= 50 && trackIndex(otherSeat, step) === landed) {
            pieces[otherPiece] = -1;
            captured += 1;
          }
        });
      });
    }
    room.state.die = null;
    if (room.state.pieces[seat].every(step => step === 56)) {
      finishMatch(room, seat);
      return reply({ ok: true, captured, finished: true });
    }
    if (die !== 6 && captured === 0 && next !== 56) room.state.turn = (room.state.turn + 1) % 4;
    emitState(room);
    reply({ ok: true, captured });
  });
  socket.on("disconnect", () => {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].socket.id === socket.id) queue.splice(i, 1);
    const room = findRoom(socket);
    if (room && room.status === "playing") {
      const player = room.players.find(p => p.id === socket.id);
      if (player) player.connected = false;
      room.status = "abandoned";
      room.players.forEach(p => { const activeSocket = io.sockets.sockets.get(p.id); if (activeSocket) activeSocket.data.roomId = null; });
      io.to(room.id).emit("match:abandoned", { name: player?.name || "لاعب", message: "انقطع اتصال أحد اللاعبين. لم تُحتسب نتيجة التصنيف." });
      emitState(room);
    }
    io.emit("ranked:queue-count", { count: queue.length });
  });
});

const port = Number(process.env.PORT || 3000);
httpServer.listen(port, "0.0.0.0", () => console.log("LUDO ARENA server listening on " + port));
