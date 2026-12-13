/**
 * A headless Chrome for the layout tests.
 *
 * The existing tests each started Chrome on a fixed debug port with a fixed profile
 * directory. That breaks in two ways: a leftover browser from a failed run holds the
 * port, so the next run attaches to the *old* page and reports a nonsense error, and
 * a test that throws never kills the browser it started. This helper asks Chrome for
 * a port of its own (`--remote-debugging-port=0`), reads it back from
 * `DevToolsActivePort`, and always cleans up.
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
]

/** @returns {string|undefined} a usable Chrome binary. */
export function findChrome() {
  return CANDIDATES.find((candidate) => {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  })
}

/**
 * Launch a headless browser and connect to it over CDP.
 * @param {object} [options] - `{windowSize}`.
 * @returns {Promise<{send: Function, evaluate: Function, navigate: Function, close: Function}|undefined>} the session.
 */
export async function launchChrome(options = {}) {
  const chromePath = findChrome()
  if (chromePath === undefined) return undefined
  // A previous run that was killed (or a test that threw) can leave a browser behind;
  // those keep CPU and can hold a port. They are ours by the profile directory name.
  if (process.platform !== 'win32') {
    try {
      execFileSync('pkill', ['-f', 'dsh-android-chrome-'], { stdio: 'ignore' })
    } catch {
      /* nothing to clean */
    }
  }
  const profile = mkdtempSync(join(tmpdir(), 'dsh-android-chrome-'))
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-gpu',
      `--window-size=${options.windowSize ?? '1200,900'}`,
      'about:blank',
    ],
    // A process group of its own: Chrome forks a zygote and renderers, and killing
    // only the parent leaves them running (and holding the profile) behind it.
    { stdio: 'ignore', detached: true },
  )
  // The port file appears once the browser is listening; it is the only reliable way
  // to find a port that was chosen for us.
  const portFile = join(profile, 'DevToolsActivePort')
  let port = 0
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (existsSync(portFile)) {
      const first = readFileSync(portFile, 'utf8').split('\n')[0].trim()
      if (/^\d+$/.test(first)) {
        port = Number(first)
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (port === 0) {
    child.kill('SIGKILL')
    rmSync(profile, { recursive: true, force: true })
    return undefined
  }
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const target = list.find((entry) => entry.type === 'page')
  const websocket = new WebSocket(target.webSocketDebuggerUrl)
  let id = 0
  const pending = new Map()
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const next = ++id
      pending.set(next, resolve)
      websocket.send(JSON.stringify({ id: next, method, params }))
    })
  websocket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result)
      pending.delete(message.id)
    }
  }
  await new Promise((resolve, reject) => {
    websocket.onopen = resolve
    websocket.onerror = reject
  })
  await send('Page.enable')
  await send('Runtime.enable')

  /** Close the browser and remove its profile. Safe to call twice. */
  const close = () => {
    try {
      websocket.close()
    } catch {
      /* already closed */
    }
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      /* a locked file is not worth failing for */
    }
  }

  return {
    send,
    close,
    /** Load a file URL and wait for the document to be complete. */
    navigate: async (path) => {
      await send('Page.navigate', { url: 'file://' + path })
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const state = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true })
        if (state.result?.value === 'complete') return
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    },
    /** Evaluate an expression in the page and return its value. */
    evaluate: async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      }
      return result.result.value
    },
  }
}
