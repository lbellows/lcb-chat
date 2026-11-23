import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// Where the SQLite file lives. In Docker this is a mounted volume so messages
// survive container rebuilds/updates.
const DB_PATH = process.env.DB_PATH || "./data/chat.db";

// Uploaded images live next to the DB, on the same volume, so one backup of
// the data folder covers both.
export const UPLOAD_DIR = join(dirname(DB_PATH), "uploads");

mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT    NOT NULL,
    text     TEXT    NOT NULL,
    ts       INTEGER NOT NULL
  );
`);

// Image columns were added after the first release; add them to older DBs.
// `image` is a filename in UPLOAD_DIR; width/height let the client reserve
// space before the image loads so the scroll position doesn't jump.
const cols = new Set(db.pragma("table_info(messages)").map((c) => c.name));
for (const [name, type] of [
  ["image", "TEXT"],
  ["width", "INTEGER"],
  ["height", "INTEGER"],
]) {
  if (!cols.has(name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
}

const COLUMNS = "id, username, text, ts, image, width, height";

const insertStmt = db.prepare(
  "INSERT INTO messages (username, text, ts, image, width, height) VALUES (?, ?, ?, ?, ?, ?)"
);

// Most recent `limit` messages, optionally those with id < `before` (for
// lazy-loading older history as the user scrolls up). Returned oldest-first.
const recentStmt = db.prepare(`
  SELECT ${COLUMNS} FROM messages
  ORDER BY id DESC
  LIMIT ?
`);

const beforeStmt = db.prepare(`
  SELECT ${COLUMNS} FROM messages
  WHERE id < ?
  ORDER BY id DESC
  LIMIT ?
`);

// Messages newer than `after`, oldest-first — used to catch up on whatever
// arrived while a client was disconnected (idle tab, dropped socket).
const afterStmt = db.prepare(`
  SELECT ${COLUMNS} FROM messages
  WHERE id > ?
  ORDER BY id ASC
  LIMIT ?
`);

export function saveMessage({
  username,
  text,
  ts,
  image = null,
  width = null,
  height = null,
}) {
  const info = insertStmt.run(username, text, ts, image, width, height);
  return { id: info.lastInsertRowid, username, text, ts, image, width, height };
}

export function getMessages({ before, after, limit = 50 } = {}) {
  limit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  if (after) {
    return afterStmt.all(Number(after), limit); // already oldest-first
  }
  const rows = before
    ? beforeStmt.all(Number(before), limit)
    : recentStmt.all(limit);
  return rows.reverse(); // oldest-first for display
}

export default db;
