/**
 * Handing the device over to the LAN.
 *
 * `adb tcpip` restarts adbd listening on a port and the host connects to the
 * phone's Wi-Fi address; from then on every command and the stream itself run over
 * the network, so the cable can be unplugged. The round trip is tested in both
 * directions because a half-switched device would be the worst outcome: adbd
 * serving neither transport, with only a reboot to recover.
 *
 * Measured on the test phone, the pipeline is unchanged over Wi-Fi (110 fps), and
 * a persistent-shell round trip goes from 3.6 ms to 10.6 ms.
 */
import { createServer } from 'node:http'
import { apply } from '../lib/index.js'
import { execFileSync } from 'node:child_process'
import { resolveAdb } from '../lib/adb.js'

const SERIAL = process.env.ANDROID_SERIAL ?? ''
let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const routes = new Map()
let origin = ''
const webServer = {
  register(route) { routes.set(route.path, route); return () => routes.delete(route.path) },
  registerUpgrade: () => () => {},
  getOrigin: () => origin,
}
apply({
  get: (id) => (id === 'webServer' ? webServer : id === 'tools' ? { register: () => () => {} } : undefined),
  effect: (factory) => {
    const dispose = factory()
    return () => { if (typeof dispose === 'function') dispose() }
  },
})
const server = createServer((req, res) => {
  const route = routes.get(new URL(req.url, 'http://x').pathname)
  if (route === undefined) { res.writeHead(404); res.end(); return }
  Promise.resolve(route.handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${server.address().port}`

async function invoke(method, params = {}) {
  const response = await fetch(`${origin}/dsh-android/invoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  return response.json()
}

check(routes.has('/dsh-android/invoke'), 'the invoke route is registered')

if (SERIAL === '') {
  console.log('no ANDROID_SERIAL set — route checks only')
  server.close()
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}

const adb = resolveAdb()?.path ?? 'adb'

const state = await invoke('state')
check(Array.isArray(state.devices), 'the host lists devices')
const physical = state.devices.find((device) => device.kind === 'physical' && device.online)
const network = state.devices.find((device) => device.kind === 'network' && device.online)
console.log(`  USB: ${physical?.serial ?? '—'} | 无线: ${network?.serial ?? '—'}`)

// A network device needs no reconnection work.
if (network !== undefined) {
  const again = await invoke('wireless.enable', { serial: network.serial })
  check(again.ok === true && again.already === true, 'enabling wireless on an already-wireless device is a no-op')
}

// A router with AP isolation (or a guest network) makes the phone's Wi-Fi address
// unreachable from this machine, so a handover cannot succeed no matter what the
// plugin does. Detect that and step aside instead of reporting a product failure.
const reachable = (ip) => {
  if (ip === '') return false
  try {
    execFileSync('ping', [process.platform === 'win32' ? '-n' : '-c', '1', process.platform === 'win32' ? '-w' : '-W', '1500', ip], { stdio: 'ignore', timeout: 4000 })
    return true
  } catch {
    return false
  }
}
const wifiAddress =
  physical === undefined
    ? ''
    : (() => {
        try {
          const out = execFileSync(adb, ['-s', physical.serial, 'shell', 'ip -4 addr show wlan0'], { encoding: 'utf8', timeout: 8000 })
          return /inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1] ?? ''
        } catch {
          return ''
        }
      })()

// Only a USB-attached device can hand over; without one there is nothing to switch.
if (physical === undefined) {
  console.log('  没有 USB 连接的设备，跳过切换测试')
} else if (wifiAddress !== '' && reachable(wifiAddress) === false) {
  console.log(`  手机 Wi-Fi 地址 ${wifiAddress} 从本机不可达（路由器可能开了 AP 隔离），跳过切换测试`)
} else {
  const enabled = await invoke('wireless.enable', { serial: physical.serial })
  check(enabled.ok === true, `enabling wireless succeeds (${enabled.error ?? enabled.serial})`)
  if (enabled.ok) {
    check(typeof enabled.ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(enabled.ip), `the phone reports a Wi-Fi address (${enabled.ip})`)
    check(String(enabled.serial).includes(':'), 'the new serial is host:port')

    // The point of the switch: commands work with no USB involved.
    const afterSwitch = await invoke('state')
    const wirelessDevice = afterSwitch.devices.find((device) => device.serial === enabled.serial)
    check(wirelessDevice?.online === true, 'the device is online over the network')
    // The pane samples this to show the link quality, because a Wi-Fi link is the
    // usual explanation for "it feels laggy" while the median still looks fine.
    const probe = await invoke('link.probe', { serial: enabled.serial })
    check(probe.ok === true && Number(probe.rtt) > 0, `a link probe answers over the network (${probe.rtt} ms via ${probe.via})`)

    const info = await invoke('screen.size', { serial: enabled.serial })
    const size = info.ok === true && info.size !== undefined ? `${info.size.width}x${info.size.height}` : 'none'
    check(info.ok === true && info.size?.width > 0, `commands run over Wi-Fi (${size})`)

    // And back again, so the cable works when the network does not.
    const disabled = await invoke('wireless.disable', { serial: enabled.serial })
    check(disabled.ok === true, 'switching back to USB is accepted')
    await sleep(1500)
    const stateAfter = await invoke('state')
    check(
      stateAfter.devices.some((device) => device.kind === 'physical' && device.online),
      'the USB transport is serving again',
    )

    // Leave the device on the network: that is the point of the feature, and it is
    // also what the caller asked for by running this suite.
    const reEnabled = await invoke('wireless.enable', { serial: physical.serial })
    check(reEnabled.ok === true, `wireless is restored afterwards (${reEnabled.serial ?? reEnabled.error})`)
  }
}

// A bad host must be reported, not silently ignored.
const badHost = await invoke('wireless.connect', { host: '203.0.113.1:1' })
check(badHost.ok === false, 'an unreachable address reports failure')

server.close()
console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
