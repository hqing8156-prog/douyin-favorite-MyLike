/**
 * The text work's player controls, mirrored into the Folio (double-page) reader.
 *
 * In double-page mode the Folio reader is an iframe layered over the whole
 * player shell, so the player's own footer (previous / play / next, background
 * music, like, favorite, comments) is hidden behind it. Folio's own pills carry
 * the app's controls instead: the player reports this state to the app, the
 * app forwards it into the iframe, and the iframe sends actions back.
 */

/** What the player can do with sound, likes, favorites and comments on a text work. */
export type TextPlaybackState = {
  playing: boolean
  /** The work has background music (a soundtrack to play / pause / adjust). */
  hasMusic: boolean
  musicMuted: boolean
  musicVolume: number
  /** Whole seconds, so the mirrored state only changes once per second. */
  musicTime: number
  musicDuration: number
  liked: boolean
  canUnlike: boolean
  unlikeBusy: boolean
  collected: boolean
  canFavorite: boolean
  favoriteDisabled: boolean
  commentsOpen: boolean
  canComments: boolean
}

/** Player actions the Folio chrome triggers (same handlers as the player's footer). */
export type TextPlaybackActions = {
  playPause: () => void
  musicMute: () => void
  musicVolume: (value: number) => void
  musicSeek: (value: number) => void
  unlike: () => void
  favorite: () => void
  favoriteFolders: () => void
  comments: () => void
}

/** The state mirrored into the Folio iframe for the work being read. */
export type FolioChromeState = TextPlaybackState & {
  workId: string
  /** In the double-page reader previous / next step only between text works of the same queue. */
  prevIndex: number | null
  nextIndex: number | null
  prevTitle: string
  nextTitle: string
  /** Position among the queue's text works (1-based). */
  textPosition: number
  textTotal: number
  queueIndex: number
  queueTotal: number
}

export type FolioChromeAction =
  | { action: 'previousText' }
  | { action: 'nextText' }
  | { action: 'playPause' }
  | { action: 'musicMute' }
  | { action: 'musicVolume'; value: number }
  | { action: 'musicSeek'; value: number }
  | { action: 'unlike' }
  | { action: 'favorite' }
  | { action: 'favoriteFolders' }
  | { action: 'comments' }
  /** Folio's own book list picked a work: switch the app to it by its MyLike work id. */
  | { action: 'openBook'; workId: string }
