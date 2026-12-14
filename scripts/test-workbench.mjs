// node scripts/test-workbench.mjs <已组装并打过补丁的 app 目录>
// 独立数据目录、回环监听、模拟引擎；不需要设备上已安装的模块或账号。
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = await mkdtemp(join(tmpdir(), 'ofm-wb-'))
process.env.HOME = process.env.OFM_HOME = root
const binary = join(root, 'mock-magpie')
const { startStandalone } = await import(pathToFileURL(resolve(process.argv[2], 'packages/standalone/service.mjs')))
async function test(mode) {
  if (mode === 'original') delete process.env.OFM_MAGPIE_BINARY
  else process.env.OFM_MAGPIE_BINARY = mode === 'missing' ? '' : binary
  const dataDir = join(root, mode)
  // 普通 Android 应用沙箱可能禁止硬链接，届时只测已有租约的重启路径。
  if (['working', 'broken'].includes(mode)) {
    try { await link(binary, join(root, mode + '.probe')) } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) throw err
      console.log('hardlink unavailable: testing existing lease only')
      const server = createServer()
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const port = server.address().port
      await new Promise(resolve => server.close(resolve))
      await mkdir(join(dataDir, 'magpie'), { recursive: true })
      await writeFile(join(dataDir, 'magpie/owner.lock'), JSON.stringify({ version: 1, port }))
    }
  }
  const service = await startStandalone({ dataDir, port: 0, lanEnabled: false, refresh: false, logger: {} })
  try {
    const base = service.url + '/api/management'
    const post = body => ({ method: 'POST', headers: { origin: service.url, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const login = await fetch(base + '/session', post({ bootstrapToken: new URL(service.managementUrl).hash.slice('#login='.length) }))
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const request = (path, body) => {
      const options = body ? post(body) : { headers: { origin: service.url } }
      options.headers.cookie = cookie
      return fetch(base + '/engine/' + path, options)
    }
    const snapshot = async () => (await request('optional')).json()
    const first = await snapshot()
    if (mode === 'original') {
      assert.equal(first.readiness.reason, 'MAGPIE_NOT_INSTALLED')
      return
    }
    assert.equal(first.bundled, true)
    assert.equal(first.status.ready, false)
    assert.equal(first.status.state, 'stopped')
    assert.equal(first.readiness.bytesReady, mode !== 'missing')
    assert.equal((await request('optional/download', {})).status, 400)
    assert.equal((await request('optional/enable', { version: 'other' })).status, 400)
    const start = await request('optional/enable', {})
    if (mode !== 'working') {
      assert.equal(start.status, 503)
      assert.equal((await start.json()).error, mode === 'missing' ? 'MAGPIE_MODULE_BINARY_MISSING' : 'MAGPIE_LAUNCH_FAILED')
      assert.equal((await snapshot()).status.ready, false)
      return
    }
    if (start.status !== 200) {
      const { error } = await (await request('status')).json()
      throw new Error(`mock startup: ${start.status}, ${error ?? 'no engine error'}`)
    }
    assert.equal((await start.json()).readiness.state, 'READY')
    assert.equal((await snapshot()).status.ready, true)
    assert.equal((await request('ui/')).status, 200)
    assert.equal((await request('optional/disable', {})).status, 200)
    assert.equal((await snapshot()).status.state, 'stopped')
    assert.equal((await request('optional/enable', {})).status, 200)
  } finally { await service.close() }
}
try {
  await writeFile(binary, `#!${process.execPath}
const http = require('node:http')
const serve = (addr, body) => http.createServer((req,res) => {
  res.setHeader('content-type', 'application/json'); res.end(body)
}).listen(Number(addr.split(':')[1]), '127.0.0.1')
serve(process.argv[process.argv.indexOf('--addr')+1], '{}')
serve(process.env.MAGPIE_ADDR, '{"data":[]}')
`, { mode: 0o700 })
  for (const mode of ['original', 'missing', 'working', 'broken']) {
    if (mode === 'broken') await writeFile(binary, `#!${process.execPath}\nprocess.exit(1)\n`)
    await test(mode)
    console.log('workbench:', mode, 'PASS')
  }
} finally { await rm(root, { recursive: true, force: true }) }
