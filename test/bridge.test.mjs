import { EventEmitter } from 'node:events'
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createBridge } from '../src/bridge.mjs'
import { openStore } from '../src/store.mjs'
import { builtins } from '../src/adapters/index.mjs'
import { command, createRuntime, resolveLarkCommand } from '../src/runtime.mjs'
import { interruptTurn } from '../src/adapters/codex-control.mjs'
import { hookNormalizers, recordHook } from '../src/hook-inbox.mjs'
import { installAgentHooks } from '../scripts/install-agent-hooks.mjs'

const codexId = '01a258d1-087b-77e1-b379-2ac6d01c42cd'
const turnId = '01a258d1-0985-7ea2-9a6a-4bff165b3cf2'
const qoderId = '28431e27-f6ff-4aaf-9a1e-b8093faea07e'
const chat = 'oc_test'
const owner = 'ou_test'

function fixture(platform = 'darwin', qoderResult = { session_id: qoderId, result: 'Q 后续结果' }, desktop) {
  const root = mkdtempSync(join(tmpdir(), 'feishu-agent-bridge-test-'))
  const store = openStore(join(root, 'bridge.sqlite'))
  const codexHome = join(root, 'codex')
  const qoderHome = join(root, 'qoder')
  const sessions = join(codexHome, 'sessions', '2026', '12', '11')
  const transcript = join(qoderHome, 'projects', '-project', qoderId + '.jsonl')
  mkdirSync(sessions, { recursive: true })
  mkdirSync(join(qoderHome, 'projects', '-project'), { recursive: true })
  const journal = join(sessions, 'rollout-2026-12-11T15-49-00-' + codexId + '.jsonl')
  const now = new Date().toISOString()
  const cwd = join(root, 'project-a')
  const qcwd = join(root, 'project-b')
  mkdirSync(cwd)
  mkdirSync(qcwd)
  writeFileSync(journal, [
    {type:'session_meta',payload:{id:codexId,cwd,originator:'Codex Desktop',source:'vscode'}},
    {type:'event_msg',timestamp:now,payload:{type:'task_complete',turn_id:turnId,completed_at:Date.parse(now)/1000,
      last_agent_message:'C 初始结果'}},
  ].map(JSON.stringify).join('\n')+'\n')
  writeFileSync(transcript,JSON.stringify({sessionId:qoderId,entrypoint:'cli'})+'\n')
  const calls = {lark:[], codex:[], qoder:[]}
  const runtime = {
    platform, codexHome, qoderHome, desktopStop: null, qoderDesktop: desktop?.command,
    lark: { run: async (args) => {
      calls.lark.push(args)
      if (args.includes('reactions')) return {stdout:'{"data":{"reaction_type":{"emoji_type":"OK"}}}'}
      if (args.includes('+threads-messages-list')) {
        return {stdout:JSON.stringify({data:{thread_id:args[args.indexOf('--thread')+1],messages:[{chat_id:chat,message_id:'om_qroot'}]}})}
      }
      return {stdout:JSON.stringify({data:{message_id:'om_sent'+calls.lark.length,chat_id:chat}})}
    }},
    codex: { run: async (args) => {
      calls.codex.push(args)
      return {stdout:'Queued message '+turnId+' for thread '+codexId+'.'}
    }},
    qoder: { spawn: (args, options) => {
      calls.qoder.push({args, options})
      const child = new EventEmitter()
      child.stdout = new PassThrough()
      child.exitCode = null
      child.kill = (signal) => {
        calls.qoder.at(-1).signal = signal
        child.exitCode = 1
        queueMicrotask(() => child.emit('close', 1))
        return true
      }
      if (!desktop?.hang) queueMicrotask(() => {
        child.stdout.end(JSON.stringify(qoderResult))
        child.exitCode = 0
        child.emit('close',0)
      })
      return child
    }},
  }
  const bridge = createBridge({
    config:{owner,enableFrom:0,desktopCommandsFrom:0,pilot:{},pilotOnly:false,
      qoder:desktop&&{replyMode:desktop.mode??'desktop'}},
    runtime,store,factories:[...builtins.values()],log:()=>{},
  })
  const enqueue = (event,result=null,control=null) => store.sql(
    'INSERT INTO qoder_inbox (session_id,cwd,transcript,event,result,command,arrived_at) VALUES (?,?,?,?,?,?,?)',
    qoderId,qcwd,transcript,event,result,control,Date.now())
  const event = (id,content,parent) => ({
    message_id:id, sender_id:owner, sender_type:'user', chat_type:'p2p', chat_id:chat, message_type:'text', content, reply_to:parent,
  })
  return { bridge, store, enqueue, calls, event, journal, cwd, qcwd, transcript, root }
}

