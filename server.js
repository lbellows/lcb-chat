import express from "express";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { saveMessage, getMessages, UPLOAD_DIR } from "./db.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
// Build version (git SHA in production, "dev" locally). Sent to each client on
// connect so it can spot when a newer image is running than the page it loaded.
const VERSION = process.env.APP_VERSION || "dev";

const app = express();
app.use(express.static(join(__dirname, "public")));

// Uploaded images. Names are random and never reused, so they can be cached
// forever. nosniff + a locked-down CSP make sure a file is only ever treated
// as the image type its extension says, never as a page.
app.use(
  "/uploads",
  express.static(UPLOAD_DIR, {
    index: false,
    immutable: true,
    maxAge: "1y",
    setHeaders(res) {
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Security-Policy", "default-src 'none'; sandbox");
    },
  })
);

// Lazy-loaded message history. Newest-first cursor via ?before=<id>.
app.get("/api/messages", (req, res) => {
  const { before, after, limit } = req.query;
  res.json(getMessages({ before, after, limit }));
});

const MAX_USERNAME = 32;
const MAX_MESSAGE = 2000;
const MAX_IMAGE_MB = 20;

// Accepted image formats, identified by their leading bytes rather than the
// client's Content-Type. SVG is deliberately absent: it can carry script.
const IMAGE_TYPES = [
  { ext: "jpg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    ext: "png",
    test: (b) => b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
  },
  { ext: "gif", test: (b) => /^GIF8[79]a$/.test(b.toString("latin1", 0, 6)) },
  {
    ext: "webp",
    test: (b) =>
      b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP",
  },
];

// Post an image message. Body is the raw image; sender, caption and the image's
// pixel size (a layout hint for other clients) ride in the query string.
app.post(
  "/api/images",
  express.raw({ type: () => true, limit: `${MAX_IMAGE_MB}mb` }),
  async (req, res) => {
    const username = String(req.query.username || "").trim().slice(0, MAX_USERNAME);
    if (!username) return res.status(400).json({ error: "username required" });

    const body = req.body;
    const kind = Buffer.isBuffer(body) && body.length >= 12 && IMAGE_TYPES.find((t) => t.test(body));
    if (!kind) {
      return res.status(415).json({ error: "Only JPEG, PNG, GIF and WebP images are supported." });
    }

    const dim = (v) => {
      const n = Math.round(Number(v));
      return n > 0 && n <= 100_000 ? n : null;
    };

    const image = `${randomBytes(16).toString("hex")}.${kind.ext}`;
    await writeFile(join(UPLOAD_DIR, image), body);

    const saved = saveMessage({
      username,
      text: String(req.query.text || "").trim().slice(0, MAX_MESSAGE),
      ts: Date.now(),
      image,
      width: dim(req.query.width),
      height: dim(req.query.height),
    });
    broadcast({ type: "message", ...saved });
    res.json(saved);
  }
);

const server = createServer(app);
// ws accepts 100 MiB frames by default; a chat message is capped at MAX_MESSAGE
// chars, so anything near this size is abuse. Oversized frames close the socket.
// Images go over HTTP (POST /api/images), not this socket.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

function broadcast(data) {
  const payload = JSON.stringify(data);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(payload);
  }
}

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
