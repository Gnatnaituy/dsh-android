/**
 * Manual adb mDNS scan → automatic connection of newly advertised wireless ports.
 *
 * The connector is exercised with an injected adb runner: nothing runs until
 * `scan()` is called, a scan connects only `_adb-tls-connect._tcp` endpoints, online
 * ones are skipped, a rotated port is picked up on the next scan, failures are
 * reported and retried only by another explicit scan. Then the real plugin is
 * loaded against a stub `adb` to prove `state` never scans, the panel's explicit
 * `mdns.scan` does, and no scan happens in the background after it returns.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MdnsAutoConnector, parseMdnsServices, tlsConnectEndpoints } from '../lib/mdns.js'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------------- parsing

const HEADER = 'List of discovered mdns services'
const SAMPLE = [
  HEADER,
  'adb-A-abc\t_adb._tcp\t192.168.1.20:5555',
  'adb-A-abc\t_adb-tls-connect._tcp\t192.168.1.20:46513',
  'adb-A-abc\t_adb-tls-connect._tcp.\t192.168.1.20:46513',
  'adb-B-def\t_adb-tls-pairing._tcp\t192.168.1.21:37000',
  'adb-C\t_adb-tls-connect._tcp\t[fe80::1%en0]:40001',
  'not-a-service',
  'adb-D\t_adb-tls-connect._tcp\thost:99999',
].join('\n')

const parsed = parseMdnsServices(SAMPLE)
check(parsed.length === 5, `the parser keeps five valid mDNS service rows (${parsed.length})`)
check(
  tlsConnectEndpoints(SAMPLE).join(',') === '192.168.1.20:46513,[fe80::1%en0]:40001',
  'only _adb-tls-connect._tcp endpoints are selected, deduplicated and IPv6-safe',
)
check(
  !tlsConnectEndpoints(SAMPLE).some((endpoint) => endpoint.endsWith(':5555') || endpoint.endsWith(':37000')),
  'legacy tcpip and pairing services are ignored',
)
check(tlsConnectEndpoints(`${HEADER}\n`).length === 0, 'an empty mDNS table yields no candidates')

// --------------------------------------------------- connector with fake adb

/**
 * A tiny adb server: mDNS rows, connected serials and connect outcomes are state.
 * @param {object} state - mutable test state.
 * @returns {Function} an adb-runner shape.
 */
function fakeAdb(state) {
  return async (args) => {
    state.calls.push(args.join(' '))
    if (args[0] === 'mdns') {
      state.mdnsCalls = (state.mdnsCalls ?? 0) + 1
      return { code: 0, stdout: Buffer.from(`${HEADER}\n${state.mdns}`), stderr: '' }
    }
    if (args[0] === 'devices') {
      const rows = [...state.serials].map((serial, index) => `${serial}\t${state.states?.get(serial) ?? 'device'} product:TestPhone model:TestPhone device:test transport_id:${index + 1}`)
      return { code: 0, stdout: Buffer.from(`List of devices attached\n${rows.join('\n')}${rows.length > 0 ? '\n' : ''}`), stderr: '' }
    }
    if (args[0] === 'connect') {
      const endpoint = args[1]
      state.connects.push(endpoint)
      const outcome = state.outcomes?.shift() ?? 'ok'
      if (state.connectDelayMs > 0) await sleep(state.connectDelayMs)
      if (outcome === 'fail') {
        return { code: 1, stdout: Buffer.from(''), stderr: `failed to connect to '${endpoint}': Connection refused` }
      }
      state.states ??= new Map()
      if (outcome === 'unauthorized') {
        state.serials = new Set([endpoint])
        state.states.set(endpoint, 'unauthorized')
        return { code: 0, stdout: Buffer.from(`connected to ${endpoint}`), stderr: '' }
      }
      state.serials = new Set([endpoint])
      state.states.set(endpoint, 'device')
      return { code: 0, stdout: Buffer.from(`connected to ${endpoint}`), stderr: '' }
    }
    return { code: 0, stdout: Buffer.from(''), stderr: '' }
  }
}

function makeConnector(state, overrides = {}) {
  const logs = { info: [], warn: [] }
  const connector = new MdnsAutoConnector({
    run: fakeAdb(state),
    logger: { info: (message) => logs.info.push(message), warn: (message) => logs.warn.push(message) },
    commandTimeoutMs: 200,
    connectTimeoutMs: 200,
    onlineWaitMs: 200,
    onlinePollMs: 10,
    ...overrides,
  })
  return { connector, logs }
}