test('同一个飞书机器人按原消息区分 Codex、Qoder，接收去重，结果回原详情', async () => {
  const { bridge, store, enqueue, calls, event } = fixture()
  enqueue('UserPromptSubmit')
  enqueue('Stop','Q 首次回复')
  enqueue('Stop','Q 首次回复')
  await bridge.tick()
  store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?','om_croot',chat,codexId)
  store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?','om_qroot',chat,'qoder:'+qoderId)
  assert.equal(store.one('SELECT COUNT(*) AS n FROM notifications').n,2)
  const q = {...event('om_u1','后续',undefined), thread_id:'omt_qdiscussion'}
  await Promise.all([bridge.onReply(q),bridge.onReply(q)])
  assert.equal(calls.qoder.length,1)
  assert.equal(calls.qoder[0].args[1],qoderId)
  assert.equal(calls.qoder[0].options.env.QODER_FEISHU_MANAGED,'1')
  assert.equal(calls.codex.length,0)
  const result = store.one('SELECT * FROM notifications WHERE reply_to=?','om_u1')
  assert.equal(result.thread_id,'qoder:'+qoderId)
  assert.ok(await bridge.sendResult(result))
  assert.ok(calls.lark.at(-1).includes('--reply-in-thread'))
  assert.ok(calls.lark.at(-1).includes('om_u1'))
  await bridge.onReply(event('om_u2','继续','om_croot'))
  assert.equal(calls.codex[0][2],codexId)
  await bridge.onReply({...event('om_bad','停下','om_croot'),sender_id:'ou_other'})
  assert.equal(store.one('SELECT status FROM replies WHERE message_id=?','om_bad'),undefined)
  store.db.close()
})

test('按会话静默独立，保留旧通知路由', async () => {
  const { bridge, store, enqueue, event } = fixture()
  enqueue('UserPromptSubmit')
  enqueue('Stop','Q 首次回复')
  await bridge.tick()
  store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?','om_croot',chat,codexId)
  await bridge.onReply(event('om_off','关闭推送','om_croot'))
  bridge.publish({turnId:'work-c',threadId:codexId,cwd:'C',text:'C 静默'})
  bridge.publish({turnId:'work-q',threadId:'qoder:'+qoderId,cwd:'Q',text:'Q 可见'})
  assert.equal(store.one("SELECT suppressed FROM notifications WHERE turn_id='work-c'").suppressed,1)
  assert.equal(store.one("SELECT suppressed FROM notifications WHERE turn_id='work-q'").suppressed,0)
  await bridge.onReply(event('om_on','开启推送','om_croot'))
  assert.equal(store.one("SELECT suppressed FROM notifications WHERE turn_id='work-c'").suppressed,1)
  store.db.close()
})

test('Qoder 续办失败回帖列出目标和 CLI 返回的会话 ID', async (t) => {
  const otherSessionId = 'c550abb4-9952-4833-a395-64519c048dbe'
  const cases = [
    {
      name: '原会话模型请求被拒绝',
      result: { session_id: qoderId, is_error: true, errors: ['FORBIDDEN'] },
      expected: ['FORBIDDEN', 'CLI 返回会话 ID：`' + qoderId + '`'],
    },
    {
      name: '返回其他会话',
      result: { session_id: otherSessionId, result: '这个结果来自其他会话' },
      expected: ['会话 ID 与目标不一致', 'CLI 返回会话 ID：`' + otherSessionId + '`'],
    },
    {
      name: '失败结果缺少有效 ID',
      result: { session_id: 'invalid id', is_error: true, errors: 'unexpected error format' },
      expected: ['CLI 未返回有效的会话 ID'],
    },
  ]
  for (const { name, result, expected } of cases) {
    await t.test(name, async () => {
      const { bridge, store, enqueue, calls, event } = fixture('darwin', result)
      try {
        enqueue('UserPromptSubmit')
        enqueue('Stop', 'Q 首次回复')
        await bridge.tick()
        store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?', 'om_qroot', chat, 'qoder:' + qoderId)
        await bridge.onReply(event('om_qreply', '续办测试', 'om_qroot'))
        const reply = calls.lark.find((args) => args.includes('+messages-reply'))
        assert.equal(reply[reply.indexOf('--message-id') + 1], 'om_qreply')
        const body = JSON.parse(reply[reply.indexOf('--content') + 1]).zh_cn.content[0][0].text
        assert.ok(body.includes('原会话 ID：`' + qoderId + '`'), body)
        for (const text of expected) assert.ok(body.includes(text), body)
        assert.equal(store.one('SELECT status FROM replies WHERE message_id=?', 'om_qreply').status, 'qoder_failed')
        assert.equal(store.one('SELECT COUNT(*) AS n FROM notifications WHERE reply_to=?','om_qreply').n, 0)
      } finally {
        store.db.close()
      }
    })
  }
})

