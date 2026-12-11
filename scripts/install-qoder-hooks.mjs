import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stateDirectory } from '../src/runtime.mjs'
import { installAgentHooks, hookSettingsPath } from './install-agent-hooks.mjs'

export const qoderSettingsPath = (state) => hookSettingsPath('qoder', state)
export const installQoderHooks = (state, options) => installAgentHooks('qoder', state, options)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const state = process.argv[2] ? resolve(process.argv[2]) : stateDirectory()
    installQoderHooks(state)
    console.log('已安装 Qoder Hooks。已打开的 Qoder 窗口请重启后再测试。')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
