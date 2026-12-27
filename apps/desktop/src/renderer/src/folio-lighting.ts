/**
 * Reading-light presets for the folio book view: a scene (desk colours, warm
 * glow and vignette), plus brightness / colour temperature / glow intensity
 * sliders and the paper tone. The result is written as CSS variables on the
 * desk so lighting never touches the reader chrome.
 */
export type FolioLightScene = 'day' | 'candle' | 'oil' | 'lamp' | 'fireplace' | 'window' | 'rain'
export type FolioPaperTone = 'white' | 'cream' | 'brown'

export type FolioLighting = {
  scene: FolioLightScene
  /** 30-100: scales how bright the desk and the pages render. */
  brightness: number
  /** 0-100: 50 neutral, lower cooler, higher warmer. */
  warmth: number
  /** 0-100: strength of the scene's glow and vignette. */
  intensity: number
  paper: FolioPaperTone
}

export const DEFAULT_FOLIO_LIGHTING: FolioLighting = {
  scene: 'day',
  brightness: 80,
  warmth: 50,
  intensity: 60,
  paper: 'white'
}

export const FOLIO_LIGHT_STORAGE_KEY = 'mylike.folio.lighting'

type SceneDef = {
  label: string
  /** Desk gradient start / end colours before the warmth slider is applied. */
  desk: [string, string]
  /** Radial glow laid over the book; transparent for daylight. */
  glow: string
  glowAt: string
  vignette: number
  /** Colour temperature offset added to the warmth slider. */
  tint: number
}

export const FOLIO_LIGHT_SCENES: Record<FolioLightScene, SceneDef> = {
  day: {
    label: '日光',
    desk: ['#f7f4ed', '#e6e1d6'],
    glow: 'rgba(255, 255, 255, 0)',
    glowAt: '50% 0%',
    vignette: 0,
    tint: 0
  },
  candle: {
    label: '烛光',
    desk: ['#8b6a3c', '#3d2a14'],
    glow: 'rgba(255, 176, 80, 0.78)',
    glowAt: '50% 42%',
    vignette: 0.55,
    tint: 26
  },
  oil: {
    label: '油灯',
    desk: ['#96743f', '#4b3518'],
    glow: 'rgba(255, 196, 104, 0.68)',
    glowAt: '48% 34%',
    vignette: 0.45,
    tint: 18
  },
  lamp: {
    label: '台灯',
    desk: ['#566347', '#222a1c'],
    glow: 'rgba(214, 232, 150, 0.62)',
    glowAt: '62% 22%',
    vignette: 0.5,
    tint: -4
  },
  fireplace: {
    label: '壁炉',
    desk: ['#7a4426', '#2e160a'],
    glow: 'rgba(255, 124, 48, 0.82)',
    glowAt: '50% 100%',
    vignette: 0.55,
    tint: 24
  },
  window: {
    label: '窗光',
    desk: ['#cbd7dc', '#8fa0a8'],
    glow: 'rgba(224, 242, 255, 0.72)',
    glowAt: '78% 8%',
    vignette: 0.22,
    tint: -16
  },
  rain: {
    label: '雨窗',
    desk: ['#8d9aa3', '#4c5860'],
    glow: 'rgba(196, 214, 228, 0.56)',
    glowAt: '70% 12%',
    vignette: 0.38,
    tint: -12
  }
}

export const FOLIO_LIGHT_ORDER: FolioLightScene[] = [
  'day',
  'candle',
  'oil',
  'lamp',
  'fireplace',
  'window',
  'rain'
]

export const FOLIO_PAPERS: { id: FolioPaperTone; label: string; color: string; hi: string; lo: string }[] = [
  { id: 'white', label: '白纸', color: '#fbfaf8', hi: '#fcfbf9', lo: '#f5f4f1' },
  { id: 'cream', label: '米纸', color: '#f3e9d2', hi: '#f8f1df', lo: '#f0e6cd' },
  { id: 'brown', label: '棕纸', color: '#d9c39a', hi: '#e2d0ae', lo: '#d6c096' }
]

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function parseHex(hex: string): [number, number, number] {
  const value = hex.replace('#', '')
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16)
  ]
}

