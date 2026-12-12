/**
 * What the device list shows.
 *
 * The list used to include a `203.0.113.1:1 offline` row whenever a connection
 * attempt had failed: an offline *network* entry is a leftover record in the adb
 * server, not a device waiting for attention. It cannot be authorized and never
 * comes back on its own, so it is both hidden and disconnected. Offline *USB*
 * entries are kept — an unauthorized phone is exactly what that section is for.
 */
import { isStaleNetworkEntry, staleNetworkEntries, visibleEntries } from '../lib/devices.js'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}
const entry = (serial, state) => ({ serial, state })

check(isStaleNetworkEntry(entry('203.0.113.1:1', 'offline')) === true, 'an offline network address is stale')
check(isStaleNetworkEntry(entry('192.168.31.253:5555', 'offline')) === true, 'any offline network address is stale')
check(isStaleNetworkEntry(entry('192.168.31.253:5555', 'device')) === false, 'a live network device is not stale')
check(isStaleNetworkEntry(entry('T4B6JJO7FIY9A6VS', 'offline')) === false, 'an offline USB device is kept, so it can be authorized')
check(isStaleNetworkEntry(entry('emulator-5554', 'offline')) === false, 'an offline emulator is kept')

const entries = [
  entry('T4B6JJO7FIY9A6VS', 'device'),
  entry('192.168.31.253:5555', 'device'),
  entry('203.0.113.1:1', 'offline'),
  entry('ABC123', 'unauthorized'),
]
check(visibleEntries(entries).length === 3, `the stale entry is hidden (${visibleEntries(entries).length} shown)`)
check(!visibleEntries(entries).some((item) => item.serial === '203.0.113.1:1'), 'the stale entry is not shown')
check(visibleEntries(entries).some((item) => item.state === 'unauthorized'), 'the unauthorized USB device is still shown')
check(staleNetworkEntries(entries).map((item) => item.serial).join(',') === '203.0.113.1:1', 'the stale entry is reported for disconnection')
check(visibleEntries([]).length === 0, 'an empty list stays empty')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