// Nothing happens until an explicit scan; a scan connects once, ends its work,
// skips an online endpoint, and picks up a rotated port only on the next scan.
{
  const state = { mdns: '', serials: new Set(), connects: [], calls: [] }
  const { connector, logs } = makeConnector(state)
  await sleep(110)
  check(state.calls.length === 0, 'constructing the connector performs no adb calls in the background')

  const empty = await connector.scan()
  check(empty.ok === true && empty.discovered.length === 0 && state.connects.length === 0, 'scanning an empty mDNS table connects nothing')

  const first = '192.168.1.20:46513'
  state.mdns = `adb-phone-A\t_adb._tcp\t192.168.1.20:5555\nadb-phone-A\t_adb-tls-connect._tcp\t${first}\nadb-other\t_adb-tls-pairing._tcp\t192.168.1.21:37000`
  const connected = await connector.scan()
  check(connected.ok === true && connected.discovered.length === 1 && connected.discovered[0] === first, 'one scan reads mDNS once and finds only the TLS endpoint')
  check(connected.connected.length === 1 && connected.connected[0] === first && state.connects.length === 1, 'the scan auto-connects the newly advertised endpoint')
  check(connected.failed.length === 0 && connected.skipped.length === 0, 'a successful connection is not reported as failed or skipped')
  check(!state.connects.some((endpoint) => endpoint.endsWith(':5555') || endpoint.endsWith(':37000')), 'legacy and pairing endpoints are never auto-connected')
  check(logs.info.some((message) => message.includes('mDNS 已自动连接') && message.includes(first)), 'the successful auto-connect is logged')

  const callsAfterScan = state.calls.length
  await sleep(120)
  check(state.calls.length === callsAfterScan, 'after a scan returns nothing continues polling in the background')

  const again = await connector.scan()
  check(again.ok === true && again.connected.length === 0 && again.skipped.length === 1 && again.skipped[0] === first, 'a later scan skips an endpoint that is already online')
  check(state.connects.length === 1, 'an already-online endpoint is not connected again')

  const second = '192.168.1.20:46514'
  state.mdns = `adb-phone-A\t_adb-tls-connect._tcp\t${second}\n`
  const callsBeforeWaiting = state.calls.length
  await sleep(100)
  check(state.connects.length === 1 && state.calls.length === callsBeforeWaiting, 'a newly advertised rotated port does not trigger any background activity')
  const rotated = await connector.scan()
  check(rotated.ok === true && rotated.connected.length === 1 && rotated.connected[0] === second && state.serials.has(second), 'the next manual scan connects the rotated port')
  check(state.connects.join(',') === `${first},${second}`, 'only the two explicit scans performed connections')
}

// A failed connection is reported to the scan and retried only when the user scans
// again; there is no retry timer.
{
  const endpoint = '192.168.1.30:41000'
  const state = { mdns: `adb-phone-B\t_adb-tls-connect._tcp\t${endpoint}\n`, serials: new Set(), connects: [], calls: [], outcomes: ['fail', 'fail', 'ok'] }
  const { connector, logs } = makeConnector(state)

  const first = await connector.scan()
  check(first.ok === true && first.failed.length === 1 && first.failed[0].endpoint === endpoint, 'a failed connection is reported in the scan result')
  check(first.failed[0].error.includes('Connection refused'), 'the failure carries adb\'s reason')
  check(state.connects.length === 1, 'the failed endpoint was attempted once')
  const callsAfterFirst = state.calls.length
  await sleep(120)
  check(state.connects.length === 1 && state.calls.length === callsAfterFirst, 'a failed endpoint is not retried in the background')

  const second = await connector.scan()
  check(second.ok === true && second.failed.length === 1 && state.connects.length === 2, 'scanning again retries the failed endpoint once')
  const third = await connector.scan()
  check(third.ok === true && third.connected.length === 1 && state.serials.has(endpoint) && state.connects.length === 3, 'a later manual scan succeeds when the phone is ready')
  check(logs.warn.length === 2 && logs.info.some((message) => message.includes('已自动连接')), 'both failures and the eventual success are logged')
}

