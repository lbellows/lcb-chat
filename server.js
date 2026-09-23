import express from "express";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { saveMessage, getMessages } from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
// Build version (git SHA in production, "dev" locally). Sent to each client on
// connect so it can spot when a newer image is running than the page it loaded.
const VERSION = process.env.APP_VERSION || "dev";

const app = express();
app.use(express.static(join(__dirname, "public")));

// Lazy-loaded message history. Newest-first cursor via ?before=<id>.
app.get("/api/messages", (req, res) => {
  const { before, after, limit } = req.query;
  res.json(getMessages({ before, after, limit }));
});

const server = createServer(app);
// ws accepts 100 MiB frames by default; a chat message is capped at MAX_MESSAGE
// chars, so anything near this size is abuse. Oversized frames close the socket.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

function broadcast(data) {
  const payload = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(payload);
  }
}

const MAX_USERNAME = 32;
const MAX_MESSAGE = 2000;

wss.on("connection", (ws) => {
  ws.username = null;

  // Tell the client which build it's talking to. On a reconnect after the image
  // was updated, this arrives changed and the client flags an update.
  ws.send(JSON.stringify({ type: "version", version: VERSION }));

  // Heartbeat liveness flag; reset on every pong (see interval below).
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  // Without this, a socket 'error' (e.g. ECONNRESET) is unhandled and crashes
  // the process. The 'close' handling that follows cleans the client up.
  ws.on("error", () => {});

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === "join") {
      const name = String(msg.username || "").trim().slice(0, MAX_USERNAME);
      if (!name) return;
      ws.username = name;
      return;
    }

    if (msg.type === "typing") {
      if (!ws.username) return; // must join first
      // Relay to everyone else; don't echo back to the sender.
      const payload = JSON.stringify({
        type: "typing",
        username: ws.username,
        state: msg.state === true,
      });
      for (const client of wss.clients) {
        if (client !== ws && client.readyState === client.OPEN) {
          client.send(payload);
        }
      }
      return;
    }

    if (msg.type === "message") {
      if (!ws.username) return; // must join first
      const text = String(msg.text || "").trim().slice(0, MAX_MESSAGE);
      if (!text) return;
      const saved = saveMessage({
        username: ws.username,
        text,
        ts: Date.now(),
      });
      broadcast({ type: "message", ...saved });
    }
  });
});

// Detect and drop half-open connections so they don't pile up in wss.clients.
// Each round: terminate anything that didn't pong since last time, then ping.
const HEARTBEAT_MS = 30_000;
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => {
  console.log(`lcb-chat listening on http://0.0.0.0:${PORT}`);
});
