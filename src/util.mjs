import { createHash } from 'node:crypto'
import { readSync } from 'node:fs'
export const idempotencyKey = (id) => createHash('sha256').update(id).digest('hex').slice(0, 48)
export const isMessageId = (id) => typeof id === 'string' && /^om_[a-zA-Z0-9]+$/.test(id)
export const isChatId = (id) => typeof id === 'string' && /^oc_[a-zA-Z0-9]+$/.test(id)
export const isThreadId = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
export function readAt(fd, offset, count) {
  const buffer = Buffer.alloc(count)
  const length = readSync(fd, buffer, 0, count, offset)
  return buffer.subarray(0, length)
}

export function parse(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