test('Windows 桌面续办按原会话的 Hook 绑定飞书回复', async () => {
  const submitted = []
  const command = { async submit(sessionId, prompt) {
    submitted.push({ sessionId, prompt })
    return 'submitted'
  } }
  const { bridge, store, enqueue, calls, event, qcwd, transcript } = fixture('win32', undefined, { command, mode:'desktop' })
  const hook = (input) => recordHook(store.db, 'qoder', hookNormalizers.get('qoder')({
    session_id:qoderId, cwd:qcwd, transcript_path:transcript, ...input,
  }))
  try {
    enqueue('UserPromptSubmit')
    enqueue('Stop', '桌面首条回复')
    await bridge.tick()
    store.sql('UPDATE notifications SET message_id=?,chat_id=? WHERE thread_id=?', 'om_qroot', chat, 'qoder:'+qoderId)
    await bridge.onReply(event('om_qdesktop', '原会话继续', 'om_qroot'))
    assert.deepEqual(submitted, [{ sessionId:qoderId, prompt:'原会话继续' }])
    assert.equal(calls.qoder.length, 0)
    assert.equal(store.one('SELECT status FROM replies WHERE message_id=?','om_qdesktop').status, 'qoder_desktop_pending')
    hook({ hook_event_name:'UserPromptSubmit', prompt:'另一个桌面操作' })
    hook({ hook_event_name:'Stop', last_assistant_message:'普通的桌面结果' })
    await bridge.tick()
    assert.equal(store.one('SELECT COUNT(*) AS n FROM notifications WHERE reply_to=?','om_qdesktop').n, 0)
    hook({ hook_event_name:'UserPromptSubmit', prompt:'原会话继续' })
    hook({ hook_event_name:'Stop', last_assistant_message:'原会话的续办结果' })
    await bridge.tick()
    const result = store.one('SELECT * FROM notifications WHERE reply_to=?','om_qdesktop')
    assert.equal(result.thread_id, 'qoder:'+qoderId)
    assert.equal(result.result, '原会话的续办结果')
    assert.ok(await bridge.sendResult(result))
    assert.equal(store.one('SELECT status FROM replies WHERE message_id=?','om_qdesktop').status, 'qoder_completed')
    assert.equal(store.one('SELECT COUNT(*) AS n FROM qoder_desktop_deliveries').n, 0)
  } finally {
    store.db.close()
  }
})

test('Windows 桌面助手不可用时拒绝续办，没有回退到 CLI', async () => {
  const { bridge, store, enqueue, calls, event } = fixture('win32', undefined, { mode:'desktop' })
  try {
    enqueue('Stop', '桌面首条回复')
    await bridge.tick()
    store.sql('UPDATE notifications SET message_id=?,chat_id=? WHERE thread_id=?', 'om_qroot', chat, 'qoder:'+qoderId)
    await bridge.onReply(event('om_nohelper', '测试', 'om_qroot'))
    assert.equal(calls.qoder.length, 0)
    assert.equal(store.one('SELECT status FROM replies WHERE message_id=?','om_nohelper').status, 'qoder_desktop_unavailable')
  } finally {
    store.db.close()
  }
})

