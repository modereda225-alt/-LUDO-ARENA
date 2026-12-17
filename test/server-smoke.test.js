const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { io } = require("socket.io-client");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");

test("ranked lobby starts a four-player match and restores a disconnected player", async () => {
  const port = 31987;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ludo-arena-"));
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(port), RATING_STORE_PATH: path.join(dataDir, "ratings.json") },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const clients = [];
  const waitForServer = async () => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Server exited before becoming ready");
      try {
        const response = await fetch("http://127.0.0.1:" + port + "/health");
        if (response.ok) {
          const health = await response.json();
          assert.equal(health.ok, true);
          assert.equal(health.persistence, "file");
          return;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error("Server did not become ready");
  };
  const connect = async userId => {
    const socket = io("http://127.0.0.1:" + port, {
      transports: ["websocket"], auth: { userId }, reconnection: false, timeout: 5000
    });
    clients.push(socket);
    await once(socket, "connect");
    return socket;
  };
  try {
    await waitForServer();
    const initialRanks = await fetch("http://127.0.0.1:" + port + "/api/leaderboard").then(r => r.json());
    assert.equal(initialRanks.persistence, "file");
    assert.deepEqual(initialRanks.leaderboard, []);
    const players = await Promise.all([0,1,2,3].map(i => connect("test-user-" + i)));
    const matched = players.map(socket => once(socket, "ranked:matched"));
    for (let i = 0; i < players.length; i++) {
      players[i].emit("ranked:queue", { name: "Test " + i, userId: "test-user-" + i }, response => {
        assert.equal(response.ok, true);
      });
    }
    const states = (await Promise.all(matched)).map(([state]) => state);
    assert.deepEqual(states.map(state => state.mySeat).sort(), [0,1,2,3]);
    assert.equal(states[0].players.length, 4);

    const duplicateSession = await connect("test-user-0");
    const duplicateQueue = await new Promise(resolve => duplicateSession.emit("ranked:queue", { name: "Duplicate", userId: "spoofed-id" }, resolve));
    assert.deepEqual(duplicateQueue, { ok: false, error: "ALREADY_IN_MATCH" });
    duplicateSession.disconnect();

    const firstTurnPlayer = players[states.findIndex(state => state.mySeat === 0)];
    const otherTurnPlayer = players[states.findIndex(state => state.mySeat === 1)];
    const wrongTurn = await new Promise(resolve => otherTurnPlayer.emit("game:roll", {}, resolve));
    assert.deepEqual(wrongTurn, { ok: false, error: "NOT_YOUR_TURN" });
    const roll = await new Promise(resolve => firstTurnPlayer.emit("game:roll", {}, resolve));
    assert.equal(roll.ok, true);
    assert.ok(roll.die >= 1 && roll.die <= 6);
    if (!roll.noMoves) {
      assert.ok(Array.isArray(roll.legal) && roll.legal.length > 0);
      const moved = await new Promise(resolve => firstTurnPlayer.emit("game:move", { piece: roll.legal[0] }, resolve));
      assert.equal(moved.ok, true);
    }

    const reconnectSeat = states[0].mySeat;
    const oldSocket = players[0];
    const roomUpdate = once(oldSocket, "disconnect");
    oldSocket.disconnect();
    await roomUpdate;
    await new Promise(resolve => setTimeout(resolve, 150));
    const replacement = await connect("test-user-0");
    const [restored] = await once(replacement, "ranked:matched");
    assert.equal(restored.mySeat, reconnectSeat);
    assert.equal(restored.status, "playing");

    const friends = await Promise.all([0,1,2,3].map(i => connect("private-user-" + i)));
    const privateMatches = friends.map(socket => once(socket, "ranked:matched"));
    const created = await new Promise(resolve => friends[0].emit("private:create", { name: "Host" }, resolve));
    assert.equal(created.ok, true);
    assert.equal(created.roomId.length, 6);
    for (let i = 1; i < friends.length; i++) {
      const joined = await new Promise(resolve => friends[i].emit("private:join", { roomId: created.roomId, name: "Friend " + i }, resolve));
      assert.equal(joined.ok, true);
    }
    const privateStates = (await Promise.all(privateMatches)).map(([state]) => state);
    assert.deepEqual(privateStates.map(state => state.mySeat).sort(), [0,1,2,3]);

  } finally {
    for (const socket of clients) socket.disconnect();
    child.kill("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 250));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("online page inline scripts pass JavaScript syntax validation", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "online.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]).filter(source => source.trim());
  assert.ok(scripts.length >= 2, "Expected the online page to contain its application scripts");
  for (const source of scripts) new vm.Script(source, { filename: "public/online.html:inline-script" });
});
