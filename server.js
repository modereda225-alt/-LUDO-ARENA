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
const MAX_PLAYERS = 4;

app.get("/", (_req, res) => res.json({ name: "LUDO ARENA", status: "online", service: "multiplayer-backend" }));
app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size }));

function publicRoom(room) {
  return { id: room.id, players: room.players.map(({ id, name, seat }) => ({ id, name, seat })), status: room.status };
}

io.on("connection", socket => {
  socket.on("room:create", ({ name } = {}, reply = () => {}) => {
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    const room = { id, status: "waiting", gameState: null, players: [{ id: socket.id, name: String(name || "Player").slice(0, 20), seat: 0 }] };
    rooms.set(id, room);
    socket.join(id);
    reply({ ok: true, room: publicRoom(room) });
  });
  socket.on("room:join", ({ roomId, name } = {}, reply = () => {}) => {
    const id = String(roomId || "").toUpperCase();
    const room = rooms.get(id);
    if (!room) return reply({ ok: false, error: "ROOM_NOT_FOUND" });
    if (room.players.length >= MAX_PLAYERS) return reply({ ok: false, error: "ROOM_FULL" });
    if (room.players.some(p => p.id === socket.id)) return reply({ ok: true, room: publicRoom(room) });
    room.players.push({ id: socket.id, name: String(name || "Player").slice(0, 20), seat: room.players.length });
    if (room.players.length === MAX_PLAYERS) room.status = "ready";
    socket.join(id);
    io.to(id).emit("room:update", publicRoom(room));
    if (room.gameState) socket.emit("game:state", room.gameState);
    reply({ ok: true, room: publicRoom(room) });
  });
  socket.on("game:state", ({ roomId, state } = {}) => {
    const id = String(roomId || "").toUpperCase();
    const room = rooms.get(id);
    if (!room || !room.players.some(p => p.id === socket.id) || !state || !Array.isArray(state.players)) return;
    room.gameState = state;
    socket.to(id).emit("game:state", state);
  });
  socket.on("disconnect", () => {
    for (const [id, room] of rooms) {
      const count = room.players.length;
      room.players = room.players.filter(p => p.id !== socket.id);
      if (room.players.length !== count) {
        if (!room.players.length) rooms.delete(id);
        else { room.status = "waiting"; io.to(id).emit("room:update", publicRoom(room)); }
      }
    }
  });
});
const port = Number(process.env.PORT || 3000);
httpServer.listen(port, "0.0.0.0", () => console.log("LUDO ARENA server listening on " + port));