function mixHex(from: string, to: string, amount: number): string {
  const a = parseHex(from),
    b = parseHex(to),
    t = clamp(amount, 0, 1)
  const channel = (index: 0 | 1 | 2) => Math.round(a[index] + (b[index] - a[index]) * t)
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`
}

/** 0 = cool tint, 50 = no tint, 100 = warm tint. */
function tintHex(hex: string, warmth: number): string {
  const t = (clamp(warmth, 0, 100) - 50) / 50
  return t >= 0 ? mixHex(hex, '#f6dfae', t * 0.42) : mixHex(hex, '#e8f0f6', -t * 0.38)
}

/** CSS variables for one lighting choice, spread on `.folio-desk`. */
export function lightingVars(lighting: FolioLighting): Record<string, string> {
  const scene = FOLIO_LIGHT_SCENES[lighting.scene] ?? FOLIO_LIGHT_SCENES.day
  const paper = FOLIO_PAPERS.find((item) => item.id === lighting.paper) ?? FOLIO_PAPERS[0]!
  const brightness = clamp(lighting.brightness, 0, 100) / 100
  const warmth = clamp(lighting.warmth, 0, 100) + scene.tint
  const intensity = clamp(lighting.intensity, 0, 100) / 100
  // Daylight has no lamp to dim, so its glow layer stays off.
  const glow = lighting.scene === 'day' ? 0 : intensity
  // Lamp scenes darken the room, so the floating pills turn translucent dark.
  const chrome =
    lighting.scene === 'day'
      ? {
          '--folio-chrome-bg': '#ffffff',
          '--folio-chrome-fg': '#3a332a',
          '--folio-chrome-muted': '#968c7b',
          '--folio-chrome-hover': '#f2ede2',
          '--folio-chrome-line': '#e6dfd0',
          '--folio-chrome-shadow': '0 3px 14px rgba(80, 60, 30, 0.18)'
        }
      : {
          '--folio-chrome-bg': 'rgba(24, 22, 20, 0.62)',
          '--folio-chrome-fg': '#f4f1ea',
          '--folio-chrome-muted': 'rgba(244, 241, 234, 0.62)',
          '--folio-chrome-hover': 'rgba(255, 255, 255, 0.14)',
          '--folio-chrome-line': 'rgba(255, 255, 255, 0.2)',
          '--folio-chrome-shadow': '0 4px 18px rgba(0, 0, 0, 0.35)'
        }
  return {
    ...chrome,
    '--folio-desk-a': tintHex(scene.desk[0], warmth),
    '--folio-desk-b': tintHex(scene.desk[1], warmth),
    '--folio-paper-hi': tintHex(paper.hi, warmth),
    '--folio-paper-lo': tintHex(paper.lo, warmth),
    '--folio-glow-color': scene.glow,
    '--folio-glow-at': scene.glowAt,
    '--folio-glow-opacity': String(glow),
    '--folio-vignette': String(scene.vignette),
    '--folio-desk-brightness': String(0.45 + 0.65 * brightness),
    '--folio-book-brightness': String(0.6 + 0.45 * brightness)
  }
}

export function readFolioLighting(): FolioLighting {
  try {
    const raw = window.localStorage.getItem(FOLIO_LIGHT_STORAGE_KEY)
    if (!raw) return DEFAULT_FOLIO_LIGHTING
    const value = JSON.parse(raw) as Partial<FolioLighting>
    const scene =
      typeof value.scene === 'string' && value.scene in FOLIO_LIGHT_SCENES
        ? (value.scene as FolioLightScene)
        : DEFAULT_FOLIO_LIGHTING.scene
    const paper = FOLIO_PAPERS.some((item) => item.id === value.paper)
      ? (value.paper as FolioPaperTone)
      : DEFAULT_FOLIO_LIGHTING.paper
    const number = (input: unknown, fallback: number) =>
      typeof input === 'number' && Number.isFinite(input) ? clamp(input, 0, 100) : fallback
    return {
      scene,
      paper,
      brightness: number(value.brightness, DEFAULT_FOLIO_LIGHTING.brightness),
      warmth: number(value.warmth, DEFAULT_FOLIO_LIGHTING.warmth),
      intensity: number(value.intensity, DEFAULT_FOLIO_LIGHTING.intensity)
    }
  } catch {
    return DEFAULT_FOLIO_LIGHTING
  }
}

export function saveFolioLighting(lighting: FolioLighting): void {
  try {
    window.localStorage.setItem(FOLIO_LIGHT_STORAGE_KEY, JSON.stringify(lighting))
  } catch {
    // Storage may be unavailable in private windows; lighting still works for this view.
  }
}
