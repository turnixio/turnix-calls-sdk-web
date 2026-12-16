/**
 * Tile geometry for the call UI (<turnix-call>): pure functions, no DOM, so they
 * can be unit-tested. All rectangles are in pixels inside the stage.
 */

export interface Rect { x: number, y: number, w: number, h: number }

export type ViewMode = 'auto' | 'speaker' | 'grid'

/** What the stage shows. `duo` = one other person big, you small in a corner. */
export type Arrangement = 'solo' | 'duo' | 'speaker' | 'grid'

export interface LayoutInput {
  width: number
  height: number
  /** Your own tile id. */
  selfId: string
  /** Remote participants in join order. */
  remoteIds: string[]
  view: ViewMode
  pinnedId: string | null
  /** Remote participant sharing a screen (first one wins). */
  sharingId: string | null
  /** You share your screen. */
  selfSharing: boolean
  /** Remote participant who spoke last. */
  activeSpeakerId: string | null
  gap?: number
}

export interface LayoutResult {
  arrangement: Arrangement
  /** Big tile in solo/duo/speaker. */
  mainId: string | null
  rects: Map<string, Rect>
  /** Tiles that did not fit (still playing audio, not visible). */
  hidden: string[]
  /** Where the "+N" tile goes, if some tiles did not fit. */
  overflow: { rect: Rect, count: number } | null
  /** You, small in a corner (duo). */
  pipId: string | null
}

export function chooseArrangement(i: LayoutInput): Arrangement {
  if (i.remoteIds.length === 0) return 'solo'
  if (i.view === 'grid') return 'grid'
  if (i.view === 'speaker') return 'speaker'
  if (i.pinnedId || i.sharingId) return 'speaker'
  if (i.remoteIds.length === 1) return 'duo'
  return 'grid'
}

/** Pinned, then a shared screen, then whoever speaks, then the first one to join. */
export function chooseMain(i: LayoutInput): string {
  const all = [i.selfId, ...i.remoteIds]
  if (i.pinnedId && all.includes(i.pinnedId)) return i.pinnedId
  if (i.sharingId && i.remoteIds.includes(i.sharingId)) return i.sharingId
  if (i.activeSpeakerId && i.remoteIds.includes(i.activeSpeakerId)) return i.activeSpeakerId
  return i.remoteIds[0] ?? i.selfId
}

export function computeLayout(i: LayoutInput): LayoutResult {
  const gap = i.gap ?? 8
  const W = Math.max(0, i.width)
  const H = Math.max(0, i.height)
  const arrangement = chooseArrangement(i)
  const rects = new Map<string, Rect>()
  const result: LayoutResult = { arrangement, mainId: null, rects, hidden: [], overflow: null, pipId: null }

  if (arrangement === 'solo') {
    result.mainId = i.selfId
    rects.set(i.selfId, { x: 0, y: 0, w: W, h: H })
    return result
  }

  if (arrangement === 'grid') {
    const ids = [i.selfId, ...i.remoteIds]
    for (const [k, r] of gridRects(ids.length, W, H, gap).entries()) rects.set(ids[k]!, r)
    return result
  }

  const main = chooseMain(i)
  result.mainId = main
  const others = [i.selfId, ...i.remoteIds].filter(id => id !== main)

  if (arrangement === 'duo') {
    rects.set(main, { x: 0, y: 0, w: W, h: H })
    const pw = clamp(W * 0.22, 112, 280)
    const ph = W < H ? pw * 4 / 3 : pw * 9 / 16
    rects.set(others[0]!, { x: W - pw - 12, y: H - ph - 12, w: pw, h: ph })
    result.pipId = others[0]!
    return result
  }

  // speaker: main tile plus a strip on the right (wide stage) or at the bottom
  const side = W >= 720 && W / Math.max(H, 1) > 1.2
  if (side) {
    const sw = clamp(W * 0.2, 160, 260)
    const th = sw * 9 / 16
    rects.set(main, { x: 0, y: 0, w: W - sw - gap, h: H })
    const fit = Math.max(1, Math.floor((H + gap) / (th + gap)))
    placeStrip(others, fit, (k, n) => {
      const total = n * th + (n - 1) * gap
      return { x: W - sw, y: (H - total) / 2 + k * (th + gap), w: sw, h: th }
    }, result)
  } else {
    const sh = clamp(H * 0.2, 72, 140)
    const tw = sh * 16 / 9
    rects.set(main, { x: 0, y: 0, w: W, h: H - sh - gap })
    const fit = Math.max(1, Math.floor((W + gap) / (tw + gap)))
    placeStrip(others, fit, (k, n) => {
      const total = n * tw + (n - 1) * gap
      return { x: (W - total) / 2 + k * (tw + gap), y: H - sh, w: tw, h: sh }
    }, result)
  }
  return result
}

/** Puts `ids` into `fit` slots; if they don't fit the last slot becomes "+N". */
function placeStrip(ids: string[], fit: number, slot: (k: number, n: number) => Rect, result: LayoutResult) {
  if (ids.length <= fit) {
    ids.forEach((id, k) => result.rects.set(id, slot(k, ids.length)))
    return
  }
  const shown = ids.slice(0, fit - 1)
  shown.forEach((id, k) => result.rects.set(id, slot(k, fit)))
  result.hidden = ids.slice(fit - 1)
  result.overflow = { rect: slot(fit - 1, fit), count: result.hidden.length }
}

/** Equal tiles, as big as possible, rows centered. Portrait stages use 3:4 tiles. */
export function gridRects(n: number, W: number, H: number, gap = 8): Rect[] {
  if (n <= 0) return []
  const aspect = W < H ? 3 / 4 : 16 / 9
  let best = { cols: 1, tw: 0, th: 0 }
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols)
    const maxW = (W - (cols - 1) * gap) / cols
    const maxH = (H - (rows - 1) * gap) / rows
    const tw = Math.min(maxW, maxH * aspect)
    if (tw > best.tw) best = { cols, tw, th: tw / aspect }
  }
  // Fill the stage when the aspect ratio leaves much room (e.g. 2 people on a phone).
  const rows = Math.ceil(n / best.cols)
  const th = Math.min((H - (rows - 1) * gap) / rows, best.th * 1.25)
  const tw = Math.min((W - (best.cols - 1) * gap) / best.cols, best.tw * 1.25)
  const totalH = rows * th + (rows - 1) * gap
  const out: Rect[] = []
  for (let r = 0; r < rows; r++) {
    const inRow = Math.min(best.cols, n - r * best.cols)
    const rowW = inRow * tw + (inRow - 1) * gap
    for (let c = 0; c < inRow; c++) {
      out.push({ x: (W - rowW) / 2 + c * (tw + gap), y: (H - totalH) / 2 + r * (th + gap), w: tw, h: th })
    }
  }
  return out
}

function clamp(v: number, min: number, max: number) {
  return Math.min(max, Math.max(min, v))
}
