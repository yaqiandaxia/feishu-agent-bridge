#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createBridge } from './bridge.mjs'
import { createRuntime, createStateDirectory, loadConfig, qoderUsesDesktop, stateDirectory } from './runtime.mjs'
import { openStore } from './store.mjs'
import { builtins } from './adapters/index.mjs'

function lock(state) {
  // An OS-owned socket releases the single-instance lock even after a crash.
  const port = 49152 + (createHash('sha256').update(realpathSync(state)).digest().readUInt16BE() % 16384)
  const server = createServer((connection) => connection.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error('相同数据目录已有桥接实例，或本机锁定端口已被占用')))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server))
  })
}

async function main() {
  const [action = 'help', ...args] = process.argv.slice(2)
  const stateIndex = args.indexOf('--state')
  const explicitState = stateIndex < 0 ? null : args[stateIndex + 1]
  if (stateIndex >= 0 && !explicitState) throw new Error('--state 缺少数据目录')
  const state = explicitState ? resolve(explicitState) : stateDirectory()
  const configFile = join(state, 'config.json')
  if (!['init', 'doctor', 'start'].includes(action)) {
    console.log('用法  node src/cli.mjs init|doctor|start [--state <数据目录>]')
    return
  }
  if (action === 'init') {
    if (existsSync(configFile)) throw new Error('已有配置，请直接编辑 ' + configFile)
    const owner = args[args.indexOf('--owner') + 1]
    if (!args.includes('--owner') || !/^ou_[a-zA-Z0-9]+$/.test(owner ?? '')) {
      throw new Error('初始化时请用 --owner 指定本人的飞书 open_id')
    }
    createStateDirectory(state)
    const now = Date.now()
    writeFileSync(configFile, JSON.stringify({
      owner, enableFrom: now, desktopCommandsFrom: now, agents: ['codex', 'qoder'],
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log('已创建配置 ' + configFile)
    return
  }

  const config = loadConfig(state)
  const startup = config.agents ?? ['codex', 'qoder']
  if (!Array.isArray(startup) || !startup.length || startup.some((agent) => !builtins.has(agent)) ||
      new Set(startup).size !== startup.length) throw new Error('agents 配置无效')
  const runtime = createRuntime(config, state)
  if (action === 'doctor') {
    let failures = 0
    for (const name of ['lark', ...startup]) {
      if (name === 'qoder' && qoderUsesDesktop(config, runtime.platform)) {
        console.log('Qoder 桌面续办 ' + (runtime.qoderDesktop ? '已配置，需在原会话验证' : '待配置桌面助手'))
        if (runtime.platform === 'win32' && !runtime.qoderDesktop) failures++
        continue
      }
      try {
        const { stdout } = await runtime[name].run(['--version'], { timeout: 6000, maxBuffer: 4096 })
        console.log(name + ' ' + stdout.trim())
      } catch {
        failures++
        console.log(name + ' 无法启动，请检查配置中的 command')
      }
    }
    console.log('数据目录 ' + state)
    console.log('Codex 桌面中止 ' + (runtime.desktopStop || config.codex?.appServerUrl ? '已配置，运行时仍需验证' : '未配置'))
    process.exitCode = failures ? 1 : 0
    return
  }

  const singleton = await lock(state)
  let bridge
  try {
    const store = openStore(join(state, 'bridge.sqlite'))
    const logIndex = args.indexOf('--log')
    const logPath = logIndex >= 0 ? args[logIndex + 1] : null
    const log = (text) => {
      const line = new Date().toISOString() + ' ' + text
      if (logPath) appendFileSync(logPath, line + '\n', { mode: 0o600 })
      else console.log(line)
    }
    bridge = createBridge({ config, runtime, store, log, factories: startup.map((agent) => builtins.get(agent)) })
    bridge.start()
  } catch (error) {
    singleton.close()
    throw error
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      void bridge.stop().finally(() => {
        singleton.close()
        process.exit(0)
      })
    })
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
