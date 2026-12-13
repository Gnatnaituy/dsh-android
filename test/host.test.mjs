/**
 * Load the host half against a stand-in Cordis context and check the surface.
 *
 * This catches the failure that matters most for a plugin: a module that fails
 * to `import`, a tool that throws while being registered, or a route that
 * collides. It runs without a device and without DSH.
 */
import { apply, name, inject } from '../lib/index.js'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const registered = []
const routes = []
const upgrades = []
const effects = []

const tools = {
  register(definition) {
    if (registered.some((entry) => entry.name === definition.name)) {
      throw new Error(`duplicate tool ${definition.name}`)
    }
    registered.push(definition)
    return () => registered.splice(registered.indexOf(definition), 1)
  },
}

const webServer = {
  register(route) {
    routes.push(route)
    return () => routes.splice(routes.indexOf(route), 1)
  },
  registerUpgrade(route) {
    upgrades.push(route)
    return () => upgrades.splice(upgrades.indexOf(route), 1)
  },
}

const services = new Map([
  ['tools', tools],
  ['webServer', webServer],
])

const ctx = {
  get: (id) => services.get(id),
  effect(factory) {
    const dispose = factory()
    effects.push(dispose)
    return () => {}
  },
}

check(name === 'dsh-android', `plugin name is ${name}`)
check(Array.isArray(inject) && inject.includes('tools') && inject.includes('webServer'), 'declares its injected services')

apply(ctx)

// The documented feature set. New tools belong here; the count assertion below is
// derived from this list so it cannot drift.
const EXPECTED = [
  'android_app_info',
  'android_backtrace',
  'android_boot',
  'android_build_run',
  'android_devices',
  'android_device_settings',
  'android_find_text',
  'android_gfxinfo',
  'android_install',
  'android_interact',
  'android_launch_app',
  'android_list_apps',
  'android_logs',
  'android_meminfo',
  'android_perfetto',
  'android_port_forward',
  'android_processes',
  'android_pull',
  'android_push',
  'android_screen_record',
  'android_screenshot',
  'android_shell',
  'android_shutdown',
  'android_tap_element',
  'android_tap_row',
  'android_tap_text',
  'android_ui_rows',
  'android_ui_tree',
  'android_uninstall',
  'android_wait_for',
]
const names = registered.map((entry) => entry.name).sort()
for (const expected of EXPECTED) {
  check(names.includes(expected), `registered ${expected}`)
}
check(registered.length === EXPECTED.length, `registered exactly ${EXPECTED.length} tools (got ${registered.length})`)

// Every tool must be well-formed: a description, a schema, an executor, output.
for (const definition of registered) {
  check(typeof definition.description === 'string' && definition.description.length > 40, `${definition.name} has a real description`)
  check(definition.parameters?.type === 'object', `${definition.name} has an object schema`)
  check(typeof definition.execute === 'function', `${definition.name} is executable`)
  check(typeof definition.output?.render === 'function', `${definition.name} renders output`)
}
// Names must not collide on the wire format tools use.
check(new Set(names).size === names.length, 'tool names are unique')

check(routes.some((route) => route.path === '/dsh-android/invoke'), 'registers the panel invoke route')
check(upgrades.some((route) => route.path === '/dsh-android/stream'), 'registers the stream upgrade route')

// A tool called with no device must explain, not throw something opaque.
const devices = registered.find((entry) => entry.name === 'android_devices')
const result = await devices.execute({})
check(result !== undefined && 'devices' in result, 'android_devices answers without a device')
check(Array.isArray(result.devices), 'android_devices returns a device list')

// Disposal must leave nothing registered.
for (const dispose of effects) {
  if (typeof dispose === 'function') dispose()
}
check(registered.length === 0, 'disposing removes every tool')
check(routes.length === 0 && upgrades.length === 0, 'disposing removes every route')

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
