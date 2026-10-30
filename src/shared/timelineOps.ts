import type { Clip, Track } from './projectSchema'

/**
 * Pure timeline-geometry helpers, extracted from the store so they can be unit-tested
 * in isolation (the store itself pulls in face-api and other browser-only modules).
 *
 * The golden rule these enforce: an edit only moves the clips it HAS to. Dropping or
 * trimming a clip never re-packs the whole track or teleports unrelated sections — the
 * bug Andrea hit where a clip "got lost and jumped" on every cut/move.
 */

const EPS = 0.0015
const MIN_DUR = 0.05

/**
 * Place `clip` into `track` at `dropStart` and resolve overlaps by pushing only the
 * clips it runs into FORWARD (cascading). Clips it doesn't overlap keep their exact
 * position, so existing gaps survive and nothing teleports. Slotting on a seam inserts
 * the clip there (the dropped clip wins ties → it takes the earlier slot). `clip` need
 * not already be in `track.clips`. Mutates `track` in place.
 */
export function placeWithRipple(track: Track, clip: Clip, dropStart: number): void {
  const dur = clip.timelineEnd - clip.timelineStart
  const start = Math.max(0, dropStart)
  const others = track.clips
    .filter((c) => c.id !== clip.id)
    .sort((a, b) => a.timelineStart - b.timelineStart)
  let idx = others.findIndex((x) => x.timelineStart >= start - EPS)
  if (idx < 0) idx = others.length
  clip.trackId = track.id
  clip.timelineStart = start
  clip.timelineEnd = start + dur
  const order = [...others.slice(0, idx), clip, ...others.slice(idx)]
  // Walk left→right; a clip that starts before the running cursor (i.e. overlaps the
  // clip before it) is pushed forward by exactly the overlap. No overlap → no move.
  let cursor = 0
  for (const c of order) {
    if (c.timelineStart < cursor - EPS) {
      const shift = cursor - c.timelineStart
      c.timelineStart += shift
      c.timelineEnd += shift
    }
    cursor = c.timelineEnd
  }
  track.clips = order
}

/**
 * Ripple-close a track after a clip starting at `fromStart` (duration `dur`) has been
 * removed: every later clip slides left by `dur` to attach to the previous one.
 */
export function rippleClose(track: Track, fromStart: number, dur: number): void {
  for (const c of track.clips) {
    if (c.timelineStart >= fromStart - EPS) {
      c.timelineStart = Math.max(0, c.timelineStart - dur)
      c.timelineEnd = Math.max(0, c.timelineEnd - dur)
    }
  }
}

export interface TrimGeom {
  timelineStart: number
  timelineEnd: number
  sourceIn: number
  sourceOut: number
}

export interface TrimContext {
  /** End of the nearest clip before this one on the track (0 if none). */
  prevEnd: number
  /** Source media length in seconds; Infinity for images / unbounded sources. */
  srcDur: number
}

/**
 * Pure trim resolver: compute a media clip's new geometry after dragging one edge by
 * `delta` seconds. A trim can never (a) overlap the previous clip, (b) invert the clip,
 * or (c) run past the available footage (sourceIn → 0 on the head, sourceOut → srcDur on
 * the tail) — the trims that used to glitch by reading past the end of the source.
 * `rippleDelta` is how far clips after the OLD end should shift (end-edge only).
 */
export function resolveTrim(
  clip: TrimGeom & { speed: number },
  edge: 'start' | 'end',
  delta: number,
  ctx: TrimContext
): TrimGeom & { rippleDelta: number } {
  let { timelineStart, timelineEnd, sourceIn, sourceOut } = clip
  let rippleDelta = 0
  if (edge === 'start') {
    const minByHead = timelineStart - sourceIn / clip.speed // can't expose source before 0
    const lo = Math.max(ctx.prevEnd, minByHead)
    const newStart = Math.min(timelineEnd - MIN_DUR, Math.max(lo, timelineStart + delta))
    sourceIn = Math.max(0, sourceIn + (newStart - timelineStart) * clip.speed)
    timelineStart = newStart
  } else {
    const maxByTail = timelineStart + (ctx.srcDur - sourceIn) / clip.speed // can't pass source end
    const oldEnd = timelineEnd
    const newEnd = Math.min(maxByTail, Math.max(timelineStart + MIN_DUR, oldEnd + delta))
    rippleDelta = newEnd - oldEnd
    sourceOut = Math.min(ctx.srcDur, sourceOut + rippleDelta * clip.speed)
    timelineEnd = newEnd
  }
  return { timelineStart, timelineEnd, sourceIn, sourceOut, rippleDelta }
}