// adb connect can print "connected" while the phone has not authorized the host;
// only state `device` counts as success.
{
  const endpoint = '192.168.1.40:42000'
  const state = { mdns: `adb-phone-C\t_adb-tls-connect._tcp\t${endpoint}\n`, serials: new Set(), connects: [], calls: [], outcomes: ['unauthorized'], states: new Map() }
  const { connector, logs } = makeConnector(state, { onlineWaitMs: 70 })
  const result = await connector.scan()
  check(result.ok === true && result.failed.length === 1 && result.connected.length === 0, 'an unauthorized device is reported as a failed auto-connect')
  check(result.failed[0].error.includes('未上线') && state.connects.length === 1, 'the failure explains the device never became online')
  check(!logs.info.some((message) => message.includes('已自动连接')), 'an unauthorized device is never logged as connected')
}

// Switching back to USB is an explicit disconnect: a later manual scan must not
// undo it for the same endpoint, but a different port should still be picked up.
{
  const endpoint = '192.168.1.25:43000'
  const rotated = '192.168.1.25:43001'
  const state = { mdns: `adb-phone-E\t_adb-tls-connect._tcp\t${endpoint}\n`, serials: new Set([endpoint]), connects: [], calls: [] }
  const { connector } = makeConnector(state)
  const online = await connector.scan()
  check(online.ok === true && online.skipped.length === 1 && state.connects.length === 0, 'an already-online scanned endpoint needs no auto-connect')
  connector.suppress(endpoint)
  state.serials.clear()
  const suppressed = await connector.scan()
  check(suppressed.ok === true && suppressed.connected.length === 0 && state.connects.length === 0, 'a suppressed endpoint is not auto-reconnected after an explicit disconnect')
  state.mdns = `adb-phone-E\t_adb-tls-connect._tcp\t${rotated}\n`
  const fresh = await connector.scan()
  check(fresh.ok === true && fresh.connected[0] === rotated && state.serials.has(rotated), 'a rotated port still auto-connects after the old one was suppressed')
}

// A rapid double click shares the in-flight scan instead of opening two transports.
{
  const endpoint = '192.168.1.60:44000'
  const state = { mdns: `adb-phone-F\t_adb-tls-connect._tcp\t${endpoint}\n`, serials: new Set(), connects: [], calls: [], connectDelayMs: 40 }
  const { connector } = makeConnector(state)
  const first = connector.scan()
  const second = connector.scan()
  check(first === second, 'a scan requested while another is in flight shares that scan')
  const [a, b] = await Promise.all([first, second])
  check(a === b && a.ok === true && a.connected[0] === endpoint && state.connects.length === 1, 'a rapid double click connects the endpoint only once')
}

// -------------------------------------------------- the real plugin, stub adb

const dir = mkdtempSync(join(tmpdir(), 'dsh-android-mdns-'))
const adbPath = join(dir, 'adb')
const mdnsPath = join(dir, 'mdns')
const serialPath = join(dir, 'serial')
const connectsPath = join(dir, 'connects.log')
const callsPath = join(dir, 'calls.log')
const q = (value) => `'${value.replace(/'/g, `'\\''`)}'`
writeFileSync(
  adbPath,
  `#!/bin/sh
printf '%s\\n' "$*" >> ${q(callsPath)}
case "$*" in
  "version") echo "Android Debug Bridge version 1.0.41"; exit 0 ;;
  "mdns services")
    echo "List of discovered mdns services"
    [ -f ${q(mdnsPath)} ] && cat ${q(mdnsPath)}
    exit 0 ;;
  "devices"|"devices -l")
    echo "List of devices attached"
    if [ -f ${q(serialPath)} ]; then
      s=$(cat ${q(serialPath)})
      [ -n "$s" ] && echo "$s device product:PKB110 model:TestPhone device:test transport_id:1"
    fi
    exit 0 ;;
  "connect "*)
    ep="$2"
    echo "$ep" >> ${q(connectsPath)}
    echo "$ep" > ${q(serialPath)}
    echo "connected to $ep"
    exit 0 ;;
