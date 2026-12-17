const express = require("express");
const path = require("path");
const fs = require("node:fs");
const http = require("http");
const cors = require("cors");
const { Server } = require("socket.io");
const { Pool } = require("pg");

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
const RECONNECT_GRACE_MS = 60_000;
const ratingFile = process.env.RATING_STORE_PATH || path.join(__dirname, "data", "ratings.json");
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false } }) : null;
let databaseReady = !pool;

function loadRatings() {
  try {
    const stored = JSON.parse(fs.readFileSync(ratingFile, "utf8"));
    for (const [id, value] of Object.entries(stored)) {
      if (value && Number.isFinite(value.rating)) ratings.set(id, {
        rating: Math.max(100, Math.round(value.rating)),
        wins: Math.max(0, Number(value.wins) || 0),
        losses: Math.max(0, Number(value.losses) || 0),
        played: Math.max(0, Number(value.played) || 0),
        name: cleanName(value.name)
      });
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Could not load ratings:", error.message);
  }
}
async function saveRatings() {
  if (pool) {
    try {
      for (const [userId, value] of ratings) {
        await pool.query("INSERT INTO ludo_players (user_id, name, rating, wins, losses, played) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (user_id) DO UPDATE SET name=EXCLUDED.name, rating=EXCLUDED.rating, wins=EXCLUDED.wins, losses=EXCLUDED.losses, played=EXCLUDED.played, updated_at=NOW()", [userId, value.name, value.rating, value.wins, value.losses, value.played]);
      }
    } catch (error) { console.error("Could not persist ratings to PostgreSQL:", error.message); }
    return;
  }
  try {
    fs.mkdirSync(path.dirname(ratingFile), { recursive: true });
    const temp = ratingFile + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(ratings), null, 2), "utf8");
    fs.renameSync(temp, ratingFile);
  } catch (error) {
    console.error("Could not persist ratings:", error.message);
  }
}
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
function snapshot(room, mySeat) {
  return {
    id: room.id, status: room.status,
    players: room.players.map(p => ({ name: p.name, seat: p.seat, rating: ratingFor(p.userId).rating, connected: p.connected })),
    turn: room.state.turn, die: room.state.die,
    pieces: room.state.pieces.map(row => row.slice()),
    legal: room.state.die === null ? [] : legalPieces(room, room.state.turn, room.state.die),
    winner: room.state.winner,
    ...(Number.isInteger(mySeat) ? { mySeat } : {})
  };
}
function emitState(room) { io.to(room.id).emit("game:state", snapshot(room)); }
function abandonRoom(room, disconnectedPlayer) {
  if (room.status !== "playing" || disconnectedPlayer.connected) return;
  room.status = "abandoned";
  room.players.forEach(p => {
    if (p.reconnectTimer) clearTimeout(p.reconnectTimer);
    const activeSocket = io.sockets.sockets.get(p.id);
    if (activeSocket) activeSocket.data.roomId = null;
  });
  io.to(room.id).emit("match:abandoned", {
    name: disconnectedPlayer.name,
    message: "انتهت مهلة إعادة الاتصال بعد انقطاع أحد اللاعبين. لم تُحتسب نتيجة التصنيف."
  });
  emitState(room);
}
async function finishMatch(room, winnerSeat) {
  if (room.status !== "playing") return;
  room.status = "finished";
  room.state.winner = winnerSeat;
  room.players.forEach((p, i) => {
    const r = ratingFor(p.userId);
    r.played += 1;
    if (i === winnerSeat) { r.wins += 1; r.rating += 24; }
    else { r.losses += 1; r.rating = Math.max(100, r.rating - 8); }
  });
  await saveRatings();
  const result = {
    winner: room.players[winnerSeat].name,
    players: room.players.map(p => ({ name: p.name, rating: ratingFor(p.userId).rating, wins: ratingFor(p.userId).wins, losses: ratingFor(p.userId).losses }))
  };
  room.players.forEach(p => {
    if (p.reconnectTimer) clearTimeout(p.reconnectTimer);
    const activeSocket = io.sockets.sockets.get(p.id);
    if (activeSocket) activeSocket.data.roomId = null;
  });
  io.to(room.id).emit("match:finished", result);
  emitState(room);
}
function startMatches() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!queue[i].socket.connected) queue.splice(i, 1);
  }
  while (queue.length >= MAX_PLAYERS) {
    const group = queue.splice(0, MAX_PLAYERS);
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    const players = group.map((entry, seat) => {
      const r = ratingFor(entry.userId);
      r.name = entry.name;
      return { id: entry.socket.id, userId: entry.userId, name: entry.name, seat, connected: true, reconnectTimer: null };
    });
    const room = { id, status: "playing", players, state: { turn: 0, die: null, pieces: Array.from({ length: 4 }, () => [-1, -1, -1, -1]), winner: null } };
    rooms.set(id, room);
    players.forEach(p => {
      const s = io.sockets.sockets.get(p.id);
      if (!s) return;
      s.data.roomId = id;
      s.join(id);
      s.emit("ranked:matched", snapshot(room, p.seat));
    });
    emitState(room);
  }
}
function findRoom(socket) {
  const id = socket.data.roomId;
  return id ? rooms.get(id) : null;
}
function userHasActiveRoom(userId) {
  return [...rooms.values()].some(room =>
    (room.status === "playing" || room.status === "waiting") && room.players.some(player => player.userId === userId)
  );
}

