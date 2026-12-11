import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hookNames } from '../src/hook-inbox.mjs'
import { loadConfig, stateDirectory } from '../src/runtime.mjs'

const hook = fileURLToPath(new URL('../src/hook.mjs', import.meta.url))
const oldQoderHook = fileURLToPath(new URL('../src/qoder-hook.mjs', import.meta.url))
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
const psQuote = (value) => "'" + value.replaceAll("'", "''") + "'"

export function hookSettingsPath(agent, state) {
  const config = loadConfig(state)
  if (agent === 'qoder') return join(config.qoder?.home || join(homedir(), '.qoder'), 'settings.json')
  return join(config.codex?.home || process.env.CODEX_HOME || join(homedir(), '.codex'), 'hooks.json')
}

export function installAgentHooks(agent, state, { replaceLegacy = false } = {}) {
  if (!Object.hasOwn(hookNames, agent)) throw new Error('未知的 Agent')
  const path = hookSettingsPath(agent, state)
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) : {}
  settings.hooks ??= {}
  const node = isAbsolute(process.argv0) && existsSync(process.argv0) ? process.argv0 : process.execPath
  const args = [hook, agent, state]
  const command = [node, ...args].map(shellQuote).join(' ')
  const commandWindows = '& ' + [node, ...args].map(psQuote).join(' ')
  const old = '/opt/homebrew/bin/node ' + "'" + join(homedir(), '.codex', 'feishu-bridge', 'qoder-hooks.mjs') + "'"
  const installed = (item) => item.command === command || item.commandWindows === commandWindows ||
    (item.args?.[0] === hook && item.args?.[1] === agent)
  const obsoleteQoder = (item) => item.args?.[0] === oldQoderHook ||
    item.command?.includes(oldQoderHook) || (replaceLegacy && item.command === old)

  for (const event of hookNames[agent]) {
    let groups = settings.hooks[event] ?? []
    if (agent === 'qoder') {
      groups = groups.flatMap((group) => {
        const handlers = group.hooks?.filter((item) => !obsoleteQoder(item))
        return handlers?.length ? [{ ...group, hooks: handlers }] : []
      })
    }
    if (!groups.some((group) => group.hooks?.some(installed))) {
      const handler = agent === 'codex'
        ? { type: 'command', command, commandWindows, timeout: 3 }
        : process.platform === 'win32' ? { type: 'command', command: node, args } : { type: 'command', command }
      groups.push({ hooks: [handler] })
    }
    settings.hooks[event] = groups
  }
  mkdirSync(dirname(path), { recursive: true })
  const next = path + '.feishu-agent-bridge.next'
  writeFileSync(next, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(next, path)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [agent, customState] = process.argv.slice(2)
    if (!agent) throw new Error('用法  node scripts/install-agent-hooks.mjs codex|qoder|all [数据目录]')
    const state = customState ? resolve(customState) : stateDirectory()
    const agents = agent === 'all' ? (loadConfig(state).agents ?? ['codex', 'qoder']) : [agent]
    for (const name of agents) {
      installAgentHooks(name, state)
      console.log('已写入 ' + name + ' Hooks')
    }
    if (agents.includes('codex')) console.log('请在 Codex CLI 输入 /hooks，查看并信任新增的 Hook。')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