/*
 * ── Traccia PRINCIPALE magnetica (come CapCut) ──────────────────────────────────────
 * Una sola traccia video è la «principale»: le sue clip stanno SEMPRE attaccate una
 * all'altra a partire da 0, senza buchi. Spostare una clip la infila tra le altre,
 * cancellarla o accorciarla fa scorrere tutto il resto. Le altre tracce (sovrapposizioni,
 * testi, audio) restano libere.
 */

/** La traccia principale del progetto (quella marcata `main`), se c'è. */
export function mainTrackOf(tracks: Track[]): Track | null {
  return tracks.find((t) => t.type === 'video' && t.main) ?? null
}

/**
 * Garantisce che esista UNA traccia principale. Per i progetti vecchi (senza il flag)
 * sceglie la traccia video con più clip — è quella dei tagli; le tracce di sfocatura o
 * di sovrapposizione ne hanno una sola per pezzo. A parità vince la più in basso
 * (indice più alto), come la traccia principale di CapCut.
 */
export function ensureMainTrack(tracks: Track[]): Track | null {
  const videos = tracks.filter((t) => t.type === 'video')
  if (!videos.length) return null
  const flagged = videos.filter((t) => t.main)
  if (flagged.length === 1) return flagged[0]
  for (const t of flagged) t.main = false
  let best = videos[videos.length - 1]
  for (const t of videos) if (t.clips.length > best.clips.length) best = t
  best.main = true
  return best
}

/** Riattacca le clip di una traccia una dopo l'altra da 0, nell'ordine in cui sono. */
export function packTrack(track: Track): void {
  track.clips.sort((a, b) => a.timelineStart - b.timelineStart)
  let cursor = 0
  for (const c of track.clips) {
    const dur = Math.max(MIN_DUR, c.timelineEnd - c.timelineStart)
    c.timelineStart = cursor
    c.timelineEnd = cursor + dur
    cursor += dur
  }
}

/**
 * Dove finisce una clip lasciata sulla traccia principale: l'indice (tra le ALTRE clip)
 * davanti al quale si infila. Decide il centro della clip trascinata rispetto al centro
 * di ciascuna clip — come CapCut, che apre il posto appena superi metà della vicina.
 */
export function mainInsertIndex(others: Clip[], dragStart: number, dragDur: number): number {
  const center = dragStart + dragDur / 2
  const sorted = [...others].sort((a, b) => a.timelineStart - b.timelineStart)
  const i = sorted.findIndex((c) => center < (c.timelineStart + c.timelineEnd) / 2)
  return i < 0 ? sorted.length : i
}

/** Infila `clip` nella traccia principale al posto `index` (tra le altre) e ricompatta. */
export function insertIntoMain(track: Track, clip: Clip, index: number): void {
  const others = track.clips.filter((c) => c.id !== clip.id).sort((a, b) => a.timelineStart - b.timelineStart)
  const i = Math.max(0, Math.min(others.length, index))
  clip.trackId = track.id
  track.clips = [...others.slice(0, i), clip, ...others.slice(i)]
  // packTrack ordina per inizio: prima assegno inizi crescenti nell'ordine voluto.
  let cursor = 0
  for (const c of track.clips) {
    const dur = c.timelineEnd - c.timelineStart
    c.timelineStart = cursor
    c.timelineEnd = cursor + dur
    cursor += dur
  }
}

/**
 * Anteprima del trascinamento sulla traccia principale: dove si troverebbero le ALTRE
 * clip (id → nuovo inizio) se la clip trascinata venisse lasciata lì, e dove andrebbe lei.
 * Serve alla timeline per far scorrere le vicine dal vivo, prima di lasciare il mouse.
 */
export function previewMainLayout(
  clips: Clip[],
  dragId: string,
  dragStart: number,
  dragDur: number
): { starts: Map<string, number>; dragAt: number } {
  const others = clips.filter((c) => c.id !== dragId).sort((a, b) => a.timelineStart - b.timelineStart)
  const idx = mainInsertIndex(others, dragStart, dragDur)
  const starts = new Map<string, number>()
  let cursor = 0
  let dragAt = 0
  others.forEach((c, i) => {
    if (i === idx) {
      dragAt = cursor
      cursor += dragDur
    }
    starts.set(c.id, cursor)
    cursor += c.timelineEnd - c.timelineStart
  })
  if (idx >= others.length) dragAt = cursor
  return { starts, dragAt }
}

