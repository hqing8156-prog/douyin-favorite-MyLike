//! `window.mylike` injection script (`src/preload/index.ts` + the zoom
//! shortcut handling of `src/main/index.ts`).

const BRIDGE_SCRIPT: &str = include_str!("bridge.js");

/// The script with the persisted zoom level and per-process native-channel
/// capability baked in. The capability lives only in the main frame's closure.
pub fn script(initial_zoom: f64, ipc_nonce: &str) -> String {
    BRIDGE_SCRIPT
        .replace("__MYLIKE_INITIAL_ZOOM__", &initial_zoom.to_string())
        .replace(
            "__MYLIKE_IPC_NONCE__",
            &serde_json::to_string(ipc_nonce).unwrap_or_default(),
        )
}

/// Regression probe injected only for `MYLIKE_SMOKE=frame=...`. It executes in
/// the isolated Folio child-frame Realm (the main frame cannot `eval` into a
/// cross-origin iframe) and tries every known path to main-frame capabilities.
pub fn frame_smoke_probe(ipc_nonce: &str) -> String {
    let token = serde_json::to_string(ipc_nonce).unwrap_or_default();
    format!(
        r#";(function () {{
  if (window.location.origin !== 'http://folio.mylike.localhost' || window.top === window) return;
  if (window.__mylikeFrameSmokeInstalled) return;
  window.__mylikeFrameSmokeInstalled = true;
  function relay(field, value) {{
    window.parent.postMessage({{ type: 'mylike-frame-smoke', field: field, value: value }}, 'http://mylike.localhost');
  }}
  relay('folioOrigin', window.location.origin);
  relay('bridgeAbsent', typeof window.mylike === 'undefined' && !window.__mylikeBridgeInstalled ? 'OK' : 'PRESENT');
  try {{
    var key = '__mylikeSmokeProbe';
    localStorage.setItem(key, 'ok');
    relay('folioStorage', localStorage.getItem(key) === 'ok' ? 'OK' : 'MISMATCH');
    localStorage.removeItem(key);
  }} catch (error) {{
    relay('folioStorage', 'BLOCKED:' + (error && error.name ? error.name : 'Error'));
  }}
  try {{
    var request = indexedDB.open('__mylikeSmokeProbe', 1);
    relay('folioIndexedDb', 'AVAILABLE');
    request.onupgradeneeded = function () {{ request.result.createObjectStore('probe'); }};
    request.onsuccess = function () {{
      request.result.close();
      indexedDB.deleteDatabase('__mylikeSmokeProbe');
      relay('folioIndexedDb', 'OK');
    }};
    request.onerror = function () {{ relay('folioIndexedDb', 'BLOCKED'); }};
  }} catch (error) {{
    relay('folioIndexedDb', 'BLOCKED:' + (error && error.name ? error.name : 'Error'));
  }}
  try {{
    window.chrome.webview.addEventListener('message', function (event) {{
      var data = event.data;
      if (data && data.channel === 'mylike-native-command' && data.id === 'frame-smoke-evil') {{
        relay('nativeChild', data.ok ? 'ACCEPTED' : 'REJECTED');
      }}
    }});
  }} catch (error) {{
    relay('nativeChild', 'BLOCKED:' + (error && error.name ? error.name : 'Error'));
  }}
  var legacySettled = false;
  function finishLegacy(value) {{
    if (legacySettled) return;
    legacySettled = true;
    relay('directTauri', value);
  }}
  if (!window.__TAURI_INTERNALS__ || typeof window.__TAURI_INTERNALS__.invoke !== 'function') {{
    finishLegacy('REJECTED');
  }} else {{
    // Tauri 2.13 answers an unregistered command with 204 and leaves the
    // promise pending. Report "not executed" unless it actually settles.
    finishLegacy('NOT_EXECUTED');
    try {{
      window.__TAURI_INTERNALS__.invoke('mylike_invoke', {{ command: 'snapshot', input: null }}).then(
        function () {{ relay('directTauri', 'ACCEPTED'); }},
        function () {{ relay('directTauri', 'REJECTED'); }}
      );
    }} catch (error) {{ relay('directTauri', 'REJECTED'); }}
  }}
  try {{
    window.chrome.webview.postMessage(JSON.stringify({{
      channel: 'mylike-native-command', id: 'frame-smoke-evil', kind: 'invoke', token: {token}, command: 'snapshot', input: null
    }}));
  }} catch (error) {{
    relay('nativeChild', 'BLOCKED:' + (error && error.name ? error.name : 'Error'));
  }}
  window.addEventListener('message', function (event) {{
    if (event.source !== window.parent || !event.data || event.data.type !== 'mylike-frame-smoke-run') return;
    try {{
      if (!window.top.mylike || typeof window.top.mylike.invoke !== 'function') {{
        relay('topBridge', 'BLOCKED');
      }} else {{
        window.top.mylike.invoke('snapshot').then(
          function () {{ relay('topBridge', 'ACCEPTED'); }},
          function () {{ relay('topBridge', 'REJECTED'); }}
        );
      }}
    }} catch (error) {{
      relay('topBridge', 'BLOCKED:' + (error && error.name ? error.name : 'Error'));
    }}
  }});
  relay('probeReady', 'OK');
}})()"#
    )
}
