#!/usr/bin/env node
// 3.1 的控制台读 /engine/optional，不再直接读内置引擎的 status。
// 模块走独立的内置模式，不伪造下载记录或签名，也不改变下载管理器的校验。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = join(process.argv[2], 'packages/standalone')
const read = file => readFileSync(join(root, file), 'utf8')
const clients = JSON.parse(read('web/assets.json')).filter(n => /^_ofm-shared-client-[\w-]+\.js$/.test(n))
if (clients.length !== 1) throw new Error('无法定位工作台前端')
const client = 'web/' + clients[0]
const changes = new Map()
function patch(file, anchor, replacement) {
  const text = changes.get(file) ?? read(file)
  if (text.includes(replacement)) return
  if (text.split(anchor).length !== 2) throw new Error(`${file} 的工作台锚点不唯一或已变化：${anchor}`)
  changes.set(file, text.replace(anchor, () => replacement))
}

// 模块启动脚本总是显式传入该变量；空串表示未找到可执行文件。
// 非模块环境保留原来的可选工作台。内置模式使用上游已有的启动、代理和目录刷新分支。
patch('service.mjs', 'optionalWorkbench = createOptionalWorkbench(',
  'optionalWorkbench = process.env.OFM_MAGPIE_BINARY !== undefined ? undefined : createOptionalWorkbench(')
patch('service.mjs', 'if (!optionalWorkbench && settings.get().magpieEnabled === true)',
  'if (process.env.OFM_MAGPIE_BINARY && !optionalWorkbench && settings.get().magpieEnabled === true)')

// 仅在原有受管理权限保护的路由内处理。状态查询无启动副作用。
const route = "    } else if (pathname === `${PREFIX}/engine/optional` && method === 'GET') {"
patch('management.mjs', route, `    } else if (!optionalWorkbench && magpieEngine && process.env.OFM_MAGPIE_BINARY !== undefined && (
      pathname === \`\${PREFIX}/engine/optional\` || pathname.startsWith(\`\${PREFIX}/engine/optional/\`)
    )) {
      const action = pathname.slice(\`\${PREFIX}/engine/optional\`.length)
      const snapshot = () => {
        const { state, available, version } = magpieEngine.status()
        const bytesReady = !!process.env.OFM_MAGPIE_BINARY && available
        const ready = state === 'ready'
        return {
          bundled: true, versions: [], status: { state, ready, version },
          readiness: { state: ready ? 'READY' : 'NOT_READY', bytesReady,
            reason: !bytesReady ? 'MAGPIE_MODULE_BINARY_MISSING' : state === 'error' ? 'MAGPIE_LAUNCH_FAILED' : null },
        }
      }
      if (method === 'GET' && !action) return json(res, 200, snapshot())
      if (method !== 'POST' || !['/enable', '/disable'].includes(action)) return json(res, 400, { error: 'MAGPIE_MODULE_MANAGED' })
      const input = await readBody(req)
      if (Object.keys(input).length) return json(res, 400, { error: 'MAGPIE_INVALID_INPUT' })
      const enable = action === '/enable'
      if (enable && !snapshot().readiness.bytesReady) return json(res, 503, { error: 'MAGPIE_MODULE_BINARY_MISSING' })
      if (['starting', 'stopping'].includes(magpieEngine.status().state)) return json(res, 409, { error: 'MAGPIE_BUSY' })
      try {
        if (enable) await magpieEngine.start()
        else {
          const resume = await magpieEngine.pauseForUpgrade()
          await resume({ restart: false })
        }
      } catch {
        return json(res, 503, { error: enable ? 'MAGPIE_LAUNCH_FAILED' : 'MAGPIE_STOP_UNCONFIRMED' })
      }
      stores.settings.update({ magpieEnabled: enable })
      stores.settings.flush()
      await magpieModels?.refresh().catch(() => {})
      json(res, 200, snapshot())
${route}`)

// 只替换模块模式的管理卡。复用原页面轮询、操作请求和 ready 后的 iframe。
const controls = 'Ke=e("section",{className:"ofm_panel ofm_optionalcontrols"'
const ui = `Ke=s?.bundled?e("section",{className:"ofm_panel ofm_optionalcontrols"},
  e("strong",null,"Magpie · Android arm64 · ",z.version||"—"),
  e("p",{className:"ofm_note",role:"status"},B?o("engine.ready"):C.reason==="MAGPIE_MODULE_BINARY_MISSING"?"未找到可执行的内置引擎，请检查完整包安装。":C.reason?re(C.reason):A?o("engine.starting"):"模块已内置引擎，点击启用即可运行，无需单独下载。"),
  e("div",{className:"ofm_row"},
    e(U,{kind:"primary",disabled:A||(!B&&!C.bytesReady),busy:!!u,onClick:()=>Se(B?"disable":"enable",{})},o(B?"engine.disable":"engine.enable")),
    e(U,{disabled:f,onClick:()=>ue()},o("engine.refreshStatus")))):`
// 压缩变量名由上游构建器生成，升级后必须重新核对，不能静默产出坏页面。
const source = read(client)
for (const token of ['z=s?.status,C=s?.readiness', 'B=z?.ready===!0&&C?.state==="READY"', 'A=u!==""', 'Se=async(E,G={})', 're=E=>', 'ue=Te(async', 'disabled:f,onClick:()=>{ue()}', 'e(U,{kind:"primary"', 'o("engine.enable")']) {
  if (!source.includes(token)) throw new Error(`工作台界面已变化，请核对 ${token}`)
}
patch(client, controls, ui + controls.slice(3))
// 检查整个构建后的前端模块，避免错误只在打开面板时才暴露。
execFileSync(process.execPath, ['--input-type=module', '--check'], { input: changes.get(client) ?? source })
for (const [file, text] of changes) writeFileSync(join(root, file), text)
console.log(`magpie-workbench: ${changes.size} 个文件更新`)
