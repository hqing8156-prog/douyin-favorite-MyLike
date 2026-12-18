import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject
} from 'react'

const MIN_ZOOM = 1
const MAX_ZOOM = 4
const DRAG_THRESHOLD = 5

type Point = { x: number; y: number }

type Options = {
  /** The stage element whose media layer is scaled. */
  stage: RefObject<HTMLElement | null>
  /** Natural pixel size of the content on stage; null when nothing should pan. */
  contentSize: () => { width: number; height: number } | null
  /** Changing this value (work or slide switch) restores 1x. */
  resetKey: string
}

/**
 * Trackpad/touch pinch zoom and drag pan for the player stage. The returned
 * CSS variables scale the media layer only; overlays and controls keep their
 * own size. Touch screens report pinches as two pointers, while Chromium
 * turns a trackpad pinch into a ctrl+wheel event.
 */
export function useStageZoom({ stage, contentSize, resetKey }: Options) {
  const [zoom, setZoom] = useState(MIN_ZOOM)
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 })
  const zoomRef = useRef(MIN_ZOOM)
  const panRef = useRef<Point>({ x: 0, y: 0 })
  const sizeRef = useRef(contentSize)
  sizeRef.current = contentSize

  const clampPan = useCallback(
    (x: number, y: number, value: number): Point => {
      if (value <= MIN_ZOOM) return { x: 0, y: 0 }
      const element = stage.current
      const size = sizeRef.current()
      if (!element || !size || size.width <= 0 || size.height <= 0) return { x: 0, y: 0 }
      const width = element.clientWidth,
        height = element.clientHeight
      if (!width || !height) return { x: 0, y: 0 }
      // The media is contain-fitted inside the stage; only the part that
      // overflows the stage after scaling can be panned into view.
      const fit = Math.min(width / size.width, height / size.height)
      const maxX = Math.max(0, (size.width * fit * value - width) / 2)
      const maxY = Math.max(0, (size.height * fit * value - height) / 2)
      return { x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) }
    },
    [stage]
  )

  const applyZoom = useCallback(
    (value: number, anchor?: Point) => {
      const nextZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
      const previousZoom = zoomRef.current
      let nextPan = panRef.current
      if (anchor && nextZoom !== previousZoom) {
        // Keep the content point under the pointer fixed while scaling.
        const factor = nextZoom / previousZoom
        nextPan = {
          x: anchor.x - (anchor.x - nextPan.x) * factor,
          y: anchor.y - (anchor.y - nextPan.y) * factor
        }
      }
      nextPan = clampPan(nextPan.x, nextPan.y, nextZoom)
      zoomRef.current = nextZoom
      panRef.current = nextPan
      setZoom(nextZoom)
      setPan(nextPan)
    },
    [clampPan]
  )

  const resetZoom = useCallback(() => {
    zoomRef.current = MIN_ZOOM
    panRef.current = { x: 0, y: 0 }
    setZoom(MIN_ZOOM)
    setPan({ x: 0, y: 0 })
  }, [])

  // Reset before paint so the next work never flashes the previous zoom.
  useLayoutEffect(() => {
    resetZoom()
  }, [resetKey, resetZoom])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const clamp = () => {
      if (zoomRef.current <= MIN_ZOOM) return
      const next = clampPan(panRef.current.x, panRef.current.y, zoomRef.current)
      if (next.x !== panRef.current.x || next.y !== panRef.current.y) {
        panRef.current = next
        setPan(next)
      }
    }
    const observer = new ResizeObserver(clamp)
    observer.observe(element)
    return () => observer.disconnect()
  }, [stage, clampPan])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const anchorAt = (clientX: number, clientY: number): Point => {
      const box = element.getBoundingClientRect()
      return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 }
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      // Small trackpad deltas accumulate smoothly; a mouse notch is about 100.
      applyZoom(zoomRef.current * Math.exp(-event.deltaY * 0.002), anchorAt(event.clientX, event.clientY))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [stage, applyZoom])

  useEffect(() => {
    const element = stage.current
    if (!element) return
    const anchorAt = (clientX: number, clientY: number): Point => {
      const box = element.getBoundingClientRect()
      return { x: clientX - box.left - box.width / 2, y: clientY - box.top - box.height / 2 }
    }
    const touches = new Map<number, Point>()
    let pinchDistance = 0
    let drag: {
      id: number
      startX: number
      startY: number
      panX: number
      panY: number
      moved: boolean
    } | null = null
    let suppressClick = false
    let clickTimer = 0

    const release = (pointerId: number) => {
      if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId)
    }
    const down = (event: PointerEvent) => {
      suppressClick = false
      const point = anchorAt(event.clientX, event.clientY)
      if (event.pointerType === 'touch') {
        touches.set(event.pointerId, point)
        if (touches.size === 2) {
          if (drag?.moved) release(drag.id)
          drag = null
          const [a, b] = [...touches.values()] as [Point, Point]
          pinchDistance = Math.hypot(a.x - b.x, a.y - b.y)
          return
        }
        if (touches.size > 2) return
      }
      if (zoomRef.current <= MIN_ZOOM || (event.pointerType === 'mouse' && event.button !== 0)) return
      const target = event.target instanceof Element ? event.target : null
      if (
        target?.closest(
          'button, a, input, select, textarea, .media-caption, .article-view, .gallery-progress, .stage-zoom-reset'
        )
      )
        return
      drag = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        panX: panRef.current.x,
        panY: panRef.current.y,
        moved: false
      }
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch' && touches.has(event.pointerId)) {
        touches.set(event.pointerId, anchorAt(event.clientX, event.clientY))
        if (touches.size === 2) {
          const [a, b] = [...touches.values()] as [Point, Point]
          const distance = Math.hypot(a.x - b.x, a.y - b.y)
          if (pinchDistance > 0 && distance > 0) {
            if (event.cancelable) event.preventDefault()
            applyZoom(zoomRef.current * (distance / pinchDistance), {
              x: (a.x + b.x) / 2,
              y: (a.y + b.y) / 2
            })
          }
          pinchDistance = distance
          return
        }
      }
      if (!drag || drag.id !== event.pointerId) return
      const dx = event.clientX - drag.startX
      const dy = event.clientY - drag.startY
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        drag.moved = true
        try {
          element.setPointerCapture(event.pointerId)
        } catch {
          /* The pointer already ended. */
        }
      }
      const next = clampPan(drag.panX + dx, drag.panY + dy, zoomRef.current)
      panRef.current = next
      setPan(next)
    }
    const up = (event: PointerEvent) => {
      if (touches.delete(event.pointerId)) pinchDistance = 0
      if (!drag || drag.id !== event.pointerId) return
      if (drag.moved) {
        // Swallow the click synthesized after a pan so it does not toggle playback.
        suppressClick = true
        window.clearTimeout(clickTimer)
        clickTimer = window.setTimeout(() => {
          suppressClick = false
        }, 80)
        release(event.pointerId)
      }
      drag = null
    }
    const click = (event: MouseEvent) => {
      if (!suppressClick) return
      suppressClick = false
      event.preventDefault()
      event.stopPropagation()
    }
    element.addEventListener('pointerdown', down)
    element.addEventListener('pointermove', move, { passive: false })
    element.addEventListener('pointerup', up)
    element.addEventListener('pointercancel', up)
    element.addEventListener('click', click, true)
    return () => {
      window.clearTimeout(clickTimer)
      element.removeEventListener('pointerdown', down)
      element.removeEventListener('pointermove', move)
      element.removeEventListener('pointerup', up)
      element.removeEventListener('pointercancel', up)
      element.removeEventListener('click', click, true)
    }
  }, [stage, applyZoom, clampPan])

  const style = {
    '--stage-zoom': String(zoom),
    '--stage-pan-x': `${pan.x}px`,
    '--stage-pan-y': `${pan.y}px`
  } as CSSProperties

  return { zoom, resetZoom, style }
}
