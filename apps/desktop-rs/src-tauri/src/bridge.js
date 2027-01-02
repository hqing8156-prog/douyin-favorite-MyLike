// window.mylike bridge + zoom shortcuts, injected by src-tauri into every frame.
//
// `window.mylike` is exposed only in the exact top-level document on the main
// origin. The Folio reader lives on its own origin (http://folio.mylike.localhost),
// so SOP blocks `window.top.mylike` from its realm; it gets only a zoom shortcut
// listener that asks the main frame to persist the zoom level over postMessage.
;(function () {
  'use strict'

  var UI_ORIGIN = 'http://mylike.localhost'
  var FOLIO_ORIGIN = 'http://folio.mylike.localhost'
  // Douyin / remote pages never load this script, and the engine windows have
  // their own origin.
  if (window.location.origin !== UI_ORIGIN && window.location.origin !== FOLIO_ORIGIN) return
  var isFolio = window.location.origin === FOLIO_ORIGIN

  // Defense in depth: native frame-level WebMessage guards reject every
  // child-frame command. Also remove legacy Tauri IPC globals from subframes
  // before their page scripts can use them.
  function poisonFrameIpc() {
    if (window.top === window) return
    function rejectLegacy() {
      return Promise.reject(new Error('此页面无权调用应用能力。'))
    }
    ;['__TAURI_INTERNALS__', '__TAURI__'].forEach(function (name) {
      var api = window[name]
      var target = name === '__TAURI__' && api && api.core ? api.core : api
      if (target && typeof target === 'object') {
        try {
          Object.defineProperty(target, 'invoke', {
            configurable: true,
            enumerable: false,
            writable: false,
            value: rejectLegacy
          })
        } catch (error) {
          try { target.invoke = rejectLegacy } catch (ignored) { /* host-owned property */ }
        }
      }
      try {
        Object.defineProperty(window, name, {
          configurable: false,
          enumerable: false,
          get: function () { return undefined },
          set: function () {}
        })
      } catch (error) {
        try { delete window[name] } catch (ignored) { /* host-owned property */ }
      }
    })
  }
  if (window.top !== window) {
    poisonFrameIpc()
    setTimeout(poisonFrameIpc, 0)
    setTimeout(poisonFrameIpc, 50)
    setTimeout(poisonFrameIpc, 500)
  }
  if (!isFolio && window.__mylikeBridgeInstalled) return
  if (!isFolio) window.__mylikeBridgeInstalled = true

  var ZOOM_LEVELS = [0.9, 1, 1.1, 1.25, 1.5]
  var zoom = __MYLIKE_INITIAL_ZOOM__

  // shared/preferences.ts `stepAppZoom`
  function stepAppZoom(current, direction) {
    if (direction === 'reset') return 1
    var epsilon = 0.001
    var i
    if (direction === 'in') {
      for (i = 0; i < ZOOM_LEVELS.length; i++) {
        if (ZOOM_LEVELS[i] > current + epsilon) return ZOOM_LEVELS[i]
      }
      return 1.5
    }
    for (i = ZOOM_LEVELS.length - 1; i >= 0; i--) {
      if (ZOOM_LEVELS[i] < current - epsilon) return ZOOM_LEVELS[i]
    }
    return 0.9
  }

  // `before-input-event` in src/main/index.ts: Ctrl+= / Ctrl+- / Ctrl+0.
  function zoomDirection(event) {
    if (event.type !== 'keydown' || event.repeat) return null
    if (!event.ctrlKey || event.altKey || event.metaKey) return null
    var code = event.code || ''
    var key = event.key || ''
    if (code === 'Equal' || code === 'NumpadAdd' || key === '+' || key === '=') return 'in'
    if (code === 'Minus' || code === 'NumpadSubtract' || key === '-' || key === '_') return 'out'
    if ((code === 'Digit0' || code === 'Numpad0' || key === '0') && !event.shiftKey) return 'reset'
    return null
  }

  window.addEventListener(
    'keydown',
    function (event) {
      var direction = zoomDirection(event)
      if (!direction) return
      event.preventDefault()
      if (isFolio || window.top !== window) {
        // Folio has no IPC: ask the main frame to persist/apply the shortcut.
        window.top.postMessage({ type: 'mylike-zoom', direction: direction }, UI_ORIGIN)
        return
      }
      var next = stepAppZoom(zoom, direction)
      zoom = next
      // Persist through the same command the settings page uses; the shell
      // watches successful `appPreferences` results and applies the webview zoom.
      invokeCommand('appPreferences', { preferences: { zoom: next } }).catch(function (error) {
        console.warn('[zoom] failed to apply zoom:', error && error.message ? error.message : String(error))
      })
    },
    true
  )

  // The isolated Folio origin and any non-top frame get the zoom listener only:
  // no native capability, no IPC nonce, no `window.mylike`.
  if (isFolio || window.top !== window) return

  function core() {
    return window.__TAURI__ && window.__TAURI__.core
  }

  function events() {
    return window.__TAURI__ && window.__TAURI__.event
  }

  var nativeSequence = 0
  var nativeToken = __MYLIKE_IPC_NONCE__
  var nativePending = Object.create(null)
  function nativeRequest(kind, fields) {
    return new Promise(function (resolve, reject) {
      var bridge = window.chrome && window.chrome.webview
      if (!bridge || typeof bridge.postMessage !== 'function') {
        reject(new Error('原生消息通道不可用。'))
        return
      }
      var id = String(++nativeSequence)
      nativePending[id] = { resolve: resolve, reject: reject }
      var message = { channel: 'mylike-native-command', id: id, kind: kind, token: nativeToken }
      Object.keys(fields || {}).forEach(function (key) { message[key] = fields[key] })
      bridge.postMessage(JSON.stringify(message))
    })
  }
  window.chrome.webview.addEventListener('message', function (event) {
    var data = event.data
    if (!data || data.channel !== 'mylike-native-command') return
    var pending = nativePending[data.id]
    if (!pending) return
    delete nativePending[data.id]
    if (data.ok) pending.resolve(data.result)
    else pending.reject(new Error(data.error && data.error.message ? data.error.message : '操作未完成。'))
  })

  function invokeCommand(command, input) {
    return nativeRequest('invoke', {
      command: command,
      input: input === undefined ? null : input
    })
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== FOLIO_ORIGIN || event.source === window) return
    var data = event.data
    if (!data || data.type !== 'mylike-zoom') return
    var next = stepAppZoom(zoom, data.direction)
    zoom = next
    invokeCommand('appPreferences', { preferences: { zoom: next } }).catch(function () {})
  })

  var closingCallbacks = []
  var topControlsCallbacks = []
  var topControlsVisibility = null

  function listen(channel, handler) {
    var disposed = false
    var unlisten = null
    try {
      var api = events()
      if (!api || typeof api.listen !== 'function') {
        console.error('[mylike] event API unavailable for', channel)
        return function () {}
      }
      var pending = api.listen(channel, function (event) {
        if (disposed) return
        var payload = event && typeof event === 'object' && 'payload' in event ? event.payload : event
        try {
          handler(payload)
        } catch (error) {
          console.error('[mylike] listener failed for', channel, error)
        }
      })
      if (pending && typeof pending.then === 'function') {
        pending
          .then(function (stop) {
            if (disposed) {
              try {
                stop()
              } catch (error) {
                /* already disposed */
              }
            } else {
              unlisten = stop
            }
          })
          .catch(function (error) {
            console.error('[mylike] listen failed for', channel, error)
          })
      } else {
        unlisten = pending
      }
    } catch (error) {
      console.error('[mylike] listen failed for', channel, error)
    }
    return function () {
      disposed = true
      if (unlisten) {
        try {
          unlisten()
        } catch (error) {
          /* ignore */
        }
        unlisten = null
      }
    }
  }

  // preload/index.ts: the last visibility is cached so a late subscriber is
  // called immediately.
  listen('mylike:top-controls-visibility', function (payload) {
    topControlsVisibility = payload
    var callbacks = topControlsCallbacks.slice()
    for (var i = 0; i < callbacks.length; i++) {
      try {
        callbacks[i](payload)
      } catch (error) {
        console.error('[mylike] top-controls listener failed', error)
      }
    }
  })

  // preload/index.ts: run every `onBeforeQuit` callback, then answer with the
  // nonce the shell sent.
  listen('mylike:before-quit', function (nonce) {
    var pending = closingCallbacks.slice().map(function (callback) {
      try {
        return Promise.resolve().then(callback)
      } catch (error) {
        return Promise.reject(error)
      }
    })
    Promise.allSettled(pending).then(function () {
      nativeRequest('quitReady', { nonce: nonce }).catch(function () {})
    })
  })

  function subscribe(callbacks, callback) {
    callbacks.push(callback)
    return function () {
      var index = callbacks.indexOf(callback)
      if (index >= 0) callbacks.splice(index, 1)
    }
  }

  window.mylike = {
    invoke: function (command, input) {
      if (
        command === 'appPreferences' &&
        input &&
        input.preferences &&
        typeof input.preferences.zoom === 'number'
      ) {
        zoom = input.preferences.zoom
      }
      return invokeCommand(command, input)
    },
    controlWindow: function (action) {
      return nativeRequest('windowControl', { action: action }).catch(function (error) {
        throw new Error(typeof error === 'string' ? error : (error && error.message) || String(error))
      })
    },
    onChanged: function (callback) {
      return listen('mylike:changed', function () {
        callback()
      })
    },
    onTopControlsVisibility: function (callback) {
      topControlsCallbacks.push(callback)
      if (topControlsVisibility !== null) callback(topControlsVisibility)
      return function () {
        var index = topControlsCallbacks.indexOf(callback)
        if (index >= 0) topControlsCallbacks.splice(index, 1)
      }
    },
    onTranscriptionProgress: function (callback) {
      return listen('mylike:transcription-progress', callback)
    },
    onDownloadProgress: function (callback) {
      return listen('mylike:download-progress', callback)
    },
    onDrawerImportProgress: function (callback) {
      return listen('mylike:drawer-import-progress', callback)
    },
    onUpdateProgress: function (callback) {
      return listen('mylike:update-progress', callback)
    },
    onSenseVoiceProgress: function (callback) {
      return listen('mylike:sense-voice-progress', callback)
    },
    onFolioProgress: function (callback) {
      return listen('mylike:folio-progress', callback)
    },
    onBeforeQuit: function (callback) {
      return subscribe(closingCallbacks, callback)
    }
  }
})()
