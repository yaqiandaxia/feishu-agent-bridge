import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { stateDirectory } from './runtime.mjs'
import { ingestHook } from './hook-inbox.mjs'

export function runHook(agent, state) {
  if (agent === 'qoder' && process.env.QODER_FEISHU_MANAGED === '1') return
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'))
    ingestHook(agent, input, join(state ? resolve(state) : stateDirectory(), 'bridge.sqlite'))
  } catch (error) {
    process.stderr.write('Feishu Agent Hook: ' + (error.code ?? error.name) + '\n')
    process.exitCode = 1
  }
}