test('Windows CLI 模式续办原会话，并中止桥接启动的进程', async () => {
  const submitted = []
  const command = { async submit(sessionId, prompt) {
    submitted.push({ sessionId, prompt })
    return 'submitted'
  } }
  const { bridge, store, enqueue, calls, event } = fixture('win32', undefined, { command, mode:'cli', hang:true })
  try {
    enqueue('UserPromptSubmit')
    enqueue('Stop', 'CLI 首条回复')
    await bridge.tick()
    store.sql('UPDATE notifications SET message_id=?,chat_id=? WHERE thread_id=?', 'om_qroot', chat, 'qoder:'+qoderId)
    const pending = bridge.onReply(event('om_qcli', '原会话继续', 'om_qroot'))
    for (let attempt = 0; calls.qoder.length === 0 && attempt < 20; attempt++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(calls.qoder.length, 1)
    assert.equal(calls.qoder[0].args[0], '--resume')
    assert.equal(calls.qoder[0].args[1], qoderId)
    assert.equal(calls.qoder[0].options.env.QODER_FEISHU_MANAGED, '1')
    assert.deepEqual(submitted, [])
    await bridge.onReply(event('om_qstop', '停下', 'om_qroot'))
    await pending
    assert.equal(calls.qoder[0].signal, 'SIGINT')
    assert.equal(store.one('SELECT status FROM replies WHERE message_id=?','om_qstop').status, 'qoder_stopped')
    const reply = calls.lark.find((args) => args.includes('+messages-reply') && args.includes('om_qstop'))
    const body = JSON.parse(reply[reply.indexOf('--content') + 1]).zh_cn.content[0][0].text
    assert.match(body, /已停止当前 Qoder 续办/)
  } finally {
    store.db.close()
  }
})

test('Windows 工具不接受交给 shell 解释的脚本入口', () => {
  assert.throws(() => command(['codex.cmd'], 'win32'), /\.exe/)
  assert.doesNotThrow(() => command(['C:\\Program Files\\nodejs\\node.exe','C:\\tools\\run.js'],'win32'))
})

test('Windows 桌面助手使用 PowerShell 传入原会话 ID，串行处理私有输入', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-windows-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'System32', 'WindowsPowerShell', 'v1.0')
  mkdirSync(dir, { recursive: true })
  const prompt = '保留引号与换行：“确认”\n$(保持原文)'
  writeFileSync(join(dir, 'powershell.exe'), [
    '#!/usr/bin/env node',
    'const assert = require("node:assert/strict")',
    'const {readFileSync} = require("node:fs")',
    'const [logo, profile, interactive, apartment, policy, policyValue, file, helper, action, mode, session, id] = process.argv.slice(2)',
    'assert.deepEqual([logo,profile,interactive,apartment,policy,policyValue,file,action,mode,session,id],',
    '  ["-NoLogo","-NoProfile","-NonInteractive","-STA","-ExecutionPolicy","Bypass","-File","-Action","Submit","-SessionId",' + JSON.stringify(qoderId) + '])',
    'assert.ok(helper.endsWith("/platform/windows/qoder-reply.ps1"))',
    'assert.equal(readFileSync(0,"utf8"), ' + JSON.stringify(prompt) + ')',
    'console.log("submitted")',
  ].join('\n'), { mode: 0o755 })
  const runtime = createRuntime({ qoder: { replyMode: 'desktop', command: ['legacy.cmd'] } }, root, {
    platform: 'win32', env: { SystemRoot: root }, home: root,
  })
  assert.equal(runtime.qoder, null)
  const first = runtime.qoderDesktop.submit(qoderId, prompt)
  assert.equal(await runtime.qoderDesktop.submit(qoderId, 'second'), 'desktop_busy')
  assert.equal(await first, 'submitted')
})

test('macOS 使用 npm 包中的可执行文件，必要时沿用启动器', { skip: process.platform === 'win32' }, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'feishu-cli-macos-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = join(root, 'node_modules', '@larksuite', 'cli')
  mkdirSync(join(pkg, 'scripts'), { recursive: true })
  mkdirSync(join(pkg, 'bin'))
  const script = join(pkg, 'scripts', 'run.js')
  const launcher = join(root, 'lark-cli')
  const binary = join(pkg, 'bin', 'lark-cli')
  writeFileSync(script, '')
  symlinkSync(script, launcher)
  const env = { PATH: root }
  assert.deepEqual(resolveLarkCommand({}, 'darwin', env), [launcher])
  writeFileSync(binary, '', { mode: 0o644 })
  assert.deepEqual(resolveLarkCommand({}, 'darwin', env), [launcher])
  rmSync(binary)
  writeFileSync(binary, '', { mode: 0o755 })
  assert.deepEqual(resolveLarkCommand({}, 'darwin', env), [binary])
  const custom = [process.execPath, script]
  assert.deepEqual(resolveLarkCommand({ lark: { command: custom } }, 'darwin', env), custom)
  rmSync(launcher)
  writeFileSync(launcher, '', { mode: 0o755 })
  assert.deepEqual(resolveLarkCommand({}, 'darwin', env), [launcher])
})

