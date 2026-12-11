import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stateDirectory, loadConfig } from '../src/runtime.mjs'
import { installQoderHooks, qoderSettingsPath } from './install-qoder-hooks.mjs'

const migratingLegacy = process.argv.includes('--migrate')
const label = migratingLegacy ? 'com.yangqin.codex-feishu-bridge' : 'local.feishu-agent-bridge'
const domain = 'gui/' + userInfo().uid
const home = homedir()
const legacy = join(home, '.codex', 'feishu-bridge')
const launch = join(home, 'Library', 'LaunchAgents', label + '.plist')
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))

function atomic(path, data) {
  writeFileSync(path + '.next', data, { flag: 'wx', mode: 0o600 })
  renameSync(path + '.next', path)
}

const xml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
function plist(state) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    ${[process.execPath, cli, 'start', '--state', state].map((item) => '<string>' + xml(item) + '</string>').join('')}
  </array>
  <key>WorkingDirectory</key><string>${xml(state)}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml([dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'))}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(state, 'bridge.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(state, 'bridge.err'))}</string>
</dict>
</plist>
`
}

function launchctl(args, options = {}) {
  return execFileSync('/bin/launchctl', args, { encoding: 'utf8', ...options })
}

function registered() {
  try {
    launchctl(['print', domain + '/' + label], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function unload() {
  launchctl(['bootout', domain + '/' + label])
  for (let attempt = 0; attempt < 30 && registered(); attempt++) await delay(200)
  if (registered()) throw new Error('旧 LaunchAgent 尚未停止')
}

async function bootstrap() {
  for (let attempt = 0; attempt < 8; attempt++) {
    if (registered()) return
    try {
      launchctl(['bootstrap', domain, launch], { stdio: 'pipe' })
      return
    } catch (error) {
      if (attempt === 7) throw error
      await delay(500)
    }
  }
}

function activeLegacyWork() {
  const db = new DatabaseSync(join(legacy, 'bridge.sqlite'), { readOnly: true })
  try {
    return db.prepare("SELECT COUNT(*) AS count FROM replies WHERE status IN ('qoder_running', 'submitting')").get().count ||
      db.prepare('SELECT COUNT(*) AS count FROM qoder_sessions WHERE active = 1').get().count
  } finally {
    db.close()
  }
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('此安装器仅适用于 macOS')
  const args = process.argv.slice(2)
  const migrate = args.includes('--migrate')
  const stateArg = args.find((arg) => arg.startsWith('--state='))
  const state = stateArg ? resolve(stateArg.slice(8)) : stateDirectory()
  mkdirSync(state, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(launch), { recursive: true })
  const configPath = join(state, 'config.json')
  const dbPath = join(state, 'bridge.sqlite')
  let oldHook
  let hooksChanged = false
  let oldLaunch
  let oldStarted = false
  let newStarted = false
  let launchChanged = false

  if (migrate) {
    if (existsSync(configPath) || existsSync(dbPath)) throw new Error('目标已初始化，请使用独立的空数据目录')
    if (activeLegacyWork()) throw new Error('旧桥接仍有提交中的请求或 Qoder 任务，请等它结束再迁移')
    oldLaunch = readFileSync(launch)
    if (!oldLaunch.toString().includes(xml(join(legacy, 'bridge.mjs')))) {
      throw new Error('现有 LaunchAgent 入口与旧桥接不匹配')
    }
    const config = JSON.parse(readFileSync(join(legacy, 'config.json'), 'utf8'))
    atomic(configPath, JSON.stringify({ ...config, agents: ['codex', 'qoder'] }, null, 2) + '\n')
    const bundle = 'Codex Feishu Stop.app'
    if (existsSync(join(legacy, bundle))) {
      execFileSync('/usr/bin/ditto', [join(legacy, bundle), join(state, bundle)])
    }
  } else if (existsSync(launch) || existsSync(join(dirname(launch), 'com.yangqin.codex-feishu-bridge.plist'))) {
    throw new Error('已存在同名 LaunchAgent。旧版迁移请使用 --migrate')
  }

  const settings = qoderSettingsPath(state)
  if (existsSync(settings)) oldHook = readFileSync(settings)
  try {
    if (migrate) {
      oldStarted = true
      await unload()
      const oldDb = new DatabaseSync(join(legacy, 'bridge.sqlite'), { readOnly: true })
      try { await backup(oldDb, dbPath) } finally { oldDb.close() }
      chmodSync(dbPath, 0o600)
    }
    const offset = existsSync(join(state, 'bridge.log')) ? readFileSync(join(state, 'bridge.log')).length : 0
    atomic(launch, plist(state))
    launchChanged = true
    execFileSync('/usr/bin/plutil', ['-lint', launch])
    await bootstrap()
    newStarted = true
    let ready = false
    for (let i = 0; i < 50; i++) {
      await delay(400)
      if (existsSync(join(state, 'bridge.log')) &&
          readFileSync(join(state, 'bridge.log')).subarray(offset).includes('Feishu listener ready')) {
        ready = true
        break
      }
    }
    if (!ready) throw new Error('飞书长连接没有进入监听状态')
    if (migrate || args.includes('--qoder-hooks')) {
      installQoderHooks(state, { replaceLegacy: migrate })
      hooksChanged = true
    }
    console.log('飞书桥接已启动，数据目录 ' + state)
  } catch (error) {
    if (newStarted) {
      try { await unload() } catch {}
    }
    if (migrate && oldStarted) {
      if (hooksChanged && oldHook) atomic(settings, oldHook)
      if (launchChanged) atomic(launch, oldLaunch)
      await bootstrap()
    }
    throw error
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
