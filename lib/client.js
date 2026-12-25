/**
 * Client half of dsh-android.
 *
 * One surface: a `device` tab type in DSH's native right sidebar, showing a live
 * H.264 stream and letting the user drive the device by hand while the agent
 * drives it by tool.
 *
 * The toolbar is deliberately small. Everything that is not a plain tap or drag
 * lives behind one **feature button** whose dropdown holds both the actions (key
 * events, screenshot, UI tree, text) *and* the display options (connection,
 * dimmed screen, quality, fit mode, frame/border treatment, background, stats).
 * Merging them is what keeps the strip to a single row at panel width, and the
 * choice is persisted, so a pane reopened later looks the way it was left.
 *
 * The stream itself is `H264Stream`, defined in this file: the host's raw H.264
 * arrives over a WebSocket (or the `fetch` fallback) and a WebCodecs
 * `VideoDecoder` paints it. Nothing here decodes PNGs or polls screenshots.
 */
window.__ModuleLoader__.load({
  id: 'dsh-android',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    'use strict'

    var React = require('react')
    var h = React.createElement

    /** Package id: the loader entry and the host route prefix. */
    var PLUGIN_ID = 'dsh-android'
    /** The host's command surface. */
    var INVOKE = '/dsh-android/invoke'
    /** The tab implementation id and slot key. */
    var TYPE_ID = 'dsh-android'
    /** This tab type's kind — distinct from the stock `browser`, so both can live. */
    var KIND = 'android-device'
    /** The tab's fallback title. */
    var TAB_TITLE = 'Android 设备'
    /** Persisted display preferences. */
    var PREFS_KEY = 'dsh-android:display'
    /** Persisted device choice. */
    var DEVICE_KEY = 'dsh-android:serial'

    var STYLE_ID = 'dsh-android-style'

    /**
     * The display options — the half of the feature dropdown that used to be a
     * separate control. Each is a closed set, so the menu is a list of radios.
     */
    var DISPLAY_OPTIONS = [
      {
        group: '画面适配',
        key: 'fit',
        choices: [
          { value: 'contain', label: '适应窗口', hint: '完整显示，留黑边' },
          { value: 'width', label: '宽度铺满', hint: '按宽度缩放，可上下滚动' },
          { value: 'actual', label: '原始像素', hint: '1:1，超过时滚动' },
        ],
      },
      {
        group: '画质',
        key: 'quality',
        choices: [
          { value: 'auto', label: '自动', hint: '跟随窗口物理像素' },
          { value: '720', label: '720 宽', hint: '省带宽' },
          { value: '1080', label: '1080 宽', hint: '更清晰' },
          { value: 'native', label: '原生', hint: '设备全分辨率' },
        ],
      },
      {
        group: '设备边框',
        key: 'frame',
        choices: [
          { value: 'none', label: '无边框', hint: '纯画面' },
          { value: 'rounded', label: '圆角', hint: '手机外形的圆角' },
          { value: 'device', label: '手机外框', hint: '带听筒与按钮的外壳' },
        ],
      },
      {
        group: '背景',
        key: 'background',
        choices: [
          { value: 'panel', label: '跟随面板', hint: '使用 DSH 底色' },
          { value: 'checker', label: '棋盘', hint: '透明区域可辨' },
          { value: 'black', label: '纯黑', hint: '突出画面' },
        ],
      },
      {
        group: '信息',
        key: 'stats',
        choices: [
          { value: 'off', label: '不显示', hint: '' },
          { value: 'fps', label: '帧率', hint: '解码后每秒帧数' },
          { value: 'full', label: '详细', hint: '帧率、码率、丢帧、延迟' },
        ],
      },
    ]

    /** Defaults: what a phone-shaped panel wants to look like first. */
    var DEFAULT_PREFS = { fit: 'contain', frame: 'rounded', background: 'panel', stats: 'fps', quality: 'auto' }

    /**
     * How far a wheel or trackpad event should move the finger, in device pixels.
     *
     * A wheel reports in lines or pages on some platforms and in pixels on others,
     * so the delta mode is normalised first. The gain then decides how much screen
     * travel one reported pixel buys: a Mac trackpad sends many small deltas and a
     * notched mouse a few large ones, and this makes both feel like the same swipe.
     * @param {number} deltaY - the event's vertical delta.
     * @param {number} deltaMode - 0 pixels, 1 lines, 2 pages.
     * @param {number} viewportHeight - the picture height in pixels.
     * @returns {number} device pixels to move, positive downwards.
     */
    function wheelScrollPixels(deltaY, deltaMode, viewportHeight) {
      var unit = deltaMode === 1 ? 16 : deltaMode === 2 ? (viewportHeight > 0 ? viewportHeight : 800) : 1
      return deltaY * unit * 3
    }

    /**
     * The stream width a quality choice asks for.
     *
     * A canvas bitmap only looks sharp while it is at least as large as the pixels
     * it is drawn into, so the target is the picture's on-screen width times the
     * display's pixel ratio — not the panel's CSS width. Encoding wider than that
     * costs bandwidth for nothing the eye can see, and narrower is the softness
     * this exists to remove.
     * @param {object} input - the geometry.
     * @param {string} input.quality - `auto`, `native`, or a width as text.
     * @param {number} input.pictureWidth - the picture's CSS width.
     * @param {number} input.pixelRatio - the display's device pixel ratio.
     * @param {number} input.nativeWidth - the device's own width, 0 when unknown.
     * @returns {number} the width to request, always even and sane.
     */
    function streamWidthFor(input) {
      var native = input.nativeWidth > 0 ? input.nativeWidth : 2160
      var wanted
      if (input.quality === 'native') {
        wanted = native
      } else if (input.quality === '720' || input.quality === '1080') {
        wanted = Number(input.quality)
      } else {
        var ratio = input.pixelRatio > 0 ? input.pixelRatio : 1
        wanted = Math.round((input.pictureWidth > 0 ? input.pictureWidth : 360) * ratio)
        // A little headroom absorbs the rounding a browser applies when it snaps
        // the drawn bitmap to device pixels.
        wanted = Math.round(wanted * 1.05)
      }
      // Never below a legible pane, never above the device's own pixels.
      var clamped = Math.max(360, Math.min(native, wanted))
      return clamped % 2 === 0 ? clamped : clamped + 1
    }

    var STYLE_CSS = [
      // `position:relative` is what anchors both dropdowns to the pane. Without it their
// `left:7px` resolves against whatever ancestor happens to be positioned — the
// menu then lines up with the selector only when the pane starts at the panel edge.
'.dsh-android-pane{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family)}',
      '.dsh-android-bar{display:flex;align-items:center;gap:5px;flex:none;min-height:32px;padding:4px 7px;border-bottom:0.5px solid var(--dsw-alias-border-l1);position:relative;z-index:5}',
      '.dsh-android-device{display:flex;align-items:center;gap:5px;flex:1 1 auto;min-width:0;height:24px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;cursor:pointer}',
      '.dsh-android-device:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-android-deviceName{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;flex:1 1 auto;text-align:left}',
      '.dsh-android-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-error-primary)}',
      '.dsh-android-dot[data-live="true"]{background:#22c55e}',
      '.dsh-android-dot[data-live="wait"]{background:#f59e0b}',
      '.dsh-android-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;min-width:24px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;flex:none}',
      '.dsh-android-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-android-btn[data-on="true"]{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}',
      '.dsh-android-btn:disabled{opacity:.4;cursor:default}',
      '.dsh-android-stage{position:relative;flex:1 1 auto;min-height:0;overflow:auto;display:flex;align-items:center;justify-content:center;padding:8px}',
      '.dsh-android-stage[data-bg="checker"]{background-color:#fff;background-image:linear-gradient(45deg,#ddd 25%,transparent 25%),linear-gradient(-45deg,#ddd 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#ddd 75%),linear-gradient(-45deg,transparent 75%,#ddd 75%);background-size:16px 16px;background-position:0 0,0 8px,8px -8px,-8px 0}',
      '.dsh-android-stage[data-bg="black"]{background:#000}',
      '.dsh-android-shell{position:relative;line-height:0;flex:none;margin:auto;box-sizing:content-box}',
      '.dsh-android-shell[data-frame="rounded"]{border-radius:16px;overflow:hidden;box-shadow:0 0 0 1px var(--dsw-alias-border-l3),0 6px 24px rgba(0,0,0,.18)}',
      '.dsh-android-shell[data-frame="device"]{padding:12px;border-radius:28px;background:linear-gradient(160deg,#3a3a3f,#1b1b1e);box-shadow:0 0 0 1px rgba(255,255,255,.08) inset,0 8px 30px rgba(0,0,0,.35)}',
      '.dsh-android-shell[data-frame="device"]::before{content:"";position:absolute;top:5px;left:50%;transform:translateX(-50%);width:36px;height:4px;border-radius:2px;background:rgba(255,255,255,.22)}',
      '.dsh-android-canvas{display:block;max-width:none;background:#000;border-radius:inherit;touch-action:none;cursor:crosshair}',
      '.dsh-android-shell[data-frame="rounded"] .dsh-android-canvas,.dsh-android-shell[data-frame="device"] .dsh-android-canvas{border-radius:14px}',
      '.dsh-android-shell{overflow:hidden}',
      '.dsh-android-canvas{width:100%;height:100%}',
      '.dsh-android-overlay{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:8px;padding:16px;text-align:center;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);pointer-events:none}',
      '.dsh-android-overlay[data-error="true"]{color:var(--dsw-alias-state-error-primary)}',
      '.dsh-android-overlayTitle{font-size:12px;color:var(--dsw-alias-label-primary)}',
      // The manual-disconnect state invites one action. Its reconnect button is the
      // main way back, so it gets a real touch-sized primary control instead of the
      // 24px toolbar outline.
      '.dsh-android-detached{display:flex;flex-direction:column;align-items:center;gap:10px;box-sizing:border-box;width:min(252px,100%);padding:22px 20px 20px;border-radius:18px;border:1px solid rgba(255,255,255,.12);background:rgba(24,24,28,.82);color:rgba(255,255,255,.72);text-align:center;box-shadow:0 18px 48px rgba(0,0,0,.42);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px)}',
      '.dsh-android-detached .dsh-android-overlayTitle{font-size:15px;font-weight:600;letter-spacing:.02em;color:#fff}',
      '.dsh-android-detachedSerial{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:rgba(255,255,255,.62);font-variant-numeric:tabular-nums}',
      '.dsh-android-reconnect{pointer-events:auto;display:inline-flex;align-items:center;justify-content:center;gap:8px;box-sizing:border-box;width:100%;height:46px;margin-top:6px;padding:0 22px;border:0;border-radius:10px;background:var(--dsw-alias-state-business-primary,#2563eb);background-image:none;color:#fff;font:inherit;font-size:14px;font-weight:600;letter-spacing:.02em;cursor:pointer;box-shadow:none;transition:opacity .12s ease}',
      '.dsh-android-reconnect:hover{opacity:.88}',
      '.dsh-android-reconnect:active{opacity:.76}',
      '.dsh-android-reconnect:focus-visible{outline:2px solid rgba(255,255,255,.92);outline-offset:2px}',
      '.dsh-android-reconnectIcon{width:17px;height:17px;flex:none}',
      '.dsh-android-hud{position:absolute;top:8px;right:10px;padding:2px 6px;border-radius:6px;background:rgba(0,0,0,.55);color:#fff;font-size:10px;line-height:1.4;font-variant-numeric:tabular-nums;pointer-events:none;white-space:pre;text-align:left}',
      // The REC badge sits top-left, away from the HUD at top-right: the two are read
      // at a glance and must never be mistaken for each other or overlap.
      '.dsh-android-rec{position:absolute;top:8px;left:10px;display:flex;align-items:center;gap:5px;padding:2px 7px;border-radius:6px;background:rgba(0,0,0,.55);color:#fff;font-size:10px;line-height:1.4;font-variant-numeric:tabular-nums;pointer-events:none;white-space:pre;z-index:12}',
      '.dsh-android-recDot{width:6px;height:6px;border-radius:50%;flex:none;background:#ef4444}',
      '.dsh-android-toast{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);max-width:90%;padding:5px 10px;border-radius:8px;background:rgba(0,0,0,.75);color:#fff;font-size:11px;z-index:20;pointer-events:none}',
      // Anchored per trigger: the device menu opens under the device button on the
      // left, the feature menu under the feature button on the right. Both were
      // `right:6px`, so the device list appeared floating under the wrong control.
      // `border-box` matters: the device menu is sized from the selector's measured
      // width, and a content-box width would add the padding and border on top,
      // leaving the list 14px wider than the control it belongs to.
      '.dsh-android-menu{position:absolute;top:36px;z-index:50;box-sizing:border-box;width:min(250px,calc(100% - 12px));max-height:70vh;overflow-x:hidden;overflow-y:auto;padding:6px;border-radius:10px;border:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);box-shadow:0 10px 32px rgba(0,0,0,.24)}',
      '.dsh-android-menu[data-anchor="left"]{left:7px;width:auto}',
      '.dsh-android-menu[data-anchor="right"]{right:7px}',
      '.dsh-android-menuGroup{padding:4px 4px 2px;font-size:10px;letter-spacing:.02em;color:var(--dsw-alias-label-caption)}',
      '.dsh-android-menuItem{display:flex;align-items:center;gap:7px;width:100%;box-sizing:border-box;padding:5px 7px;border:none;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:left;cursor:pointer}',
      '.dsh-android-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      // A row that cannot act yet (a setting with no device) looks unavailable
      // rather than silently doing nothing when clicked.
      '.dsh-android-menuItem:disabled{opacity:.45;cursor:default}',
      '.dsh-android-menuItem:disabled:hover{background:transparent}',
      '.dsh-android-menuItem[data-selected="true"]{background:var(--dsw-alias-bg-layer-2)}',
      '.dsh-android-menuItem[data-selected="true"] .dsh-android-check{opacity:1}',
      '.dsh-android-check{width:12px;flex:none;opacity:0;color:var(--dsw-alias-state-business-primary);font-size:11px}',
      '.dsh-android-menuLabel{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-android-menuHint{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:var(--dsw-alias-label-caption)}',
      '.dsh-android-menuSep{height:1px;margin:5px 4px;background:var(--dsw-alias-border-l1)}',
      // A per-row action inside the device list: small enough not to compete with
      // the row's selector role, but a real button so it can be clicked on its own.
      '.dsh-android-menuAction{flex:none;padding:1px 6px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:6px;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:10px;line-height:1.4;cursor:pointer}',
      '.dsh-android-menuAction:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      // The details popover is a read-only list rather than a menu: a key column and a
      // right-aligned value column, with numbers in tabular figures so a changing
      // value does not make the row jitter.
      '.dsh-android-details{width:min(268px,calc(100% - 12px));max-height:64vh}',
      // Same hierarchy as the feature menu: a primary label and a caption-sized
      // right-hand value, with the same row padding. The first version made the
      // value the bigger text, which read as a second kind of menu.
      '.dsh-android-detailRow{display:flex;align-items:baseline;gap:8px;padding:5px 7px;border-radius:7px}',
      '.dsh-android-detailRow:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-android-detailKey{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-primary)}',
      '.dsh-android-detailValue{flex:0 1 auto;min-width:0;overflow-wrap:anywhere;text-align:right;font-size:10px;color:var(--dsw-alias-label-caption);font-variant-numeric:tabular-nums}',
      // The typing strip: the same 24px control height as the toolbar, and an input
      // that gives up width before the four buttons do (`min-width:0`) so the row
      // still fits a ~320px sidebar.
      '.dsh-android-typeInput{flex:1 1 auto;min-width:0;height:24px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
      // ------------------------------------------------------------- log drawer
      // The drawer is anchored to the stage (not the pane) so its `min(38%,260px)`
      // height resolves against the picture area it covers. `bottom:0` and the
      // transparent surroundings keep everything above it pointer-transparent:
      // only the strip the drawer owns intercepts clicks.
      '.dsh-android-logs{position:absolute;left:0;right:0;bottom:0;z-index:10;display:flex;flex-direction:column;height:min(38%,260px);box-sizing:border-box;border-top:0.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);box-shadow:0 -6px 18px rgba(0,0,0,.18)}',
      '.dsh-android-logHead{display:flex;align-items:center;gap:4px;flex:none;height:22px;padding:0 6px;border-bottom:0.5px solid var(--dsw-alias-border-l1)}',
      '.dsh-android-logTitle{flex:none;font-size:10px;color:var(--dsw-alias-label-primary)}',
      '.dsh-android-logDropped{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;color:var(--dsw-alias-label-caption)}',
      '.dsh-android-logSpacer{flex:1 1 auto}',
      '.dsh-android-logTools{display:flex;align-items:center;gap:3px;flex:none;padding:3px 6px}',
      '.dsh-android-logLevelBtn{flex:none;width:16px;height:16px;padding:0;border:0.5px solid transparent;border-radius:4px;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:9px;line-height:1;cursor:pointer}',
      '.dsh-android-logLevelBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-android-logLevelBtn[data-on="true"]{border-color:var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.dsh-android-logFilter{flex:1 1 0;min-width:0;height:18px;padding:0 5px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:10px}',
      '.dsh-android-logAction{flex:none;height:18px;padding:0 5px;border:0.5px solid var(--dsw-alias-border-l3);border-radius:5px;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:9px;line-height:1;cursor:pointer}',
      '.dsh-android-logAction:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.dsh-android-logClose{flex:none;width:18px;height:18px;padding:0;border:none;border-radius:5px;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:13px;line-height:1;cursor:pointer}',
      '.dsh-android-logClose:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      // The body is the only scroller, and it scrolls in one direction: a long line
      // ellipsizes in its own text cell instead of widening the drawer or the pane.
      '.dsh-android-logBody{flex:1 1 auto;min-height:0;overflow-x:hidden;overflow-y:auto;padding:2px 6px 4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px}',
      '.dsh-android-logLine{display:flex;align-items:baseline;gap:5px;height:14px;line-height:14px;overflow:hidden;white-space:pre}',
      '.dsh-android-logTime{flex:none;color:var(--dsw-alias-label-caption)}',
      '.dsh-android-logLevel{flex:none;width:8px;text-align:center}',
      '.dsh-android-logText{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-android-logLine[data-level="W"] .dsh-android-logLevel,.dsh-android-logLine[data-level="W"] .dsh-android-logText{color:#f59e0b}',
      '.dsh-android-logLine[data-level="E"] .dsh-android-logLevel,.dsh-android-logLine[data-level="E"] .dsh-android-logText,.dsh-android-logLine[data-level="F"] .dsh-android-logLevel,.dsh-android-logLine[data-level="F"] .dsh-android-logText{color:#ef4444}',
      '.dsh-android-logLine[data-level="D"] .dsh-android-logText,.dsh-android-logLine[data-level="I"] .dsh-android-logText{color:var(--dsw-alias-label-secondary)}',
      '.dsh-android-logEmpty{padding:6px 2px;font-size:10px;color:var(--dsw-alias-label-caption)}',
    ].join('')

    /** Inject the stylesheet once per document. */
    function ensureStyles() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID) !== null) return
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = STYLE_CSS
      document.head.appendChild(style)
    }

    /** @param {string} message - diagnostic text. */
    function logInfo(message) {
      console.info('[' + PLUGIN_ID + '] ' + message)
    }

    /**
     * @returns {object} the persisted display preferences, merged over defaults.
     */
    function loadPrefs() {
      var prefs = Object.assign({}, DEFAULT_PREFS)
      try {
        var stored = window.localStorage.getItem(PREFS_KEY)
        if (typeof stored === 'string' && stored !== '') {
          var parsed = JSON.parse(stored)
          for (var key in DEFAULT_PREFS) {
            if (typeof parsed[key] === 'string') {
              // Only accept a value the menu can represent, so a stale key from
              // an older version cannot leave the pane in a state with no choice
              // selected.
              var option = DISPLAY_OPTIONS.find((entry) => entry.key === key)
              if (option && option.choices.some((choice) => choice.value === parsed[key])) prefs[key] = parsed[key]
            }
          }
        }
      } catch (error) {
        logInfo('读取显示偏好失败，使用默认值')
      }
      return prefs
    }

    /** @param {object} prefs - the preferences to persist. */
    function savePrefs(prefs) {
      try {
        window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
      } catch (error) {
        /* private mode: preferences simply do not persist */
      }
    }

    /** @returns {string} the remembered serial, or ''. */
    function loadSerial() {
      try {
        return window.localStorage.getItem(DEVICE_KEY) || ''
      } catch (error) {
        return ''
      }
    }

    /** @param {string} serial - the device to remember. */
    function saveSerial(serial) {
      try {
        if (serial === '') window.localStorage.removeItem(DEVICE_KEY)
        else window.localStorage.setItem(DEVICE_KEY, serial)
      } catch (error) {
        /* ignore */
      }
    }

    /**
     * Call the host's command surface.
     * @param {string} method - the handler name.
     * @param {object} [params] - its parameters.
     * @returns {Promise<object>} the host's answer.
     */
    function invoke(method, params) {
      return fetch(INVOKE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: method, params: params || {} }),
      })
        .then((response) => response.json())
        .catch((error) => ({ ok: false, error: String((error && error.message) || error) }))
    }

    /**
     * The on-screen size of the device picture.
     *
     * Pure so it can be checked without a DOM: the browser cannot express this
     * with CSS percentages, because the canvas sits in a shrink-to-fit shell
     * inside a centred flex stage — `max-height:100%` has no definite height to
     * resolve against, and `width:100%` resolves against the shell's own content
     * width. That is why "适应窗口" and "宽度铺满" silently did nothing and the raw
     * 720×1582 buffer overflowed the pane. Computing the size from a measured box
     * makes all three modes behave.
     * @param {object} input - the geometry.
     * @param {number} input.videoWidth - the device's coded width.
     * @param {number} input.videoHeight - the device's coded height.
     * @param {number} input.stageWidth - the stage's content width, in CSS pixels.
     * @param {number} input.stageHeight - the stage's content height, in CSS pixels.
     * @param {string} input.fit - `contain`, `width` or `actual`.
     * @param {string} input.frame - `none`, `rounded` or `device`.
     * @returns {{width: number, height: number}|undefined} the size, or undefined
     * while the picture size is still unknown.
     */
    function fitCanvasSize(input) {
      var videoWidth = input.videoWidth
      var videoHeight = input.videoHeight
      var stageWidth = input.stageWidth
      var stageHeight = input.stageHeight
      if (!(videoWidth > 0) || !(videoHeight > 0)) return undefined
      if (!(stageWidth > 0) || !(stageHeight > 0)) return undefined
      // The device frame is a padded bezel around the picture, so its padding is
      // part of the space the shell occupies.
      var pad = input.frame === 'device' ? 12 : 0
      var availableWidth = Math.max(16, stageWidth - pad * 2)
      var availableHeight = Math.max(16, stageHeight - pad * 2)
      var scale
      if (input.fit === 'actual') scale = 1
      else if (input.fit === 'width') scale = availableWidth / videoWidth
      else scale = Math.min(availableWidth / videoWidth, availableHeight / videoHeight)
      return {
        width: Math.max(1, Math.round(videoWidth * scale)),
        height: Math.max(1, Math.round(videoHeight * scale)),
      }
    }

    /** How long a connected stream may go completely silent before it is stalled. */
    var STALL_MS = 3000
    /** How often the stall watchdog looks at the stream. */
    var WATCHDOG_TICK_MS = 1000
    /**
     * How long a press must last before it becomes a drag.
     *
     * Below this, a release is still a click and stays one fast `input tap`;
     * above it the touch is taken over so a long-press reaches the device.
     */
    var DRAG_ARM_MS = 40
    /**
     * How far the pointer must travel before a press becomes a drag.
     *
     * In fractions of the picture: 0.004 is about three pixels on a 720-wide
     * stream, small enough that the picture starts following at once.
     */
    var DRAG_MOVE_THRESHOLD = 0.004
    /**
     * Minimum gap between streamed move events.
     *
     * Each event costs a device-side JVM (~33 ms), so this is the wire rate the
     * device can actually keep up with; sending faster only builds a backlog of
     * touches that have already been superseded.
     */
    var DRAG_THROTTLE_MS = 33
    /**
     * The gap used when touches go through the device-side injector.
     *
     * That path costs ~0.6 ms per event, so the 30 Hz ceiling of the `input`
     * fallback no longer applies: 8 ms follows a 125 Hz mouse without building any
     * backlog. The host reports which backend is live after the pane attaches.
     */
    var DRAG_THROTTLE_FAST_MS = 8

    /**
     * How long the wheel may go quiet before its synthesized drag is lifted.
     *
     * Long enough to bridge gaps between trackpad events, short enough that the
     * device does not sit with a finger held down between separate gestures.
     */
    /** How often a pinch re-sends both fingers; the injector takes ~0.6 ms a line. */
    var PINCH_THROTTLE_MS = 16
    var WHEEL_IDLE_MS = 140
    /** The fraction of the picture a synthesized scroll stroke may travel. */
    var WHEEL_EDGE_LOW = 0.12
    var WHEEL_EDGE_HIGH = 0.88

    /**
     * How many decoded-in-flight pictures may queue before one is dropped.
     *
     * Every queued picture is latency: at 120 fps a backlog of 24 is 200 ms, which
     * is the entire interactive budget. Six caps it near one frame's worth of
     * slack while still absorbing a scheduling hiccup.
     */
    var MAX_DECODE_QUEUE = 6

    // ------------------------------------------------- gestures, logs, settings

    /** How long a stationary press must last to become a long press, in millis. */
    var LONG_PRESS_MS = 600
    /** How quickly a second tap must follow the first to be a double tap, in millis. */
    var DOUBLE_TAP_MS = 300
    /**
     * How far a double tap's second press may land from the first, as a fraction
     * of the picture.
     *
     * Android pairs two taps by proximity, so the pane only has to recognise the
     * same pair: too tight a radius and a finger that drifts a pixel misses its own
     * double tap.
     */
    var DOUBLE_TAP_SLOP = 0.03
    /** How often the log drawer asks the host for new lines, in millis. */
    var LOG_POLL_MS = 800
    /** How many log lines the drawer keeps before dropping the oldest. */
    var LOG_MAX_LINES = 400
    /** How many lines one poll may carry back. */
    var LOG_LIMIT = 200
    /** How close to the bottom still counts as "following the newest line", in pixels. */
    var LOG_BOTTOM_PX = 24
    /** The severity selector the drawer offers, quietest first. */
    var LOG_LEVEL_CHOICES = ['V', 'D', 'I', 'W', 'E']
    /**
     * Severity ranks for filtering lines that have already arrived.
     *
     * Same order the host uses (`F` is louder than `E`, `A` louder still); `-`
     * marks a separator line rather than a severity and is always kept. `F` and
     * `A` are not offered as levels of their own — they are errors that are always
     * wanted once `E` is selected.
     */
    var LOG_LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 6, '-': 0 }
    /** The value cycles the device settings step through. */
    var DEVICE_SETTING_CYCLES = {
      nightMode: ['auto', 'yes', 'no'],
      fontScale: [0.85, 1, 1.15, 1.3],
      density: [0, 420, 480, 560],
      animations: [1, 0.5, 0],
      rotation: ['auto', 0, 1, 2, 3],
    }
    /** What the host's setting values read as in a menu hint. */
    var NIGHT_MODE_LABELS = { auto: '自动', yes: '开', no: '关' }
    var ROTATION_LABELS = { auto: '自动', 0: '0°', 1: '90°', 2: '180°', 3: '270°' }
    /** What the settings rows show before the first `device.settings` answer. */
    var SETTINGS_DEFAULTS = { nightMode: 'auto', fontScale: 1, density: 0, animations: 1, rotation: 'auto', stayAwake: false }

    /**
     * Format an epoch-millis log timestamp as `HH:MM:SS.mmm`.
     * @param {number} t - the host's timestamp.
     * @returns {string} the clock time, or a placeholder while unknown.
     */
    function formatLogTime(t) {
      var date = typeof t === 'number' && Number.isFinite(t) ? new Date(t) : null
      if (date === null || Number.isNaN(date.getTime())) return '--:--:--.---'
      var pad = (value, width) => String(value).padStart(width, '0')
      return (
        pad(date.getHours(), 2) +
        ':' +
        pad(date.getMinutes(), 2) +
        ':' +
        pad(date.getSeconds(), 2) +
        '.' +
        pad(date.getMilliseconds(), 3)
      )
    }

    /**
     * Whether a log line passes the drawer's free-text filter.
     *
     * The host may narrow by package when the term looks like one; this is what
     * makes a plain word like "crash" narrow the view as well.
     * @param {object} line - a `log.tail` line.
     * @param {string} filter - what the user typed.
     * @returns {boolean} whether the line matches.
     */
    function logLineMatches(line, filter) {
      if (typeof filter !== 'string' || filter === '') return true
      var needle = filter.toLowerCase()
      var tag = line !== null && typeof line === 'object' && typeof line.tag === 'string' ? line.tag.toLowerCase() : ''
      var text = line !== null && typeof line === 'object' && typeof line.text === 'string' ? line.text.toLowerCase() : ''
      return tag.indexOf(needle) !== -1 || text.indexOf(needle) !== -1
    }

    /**
     * The package part of the drawer's filter, when the term looks like a package.
     *
     * Free text is filtered in the drawer instead: a host that only understands
     * package names would otherwise answer a word like "crash" with nothing, and
     * the drawer would look broken rather than filtered.
     * @param {string} filter - what the user typed.
     * @returns {string} a package name, or '' when the term is free text.
     */
    function logPackageFilter(filter) {
      var value = typeof filter === 'string' ? filter.trim() : ''
      return /^[A-Za-z][A-Za-z0-9_.]*\.[A-Za-z0-9_.]+$/.test(value) ? value : ''
    }

    /**
     * @param {string} level - one of `V D I W E F -`.
     * @returns {number} its severity rank, so filters can compare levels.
     */
    function logRank(level) {
      var rank = LOG_LEVEL_RANK[level]
      return typeof rank === 'number' ? rank : 0
    }

    /**
     * One log line as plain text: the format `复制` puts on the clipboard.
     * @param {object} line - a `log.tail` line.
     * @returns {string} `HH:MM:SS.mmm  L  tag: text`.
     */
    function logLineText(line) {
      var time = formatLogTime(line !== null && typeof line === 'object' ? line.t : undefined)
      var level = line !== null && typeof line === 'object' && line.level ? line.level : '-'
      var tag = line !== null && typeof line === 'object' && typeof line.tag === 'string' && line.tag !== '' ? line.tag + ': ' : ''
      var text = line !== null && typeof line === 'object' && typeof line.text === 'string' ? line.text : ''
      return time + '  ' + level + '  ' + tag + text
    }

    /**
     * @param {number} bytes - a recording's size.
     * @returns {string} a short human-readable size for the toast.
     */
    function formatBytes(bytes) {
      var size = Number(bytes)
      if (!Number.isFinite(size) || size < 0) return '大小未知'
      if (size < 1024) return Math.round(size) + ' B'
      if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB'
      return (size / (1024 * 1024)).toFixed(1) + ' MB'
    }

    /**
     * Format an elapsed recording time as `mm:ss`.
     * @param {number} totalSeconds - whole seconds recorded.
     * @returns {string} minutes and seconds, zero-padded.
     */
    function formatElapsed(totalSeconds) {
      var seconds = Number(totalSeconds)
      var whole = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
      var minutes = Math.floor(whole / 60)
      return String(minutes).padStart(2, '0') + ':' + String(whole % 60).padStart(2, '0')
    }

    /**
     * Rotation may come back as a number or the string `auto`; normalise it so a
     * cycle can look it up without confusing `0` and `'auto'`.
     * @param {unknown} value - the host's `rotation` setting.
     * @returns {number|string} a cycle value.
     */
    function normalizeRotation(value) {
      if (value === 'auto') return 'auto'
      var numeric = Number(value)
      return Number.isFinite(numeric) ? numeric : 'auto'
    }

    /**
     * @param {string} key - the setting name.
     * @param {unknown} value - the host's current value.
     * @returns {string} the hint a settings row shows for that value.
     */
    function deviceSettingHint(key, value) {
      if (key === 'nightMode') return NIGHT_MODE_LABELS[value] ?? '自动'
      if (key === 'fontScale') {
        var scale = Number(value)
        return (Number.isFinite(scale) ? scale : 1) + '×'
      }
      if (key === 'density') {
        var density = Number(value)
        return density > 0 ? String(density) : '默认'
      }
      if (key === 'animations') {
        var speed = Number(value)
        return (Number.isFinite(speed) ? speed : 1) + '×'
      }
      if (key === 'rotation') return ROTATION_LABELS[normalizeRotation(value)] ?? '自动'
      if (key === 'stayAwake') return value === true ? '开' : '关'
      return ''
    }

    /**
     * @param {string} key - the setting name.
     * @param {unknown} value - the host's current value.
     * @returns {number} the position of that value in its cycle, 0 when unknown.
     */
    function cycleIndex(key, value) {
      var cycle = DEVICE_SETTING_CYCLES[key]
      if (!Array.isArray(cycle)) return 0
      var wanted = key === 'rotation' ? normalizeRotation(value) : value
      var at = cycle.indexOf(wanted)
      return at === -1 ? 0 : at
    }

    // ---------------------------------------------------------------- glyphs

    /** @param {object} props - `{size}`. */
    function PhoneGlyph(props) {
      var size = props.size || 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 4.5, y: 1.5, width: 7, height: 13, rx: 1.6, stroke: 'currentColor', strokeWidth: 1.2 }),
        h('path', { d: 'M7 3.6h2', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round' }),
        h('circle', { cx: 8, cy: 12.4, r: 0.75, fill: 'currentColor' }),
      )
    }

    /**
     * A toolbar navigation glyph.
     *
     * All of them are drawn on one 16×16 grid with a single stroke width, so the
     * strip reads as one set. Using text characters instead (`⌂` for home, `↑`)
     * mixed fonts and weights: the house rendered as a hairline outline beside
     * solid arrow glyphs, which is what made it look off.
     * @param {object} props - `{size, children}`.
     */
    function NavGlyph(props) {
      var size = props.size || 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        props.children,
      )
    }

    /** Back: an arrow pointing left. */
    function BackGlyph(props) {
      return h(NavGlyph, props, h('path', { d: 'M9.5 3.5 5 8l4.5 4.5' }), h('path', { d: 'M5 8h6.5' }))
    }

    /** Home: a house roof over a doorway. */
    function HomeGlyph(props) {
      return h(
        NavGlyph,
        props,
        h('path', { d: 'M2.6 7.2 8 2.9l5.4 4.3' }),
        h('path', { d: 'M4.2 6.6v6.1h7.6V6.6' }),
        h('path', { d: 'M6.7 12.7v-3h2.6v3' }),
      )
    }

    /** Recents: overlapping task cards. */
    function RecentsGlyph(props) {
      return h(
        NavGlyph,
        props,
        h('rect', { x: 2.5, y: 2.5, width: 8, height: 8, rx: 1.6 }),
        h('path', { d: 'M5.5 13.2h6.4a1.6 1.6 0 0 0 1.6-1.6V5.5' }),
      )
    }

    /** Screenshot: a frame with a capture dot. */
    function ScreenshotGlyph(props) {
      return h(
        NavGlyph,
        props,
        h('path', { d: 'M2.5 5.4v-1.1a1.8 1.8 0 0 1 1.8-1.8h1.1' }),
        h('path', { d: 'M10.6 2.5h1.1a1.8 1.8 0 0 1 1.8 1.8v1.1' }),
        h('path', { d: 'M13.5 10.6v1.1a1.8 1.8 0 0 1-1.8 1.8h-1.1' }),
        h('path', { d: 'M5.4 13.5H4.3a1.8 1.8 0 0 1-1.8-1.8v-1.1' }),
        h('circle', { cx: 8, cy: 8, r: 2.3 }),
      )
    }

    /**
     * The feature button's glyph: sliders, i.e. "adjust these".
     *
     * Drawn with the same shared {@link NavGlyph} frame as the four action icons —
     * 16×16 grid, stroke 1.5, round caps. The previous version was an outline box
     * with a thin rail (stroke 1.1–1.2) at 14px, which next to 15px/1.5 icons read
     * as smaller and lighter even though the button was wider.
     * @param {object} props - `{size}`.
     */
    function FeaturesGlyph(props) {
      return h(
        NavGlyph,
        props,
        h('path', { d: 'M2.6 5.2h10.8' }),
        h('path', { d: 'M2.6 10.8h10.8' }),
        h('circle', { cx: 6, cy: 5.2, r: 1.9 }),
        h('circle', { cx: 10.4, cy: 10.8, r: 1.9 }),
      )
    }

    /** Details: an outlined "i", the same 16-grid/1.5-stroke frame as the others. */
    function DetailsGlyph(props) {
      return h(
        NavGlyph,
        props,
        h('circle', { cx: 8, cy: 8, r: 5.6 }),
        h('path', { d: 'M8 7.3v4' }),
        h('path', { d: 'M8 4.9v.1' }),
      )
    }

    /** @param {object} props - `{size}`. */
    function ChevronGlyph(props) {
      var size = props.size || 12
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', { d: 'M4.5 6.5 8 10l3.5-3.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

/**
 * A live H.264 stream rendered into a canvas.
 */
class H264Stream {
  /**
   * @param {HTMLCanvasElement} canvas - the paint target.
   * @param {object} [options] - callbacks and settings.
   * @param {(state: object) => void} [options.onState] - connection/stat updates.
   * @param {(description: object) => void} [options.onDescription] - codec/coded size.
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas
    this.context = canvas.getContext('2d', { alpha: false, desynchronized: true })
    this.onState = options.onState ?? (() => {})
    this.onDescription = options.onDescription ?? (() => {})
    /** Reported touch backend: 'injector' (fast) or 'input' (fallback). */
    this.onTouch = options.onTouch ?? (() => {})
    this.websocket = null
    this.decoder = null
    this.configured = false
    this.closed = false
    this.description = null
    /** Frames decoded and painted, for the stats readout. */
    this.painted = 0
    /**
     * Frames decoded but superseded by a newer one before they could be painted.
     *
     * Harmless by design: it is the newest-frame-wins rule that keeps latency
     * down, and it only means decode runs ahead of the paint cadence.
     */
    this.coalesced = 0
    /**
     * Encoded units dropped *before* decoding because the decoder fell behind.
     *
     * This one is not harmless: an H.264 P-frame references earlier pictures, so
     * discarding one breaks the reference chain and the picture smears until the
     * next keyframe. Every drop therefore asks the host for a fresh keyframe.
     */
    this.dropped = 0
    /** Keyframes requested to resynchronise after a dropped unit. */
    this.resyncs = 0
    /** The newest decoded frame not yet painted. */
    this.pending = null
    this.watchdog = null
    this.lastByteAt = 0
    this.stalls = 0
    /** Whether the host prefixes units with its send time (negotiated). */
    this.stamped = false
    /** Host send time of the newest unit, in epoch millis; 0 when unknown. */
    this.sentAt = 0
    /** Last measured host→paint latency, in millis; -1 when not measurable. */
    this.latencyMs = -1
    this.paintScheduled = false
    this.lastPaintAt = 0
    this.paintTimes = []
    this.reconnectTimer = null
    this.reconnectDelay = 500
    this.url = ''
    this.frameQueue = []
    this.decoding = false
    this.unsupported = typeof globalThis.VideoDecoder === 'undefined'
    /** Whether the panel is hidden and the stream is being ignored. */
    this.paused = false
    /** Decoder rebuilds since the last painted frame, so a bad description cannot loop. */
    this.decoderRebuilds = 0
  }

  /**
   * Open the stream.
   * @param {string} url - the `ws(s)://…/dsh-android/stream` URL.
   */
  /**
   * Point the stream at a device and start receiving.
   *
   * Two transports exist because the page may not be able to dial the host at
   * all: the Desktop app serves its documents from the `dsh-app://` scheme, where
   * `window.location.host` is not something a socket can reach. There, only
   * `fetch()` crosses the IPC bridge. So the WebSocket is tried first (one frame
   * per message, no framing overhead) and a `fetch()`-backed stream takes over if
   * it cannot connect.
   * @param {object} endpoints - where to reach the host.
   * @param {string} endpoints.websocket - absolute `ws(s)://…` URL.
   * @param {string} endpoints.http - absolute or relative `…/stream-http` URL.
   * @param {string} endpoints.keyframe - absolute or relative keyframe URL.
   */
  open(endpoints) {
    if (this.closed) return
    this.endpoints = typeof endpoints === 'string' ? { websocket: endpoints, http: '', keyframe: '' } : endpoints
    this.url = this.endpoints.websocket
    if (this.unsupported) {
      this.onState({ phase: 'unsupported', error: '此浏览器不支持 WebCodecs（VideoDecoder），无法解码 H.264。请使用较新的 Chrome / Edge / Safari。' })
      return
    }
    this.httpMode = false
    this.#openSocket()
  }

  /**
   * Interpret one control message. Both transports funnel through here so the
   * `fetch` fallback cannot quietly miss a message the socket path handles.
   * @param {object} message - the decoded message.
   */
  #onControl(message) {
    if (message.type === 'configure') this.#configure(message)
    else if (message.type === 'stats') this.onState({ phase: 'stats', stats: message })
    else if (message.type === 'touch') this.onTouch?.(message.backend === 'injector' ? 'injector' : 'input')
  }

  /** Open the WebSocket transport, falling back to `fetch` when it cannot connect. */
  #openSocket() {
    if (this.closed) return
    this.onState({ phase: 'connecting' })
    let socket
    try {
      socket = new WebSocket(this.endpoints.websocket)
    } catch (error) {
      // A URL the platform refuses outright (an unreachable scheme) is exactly
      // the Desktop case, so fall straight through rather than retrying it.
      this.#fallBackToFetch(String((error && error.message) || error))
      return
    }
    socket.binaryType = 'arraybuffer'
    this.websocket = socket
    let sawAnyMessage = false
    let settled = false

    socket.onopen = () => {
      this.reconnectDelay = 500
      this.onState({ phase: 'open' })
      this.#startWatchdog()
    }
    socket.onmessage = (event) => {
      sawAnyMessage = true
      settled = true
      if (typeof event.data === 'string') {
        let message
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }
        this.#onControl(message)
        return
      }
      this.#feed(new Uint8Array(event.data))
    }
    socket.onclose = () => {
      this.websocket = null
      this.#stopWatchdog()
      if (this.closed) return
      // A socket that never delivered a single message did not reach this host;
      // that is a transport problem, not a stream problem, so switch transports.
      if (!sawAnyMessage && this.endpoints.http !== '') {
        this.#fallBackToFetch('WebSocket 未能建立有效连接')
        return
      }
      this.onState({ phase: 'closed' })
      this.#scheduleReconnect()
    }
    socket.onerror = () => {
      if (!settled) this.onState({ phase: 'error', error: '串流连接出错' })
    }
  }

  /**
   * Switch to the HTTP transport for good (until the page reloads).
   * @param {string} reason - why, for the diagnostic line.
   */
  #fallBackToFetch(reason) {
    if (this.closed || this.httpMode || this.endpoints?.http === '') return
    this.httpMode = true
    this.#stopWatchdog()
    this.onState({ phase: 'connecting', transport: 'http', reason })
    this.#openFetch()
  }

  /**
   * Receive the stream over `fetch()`, which is the transport that survives the
   * Desktop app's IPC bridge.
   *
   * Frames are `[kind][length][payload]`: kind 0 is JSON, kind 1 an H.264 access
   * unit. Reading them from a `ReadableStream` keeps the same one-message-per-unit
   * contract the WebSocket has, so everything downstream is shared.
   */
  async #openFetch() {
    if (this.closed) return
    const controller = new AbortController()
    this.fetchAbort = controller
    this.#startWatchdog()
    try {
      const response = await fetch(this.endpoints.http, { signal: controller.signal, cache: 'no-store' })
      if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
      this.reconnectDelay = 500
      this.onState({ phase: 'open', transport: 'http' })
      const reader = response.body.getReader()
      let pending = new Uint8Array(0)
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined && value.length > 0) {
          // Concatenate into the carry buffer, then cut every complete frame.
          const merged = new Uint8Array(pending.length + value.length)
          merged.set(pending, 0)
          merged.set(value, pending.length)
          let offset = 0
          while (offset + 5 <= merged.length) {
            const kind = merged[offset]
            const length = (merged[offset + 1] << 24) | (merged[offset + 2] << 16) | (merged[offset + 3] << 8) | merged[offset + 4]
            if (length < 0 || offset + 5 + length > merged.length) break
            const payload = merged.subarray(offset + 5, offset + 5 + length)
            if (kind === 1) {
              this.#feed(payload)
            } else if (kind === 0) {
              try {
                this.#onControl(JSON.parse(new TextDecoder().decode(payload)))
              } catch {
                /* a malformed control frame is skipped, not fatal */
              }
            }
            offset += 5 + length
          }
          pending = merged.subarray(offset)
        }
      }
      throw new Error('串流结束')
    } catch (error) {
      // The watchdog aborts this request to break a stall, so an aborted signal is
      // not "the caller left": treating it as one left the watchdog aborting again
      // every second and nothing ever reconnecting, which froze the panel forever on
      // the Desktop carrier where `fetch` is the only transport.
      if (this.closed) return
      this.#stopWatchdog()
      this.fetchAbort = null
      this.onState({ phase: 'closed', transport: 'http', reason: controller.signal.aborted ? '串流无响应，正在重连' : undefined })
      this.#scheduleFetchRetry()
    }
  }

  /** Retry the HTTP transport with backoff. */
  #scheduleFetchRetry() {
    if (this.closed || this.reconnectTimer !== null) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.closed) this.#openFetch()
    }, Math.min(8000, this.reconnectDelay))
    this.reconnectDelay = Math.min(8000, Math.round(this.reconnectDelay * 1.6))
  }

  /**
   * Start noticing a stream that has gone quiet.
   *
   * A stalled stream is not a closed one: the host may still hold the connection
   * open while its encoder is dead, replaying one cached picture. Nothing on the
   * wire says so — the socket is healthy and the last frame simply never changes.
   * The panel would then show a frozen picture and look fine, which is exactly
   * the "断开" a person sees with no error to explain it. So a silence of
   * {@link STALL_MS} is treated as a stall: ask for a keyframe, and if the
   * silence continues, drop the connection so the reconnect path runs.
   */
  #startWatchdog() {
    this.#stopWatchdog()
    this.lastByteAt = Date.now()
    this.watchdog = setInterval(() => {
      if (this.closed) return
      if (!this.httpMode && (this.websocket === null || this.websocket.readyState !== 1)) return
      const quiet = Date.now() - (this.lastByteAt || Date.now())
      if (quiet < STALL_MS) {
        this.stalls = 0
        return
      }
      this.stalls = (this.stalls || 0) + 1
      if (this.stalls === 1) {
        // First quiet period: a keyframe is cheaper than a reconnect, and the
        // host answers one by restarting its encoder.
        this.#requestKeyframe()
        this.onState({ phase: 'stalled', quietMs: quiet })
        return
      }
      // Still quiet after asking: cycle the connection, which is the only thing
      // that makes the host build a fresh session.
      this.onState({ phase: 'closed', reason: '串流无响应，正在重连' })
      if (this.httpMode) {
        if (this.fetchAbort !== null) {
          try {
            this.fetchAbort.abort()
          } catch {
            /* already finished */
          }
        }
      } else {
        try {
          this.websocket.close()
        } catch {
          /* already gone */
        }
      }
    }, WATCHDOG_TICK_MS)
  }

  /** Stop the stall watchdog. */
  #stopWatchdog() {
    if (this.watchdog !== null) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
  }

  /**
   * (Re)create the decoder for a description.
   * @param {{codec: string, width: number, height: number, serial?: string}} description - from the SPS.
   */
  #configure(description) {
    this.description = description
    this.stamped = description.stamped === true
    this.onDescription(description)
    if (description.width > 0 && description.height > 0) {
      if (this.canvas.width !== description.width) this.canvas.width = description.width
      if (this.canvas.height !== description.height) this.canvas.height = description.height
    }
    this.#destroyDecoder()
    let decoder
    try {
      decoder = new VideoDecoder({
        output: (frame) => this.#onFrame(frame),
        error: (error) => {
          this.onState({ phase: 'error', error: `解码器错误：${String((error && error.message) || error)}` })
          // WebCodecs closes a decoder that reports a fatal error, and the host only
          // re-sends `configure` when the SPS changes — which an encoder restart does
          // not do. Without rebuilding here the panel stayed on "串流出错" forever,
          // silently dropping every unit because the decoder state was `closed`.
          this.needKeyframe = true
          const cached = this.description
          if (cached !== null && this.decoderRebuilds < 3) {
            this.decoderRebuilds += 1
            setTimeout(() => {
              if (!this.closed && cached !== null) this.#configure(cached)
            }, 0)
          }
          this.#requestKeyframe()
        },
      })
    } catch (error) {
      this.onState({ phase: 'error', error: `无法创建解码器：${String((error && error.message) || error)}` })
      return
    }
    try {
      decoder.configure({
        codec: description.codec,
        codedWidth: description.width || undefined,
        codedHeight: description.height || undefined,
        // Annex-B: the parameter sets travel inline in the stream.
        optimizeForLatency: true,
        // `prefer-hardware` is not a hint Chromium can fall back from: when no
        // hardware H.264 decoder is available (software rendering, GPU blocklist,
        // headless / embedded webview), configure() fails asynchronously with
        // "Unsupported configuration. Check isConfigSupported() prior to calling
        // configure()." `no-preference` still picks hardware where it exists and
        // falls back to the software decoder where it does not.
        hardwareAcceleration: 'no-preference',
      })
      this.decoder = decoder
      this.configured = true
      this.needKeyframe = true
      this.frameQueue = []
    } catch (error) {
      this.onState({ phase: 'error', error: `解码器配置失败（${description.codec}）：${String((error && error.message) || error)}` })
    }
  }

  /** Close and drop the decoder if there is one. */
  #destroyDecoder() {
    this.configured = false
    // A decoded frame waiting for the next paint holds a platform buffer; dropping
    // the reference without closing it leaks that buffer on every reconfigure
    // (keyframe restart, quality change, transport switch).
    if (this.pending !== null) {
      try {
        this.pending.close()
      } catch {
        /* already closed */
      }
      this.pending = null
    }
    if (this.decoder === null) return
    try {
      if (this.decoder.state !== 'closed') this.decoder.close()
    } catch {
      /* already closed */
    }
    this.decoder = null
    this.pending = null
    /**
     * Whether the decoder still has to see a keyframe.
     *
     * WebCodecs rejects a delta chunk after `configure()`, so a unit that arrives
     * before the encoder's next IDR has to be dropped rather than thrown at the
     * decoder — the host restarts the encoder for exactly this reason.
     */
    this.needKeyframe = true
  }

  /**
   * Feed one encoded access unit.
   * @param {Uint8Array} bytes - the Annex-B access unit.
   */
  #feed(wire) {
    // The host prefixes each unit with the epoch-millis time it was written, and
    // says so in `configure`. Sniffing the bytes instead would be ambiguous: an
    // epoch timestamp's high bytes are zero, exactly like a start code's.
    let bytes = wire
    // A host is supposed to announce the stamp in `configure`, and the panel is
    // told so it never has to guess. Guess anyway as a last resort: a host that
    // stamps without saying so leaves the panel parsing eight bytes of epoch time
    // as if they were a start code, which paints nothing and looks like a dead
    // stream. Epoch millis are recognisable — they are a number near today — and a
    // start code has to follow them.
    if (!this.stamped && bytes.length > 12) {
      let candidate = 0n
      for (let i = 0; i < 8; i += 1) candidate = (candidate << 8n) | BigInt(bytes[i])
      const asTime = Number(candidate)
      const looksLikeEpoch = asTime > 1_600_000_000_000 && Math.abs(Date.now() - asTime) < 172_800_000
      const startCodeFollows =
        (bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 1) ||
        (bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 1)
      if (looksLikeEpoch && startCodeFollows) this.stamped = true
    }
    if (this.stamped && bytes.length > 8) {
      let stamp = 0n
      for (let i = 0; i < 8; i += 1) stamp = (stamp << 8n) | BigInt(bytes[i])
      this.sentAt = Number(stamp)
      bytes = bytes.subarray(8)
    }
    // Any unit at all proves the encoder is alive, even before the decoder can
    // use it: the watchdog keys on this, not on painted frames.
    this.lastByteAt = Date.now()
    if (this.paused === true) return
    if (!this.configured || this.decoder === null) {
      // A unit that arrives before its description is dropped on purpose: the
      // host replays SPS/PPS and the newest picture on attach, so waiting costs
      // nothing and decoding an unconfigured unit would only raise.
      return
    }
    if (this.decoder.state !== 'configured') return
    const keyframe = this.#isKeyframe(bytes)
    if (this.needKeyframe) {
      // Nothing can be decoded until the encoder emits an IDR; dropping keeps the
      // decoder usable and the error banner away.
      if (!keyframe) {
        this.#requestKeyframe()
        return
      }
      this.needKeyframe = false
    }
    // Do not let a slow decoder build an unbounded backlog. A backlog is the
    // visible half of latency: it would keep painting frames from the past.
    if (this.decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
      // Dropping an encoded unit breaks the reference chain, so the picture would
      // smear until the next keyframe. Ask for one immediately rather than
      // letting a corrupted picture linger.
      this.dropped += 1
      // The gate must close again: the unit just dropped may have been the only
      // keyframe, and feeding deltas to a decoder that never saw one raises
      // "A key frame is required after configure()" — the failure this gate exists
      // to prevent. It reopens when the requested keyframe arrives.
      this.needKeyframe = true
      this.#requestKeyframe()
      return
    }
    try {
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: performance.now() * 1000,
          data: bytes,
        }),
      )
    } catch (error) {
      this.onState({ phase: 'error', error: `decode 失败：${String((error && error.message) || error)}` })
      // The decoder is left in a state that needs a fresh keyframe.
      this.needKeyframe = true
      this.#requestKeyframe()
    }
  }

  /**
   * Tell a keyframe from a delta unit by its NAL types.
   *
   * WebCodecs needs `type: 'key'` for the pictures it may start decoding from;
   * getting it wrong makes a mid-stream join never paint.
   * @param {Uint8Array} bytes - one access unit.
   * @returns {boolean} whether it contains an IDR (5) or SPS (7).
   */
  #isKeyframe(bytes) {
    let index = 0
    const length = bytes.length
    while (index + 4 < length) {
      if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 1) {
        const type = bytes[index + 3] & 0x1f
        if (type === 5 || type === 7) return true
        index += 3
      } else if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 0 && bytes[index + 3] === 1) {
        const type = bytes[index + 4] & 0x1f
        if (type === 5 || type === 7) return true
        index += 4
      } else {
        index += 1
      }
    }
    return false
  }

  /**
   * Take one decoded frame, replacing any unpainted one.
   * @param {VideoFrame} frame - from the decoder.
   */
  #onFrame(frame) {
    if (this.paused === true) {
      frame.close()
      return
    }
    if (this.pending !== null) {
      // A newer picture is already waiting: painting this one first would only add
      // latency. This is the coalescing that keeps the pane live, not frame loss.
      this.coalesced += 1
      this.pending.close()
    }
    this.pending = frame
    if (!this.paintScheduled) {
      this.paintScheduled = true
      // Paint on the next animation frame: coalescing here is what turns a
      // 120 fps decode into a smooth 60/120 Hz paint instead of jitter.
      requestAnimationFrame(() => this.#paint())
    }
  }

  /** Draw the newest frame. */
  #paint() {
    this.paintScheduled = false
    const frame = this.pending
    if (frame === null) return
    this.pending = null
    const now = performance.now()
    try {
      this.context.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height)
    } catch {
      /* a zero-sized canvas before the first configure */
    } finally {
      frame.close()
    }
    this.painted += 1
    this.decoderRebuilds = 0
    if (this.lastPaintAt !== 0) {
      this.paintTimes.push(now - this.lastPaintAt)
      if (this.paintTimes.length > 60) this.paintTimes.shift()
    }
    this.lastPaintAt = now
    // Host write → this paint. Same clock on both sides, so this is real
    // transport-plus-decode latency, not an estimate from frame counts.
    const latency = this.sentAt > 0 ? Math.max(0, Date.now() - this.sentAt) : -1
    if (latency >= 0) this.latencyMs = latency
    this.onState({
      phase: 'paint',
      painted: this.painted,
      coalesced: this.coalesced,
      dropped: this.dropped,
      resyncs: this.resyncs,
      latency: this.latencyMs ?? -1,
      fps: this.#measuredFps(),
    })
  }

  /**
   * @returns {number} recent paint rate, from the gaps between paints.
   */
  #measuredFps() {
    if (this.paintTimes.length < 5) return 0
    const total = this.paintTimes.reduce((sum, gap) => sum + gap, 0)
    return total <= 0 ? 0 : Math.round((this.paintTimes.length / total) * 1000)
  }

  /** Ask the host for a fresh keyframe. */
  #requestKeyframe() {
    // Coalesce: waiting for an IDR means several delta units arrive in a row, and
    // each of them would otherwise fire another request at the host.
    const now = Date.now()
    if (now - (this.lastKeyframeRequestAt ?? 0) < 500) return
    this.lastKeyframeRequestAt = now
    this.resyncs += 1
    if (this.websocket !== null && this.websocket.readyState === WebSocket.OPEN) {
      this.websocket.send(JSON.stringify({ type: 'keyframe' }))
      return
    }
    // The HTTP stream is one-way, so a keyframe is requested over plain HTTP.
    if (this.httpMode && this.endpoints?.keyframe) {
      fetch(this.endpoints.keyframe, { cache: 'no-store' }).catch(() => {})
    }
  }

  /** Reconnect after a drop, backing off but never giving up silently. */
  #scheduleReconnect() {
    if (this.closed || this.reconnectTimer !== null) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(8000, Math.round(this.reconnectDelay * 1.6))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.closed) return
      // The object, not `this.url`: `open(string)` drops the http and keyframe
      // endpoints, so reconnecting that way made a later fallback impossible.
      this.open(this.endpoints)
    }, delay)
  }

  /**
   * Stop consuming the stream while nobody can see it.
   *
   * The host stops encoding; the socket stays open so coming back does not pay for
   * a reconnect. Units that are already in flight are dropped rather than decoded.
   */
  pause() {
    if (this.paused === true) return
    this.paused = true
    this.#stopWatchdog()
    if (this.pending !== null) {
      this.pending.close()
      this.pending = null
    }
  }

  /** Resume after {@link pause}; a keyframe is needed because the encoder restarted. */
  resume() {
    if (this.paused !== true) return
    this.paused = false
    this.#startWatchdog()
    this.#requestKeyframe()
  }

  /** Ask for a keyframe, e.g. when the panel becomes visible again. */
  refresh() {
    this.#requestKeyframe()
  }

  /** Stop the stream and release every resource. */
  close() {
    this.closed = true
    this.#stopWatchdog()
    if (this.fetchAbort !== null) {
      try {
        this.fetchAbort.abort()
      } catch {
        /* already finished */
      }
      this.fetchAbort = null
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.websocket !== null) {
      try {
        this.websocket.close()
      } catch {
        /* already closed */
      }
      this.websocket = null
    }
    if (this.pending !== null) {
      this.pending.close()
      this.pending = null
    }
    this.#destroyDecoder()
  }
}

    // ----------------------------------------------------------------- panel

    /**
     * The sidebar tab's body.
     * @param {object} props - the `sidebar.right.pane.tab` seat's props.
     */
    function DevicePanel(props) {
      var sessionId = props && props.sessionId ? props.sessionId : ''
      var canvasRef = React.useRef(null)
      var stageRef = React.useRef(null)
      /** The pointer gesture in flight, so an unmount can still lift the finger. */
      var dragRef = React.useRef(null)
      /** The two-finger gesture in flight, if any. */
      var pinchRef = React.useRef(null)
      /** The wheel-driven gesture: scrolling is a drag the pointer never makes. */
      var wheelRef = React.useRef({
        active: false,
        fingerX: 0.5,
        fingerY: 0.5,
        pendingX: 0,
        pendingY: 0,
        timer: null,
        idle: null,
      })
      /** The coded size, so wheel pixels can be converted to fractions. */
      var deviceHeightRef = React.useRef(0)
      var deviceWidthRef = React.useRef(0)
      /**
       * Whether the pointer is over the picture.
       *
       * Wheel events are claimed on hover rather than by inspecting the target: the
       * host shell may wrap or portal the pane, and an event's target can be
       * retargeted, but "the cursor is over the picture" is unambiguous.
       */
      var hoveringStageRef = React.useRef(false)
      /** The pane root, so an event's target can be matched without the stage ref. */
      var paneRef = React.useRef(null)
      /** Whether the pane is on screen, combining the tab and document visibility. */
      var visibleRef = React.useRef(true)
      /** Claimed wheel events, shown in the detailed HUD to prove interception. */
      var wheelSeenRef = React.useRef(0)
      /** Why the last wheel was declined, and what its target was. */
      var wheelReasonRef = React.useRef('')
      var wheelTargetRef = React.useRef('')
      var wheelClaimedRef = React.useRef(0)
      var wheelSeenTimerRef = React.useRef(null)
      var [wheelStats, setWheelStats] = React.useState({ seen: 0, claimed: 0, reason: '', target: '' })
      /** The stage's content box, watched so the fitted size survives resizes. */
      var [stageBox, setStageBox] = React.useState({ w: 0, h: 0 })
      var streamRef = React.useRef(null)
      /** The encode width the live stream is using. */
      var appliedWidthRef = React.useRef(0)
      var widthTimerRef = React.useRef(null)
      /** The device selector, measured so its menu lines up with it exactly. */
      var deviceRef = React.useRef(null)
      var [deviceWidth, setDeviceWidth] = React.useState(0)
      /** The display's pixel ratio, re-read on zoom or a monitor change. */
      var [pixelRatio, setPixelRatio] = React.useState(() =>
        typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
      )
      /** The selection at call time, so event handlers need not be re-created. */
      var activeSerialRef = React.useRef('')

      // Browser zoom and moving the window to another display change the ratio without
      // resizing the sidebar, so a ResizeObserver never sees it: the bitmap would keep
      // its old pixel width and every CSS pixel would cover more physical ones.
      React.useEffect(() => {
        var read = () => {
          var next = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
          setPixelRatio((previous) => (previous === next ? previous : next))
        }
        var media = null
        var arm = () => {
          if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
          media = window.matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)')
          // The query stops matching as soon as the ratio changes; re-arm on each one.
          media.addEventListener('change', onChange, { once: true })
        }
        function onChange() {
          read()
          arm()
        }
        arm()
        window.addEventListener('resize', read)
        return () => {
          window.removeEventListener('resize', read)
          media?.removeEventListener('change', onChange)
        }
      }, [])

      // The device menu is anchored to the selector, so it has to be as wide as it:
      // a fixed width either overhangs the button or leaves the list looking
      // detached from the control it belongs to.
      React.useEffect(() => {
        var element = deviceRef.current
        if (element === null || typeof ResizeObserver === 'undefined') return undefined
        var measure = () => setDeviceWidth(Math.round(element.getBoundingClientRect().width))
        measure()
        var observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
      }, [])
      /** The wireless address already retried, so a dead one is not retried forever. */
      var wirelessRetryRef = React.useRef('')
      var [prefs, setPrefs] = React.useState(loadPrefs)
      var [state, setState] = React.useState({ phase: 'idle' })
      var [description, setDescription] = React.useState(null)
      var [devices, setDevices] = React.useState([])
      var [activeSerial, setActiveSerial] = React.useState('')
      // Latest-value ref for handlers registered once. A layout effect, not a write
      // during render (React forbids that) and not a passive effect (which could be
      // observed late — that is what left the wheel handler reading ''): it runs
      // synchronously after commit, before any event can reach the handler.
      React.useLayoutEffect(() => {
        activeSerialRef.current = activeSerial
      }, [activeSerial])
      var [avds, setAvds] = React.useState([])
      var [adbInfo, setAdbInfo] = React.useState(null)
      var [menu, setMenu] = React.useState('')
      var [toast, setToast] = React.useState('')
      var [painted, setPainted] = React.useState({ fps: 0, count: 0, coalesced: 0, dropped: 0, resyncs: 0, latency: -1 })
      /** Which touch path the host is using; the drag rate follows it. */
      var [touchBackend, setTouchBackend] = React.useState('input')
      var touchBackendRef = React.useRef('input')
      var [typing, setTyping] = React.useState(false)
      var [text, setText] = React.useState('')
      var [deviceError, setDeviceError] = React.useState('')
      /** The host's dialable origin, reported by `state`; '' until it arrives. */
      var [hostOrigin, setHostOrigin] = React.useState('')
      /** The device's own pixel width, 0 until the host reports it. */
      var [nativeWidth, setNativeWidth] = React.useState(0)
      /** The device's own resolution, fetched when the details popover opens. */
      var [nativeSize, setNativeSize] = React.useState(null)
      /**
       * The serial the user disconnected by hand.
       *
       * Distinct from a failed connection: nothing is retried and no overlay says
       * "reconnecting", because the panel is doing exactly what it was told. The
       * device row offers 连接 again.
       */
      var [detachedSerial, setDetachedSerial] = React.useState('')
      /** Which devices' panels are dimmed for computer-only use. */
      var [dimSerials, setDimSerials] = React.useState([])
      /** Whether this pane's device panel is dimmed. */
      var dimmed = dimSerials.indexOf(activeSerial) !== -1
      /** A wireless toggle is in flight; the switch takes a few seconds. */
      var [wirelessBusy, setWirelessBusy] = React.useState(false)
      /** Round trip to the device over the current transport, and its worst sample. */
      var [linkRtt, setLinkRtt] = React.useState(-1)
      var [linkWorst, setLinkWorst] = React.useState(-1)
      /** The last quick tap, so the next pointerdown can recognise a double tap. */
      var lastTapRef = React.useRef(null)
      /** Whether the log drawer is open; its own state so a poll cannot close it. */
      var [logsOpen, setLogsOpen] = React.useState(false)
      /** Lines received from `log.tail`, oldest first, capped at {@link LOG_MAX_LINES}. */
      var [logLines, setLogLines] = React.useState([])
      /** The host cursor the next poll continues from. */
      var [logCursor, setLogCursor] = React.useState(0)
      /** The lowest level the drawer shows; also sent as `minLevel` to the host. */
      var [logLevel, setLogLevel] = React.useState('V')
      /** Free-text filter over the tag and the message. */
      var [logFilter, setLogFilter] = React.useState('')
      /** Pausing stops the polls but not the host-side tail, so nothing is lost. */
      var [logPaused, setLogPaused] = React.useState(false)
      /** Whether the view is following the newest line (within {@link LOG_BOTTOM_PX}). */
      var [logAtBottom, setLogAtBottom] = React.useState(true)
      /** How many lines the host says it dropped, shown in the header. */
      var [logDropped, setLogDropped] = React.useState(0)
      /** Whether `log.start` has answered: polling before it would race the attach. */
      var [logReady, setLogReady] = React.useState(false)
      /** The cursor read by the poll tick, which must not restart between polls. */
      var logCursorRef = React.useRef(0)
      /** The gate for the poll effect, written synchronously when the attach starts. */
      var logReadyRef = React.useRef(false)
      /** The drawer's scroll container, scrolled when following the tail. */
      var logViewRef = React.useRef(null)
      /** The device settings the menu shows; null until `device.settings` answers. */
      var [deviceSettings, setDeviceSettings] = React.useState(null)
      /** Whether a screen recording is running, and since when. */
      var [recording, setRecording] = React.useState(false)
      var [recordStartedAt, setRecordStartedAt] = React.useState(0)
      var [recordElapsed, setRecordElapsed] = React.useState(0)
      /** The recording state for effects registered once; see `recording`. */
      var recordingRef = React.useRef(false)
      /** The device a live recording belongs to, so stopping targets it even after a switch. */
      var recordSerialRef = React.useRef('')
      /** Bumped to reopen the stream after a recording action leaves it closed. */
      var [streamEpoch, setStreamEpoch] = React.useState(0)
      /** The settings rows fall back to the pane's defaults until the host answers. */
      var settings = deviceSettings === null ? SETTINGS_DEFAULTS : Object.assign({}, SETTINGS_DEFAULTS, deviceSettings)
      /** What the drawer shows: the level and text filters applied to what arrived. */
      var logVisible = React.useMemo(() => {
        var minimum = logRank(logLevel)
        return logLines.filter(
          (line) =>
            // A separator line has no severity, and the drawer wants it in every
            // view: it is what makes a wall of log readable.
            (line !== null && line.level === '-') ||
            (logRank(line && line.level) >= minimum && logLineMatches(line, logFilter)),
        )
      }, [logLines, logLevel, logFilter])

      var toastTimer = React.useRef(null)

      /** Show a transient message at the bottom of the stage. */
      function flash(message) {
        setToast(message)
        if (toastTimer.current !== null) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 2600)
      }

      /** Persist one display preference. */
      function choose(key, value) {
        setPrefs((current) => {
          var next = Object.assign({}, current)
          next[key] = value
          savePrefs(next)
          return next
        })
      }

      // Load the device list once, and again whenever the panel reconnects.
      var refreshDevices = React.useCallback(() => {
        // Tell the host which device this pane is on: a phone attached by cable and
        // by Wi-Fi shows up twice, so its per-device state (dim, native width) needs
        // no guessing.
        return invoke('state', { serial: activeSerialRef.current || loadSerial() }).then((answer) => {
          if (!answer.ok) {
            setDeviceError(String(answer.error || '无法读取设备'))
            return
          }
          setDevices(Array.isArray(answer.devices) ? answer.devices : [])
          setAvds(Array.isArray(answer.avds) ? answer.avds : [])
          setAdbInfo(answer.adb || null)
          setHostOrigin(typeof answer.origin === 'string' ? answer.origin.replace(/\/$/, '') : '')
          setNativeWidth(Number(answer.nativeWidth) > 0 ? Number(answer.nativeWidth) : 0)
          setDimSerials(Array.isArray(answer.dimSerials) ? answer.dimSerials : [])
          setDeviceError('')
          var chosen = answer.activeSerial || loadSerial()
          var usable = (answer.devices || []).filter((device) => device.online)
          if (chosen !== '' && usable.some((device) => device.serial === chosen)) {
            setActiveSerial(chosen)
          } else if (usable.length === 1) {
            setActiveSerial(usable[0].serial)
          } else {
            setActiveSerial('')
          }
          // A remembered wireless address that is missing usually means adb lost the
          // connection (host restart, Wi-Fi blip), not that the phone is gone: try
          // to reconnect once per address before giving up on it.
          var rememberedWireless = chosen.includes(':') ? chosen : ''
          var wirelessMissing = rememberedWireless !== '' && !usable.some((device) => device.serial === rememberedWireless)
          if (wirelessMissing && wirelessRetryRef.current !== rememberedWireless) {
            wirelessRetryRef.current = rememberedWireless
            invoke('wireless.connect', { host: rememberedWireless }).then((answer) => {
              if (answer.ok) refreshDevices()
            })
          }
        })
      }, [])

      React.useEffect(() => {
        refreshDevices()
      }, [refreshDevices])

      /**
       * The user-requested scan: read adb mDNS once, auto-connect newly advertised
       * wireless-debugging ports, then refresh the device list with the result.
       * Nothing scans on a timer.
       */
      function rescanDevices() {
        flash('正在扫描无线调试设备…')
        invoke('mdns.scan').then((answer) => {
          if (answer === null || typeof answer !== 'object' || answer.ok !== true) {
            flash((answer && answer.error) || '扫描失败')
          } else {
            var connected = Array.isArray(answer.connected) ? answer.connected.length : 0
            var failed = Array.isArray(answer.failed) ? answer.failed.length : 0
            var discovered = Array.isArray(answer.discovered) ? answer.discovered.length : 0
            if (connected > 0) flash('已自动连接 ' + connected + ' 台设备')
            else if (failed > 0) flash('扫描到 ' + discovered + ' 个地址，但连接失败')
            else if (discovered > 0) flash('扫描完成')
            else flash('未发现无线调试设备')
          }
          refreshDevices()
        })
      }

      // The pane can be resized by dragging the sidebar, switching layout, or
      // collapsing the column, so the fitted size is derived from a measured box
      // rather than from a one-off calculation at mount.
      React.useEffect(() => {
        var element = stageRef.current
        if (element === null) return undefined
        var measure = () => {
          var rect = element.getBoundingClientRect()
          // The stage has 8px of padding on each side; the canvas may use what
          // is left, not the border box.
          setStageBox({ w: Math.max(0, rect.width - 16), h: Math.max(0, rect.height - 16) })
        }
        measure()
        if (typeof ResizeObserver === 'undefined') return undefined
        var observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      /**
       * The picture's on-screen width in CSS pixels, before any stream exists.
       *
       * `fitted` below needs the device's size, which only arrives with the stream,
       * so this estimates the same box from the stage and the panel's fit mode. It
       * is only used to choose an encode width, where being a few pixels out is
       * harmless.
       */
      var pictureWidthEstimate = React.useMemo(() => {
        if (stageBox.w <= 0 || stageBox.h <= 0) return 0
        var pad = prefs.frame === 'device' ? 24 : 0
        var availableWidth = Math.max(16, stageBox.w - pad)
        var availableHeight = Math.max(16, stageBox.h - pad)
        var videoWidth = description !== null && description.width > 0 ? description.width : 0
        var videoHeight = description !== null && description.height > 0 ? description.height : 0
        if (prefs.fit === 'contain' && videoWidth > 0 && videoHeight > 0) {
          return Math.min(availableWidth, (availableHeight * videoWidth) / videoHeight)
        }
        return availableWidth
      }, [stageBox.w, stageBox.h, prefs.fit, prefs.frame, description])

      /** The encode width the panel is asking for right now. */
      var desiredStreamWidth = React.useMemo(
        () =>
          streamWidthFor({
            quality: prefs.quality,
            pictureWidth: pictureWidthEstimate,
            pixelRatio: pixelRatio,
            nativeWidth: nativeWidth,
          }),
        [prefs.quality, pictureWidthEstimate, nativeWidth, pixelRatio],
      )

      // Open (or re-open) the stream whenever the chosen device changes.
      React.useEffect(() => {
        if (canvasRef.current === null) return
        // Android runs one screenrecord at a time and the host runs one encoder per
        // device, so recording and streaming cannot coexist: while a recording is
        // live the stream is stopped (not just paused) and the pane shows the REC
        // badge instead of a frozen picture. `streamEpoch` lets a failed
        // `record.start` put the stream back.
        if (recording === true) {
          if (streamRef.current !== null) {
            streamRef.current.close()
            streamRef.current = null
          }
          if (activeSerial !== '') invoke('stream.stop', { serial: activeSerial }).catch(() => {})
          setState({ phase: 'recording' })
          return
        }
        if (detachedSerial !== '' && detachedSerial === activeSerial) {
          // Deliberately not connected: close the stream and keep the pane quiet
          // instead of letting the reconnect logic fight the user.
          if (streamRef.current !== null) {
            streamRef.current.close()
            streamRef.current = null
          }
          setState({ phase: 'detached' })
          return
        }
        if (activeSerial === '') {
          if (streamRef.current !== null) {
            streamRef.current.close()
            streamRef.current = null
          }
          setState({ phase: 'no-device' })
          return
        }
        saveSerial(activeSerial)
        // Build the endpoints from the host's own listening origin, not from
        // `window.location`: inside the Desktop app the page is served from the
        // `dsh-app://` scheme, where `window.location.host` is not an address any
        // socket can dial. The origin arrives with the device list; when it is
        // absent (an older host, or a probe before it loaded) fall back to the
        // page's own host, which is correct for the plain Web carrier.
        // A cable carries the stream for free; Wi-Fi shares the air with everything
        // else and retransmits under loss, so the video keeps a smaller budget there.
        var networked = typeof activeSerial === 'string' && activeSerial.includes(':')
        var ceiling = networked ? 6_000_000 : 20_000_000
        var bitRate = Math.min(ceiling, Math.max(4_000_000, Math.round(desiredStreamWidth * 14000)))
        var query =
          '?serial=' + encodeURIComponent(activeSerial) + '&width=' + desiredStreamWidth + '&bitRate=' + bitRate
        var origin = hostOrigin
        if (origin === '') {
          var fallbackScheme = window.location.protocol === 'https:' ? 'https:' : 'http:'
          origin = fallbackScheme + '//' + window.location.host
        }
        var socketBase = origin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
        // `onState` fires on every painted frame (60-120 Hz). Rendering the whole pane
        // at that rate re-renders the toolbar, an open menu and the HUD for no reason,
        // so the adapter keeps the newest state and publishes it at ~12 Hz. Phase
        // changes are published immediately: an error must not sit in a buffer.
        var pendingState = null
        var stateTimer = null
        var publishState = () => {
          stateTimer = null
          if (pendingState === null) return
          var next = pendingState
          pendingState = null
          setState(next)
        }
        var stream = new H264Stream(canvasRef.current, {
          onState: (next) => {
            if (next.phase !== 'paint') {
              if (stateTimer !== null) {
                clearTimeout(stateTimer)
                stateTimer = null
              }
              pendingState = null
              setState(next)
              return
            }
            pendingState = next
            if (stateTimer === null) stateTimer = setTimeout(publishState, 80)
          },
          onDescription: (next) => {
            deviceHeightRef.current = next !== null && next.height > 0 ? next.height : 0
            deviceWidthRef.current = next !== null && next.width > 0 ? next.width : 0
            setDescription(next)
          },
          onTouch: (backend) => {
            touchBackendRef.current = backend
            setTouchBackend(backend)
          },
        })
        streamRef.current = stream
        appliedWidthRef.current = desiredStreamWidth
        // An open stream is proof of the serial in use; keep the ref truthful even
        // if a future refactor moves the state around.
        activeSerialRef.current = activeSerial
        stream.open({
          websocket: socketBase + '/dsh-android/stream' + query,
          // Relative on purpose: `fetch` resolves it against whatever base the
          // page has, which is exactly what the Desktop IPC bridge forwards.
          http: '/dsh-android/stream-http' + query,
          keyframe: '/dsh-android/keyframe' + '?serial=' + encodeURIComponent(activeSerial),
        })
        return () => {
          // A queued readout must not fire after teardown, when the pane is gone.
          if (stateTimer !== null) {
            clearTimeout(stateTimer)
            stateTimer = null
          }
          pendingState = null
          stream.close()
          if (streamRef.current === stream) streamRef.current = null
        }
      }, [activeSerial, hostOrigin, detachedSerial, recording, streamEpoch])

      // A pane that is hidden - another tab selected, the sidebar collapsed, the whole
      // window backgrounded - keeps the device encoding and the browser decoding for
      // nobody. The host can stop the encoder without dropping the connection, so
      // tell it, and ask for a keyframe on the way back.
      React.useEffect(() => {
        var pane = paneRef.current
        if (pane === null) return undefined
        var onScreen = true
        var apply = () => {
          var wanted = onScreen && document.hidden !== true
          if (wanted === visibleRef.current) return
          visibleRef.current = wanted
          var stream = streamRef.current
          if (wanted) {
            stream?.resume()
            invoke('stream.resume', { serial: activeSerialRef.current }).catch(() => {})
            return
          }
          stream?.pause()
          invoke('stream.pause', { serial: activeSerialRef.current }).catch(() => {})
        }
        var observer = null
        if (typeof IntersectionObserver !== 'undefined') {
          observer = new IntersectionObserver(
            (entries) => {
              onScreen = entries.length === 0 ? true : entries[0].isIntersecting
              apply()
            },
            { threshold: 0.01 },
          )
          observer.observe(pane)
        }
        document.addEventListener('visibilitychange', apply)
        return () => {
          document.removeEventListener('visibilitychange', apply)
          observer?.disconnect()
        }
      }, [])

      // A sharper stream needs the encoder restarted at a new size, which costs one
      // keyframe and a brief stall — so only a material change triggers it, and a
      // resize that keeps moving is coalesced into one restart.
      React.useEffect(() => {
        var applied = appliedWidthRef.current
        if (applied <= 0) return undefined
        var ratio = desiredStreamWidth / applied
        if (ratio > 0.9 && ratio < 1.1) return undefined
        if (widthTimerRef.current !== null) clearTimeout(widthTimerRef.current)
        widthTimerRef.current = setTimeout(() => {
          widthTimerRef.current = null
          if (streamRef.current === null) return
          var target = desiredStreamWidth
          if (Math.abs(target - appliedWidthRef.current) / appliedWidthRef.current < 0.1) return
          appliedWidthRef.current = target
          invoke('stream.width', { serial: activeSerial, width: target })
        }, 500)
        return () => {
          if (widthTimerRef.current !== null) {
            clearTimeout(widthTimerRef.current)
            widthTimerRef.current = null
          }
        }
      }, [desiredStreamWidth, activeSerial])

      /**
       * Scroll the device from a wheel or trackpad gesture, on both axes.
       *
       * Not every touch target scrolls through `input scroll`, and that command
       * costs a JVM per notch, so wheel deltas are replayed as the gesture a finger
       * would make: press, move, release. One press lasts as long as the wheel keeps
       * arriving and is lifted shortly after it stops, which is what makes a
       * trackpad swipe feel continuous instead of a series of jolts.
       *
       * A trackpad reports both axes, so horizontal swipes work the same way. A
       * mouse with one wheel gets horizontal scrolling by holding Shift, which the
       * browser may deliver as `deltaX` on its own or as `deltaY` with `shiftKey`.
       * @param {number} pixelsX - device pixels to travel to the right (negative left).
       * @param {number} pixelsY - device pixels to travel down (negative up).
       */
      function wheelScrollBy(pixelsX, pixelsY) {
        var serial = activeSerialRef.current
        var width = deviceWidthRef.current
        var height = deviceHeightRef.current
        if (serial === '' || width <= 0 || height <= 0) return
        if (dragRef.current !== null) return // a real drag owns the touch right now
        if (pixelsX === 0 && pixelsY === 0) return
        var wheel = wheelRef.current
        if (!wheel.active) {
          wheel.active = true
          // Start from the middle: this is a scroll, not a continuation of wherever
          // the pointer happens to rest.
          wheel.fingerX = 0.5
          wheel.fingerY = 0.5
          wheel.lastSentAt = undefined
          invoke('input.drag.start', { serial: serial, x: wheel.fingerX, y: wheel.fingerY })
        }
        // Content follows the finger: scrolling right moves the content left, which
        // is a finger travelling left.
        wheel.pendingX += -pixelsX / width
        wheel.pendingY += -pixelsY / height
        pumpWheel(serial)
        armWheelIdle(serial)
      }

      /**
       * Emit the accumulated wheel movement, at the rate the wire can take.
       * @param {string} serial - the device.
       */
      function pumpWheel(serial) {
        var wheel = wheelRef.current
        if (!wheel.active || (wheel.pendingX === 0 && wheel.pendingY === 0)) return
        var now = performance.now()
        var interval = touchBackendRef.current === 'injector' ? DRAG_THROTTLE_FAST_MS : DRAG_THROTTLE_MS
        if (wheel.lastSentAt !== undefined && now - wheel.lastSentAt < interval) {
          if (wheel.timer === null) {
            wheel.timer = setTimeout(() => {
              wheel.timer = null
              pumpWheel(serial)
            }, interval - (now - wheel.lastSentAt))
          }
          return
        }
        wheel.lastSentAt = now
        var nextX = wheel.fingerX + wheel.pendingX
        var nextY = wheel.fingerY + wheel.pendingY
        var clampedX = nextX < WHEEL_EDGE_LOW ? WHEEL_EDGE_LOW : nextX > WHEEL_EDGE_HIGH ? WHEEL_EDGE_HIGH : nextX
        var clampedY = nextY < WHEEL_EDGE_LOW ? WHEEL_EDGE_LOW : nextY > WHEEL_EDGE_HIGH ? WHEEL_EDGE_HIGH : nextY
        if (clampedX !== nextX || clampedY !== nextY) {
          // An edge ends this stroke. Lift, grab from the mirrored side of the axis
          // that ran out and carry the remainder over, which is how repeated swipes
          // keep scrolling instead of pinning the picture against the edge.
          wheel.pendingX = nextX - clampedX
          wheel.pendingY = nextY - clampedY
          wheel.fingerX = clampedX
          wheel.fingerY = clampedY
          invoke('input.drag.move', { serial: serial, x: clampedX, y: clampedY })
          invoke('input.drag.end', { serial: serial, x: clampedX, y: clampedY })
          wheel.active = false
          wheel.lastSentAt = undefined
          if (wheel.pendingX !== 0 || wheel.pendingY !== 0) {
            wheel.active = true
            if (clampedX !== nextX) {
              wheel.fingerX = nextX < WHEEL_EDGE_LOW ? WHEEL_EDGE_HIGH : WHEEL_EDGE_LOW
            }
            if (clampedY !== nextY) {
              wheel.fingerY = nextY < WHEEL_EDGE_LOW ? WHEEL_EDGE_HIGH : WHEEL_EDGE_LOW
            }
            invoke('input.drag.start', { serial: serial, x: wheel.fingerX, y: wheel.fingerY })
            pumpWheel(serial)
          }
          return
        }
        wheel.pendingX = 0
        wheel.pendingY = 0
        wheel.fingerX = nextX
        wheel.fingerY = nextY
        invoke('input.drag.move', { serial: serial, x: wheel.fingerX, y: wheel.fingerY })
      }

      /**
       * Lift the wheel gesture once the wheel falls quiet.
       * @param {string} serial - the device.
       */
      function armWheelIdle(serial) {
        var wheel = wheelRef.current
        if (wheel.idle !== null) clearTimeout(wheel.idle)
        wheel.idle = setTimeout(() => {
          wheel.idle = null
          pumpWheel(serial)
          endWheel(serial)
        }, WHEEL_IDLE_MS)
      }

      /**
       * Release a wheel gesture, always lifting the finger.
       * @param {string} serial - the device.
       */
      function endWheel(serial) {
        var wheel = wheelRef.current
        if (typeof serial !== 'string' || serial === '') {
          // Nothing was scrolled, but clear any scheduled work.
          if (wheel.timer !== null) clearTimeout(wheel.timer)
          wheel.timer = null
          wheel.active = false
          wheel.pendingX = 0
          wheel.pendingY = 0
          return
        }
        if (wheel.timer !== null) {
          clearTimeout(wheel.timer)
          wheel.timer = null
        }
        if (!wheel.active) return
        wheel.active = false
        wheel.pendingX = 0
        wheel.pendingY = 0
        wheel.lastSentAt = undefined
        invoke('input.drag.end', { serial: serial, x: wheel.fingerX, y: wheel.fingerY })
      }

      // Wheel and trackpad scrolling.
      //
      // The listener lives on `window` in the capture phase, not on the stage: the
      // surrounding panel is itself a scroll container and may consume wheel events
      // in its own capture handler, in which case a listener on the picture never
      // runs and the panel scrolls instead of the device. Capture at the window is
      // the first handler in the path, so the event is claimed before anything else
      // sees it. It has to be non-passive, otherwise `preventDefault()` is ignored.
      React.useEffect(() => {
        var onWheel = (event) => {
          // Count every wheel the window sees, before any guard: that separates
          // "the event never arrived" from "we saw it and declined it".
          wheelSeenRef.current += 1
          if (wheelSeenTimerRef.current === null) {
            wheelSeenTimerRef.current = setTimeout(() => {
              wheelSeenTimerRef.current = null
              setWheelStats({
                seen: wheelSeenRef.current,
                claimed: wheelClaimedRef.current,
                reason: wheelReasonRef.current,
                target: wheelTargetRef.current,
              })
            }, 250)
          }
          var stage = stageRef.current
          var pane = paneRef.current
          var target = event.target
          // The menus live inside the pane and one of them scrolls; claiming a wheel
          // over them would scroll the phone instead of the list under the pointer.
          // The log drawer scrolls its own body for the same reason: a wheel over the
          // console must read history, not swipe the device.
          if (target instanceof Element && target.closest('.dsh-android-logs') !== null) return
          if (target instanceof Element && target.closest('.dsh-android-menu, .dsh-android-bar') !== null) return
          var targetName =
            target instanceof Element ? target.className || target.tagName : target === null ? 'null' : typeof target
          var path = typeof event.composedPath === 'function' ? event.composedPath() : null
          // Three independent ways to say "this wheel is ours": the pointer is over
          // the picture, the event's path includes the picture, or the event's target
          // lives inside this pane. Each covers a case the others miss — a pointer
          // that was already inside before the page loaded never fires `enter`, a
          // retargeting boundary hides the path, and a replaced node makes a stale
          // ref useless.
          var overPicture =
            hoveringStageRef.current ||
            (stage !== null && path !== null && path.indexOf(stage) !== -1) ||
            (pane !== null && target instanceof Node && pane.contains(target))
          if (!overPicture) {
            wheelReasonRef.current = stage === null ? 'no-stage' : path === null ? 'no-path' : 'not-over'
            wheelTargetRef.current = String(targetName).slice(0, 40)
            return
          }
          if (activeSerialRef.current === '') {
            wheelReasonRef.current = 'no-serial'
            wheelTargetRef.current = String(targetName).slice(0, 40)
            return
          }
          wheelReasonRef.current = ''
          event.preventDefault()
          event.stopPropagation()
          wheelClaimedRef.current += 1
          var height = deviceHeightRef.current > 0 ? deviceHeightRef.current : 2760
          var width = deviceWidthRef.current > 0 ? deviceWidthRef.current : 1256
          var deltaX = event.deltaX || 0
          var deltaY = event.deltaY || 0
          // Shift turns a single-wheel mouse into a horizontal one. Chromium usually
          // delivers that as `deltaX` already, but not everywhere, so the modifier is
          // honoured explicitly.
          if (event.shiftKey === true && Math.abs(deltaX) < 1) {
            deltaX = deltaY
            deltaY = 0
          }
          var pixelsX = wheelScrollPixels(deltaX, event.deltaMode, width)
          var pixelsY = wheelScrollPixels(deltaY, event.deltaMode, height)
          if (pixelsX === 0 && pixelsY === 0) return
          wheelScrollBy(pixelsX, pixelsY)
        }
        window.addEventListener('wheel', onWheel, { passive: false, capture: true })
        console.info('[dsh-android] wheel listener ready')
        return () => window.removeEventListener('wheel', onWheel, { capture: true })
      }, [])

      /**
       * Sample the path to the device while it is a network one.
       *
       * Over a cable this is noise; over Wi-Fi it is the number that explains the
       * feel. A median of 14 ms with one sample in twenty at 359 ms is a link
       * problem, and no amount of pipeline tuning changes it — showing it makes
       * the difference visible instead of mysterious.
       */
      React.useEffect(() => {
        setLinkRtt(-1)
        setLinkWorst(-1)
        if (typeof activeSerial !== 'string' || !activeSerial.includes(':')) return undefined
        var cancelled = false
        var timer = 0
        var sample = () => {
          invoke('link.probe', { serial: activeSerial }).then((answer) => {
            if (cancelled || !answer.ok) return
            var rtt = Number(answer.rtt)
            if (!Number.isFinite(rtt)) return
            setLinkRtt(rtt)
            setLinkWorst((current) => (current < 0 ? rtt : Math.max(Math.round(current * 0.85), rtt)))
          })
          timer = setTimeout(sample, 4000)
        }
        sample()
        return () => {
          cancelled = true
          if (timer !== 0) clearTimeout(timer)
        }
      }, [activeSerial])

      // Turn paint events into a throttled readout rather than a re-render per
      // frame: at 120 fps a state update per frame would cost more than painting.
      var statsTimer = React.useRef(0)
      React.useEffect(() => {
        if (state.phase !== 'paint') return
        var now = Date.now()
        if (now - statsTimer.current < 400) return
        statsTimer.current = now
        setPainted({
          fps: state.fps || 0,
          count: state.painted || 0,
          coalesced: state.coalesced || 0,
          dropped: state.dropped || 0,
          resyncs: state.resyncs || 0,
          latency: typeof state.latency === 'number' ? state.latency : -1,
        })
      }, [state])

      React.useEffect(() => {
        return () => {
          if (toastTimer.current !== null) clearTimeout(toastTimer.current)
          releasePendingDrag()
          endWheel(activeSerialRef.current)
          // A recording is a host-side process with an open file; leaving it running
          // after the pane is gone would keep writing for nobody.
          if (recordingRef.current) {
            invoke('record.stop', { serial: recordSerialRef.current || activeSerialRef.current }).catch(() => {})
          }
          if (streamRef.current !== null) streamRef.current.close()
        }
      }, [])

      // Opening the drawer attaches the host to the device's logcat; closing it
      // detaches again, so the host is never tailing a buffer nobody reads. The
      // serial is captured for the teardown: it must stop the logger it started even
      // if the device selection has changed by then.
      React.useEffect(() => {
        if (!logsOpen) return undefined
        var serial = activeSerial
        var cancelled = false
        logCursorRef.current = 0
        setLogCursor(0)
        setLogLines([])
        setLogDropped(0)
        setLogAtBottom(true)
        logReadyRef.current = false
        setLogReady(false)
        if (serial === '') return undefined
        invoke('log.start', { serial: serial }).then((answer) => {
          if (cancelled) return
          if (answer === null || answer.ok !== true) {
            flash((answer && answer.error) || '无法读取设备日志')
            return
          }
          logCursorRef.current = typeof answer.cursor === 'number' ? answer.cursor : 0
          setLogCursor(logCursorRef.current)
          logReadyRef.current = true
          setLogReady(true)
        })
        return () => {
          cancelled = true
          invoke('log.stop', { serial: serial }).catch(() => {})
        }
      }, [logsOpen, activeSerial])

      // Poll the tail while the drawer is open, awake and attached. One request at a
      // time, scheduled recursively: an interval would stack requests when the host
      // is slow, and the cursor has to advance in the order answers arrive.
      React.useEffect(() => {
        // `logReadyRef` is checked as well as the state: opening the drawer again
        // runs this effect before the `setLogReady(false)` above has been rendered,
        // and polling in that gap would tail a logger the host has not attached yet.
        if (!logsOpen || logPaused || logReady !== true || logReadyRef.current !== true || activeSerial === '') return undefined
        var serial = activeSerial
        var cancelled = false
        var timer = null
        var schedule = () => {
          if (!cancelled) timer = setTimeout(tick, LOG_POLL_MS)
        }
        var tick = () => {
          timer = null
          if (cancelled) return
          // A hidden pane polls nothing: nobody can see the drawer, and the host
          // keeps the tail. The next tick picks up again once the pane is shown.
          if (visibleRef.current !== true) {
            schedule()
            return
          }
          invoke('log.tail', {
            serial: serial,
            cursor: logCursorRef.current,
            minLevel: logLevel,
            package: logPackageFilter(logFilter),
            limit: LOG_LIMIT,
          })
            .then((answer) => {
              if (cancelled || answer === null || answer.ok !== true) return
              if (typeof answer.cursor === 'number') {
                logCursorRef.current = answer.cursor
                setLogCursor(answer.cursor)
              }
              if (Number(answer.dropped) > 0) setLogDropped(Number(answer.dropped))
              var incoming = Array.isArray(answer.lines) ? answer.lines : []
              if (incoming.length > 0) {
                // One update for the whole page of lines. A state update per line
                // would re-render the drawer once per line and cost more than the
                // frame it is supposed to be keeping up with.
                setLogLines((current) => {
                  var next = current.concat(incoming)
                  return next.length > LOG_MAX_LINES ? next.slice(next.length - LOG_MAX_LINES) : next
                })
              }
            })
            .finally(schedule)
        }
        tick()
        return () => {
          cancelled = true
          if (timer !== null) clearTimeout(timer)
        }
      }, [logsOpen, logPaused, logReady, activeSerial, logLevel, logFilter])

      // Follow the newest line, but never yank the view away from someone who
      // scrolled up to read. `logLines` changes once per poll, so this runs once per
      // poll rather than once per line.
      React.useEffect(() => {
        if (!logsOpen || logAtBottom !== true) return
        var view = logViewRef.current
        if (view !== null) view.scrollTop = view.scrollHeight
      }, [logLines, logsOpen, logAtBottom])

      /**
       * Translate a pointer event into the device's own coordinate space.
       * @param {PointerEvent} event - the DOM event.
       * @returns {{x: number, y: number}|undefined} fractions of the picture.
       */
      function toFraction(event) {
        var canvas = canvasRef.current
        if (canvas === null) return undefined
        var rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return undefined
        return {
          x: (event.clientX - rect.left) / rect.width,
          y: (event.clientY - rect.top) / rect.height,
        }
      }

      /**
       * One pointer gesture, streamed to the device while it happens.
       *
       * A `swipe` is a single device command that performs the whole gesture, so
       * the picture only moved once the mouse was released. Following the cursor
       * instead means injecting incremental touch events (down / move… / up),
       * which costs one device-side JVM per event — ~33 ms, so the wire is
       * throttled to about 30 updates a second.
       *
       * A quick click must stay a single fast command, so the touch is not taken
       * over until the pointer either moves or is held: until then a release is
       * still one `input.tap`.
        *
        * Two gestures need their own owner rather than the generic drag path. A
        * double tap is two quick taps, so the second press is sent at once — before
        * the 40 ms arm delay can turn it into a drag. A long press is a finger held
        * down and then lifted, so once it is recognised no move is forwarded and its
        * release — and only its release — lifts the finger.
       */
      function onPointerDown(event) {
        if (activeSerial === '') return
        // Only the primary button drags; a right-click menu gesture must not.
        if (event.pointerType === 'mouse' && event.button !== 0) return
        var start = toFraction(event)
        if (start === undefined) return
        var serial = activeSerial
        var target = event.currentTarget

        // A second tap inside the double-tap window is its own fast tap, sent now.
        // Falling through to the drag path would arm the 40 ms timer, and the device
        // would see two slow presses instead of the quick pair it recognises.
        var previousTap = lastTapRef.current
        lastTapRef.current = null
        if (previousTap !== null && performance.now() - previousTap.at <= DOUBLE_TAP_MS) {
          if (Math.hypot(start.x - previousTap.x, start.y - previousTap.y) <= DOUBLE_TAP_SLOP) {
            invoke('input.tap', { serial: serial, x: start.x, y: start.y }).then((answer) => {
              if (!answer.ok) flash(answer.error || '点击失败')
            })
            return
          }
        }

        // A second finger turns the press into a pinch: the single-pointer gesture
        // has to let go first, because the device must see one two-pointer gesture,
        // not a finger down plus an unrelated second finger.
        var existing = dragRef.current
        if (existing !== null && existing.pointerId !== event.pointerId) {
          beginPinch(existing, event)
          return
        }
        // While a pinch is running every pointer belongs to it.
        if (pinchRef.current !== null) return

        // A wheel gesture is a finger the pointer never put down; a real press takes
        // the touch over from it, or the device would see two fingers for one hand.
        if (wheelRef.current.active) endWheel(serial)
        target.setPointerCapture?.(event.pointerId)

        var gesture = {
          // The serial is captured here, not read from a mount-time closure: the
          // unmount cleanup used to send its lift with '' and the host then refused
          // it whenever two transports of one phone were online.
          serial: serial,
          start: start,
          latest: start,
          armed: false,
          longPress: false,
          moved: false,
          armTimer: null,
          holdTimer: null,
          trailing: null,
          lastSentAt: 0,
          ended: false,
          pointerId: event.pointerId,
        }
        dragRef.current = gesture

        /**
         * Take the touch over: the device now sees a finger held down.
         *
         * One owner only: a long press that has already started must not be armed
         * again by this path — a second down for one press is exactly the duplicate
         * the single-owner rule exists to prevent.
         */
        function arm() {
          if (gesture.armed || gesture.ended || gesture.longPress) return
          gesture.armed = true
          if (gesture.armTimer !== null) {
            clearTimeout(gesture.armTimer)
            gesture.armTimer = null
          }
          // This press is being taken over as its own gesture, so it cannot be the
          // second half of a double tap (that would have been sent on pointerdown).
          lastTapRef.current = null
          invoke('input.drag.start', { serial: serial, x: gesture.start.x, y: gesture.start.y })
        }

        /**
         * The press has been held still long enough to be a long press.
         *
         * The hold timer does not start the touch — the 40 ms arm has already put the
         * finger down — it takes ownership of it: from here no move is forwarded (a
         * move would cancel Android's long press) and the release is a plain lift at
         * the point the press began.
         */
        function beginLongPress() {
          if (gesture.ended || gesture.longPress) return
          if (gesture.holdTimer !== null) {
            clearTimeout(gesture.holdTimer)
            gesture.holdTimer = null
          }
          // Defensive: if the 40 ms arm has not run yet, the long press starts the
          // touch itself. `arm` is a no-op once armed, so the finger is never down
          // twice.
          arm()
          gesture.longPress = true
          if (gesture.trailing !== null) {
            clearTimeout(gesture.trailing)
            gesture.trailing = null
          }
        }

        /** Push the newest position, but no faster than the device can consume. */
        function pump() {
          if (gesture.ended || !gesture.armed || gesture.longPress) return
          var now = performance.now()
          var interval = touchBackendRef.current === 'injector' ? DRAG_THROTTLE_FAST_MS : DRAG_THROTTLE_MS
          var wait = interval - (now - gesture.lastSentAt)
          if (wait > 0) {
            // Keep only the newest position: a drag does not replay history.
            if (gesture.trailing === null) {
              gesture.trailing = setTimeout(function () {
                gesture.trailing = null
                pump()
              }, wait)
            }
            return
          }
          gesture.lastSentAt = now
          invoke('input.drag.move', { serial: serial, x: gesture.latest.x, y: gesture.latest.y })
        }

        // A held press becomes a drag even without movement, so a long-press works.
        gesture.armTimer = setTimeout(arm, DRAG_ARM_MS)
        // A press that stays inside the movement threshold this long is a long press.
        gesture.holdTimer = setTimeout(beginLongPress, LONG_PRESS_MS)

        function onMove(moveEvent) {
          var at = toFraction(moveEvent)
          if (at === undefined) return
          // The long press owns the touch. Forwarding a move would make Android
          // cancel the long press it is already showing, and the release would lift
          // at a point the device never travelled to.
          if (gesture.longPress) return
          gesture.latest = at
          var far = Math.abs(at.x - start.x) > DRAG_MOVE_THRESHOLD || Math.abs(at.y - start.y) > DRAG_MOVE_THRESHOLD
          if (far) {
            gesture.moved = true
            // It is a drag, not a long press. Retire the hold timer whether or not
            // the press is already armed: a long drag would otherwise be frozen
            // mid-way at 600 ms and lift back where it started.
            if (gesture.holdTimer !== null) {
              clearTimeout(gesture.holdTimer)
              gesture.holdTimer = null
            }
            if (!gesture.armed) arm()
          }
          pump()
        }

        /** Drop every listener and timer this gesture owns. */
        function detachGesture() {
          if (gesture.armTimer !== null) clearTimeout(gesture.armTimer)
          if (gesture.holdTimer !== null) clearTimeout(gesture.holdTimer)
          if (gesture.trailing !== null) clearTimeout(gesture.trailing)
          gesture.armTimer = null
          gesture.holdTimer = null
          gesture.trailing = null
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onCancel)
        }
        gesture.detach = detachGesture

        function finish(cancelled) {
          if (gesture.ended) return
          gesture.ended = true
          detachGesture()
          if (dragRef.current === gesture) dragRef.current = null

          if (gesture.longPress) {
            // Single owner: the long press put the finger down, so it is the only
            // path that lifts it. Falling through would also send a move and a
            // second end for one press, which the device reads as a tap followed by
            // a stray lift.
            invoke('input.drag.end', { serial: serial, x: gesture.start.x, y: gesture.start.y })
            return
          }

          // A release that never left the touch slop is a tap, whichever path carried
          // it: a human click lasts longer than the 40 ms arm, so most clicks reach
          // the device as a down/up drag pair — and the next press still has to pair
          // with them for a double tap. Where and when it ended is all the second
          // press needs.
          if (!cancelled && !gesture.moved) {
            lastTapRef.current = { at: performance.now(), x: gesture.start.x, y: gesture.start.y }
          }

          if (!gesture.armed) {
            // Never became a drag: one command, as before.
            invoke('input.tap', { serial: serial, x: gesture.start.x, y: gesture.start.y }).then((answer) => {
              if (!answer.ok) flash(answer.error || '点击失败')
            })
            return
          }
          // Always lift where the pointer actually is. On a cancel that is the
          // current position too: moving the finger back to where it started would
          // make the device scroll back the other way.
          var endX = gesture.latest.x
          var endY = gesture.latest.y
          if (!cancelled) {
            // Land on the final position so a fast flick does not stop short; a
            // duplicate position is discarded on the host.
            invoke('input.drag.move', { serial: serial, x: endX, y: endY })
          }
          invoke('input.drag.end', { serial: serial, x: endX, y: endY })
        }
        function onUp() {
          finish(false)
        }
        function onCancel() {
          finish(true)
        }

        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onCancel)
      }

      /** Lift every finger of the pinch in flight. */
      function releasePinch(cancelled) {
        var pinch = pinchRef.current
        if (pinch === null) return
        pinchRef.current = null
        pinch.ended = true
        if (pinch.trailing !== null) clearTimeout(pinch.trailing)
        pinch.trailing = null
        window.removeEventListener('pointermove', pinch.onMove)
        window.removeEventListener('pointerup', pinch.onUp)
        window.removeEventListener('pointercancel', pinch.onUp)
        var points = pinch.points
        invoke('input.pinch.end', {
          serial: pinch.serial,
          x1: points[0][0],
          y1: points[0][1],
          x2: points[1][0],
          y2: points[1][1],
        }).catch(() => {})
      }

      /**
       * Turn a press plus a second finger into a two-finger gesture.
       * @param {object} first - the single-pointer gesture already in flight.
       * @param {PointerEvent} event - the second pointer's `pointerdown`.
       */
      function beginPinch(first, event) {
        var second = toFraction(event)
        if (second === undefined) return
        var serial = first.serial
        // The first finger may already be on the device; lift it so the device sees
        // one clean two-pointer gesture instead of a leftover single one.
        if (first.armed === true && first.longPress !== true) {
          invoke('input.drag.end', { serial: serial, x: first.latest.x, y: first.latest.y })
        }
        first.ended = true
        if (typeof first.detach === 'function') first.detach()
        if (dragRef.current === first) dragRef.current = null
        lastTapRef.current = null

        var pinch = {
          serial: serial,
          ids: [first.pointerId, event.pointerId],
          points: [
            [first.latest.x, first.latest.y],
            [second.x, second.y],
          ],
          lastSentAt: 0,
          trailing: null,
          ended: false,
        }
        pinchRef.current = pinch

        invoke('input.pinch.start', {
          serial: serial,
          x1: pinch.points[0][0],
          y1: pinch.points[0][1],
          x2: pinch.points[1][0],
          y2: pinch.points[1][1],
        }).then((answer) => {
          if (!answer.ok) {
            releasePinch(true)
            flash(answer.error || '双指手势不被支持')
          }
        })

        /** Push both finger positions, at the rate the device can take. */
        function pumpPinch() {
          if (pinch.ended) return
          var now = performance.now()
          var wait = pinch.lastSentAt + PINCH_THROTTLE_MS - now
          if (wait > 0) {
            if (pinch.trailing === null) {
              pinch.trailing = setTimeout(() => {
                pinch.trailing = null
                pumpPinch()
              }, wait)
            }
            return
          }
          pinch.lastSentAt = now
          invoke('input.pinch.move', {
            serial: pinch.serial,
            x1: pinch.points[0][0],
            y1: pinch.points[0][1],
            x2: pinch.points[1][0],
            y2: pinch.points[1][1],
          })
        }

        pinch.onMove = (moveEvent) => {
          if (pinch.ended) return
          var at = toFraction(moveEvent)
          if (at === undefined) return
          var index = pinch.ids[0] === moveEvent.pointerId ? 0 : pinch.ids[1] === moveEvent.pointerId ? 1 : -1
          if (index < 0) return
          pinch.points[index] = [at.x, at.y]
          pumpPinch()
        }
        pinch.onUp = (upEvent) => {
          if (pinch.ids[0] !== upEvent.pointerId && pinch.ids[1] !== upEvent.pointerId) return
          releasePinch(upEvent.type === 'pointercancel')
        }
        window.addEventListener('pointermove', pinch.onMove)
        window.addEventListener('pointerup', pinch.onUp)
        window.addEventListener('pointercancel', pinch.onUp)
      }

      /** Lift a finger still down when the pane goes away mid-drag. */
      function releasePendingDrag() {
        if (pinchRef.current !== null) releasePinch(true)
        var gesture = dragRef.current
        if (gesture === null) return
        dragRef.current = null
        gesture.ended = true
        // Always tear down, armed or not: an unarmed press still owns the arm and
        // hold timers plus three window listeners, and those timers would otherwise
        // start a gesture on a pane that no longer exists.
        if (typeof gesture.detach === 'function') gesture.detach()
        if (!gesture.armed) return
        // Lift where the finger last was; a jump back to the start would scroll the
        // device the other way. A long press never forwarded a move, so its finger is
        // still at the point it began.
        var point = gesture.longPress ? gesture.start : gesture.latest
        invoke('input.drag.end', {
          serial: gesture.serial || activeSerialRef.current,
          x: point.x,
          y: point.y,
        })
      }

      /** Send a key event to the device. */
      function sendKey(key) {
        setMenu('')
        invoke('input.key', { serial: activeSerial, key: key }).then((answer) => {
          if (!answer.ok) flash(answer.error || ('按键 ' + key + ' 失败'))
        })
      }

      /** Capture a PNG and hand it to the conversation as a download. */
      function takeScreenshot() {
        setMenu('')
        invoke('screenshot', { serial: activeSerial }).then((answer) => {
          if (!answer.ok) {
            flash(answer.error || '截图失败')
            return
          }
          var link = document.createElement('a')
          link.href = answer.dataUrl
          link.download = 'android-' + activeSerial + '-' + Date.now() + '.png'
          link.click()
          flash('截图已保存')
        })
      }

      /** Copy the current hierarchy to the clipboard for pasting into a message. */
      function copyTree() {
        setMenu('')
        invoke('tree', { serial: activeSerial }).then((answer) => {
          if (!answer.ok) {
            flash(answer.error || '读取层级失败')
            return
          }
          var lines = (answer.nodes || [])
            .filter((node) => node.text || node.contentDesc || node.resourceId)
            .map((node) => {
              var box = node.center ? ' @' + node.center.x + ',' + node.center.y : ''
              return (node.resourceId || node.className || 'node') + ' "' + (node.text || node.contentDesc || '') + '"' + box
            })
          navigator.clipboard
            ?.writeText(lines.join('\n'))
            .then(() => flash('已复制 ' + lines.length + ' 个控件'))
            .catch(() => flash('复制失败，请检查剪贴板权限'))
        })
      }

      /** Type the composed text into the device. */
      function commitText() {
        if (text === '') {
          setTyping(false)
          return
        }
        invoke('input.text', { serial: activeSerial, text: text }).then((answer) => {
          if (!answer.ok) {
            flash(answer.error || '输入失败')
            return
          }
          setText('')
          setTyping(false)
        })
      }

      /** Put the clipboard's text into the typing field, ready to send. */
      function pasteText() {
        if (
          typeof navigator === 'undefined' ||
          navigator.clipboard === undefined ||
          navigator.clipboard === null ||
          typeof navigator.clipboard.readText !== 'function'
        ) {
          flash('无法读取剪贴板，请检查权限')
          return
        }
        navigator.clipboard
          .readText()
          .then((clipboard) => {
            var value = typeof clipboard === 'string' ? clipboard : ''
            if (value === '') {
              flash('剪贴板为空')
              return
            }
            setText((current) => (current === '' ? value : current + value))
          })
          .catch(() => flash('无法读取剪贴板，请检查权限'))
      }

      /**
       * Persist one device setting.
       *
       * The menu only changes when the host confirms: a rejected `device.set` (a
       * permission wall, an unsupported device) would otherwise leave the hint
       * claiming a value the device never took.
       * @param {string} key - the setting name.
       * @param {unknown} value - the value to apply.
       */
      function setDeviceSetting(key, value) {
        if (activeSerial === '') {
          flash('未连接设备')
          return
        }
        invoke('device.set', { serial: activeSerial, key: key, value: value }).then((answer) => {
          if (answer === null || typeof answer !== 'object' || answer.ok !== true) {
            flash((answer && answer.error) || '设置失败')
            return
          }
          var applied = answer.value === undefined ? value : answer.value
          setDeviceSettings((current) => {
            var next = Object.assign({}, current === null ? SETTINGS_DEFAULTS : current)
            next[key] = applied
            return next
          })
        })
      }

      /**
       * Step a setting to the next value in its cycle.
       * @param {string} key - the setting name.
       */
      function cycleDeviceSetting(key) {
        var cycle = DEVICE_SETTING_CYCLES[key]
        if (!Array.isArray(cycle) || cycle.length === 0) return
        var at = cycleIndex(key, settings[key])
        setDeviceSetting(key, cycle[(at + 1) % cycle.length])
      }

      /**
       * Flip a boolean setting.
       * @param {string} key - the setting name.
       */
      function toggleDeviceSetting(key) {
        setDeviceSetting(key, settings[key] !== true)
      }

      /**
       * Start recording the device's screen; the host owns the file.
       *
       * Recording and streaming compete for the device's single screen recorder, so
       * the stream is shut down first and only brought back when the recording
       * stops. The stream effect owns re-opening it: `recording` is one of its
       * dependencies, and a failed start bumps `streamEpoch` to put it back.
       */
      function startRecording() {
        if (activeSerial === '') {
          flash('未连接设备')
          return
        }
        var serial = activeSerial
        if (streamRef.current !== null) {
          streamRef.current.close()
          streamRef.current = null
        }
        invoke('stream.stop', { serial: serial }).catch(() => {})
        invoke('record.start', { serial: serial }).then((answer) => {
          if (answer === null || typeof answer !== 'object' || answer.ok !== true) {
            flash((answer && answer.error) || '开始录屏失败')
            // The stream was closed above; bump the effect so it is opened again
            // instead of leaving a frozen last frame behind the failure toast.
            setStreamEpoch((current) => current + 1)
            return
          }
          recordingRef.current = true
          recordSerialRef.current = serial
          setRecording(true)
          setRecordStartedAt(Date.now())
          setRecordElapsed(0)
          flash('开始录屏')
        })
      }

      /** Stop recording and tell the user where the file landed and how big it is. */
      function stopRecording() {
        var serial = recordSerialRef.current !== '' ? recordSerialRef.current : activeSerial
        invoke('record.stop', { serial: serial }).then((answer) => {
          if (answer === null || typeof answer !== 'object' || answer.ok !== true) {
            // The host may still be recording: keep the row honest and let the user
            // press 停止录屏 again rather than marking a file that is still open.
            flash((answer && answer.error) || '停止录屏失败')
            return
          }
          recordingRef.current = false
          recordSerialRef.current = ''
          // Flipping the state re-runs the stream effect, which reopens the stream.
          setRecording(false)
          var path = typeof answer.path === 'string' && answer.path !== '' ? answer.path : '设备上的录屏文件'
          flash('录屏已保存：' + path + '（' + formatBytes(answer.bytes) + '）')
        })
      }

      /** Drop the lines on screen; the host cursor stays, so new lines keep coming. */
      function clearLogs() {
        setLogLines([])
        setLogDropped(0)
        setLogAtBottom(true)
      }

      /** Copy exactly what the drawer shows, in the same order. */
      function copyLogs() {
        var body = logVisible.map(logLineText).join('\n')
        if (body === '') {
          flash('没有可复制的日志')
          return
        }
        if (
          typeof navigator === 'undefined' ||
          navigator.clipboard === undefined ||
          navigator.clipboard === null ||
          typeof navigator.clipboard.writeText !== 'function'
        ) {
          flash('复制失败，请检查剪贴板权限')
          return
        }
        navigator.clipboard
          .writeText(body)
          .then(() => flash('已复制 ' + logVisible.length + ' 行日志'))
          .catch(() => flash('复制失败，请检查剪贴板权限'))
      }

      /**
       * Track whether the view is at the bottom, so appended lines only follow when
       * the user is already there.
       * @param {object} event - the scroll event.
       */
      function onLogScroll(event) {
        var element = event.currentTarget
        var atBottom = element.scrollHeight - element.scrollTop - element.clientHeight <= LOG_BOTTOM_PX
        setLogAtBottom((current) => (current === atBottom ? current : atBottom))
      }

      // `stalled` is still a live session from the user's point of view: the
      // watchdog is asking for a keyframe, and disabling the controls during
      // that second would make the toolbar flicker.
      // The device's coded size, from the SPS the host sent. Until it arrives
      // the pane shows the connecting overlay, so there is nothing to size.
      var videoW = description !== null && description.width > 0 ? description.width : 0
      var videoH = description !== null && description.height > 0 ? description.height : 0

      // Declared before `fitted` on purpose: with `var` hoisting, reading them
      // from the memo body would otherwise see `undefined` and silently pin every
      // mode to the `contain` branch.
      var fit = prefs.fit
      var frame = prefs.frame

      /** The picture's on-screen size; see {@link fitCanvasSize} for why it is computed. */
      var fitted = React.useMemo(
        () =>
          fitCanvasSize({
            videoWidth: videoW,
            videoHeight: videoH,
            stageWidth: stageBox.w,
            stageHeight: stageBox.h,
            fit: fit,
            frame: frame,
          }),
        [videoW, videoH, stageBox.w, stageBox.h, fit, frame],
      )

      var live = state.phase === 'paint' || state.phase === 'open' || state.phase === 'stalled'
      var waiting = state.phase === 'connecting'
      var activeDevice = devices.find((device) => device.serial === activeSerial)
      var deviceName = activeDevice ? activeDevice.name || activeDevice.serial : activeSerial || '未连接设备'

      /**
       * One row of the feature menu.
       * @param {object} options - `{label, hint, selected, disabled, onClick}`.
       */
      function menuItem(options) {
        return h(
          'button',
          {
            type: 'button',
            className: 'dsh-android-menuItem',
            'data-selected': options.selected === true ? 'true' : 'false',
            disabled: options.disabled === true,
            onClick: options.onClick,
          },
          h('span', { className: 'dsh-android-check', 'aria-hidden': 'true' }, '✓'),
          h('span', { className: 'dsh-android-menuLabel' }, options.label),
          options.hint ? h('span', { className: 'dsh-android-menuHint' }, options.hint) : null,
        )
      }

      // The details popover is the one place that needs the device's real resolution
      // (everything else works from the coded size), so it is fetched on open rather
      // than kept around: `screen.size` is cached on the host after the first call.
      React.useEffect(() => {
        if (menu !== 'details' || activeSerial === '') return undefined
        var cancelled = false
        invoke('screen.size', { serial: activeSerial }).then((answer) => {
          if (cancelled || !answer.ok) return
          if (answer.size !== undefined && answer.size.width > 0) setNativeSize(answer.size)
        })
        return () => {
          cancelled = true
        }
      }, [menu, activeSerial])

      // The settings rows show the device's own values, so they are fetched when the
      // menu opens rather than kept around and guessed at: the device is the source
      // of truth, and another tool may have changed a setting meanwhile.
      React.useEffect(() => {
        if (menu !== 'features' || activeSerial === '') return undefined
        var cancelled = false
        invoke('device.settings', { serial: activeSerial }).then((answer) => {
          if (cancelled || answer === null || answer.ok !== true) return
          if (answer.settings !== undefined && answer.settings !== null) setDeviceSettings(answer.settings)
        })
        return () => {
          cancelled = true
        }
      }, [menu, activeSerial])

      // The elapsed hint ticks once a second and only while a recording is live: an
      // always-on interval would keep the pane rendering for nothing.
      React.useEffect(() => {
        if (!recording) return undefined
        var tick = () => setRecordElapsed(Math.max(0, Math.round((Date.now() - (recordStartedAt || Date.now())) / 1000)))
        tick()
        var timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
      }, [recording, recordStartedAt])

      /**
       * Use the device from the computer with its own panel dark.
       *
       * A powered-down display would engage the keyguard and the stream would show
       * the lock clock instead of the app, so this dims the panel to zero instead:
       * brightness does not affect composition, and the stream is pixel-identical
       * either way. The host saves the previous settings and restores them when
       * this is switched off or the plugin unloads.
       */
      function toggleDim() {
        setMenu('')
        var next = !dimmed
        var serial = activeSerial
        setDimSerials((current) => (next ? current.concat([serial]) : current.filter((entry) => entry !== serial)))
        invoke('screen.dim', { serial: serial, dim: next }).then((answer) => {
          if (!answer.ok) {
            setDimSerials((current) => (next ? current.filter((entry) => entry !== serial) : current.concat([serial])))
            flash(answer.error || '切换息屏失败')
          }
        })
      }

      /**
       * Hand this device over to the LAN, once.
       *
       * Switching back is not a mode toggle: choosing the USB entry in the device
       * list does it, because both transports can be live at the same time.
       */
      function enableWireless() {
        if (wirelessBusy) return
        setWirelessBusy(true)
        invoke('wireless.enable', { serial: activeSerial }).then((answer) => {
          setWirelessBusy(false)
          if (!answer.ok) {
            flash(answer.error || '启用无线失败')
            return
          }
          var next = typeof answer.serial === 'string' && answer.serial !== '' ? answer.serial : activeSerial
          if (next !== activeSerial) setActiveSerial(next)
          flash('已切换到无线 ' + next)
          refreshDevices()
        })
      }

      /** One read-only row of the details popover. */
      function detailRow(key, label, value) {
        return h(
          'div',
          { key: key, className: 'dsh-android-detailRow' },
          h('span', { className: 'dsh-android-detailKey' }, label),
          h('span', { className: 'dsh-android-detailValue' }, value),
        )
      }

      /**
       * What this pane is actually doing: the device, the picture and the stream.
       *
       * The HUD answers "is it healthy right now"; this answers "what am I connected
       * to", which is the question that comes before choosing a device or trusting a
       * measurement.
       */
      function detailsMenu() {
        if (menu !== 'details') return null
        var phaseLabels = {
          paint: '运行中',
          open: '已连接',
          connecting: '连接中',
          stalled: '卡顿（已请求关键帧）',
          closed: '已断开',
          error: '出错',
          unsupported: '浏览器不支持 WebCodecs',
          'no-device': '未选择设备',
          recording: '录屏中（串流已暂停）',
        }
        var kindLabel =
          activeDevice === undefined
            ? '—'
            : activeDevice.kind === 'emulator'
              ? '模拟器'
              : activeDevice.kind === 'network'
                ? 'Wi-Fi'
                : 'USB'
        var rows = []
        rows.push(h('div', { key: 'g-device', className: 'dsh-android-menuGroup' }, '设备'))
        rows.push(detailRow('name', '名称', deviceName))
        rows.push(detailRow('serial', '序列号', activeSerial === '' ? '—' : activeSerial))
        rows.push(detailRow('kind', '连接', kindLabel))
        if (activeDevice !== undefined) {
          var android = activeDevice.androidVersion === '' ? 'Android' : 'Android ' + activeDevice.androidVersion
          rows.push(detailRow('os', '系统', activeDevice.sdk > 0 ? android + '（API ' + activeDevice.sdk + '）' : android))
        }
        rows.push(h('div', { key: 'g-picture', className: 'dsh-android-menuGroup' }, '画面'))
        rows.push(
          detailRow(
            'native',
            '原生分辨率',
            nativeSize !== null && nativeSize !== undefined && nativeSize.width > 0
              ? nativeSize.width + '×' + nativeSize.height
              : nativeWidth > 0
                ? nativeWidth + '×…'
                : '—',
          ),
        )
        rows.push(detailRow('coded', '编码分辨率', description === null ? '—' : description.width + '×' + description.height))
        rows.push(
          detailRow(
            'shown',
            '面板显示',
            // `fitted` is undefined until the first SPS gives the picture a size;
            // reading through it here crashed the whole pane the first time 详情 was
            // opened before the stream had produced one.
            fitted !== undefined && fitted !== null && fitted.width > 0 && fitted.height > 0
              ? Math.round(fitted.width) + '×' + Math.round(fitted.height)
              : '—',
          ),
        )
        rows.push(detailRow('codec', '编码格式', description === null ? '—' : description.codec))
        rows.push(h('div', { key: 'g-stream', className: 'dsh-android-menuGroup' }, '串流'))
        rows.push(detailRow('phase', '状态', phaseLabels[state.phase] ?? String(state.phase)))
        rows.push(detailRow('transport', '传输', state.transport === 'http' ? 'HTTP（fetch）' : 'WebSocket'))
        rows.push(detailRow('fps', '帧率', painted.fps + ' fps'))
        rows.push(detailRow('latency', '延迟', painted.latency >= 0 ? Math.round(painted.latency) + ' ms' : '—'))
        rows.push(detailRow('painted', '上屏', String(painted.count)))
        rows.push(detailRow('coalesced', '合并', String(painted.coalesced)))
        rows.push(detailRow('dropped', '丢弃', String(painted.dropped)))
        rows.push(detailRow('touch', '触摸', touchBackend === 'injector' ? '注入器（快）' : 'input 回退'))
        rows.push(detailRow('dim', '息屏', dimmed ? '已开启' : '关闭'))
        if (linkRtt >= 0) {
          rows.push(detailRow('rtt', '链路', linkRtt + ' ms' + (linkWorst > linkRtt * 2 ? '（峰值 ' + linkWorst + '）' : '')))
        }
        return h('div', { key: 'details', className: 'dsh-android-menu dsh-android-details', 'data-anchor': 'right' }, rows)
      }

      /**
       * The log console, drawn over the bottom of the picture.
       *
       * It lives inside the stage rather than below the toolbar: the pane is only
       * ~340px wide and a permanent log strip would take a third of the picture. As
       * an absolutely positioned box it owns only its own strip, so the picture above
       * it still receives every pointer event.
       */
      function logsDrawer() {
        if (!logsOpen) return null
        var head = [
          h('span', { key: 'title', className: 'dsh-android-logTitle' }, '日志'),
          logDropped > 0
            ? h('span', { key: 'dropped', className: 'dsh-android-logDropped' }, '丢弃 ' + logDropped)
            : null,
          h('span', { key: 'spacer', className: 'dsh-android-logSpacer' }),
          h(
            'button',
            {
              key: 'close',
              type: 'button',
              className: 'dsh-android-logClose',
              title: '关闭日志',
              onClick: () => setLogsOpen(false),
            },
            '×',
          ),
        ]
        var tools = []
        LOG_LEVEL_CHOICES.forEach((level) => {
          tools.push(
            h(
              'button',
              {
                key: 'level-' + level,
                type: 'button',
                className: 'dsh-android-logLevelBtn',
                title: '最低级别 ' + level,
                'data-on': logLevel === level ? 'true' : 'false',
                onClick: () => setLogLevel(level),
              },
              level,
            ),
          )
        })
        tools.push(
          h('input', {
            key: 'filter',
            type: 'text',
            className: 'dsh-android-logFilter',
            value: logFilter,
            placeholder: '过滤包名/文本',
            onChange: (event) => setLogFilter(event.target.value),
          }),
          h(
            'button',
            { key: 'pause', type: 'button', className: 'dsh-android-logAction', onClick: () => setLogPaused(!logPaused) },
            logPaused ? '继续' : '暂停',
          ),
          h('button', { key: 'clear', type: 'button', className: 'dsh-android-logAction', onClick: clearLogs }, '清空'),
          h('button', { key: 'copy', type: 'button', className: 'dsh-android-logAction', onClick: copyLogs }, '复制'),
        )
        var lines = logVisible.map((line) => {
          var tag = typeof line.tag === 'string' && line.tag !== '' ? line.tag + ': ' : ''
          return h(
            'div',
            {
              key: String(line.i),
              className: 'dsh-android-logLine',
              'data-level': line.level || '-',
            },
            h('span', { className: 'dsh-android-logTime' }, formatLogTime(line.t)),
            h('span', { className: 'dsh-android-logLevel' }, line.level || '-'),
            h('span', { className: 'dsh-android-logText' }, tag + (line.text || '')),
          )
        })
        if (lines.length === 0) {
          lines.push(h('div', { key: 'empty', className: 'dsh-android-logEmpty' }, logPaused ? '已暂停' : '暂无日志'))
        }
        return h(
          'div',
          { key: 'logs', className: 'dsh-android-logs', role: 'log' },
          h('div', { className: 'dsh-android-logHead' }, head),
          h('div', { className: 'dsh-android-logTools' }, tools),
          h(
            'div',
            {
              className: 'dsh-android-logBody',
              'data-cursor': String(logCursor),
              ref: logViewRef,
              onScroll: onLogScroll,
              'data-paused': logPaused ? 'true' : 'false',
            },
            lines,
          ),
        )
      }

      /**
       * Stop using a device until the user asks for it again.
       *
       * This is a panel-level disconnect: the cable and the adb transport are left
       * alone, so the device stays in the list and reconnecting is instant.
       * @param {string} serial - the device to drop.
       */
      function disconnectDevice(serial) {
        if (typeof serial !== 'string' || serial === '') return
        setDetachedSerial(serial)
        setMenu('')
        // Stop the encoder now rather than after the host's idle timeout.
        invoke('stream.stop', { serial: serial }).catch(() => {})
        flash('已断开 ' + serial)
      }

      /** Reconnect the device the user disconnected. */
      function reconnectDevice() {
        var serial = detachedSerial !== '' ? detachedSerial : activeSerial
        setDetachedSerial('')
        setMenu('')
        if (serial !== '') setActiveSerial(serial)
        flash('正在连接 ' + serial)
      }

      /** The merged feature menu: actions first, then display options. */
      function featureMenu() {
        if (menu !== 'features') return null
        var rows = []
        rows.push(h('div', { key: 'g-actions', className: 'dsh-android-menuGroup' }, '设备操作'))
        rows.push(menuItem({ key: 'back', label: '返回', hint: 'KEYCODE_BACK', onClick: () => sendKey('back') }))
        rows.push(menuItem({ key: 'home', label: '主屏', hint: 'KEYCODE_HOME', onClick: () => sendKey('home') }))
        rows.push(menuItem({ key: 'recents', label: '最近任务', hint: 'KEYCODE_APP_SWITCH', onClick: () => sendKey('recents') }))
        rows.push(menuItem({ key: 'power', label: '电源键', hint: '开/关屏', onClick: () => sendKey('power') }))
        rows.push(menuItem({ key: 'rotate', label: '截图并保存', hint: 'PNG', onClick: takeScreenshot }))
        rows.push(h('div', { key: 'sep-actions', className: 'dsh-android-menuSep' }))
        rows.push(menuItem({ key: 'tree', label: '复制界面层级', hint: 'uiautomator', onClick: copyTree }))
        rows.push(
          menuItem({
            key: 'type',
            label: typing ? '结束输入' : '输入文字…',
            hint: 'ADBKeyboard 支持中文',
            onClick: () => setTyping(!typing),
          }),
        )
        rows.push(
          menuItem({
            key: 'logs',
            label: logsOpen ? '关闭日志' : '查看日志',
            hint: logsOpen ? (logPaused ? '已暂停' : 'logcat 实时') : '',
            selected: logsOpen,
            onClick: () => {
              setMenu('')
              setLogsOpen(!logsOpen)
            },
          }),
        )
        rows.push(h('div', { key: 'sep-screen', className: 'dsh-android-menuSep' }))
        rows.push(h('div', { key: 'g-screen', className: 'dsh-android-menuGroup' }, '屏幕'))
        rows.push(
          menuItem({
            key: 'dim',
            label: dimmed ? '恢复正常亮度' : '息屏使用',
            hint: dimmed ? '面板已调暗' : '面板变暗，画面与操作照常',
            selected: dimmed,
            onClick: toggleDim,
          }),
        )
        // After 屏幕, the device settings themselves: each row steps through its
        // values and its hint is the value the device currently has, so the same
        // row is both the control and the readout.
        var noDevice = activeSerial === ''
        rows.push(h('div', { key: 'g-device', className: 'dsh-android-menuGroup' }, '设备'))
        rows.push(
          menuItem({
            key: 'nightMode',
            label: '夜间模式',
            hint: deviceSettingHint('nightMode', settings.nightMode),
            disabled: noDevice,
            onClick: () => cycleDeviceSetting('nightMode'),
          }),
        )
        rows.push(
          menuItem({
            key: 'fontScale',
            label: '字体缩放',
            hint: deviceSettingHint('fontScale', settings.fontScale),
            disabled: noDevice,
            onClick: () => cycleDeviceSetting('fontScale'),
          }),
        )
        rows.push(
          menuItem({
            key: 'density',
            label: '显示密度',
            hint: deviceSettingHint('density', settings.density),
            disabled: noDevice,
            onClick: () => cycleDeviceSetting('density'),
          }),
        )
        rows.push(
          menuItem({
            key: 'animations',
            label: '动画缩放',
            hint: deviceSettingHint('animations', settings.animations),
            disabled: noDevice,
            onClick: () => cycleDeviceSetting('animations'),
          }),
        )
        rows.push(
          menuItem({
            key: 'rotation',
            label: '竖屏/横屏',
            hint: deviceSettingHint('rotation', settings.rotation),
            disabled: noDevice,
            onClick: () => cycleDeviceSetting('rotation'),
          }),
        )
        rows.push(
          menuItem({
            key: 'stayAwake',
            label: '保持唤醒',
            hint: deviceSettingHint('stayAwake', settings.stayAwake),
            disabled: noDevice,
            onClick: () => toggleDeviceSetting('stayAwake'),
          }),
        )
        rows.push(
          menuItem({
            key: 'record',
            label: recording ? '停止录屏' : '录屏',
            hint: recording ? recordElapsed + 's' : '保存到设备',
            selected: recording,
            disabled: noDevice,
            onClick: recording ? stopRecording : startRecording,
          }),
        )
        DISPLAY_OPTIONS.forEach((option) => {
          rows.push(h('div', { key: 'g-' + option.key, className: 'dsh-android-menuGroup' }, option.group))
          option.choices.forEach((choice) => {
            rows.push(
              menuItem({
                key: option.key + ':' + choice.value,
                label: choice.label,
                hint: choice.hint,
                selected: prefs[option.key] === choice.value,
                onClick: () => choose(option.key, choice.value),
              }),
            )
          })
        })
        return h('div', { className: 'dsh-android-menu', role: 'menu', 'data-anchor': 'right' }, rows)
      }

      /** The device chooser. */
      function deviceMenu() {
        if (menu !== 'devices') return null
        var rows = []
        var online = devices.filter((device) => device.online)
        // Picking a device is picking its transport: the list shows the phone once
        // per connection, so a separate USB/Wi-Fi switch would only duplicate it.
        var hasWireless = online.some((device) => device.kind === 'network')
        var hasWired = online.some((device) => device.kind !== 'network')
        if (adbInfo !== null && adbInfo.ok === false) {
          rows.push(h('div', { key: 'adb', className: 'dsh-android-menuGroup' }, adbInfo.error || 'adb 不可用'))
        }
        if (online.length === 0) {
          rows.push(h('div', { key: 'none', className: 'dsh-android-menuGroup' }, '没有可用的在线设备'))
        }
        online.forEach((device) => {
          var connected = !(detachedSerial !== '' && detachedSerial === device.serial)
          var selected = device.serial === activeSerial
          // The action belongs to the device in use: 断开 stops streaming from it,
          // 连接 brings it back. Selecting another row is a different gesture, so
          // the row itself stays a selector and only the action is a button.
          rows.push(
            h(
              'div',
              {
                key: device.serial,
                className: 'dsh-android-menuItem',
                'data-selected': selected ? 'true' : 'false',
                role: 'button',
                tabIndex: 0,
                onClick: () => {
                  setMenu('')
                  setDetachedSerial('')
                  setActiveSerial(device.serial)
                },
                onKeyDown: (event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  setMenu('')
                  setDetachedSerial('')
                  setActiveSerial(device.serial)
                },
                style: { cursor: 'pointer' },
              },
              h('span', { className: 'dsh-android-check', 'aria-hidden': 'true' }, '✓'),
              h(
                'span',
                { className: 'dsh-android-menuLabel' },
                device.name +
                  (device.kind === 'emulator'
                    ? ' · 模拟器'
                    : device.kind === 'network'
                      ? ' · Wi-Fi'
                      : ' · USB'),
              ),
              selected
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-android-menuAction',
                      title: connected ? '断开这台设备' : '重新连接这台设备',
                      onClick: (event) => {
                        event.stopPropagation()
                        if (connected) disconnectDevice(device.serial)
                        else reconnectDevice()
                      },
                    },
                    connected ? '断开' : '连接',
                  )
                : null,
            ),
          )
        })
        var offline = devices.filter((device) => !device.online)
        if (offline.length > 0) {
          rows.push(h('div', { key: 'g-offline', className: 'dsh-android-menuGroup' }, '待授权 / 离线'))
          offline.forEach((device) => {
            rows.push(
              h('div', { key: device.serial, className: 'dsh-android-menuItem', style: { opacity: 0.6, cursor: 'default' } },
                h('span', { className: 'dsh-android-menuLabel' }, device.serial),
                h('span', { className: 'dsh-android-menuHint' }, device.state),
              ),
            )
          })
        }
        rows.push(h('div', { key: 'sep-refresh', className: 'dsh-android-menuSep' }))
        rows.push(
          menuItem({
            key: 'refresh',
            label: '重新扫描设备',
            onClick: () => {
              setMenu('')
              rescanDevices()
            },
          }),
        )
        // Same width as the selector it drops out of.
        return h(
          'div',
          {
            className: 'dsh-android-menu',
            role: 'menu',
            'data-anchor': 'left',
            style: deviceWidth > 0 ? { width: deviceWidth } : undefined,
          },
          rows,
        )
      }

      /** Close a menu on an outside click or Escape. */
      React.useEffect(() => {
        if (menu === '') return undefined
        function onDown(event) {
          if (event.target instanceof Element && event.target.closest('.dsh-android-menu, .dsh-android-bar') !== null) return
          setMenu('')
        }
        function onKey(event) {
          if (event.key === 'Escape') setMenu('')
        }
        window.addEventListener('pointerdown', onDown, true)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('keydown', onKey)
        }
      }, [menu])

      var overlay = null
      if (state.phase === 'no-device') {
        overlay = h(
          'div',
          { className: 'dsh-android-overlay' },
          h('div', { className: 'dsh-android-overlayTitle' }, '未连接 Android 设备'),
          h('div', null, '用 USB 连接手机并开启 USB 调试，或启动一个模拟器。'),
          h('div', null, '连接后点上方设备名可刷新列表。'),
        )
      } else if (state.phase === 'error' || state.phase === 'unsupported') {
        overlay = h(
          'div',
          { className: 'dsh-android-overlay', 'data-error': 'true' },
          h('div', { className: 'dsh-android-overlayTitle' }, state.phase === 'unsupported' ? '浏览器不支持 WebCodecs' : '串流出错'),
          h('div', null, state.error || '未知错误'),
        )
      } else if (waiting) {
        overlay = h('div', { className: 'dsh-android-overlay' }, h('div', null, '正在连接设备…'))
      } else if (state.phase === 'detached') {
        overlay = h(
          'div',
          { className: 'dsh-android-overlay' },
          h(
            'div',
            { className: 'dsh-android-detached' },
            h('div', { className: 'dsh-android-overlayTitle' }, '已手动断开'),
            h('div', { className: 'dsh-android-detachedSerial' }, activeSerial),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-android-reconnect',
                title: '重新连接 ' + activeSerial,
                onClick: reconnectDevice,
              },
              h(
                'svg',
                {
                  className: 'dsh-android-reconnectIcon',
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  strokeWidth: 2.2,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                  'aria-hidden': 'true',
                },
                h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66' }),
                h('path', { d: 'M20 4v5h-5' }),
              ),
              '重新连接',
            ),
          ),
        )
      } else if (state.phase === 'closed') {
        overlay = h('div', { className: 'dsh-android-overlay' }, h('div', null, '串流已断开，正在重连…'))
      }

      var hud = null
      if (prefs.stats === 'fps') {
        hud = h('div', { className: 'dsh-android-hud' }, painted.fps + ' fps')
      } else if (prefs.stats === 'full') {
        // Two numbers, deliberately not one "丢帧": `合并` is the newest-frame-wins
        // coalescing that keeps latency low and costs nothing visually, while
        // `中断` means an encoded picture was discarded before decoding, which does
        // smear the image until the requested keyframe arrives. Calling both
        // "丢帧" made a healthy stream look damaged.
        var hudLines = [
          painted.fps + ' fps',
          description ? description.width + '×' + description.height : '—',
          painted.latency >= 0 ? '延迟 ' + Math.round(painted.latency) + ' ms' : '延迟 —',
          '上屏 ' + painted.count + ' · 合并 ' + painted.coalesced,
          '触摸 ' + (touchBackend === 'injector' ? '注入' : '回退'),
          linkRtt >= 0 ? '链路 ' + linkRtt + ' ms' + (linkWorst > linkRtt * 2 ? '（峰值 ' + linkWorst + '）' : '') : '',
          wheelStats.seen > 0
            ? '滚轮 见 ' + wheelStats.seen + ' · 接管 ' + wheelStats.claimed +
              (wheelStats.claimed === 0 && wheelStats.reason !== ''
                ? ' · ' + wheelStats.reason + '/' + (wheelStats.target || '?')
                : '')
            : '',
        ]
        if (painted.dropped > 0) {
          hudLines.push('中断 ' + painted.dropped + ' · 重同步 ' + painted.resyncs)
        }
        hud = h('div', { className: 'dsh-android-hud' }, hudLines.filter((line) => line !== '').join('\n'))
      }

      return h(
        'div',
        { className: 'dsh-android-pane', ref: paneRef },
        h(
          'div',
          { className: 'dsh-android-bar' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-android-device',
              title: '选择设备',
              ref: deviceRef,
              onClick: () => setMenu(menu === 'devices' ? '' : 'devices'),
            },
            h('span', {
              className: 'dsh-android-dot',
              'data-live': live ? 'true' : waiting ? 'wait' : 'false',
            }),
            h('span', { className: 'dsh-android-deviceName' }, deviceName),
            h(ChevronGlyph, { size: 11 }),
          ),
          // The four most-used actions, each with the same-sized glyph. Scrolling
          // moved into the feature menu: it was the least-used pair here, and the
          // strip is only ~340px wide.
          h(
            'button',
            { type: 'button', className: 'dsh-android-btn', title: '返回', disabled: !live, onClick: () => sendKey('back') },
            h(BackGlyph, { size: 15 }),
          ),
          h(
            'button',
            { type: 'button', className: 'dsh-android-btn', title: '主屏', disabled: !live, onClick: () => sendKey('home') },
            h(HomeGlyph, { size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-android-btn',
              title: '最近任务',
              disabled: !live,
              onClick: () => sendKey('recents'),
            },
            h(RecentsGlyph, { size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-android-btn',
              title: '截图',
              disabled: !live,
              onClick: takeScreenshot,
            },
            h(ScreenshotGlyph, { size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-android-btn',
              title: '当前设备详情',
              'data-on': menu === 'details' ? 'true' : 'false',
              onClick: () => setMenu(menu === 'details' ? '' : 'details'),
            },
            h(DetailsGlyph, { size: 15 }),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-android-btn',
              // No chevron here on purpose: it made this button 41px wide while the
              // rest were 27px, and pushed the glyph off-centre — the "menu icon
              // looks smaller than its neighbours" complaint. The sliders mark plus
              // the pressed state (`data-on`) carry the affordance.
              title: '功能与显示选项',
              'data-on': menu === 'features' ? 'true' : 'false',
              onClick: () => setMenu(menu === 'features' ? '' : 'features'),
            },
            h(FeaturesGlyph, { size: 15 }),
          ),
        ),
        typing
          ? h(
              'div',
              { className: 'dsh-android-bar' },
              h('input', {
                type: 'text',
                className: 'dsh-android-typeInput',
                value: text,
                autoFocus: true,
                placeholder: '输入文字（中文需装 ADBKeyboard）',
                onChange: (event) => setText(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') commitText()
                  if (event.key === 'Escape') {
                    setTyping(false)
                    setText('')
                  }
                },
              }),
              // A phone has an enter key, a backspace and a clipboard; the strip is
              // narrow, so each is one glyph rather than a word.
              h(
                'button',
                { type: 'button', className: 'dsh-android-btn', title: '回车', onClick: () => sendKey('enter') },
                '⏎',
              ),
              h(
                'button',
                { type: 'button', className: 'dsh-android-btn', title: '退格', onClick: () => sendKey('del') },
                '⌫',
              ),
              h(
                'button',
                { type: 'button', className: 'dsh-android-btn', title: '粘贴剪贴板文字', onClick: pasteText },
                '粘贴',
              ),
              h('button', { type: 'button', className: 'dsh-android-btn', onClick: commitText }, '发送'),
            )
          : null,
        featureMenu(),
        deviceMenu(),
        detailsMenu(),
        h(
          'div',
          {
            className: 'dsh-android-stage',
            'data-bg': prefs.background,
            ref: stageRef,
            onPointerEnter: () => {
              hoveringStageRef.current = true
            },
            onPointerLeave: () => {
              hoveringStageRef.current = false
            },
          },
          h(
            'div',
            {
              className: 'dsh-android-shell',
              'data-frame': frame,
              // Explicit pixels: a percentage here cannot resolve through the
              // centred flex stage (see the `fitted` calculation).
              style: fitted === undefined ? undefined : { width: fitted.width + 'px', height: fitted.height + 'px' },
            },
            h('canvas', {
              ref: canvasRef,
              className: 'dsh-android-canvas',
              'data-fit': fit,
              onPointerDown: onPointerDown,
            }),
          ),
          overlay,
          // A recording stops the stream, so the pane must still say why the picture
          // is not moving. Top-left keeps it clear of the HUD in the opposite corner.
          recording
            ? h(
                'div',
                { className: 'dsh-android-rec' },
                h('span', { className: 'dsh-android-recDot', 'aria-hidden': 'true' }),
                'REC ' + formatElapsed(recordElapsed),
              )
            : null,
          hud,
          toast !== '' ? h('div', { className: 'dsh-android-toast' }, toast) : null,
          logsDrawer(),
        ),
        deviceError !== ''
          ? h('div', { className: 'dsh-android-bar', style: { color: 'var(--dsw-alias-state-error-primary)' } }, deviceError)
          : null,
      )
    }

    /**
     * The sidebar chip's label: the active device, so the tab strip names the
     * phone rather than the plugin.
     * @param {object} props - the seat's props.
     */
    function DeviceTabTitle(props) {
      return h('span', null, TAB_TITLE)
    }

    /**
     * Keeps a render error inside the pane instead of emptying the sidebar.
     *
     * DSH renders plugin panes as a plain tree: one throw unmounts everything and
     * the user is left with a blank panel and no explanation — which is exactly what
     * a single unguarded `fitted.width` did. The boundary reports the message and
     * offers a retry, so the failure is visible and recoverable without a reload.
     */
    class PaneBoundary extends React.Component {
      /** @param {object} props - children. */
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }

      /**
       * @param {unknown} error - the thrown value.
       * @returns {object} the next state.
       */
      static getDerivedStateFromError(error) {
        return { error: String((error && error.message) || error) }
      }

      /** @returns {object} the pane, or the failure message. */
      render() {
        if (this.state.error !== '') {
          return h(
            'div',
            { className: 'dsh-android-pane' },
            h(
              'div',
              { className: 'dsh-android-overlay', 'data-error': 'true' },
              h('div', { className: 'dsh-android-overlayTitle' }, '面板渲染出错'),
              h('div', null, this.state.error),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-android-btn',
                  style: { pointerEvents: 'auto', marginTop: '6px' },
                  onClick: () => this.setState({ error: '' }),
                },
                '重试',
              ),
            ),
          )
        }
        return this.props.children
      }
    }

    /**
     * @param {object} ctx - the client plugin context.
     */
    function apply(ctx) {
      ensureStyles()

      // `ctx.inject` runs the callback in its own fiber; the returned function
      // is the teardown and disposing the plugin disposes that fiber.
      ctx.inject(['sidebarRightTabs'], (injected) => {
        var tabs = injected.get('sidebarRightTabs')
        if (tabs === undefined || tabs === null) {
          logInfo('没有 sidebarRightTabs 服务，设备面板未挂载')
          return
        }
        var disposeType = tabs.register({
          id: TYPE_ID,
          kind: KIND,
          priority: 'extension',
          // The stream must survive the tab losing its seat (another tab
          // activated, the sidebar collapsed) instead of tearing down and
          // reconnecting the encoder every time it comes back.
          keepMounted: true,
          title: () => TAB_TITLE,
          guide: [
            {
              id: 'android',
              order: 42,
              title: () => TAB_TITLE,
              description: () => '在侧边栏中实时查看并操作 Android 设备（H.264 / WebCodecs）',
              icon: (iconProps) => h(PhoneGlyph, { size: iconProps && iconProps.size ? iconProps.size : 16 }),
            },
          ],
        })
        var disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: TYPE_ID,
              inject: (sessionId) => ({ sessionId: sessionId }),
            },
            (props) => h(PaneBoundary, null, h(DevicePanel, props)),
          ),
        )
        var disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TYPE_ID }, DeviceTabTitle),
        )
        logInfo('侧边栏页签类型 ' + KIND + ' 已注册')
        return () => {
          disposeTitle()
          disposeBody()
          disposeType()
        }
      })
    }

    module.exports = {
      name: PLUGIN_ID,
      inject: ['slots'],
      apply: apply,
    }

    return module.exports
  },
})