test('Windows CLI 模式运行 qodercli.exe，桌面模式不启动 CLI', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qoder-cli-windows-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'qodercli.exe'), '#!/usr/bin/env node\nconsole.log("qodercli 1.2.3")\n', { mode: 0o755 })
  const runtime = createRuntime({ qoder: { replyMode: 'cli' } }, root, {
    platform: 'win32', env: { PATH: '', SystemRoot: root }, home: root,
  })
  const version = await runtime.qoder.run(['--version'], { timeout: 6000, maxBuffer: 4096 })
  assert.match(version.stdout, /qodercli 1\.2\.3/)
  assert.throws(() => createRuntime({ qoder: { replyMode: 'cli', command: ['qoder.cmd'] } }, root, {
    platform: 'win32', env: { SystemRoot: root }, home: root,
  }), /\.exe/)
  const desktop = createRuntime({}, root, { platform: 'win32', env: { SystemRoot: root }, home: root })
  assert.equal(desktop.qoder, null)
})

test('Windows 优先使用 npm 包内的原生程序，保留启动器的更新恢复', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'feishu-cli-windows-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = join(root, 'npm', 'node_modules', '@larksuite', 'cli')
  mkdirSync(join(pkg, 'scripts'), { recursive: true })
  mkdirSync(join(pkg, 'bin'))
  const launcher = join(pkg, 'scripts', 'run.js')
  const binary = join(pkg, 'bin', 'lark-cli.exe')
  const pathBinary = join(root, 'lark-cli.exe')
  const env = { APPDATA: root, Path: root }
  writeFileSync(pathBinary, '', { mode: 0o755 })
  assert.deepEqual(resolveLarkCommand({}, 'win32', env), [pathBinary])
  writeFileSync(launcher, '')
  assert.deepEqual(resolveLarkCommand({}, 'win32', env), [process.execPath, launcher])
  writeFileSync(binary, '', { mode: 0o755 })
  assert.deepEqual(resolveLarkCommand({}, 'win32', env), [binary])
  writeFileSync(binary + '.old', '')
  assert.deepEqual(resolveLarkCommand({}, 'win32', env), [process.execPath, launcher])
})

test('Codex App Server 中止绑定已加载的原会话和正在执行的轮次', async () => {
  const observed = []
  let expected = true
  class MockSocket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))) }
    send(raw) {
      const message = JSON.parse(raw)
      observed.push(message)
      if (message.id == null) return
      const result = message.method === 'thread/loaded/list' ? {data:[codexId]}
        : message.method === 'thread/read' ? {thread:{id:codexId,turns:[{id:turnId,status:expected?'inProgress':'completed'}]}} : {}
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id:message.id,result})})))
    }
    close() {}
  }
  await interruptTurn('ws://127.0.0.1:8545',codexId,turnId,{Socket:MockSocket})
  assert.deepEqual(observed.at(-1).params,{threadId:codexId,turnId})
  assert.equal(observed.at(-1).method,'turn/interrupt')
  expected=false
  await assert.rejects(interruptTurn('ws://127.0.0.1:8545',codexId,turnId,{Socket:MockSocket}), /verify/)
  assert.equal(observed.filter((item)=>item.method==='turn/interrupt').length,1)
})

test('统一入口隔离两个 Agent，Codex 的 Hook 与日志只入队一份结果', async () => {
  const { bridge, store, event, calls, journal, cwd, qcwd, transcript } = fixture()
  const codexStop = {hook_event_name:'Stop',session_id:codexId,turn_id:turnId,cwd,transcript_path:journal,
    last_assistant_message:'Hook 的正文不能抢在日志之前'}
  const insert = (agent, data) => recordHook(store.db, agent, hookNormalizers.get(agent)(data)).changes
  assert.equal(insert('codex',codexStop),1)
  assert.equal(insert('codex',codexStop),0)
  const qoder = {session_id:qoderId,cwd:qcwd,transcript_path:transcript,turn_id:turnId}
  assert.equal(insert('qoder',{...qoder,hook_event_name:'UserPromptSubmit',prompt:'联调'}),1)
  assert.equal(insert('qoder',{...qoder,hook_event_name:'Stop',last_assistant_message:'独立 Qoder 回复'}),1)
  assert.equal(insert('qoder',{...qoder,hook_event_name:'Stop',last_assistant_message:'独立 Qoder 回复'}),0)
  await bridge.tick()
  await bridge.tick()
  assert.equal(store.one('SELECT COUNT(*) AS n FROM notifications').n,2)
  assert.equal(store.one('SELECT result FROM notifications WHERE turn_id=?',turnId).result,'C 初始结果')
  assert.equal(store.one("SELECT COUNT(*) AS n FROM agent_hook_events WHERE status='processed' AND result IS NULL").n,3)
  store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?','om_croot',chat,codexId)
  store.sql('UPDATE notifications SET message_id=?, chat_id=? WHERE thread_id=?','om_qroot',chat,'qoder:'+qoderId)
  await bridge.onReply(event('om_agentq','继续','om_qroot'))
  assert.equal(calls.qoder[0].args[1],qoderId)
  assert.equal(calls.codex.length,0)
  await bridge.onReply(event('om_agentc','继续','om_croot'))
  assert.equal(calls.codex[0][2],codexId)
  store.db.close()
})

