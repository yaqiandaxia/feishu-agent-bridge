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
    transcript TEXT NOT NULL, turn INTEGER NOT NULL, active INTEGER NOT NULL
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
  const qoderRuns = new Map()
  const qoderProjects = join(qoderHome, 'projects')
  const desktopMode = qoderUsesDesktop(config, platform)
  const desktopDeadline = 2 * 60_000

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

  function applyEvent(event, fallback) {
    const threadId = 'qoder:' + event.session_id
    const old = qoderSession(threadId)
    const started = event.kind === 'turn.started'
    const nativeTurn = event.turn_id ? 'native:' + event.turn_id : null
    const previousNative = typeof old?.turn === 'string' && old.turn.startsWith('native:')
    if (!started && nativeTurn && previousNative && nativeTurn !== old.turn) return true
    const turn = started ? nativeTurn ?? fallback : old?.turn ?? nativeTurn ?? fallback
    const transcript = event.transcript || old?.transcript || ''
    sql(`INSERT INTO qoder_sessions (thread_id, session_id, cwd, transcript, turn, active)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET cwd = excluded.cwd, transcript = excluded.transcript,
        turn = excluded.turn, active = excluded.active`,
    threadId, event.session_id, event.cwd, transcript, turn, started ? 1 : 0)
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
      status = await qoderDesktop.submit(session.session_id, prompt)
    } catch (error) {
      log('Qoder desktop app launch failed (' + (error.code ?? error.name) + ')')
    }
    if (status !== 'submitted') log('Qoder desktop helper: ' + (/^[a-z_]{1,40}$/.test(status) ? status : 'unknown_status'))
    const delivery = one('SELECT turn FROM qoder_desktop_deliveries WHERE message_id = ?', event.message_id)
    if (!delivery || delivery.turn || status === 'submitted') return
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

  async function onQoderReply(event, session, update) {
    const respond = (text) => send(title(session), text, event.message_id, event.message_id)
    const running = qoderRuns.get(session.thread_id)
    if (event.content.trim() === '停下') {
      if (!running) {
        update('qoder_stop_unavailable')
        await respond(session.active ? '该轮在原 Qoder 客户端运行，请在那里停止。' : '当前没有正在执行的飞书续办。')
        return
      }
      if (!interruptChild(running.child)) {
        update('qoder_stop_unconfirmed')
        await respond('暂未确认 Qoder 已停止。')
        return
      }
      running.stopRequested = true
      const stopped = await Promise.race([running.finished, delay(7000, false, { ref: false })])
      update(stopped ? 'qoder_stopped' : 'qoder_stop_unconfirmed')
      await respond(stopped ? '已停止当前 Qoder 续办。' : '这轮已经结束或暂未确认中止。')
      return
    }
    if (session.active || running) {
      update('qoder_busy')
      await respond('这个 Qoder 会话正在运行。请等这一轮结束后，再发下一条指令。')
      return
    }
    if (desktopMode) {
      await submitDesktopReply(event, session, update, respond)
      return
    }
    if (!readQoderHistory(session)?.length) {
      update('qoder_resume_unavailable')
      await respond('这个会话没有可由本机 Qoder CLI 核验的历史，暂不能从飞书续办。')
      return
    }
    update('qoder_running')
    const child = qoder.spawn(['--resume', session.session_id, '--permission-mode', 'default',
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
        interruptChild(child)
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
  return { id: 'qoder', matches, parseReference, find: qoderSession, title, poll: drainQoderInbox, onHook, onReply }
}
