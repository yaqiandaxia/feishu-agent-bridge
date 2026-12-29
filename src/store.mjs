import { DatabaseSync } from 'node:sqlite'
import { createHookInbox } from './hook-inbox.mjs'
export function openStore(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 4000;
    CREATE TABLE IF NOT EXISTS notifications (
      turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, cwd TEXT NOT NULL,
      result TEXT NOT NULL, message_id TEXT UNIQUE, chat_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS replies (
      message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notification_parts (
      turn_id TEXT NOT NULL, part INTEGER NOT NULL, message_id TEXT NOT NULL UNIQUE,
      chat_id TEXT NOT NULL, PRIMARY KEY (turn_id, part)
    );
    CREATE TABLE IF NOT EXISTS notification_preferences (
      thread_id TEXT PRIMARY KEY, muted INTEGER NOT NULL,
      suppress_through INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS desktop_push_commands (
      turn_id TEXT PRIMARY KEY
    );
  `)
  const sql = (query, ...args) => db.prepare(query).run(...args)
  const one = (query, ...args) => db.prepare(query).get(...args)
  const all = (query, ...args) => db.prepare(query).all(...args)
  for (const [table, column, type = 'TEXT'] of [
    ['replies', 'chat_id'], ['replies', 'turn_id'],
    ['notifications', 'reply_to'], ['notifications', 'rendered_result'],
    ['replies', 'received_at', 'INTEGER'], ['replies', 'started_at', 'INTEGER'], ['replies', 'finished_at', 'INTEGER'],
    ['replies', 'prompt_hash'], ['replies', 'content'], ['replies', 'channel'],
    ['notifications', 'created_at', 'INTEGER'], ['notifications', 'sent_at', 'INTEGER'],
  ]) {
    if (!all('PRAGMA table_info(' + table + ')').some((item) => item.name === column)) {
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type)
    }
  }
  if (!all('PRAGMA table_info(notifications)').some((item) => item.name === 'suppressed')) {
    db.exec('ALTER TABLE notifications ADD COLUMN suppressed INTEGER NOT NULL DEFAULT 0')
  }
  if (!all('PRAGMA table_info(notification_preferences)').some((item) => item.name === 'changed_at')) {
    db.exec('ALTER TABLE notification_preferences ADD COLUMN changed_at INTEGER NOT NULL DEFAULT 0')
  }
  createHookInbox(db)
  return { sql, one, all, db }
}