test('Codex 尚未确认结束时保留 Hook，随后以日志为准', async () => {
  const { bridge, store, journal, cwd } = fixture()
  const unconfirmed = '01a258d1-1000-7000-b000-000000000001'
  const recent = new Date().toISOString()
  const entry = {hook_event_name:'Stop', session_id:codexId,turn_id:unconfirmed,cwd,transcript_path:journal,
    last_assistant_message:'先不要发送'}
  const hook = hookNormalizers.get('codex')(entry)
  recordHook(store.db,'codex',hook)
  await bridge.tick()
  assert.equal(store.one('SELECT status FROM agent_hook_events').status,null)
  assert.equal(store.one('SELECT result FROM notifications WHERE turn_id=?',unconfirmed),undefined)
  appendFileSync(journal, JSON.stringify({type:'event_msg',timestamp:recent,payload:{
    type:'task_complete',turn_id:unconfirmed,completed_at:Date.parse(recent)/1000,last_agent_message:'最终结果',
  }})+'\n')
  store.sql('UPDATE agent_hook_events SET available_at=0')
  await bridge.tick()
  assert.equal(store.one('SELECT status FROM agent_hook_events').status,'processed')
  assert.equal(store.one('SELECT result FROM notifications WHERE turn_id=?',unconfirmed).result,'最终结果')
  store.db.close()
})

test('Codex 原生中断通知去重，飞书命令中断已有专用回执', async () => {
  const { bridge, store, journal, cwd } = fixture()
  const first = '01a258d1-1000-7000-b000-000000000002'
  const second = '01a258d1-1000-7000-b000-000000000003'
  for(const id of [first,second]) {
    appendFileSync(journal,JSON.stringify({type:'event_msg',payload:{type:'turn_aborted',turn_id:id,reason:'interrupted'}})+'\n')
    const hook = hookNormalizers.get('codex')({hook_event_name:'Interrupt',session_id:codexId,turn_id:id,cwd,transcript_path:journal})
    assert.equal(recordHook(store.db,'codex',hook).changes,1)
    assert.equal(recordHook(store.db,'codex',hook).changes,0)
  }
  store.sql('INSERT INTO replies (message_id,thread_id,status,turn_id) VALUES (?,?,?,?)',
    'om_stop_request',codexId,'stop_processing',second)
  await bridge.tick()
  assert.match(store.one('SELECT result FROM notifications WHERE turn_id=?',first).result,/已中止/)
  assert.equal(store.one('SELECT result FROM notifications WHERE turn_id=?',second),undefined)
  store.db.close()
})

test('重复安装 Hook 不复制条目，并保留已有 Codex Hook 的顺序', () => {
  const { store, root } = fixture()
  const state = join(root,'state')
  const codexHome = join(root,'install-codex')
  const qoderHome = join(root,'install-qoder')
  mkdirSync(state)
  mkdirSync(codexHome)
  writeFileSync(join(state,'config.json'),JSON.stringify({owner,codex:{home:codexHome},qoder:{home:qoderHome}}))
  const keep = {hooks:[{type:'command',command:'existing-hook'}]}
  writeFileSync(join(codexHome,'hooks.json'),JSON.stringify({hooks:{Stop:[keep]}}))
  for (const agent of ['codex','qoder','codex','qoder']) installAgentHooks(agent,state)
  const codex = JSON.parse(readFileSync(join(codexHome,'hooks.json'),'utf8')).hooks
  const qoder = JSON.parse(readFileSync(join(qoderHome,'settings.json'),'utf8')).hooks
  assert.deepEqual(codex.Stop[0],keep)
  assert.equal(codex.Stop.length,2)
  assert.equal(codex.Interrupt.length,1)
  assert.equal(qoder.Stop.length,1)
  assert.equal(qoder.StopFailure.length,1)
  store.db.close()
})