/**
 * «Collegamento» come in CapCut: ciò che sta sopra una clip della principale (il riquadro
 * di sotto di uno stack, una sfocatura, un testo, una musica che parte lì) si muove
 * INSIEME a quella clip quando la principale si ricompatta. Senza, cancellare o
 * accorciare un pezzo faceva scivolare sotto le altre clip e i riquadri restavano indietro.
 *
 * `before` sono le tracce PRIMA della modifica (immutabili), `tracks` quelle dopo, con la
 * principale già ricompattata. Una clip che la modifica ha spostato di suo (l'hai
 * trascinata tu) non viene toccata. Se la clip della principale è stata cancellata, il
 * suo «gemello» (stessa sorgente e stesso inizio: l'altra metà dello stack) sparisce con lei.
 */
/**
 * La clip della principale a cui `c` è collegata, o null. Collegata = sta DENTRO un solo
 * pezzo (inizia e finisce lì). Una musica o un titolo che coprono più pezzi restano fermi:
 * altrimenti spostando il primo pezzo si porterebbero dietro la musica di tutto il reel.
 */
export function anchorOf(c: Clip, mainClips: Clip[]): Clip | null {
  const m = mainClips.find((x) => c.timelineStart >= x.timelineStart - EPS && c.timelineStart < x.timelineEnd - EPS)
  if (!m || m.id === c.id) return null
  return c.timelineEnd <= m.timelineEnd + EPS ? m : null
}

export function followMain(before: Track[], tracks: Track[]): void {
  const prevMain = mainTrackOf(before)
  const main = mainTrackOf(tracks)
  if (!prevMain || !main) return
  const newStart = new Map(main.clips.map((c) => [c.id, c.timelineStart]))
  const prevStart = new Map<string, number>()
  for (const t of before) for (const c of t.clips) prevStart.set(c.id, c.timelineStart)
  const anchors = new Map<string, Clip>() // clip sopra → clip della principale (prima)
  for (const t of before) {
    if (t.id === prevMain.id) continue
    for (const c of t.clips) {
      const m = anchorOf(c, prevMain.clips)
      if (m) anchors.set(c.id, m)
    }
  }
  if (!anchors.size) return
  for (const t of tracks) {
    if (t.id === main.id) continue
    const keep: Clip[] = []
    for (const c of t.clips) {
      const m = anchors.get(c.id)
      const was = prevStart.get(c.id)
      if (!m || was == null || Math.abs(c.timelineStart - was) > EPS) {
        keep.push(c)
        continue
      }
      const to = newStart.get(m.id)
      if (to == null) {
        const twin =
          'sourceId' in c &&
          'sourceId' in m &&
          (c as { sourceId: string }).sourceId === (m as { sourceId: string }).sourceId &&
          Math.abs(c.timelineStart - m.timelineStart) < EPS
        if (!twin) keep.push(c)
        continue
      }
      // Il gemello (l'altra metà dello stesso pezzo: stessa sorgente, stesso inizio e fine)
      // copia anche i tagli e la velocità della clip principale, così le due metà restano
      // sempre lo stesso pezzo.
      const prevC = before.flatMap((x) => x.clips).find((x) => x.id === c.id)
      const cur = main.clips.find((x) => x.id === m.id)
      if (
        prevC &&
        cur &&
        'sourceId' in c &&
        (c as { sourceId: string }).sourceId === (m as { sourceId?: string }).sourceId &&
        Math.abs(prevC.timelineStart - m.timelineStart) < EPS &&
        Math.abs(prevC.timelineEnd - m.timelineEnd) < EPS
      ) {
        const tw = c as unknown as { sourceIn: number; sourceOut: number; speed: number }
        const mc = cur as unknown as { sourceIn: number; sourceOut: number; speed: number }
        c.timelineStart = cur.timelineStart
        c.timelineEnd = cur.timelineEnd
        tw.sourceIn = mc.sourceIn
        tw.sourceOut = mc.sourceOut
        tw.speed = mc.speed
        keep.push(c)
        continue
      }
      const d = to - m.timelineStart
      if (Math.abs(d) > EPS) {
        c.timelineStart = Math.max(0, c.timelineStart + d)
        c.timelineEnd = Math.max(c.timelineStart + MIN_DUR, c.timelineEnd + d)
      }
      keep.push(c)
    }
    if (keep.length !== t.clips.length) t.clips = keep
    t.clips.sort((a, b) => a.timelineStart - b.timelineStart)
  }
}