esac
exit 0
`,
)
chmodSync(adbPath, 0o755)
process.env.ADB = adbPath

const routes = new Map()
let origin = ''
const webServer = {
  register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
  registerUpgrade: () => () => {},
  getOrigin: () => origin,
}
const disposers = []
const ctx = {
  get: (id) => {
    if (id === 'webServer') return webServer
    if (id === 'tools') return { register: () => () => {} }
    return undefined
  },
  effect(factory) {
    const dispose = factory()
    if (typeof dispose === 'function') disposers.push(dispose)
    return () => {}
  },
}

const { apply } = await import('../lib/index.js')
apply(ctx, {
  mdns: {
    commandTimeoutMs: 500,
    connectTimeoutMs: 500,
    onlineWaitMs: 250,
    onlinePollMs: 10,
  },
})

const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url ?? '/', 'http://x').pathname)
  if (route === undefined) {
    res.writeHead(404)
    res.end()
    return
  }
  Promise.resolve(route.handler(req, res)).catch(() => {
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${server.address().port}`
const invoke = async (method, params = {}) => {
  const response = await fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  return response.json()
}
const connectCalls = () => (existsSync(connectsPath) ? readFileSync(connectsPath, 'utf8') : '')
const adbCalls = () => (existsSync(callsPath) ? readFileSync(callsPath, 'utf8') : '')
const mdnsCalls = () => adbCalls().split('\n').filter((line) => line === 'mdns services').length

const before = await invoke('state')
check(Array.isArray(before.devices) && before.devices.length === 0, 'the plugin starts with no connected device')
await sleep(120)
check(mdnsCalls() === 0 && connectCalls() === '', 'loading the plugin and refreshing state do not scan mDNS')

const endpoint1 = '192.168.1.50:46513'
writeFileSync(mdnsPath, `adb-phone-D\t_adb-tls-connect._tcp\t${endpoint1}\n`)
await sleep(120)
check(mdnsCalls() === 0 && connectCalls() === '', 'an advertised endpoint alone triggers no background scan or connection')
const stateBeforeScan = await invoke('state')
check(stateBeforeScan.devices.length === 0, 'device list still has no phone until the user clicks scan')

const firstScan = await invoke('mdns.scan')
check(firstScan.ok === true && firstScan.connected.length === 1 && firstScan.connected[0] === endpoint1, 'the explicit mdns.scan handler auto-connects the advertised endpoint')
check(mdnsCalls() === 1 && connectCalls() === `${endpoint1}\n`, 'one manual scan runs mdns services once and connects once')
const stateAfterScan = await invoke('state')
check(
  stateAfterScan.devices.some((device) => device.serial === endpoint1 && device.online && device.kind === 'network'),
  'the auto-connected phone is listed by the plugin state afterwards',
)

const endpoint2 = '192.168.1.50:46514'
writeFileSync(mdnsPath, `adb-phone-D\t_adb-tls-connect._tcp\t${endpoint2}\n`)
await sleep(150)
check(connectCalls() === `${endpoint1}\n` && mdnsCalls() === 1, 'a rotated port is left alone until the user scans again')
const secondScan = await invoke('mdns.scan')
check(secondScan.ok === true && secondScan.connected.length === 1 && secondScan.connected[0] === endpoint2, 'a second explicit scan follows the rotated port')
check(connectCalls() === `${endpoint1}\n${endpoint2}\n` && mdnsCalls() === 2, 'only explicit scans caused the two connections and two mDNS reads')
const stateAfterRotate = await invoke('state')
check(stateAfterRotate.devices.some((device) => device.serial === endpoint2 && device.online), 'state follows the rotated serial')

const callsAfterDone = adbCalls()
await sleep(150)
check(adbCalls() === callsAfterDone && connectCalls() === `${endpoint1}\n${endpoint2}\n`, 'no background scan or connection runs after the manual scan finishes')

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
check(!/DEVICE_REFRESH_MS/.test(client), 'the client has no periodic device-refresh constant')
check(
  /function rescanDevices\(\)[\s\S]{0,1800}invoke\('mdns\.scan'\)[\s\S]{0,1800}refreshDevices\(\)/.test(client),
  'rescanDevices calls mdns.scan explicitly and refreshes the list with its result',
)
check(
  /label: '重新扫描设备'[\s\S]{0,160}rescanDevices\(\)/.test(client),
  'the 重新扫描设备 menu item is wired to rescanDevices',
)
const host = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
check(
  /new MdnsAutoConnector\(/.test(host) &&
    /handlers\.set\('mdns\.scan'/.test(host) &&
    /mdns\.suppress\(target\.serial\)/.test(host) &&
    !/MdnsAutoConnector[\s\S]{0,200}\.start\(\)/.test(host),
  'the host exposes a one-shot mdns.scan handler, keeps explicit-disable suppression, and starts no polling loop',
)

for (const dispose of [...disposers].reverse()) {
  try {
    dispose()
  } catch {
    /* cleanup continues */
  }
}
server.close()
rmSync(dir, { recursive: true, force: true })
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
