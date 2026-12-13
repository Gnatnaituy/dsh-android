/**
 * The client's developer surfaces: the log drawer, the device-settings group, the
 * typing strip and the two gestures a phone user expects.
 *
 * All of it lives in one factory bundle (`lib/client.js`) that is loaded by the
 * host's module loader rather than imported, so most checks pin the source — the
 * same technique the other pane tests use. The parts with a geometry budget (the
 * drawer has to fit a ~340px sidebar and only own the strip it covers) are measured
 * in headless Chrome against the real stylesheet.
 *
 * The pure helpers — timestamps, filters, cycle values — are extracted from the
 * bundle and exercised directly, because a time format or a cycle order is a fact
 * about the code that a regex can only pretend to check.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { launchChrome } from './chrome.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const check = (condition, message) => {
  if (!condition) failures += 1
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${message}`)
}

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// ------------------------------------------------------------------ helpers
const helperStart = source.indexOf('// ------------------------------------------------- gestures, logs, settings')
const helperEnd = source.indexOf('// ---------------------------------------------------------------- glyphs')
check(helperStart > 0 && helperEnd > helperStart, 'the gesture/log/settings helpers are extractable from the bundle')
const helpers = new Function(
  source.slice(helperStart, helperEnd) +
    '; return { formatLogTime, logLineMatches, logPackageFilter, logRank, logLineText, formatBytes,' +
    ' formatElapsed, normalizeRotation, deviceSettingHint, cycleIndex, LOG_LEVEL_CHOICES, LOG_POLL_MS, LOG_MAX_LINES,' +
    ' LOG_BOTTOM_PX, LONG_PRESS_MS, DOUBLE_TAP_MS, DOUBLE_TAP_SLOP, DEVICE_SETTING_CYCLES }',
)()

check(helpers.LOG_POLL_MS === 800, 'the drawer polls every 800 ms')
check(helpers.LOG_MAX_LINES === 400, 'the drawer keeps at most 400 lines')
check(helpers.LOG_BOTTOM_PX === 24, '24 px from the bottom still counts as following the tail')
check(helpers.LONG_PRESS_MS === 600, 'a long press is 600 ms of a stationary finger')
check(helpers.DOUBLE_TAP_MS === 300, 'a double tap pairs two presses within 300 ms')
check(helpers.DOUBLE_TAP_SLOP === 0.03, 'and within 0.03 of the picture')
check(
  helpers.LOG_LEVEL_CHOICES.join('') === 'VDIWE',
  `the level selector offers V/D/I/W/E (${helpers.LOG_LEVEL_CHOICES.join('')})`,
)

// Timestamps: the drawer prints a clock time, not an epoch.
const sample = new Date(2024, 0, 2, 3, 4, 5, 6).getTime()
check(helpers.formatLogTime(sample) === '03:04:05.006', 'log times print as HH:MM:SS.mmm')
check(helpers.formatLogTime(undefined) === '--:--:--.---', 'a missing timestamp has a placeholder')

// The text filter matches tag or message, case-insensitively, and free text is not
// forwarded as a package name (a host package filter would return nothing for it).
check(helpers.logLineMatches({ tag: 'AndroidRuntime', text: 'FATAL EXCEPTION' }, 'fatal'), 'the filter matches the message')
check(helpers.logLineMatches({ tag: 'AndroidRuntime', text: 'hello' }, 'runtime'), 'the filter matches the tag')
check(!helpers.logLineMatches({ tag: 'SystemUI', text: 'wifi' }, 'battery'), 'a non-matching line is hidden')
check(helpers.logLineMatches({ tag: 'SystemUI', text: 'wifi' }, ''), 'an empty filter keeps everything')
check(helpers.logPackageFilter('com.android.systemui') === 'com.android.systemui', 'a package-shaped filter goes to the host')
check(helpers.logPackageFilter('crash') === '' && helpers.logPackageFilter('') === '', 'free text is filtered locally instead')
check(helpers.logRank('V') === 0 && helpers.logRank('W') === 3, 'levels rank from quietest to loudest')
check(helpers.logRank('E') === 4 && helpers.logRank('F') === 5, 'fatal ranks above error, so E shows crashes')
check(helpers.logRank('A') === 6, 'assert-level lines stay visible above fatal')
check(helpers.logRank('-') === 0 && helpers.logRank('?') === 0, 'unknown levels stay visible')
check(helpers.logLineText({ t: sample, level: 'W', tag: 'ActivityManager', text: 'slow' }) === '03:04:05.006  W  ActivityManager: slow', 'copied lines keep the printed format')
check(helpers.formatBytes(512) === '512 B' && helpers.formatBytes(1536) === '1.5 KB' && helpers.formatBytes(5 * 1024 * 1024) === '5.0 MB', 'recording sizes are human-readable')
check(helpers.formatElapsed(0) === '00:00' && helpers.formatElapsed(12) === '00:12', 'the REC badge counts seconds')
check(helpers.formatElapsed(75) === '01:15' && helpers.formatElapsed(3600) === '60:00', 'and rolls over into minutes')

// Settings: every cycle and every hint.
check(helpers.DEVICE_SETTING_CYCLES.nightMode.join(',') === 'auto,yes,no', '夜间模式 cycles auto → yes → no')
check(helpers.DEVICE_SETTING_CYCLES.fontScale.join(',') === '0.85,1,1.15,1.3', '字体缩放 cycles the four scales')
check(helpers.DEVICE_SETTING_CYCLES.density.join(',') === '0,420,480,560', '显示密度 cycles default and three densities')
check(helpers.DEVICE_SETTING_CYCLES.animations.join(',') === '1,0.5,0', '动画缩放 cycles 1 → 0.5 → 0')
check(helpers.DEVICE_SETTING_CYCLES.rotation.join(',') === 'auto,0,1,2,3', 'rotation cycles auto/0/90/180/270')
check(helpers.cycleIndex('nightMode', 'yes') === 1, 'the current value selects the cycle position')
check(helpers.cycleIndex('rotation', 2) === 3, 'a numeric rotation maps onto the cycle')
check(helpers.cycleIndex('rotation', '180') === 0, 'an out-of-cycle value degrades to the first step')
check(helpers.deviceSettingHint('nightMode', 'yes') === '开', 'the hint is the current value (night mode)')
check(helpers.deviceSettingHint('nightMode', 'off') === '自动', 'an unknown value still gets a label')
check(helpers.deviceSettingHint('fontScale', 1.15) === '1.15×', 'the hint is the current value (font scale)')
check(helpers.deviceSettingHint('density', 0) === '默认', 'density 0 reads as 默认, not as a number')
check(helpers.deviceSettingHint('animations', 0) === '0×', 'animation scale 0 reads as 0×')
check(helpers.deviceSettingHint('rotation', 3) === '270°', 'rotation 3 reads as 270°')
check(helpers.deviceSettingHint('rotation', 'auto') === '自动', 'rotation auto reads as 自动')
check(helpers.deviceSettingHint('stayAwake', true) === '开' && helpers.deviceSettingHint('stayAwake', false) === '关', '保持唤醒 reads as 开/关')

// --------------------------------------------------------------- log drawer
for (const [name, pattern] of [
  ['logsOpen', /var \[logsOpen, setLogsOpen\] = React\.useState\(false\)/],
  ['logLines', /var \[logLines, setLogLines\] = React\.useState\(\[\]\)/],
  ['logCursor', /var \[logCursor, setLogCursor\] = React\.useState\(0\)/],
  ['logLevel', /var \[logLevel, setLogLevel\] = React\.useState\('V'\)/],
  ['logFilter', /var \[logFilter, setLogFilter\] = React\.useState\(''\)/],
  ['logPaused', /var \[logPaused, setLogPaused\] = React\.useState\(false\)/],
  ['logAtBottom', /var \[logAtBottom, setLogAtBottom\] = React\.useState\(true\)/],
]) {
  check(pattern.test(source), `the drawer keeps ${name} in state`)
}

check(
  /invoke\('log\.tail', \{/.test(source) &&
    /cursor: logCursorRef\.current/.test(source) &&
    /minLevel: logLevel/.test(source) &&
    /package: logPackageFilter\(logFilter\)/.test(source) &&
    /limit: LOG_LIMIT/.test(source),
  'each poll tails from the current cursor with the level, filter and page limit',
)
check(
  /setTimeout\(tick, LOG_POLL_MS\)/.test(source),
  'the next poll is scheduled after the previous answer, at 800 ms',
)
check(
  /if \(!logsOpen \|\| logPaused \|\| logReady !== true \|\| logReadyRef\.current !== true \|\| activeSerial === ''\) return undefined/.test(source),
  'a closed, paused or unattached drawer does not poll',
)
check(
  /if \(visibleRef\.current !== true\) \{/.test(source),
  'a hidden pane skips the poll and resumes when shown, using the existing visibility ref',
)
check(
  /invoke\('log\.start', \{ serial: serial \}\)/.test(source) &&
    /logCursorRef\.current = 0/.test(source) &&
    /setLogLines\(\[\]\)/.test(source),
  'opening starts the tail and resets cursor and lines',
)
check(
  /invoke\('log\.stop', \{ serial: serial \}\)\.catch\(\(\) => \{\}\)/.test(source),
  'closing or unmounting stops the host-side tail (fire and forget)',
)

const pollStart = source.indexOf('if (!logsOpen || logPaused || logReady !== true')
const pollEnd = source.indexOf('}, [logsOpen, logPaused, logReady, activeSerial, logLevel, logFilter])')
check(pollStart > 0 && pollEnd > pollStart, 'the polling effect is identifiable')
const pollBlock = source.slice(pollStart, pollEnd)
check(
  (pollBlock.match(/setLogLines\(/g) || []).length === 1,
  'one setLogLines per poll — never one per line',
)
check(/current\.concat\(incoming\)/.test(pollBlock), 'a poll appends its whole page in one update')
check(
  /next\.length > LOG_MAX_LINES \? next\.slice\(next\.length - LOG_MAX_LINES\) : next/.test(pollBlock),
  'older lines are dropped once 400 are held',
)
check(/Number\(answer\.dropped\) > 0\) setLogDropped/.test(pollBlock), 'a dropped-lines count arrives from the host')
check(/if \(cancelled \|\| answer === null \|\| answer\.ok !== true\) return/.test(pollBlock), 'a failed poll is ignored instead of spamming toasts')

check(/logsOpen \? '关闭日志' : '查看日志'/.test(source), 'the feature menu toggles the drawer by name')
check(/setLogsOpen\(!logsOpen\)/.test(source), 'and flips its state')
check(
  /h\(\s*'button',\s*\{[^}]*className: 'dsh-android-logClose'[^}]*setLogsOpen\(false\)/s.test(source),
  'the drawer header has its own small × close',
)
check(/placeholder: '过滤包名\/文本'/.test(source), 'the filter input says what it filters')
check(/logLineMatches\(line, logFilter\)/.test(source), 'received lines are narrowed by the filter locally too')
check(/logRank\(line && line\.level\) >= minimum/.test(source), 'raising the level hides already-received quieter lines')
check(/line\.level === '-'\) \|\|/.test(source), 'separator lines stay visible at every level, matching the host')
check(/LOG_LEVEL_CHOICES\.forEach/.test(source), 'the level selector offers every level as its own button')
check(/logPaused \? '继续' : '暂停'/.test(source), 'pause turns into resume')
check(
  /navigator\.clipboard\s*\.writeText\(body\)/.test(source) && /已复制 ' \+ logVisible\.length/.test(source),
  'copy writes the visible log text and reports it',
)
check(
  /element\.scrollHeight - element\.scrollTop - element\.clientHeight <= LOG_BOTTOM_PX/.test(source),
  'the scroll handler reads how far the view is from the bottom',
)
check(/view\.scrollTop = view\.scrollHeight/.test(source), 'the view follows the newest line when it is at the bottom')

// The drawer only owns the strip it covers: above it, the picture keeps the pointer.
check(
  /target instanceof Element && target\.closest\('\.dsh-android-logs'\) !== null\) return/.test(source),
  'a wheel over the log body scrolls the log, not the device',
)
check(
  /toast !== '' \? h\('div', \{ className: 'dsh-android-toast' \}, toast\) : null,\s*\n\s*logsDrawer\(\),/.test(source),
  'the drawer is a child of the stage, so its height resolves against the picture',
)

// Stylesheet: the drawer's budget, stacking order and line clipping.
const cssStart = source.indexOf('var STYLE_CSS = [')
const cssEnd = source.indexOf("].join('')", cssStart)
check(cssStart > 0 && cssEnd > cssStart, 'the stylesheet is extractable')
const css = new Function(`return ${source.slice(cssStart + 'var STYLE_CSS = '.length, cssEnd + 1)}`)().join('')
const ruleOf = (selector) => {
  const at = css.indexOf(selector + '{')
  if (at < 0) return ''
  const end = css.indexOf('}', at)
  return end < 0 ? '' : css.slice(at, end + 1)
}
const logsRule = ruleOf('.dsh-android-logs')
const menuRule = ruleOf('.dsh-android-menu')
const barRule = ruleOf('.dsh-android-bar')
const zIndexOf = (rule) => {
  const match = /z-index:(\d+)/.exec(rule)
  return match === null ? -1 : Number(match[1])
}
check(/position:absolute/.test(logsRule), 'the drawer is positioned over the picture')
check(/left:0;right:0;bottom:0/.test(logsRule), 'it spans the bottom of the stage')
check(!/inset:0/.test(logsRule), 'it does not cover the whole stage')
check(/height:min\(38%,260px\)/.test(logsRule), 'its height is min(38%, 260px)')
check(
  zIndexOf(logsRule) > zIndexOf(barRule) && zIndexOf(logsRule) < zIndexOf(menuRule),
  `the drawer stacks above the strip and below the menus (${zIndexOf(logsRule)} between ${zIndexOf(barRule)} and ${zIndexOf(menuRule)})`,
)
const logBodyRule = ruleOf('.dsh-android-logBody')
const logTextRule = ruleOf('.dsh-android-logText')
check(/overflow-x:hidden/.test(logBodyRule) && /overflow-y:auto/.test(logBodyRule), 'the body is its own vertical scroller and cannot widen the drawer')
check(/font-family:ui-monospace/.test(logBodyRule), 'the log body is monospace')
check(/font-size:10px/.test(logBodyRule) || /font-size:10px/.test(ruleOf('.dsh-android-logLine')), 'log lines are 10px')
check(/overflow:hidden/.test(logTextRule) && /text-overflow:ellipsis/.test(logTextRule) && /white-space:nowrap/.test(logTextRule), 'a long line ellipsizes in its own cell')
check(/data-level="W"[^}]*color:#f59e0b/.test(css), 'warnings are amber')
check(/data-level="E"[^}]*color:#ef4444/.test(css) && /data-level="F"[^}]*color:#ef4444/.test(css), 'errors and fatals are red')

// ---------------------------------------------------------- device settings
check(
  /invoke\('device\.settings', \{ serial: activeSerial \}\)/.test(source) &&
    /if \(menu !== 'features' \|\| activeSerial === ''\) return undefined/.test(source),
  'opening the feature menu fetches the device settings once',
)
check(
  /invoke\('device\.set', \{ serial: activeSerial, key: key, value: value \}\)/.test(source),
  'the settings rows call device.set with the explicit key and value',
)
for (const key of ['nightMode', 'fontScale', 'density', 'animations', 'rotation']) {
  check(new RegExp(`cycleDeviceSetting\\('${key}'\\)`).test(source), `the ${key} row cycles its values through the host`)
}
check(/toggleDeviceSetting\('stayAwake'\)/.test(source), '保持唤醒 toggles a boolean through the host')
const featureStart = source.indexOf('function featureMenu()')
const featureEnd = source.indexOf('function deviceMenu()')
const featureBlock = source.slice(featureStart, featureEnd)
check(featureStart > 0 && featureEnd > featureStart, 'the feature menu is identifiable')
check(
  featureBlock.indexOf("}, '屏幕'))") >= 0 &&
    featureBlock.indexOf("}, '设备'))") > featureBlock.indexOf("}, '屏幕'))"),
  'the 设备 group follows the 屏幕 group',
)
for (const [label, key] of [
  ['夜间模式', 'nightMode'],
  ['字体缩放', 'fontScale'],
  ['显示密度', 'density'],
  ['动画缩放', 'animations'],
  ['竖屏/横屏', 'rotation'],
  ['保持唤醒', 'stayAwake'],
]) {
  check(new RegExp(`label: '${label}'`).test(featureBlock) && featureBlock.indexOf(`key: '${key}'`) >= 0, `the menu has a ${label} row`)
}
check(featureBlock.indexOf("key: 'record'") >= 0 && /label: recording \? '停止录屏' : '录屏'/.test(featureBlock), 'the menu has a 录屏 row')
check(/hint: deviceSettingHint\('nightMode', settings\.nightMode\)/.test(featureBlock), 'a settings row shows its current value as the hint')
check(/var noDevice = activeSerial === ''/.test(featureBlock), 'the settings group knows when there is no device')
check((featureBlock.match(/disabled: noDevice/g) || []).length >= 7, 'every settings and recording row is disabled without a device')
check(/disabled: options\.disabled === true/.test(source), 'menu rows can be disabled at all')
check(/\.dsh-android-menuItem:disabled\{/.test(css), 'a disabled row looks unavailable')
const setStart = source.indexOf('function setDeviceSetting(key, value)')
const setEnd = source.indexOf('function cycleDeviceSetting(key)')
check(setStart > 0 && setEnd > setStart, 'the settings setter is identifiable')
const setBlock = source.slice(setStart, setEnd)
check(/answer\.ok !== true/.test(setBlock) && /flash\(\(answer && answer\.error\) \|\| '设置失败'\)/.test(setBlock), 'a rejected device.set surfaces the host error')
check(
  setBlock.indexOf("flash((answer && answer.error) || '设置失败')") < setBlock.indexOf('setDeviceSettings('),
  'and returns before the local state is touched',
)
check(/var applied = answer\.value === undefined \? value : answer\.value/.test(setBlock), 'the hint follows the value the host applied')

// Recording and streaming are mutually exclusive: Android has one screen recorder
// and the host has one encoder, so a recording has to run with the stream down.
const streamEffectStart = source.indexOf('// Open (or re-open) the stream whenever the chosen device changes.')
const streamEffectEnd = source.indexOf('}, [activeSerial, hostOrigin, detachedSerial, recording, streamEpoch])')
check(streamEffectStart > 0 && streamEffectEnd > streamEffectStart, 'the stream effect is identifiable')
const streamEffectBlock = source.slice(streamEffectStart, streamEffectEnd)
check(
  /if \(recording === true\) \{/.test(streamEffectBlock) &&
    /streamRef\.current\.close\(\)/.test(streamEffectBlock) &&
    /invoke\('stream\.stop', \{ serial: activeSerial \}\)/.test(streamEffectBlock),
  'a live recording keeps the stream closed and stops the host encoder',
)
check(
  /\[activeSerial, hostOrigin, detachedSerial, recording, streamEpoch\]/.test(source),
  'the stream effect depends on recording and the retry epoch',
)
check(/setState\(\{ phase: 'recording' \}\)/.test(streamEffectBlock), 'the pane enters a recording phase with no stream')

const startRecStart = source.indexOf('function startRecording()')
const startRecEnd = source.indexOf('/** Stop recording and tell the user where the file landed')
check(startRecStart > 0 && startRecEnd > startRecStart, 'the recording start handler is identifiable')
const startRecBlock = source.slice(startRecStart, startRecEnd)
check(/invoke\('record\.start', \{ serial: serial \}\)/.test(startRecBlock), '录屏 starts a host recording')
check(
  startRecBlock.indexOf('streamRef.current.close()') >= 0 &&
    startRecBlock.indexOf("invoke('stream.stop'") > startRecBlock.indexOf('streamRef.current.close()') &&
    startRecBlock.indexOf("invoke('stream.stop'") < startRecBlock.indexOf("invoke('record.start'"),
  'the stream is closed and stopped before the recorder starts',
)
check(
  /flash\(\(answer && answer\.error\) \|\| '开始录屏失败'\)[\s\S]{0,260}?setStreamEpoch\(\(current\) => current \+ 1\)/.test(startRecBlock),
  'a refused record.start reopens the stream and reports why',
)
check(/recordingRef\.current = true/.test(startRecBlock) && /recordSerialRef\.current = serial/.test(startRecBlock), 'a live recording remembers its device')

const stopRecStart = source.indexOf('function stopRecording()')
const stopRecEnd = source.indexOf('/** Drop the lines on screen')
check(stopRecStart > 0 && stopRecEnd > stopRecStart, 'the recording stop handler is identifiable')
const stopRecBlock = source.slice(stopRecStart, stopRecEnd)
check(/invoke\('record\.stop', \{ serial: serial \}\)/.test(stopRecBlock), 'and stops it')
check(
  /flash\(\(answer && answer\.error\) \|\| '停止录屏失败'\)/.test(stopRecBlock) &&
    stopRecBlock.indexOf('setRecording(false)') > stopRecBlock.indexOf("invoke('record.stop'"),
  'a failed stop is reported and keeps the recording state',
)
check(/recordingRef\.current = false/.test(stopRecBlock) && /recordSerialRef\.current = ''/.test(stopRecBlock), 'a finished recording clears its bookkeeping')
check(
  /录屏已保存：' \+ path \+ '（' \+ formatBytes\(answer\.bytes\)/.test(stopRecBlock),
  'stopping reports the file path and its size in a toast',
)
check(
  /recording\s*\?\s*h\([\s\S]{0,200}?className: 'dsh-android-rec'[\s\S]{0,260}?'REC ' \+ formatElapsed\(recordElapsed\)/.test(source),
  'a REC mm:ss badge shows while recording',
)
check(
  /\.dsh-android-rec\{[^}]*top:8px;left:10px/.test(css) && /\.dsh-android-recDot\{[^}]*background:#ef4444/.test(css),
  'the REC badge sits top-left with a red dot, away from the top-right HUD',
)
check(/recording: '录屏中（串流已暂停）'/.test(source), 'the details popover names the recording phase')
check(/label: recording \? '停止录屏' : '录屏'/.test(source), 'the row becomes 停止录屏 while recording')
check(/if \(!recording\) return undefined/.test(source) && /setInterval\(tick, 1000\)/.test(source), 'the elapsed hint ticks once a second, only while recording')
check(/hint: recording \? recordElapsed \+ 's' : '保存到设备'/.test(source), 'the recording row shows elapsed seconds')
check(
  /if \(recordingRef\.current\) \{[\s\S]{0,200}?invoke\('record\.stop'/.test(source),
  'an unmount stops a live recording, targeting the device it belongs to',
)

// ------------------------------------------------------------------ typing
check(/placeholder: '输入文字（中文需装 ADBKeyboard）'/.test(source), 'the typing hint names ADBKeyboard for Chinese')
check(/sendKey\('enter'\)/.test(source), 'the typing strip can send Enter')
check(/sendKey\('del'\)/.test(source), 'the typing strip can send Backspace')
check(/navigator\.clipboard\s*\.readText\(\)/.test(source), 'paste reads the clipboard')
check(/无法读取剪贴板，请检查权限/.test(source), 'a refused clipboard read is explained')
check(/setText\(\(current\) => \(current === '' \? value : current \+ value\)\)/.test(source), 'pasted text lands in the field')
check(/className: 'dsh-android-typeInput'/.test(source) && /\.dsh-android-typeInput\{[^}]*flex:1 1 auto/.test(css), 'the typing input is a class, not an inline style')
const typingStart = source.indexOf('        typing\n          ? h(')
const typingEnd = source.indexOf('          : null,\n        featureMenu()')
const typingBlock = source.slice(typingStart, typingEnd)
check(typingStart > 0 && typingEnd > typingStart, 'the typing row is identifiable')
check(!/style:/.test(typingBlock), 'the typing row carries no inline styles')
check((typingBlock.match(/className: 'dsh-android-btn'/g) || []).length === 4, 'the typing row has four compact buttons (enter/backspace/paste/send)')

// --------------------------------------------------------- picture gestures
check(/var LONG_PRESS_MS = 600/.test(source), 'the long-press threshold is a named constant')
check(/var DOUBLE_TAP_MS = 300/.test(source), 'the double-tap window is a named constant')
check(/var DOUBLE_TAP_SLOP = 0\.03/.test(source), 'the double-tap slop is a named constant')
check(/setTimeout\(beginLongPress, LONG_PRESS_MS\)/.test(source), 'holding still for 600 ms starts a long press')
check(
  /if \(gesture\.armed \|\| gesture\.ended \|\| gesture\.longPress\) return/.test(source),
  'the normal arm path cannot take a gesture the long press owns',
)
check(
  /if \(gesture\.ended \|\| !gesture\.armed \|\| gesture\.longPress\) return/.test(source) &&
    /if \(gesture\.longPress\) return/.test(source),
  'a long press forwards no moves and ignores jitter',
)
const finishStart = source.indexOf('function finish(cancelled)')
const finishEnd = source.indexOf('function onUp()')
const finishBlock = source.slice(finishStart, finishEnd)
check(finishStart > 0 && finishEnd > finishStart, 'the gesture finish is identifiable')
check(
  finishBlock.indexOf('if (gesture.longPress) {') >= 0 &&
    finishBlock.indexOf('if (gesture.longPress) {') < finishBlock.indexOf('if (!gesture.armed) {'),
  'the long press is handled before the tap/drag paths',
)
const longBranch = finishBlock.slice(finishBlock.indexOf('if (gesture.longPress) {'), finishBlock.indexOf('if (!gesture.armed) {'))
check(
  /invoke\('input\.drag\.end'/.test(longBranch) && !/input\.drag\.move/.test(longBranch) && /return/.test(longBranch),
  'the long press lifts the finger itself and returns — one owner of the gesture',
)
check(
  /if \(gesture\.holdTimer !== null\) \{[\s\S]{0,120}clearTimeout\(gesture\.holdTimer\)/.test(source),
  'moving past the threshold retires the long-press timer instead of freezing the drag',
)
check(
  /lastTapRef\.current = \{ at: performance\.now\(\), x: gesture\.start\.x, y: gesture\.start\.y \}/.test(source),
  'a finished tap is remembered for the double-tap window',
)
check(
  /if \(!cancelled && !gesture\.moved\) \{/.test(source) && /gesture\.moved = true/.test(source),
  'any stationary release counts as a tap, even when the 40 ms arm already made it a drag',
)
check(
  /performance\.now\(\) - previousTap\.at <= DOUBLE_TAP_MS/.test(source) &&
    /Math\.hypot\(start\.x - previousTap\.x, start\.y - previousTap\.y\) <= DOUBLE_TAP_SLOP/.test(source),
  'a second press inside the window and the slop is a double tap',
)
const downStart = source.indexOf('function onPointerDown(event)')
const tapBranchEnd = source.indexOf('if (wheelRef.current.active) endWheel(serial)')
const downBlock = source.slice(downStart, tapBranchEnd)
check(downStart > 0 && tapBranchEnd > downStart, 'the pointer-down handler is identifiable')
const tapAt = downBlock.indexOf("invoke('input.tap'")
check(
  downBlock.indexOf('previousTap !== null') >= 0 &&
    tapAt > downBlock.indexOf('previousTap !== null') &&
    downBlock.indexOf('return', tapAt) > tapAt &&
    downBlock.indexOf('return', tapAt) - tapAt < 400 &&
    !/setTimeout/.test(downBlock),
  'the second tap is sent immediately, before any gesture or arm timer exists',
)
check(/if \(wheelRef\.current\.active\) endWheel\(serial\)/.test(source), 'a pointer press takes the touch over from a wheel gesture')
check(/var point = gesture\.longPress \? gesture\.start : gesture\.latest/.test(source), 'an unmount lifts a long press where it began')
check(
  /Math\.abs\(at\.x - start\.x\) > DRAG_MOVE_THRESHOLD/.test(source) && /if \(!gesture\.armed\) arm\(\)/.test(source),
  'movement past 0.004 still arms the drag immediately',
)
check(/var DRAG_ARM_MS = 40/.test(source) && /setTimeout\(arm, DRAG_ARM_MS\)/.test(source), 'the 40 ms arm delay still exists for taps that become drags')
check(/WHEEL_IDLE_MS/.test(source) && /wheelScrollBy\(pixelsX, pixelsY\)/.test(source), 'wheel gestures are untouched')

// ------------------------------------------------------- drawer geometry
const lines = []
for (let i = 0; i < 24; i += 1) {
  lines.push(
    `<div class="dsh-android-logLine" data-level="I"><span class="dsh-android-logTime">12:00:${String(i).padStart(2, '0')}.000</span><span class="dsh-android-logLevel">I</span><span class="dsh-android-logText">ActivityManager: start proc ${i}</span></div>`,
  )
}
const longText = 'E AndroidRuntime: FATAL EXCEPTION: main ' + 'x'.repeat(600)
lines.unshift(
  `<div class="dsh-android-logLine" data-level="E" id="long"><span class="dsh-android-logTime">12:00:00.000</span><span class="dsh-android-logLevel">E</span><span class="dsh-android-logText">${longText}</span></div>`,
)
const levelButtons = ['V', 'D', 'I', 'W', 'E']
  .map((level) => `<button type="button" class="dsh-android-logLevelBtn"${level === 'V' ? ' data-on="true"' : ''}>${level}</button>`)
  .join('')

const page = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root{--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#eee;--dsw-alias-label-primary:#111;
        --dsw-alias-label-secondary:#555;--dsw-alias-label-caption:#777;--dsw-alias-border-l1:#e6e6e6;
        --dsw-alias-border-l3:#d0d0d0;--dsw-alias-interactive-bg-hover:#f2f2f2;--dsw-font-family:system-ui}
  body{margin:0;background:#fff}
${css}
</style></head><body>
<div class="dsh-android-pane" id="pane" style="width:344px;height:720px">
  <div class="dsh-android-bar">
    <button type="button" class="dsh-android-device"><span class="dsh-android-deviceName">PKB110</span></button>
    <button type="button" class="dsh-android-btn">↩</button>
    <button type="button" class="dsh-android-btn">⌂</button>
  </div>
  <div class="dsh-android-bar" id="typing">
    <input type="text" class="dsh-android-typeInput" placeholder="输入文字（中文需装 ADBKeyboard）">
    <button type="button" class="dsh-android-btn" title="回车">⏎</button>
    <button type="button" class="dsh-android-btn" title="退格">⌫</button>
    <button type="button" class="dsh-android-btn" title="粘贴剪贴板文字">粘贴</button>
    <button type="button" class="dsh-android-btn">发送</button>
  </div>
  <div class="dsh-android-stage" id="stage" data-bg="panel">
    <div class="dsh-android-shell" data-frame="rounded" style="width:180px;height:520px">
      <canvas class="dsh-android-canvas"></canvas>
    </div>
    <div class="dsh-android-rec" id="rec"><span class="dsh-android-recDot" aria-hidden="true"></span>REC 00:12</div>
    <div class="dsh-android-hud" id="hud">60 fps</div>
    <div class="dsh-android-logs" id="logs" role="log">
      <div class="dsh-android-logHead" id="head">
        <span class="dsh-android-logTitle">日志</span>
        <span class="dsh-android-logDropped">丢弃 12</span>
        <span class="dsh-android-logSpacer"></span>
        <button type="button" class="dsh-android-logClose" title="关闭日志">×</button>
      </div>
      <div class="dsh-android-logTools" id="tools">
        ${levelButtons}
        <input type="text" class="dsh-android-logFilter" placeholder="过滤包名/文本">
        <button type="button" class="dsh-android-logAction">暂停</button>
        <button type="button" class="dsh-android-logAction">清空</button>
        <button type="button" class="dsh-android-logAction">复制</button>
      </div>
      <div class="dsh-android-logBody" id="body">
        ${lines.join('\n        ')}
      </div>
    </div>
  </div>
</div>
<script>
window.__measure = (width, height) => {
  const pane = document.getElementById('pane')
  pane.style.width = width + 'px'
  pane.style.height = height + 'px'
  const stage = document.getElementById('stage')
  const logs = document.getElementById('logs')
  const body = document.getElementById('body')
  const head = document.getElementById('head')
  const tools = document.getElementById('tools')
  const longLine = document.getElementById('long')
  const longTextCell = longLine.querySelector('.dsh-android-logText')
  const typing = document.getElementById('typing')
  const typingInput = typing.querySelector('.dsh-android-typeInput')
  const rec = document.getElementById('rec')
  const hud = document.getElementById('hud')
  const p = pane.getBoundingClientRect()
  const s = stage.getBoundingClientRect()
  const l = logs.getBoundingClientRect()
  const b = body.getBoundingClientRect()
  const t = longTextCell.getBoundingClientRect()
  const rr = rec.getBoundingClientRect()
  const hd = hud.getBoundingClientRect()
  // A point above the drawer is still the picture, not the console.
  const above = document.elementFromPoint(Math.round(s.left + s.width / 2), Math.round(s.top + 6))
  const inside = document.elementFromPoint(Math.round(l.left + l.width / 2), Math.round(l.top + l.height / 2))
  return {
    pane: { left: Math.round(p.left), right: Math.round(p.right), width: Math.round(p.width) },
    stage: { top: Math.round(s.top), bottom: Math.round(s.bottom), height: Math.round(s.height), width: Math.round(s.width) },
    drawer: { left: Math.round(l.left), right: Math.round(l.right), bottom: Math.round(l.bottom), height: Math.round(l.height), width: Math.round(l.width) },
    headOverflow: head.scrollWidth - head.clientWidth,
    toolsOverflow: tools.scrollWidth - tools.clientWidth,
    drawerOverflowX: logs.scrollWidth - logs.clientWidth,
    paneOverflowX: pane.scrollWidth - pane.clientWidth,
    bodyOverflowX: body.scrollWidth - body.clientWidth,
    typingOverflow: typing.scrollWidth - typing.clientWidth,
    typingInputWidth: Math.round(typingInput.getBoundingClientRect().width),
    rec: { left: Math.round(rr.left), right: Math.round(rr.right), top: Math.round(rr.top), bottom: Math.round(rr.bottom) },
    hud: { left: Math.round(hd.left), right: Math.round(hd.right), top: Math.round(hd.top), bottom: Math.round(hd.bottom) },
    recOverlapsHud: !(rr.right <= hd.left || hd.right <= rr.left || rr.bottom <= hd.top || hd.bottom <= rr.top),
    recInsidePane: rr.left >= p.left - 1 && rr.right <= p.right + 1,
    longEllipsizes: longTextCell.scrollWidth > longTextCell.clientWidth,
    longStaysInside: Math.round(t.right) <= Math.round(b.right) + 1,
    pictureGetsPointer: above !== null && !logs.contains(above),
    drawerGetsPointer: inside !== null && logs.contains(inside),
  }
}
</script></body></html>`

const pagePath = join(tmpdir(), `dsh-android-client-dev-${process.pid}.html`)
writeFileSync(pagePath, page)

const browser = await launchChrome()
if (browser === undefined) {
  console.log('SKIP: no Chrome/Chromium available for the drawer geometry check')
  console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
  process.exit(failures === 0 ? 0 : 1)
}
try {
  await browser.navigate(pagePath)
  for (const width of [320, 344, 360]) {
    for (const height of [720, 520]) {
      const measured = JSON.parse(await browser.evaluate(`JSON.stringify(__measure(${width}, ${height}))`))
      const label = `${width}×${height}`
      check(measured.drawer.left >= measured.pane.left - 1, `${label}: the drawer starts inside the pane`)
      check(measured.drawer.right <= measured.pane.right + 1, `${label}: the drawer ends inside the pane`)
      check(Math.abs(measured.drawer.bottom - measured.stage.bottom) <= 1, `${label}: the drawer sits on the stage's bottom edge`)
      check(
        measured.drawer.height <= Math.floor(measured.stage.height * 0.4) + 1,
        `${label}: the drawer is at most 40% of the stage (${measured.drawer.height}/${measured.stage.height})`,
      )
      check(measured.drawer.height <= 261, `${label}: the drawer never exceeds its 260px cap (${measured.drawer.height})`)
      check(measured.headOverflow <= 1, `${label}: the header row does not overflow (${measured.headOverflow}px)`)
      check(measured.toolsOverflow <= 1, `${label}: the header controls row does not overflow (${measured.toolsOverflow}px)`)
      check(measured.bodyOverflowX <= 1, `${label}: a long line does not widen the log body (${measured.bodyOverflowX}px)`)
      check(measured.drawerOverflowX <= 1, `${label}: a long line does not widen the drawer (${measured.drawerOverflowX}px)`)
      check(measured.paneOverflowX <= 1, `${label}: the drawer does not widen the pane (${measured.paneOverflowX}px)`)
      check(measured.typingOverflow <= 1, `${label}: the typing strip fits the pane (${measured.typingOverflow}px overflow)`)
      check(measured.typingInputWidth >= 80, `${label}: the typing input keeps a usable width (${measured.typingInputWidth}px)`)
      check(measured.recInsidePane, `${label}: the REC badge stays inside the pane`)
      check(!measured.recOverlapsHud, `${label}: the REC badge never overlaps the HUD`)
      check(measured.longEllipsizes, `${label}: a long log line ellipsizes`)
      check(measured.longStaysInside, `${label}: the ellipsized text stays inside the body`)
      check(measured.pictureGetsPointer, `${label}: the picture above the drawer still receives pointer events`)
      check(measured.drawerGetsPointer, `${label}: the drawer itself is hit-testable`)
    }
  }
} finally {
  browser.close()
}

console.log(failures === 0 ? 'PASS' : `${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