app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/health", (_req, res) => res.json({ ok: databaseReady, app: "FOOTBALL TEAM", rooms: rooms.size, queued: queue.length, persistence: pool ? "postgres" : "file", footballDataConfigured: Boolean(process.env.API_FOOTBALL_KEY) }));

const footballCache = new Map();
async function footballApi(endpoint, params = {}) {
  const key = process.env.API_FOOTBALL_KEY;
  if (!key) {
    const error = new Error("FOOTBALL_DATA_NOT_CONFIGURED");
    error.status = 503;
    throw error;
  }
  const url = new URL("https://v3.football.api-sports.io/" + endpoint);
  for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
  const cacheKey = url.toString();
  const cached = footballCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.data;
  const response = await fetch(url, { headers: { "x-apisports-key": key } });
  if (!response.ok) {
    const error = new Error("FOOTBALL_PROVIDER_ERROR");
    error.status = response.status === 429 ? 429 : 502;
    throw error;
  }
  const data = await response.json();
  if (data.errors && Object.keys(data.errors).length) {
    const error = new Error("FOOTBALL_PROVIDER_REJECTED_REQUEST");
    error.status = 502;
    throw error;
  }
  footballCache.set(cacheKey, { data, expires: Date.now() + 30000 });
  return data;
}
app.get("/api/football/status", (_req, res) => res.json({
  configured: Boolean(process.env.API_FOOTBALL_KEY),
  provider: "API-Football",
  message: process.env.API_FOOTBALL_KEY ? "مصدر البيانات مضبوط" : "يلزم إضافة مفتاح API_FOOTBALL_KEY على الخادم"
}));
app.get("/api/football/fixtures", async (req, res) => {
  const date = String(req.query.date || new Date().toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "INVALID_DATE" });
  try {
    const data = await footballApi("fixtures", { date, timezone: "Africa/Cairo", league: req.query.league, season: req.query.season });
    const fixtures = (data.response || []).map(item => ({
      id: item.fixture.id, date: item.fixture.date, timestamp: item.fixture.timestamp,
      status: { short: item.fixture.status.short, long: item.fixture.status.long, elapsed: item.fixture.status.elapsed },
      league: { id: item.league.id, name: item.league.name, country: item.league.country, logo: item.league.logo },
      home: { id: item.teams.home.id, name: item.teams.home.name, logo: item.teams.home.logo, winner: item.teams.home.winner },
      away: { id: item.teams.away.id, name: item.teams.away.name, logo: item.teams.away.logo, winner: item.teams.away.winner },
      goals: {
        home: item.fixture.status.short === "FT" && item.score?.fulltime?.home != null
          ? item.score.fulltime.home : item.goals.home,
        away: item.fixture.status.short === "FT" && item.score?.fulltime?.away != null
          ? item.score.fulltime.away : item.goals.away
      },
      score: {
        halftime: item.score?.halftime || null,
        fulltime: item.score?.fulltime || null,
        extratime: item.score?.extratime || null,
        penalty: item.score?.penalty || null
      }
    }));
    res.set("Cache-Control", "public, max-age=20");
    res.json({ date, results: fixtures, count: fixtures.length, provider: "API-Football" });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message, configured: Boolean(process.env.API_FOOTBALL_KEY) });
  }
});
app.get("/api/football/leagues", async (req, res) => {
  try {
    const data = await footballApi("leagues", { season: req.query.season || new Date().getFullYear() });
    res.json({ results: (data.response || []).map(item => ({ id: item.league.id, name: item.league.name, type: item.league.type, logo: item.league.logo, country: item.country.name, flag: item.country.flag })) });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message, configured: Boolean(process.env.API_FOOTBALL_KEY) });
  }
});
app.get("/api/leaderboard", async (_req, res) => {
  try {
    if (pool) {
      const result = await pool.query('SELECT user_id AS "userId", name, rating, wins, losses, played FROM ludo_players ORDER BY rating DESC, wins DESC LIMIT 20');
      return res.json({ leaderboard: result.rows, persistence: "postgres" });
    }
    const top = [...ratings.entries()].map(([userId, r]) => ({ userId, name: r.name, rating: r.rating, wins: r.wins, losses: r.losses, played: r.played })).sort((a, b) => b.rating - a.rating || b.wins - a.wins).slice(0, 20);
    res.json({ leaderboard: top, persistence: "file" });
  } catch (error) { res.status(503).json({ error: "LEADERBOARD_UNAVAILABLE" }); }
});

