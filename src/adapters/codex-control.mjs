import { once } from 'node:events'

export async function interruptTurn(endpoint, threadId, turnId, options = {}) {
  const url = new URL(endpoint)
  if (!['ws:', 'wss:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password) {
    throw new Error('Codex App Server must use a local WebSocket')
  }
  const { Socket = WebSocket, timeout = 4000 } = options
  const ws = new Socket(url)
  const signal = AbortSignal.timeout(timeout)
  const pending = new Map()
  let id = 0
  const emitter = new EventTarget()
  ws.addEventListener('open', () => emitter.dispatchEvent(new Event('open')))
  for (const event of ['error', 'close']) {
    ws.addEventListener(event, () => {
      emitter.dispatchEvent(new Event('failed'))
      for (const entry of pending.values()) entry.reject(new Error('Codex App Server disconnected'))
    })
  }
  ws.addEventListener('message', ({ data }) => {
    try {
      const message = JSON.parse(data)
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error('Codex App Server rejected the request'))
      else entry.resolve(message.result)
    } catch {}
  })

  try {
    await Promise.race([once(emitter, 'open', { signal }), once(emitter, 'failed', { signal }).then(() => {
      throw new Error('Codex App Server unavailable')
    })])
    const request = (method, params) => new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject })
      ws.send(JSON.stringify({ method, id, params }))
    })
    const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    await Promise.race([(async () => {
      await request('initialize', { clientInfo: { name: 'feishu-agent-bridge', version: '1.0.0' } })
      ws.send(JSON.stringify({ method: 'initialized' }))
      const loaded = await request('thread/loaded/list', {})
      if (!loaded?.data?.includes(threadId)) throw new Error('Codex conversation is not loaded by this server')
      const state = await request('thread/read', { threadId, includeTurns: true })
      const turn = state?.thread?.turns?.find((item) => item.id === turnId)
      if (state?.thread?.id !== threadId || turn?.status !== 'inProgress') {
        throw new Error('Could not verify the running Codex turn')
      }
      await request('turn/interrupt', { threadId, turnId })
    })(), aborted])
  } finally {
    ws.close()
  }
}
