import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { createImageRenderer } from './images.mjs'
import { idempotencyKey, isChatId, isMessageId, parse } from './util.mjs'

export function createBridge({ config, runtime, store, factories, log = console.log }) {
  const { sql, one, all, db } = store
  const { lark } = runtime
  let listenerReady = false
  let stopping = false
  let updating = false
  let listener
  let timer
  let retry
  const prepareImages = createImageRenderer({ ...runtime, log })
  const adapters = factories.map((factory) => factory({ config, ...runtime, store, publish, setPushPreference, send, log }))

  function resolveAdapter(threadId) {
    const matches = adapters.filter((adapter) => adapter.matches(threadId))
    return matches.length === 1 ? matches[0] : null
  }

  function parsePushCommand(text) {
    const command = text.trim().match(/^(关闭推送|开启推送)(?:\s+(\S+))?$/)
    if (!command) return null
    const [, action, reference] = command
    const threadId = reference ? adapters.map((adapter) => adapter.parseReference(reference)).find(Boolean) : null
    if (reference && !threadId) return null
    return { mute: action === '关闭推送', threadId }
  }

  function findLocalThread(threadId) {
    return resolveAdapter(threadId)?.find(threadId) ?? null
  }

  function conversationTitle(notice) {
    return resolveAdapter(notice.thread_id)?.title(notice) ?? basename(notice.cwd)
  }

  function publish({ turnId, threadId, cwd, text, parent, timestamp = Date.now() }) {
    if (typeof text !== 'string' || !text.trim()) return
    const preference = pushPreference(threadId)
    const suppressed = preference?.muted || (preference && timestamp <= preference.suppress_through) ||
      one('SELECT 1 FROM desktop_push_commands WHERE turn_id = ?', turnId)
    sql(`INSERT OR IGNORE INTO notifications (turn_id, thread_id, cwd, result, reply_to, suppressed, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`, turnId, threadId, cwd, text, parent ?? null, suppressed ? 1 : 0, Date.now())
  }
  function isOwnerTextReply(event, owner) {
    return event.sender_id === owner && event.sender_type === 'user' &&
      event.chat_type === 'p2p' && event.message_type === 'text' &&
      isMessageId(event.message_id) && isChatId(event.chat_id) &&
      typeof event.content === 'string' && Boolean(event.content.trim())
  }

  function replyTarget(event, findNotice) {
    const parent = event.reply_to || event.root_id
    const direct = isMessageId(parent) ? findNotice(parent, event.chat_id) : null
    if (direct) return direct
    if (!/^omt_[a-zA-Z0-9]+$/.test(event.thread_id ?? '')) return null
    return discussionTarget(event.thread_id, event.chat_id, findNotice)
  }

  async function discussionTarget(discussion, chat, findNotice) {
    const { stdout } = await lark.run(['im', '+threads-messages-list', '--thread', discussion,
      '--as', 'bot', '--no-reactions', '--page-size', '1', '--order', 'asc'],
    { timeout: 10000, maxBuffer: 256 * 1024 })
    const data = JSON.parse(stdout).data
    const root = data?.messages?.[0]
    if (data?.thread_id !== discussion || root?.chat_id !== chat || !isMessageId(root?.message_id)) return null
    return findNotice(root.message_id, chat) ?? null
  }

  function findTarget(parent, chat) {
    return one(`SELECT thread_id, cwd FROM notifications WHERE message_id = ? AND chat_id = ?
      UNION ALL
      SELECT n.thread_id, n.cwd FROM notification_parts p JOIN notifications n ON n.turn_id = p.turn_id
        WHERE p.message_id = ? AND p.chat_id = ?
      UNION ALL
      SELECT r.thread_id, n.cwd FROM replies r JOIN notifications n ON n.thread_id = r.thread_id
        WHERE r.message_id = ? AND r.chat_id = ?
      LIMIT 1`, parent, chat, parent, chat, parent, chat)
  }

  function pushPreference(threadId) {
    return one('SELECT muted, suppress_through, changed_at FROM notification_preferences WHERE thread_id = ?', threadId)
  }

  function setPushPreference(threadId, mute, timestamp = Date.now(), desktopTurnId) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const newCommand = !desktopTurnId ||
        sql('INSERT OR IGNORE INTO desktop_push_commands (turn_id) VALUES (?)', desktopTurnId).changes
      const prior = pushPreference(threadId)
      if (newCommand && (!prior || timestamp >= prior.changed_at)) {
        const suppressThrough = !mute && prior?.muted ? timestamp : prior?.suppress_through ?? 0
        sql(`INSERT INTO notification_preferences (thread_id, muted, suppress_through, changed_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET muted = excluded.muted,
            suppress_through = excluded.suppress_through, changed_at = excluded.changed_at`,
        threadId, mute ? 1 : 0, suppressThrough, timestamp)
        if (mute) {
          sql('UPDATE notifications SET suppressed = 1 WHERE thread_id = ? AND message_id IS NULL', threadId)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function postBody(title, markdown) {
    return JSON.stringify({ zh_cn: { title, content: [[{ tag: 'md', text: markdown }]] } })
  }

  function messageParts(title, markdown) {
    const maxBytes = 26000
    const bytes = (text) => Buffer.byteLength(JSON.stringify({ content: postBody(title, text) }))
    if (bytes(markdown) <= maxBytes) return [markdown]

    const characters = Array.from(markdown)
    const parts = []
    for (let start = 0; start < characters.length;) {
      let low = start + 1
      let high = Math.min(characters.length, start + maxBytes)
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (bytes(characters.slice(start, mid).join('')) <= maxBytes) low = mid
        else high = mid - 1
      }
      const block = characters.slice(start, low).join('')
      const paragraph = block.lastIndexOf('\n\n') + 2
      const split = paragraph > block.length / 2 ? block.slice(0, paragraph) : block
      parts.push(split)
      start += Array.from(split).length
    }
    return parts
  }

  async function send(title, markdown, key, parent) {
    const destination = parent
      ? ['+messages-reply', '--message-id', parent, '--reply-in-thread']
      : ['+messages-send', '--user-id', config.owner]
    const { stdout } = await lark.run(['im', ...destination, '--as', 'bot',
      '--idempotency-key', idempotencyKey(key), '--msg-type', 'post',
      '--content', postBody(title, markdown)], { timeout: 20000, maxBuffer: 512 * 1024 })
    const data = JSON.parse(stdout).data
    if (!isMessageId(data?.message_id) || !isChatId(data?.chat_id)) {
      throw new Error('Feishu did not return a message and chat ID')
    }
    return data
  }

  function pushSuppressed(notice) {
    return Boolean(pushPreference(notice.thread_id)?.muted ||
      one('SELECT suppressed FROM notifications WHERE turn_id = ?', notice.turn_id)?.suppressed)
  }

  async function sendResult(notice) {
    if (pushSuppressed(notice)) return false
    const title = conversationTitle(notice)
    let markdown = notice.rendered_result
    if (markdown == null) {
      markdown = await prepareImages(notice)
      if (markdown !== notice.result) {
        sql('UPDATE notifications SET rendered_result = ? WHERE turn_id = ?', markdown, notice.turn_id)
      }
    }
    const blocks = messageParts(title, markdown)
    for (const [index, text] of blocks.entries()) {
      if (pushSuppressed(notice)) return false
      if (one('SELECT 1 FROM notification_parts WHERE turn_id = ? AND part = ?', notice.turn_id, index)) continue
      const key = index === 0 ? notice.turn_id : notice.turn_id + '/' + index
      const data = await send(title, text, key, notice.reply_to)
      sql('INSERT INTO notification_parts VALUES (?, ?, ?, ?)',
        notice.turn_id, index, data.message_id, data.chat_id)
    }
    const first = one('SELECT * FROM notification_parts WHERE turn_id = ? AND part = 0', notice.turn_id)
    sql('UPDATE notifications SET message_id = ?, chat_id = ?, sent_at = ? WHERE turn_id = ?',
      first.message_id, first.chat_id, Date.now(), notice.turn_id)
    return true
  }

  function drainHooks(adapter) {
    if (!adapter.onHook) return
    const now = Date.now()
    const events = all(`SELECT * FROM agent_hook_events
      WHERE agent = ? AND status IS NULL AND available_at <= ? ORDER BY id LIMIT 100`, adapter.id, now)
    for (const event of events) {
      let handled
      try {
        handled = adapter.onHook(event)
      } catch (error) {
        log(`hook processing failed (${adapter.id}/${event.kind}: ${error.code ?? error.name})`)
        handled = false
      }
      if (!handled && now - event.received_at < 5 * 60_000) {
        sql('UPDATE agent_hook_events SET available_at = ? WHERE id = ?', now + 2500, event.id)
        continue
      }
      sql(`UPDATE agent_hook_events SET status = ?, command = NULL, result = NULL, transcript = NULL,
        prompt_hash = NULL WHERE id = ?`,
        handled ? 'processed' : 'unconfirmed', event.id)
      if (!handled) log(`hook unconfirmed (${adapter.id}/${event.kind})`)
    }
  }

  async function tick() {
    if (updating || stopping) return
    updating = true
    try {
      for (const adapter of adapters) {
        adapter.poll?.()
        drainHooks(adapter)
        await adapter.drainQueue?.()
      }
      if (!listenerReady) return
      const waiting = all(`SELECT * FROM notifications WHERE message_id IS NULL AND suppressed = 0 AND retry_at <= ?
        ORDER BY rowid LIMIT 5`, Date.now())
      for (const notice of waiting) {
        try {
          if (await sendResult(notice)) log(`sent ${basename(notice.cwd)}`)
        } catch (error) {
          const delay = Math.min(10 * 60_000, 10_000 * 2 ** notice.attempts)
          sql('UPDATE notifications SET attempts = attempts + 1, retry_at = ? WHERE turn_id = ?',
            Date.now() + delay, notice.turn_id)
          let detail = ''
          try {
            const failure = JSON.parse(error.stdout || error.stderr)
            detail = ` ${failure.error?.subtype ?? failure.error?.code ?? ''}`
          } catch {}
          log(`send failed (${error.code ?? error.name})${detail}`)
        }
      }
    } finally {
      updating = false
    }
  }

  async function acknowledgeReply(messageId) {
    try {
      const { stdout } = await lark.run(['im', 'reactions', 'create', '--as', 'bot',
        '--message-id', messageId, '--data', '{"reaction_type":{"emoji_type":"OK"}}'],
      { timeout: 10000, maxBuffer: 64 * 1024 })
      if (JSON.parse(stdout).data?.reaction_type?.emoji_type !== 'OK') {
        throw new Error('Missing Feishu OK reaction receipt')
      }
      log('acknowledged Feishu reply with OK')
    } catch (error) {
      log(`Feishu OK reaction failed (${error.code ?? error.name})`)
    }
  }

  async function onPushCommand(event, command, target, update) {
    if (!target) {
      update('push_target_missing')
      const help = '请引用该会话的一条飞书消息，或在命令后附上本机 Agent 的会话链接或 ID。'
      await send('飞书推送设置', help, event.message_id, event.message_id)
      return
    }
    setPushPreference(target.thread_id, command.mute)
    update(command.mute ? 'push_muted' : 'push_enabled')
    const message = command.mute ? '已关闭这个会话的飞书结果推送。' : '已开启这个会话的飞书结果推送。'
    await send(conversationTitle(target), message, event.message_id, event.message_id)
  }

  async function onReply(event) {
    if (!isOwnerTextReply(event, config.owner)) return
    const command = parsePushCommand(event.content)
    const target = command?.threadId ? findLocalThread(command.threadId) : await replyTarget(event, findTarget)
    if (!target && !command) return

    const changed = sql(`INSERT OR IGNORE INTO replies (message_id, thread_id, status, chat_id, received_at, content)
      VALUES (?, ?, ?, ?, ?, ?)`, event.message_id, target?.thread_id ?? '', 'received', event.chat_id,
      Date.now(), event.content).changes
    if (!changed) return
    void acknowledgeReply(event.message_id)
    const update = (status) => sql('UPDATE replies SET status = ? WHERE message_id = ?', status, event.message_id)
    if (command) {
      await onPushCommand(event, command, target, update)
      return
    }
    const adapter = resolveAdapter(target.thread_id)
    if (!adapter) {
      update('adapter_unavailable')
      await send(conversationTitle(target), '这台电脑尚未启用该会话对应的 Agent。', event.message_id, event.message_id)
      return
    }
    drainHooks(adapter)
    await adapter.onReply(event, target, update)
  }

  function listen() {
    if (stopping) return
    const child = lark.spawn(['event', 'consume', 'im.message.receive_v1', '--as', 'bot'])
    listener = child
    createInterface({ input: child.stderr }).on('line', (line) => {
      if (line.startsWith('[event] ready ')) {
        listenerReady = true
        log('Feishu listener ready')
      }
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      const event = parse(line)
      if (event) void onReply(event).catch((error) => log(`reply failed (${error.code ?? error.name})`))
    })
    child.on('error', () => log('could not start Feishu listener'))
    child.on('close', (code) => {
      listenerReady = false
      log(`Feishu listener exited (${code})`)
      if (!stopping) retry = setTimeout(listen, 10_000)
    })
  }

  async function reconcileAll() {
    for (const adapter of adapters) await adapter.reconcileAll?.()
  }

  function start() {
    if (timer) throw new Error('Bridge already started')
    if (!config.owner?.startsWith('ou_')) throw new Error('Missing Feishu recipient')
    stopping = false
    const poll = () => void tick().catch((error) => log(`poll failed (${error.code ?? error.name})`))
    const boot = async () => {
      for (const adapter of adapters) {
        try {
          await adapter.reconcileAll?.()
        } catch (error) {
          log(`reconcile failed (${error.code ?? error.name})`)
        }
      }
      poll()
      listen()
      timer = setInterval(poll, 2500)
    }
    void boot().catch((error) => log(`start failed (${error.code ?? error.name})`))
  }

  // Stop-ScheduledTask 不会杀 lark-cli 子进程树，用 taskkill 强制整树退出。
  function killTree(child) {
    if (!child || child.exitCode !== null || child.pid == null) return Promise.resolve()
    if (process.platform === 'win32') {
      return new Promise((resolve) => {
        execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, () => resolve())
      })
    }
    child.kill('SIGTERM')
    return Promise.resolve()
  }

  async function stop() {
    stopping = true
    clearInterval(timer)
    clearTimeout(retry)
    timer = null
    listener?.stdin?.end()
    await killTree(listener)
    for (const adapter of adapters) await adapter.shutdown?.()
  }

  return { start, stop, onReply, tick, publish, sendResult, reconcileAll }
}
