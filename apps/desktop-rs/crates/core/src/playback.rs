//! Playback preferences schema and migration (`shared/preferences.ts`).
//!
//! Mirrors `playbackPreferencesSchema.parse` plus `readPlaybackPreferences`:
//! defaults, enum/number validation, shortcut uniqueness and legacy upgrades.

use serde_json::{json, Map, Value};

/// `shortcutActions` in declaration order: (id, default key).
pub const SHORTCUT_ACTIONS: &[(&str, &str)] = &[
    ("playPause", "Space"),
    ("previous", "ArrowUp"),
    ("next", "ArrowDown"),
    ("seekBack", "ArrowLeft"),
    ("seekForward", "ArrowRight"),
    ("fullscreen", "KeyF"),
    ("mute", "KeyN"),
    ("continuous", "KeyA"),
    ("unlike", "KeyZ"),
    ("favorite", "KeyS"),
    ("favoriteFolders", "KeyD"),
    ("rateCycle", "None"),
    ("rateDown", "BracketLeft"),
    ("rateUp", "BracketRight"),
    ("rateReset", "Backslash"),
    ("original", "None"),
    ("queue", "KeyQ"),
    ("clean", "KeyH"),
];

const LEGACY_DEFAULTS: &[(&str, &str)] = &[
    ("previous", "KeyP"),
    ("next", "KeyN"),
    ("mute", "KeyM"),
    ("queue", "KeyL"),
    ("original", "KeyC"),
    ("unlike", "KeyU"),
];

fn valid_shortcut_key(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    if [
        "Space",
        "ArrowLeft",
        "ArrowRight",
        "ArrowUp",
        "ArrowDown",
        "BracketLeft",
        "BracketRight",
        "Backslash",
        "Comma",
        "Period",
        "Home",
        "End",
        "None",
    ]
    .contains(&s)
    {
        return true;
    }
    let bytes = s.as_bytes();
    bytes.len() == 4 && &bytes[..3] == b"Key" && bytes[3].is_ascii_uppercase()
}

fn number_in(v: &Value, min: f64, max: f64, integer: bool) -> Option<f64> {
    let n = v.as_f64()?;
    if integer && n.fract() != 0.0 {
        return None;
    }
    if n < min || n > max {
        return None;
    }
    Some(n)
}

fn bool_value(v: &Value) -> Option<bool> {
    v.as_bool()
}

/// `playbackPreferencesSchema.parse(raw)` — returns the normalized JSON object.
pub fn parse_playback_preferences(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let mut out = Map::new();

    // shortcutVersion: literal(2).default(2)
    match obj.get("shortcutVersion") {
        None => {
            out.insert("shortcutVersion".into(), json!(2));
        }
        Some(v) if v.as_i64() == Some(2) => {
            out.insert("shortcutVersion".into(), json!(2));
        }
        _ => return None,
    }

    macro_rules! num_default {
        ($field:literal, $min:expr, $max:expr, $def:expr, $int:expr) => {
            match obj.get($field) {
                None => {
                    out.insert($field.into(), json!($def));
                }
                Some(v) => {
                    number_in(v, $min, $max, $int)?;
                    out.insert($field.into(), v.clone());
                }
            }
        };
    }
    macro_rules! bool_default {
        ($field:literal, $def:expr) => {
            match obj.get($field) {
                None => {
                    out.insert($field.into(), json!($def));
                }
                Some(v) => {
                    out.insert($field.into(), json!(bool_value(v)?));
                }
            }
        };
    }

    num_default!("volume", 0.0, 1.0, 0.7, false);
    num_default!("musicVolume", 0.0, 1.0, 0.7, false);
    match obj.get("captionExpansionMode") {
        None => {
            out.insert("captionExpansionMode".into(), json!("overlay"));
        }
        Some(v) if matches!(v.as_str(), Some("overlay") | Some("side")) => {
            out.insert("captionExpansionMode".into(), v.clone());
        }
        _ => return None,
    }
    match obj.get("textDisplay") {
        None => {
            out.insert("textDisplay".into(), json!("single"));
        }
        Some(v) if matches!(v.as_str(), Some("single") | Some("double")) => {
            out.insert("textDisplay".into(), v.clone());
        }
        _ => return None,
    }
    num_default!("captionOverlayWidth", 320.0, 2000.0, 900, false);
    num_default!("captionOverlayHeight", 0.0, 4000.0, 0, false);
    num_default!("speed", 0.5, 3.0, 1, false);
    bool_default!("continuous", true);
    bool_default!("autoplay", true);
    bool_default!("wheelNavigation", true);
    bool_default!("pauseOnBlur", false);
    bool_default!("keepCommentsPanel", false);
    bool_default!("keepFavoritePanel", false);
    bool_default!("danmaku", true);
    num_default!("danmakuOpacity", 0.2, 1.0, 0.8, false);
    num_default!("danmakuFontSize", 12.0, 36.0, 20, true);
    bool_default!("danmakuBold", true);
    num_default!("danmakuSpeed", 0.5, 2.0, 1, false);
    num_default!("danmakuRegion", 0.1, 1.0, 0.5, false);
    match obj.get("queuePanelSide") {
        None => {
            out.insert("queuePanelSide".into(), json!("right"));
        }
        Some(v) if matches!(v.as_str(), Some("left") | Some("right")) => {
            out.insert("queuePanelSide".into(), v.clone());
        }
        _ => return None,
    }
    num_default!("seekStep", 1.0, 60.0, 1, true);

    // shortcuts: z.object(shortcutShape).prefault({})
    let shortcuts_in = match obj.get("shortcuts") {
        None => Map::new(),
        Some(v) => v.as_object()?.clone(),
    };
    let mut shortcuts = Map::new();
    for (id, default_key) in SHORTCUT_ACTIONS {
        match shortcuts_in.get(*id) {
            None => {
                shortcuts.insert((*id).into(), json!(default_key));
            }
            Some(v) if valid_shortcut_key(v) => {
                shortcuts.insert((*id).into(), v.clone());
            }
            _ => return None,
        }
    }
    // refine: non-None keys must be unique
    let mut used = std::collections::HashSet::new();
    for value in shortcuts.values() {
        if let Some(key) = value.as_str() {
            if key != "None" && !used.insert(key.to_string()) {
                return None;
            }
        }
    }
    out.insert("shortcuts".into(), Value::Object(shortcuts));
    Some(Value::Object(out))
}

