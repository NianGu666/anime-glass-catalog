// TVBox 2423 加密配置解密测试：自加密往返 + 明文/容错不回退
import crypto from 'node:crypto'
import assert from 'node:assert'
import { parseTvboxConfig, decryptTvbox2423 } from '../src/app-admin.mjs'

function encrypt2423(plain, keyRaw, ivRaw) {
  const padEnd = (v) => (v + '0'.repeat(16)).slice(0, 16)
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(padEnd(keyRaw)), Buffer.from(padEnd(ivRaw)))
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const header = Buffer.from(`$#${keyRaw}#$`, 'utf8').toString('hex')
  const tail = Buffer.from(ivRaw, 'utf8').toString('hex')
  return header + enc.toString('hex') + tail
}
let pass = 0
const cfg = { sites: [{ key: 'a', name: 'A', type: 1, api: 'https://example.com/api' }, { key: 'b', name: 'B', type: 3, api: 'csp_X' }], lives: [{ name: 'L', url: 'https://example.com/live.m3u' }] }
const enc = encrypt2423(JSON.stringify(cfg), '46433b7a5bd18', '4943444698506')
assert.ok(enc.startsWith('2423')); pass++
const out = parseTvboxConfig(enc)
assert.equal(out.sites.length, 2); assert.equal(out.lives.length, 1); pass++
assert.equal(JSON.parse(decryptTvbox2423(enc)).sites[0].key, 'a'); pass++
assert.equal(parseTvboxConfig('{"sites":[],"lives":[],}').sites.length, 0); pass++
assert.throws(() => decryptTvbox2423('2423zz'), /格式不正确/); pass++
console.log(`tvbox-2423-test ${pass}/${pass} passed`)
