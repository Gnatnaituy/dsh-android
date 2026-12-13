/**
 * On-demand registration: only `android_load_tools` is registered at load time;
 * an agent loads the tools it needs into its own scope. This mirrors the MCP
 * client's `toolLoading: on-demand` and keeps the 20 full schemas out of every
 * session that never touches Android.
 */
import { registerTools } from '../lib/tools.js'

let failures = 0
function check(condition, message) {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const host = {
  streamFor: async () => ({ start: async () => {}, stop: () => {}, dispose: () => {}, snapshot: () => ({ running: true, subscribers: 1 }) }),
  getActiveSerial: () => '',
  log: { info() {}, warn() {} },
}

// The plugin's registry: everything a session sees before an agent loads more.
const hostTools = new Map()
const tools = {
  register(definition) {
    hostTools.set(definition.name, definition)
    return () => hostTools.delete(definition.name)
  },
}

// One agent's scoped registry: what `agent.ctx.tools.register` reaches.
const agentTools = new Map()
const agent = {
  ctx: {
    tools: {
      register(definition) {
        agentTools.set(definition.name, definition)
        return () => agentTools.delete(definition.name)
      },
    },
  },
}

const listeners = new Map()
const ctx = {
  on(event, listener) {
    listeners.set(event, listener)
    return () => listeners.delete(event)
  },
}

// Eager stays the default: no option registers every tool in the plugin scope.
const eagerHost = new Map()
registerTools(
  {
    register(definition) {
      eagerHost.set(definition.name, definition)
      return () => eagerHost.delete(definition.name)
    },
  },
  host,
)
// The set grows as tools are added; the test must not pin a number that every new
// tool would have to remember to update.
check(eagerHost.size > 15, `eager registers the whole set (${eagerHost.size} tools)`)
check(eagerHost.has('android_devices') && eagerHost.has('android_load_tools') === false, 'eager mode has no loader')

const dispose = registerTools(tools, host, { toolLoading: 'on-demand', ctx })

check(hostTools.size === 1 && hostTools.has('android_load_tools'), 'only the loader is registered eagerly')
check(agentTools.size === 0, 'no android tool is visible before it is loaded')

const loader = hostTools.get('android_load_tools')
const catalog = loader.guidance.text([])
check(
  catalog.includes('android_devices') && catalog.includes('android_tap_text') && catalog.includes('android_build_run'),
  'the catalog lists the whole set',
)
const catalogEntries = (catalog.match(/^- android_/gm) ?? []).length
check(
  catalogEntries === eagerHost.size,
  `the catalog lists exactly the tools eager mode registers (${catalogEntries} vs ${eagerHost.size})`,
)

const first = await loader.execute({ tools: ['android_devices', 'android_processes'] }, { agent })
check(agentTools.has('android_devices') && agentTools.has('android_processes'), 'selected tools join the agent scope')
check(!hostTools.has('android_devices'), 'loading does not leak into the host scope')
check(first === 'Loaded: android_devices, android_processes.', `the loader reports what it loaded (${first})`)

const again = await loader.execute({ tools: ['android_devices'] }, { agent })
check(again === 'Already loaded: android_devices.', `a second load is idempotent (${again})`)

let unknown = ''
try {
  await loader.execute({ tools: ['android_nope'] }, { agent })
} catch (error) {
  unknown = String(error.message)
}
check(unknown.includes('android_nope') && agentTools.size === 2, 'an unknown name is refused without loading anything')

let missingAgent = ''
try {
  await loader.execute({ tools: ['android_devices'] }, {})
} catch (error) {
  missingAgent = String(error.message)
}
check(missingAgent !== '', 'a load without an agent is refused')

// Agent disposal drops that agent's loads; the loader itself stays.
listeners.get('agent/disposed')?.({ agent })
check(agentTools.size === 0, 'agent disposal removes its loaded tools')
check(hostTools.has('android_load_tools'), 'the loader survives agent disposal')

dispose()
check(hostTools.size === 0 && agentTools.size === 0, 'unloading removes the loader and loaded tools')

process.exit(failures === 0 ? 0 : 1)