/// `readPlaybackPreferences(raw)`: upgrade legacy shortcuts/danmaku presets then parse.
pub fn read_playback_preferences(raw: &Value) -> Option<Value> {
    let Some(obj) = raw.as_object() else {
        return parse_playback_preferences(raw);
    };
    let previous = obj
        .get("shortcuts")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut shortcuts = Map::new();
    for (id, _default_key) in SHORTCUT_ACTIONS {
        if let Some(key) = previous.get(*id) {
            if key.is_null() {
                continue;
            }
            let version_two = obj.get("shortcutVersion").and_then(Value::as_i64) == Some(2);
            let is_legacy = LEGACY_DEFAULTS
                .iter()
                .any(|(action, legacy)| action == id && key.as_str() == Some(*legacy));
            if version_two || !is_legacy {
                shortcuts.insert(
                    (*id).into(),
                    if key.as_str() == Some("Escape") {
                        json!("None")
                    } else {
                        key.clone()
                    },
                );
            }
        }
    }
    let mut used: std::collections::HashSet<String> = shortcuts
        .values()
        .filter_map(|v| v.as_str())
        .filter(|k| *k != "None")
        .map(String::from)
        .collect();
    for (id, action) in SHORTCUT_ACTIONS {
        if shortcuts.get(*id).map(|v| !v.is_null()).unwrap_or(false) {
            continue;
        }
        let value = if used.contains(*action) {
            "None".to_string()
        } else {
            used.insert((*action).to_string());
            (*action).to_string()
        };
        shortcuts.insert((*id).into(), json!(value));
    }
    let mut migrated = obj.clone();
    if let Some(Value::String(size)) = obj.get("danmakuSize") {
        let mapped = match size.as_str() {
            "small" => Some(16),
            "medium" => Some(20),
            "large" => Some(26),
            _ => None,
        };
        if let Some(value) = mapped {
            if obj.get("danmakuFontSize").is_none()
                || obj.get("danmakuFontSize") == Some(&Value::Null)
            {
                migrated.insert("danmakuFontSize".into(), json!(value));
            }
            migrated.remove("danmakuSize");
        }
    }
    if let Some(Value::String(region)) = obj.get("danmakuRegion") {
        let mapped = match region.as_str() {
            "quarter" => Some(0.25),
            "half" => Some(0.5),
            "full" => Some(1.0),
            _ => None,
        };
        if let Some(value) = mapped {
            migrated.insert("danmakuRegion".into(), json!(value));
        }
    }
    migrated.insert("shortcuts".into(), Value::Object(shortcuts));
    parse_playback_preferences(&Value::Object(migrated))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_schema() {
        let v = parse_playback_preferences(&json!({})).unwrap();
        assert_eq!(v["volume"], json!(0.7));
        assert_eq!(v["seekStep"], json!(1));
        assert_eq!(v["shortcuts"]["playPause"], json!("Space"));
        assert_eq!(v["shortcuts"]["rateCycle"], json!("None"));
    }

    #[test]
    fn rejects_duplicate_shortcuts_and_bad_ranges() {
        assert!(parse_playback_preferences(
            &json!({ "shortcuts": { "playPause": "KeyA", "continuous": "KeyA" } })
        )
        .is_none());
        assert!(parse_playback_preferences(&json!({ "volume": 2 })).is_none());
        assert!(parse_playback_preferences(&json!({ "seekStep": 1.5 })).is_none());
    }

    #[test]
    fn migrates_legacy_defaults_and_danmaku_presets() {
        let legacy = json!({
            "shortcuts": { "previous": "KeyP", "mute": "KeyX", "next": "KeyN", "unused": "KeyZ" },
            "danmakuSize": "large",
            "danmakuRegion": "full"
        });
        let v = read_playback_preferences(&legacy).unwrap();
        // legacy default keys are replaced, custom kept
        assert_eq!(v["shortcuts"]["previous"], json!("ArrowUp"));
        assert_eq!(v["shortcuts"]["mute"], json!("KeyX"));
        // next legacy default -> replaced with ArrowDown
        assert_eq!(v["shortcuts"]["next"], json!("ArrowDown"));
        assert_eq!(v["danmakuFontSize"], json!(26));
        assert_eq!(v["danmakuRegion"], json!(1.0));
        assert!(v.get("danmakuSize").is_none());
    }
}
