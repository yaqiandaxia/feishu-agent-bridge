import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isThreadId } from './util.mjs'

const codexEvents = { Stop: 'turn.completed', Interrupt: 'turn.interrupted' }
const qoderEvents = {
  UserPromptSubmit: 'turn.started',
  Stop: 'turn.completed',
  StopFailure: 'turn.failed',
  SessionEnd: 'session.ended',
}
export const hookNames = {
  codex: Object.keys(codexEvents),
  qoder: Object.keys(qoderEvents),
}

function eventFor(data, events) {
  if (!data || !Object.hasOwn(events, data.hook_event_name) ||
      typeof data.cwd !== 'string' || !isAbsolute(data.cwd)) return null
  return {
    kind: events[data.hook_event_name], sessionId: data.session_id, cwd: data.cwd,
    transcript: typeof data.transcript_path === 'string' ? data.transcript_path : '',
    receivedAt: Date.now(),
  }
}

function codexHook(data) {
  const event = eventFor(data, codexEvents)
  if (!event || !isThreadId(event.sessionId) || !isThreadId(data.turn_id)) return null
  // Codex's journal confirms the final result after all Stop hooks have returned.
  return { ...event, turnId: data.turn_id, identity: data.turn_id }
}

function qoderHook(data) {
  const event = eventFor(data, qoderEvents)
  if (!event || typeof event.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(event.sessionId)) return null
  const token = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : null
  const turnId = token(data.turn_id)
  const prompt = event.kind === 'turn.started' && typeof data.prompt === 'string' ? data.prompt.trim() : ''
  const command = /^(关闭|开启)飞书推送$/.test(prompt) ? prompt : null
  const promptHash = prompt ? hashQoderPrompt(prompt) : null
  const result = event.kind === 'turn.completed' && typeof data.last_assistant_message === 'string' ?
    data.last_assistant_message : event.kind === 'turn.failed' ? 'Qoder 执行未完成。请在原会话查看错误详情。' : null
  return { ...event, turnId, identity: token(data.event_id) ?? turnId, command, result, promptHash }
}

export function hashQoderPrompt(prompt) {
  return createHash('sha256').update(prompt.replaceAll('\r\n', '\n').trim()).digest('hex')
}

export const hookNormalizers = new Map([['codex', codexHook], ['qoder', qoderHook]])

export function createHookInbox(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_hook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL, kind TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT,
      cwd TEXT NOT NULL, transcript TEXT, command TEXT, result TEXT, received_at INTEGER NOT NULL,
      event_key TEXT UNIQUE, available_at INTEGER NOT NULL DEFAULT 0, status TEXT, prompt_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS agent_hook_pending ON agent_hook_events (agent, id) WHERE status IS NULL;
  `)
  const hasPromptHash = () => db.prepare('PRAGMA table_info(agent_hook_events)').all()
    .some((column) => column.name === 'prompt_hash')
  if (!hasPromptHash()) {
    try {
      db.exec('ALTER TABLE agent_hook_events ADD COLUMN prompt_hash TEXT')
    } catch (error) {
      if (!hasPromptHash()) throw error
    }
  }
}

export function recordHook(db, agent, event) {
  const key = event.identity ? createHash('sha256').update(JSON.stringify([
    agent, event.sessionId, event.kind, event.identity,
  ])).digest('hex') : null
  return db.prepare(`INSERT OR IGNORE INTO agent_hook_events
    (agent,kind,session_id,turn_id,cwd,transcript,command,result,received_at,event_key,prompt_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(agent, event.kind, event.sessionId, event.turnId ?? null,
    event.cwd, event.transcript ?? '', event.command ?? null, event.result ?? null, event.receivedAt,
    key, event.promptHash ?? null)
}

export function ingestHook(agent, data, databasePath) {
  const event = hookNormalizers.get(agent)?.(data)
  if (!event) return false
  const db = new DatabaseSync(databasePath)
  try {
    db.exec('PRAGMA busy_timeout = 750')
    createHookInbox(db)
    return Boolean(recordHook(db, agent, event).changes)
  } finally {
    db.close()
  }
}
