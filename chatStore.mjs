import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const file = process.env.CHAT_DB || "/root/.ollama/root-chat.sqlite";
fs.mkdirSync(path.dirname(file), { recursive: true });

const db = new DatabaseSync(file);
db.exec(`
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    wallet TEXT NOT NULL,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    mode TEXT NOT NULL,
    model TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS conversations_wallet ON conversations (wallet, updated_at);
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    think TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS turns_conversation ON turns (conversation_id, id);
`);
try {
  db.exec("ALTER TABLE conversations ADD COLUMN archived_at TEXT");
} catch {
  /* the column is already there */
}

function shown(row) {
  if (!row) return row;
  const { archivedAt, ...rest } = row;
  return { ...rest, archived: Boolean(archivedAt) };
}

function now() {
  return new Date().toISOString();
}

function id() {
  return randomBytes(12).toString("hex");
}

export const MAX_CONVERSATIONS = 10;
const AVATAR_PROJECT = "__avatar__";

function pruneWallet(wallet, protectId = "") {
  const rows = db.prepare(`
    SELECT id FROM conversations
    WHERE wallet = ? AND project_id != ?
    ORDER BY updated_at ASC
  `).all(wallet, AVATAR_PROJECT);
  let extra = rows.length - MAX_CONVERSATIONS;
  const dropped = [];
  for (const row of rows) {
    if (extra <= 0) break;
    if (row.id === protectId) continue;
    deleteConversation(wallet, row.id);
    dropped.push(row.id);
    extra -= 1;
  }
  return dropped;
}

export function listConversations(wallet) {
  const dropped = pruneWallet(wallet);
  const conversations = db.prepare(`
    SELECT id, project_id AS projectId, title, mode, model, updated_at AS updatedAt, archived_at AS archivedAt
    FROM conversations
    WHERE wallet = ? AND project_id != ?
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(wallet, AVATAR_PROJECT, MAX_CONVERSATIONS).map(shown);
  return { conversations, dropped, maxConversations: MAX_CONVERSATIONS };
}

export function getConversation(wallet, conversationId) {
  const row = db.prepare(`
    SELECT id, project_id AS projectId, title, mode, model, updated_at AS updatedAt, archived_at AS archivedAt
    FROM conversations WHERE id = ? AND wallet = ?
  `).get(conversationId, wallet);
  if (!row) return null;
  const turns = db.prepare(`
    SELECT role, text, think FROM turns WHERE conversation_id = ? ORDER BY id ASC
  `).all(conversationId);
  return { ...shown(row), turns };
}

export function archiveConversation(wallet, conversationId) {
  const row = db.prepare("SELECT id FROM conversations WHERE id = ? AND wallet = ?").get(conversationId, wallet);
  if (!row) return false;
  db.prepare("UPDATE conversations SET archived_at = COALESCE(archived_at, ?) WHERE id = ?").run(now(), conversationId);
  return true;
}

export function ensureConversation(wallet, { conversationId, projectId, title, mode, model }) {
  const avatar = projectId === AVATAR_PROJECT;
  if (conversationId) {
    const existing = db.prepare("SELECT id, archived_at AS archivedAt FROM conversations WHERE id = ? AND wallet = ?").get(conversationId, wallet);
    if (existing && !existing.archivedAt) {
      db.prepare("UPDATE conversations SET mode = ?, model = ?, updated_at = ? WHERE id = ?").run(mode, model, now(), conversationId);
      return { id: conversationId, dropped: [] };
    }
    if (existing?.archivedAt && !avatar) return { id: conversationId, archived: true, dropped: [] };
    if (!avatar) return null;
  }
  const created = id();
  db.prepare(`
    INSERT INTO conversations (id, wallet, project_id, title, mode, model, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(created, wallet, projectId || "project", (title || "New Agent").slice(0, 80), mode, model, now());
  return { id: created, dropped: avatar ? [] : pruneWallet(wallet, created) };
}

export function appendTurn(conversationId, role, text, think = "") {
  db.prepare(`
    INSERT INTO turns (conversation_id, role, text, think, created_at) VALUES (?, ?, ?, ?, ?)
  `).run(conversationId, role, text, think || "", now());
  db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now(), conversationId);
  const count = db.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id = ?").get(conversationId).n;
  if (count > 400) {
    db.prepare(`
      DELETE FROM turns WHERE conversation_id = ? AND id IN (
        SELECT id FROM turns WHERE conversation_id = ? ORDER BY id ASC LIMIT ?
      )
    `).run(conversationId, conversationId, count - 400);
  }
}

export function priorMessages(conversationId) {
  return db.prepare(`
    SELECT role, text FROM turns WHERE conversation_id = ? ORDER BY id ASC
  `).all(conversationId).map((row) => ({ role: row.role, content: row.text }));
}

export function deleteAllConversations(wallet) {
  const rows = db.prepare("SELECT id FROM conversations WHERE wallet = ? AND project_id != ?").all(wallet, AVATAR_PROJECT);
  const dropTurns = db.prepare("DELETE FROM turns WHERE conversation_id = ?");
  const dropChat = db.prepare("DELETE FROM conversations WHERE id = ?");
  for (const row of rows) {
    dropTurns.run(row.id);
    dropChat.run(row.id);
  }
  return rows.length;
}

export function deleteConversation(wallet, conversationId) {
  const row = db.prepare("SELECT id FROM conversations WHERE id = ? AND wallet = ?").get(conversationId, wallet);
  if (!row) return false;
  db.prepare("DELETE FROM turns WHERE conversation_id = ?").run(conversationId);
  db.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
  return true;
}