io.on("connection", socket => {
  const userId = String(socket.handshake.auth?.userId || "").slice(0, 80);
  if (userId) {
    for (const room of rooms.values()) {
      if (room.status !== "playing") continue;
      const player = room.players.find(p => p.userId === userId && !p.connected);
      if (!player) continue;
      if (player.reconnectTimer) clearTimeout(player.reconnectTimer);
      player.reconnectTimer = null;
      player.id = socket.id;
      player.connected = true;
      socket.data.roomId = room.id;
      socket.join(room.id);
      socket.emit("ranked:matched", snapshot(room, player.seat));
      io.to(room.id).emit("game:state", snapshot(room));
      socket.emit("match:reconnected", { message: "تمت إعادة اتصالك بالمباراة." });
      break;
    }
  }

  socket.on("private:create", ({ name } = {}, reply = () => {}) => {
    if (socket.data.roomId) return reply({ ok: false, error: "ALREADY_IN_ROOM" });
    let id;
    do { id = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(id));
    const safeId = String(userId || socket.id).slice(0, 80);
    if (userHasActiveRoom(safeId)) return reply({ ok: false, error: "ALREADY_IN_MATCH" });
    const safeName = cleanName(name);
    ratingFor(safeId).name = safeName;
    const room = {
      id, status: "waiting", private: true,
      players: [{ id: socket.id, userId: safeId, name: safeName, seat: 0, connected: true, reconnectTimer: null }],
      state: { turn: 0, die: null, pieces: Array.from({ length: 4 }, () => [-1, -1, -1, -1]), winner: null }
    };
    rooms.set(id, room);
    socket.data.roomId = id;
    socket.join(id);
    reply({ ok: true, roomId: id, players: publicRoom(room).players });
    io.to(id).emit("private:waiting", { roomId: id, players: publicRoom(room).players, needed: 3 });
  });
  socket.on("private:join", ({ roomId, name } = {}, reply = () => {}) => {
    if (socket.data.roomId) return reply({ ok: false, error: "ALREADY_IN_ROOM" });
    const id = String(roomId || "").trim().toUpperCase();
    const room = rooms.get(id);
    if (!room || !room.private || room.status !== "waiting") return reply({ ok: false, error: "ROOM_NOT_AVAILABLE" });
    const safeId = String(userId || socket.id).slice(0, 80);
    if (userHasActiveRoom(safeId)) return reply({ ok: false, error: "ALREADY_IN_MATCH" });
    if (room.players.some(p => p.userId === safeId)) return reply({ ok: false, error: "ALREADY_JOINED" });
    if (room.players.length >= MAX_PLAYERS) return reply({ ok: false, error: "ROOM_FULL" });
    const safeName = cleanName(name);
    ratingFor(safeId).name = safeName;
    const seat = room.players.length;
    room.players.push({ id: socket.id, userId: safeId, name: safeName, seat, connected: true, reconnectTimer: null });
    socket.data.roomId = id;
    socket.join(id);
    if (room.players.length === MAX_PLAYERS) {
      room.status = "playing";
      room.players.forEach(p => {
        const member = io.sockets.sockets.get(p.id);
        if (member) member.emit("ranked:matched", snapshot(room, p.seat));
      });
      emitState(room);
    } else {
      io.to(id).emit("private:waiting", { roomId: id, players: publicRoom(room).players, needed: MAX_PLAYERS - room.players.length });
    }
    reply({ ok: true, roomId: id, players: publicRoom(room).players, started: room.status === "playing" });
  });
  socket.on("ranked:queue", ({ name } = {}, reply = () => {}) => {
    if (socket.data.roomId) return reply({ ok: false, error: "ALREADY_IN_MATCH" });
    if (queue.some(e => e.socket.id === socket.id)) return reply({ ok: true, queued: true });
    const safeId = String(userId || socket.id).slice(0, 80);
    if (userHasActiveRoom(safeId)) return reply({ ok: false, error: "ALREADY_IN_MATCH" });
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

  const allowedEmojis = new Set(["👏", "🔥", "😂", "❤️", "😎"]);
  socket.on("chat:send", ({ text } = {}, reply = () => {}) => {
    const room = findRoom(socket);
    if (!room || room.status !== "playing") return reply({ ok: false, error: "NO_ACTIVE_MATCH" });
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return reply({ ok: false, error: "NOT_IN_ROOM" });
    const message = String(text || "").replace(/[<>]/g, "").trim().slice(0, 120);
    if (!message) return reply({ ok: false, error: "EMPTY_MESSAGE" });
    io.to(room.id).emit("chat:message", { kind: "text", name: player.name, userId: player.userId, text: message, at: Date.now() });
    reply({ ok: true });
  });
  socket.on("chat:emoji", ({ emoji } = {}, reply = () => {}) => {
    const room = findRoom(socket);
    if (!room || room.status !== "playing") return reply({ ok: false, error: "NO_ACTIVE_MATCH" });
    const player = room.players.find(p => p.id === socket.id);
    if (!player || !allowedEmojis.has(emoji)) return reply({ ok: false, error: "INVALID_EMOJI" });
    io.to(room.id).emit("chat:message", { kind: "emoji", name: player.name, userId: player.userId, text: emoji, at: Date.now() });
    reply({ ok: true });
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
  socket.on("game:move", async ({ piece } = {}, reply = () => {}) => {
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
      await finishMatch(room, seat);
      return reply({ ok: true, captured, finished: true });
    }
    if (die !== 6 && captured === 0 && next !== 56) room.state.turn = (room.state.turn + 1) % 4;
    emitState(room);
    reply({ ok: true, captured });
  });
  socket.on("disconnect", () => {
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].socket.id === socket.id) queue.splice(i, 1);
    const room = findRoom(socket);
    if (room && room.status === "waiting" && room.private) {
      room.players = room.players.filter(p => p.id !== socket.id);
      if (!room.players.length) rooms.delete(room.id);
      else io.to(room.id).emit("private:waiting", { roomId: room.id, players: publicRoom(room).players, needed: MAX_PLAYERS - room.players.length });
    }
    if (room && room.status === "playing") {
      const player = room.players.find(p => p.id === socket.id);
      if (player) {
        player.connected = false;
        player.reconnectTimer = setTimeout(() => abandonRoom(room, player), RECONNECT_GRACE_MS);
        io.to(room.id).emit("game:state", snapshot(room));
        io.to(room.id).emit("player:disconnected", { name: player.name, graceSeconds: RECONNECT_GRACE_MS / 1000 });
      }
    }
    io.emit("ranked:queue-count", { count: queue.length });
  });
});

const port = Number(process.env.PORT || 3000);
async function boot() {
  if (pool) {
    await pool.query("CREATE TABLE IF NOT EXISTS ludo_players (user_id TEXT PRIMARY KEY, name VARCHAR(18) NOT NULL DEFAULT 'لاعب', rating INTEGER NOT NULL DEFAULT 1000, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0, played INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
    const stored = await pool.query("SELECT user_id, name, rating, wins, losses, played FROM ludo_players");
    for (const row of stored.rows) ratings.set(row.user_id, { name: cleanName(row.name), rating: Math.max(100, Number(row.rating) || 1000), wins: Number(row.wins) || 0, losses: Number(row.losses) || 0, played: Number(row.played) || 0 });
    databaseReady = true;
    console.log("LUDO ARENA PostgreSQL persistence ready");
  } else loadRatings();
  httpServer.listen(port, "0.0.0.0", () => console.log("LUDO ARENA server listening on " + port));
}
boot().catch(error => { console.error("LUDO ARENA startup failed:", error); process.exit(1); });
