import { spawn } from 'node:child_process'
import { closeSync, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { idempotencyKey, parse, readAt } from '../util.mjs'
import { hashQoderPrompt } from '../hook-inbox.mjs'
import { qoderUsesDesktop } from '../runtime.mjs'

const matches = (value) => /^qoder:[a-zA-Z0-9_-]{8,128}$/.test(value)
const parseReference = (value) => matches(value) ? value : null
const title = (notice) => 'Qoder · ' + basename(notice.cwd)

function interruptChild(child) {
  if (child.exitCode != null) return false
  // Windows CLI hosts spawn helper processes. End the tree, then wait for the child to exit.
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    const root = process.env.SystemRoot || process.env.WINDIR
    const taskkill = root ? join(root, 'System32', 'taskkill.exe') : 'taskkill.exe'
    const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.unref()
    return true
  }
  return child.kill?.('SIGINT') === true
}

export function createQoderAdapter({ config, qoder, qoderDesktop, qoderHome, platform, store, publish, setPushPreference, send, log }) {
  const { sql, one, all, db } = store
  db.exec(`
  CREATE TABLE IF NOT EXISTS qoder_sessions (
    thread_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, cwd TEXT NOT NULL,
    transcript TEXT NOT NULL, turn INTEGER NOT NULL, active INTEGER NOT NULL, active_since INTEGER
  );
  CREATE TABLE IF NOT EXISTS qoder_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, cwd TEXT NOT NULL,
    transcript TEXT NOT NULL, event TEXT NOT NULL, command TEXT, result TEXT, arrived_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS qoder_desktop_deliveries (
    thread_id TEXT PRIMARY KEY, message_id TEXT NOT NULL, prompt_hash TEXT NOT NULL,
    requested_at INTEGER NOT NULL, turn TEXT
  );
  `)
  if (!all('PRAGMA table_info(qoder_sessions)').some((column) => column.name === 'active_since')) {
    db.exec('ALTER TABLE qoder_sessions ADD COLUMN active_since INTEGER')
  }
  const qoderRuns = new Map()
  const qoderProjects = join(qoderHome, 'projects')
  const desktopMode = qoderUsesDesktop(config, platform)
  // A locked desktop can only be served by the headless CLI, so the configured mode decides how
  // much it may do unattended; unknown values stay on the safest one.
  const cliPermissionMode = ['default', 'accept_edits', 'bypass_permissions', 'dont_ask', 'auto'].includes(config.qoder?.permissionMode)
    ? config.qoder.permissionMode : 'default'
  const desktopDeadline = 2 * 60_000
  const terminalStatuses = new Set(['qoder_completed', 'qoder_failed', 'qoder_interrupted', 'qoder_unavailable',
    'qoder_resume_unavailable', 'qoder_stop_unavailable', 'qoder_stop_unconfirmed', 'qoder_stopped',
    'qoder_desktop_unavailable', 'qoder_desktop_unconfirmed'])
  const maxConcurrentRuns = 1
  const staleActiveMs = 30 * 60_000

  function makeUpdate(messageId) {
    return (status) => sql(`UPDATE replies SET status = ?,
      finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END WHERE message_id = ?`,
    status, terminalStatuses.has(status) ? 1 : 0, Date.now(), messageId)
  }

  function qoderSession(threadId) {
    return one('SELECT * FROM qoder_sessions WHERE thread_id = ?', threadId)
  }

  function storeQoderResult(session, key, result, parent, timestamp = Date.now()) {
    if (typeof result !== 'string' || !result.trim()) return
    publish({ turnId: 'qoder:' + idempotencyKey(key), threadId: session.thread_id, cwd: session.cwd,
      text: result, parent, timestamp })
  }

  function qoderTranscript(session) {
    try {
      const root = realpathSync(qoderProjects)
      const file = realpathSync(session.transcript)
      const path = relative(root, file).split(sep)
      // The CLI saves each session directly under its project directory.
      return path.length === 2 && path[0] !== '..' &&
        path[1] === session.session_id + '.jsonl' && statSync(file).isFile() ? file : null
    } catch {
      return null
    }
  }

  function readQoderHistory(session) {
    try {
      const file = qoderTranscript(session)
      if (!file) return null
      const fd = openSync(file, 'r')
      try {
        const size = fstatSync(fd).size
        const offset = Math.max(0, size - 512 * 1024)
        return readAt(fd, offset, size - offset).toString().split('\n').map(parse)
          .filter((entry) => entry && entry.sessionId === session.session_id && entry.entrypoint === 'cli')
      } finally {
        closeSync(fd)
      }
    } catch {
      return null
    }
  }

  // 从 readQoderHistory 的 CLI 记录里找某条 prompt 之后的最终回答文本。
  // 边界是"人话输入"而非"任何 user"：工具结果也是 type:'user'（toolUseResult != null /
  // content[0].type === 'tool_result'），按任何 user 停会在第一个工具结果处终止、误判无结果。
  function resultAfterPrompt(history, promptHash) {
    const promptOf = (entry) => {
      const text = typeof entry.humanInput?.text === 'string' ? entry.humanInput.text
        : Array.isArray(entry.message?.content)
          ? entry.message.content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
          : ''
      return hashQoderPrompt(text)
    }
    const isHumanInput = (entry) => promptOf(entry) !== hashQoderPrompt('')
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]?.type !== 'user' || !isHumanInput(history[i]) || promptOf(history[i]) !== promptHash) continue
      let result = ''
      for (let j = i + 1; j < history.length && !(history[j]?.type === 'user' && isHumanInput(history[j])); j++) {
        const entry = history[j]
        if (entry?.type !== 'assistant' || entry.isSidechain === true || entry.isSidechain === 'true') continue
        const blocks = Array.isArray(entry.message?.content) ? entry.message.content : []
        const text = blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text).join('\n').trim()
        if (text) result = text
      }
      return result || null
    }
    return null
  }

  async function reconcileAll() {
    const hanging = all(`SELECT * FROM replies WHERE thread_id LIKE 'qoder:%'
      AND status IN ('qoder_running', 'qoder_desktop_pending', 'qoder_desktop_running', 'received')`)
    for (const reply of hanging) {
      const update = makeUpdate(reply.message_id)
      if (reply.status === 'received') {
        // 入队前崩溃：CLI 模式重新排队由 tick 续跑；desktop 路径无队列语义，按中断收口。
        update(desktopMode ? 'qoder_interrupted' : 'queued')
        if (desktopMode) {
          await send('Qoder', '桥接曾重启，该轮结果未确认，请在原会话查看或重发。', reply.message_id, reply.message_id)
        }
        continue
      }
      if (one('SELECT 1 FROM notifications WHERE reply_to = ?', reply.message_id)) {
        update('qoder_completed')
        continue
      }
      const session = qoderSession(reply.thread_id)
      const history = session ? readQoderHistory(session) : null
      const result = reply.prompt_hash && history ? resultAfterPrompt(history, reply.prompt_hash) : null
      if (result) {
        storeQoderResult(session, session.thread_id + '/' + reply.message_id, result, reply.message_id)
        update('qoder_completed')
        continue
      }
      update('qoder_interrupted')
      await send(session ? title(session) : 'Qoder',
        '桥接曾重启，该轮结果未确认，请在原会话查看或重发。', reply.message_id, reply.message_id)
    }
  }

  function applyEvent(event, fallback) {
    const threadId = 'qoder:' + event.session_id
    const old = qoderSession(threadId)
    const started = event.kind === 'turn.started'
    const nativeTurn = event.turn_id ? 'native:' + event.turn_id : null
    const previousNative = typeof old?.turn === 'string' && old.turn.startsWith('native:')
    if (!started && nativeTurn && previousNative && nativeTurn !== old.turn) return true
    const turn = started ? nativeTurn ?? fallback : old?.turn ?? nativeTurn ?? fallback
    const transcript = event.transcript || old?.transcript || ''
    sql(`INSERT INTO qoder_sessions (thread_id, session_id, cwd, transcript, turn, active, active_since)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET cwd = excluded.cwd, transcript = excluded.transcript,
        turn = excluded.turn, active = excluded.active,
        active_since = CASE WHEN excluded.active = 1 THEN excluded.active_since ELSE qoder_sessions.active_since END`,
    threadId, event.session_id, event.cwd, transcript, turn, started ? 1 : 0, started ? event.received_at : null)
    const session = qoderSession(threadId)
    if (started && event.command) {
      setPushPreference(threadId, event.command === '关闭飞书推送', event.received_at, 'qoder:command:' + turn)
    }
    const delivery = desktopMode && one('SELECT * FROM qoder_desktop_deliveries WHERE thread_id = ?', threadId)
    if (delivery && started && !delivery.turn && delivery.prompt_hash === event.prompt_hash &&
        event.received_at >= delivery.requested_at && event.received_at < delivery.requested_at + desktopDeadline) {
      sql('UPDATE qoder_desktop_deliveries SET turn = ? WHERE thread_id = ?', String(turn), threadId)
      sql('UPDATE replies SET status = ?, turn_id = ? WHERE message_id = ?',
        'qoder_desktop_running', String(turn), delivery.message_id)
    }
    if (delivery?.turn === String(turn) && !started) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const reply = event.kind === 'turn.completed' && Boolean(event.result?.trim())
        if (event.result) {
          storeQoderResult(session, threadId + '/' + turn, event.result, delivery.message_id, event.received_at)
        }
        sql('UPDATE replies SET status = ? WHERE message_id = ?',
          reply ? 'qoder_completed' : 'qoder_failed', delivery.message_id)
        sql('DELETE FROM qoder_desktop_deliveries WHERE thread_id = ?', threadId)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return true
    }
    if (event.result && !one('SELECT 1 FROM desktop_push_commands WHERE turn_id = ?', 'qoder:command:' + turn)) {
      storeQoderResult(session, threadId + '/' + turn, event.result, null, event.received_at)
    }
    return true
  }

  function drainQoderInbox() {
    // Older versions wrote to this inbox. Keep draining it during upgrades.
    for (const event of all('SELECT * FROM qoder_inbox ORDER BY id LIMIT 100')) {
      applyEvent({ ...event, kind: event.event === 'UserPromptSubmit' ? 'turn.started' : event.event,
        received_at: event.arrived_at }, event.id)
      sql('DELETE FROM qoder_inbox WHERE id = ?', event.id)
    }
  }

  function onHook(event) {
    return applyEvent(event, 'hook:' + event.id)
  }

  async function submitDesktopReply(event, session, update, respond) {
    if (!qoderDesktop) {
      update('qoder_desktop_unavailable')
      await respond('Qoder 桌面续办助手尚未配置。原会话 ID：`' + session.session_id + '`')
      return
    }
    const now = Date.now()
    const threadId = session.thread_id
    const expired = one(`SELECT message_id FROM qoder_desktop_deliveries
      WHERE thread_id = ? AND turn IS NULL AND requested_at <= ?`, threadId, now - desktopDeadline)
    if (expired) {
      sql('UPDATE replies SET status = ? WHERE message_id = ?', 'qoder_desktop_unconfirmed', expired.message_id)
      sql('DELETE FROM qoder_desktop_deliveries WHERE thread_id = ?', threadId)
    }
    const prompt = event.content.trim()
    const inserted = sql(`INSERT OR IGNORE INTO qoder_desktop_deliveries
      (thread_id, message_id, prompt_hash, requested_at) VALUES (?, ?, ?, ?)`,
    threadId, event.message_id, hashQoderPrompt(prompt), now).changes
    if (!inserted) {
      update('qoder_busy')
      const prior = one('SELECT requested_at FROM qoder_desktop_deliveries WHERE thread_id = ?', threadId)
      const seconds = Math.max(1, Math.ceil((prior.requested_at + desktopDeadline - now) / 1000))
      await respond('上一条飞书回复尚未确认送达原 Qoder 会话。请在 ' + seconds + ' 秒后再试。')
      return
    }
    update('qoder_desktop_pending')
    let status = 'send_unconfirmed'
    try {
      status = await qoderDesktop.submit(session.session_id, prompt, session.cwd)
    } catch (error) {
      log('Qoder desktop app launch failed (' + (error.code ?? error.name) + ')')
    }
    if (status !== 'submitted') log('Qoder desktop helper: ' + (/^[a-z_]{1,40}$/.test(status) ? status : 'unknown_status'))
    const delivery = one('SELECT turn FROM qoder_desktop_deliveries WHERE message_id = ?', event.message_id)
    if (!delivery || delivery.turn || status === 'submitted') return
    // A locked desktop, an absent app or a session the virtualized sidebar never rendered cannot
    // be injected, but the headless CLI resumes the same session without any of that.
    const cliFallback = ['interactive_desktop_unavailable', 'desktop_unavailable', 'session_unavailable',
      'draft_unconfirmed']
    if (cliFallback.includes(status) && qoder?.spawn && readQoderHistory(session)?.length) {
      sql('DELETE FROM qoder_desktop_deliveries WHERE message_id = ?', event.message_id)
      log('Qoder desktop not injectable (' + status + '), resuming through the local CLI')
      const blocked = status === 'interactive_desktop_unavailable' ? '锁屏或不可交互'
        : status === 'desktop_unavailable' ? '未打开桌面端'
        : status === 'draft_unconfirmed' ? '无法把内容写进桌面输入框' : '未能在 Qoder 窗口中定位原会话'
      await respond('桌面端当前不可注入（' + blocked + '），已改用本机 Qoder CLI 续办这条回复。')
      await resumeViaCli(session, event, update, respond)
      return
    }
    const reasons = {
      accessibility_unavailable: 'Qoder 桌面助手需要 macOS 辅助功能授权。',
      interactive_desktop_unavailable: 'Windows 桌面处于锁屏或不可交互状态。请登录或解锁后重试。',
      desktop_busy: 'Windows 桌面正在投递另一条回复，请稍后重试。',
      desktop_in_use: 'Windows 桌面近期仍有输入，本次回复尚未发送。请在桌面空闲后再试。',
      unattended_focus_unavailable: '已核对原 Qoder 会话，但 Windows 未允许助手自动激活原窗口，本次回复尚未发送。',
      clipboard_unavailable: 'Windows 剪贴板当前不可用，原会话草稿已保留。',
      background_input_unavailable: '已核对原 Qoder 会话，但当前客户端未提供可用的后台输入控件。',
      desktop_unavailable: '请先打开并登录 Qoder 桌面端。',
      session_unavailable: '桌面端未找到可核对的原会话。请在 Qoder 打开原会话。',
      focus_unavailable: 'Qoder 原窗口尚未取得桌面焦点。请将原会话窗口切到前台后再试。',
      composer_unavailable: '已定位到 Qoder 原会话，当前输入框尚未准备好。请检查是否有弹窗或正在运行的任务。',
      draft_exists: '原会话已有草稿，请先处理草稿。',
      draft_unconfirmed: '未确认原会话草稿已经就绪，请检查桌面输入框。',
      invalid_request: '原会话 ID 或续办内容无法被桌面端识别。',
    }
    const reason = Object.hasOwn(reasons, status) ? reasons[status] : null
    if (reason) {
      sql('DELETE FROM qoder_desktop_deliveries WHERE message_id = ?', event.message_id)
      update('qoder_desktop_unavailable')
    }
    await respond((reason ?? '暂未确认 Qoder 桌面端已发送。请先查看原会话，再决定是否重试。') +
      '\n\n原会话 ID：`' + session.session_id + '`')
  }

  async function drainQueue() {
    if (desktopMode || qoderRuns.size >= maxConcurrentRuns) return
    const waiting = all(`SELECT * FROM replies WHERE status = 'queued' AND thread_id LIKE 'qoder:%' ORDER BY received_at LIMIT 10`)
    for (const reply of waiting) {
      if (qoderRuns.size >= maxConcurrentRuns) return
      const session = qoderSession(reply.thread_id)
      const update = makeUpdate(reply.message_id)
      if (!session) {
        update('qoder_unavailable')
        await send('Qoder', '无法核对原 Qoder 会话和项目目录。', reply.message_id, reply.message_id)
        continue
      }
      if (qoderRuns.has(session.thread_id)) continue
      if (session.active && Date.now() - (session.active_since ?? 0) < staleActiveMs) continue
      if (session.active) log('Qoder active flag stale (' + session.thread_id + '), draining queued reply')
      const respond = (text) => send(title(session), text, reply.message_id, reply.message_id)
      if (!readQoderHistory(session)?.length) {
        update('qoder_resume_unavailable')
        await respond('这个会话没有可由本机 Qoder CLI 核验的历史，暂不能从飞书续办。')
        continue
      }
      sql(`UPDATE replies SET status = 'qoder_running', started_at = ? WHERE message_id = ?`, Date.now(), reply.message_id)
      const event = { message_id: reply.message_id, content: reply.content, chat_id: reply.chat_id }
      // 后台执行：resumeViaCli 自己落终态并 publish，tick/事件流不被 CLI 阻塞。
      void resumeViaCli(session, event, update, respond).catch((error) => {
        log('Qoder queued reply failed (' + (error.code ?? error.name) + ')')
        update('qoder_failed')
      })
      return
    }
  }

  async function onQoderReply(event, session, update) {
    const timedUpdate = makeUpdate(event.message_id)
    const respond = (text) => send(title(session), text, event.message_id, event.message_id)
    const running = qoderRuns.get(session.thread_id)
    if (event.content.trim() === '停下') {
      const cancelled = sql(`UPDATE replies SET status = 'qoder_interrupted', finished_at = ?
        WHERE thread_id = ? AND status = 'queued'`, Date.now(), session.thread_id).changes
      if (!running) {
        timedUpdate(cancelled ? 'qoder_stopped' : 'qoder_stop_unavailable')
        await respond(cancelled ? '已取消 ' + cancelled + ' 条排队回复。'
          : session.active ? '该轮在原 Qoder 客户端运行，请在那里停止。' : '当前没有正在执行的飞书续办。')
        return
      }
      if (!interruptChild(running.child)) {
        timedUpdate('qoder_stop_unconfirmed')
        await respond('暂未确认 Qoder 已停止。')
        return
      }
      running.stopRequested = true
      const stopped = await Promise.race([running.finished, delay(7000, false, { ref: false })])
      timedUpdate(stopped ? 'qoder_stopped' : 'qoder_stop_unconfirmed')
      await respond((stopped ? '已停止当前 Qoder 续办。' : '这轮已经结束或暂未确认中止。') +
        (cancelled ? '另取消 ' + cancelled + ' 条排队回复。' : ''))
      return
    }
    if (desktopMode) {
      await submitDesktopReply(event, session, timedUpdate, respond)
      return
    }
    // CLI 模式统一排队，由 drainQueue 串行执行；不再以 busy 拒绝机主。
    sql(`UPDATE replies SET status = 'queued', prompt_hash = ?, channel = 'cli' WHERE message_id = ?`,
      hashQoderPrompt(event.content), event.message_id)
    const ahead = one(`SELECT COUNT(*) AS n FROM replies WHERE status = 'queued' AND message_id != ?`, event.message_id).n
    const blocked = running || session.active || ahead > 0 || qoderRuns.size >= maxConcurrentRuns
    await respond(blocked ? '已排队（第 ' + (ahead + 1) + ' 位），前轮结束后自动续办。' : '已收到，正在续办…')
    await drainQueue()
  }

  async function resumeViaCli(session, event, update, respond) {
    update('qoder_running')
    const child = qoder.spawn(['--resume', session.session_id, '--permission-mode', cliPermissionMode,
      '--output-format', 'json', '--print', '--', event.content.trim()], {
      cwd: session.cwd, env: { ...process.env, QODER_FEISHU_MANAGED: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let output = ''
    let oversized = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (oversized) return
      output += chunk
      if (Buffer.byteLength(output) > 8 * 1024 * 1024) {
        oversized = true
        output = ''
        child.kill('SIGINT')
      }
    })
    let finish
    const finished = new Promise((resolve) => { finish = resolve })
    const job = { child, finished, stopRequested: false }
    qoderRuns.set(session.thread_id, job)
    try {
      const code = await new Promise((resolve) => {
        child.once('error', () => resolve(1))
        child.once('close', resolve)
      })
      const result = parse(output.trim())
      const valid = result?.session_id === session.session_id && !result?.is_error && code === 0
      if (job.stopRequested && !valid) {
        update('qoder_interrupted')
        finish(true)
      } else if (!valid || typeof result.result !== 'string') {
        update('qoder_failed')
        const returnedId = typeof result?.session_id === 'string' && matches('qoder:' + result.session_id)
          ? result.session_id : null
        const reasons = []
        if (returnedId && returnedId !== session.session_id) {
          reasons.push('Qoder 返回的会话 ID 与目标不一致。')
        }
        if (Array.isArray(result?.errors) &&
            result.errors.some((error) => typeof error === 'string' && error.includes('FORBIDDEN'))) {
          reasons.push('Qoder 拒绝了模型请求（FORBIDDEN），请检查 Qoder CLI 登录状态和模型使用权益。')
        }
        if (!reasons.length) reasons.push('Qoder 续办未完成，请在原会话查看状态。')
        await respond([
          ...reasons,
          '原会话 ID：`' + session.session_id + '`',
          returnedId ? 'CLI 返回会话 ID：`' + returnedId + '`' : 'CLI 未返回有效的会话 ID。',
        ].join('\n\n'))
      } else {
        update('qoder_completed')
        storeQoderResult(session, session.thread_id + '/' + event.message_id, result.result, event.message_id)
      }
    } finally {
      finish(false)
      qoderRuns.delete(session.thread_id)
    }
  }

  async function shutdown() {
    for (const job of qoderRuns.values()) {
      job.stopRequested = true
      if (job.child.exitCode !== null) continue
      const finished = await Promise.race([job.finished, delay(5000, false, { ref: false })])
      if (finished) continue
      interruptChild(job.child)
      await Promise.race([job.finished, delay(2000, false, { ref: false })])
    }
  }
  async function onReply(event, target, update) {
    drainQoderInbox()
    const session = qoderSession(target.thread_id)
    if (!session || session.cwd !== target.cwd) {
      update('qoder_unavailable')
      await send(title(target), '无法核对原 Qoder 会话和项目目录。', event.message_id, event.message_id)
      return
    }
    await onQoderReply(event, session, update)
  }
  return { id: 'qoder', matches, parseReference, find: qoderSession, title, poll: drainQoderInbox, onHook, onReply, drainQueue, reconcileAll, shutdown }
}
