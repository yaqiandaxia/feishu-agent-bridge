import { closeSync, globSync, openSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { isThreadId, parse, readAt } from '../util.mjs'
import { interruptTurn } from './codex-control.mjs'

export function createCodexAdapter({ config, codexHome, codex, desktopStop, store, publish, setPushPreference, send, log }) {
  const { sql, one } = store
  const directory = join(codexHome, 'sessions')
  const files = new Map()
  const threads = new Map()
  let stopQueue = Promise.resolve()
  function linkReply(file, item) {
    if (!file.queuedTurn || item?.type !== 'message' || item.role !== 'user') return
    const first = item.content?.[0]?.text
    const marker = typeof first === 'string' && first.match(/^【飞书回复 (om_[a-zA-Z0-9]+)】\n/)
    if (!marker) return
    sql('UPDATE replies SET turn_id = ? WHERE turn_id IS NULL AND message_id = ? AND thread_id = ?',
      file.queuedTurn, marker[1], file.session.id)
  }

  function handleDesktopPushCommand(file, entry) {
    const item = entry.payload
    const turn = file.composerTurn
    if (!turn || item?.type !== 'message' || item.role !== 'user' ||
        item.internal_chat_message_metadata_passthrough?.turn_id !== turn ||
        item.content?.length !== 1 || item.content[0].type !== 'input_text' ||
        typeof item.content[0].text !== 'string') return

    const text = item.content[0].text.trim()
    if (text !== '关闭飞书推送' && text !== '开启飞书推送') return
    const timestamp = Date.parse(entry.timestamp)
    if (!Number.isFinite(timestamp) || !Number.isFinite(config.desktopCommandsFrom) ||
        timestamp < config.desktopCommandsFrom) return
    setPushPreference(file.session.id, text === '关闭飞书推送', timestamp, turn)
  }

  function completed(session, payload, eventTimestamp) {
    const result = payload.last_agent_message
    if (typeof result !== 'string' || !result.trim() || !isThreadId(payload.turn_id) ||
        payload.completed_at * 1000 < config.enableFrom ||
        !Number.isFinite(payload.completed_at)) return

    const pilot = config.pilot[session.cwd]
    const admitted = one('SELECT 1 FROM notifications WHERE thread_id = ? AND cwd = ?', session.id, session.cwd)
    if (config.pilotOnly && !admitted && (!pilot || !result.startsWith(pilot))) return

    const reply = one(`SELECT message_id FROM replies WHERE thread_id = ? AND turn_id = ?
      AND status IN ('received', 'submitting', 'queued', 'unconfirmed')`, session.id, payload.turn_id)
    const timestamp = Number.isFinite(Date.parse(eventTimestamp))
      ? Date.parse(eventTimestamp) : payload.completed_at * 1000
    publish({ turnId: payload.turn_id, threadId: session.id, cwd: session.cwd,
      text: result, parent: reply?.message_id, timestamp })
  }

  function scan(path) {
    const size = statSync(path).size
    let file = files.get(path)
    if (file?.ignored || file?.size === size) return
    const fd = openSync(path, 'r')
    try {
      if (!file || file.size > size) {
        const prefix = readAt(fd, 0, Math.min(size, 512 * 1024))
        const eol = prefix.indexOf(10)
        if (eol < 0) return
        const meta = parse(prefix.subarray(0, eol).toString())
        const session = meta?.payload
        if (meta?.type !== 'session_meta' || session?.originator !== 'Codex Desktop' ||
            session.source !== 'vscode' ||
            !isThreadId(session.id) || typeof session.cwd !== 'string' ||
            (config.pilotOnly && !Object.hasOwn(config.pilot, session.cwd))) {
          files.set(path, { ignored: true })
          return
        }
        const offset = Math.max(eol + 1, size - 4 * 1024 * 1024)
        file = { session, offset, skipPartial: offset !== eol + 1, path, endings: new Map() }
        files.set(path, file)
        threads.set(session.id, file)
      }
      // Work only with complete lines so a partial write is picked up on the next scan.
      const remaining = size - file.offset
      const chunk = readAt(fd, file.offset, Math.min(8 * 1024 * 1024, remaining))
      const end = chunk.lastIndexOf(10)
      if (end < 0) {
        if (chunk.length === 8 * 1024 * 1024) {
          file.offset += chunk.length
          file.skipPartial = true
        } else {
          file.size = size
        }
        return
      }
      const lines = chunk.subarray(0, end).toString().split('\n')
      if (file.skipPartial) lines.shift()
      for (const line of lines) {
        if ((file.queuedTurn || file.composerTurn) && line.includes('"type":"response_item"') && line.includes('"role":"user"')) {
          const entry = parse(line)
          if (entry?.type === 'response_item') {
            if (file.queuedTurn) linkReply(file, entry.payload)
            if (file.composerTurn) handleDesktopPushCommand(file, entry)
          }
        }
        if (!line.includes('"type":"event_msg"')) continue
        const entry = parse(line)
        const payload = entry?.payload
        if (entry?.type !== 'event_msg') continue
        if (payload?.type === 'task_started') {
          file.activeTurn = payload.turn_id
          const trigger = payload.turn_attribution?.turn_trigger
          file.queuedTurn = trigger === 'queue' ? payload.turn_id : null
          file.composerTurn = trigger === 'composer' ? payload.turn_id : null
        }
        if (payload?.type === 'turn_aborted' || payload?.type === 'task_complete') {
          const id = payload.turn_id
          if (isThreadId(id)) {
            if (file.activeTurn === id) file.activeTurn = null
            if (file.queuedTurn === id) file.queuedTurn = null
            if (file.composerTurn === id) file.composerTurn = null
            if (file.endings.size >= 32) file.endings.delete(file.endings.keys().next().value)
            if (file.endings.get(id) !== 'interrupted') {
              file.endings.set(id, payload.reason === 'interrupted' ? 'interrupted' : 'finished')
            }
          }
          if (payload.type === 'task_complete') completed(file.session, payload, entry.timestamp)
        }
      }
      file.offset += end + 1
      file.skipPartial = false
      file.size = chunk.length === remaining ? size : undefined
    } finally {
      closeSync(fd)
    }
  }

  function readCodexState(query, ...params) {
    const state = new DatabaseSync(join(codexHome, 'state_5.sqlite'), { readOnly: true })
    try {
      return state.prepare(query).get(...params)
    } finally {
      state.close()
    }
  }

  function conversationTitle(notice) {
    try {
      const row = readCodexState('SELECT name, title FROM threads WHERE id = ?', notice.thread_id)
      return row?.name?.trim() || row?.title?.trim() || basename(notice.cwd)
    } catch {
      return basename(notice.cwd)
    }
  }

  function findLocalThread(threadId) {
    try {
      const session = threads.get(threadId)?.session
      if (session) return { thread_id: session.id, cwd: session.cwd }
      return readCodexState('SELECT id AS thread_id, cwd FROM threads WHERE id = ? AND originator = ?',
        threadId, 'Codex Desktop') ?? null
    } catch {
      return null
    }
  }

  const stopMessages = {
    desktop_control_unavailable: '此电脑尚未配置可访问原 Codex 会话的中止接口，请在桌面端停止。',
    interrupted: '已停止当前执行。已完成的修改会保留。',
    finished: '这轮执行已经结束。',
    idle: '当前对话没有正在执行的轮次。',
    accessibility_unavailable: 'Mac 尚未授予 Codex Feishu Stop 辅助功能权限，未能停止。请在系统设置的「隐私与安全性 → 辅助功能」中开启权限。',
    desktop_unavailable: 'Codex 桌面端未运行，未能停止。',
    conversation_unverified: '无法核对桌面端打开的是原对话，未能停止。',
    control_unavailable: '无法确认原对话的停止按钮可用，未能停止。',
    turn_changed: '原来那一轮已结束或发生变化。',
    unconfirmed: '已请求停止，暂未确认这轮执行是否已经停止。',
    failed: '暂时无法操作 Codex 桌面端，请在桌面端停止当前执行。',
  }

  async function stopTurn(file, turn) {
    scan(file.path)
    if (file.endings.has(turn)) return file.endings.get(turn)
    if (file.activeTurn !== turn) return 'turn_changed'
    let result
    if (desktopStop) {
      const { stdout } = await desktopStop.run(['--stop', file.session.id, turn, file.path],
        { timeout: 12000, maxBuffer: 16 * 1024 })
      result = stdout.trim()
    } else if (config.codex?.appServerUrl) {
      await interruptTurn(config.codex.appServerUrl, file.session.id, turn)
      result = 'stop_requested'
    } else {
      return 'desktop_control_unavailable'
    }
    if (result !== 'stop_requested') return Object.hasOwn(stopMessages, result) ? result : 'failed'
    for (let attempt = 0; attempt < 24; attempt++) {
      scan(file.path)
      if (file.endings.has(turn)) return file.endings.get(turn)
      await delay(250)
    }
    return 'unconfirmed'
  }

  async function onStop(event, target, file, update) {
    let status = 'failed'
    try {
      scan(file.path)
      const turn = file.activeTurn
      if (!isThreadId(turn)) {
        status = 'idle'
      } else {
        sql('UPDATE replies SET turn_id = ?, status = ? WHERE message_id = ?',
          turn, 'stop_processing', event.message_id)
        // A single desktop window and clipboard are shared by all stop requests.
        const action = stopQueue.then(() => stopTurn(file, turn))
        stopQueue = action.catch(() => {})
        status = await action
      }
    } catch (error) {
      log('desktop stop failed (' + (error.code ?? error.name) + ')')
    }
    update('stop_' + status)
    log('stop ' + status + ' ' + basename(target.cwd))
    await send(conversationTitle(target), stopMessages[status], event.message_id, event.message_id)
  }
  function onHook(event) {
    const { session_id: threadId, turn_id: turn } = event
    if (!isThreadId(threadId) || !isThreadId(turn)) return true
    try {
      const existing = threads.get(threadId)
      const path = realpathSync(existing?.path || event.transcript || '')
      const root = realpathSync(directory)
      const child = relative(root, path)
      if (!child || isAbsolute(child) || child.split(sep).includes('..') ||
          !basename(path).endsWith('-' + threadId + '.jsonl')) return false
      scan(path)
      const file = threads.get(threadId)
      if (!file || realpathSync(file.session.cwd) !== realpathSync(event.cwd)) return false
      const ending = file.endings.get(turn)
      if (!ending) return false
      if (event.kind === 'turn.interrupted' && ending === 'interrupted') {
        const requested = one(`SELECT 1 FROM replies WHERE thread_id = ? AND turn_id = ?
          AND status IN ('stop_processing', 'stop_interrupted', 'stop_unconfirmed')`, threadId, turn)
        if (!requested) {
          const reply = one(`SELECT message_id FROM replies WHERE thread_id = ? AND turn_id = ?
            AND status = 'queued'`, threadId, turn)
          publish({ turnId: turn, threadId, cwd: file.session.cwd, text: 'Codex 当前轮次已中止。',
            parent: reply?.message_id, timestamp: event.received_at })
        }
      }
      return true
    } catch (error) {
      if (error.code === 'ENOENT') return false
      throw error
    }
  }

  function poll() {
    for (const path of globSync('**/rollout-*.jsonl', { cwd: directory })) {
      try {
        scan(join(directory, path))
      } catch (error) {
        if (error.code !== 'ENOENT') log(`session scan failed (${error.code ?? error.name})`)
      }
    }
  }
  function parseReference(value) {
    const id = value.replace(/^codex:\/\/threads\//i, '').toLowerCase()
    return isThreadId(id) ? id : null
  }
  async function onReply(event, target, update) {
    const file = threads.get(target.thread_id)
    if (!file || file.session.cwd !== target.cwd) {
      update('unavailable')
      await send(conversationTitle(target), '暂时无法读取原对话。请在 Codex 打开它后再引用回复。',
        event.message_id, event.message_id)
      return
    }

    if (event.content.trim() === '停下') {
      await onStop(event, target, file, update)
      return
    }

    update('submitting')
    try {
      // The desktop process already owns the thread. Queue the instruction for
      // that process so the original context and permission settings apply.
      const { stdout } = await codex.run(['queue', '--thread', target.thread_id,
        `--message=【飞书回复 ${event.message_id}】\n${event.content.trim()}`], { cwd: target.cwd, timeout: 15000, maxBuffer: 64 * 1024 })
      const receipt = stdout.trim().match(/^Queued message ([a-f0-9-]{36}) for thread ([a-f0-9-]{36})[.]$/)
      if (receipt?.[2] !== target.thread_id) throw new Error('Missing queue receipt')
      update('queued')
      log(`queued ${basename(target.cwd)} (${receipt[1]})`)
    } catch (error) {
      update('unconfirmed')
      log(`queue submission unconfirmed (${error.code ?? error.name})`)
      await send(conversationTitle(target), '暂时无法确认指令是否已进入原对话，请先在 Codex 查看。',
        event.message_id, event.message_id)
    }
  }
  return { id: 'codex', matches: isThreadId, parseReference, find: findLocalThread, title: conversationTitle, poll, onHook, onReply }
}
