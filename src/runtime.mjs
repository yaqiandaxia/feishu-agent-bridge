import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const windowsQoderHelper = fileURLToPath(new URL('../platform/windows/qoder-reply.ps1', import.meta.url))

export function stateDirectory(env = process.env, platform = process.platform, home = homedir()) {
  return resolve(env.FEISHU_BRIDGE_HOME || (platform === 'win32'
    ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'FeishuAgentBridge')
    : join(home, '.feishu-agent-bridge')))
}

export function loadConfig(state) {
  const value = JSON.parse(readFileSync(join(state, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
  if (typeof value.owner !== 'string' || !/^ou_[a-zA-Z0-9]+$/.test(value.owner)) {
    throw new Error('config.json 需要填写飞书本人的 open_id（owner）')
  }
  return { enableFrom: Date.now(), pilot: {}, ...value }
}

export function command(argv, platform = process.platform) {
  if (!Array.isArray(argv) || !argv.length || argv.some((value) => typeof value !== 'string' || !value)) {
    throw new Error('工具命令必须是非空参数数组')
  }
  const [file, ...prefix] = argv
  if (platform === 'win32' && /\.(?:bat|cmd|ps1)$/i.test(file)) {
    throw new Error('Windows 请配置 .exe，或者用 node.exe 和 JavaScript 入口组成命令')
  }
  const options = { windowsHide: true, shell: false }
  return {
    run: (args, overrides = {}) => exec(file, [...prefix, ...args], { ...options, ...overrides }),
    spawn: (args, overrides = {}) => spawn(file, [...prefix, ...args], { ...options, ...overrides }),
  }
}

function searchPath(names, env) {
  for (const dir of (env.PATH || env.Path || '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

function nativeLarkBinary(launcher, executable, windows) {
  try {
    const script = realpathSync(launcher)
    if (!script.endsWith(sep + join('@larksuite', 'cli', 'scripts', 'run.js'))) return null
    const binary = join(dirname(script), '..', 'bin', executable)
    // Let the Windows launcher recover interrupted updates.
    if (windows && existsSync(binary + '.old')) return null
    if (!statSync(binary).isFile()) return null
    accessSync(binary, constants.X_OK)
    return binary
  } catch {
    return null
  }
}

export function resolveLarkCommand(config, platform, env) {
  if (config.lark?.command != null) return config.lark.command
  const windows = platform === 'win32'
  const executable = windows ? 'lark-cli.exe' : 'lark-cli'
  if (windows) {
    const launcher = env.APPDATA && join(env.APPDATA, 'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js')
    if (launcher && existsSync(launcher)) {
      const binary = nativeLarkBinary(launcher, executable, windows)
      return binary ? [binary] : [process.execPath, launcher]
    }
    return [searchPath([executable], env) || executable]
  }
  const launcher = searchPath([executable], env) || '/opt/homebrew/bin/lark-cli'
  return [nativeLarkBinary(launcher, executable, windows) || launcher]
}

function qoderDesktopApplication(app) {
  return {
    async submit(sessionId, prompt) {
      const directory = await mkdtemp(join(tmpdir(), 'qoder-feishu-reply-'))
      const input = join(directory, 'input')
      const output = join(directory, 'output')
      try {
        await writeFile(input, prompt, { flag: 'wx', mode: 0o600 })
        await writeFile(output, '', { flag: 'wx', mode: 0o600 })
        let launchError
        try {
          await exec('/usr/bin/open', ['-n', '-a', app,
            '--stdin', input, '--stdout', output, '--args', '--submit', sessionId],
          { timeout: 5000, maxBuffer: 4096 })
        } catch (error) {
          launchError = error
        }
        // LaunchServices can report that a short-lived process has already exited.
        // The helper's own status takes priority over the launcher exit code.
        const deadline = Date.now() + (launchError ? 1500 : 15000)
        do {
          const receipt = await readFile(output, 'utf8')
          if (receipt.endsWith('\n')) return receipt.trim()
          await delay(100)
        } while (Date.now() < deadline)
        if (launchError) throw launchError
        return 'send_unconfirmed'
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  }
}

export function qoderUsesDesktop(config, platform) {
  if (config?.qoder?.replyMode === 'cli') return false
  return platform === 'win32' || config?.qoder?.replyMode === 'desktop'
}

function windowsQoderDesktop(env) {
  const systemRoot = env.SystemRoot || env.WINDIR
  if (!systemRoot || !isAbsolute(systemRoot)) return null
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (!existsSync(powershell) || !existsSync(windowsQoderHelper)) return null
  let busy = false
  return {
    async submit(sessionId, prompt, projectHint) {
      if (busy) return 'desktop_busy'
      busy = true
      try {
        return await new Promise((resolve, reject) => {
          // Windows may default to Restricted, which blocks -File scripts.
          const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
            '-File', windowsQoderHelper, '-Action', 'Submit', '-SessionId', sessionId,
            '-ProjectHint', projectHint || '']
          const child = execFile(powershell, args, { windowsHide: true, shell: false, timeout: 45000, maxBuffer: 4096 },
            (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
          child.stdin?.on('error', () => {})
          child.stdin?.end(prompt, 'utf8')
        })
      } finally {
        busy = false
      }
    },
  }
}

export function createRuntime(config, state, options = {}) {
  const { platform = process.platform, home = homedir(), env = process.env } = options
  const windows = platform === 'win32'
  const codexHome = resolve(config.codex?.home || env.CODEX_HOME || join(home, '.codex'))
  const qoderHome = resolve(config.qoder?.home || join(home, '.qoder'))
  const lark = resolveLarkCommand(config, platform, env)
  const appCodex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  const codex = config.codex?.command || [!windows && existsSync(appCodex) ? appCodex :
    searchPath(windows ? ['codex.exe'] : ['codex'], env) || (windows ? 'codex.exe' : 'codex')]
  const qoderNames = windows ? ['qodercli.exe', 'qoder.exe'] : ['qodercli', 'qoder']
  const installedQoder = join(home, '.local', 'bin', qoderNames[0])
  // Resolved even in desktop mode: the locked-screen fallback needs a headless CLI to resume.
  const qoder = command(config.qoder?.command || [existsSync(installedQoder) ? installedQoder :
    searchPath(qoderNames, env) || (windows ? 'qodercli.exe' : 'qoder')], platform)
  const desktopApp = config.qoder?.desktopApp
  const qoderDesktop = windows ? windowsQoderDesktop(env) :
    platform === 'darwin' && typeof desktopApp === 'string' && isAbsolute(desktopApp)
      ? qoderDesktopApplication(desktopApp) : null
  const bundledStop = join(state, 'Codex Feishu Stop.app', 'Contents', 'MacOS', 'stop-desktop')
  const desktopStop = config.codex?.stopCommand || (platform === 'darwin' && existsSync(bundledStop) ? [bundledStop] : null)
  return {
    platform, codexHome, qoderHome,
    lark: command(lark, platform), codex: command(codex, platform), qoder, qoderDesktop,
    desktopStop: desktopStop ? command(desktopStop, platform) : null,
  }
}

export function createStateDirectory(state) {
  mkdirSync(state, { recursive: true, mode: 0o700 })
}
