import { describe, it, expect } from 'vitest'
import { ensureMainTrack, followMain, insertIntoMain, mainInsertIndex, packTrack, previewMainLayout } from './timelineOps'
import type { Clip, Track } from './projectSchema'

const clip = (id: string, start: number, end: number): Clip =>
  ({ id, trackId: 't', kind: 'media', timelineStart: start, timelineEnd: end }) as unknown as Clip
const track = (clips: Clip[], extra: Partial<Track> = {}): Track =>
  ({ id: 't', type: 'video', name: 'V', clips, ...extra }) as unknown as Track
const pos = (t: Track): Array<[string, number, number]> =>
  t.clips.map((c) => [c.id, +c.timelineStart.toFixed(3), +c.timelineEnd.toFixed(3)])

describe('traccia principale magnetica', () => {
  it('packTrack chiude i buchi e parte da 0, tenendo ordine e durate', () => {
    const t = track([clip('b', 10, 14), clip('a', 2, 5)])
    packTrack(t)
    expect(pos(t)).toEqual([
      ['a', 0, 3],
      ['b', 3, 7]
    ])
  })

  it('mainInsertIndex: decide il centro della clip trascinata rispetto a metà delle vicine', () => {
    const others = [clip('a', 0, 4), clip('b', 4, 8), clip('c', 8, 12)]
    expect(mainInsertIndex(others, 0, 2)).toBe(0) // centro 1 < metà di a (2)
    expect(mainInsertIndex(others, 2, 2)).toBe(1) // centro 3 > 2, < 6
    expect(mainInsertIndex(others, 20, 2)).toBe(3) // in fondo
  })

  it('insertIntoMain infila la clip e ricompatta tutto', () => {
    const t = track([clip('a', 0, 4), clip('b', 4, 8)])
    insertIntoMain(t, clip('x', 99, 101), 1)
    expect(pos(t)).toEqual([
      ['a', 0, 4],
      ['x', 4, 6],
      ['b', 6, 10]
    ])
  })

  it('spostare la prima clip in fondo scambia l’ordine senza buchi', () => {
    const t = track([clip('a', 0, 4), clip('b', 4, 8), clip('c', 8, 10)])
    const a = t.clips[0]
    insertIntoMain(t, a, mainInsertIndex(t.clips.filter((c) => c.id !== 'a'), 9, 4))
    expect(pos(t)).toEqual([
      ['b', 0, 4],
      ['c', 4, 6],
      ['a', 6, 10]
    ])
  })

  it('previewMainLayout: dove scorrono le vicine durante il trascinamento', () => {
    const clips = [clip('a', 0, 4), clip('b', 4, 8), clip('c', 8, 10)]
    const p = previewMainLayout(clips, 'c', 0.5, 2) // c trascinata verso l’inizio
    expect(p.dragAt).toBe(0)
    expect(p.starts.get('a')).toBe(2)
    expect(p.starts.get('b')).toBe(6)
  })

  it('ensureMainTrack: nei progetti vecchi sceglie la traccia video dei tagli', () => {
    const blur = track([clip('z', 0, 4)], { id: 'blur' } as Partial<Track>)
    const cuts = track([clip('a', 0, 4), clip('b', 4, 8)], { id: 'cuts' } as Partial<Track>)
    const audio = { id: 'au', type: 'audio', clips: [] } as unknown as Track
    const main = ensureMainTrack([blur, cuts, audio])
    expect(main?.id).toBe('cuts')
    expect(blur.main).toBeFalsy()
  })

  it('ensureMainTrack: tiene quella già marcata', () => {
    const a = track([clip('a', 0, 4), clip('b', 4, 8)], { id: 'a' } as Partial<Track>)
    const b = track([clip('c', 0, 4)], { id: 'b', main: true } as Partial<Track>)
    expect(ensureMainTrack([a, b])?.id).toBe('b')
  })
})

describe('collegamento alla principale (followMain)', () => {
  const media = (id: string, start: number, end: number, sourceId = 's'): Clip =>
    ({ id, trackId: 't', kind: 'media', sourceId, timelineStart: start, timelineEnd: end }) as unknown as Clip
  it('cancellando un pezzo, i riquadri sopra i pezzi dopo scorrono con loro e il gemello sparisce', () => {
    const before = [
      track([media('b1', 0, 4), media('b2', 4, 8), media('b3', 8, 12)], { id: 'ov' } as Partial<Track>),
      track([media('m1', 0, 4), media('m2', 4, 8), media('m3', 8, 12)], { id: 'main', main: true } as Partial<Track>)
    ]
    const after = structuredClone(before)
    after[1].clips.splice(1, 1) // cancello m2
    packTrack(after[1])
    followMain(before, after)
    expect(pos(after[0])).toEqual([
      ['b1', 0, 4],
      ['b3', 4, 8]
    ])
  })
  it('una clip spostata a mano non viene toccata', () => {
    const before = [
      track([media('t1', 5, 6, 'x')], { id: 'ov' } as Partial<Track>),
      track([media('m1', 0, 4), media('m2', 4, 8)], { id: 'main', main: true } as Partial<Track>)
    ]
    const after = structuredClone(before)
    after[0].clips[0].timelineStart = 9
    after[0].clips[0].timelineEnd = 10
    after[1].clips[0].timelineEnd = 2 // accorcio m1
    packTrack(after[1])
    followMain(before, after)
    expect(pos(after[0])).toEqual([['t1', 9, 10]])
  })
  it('accorciando un pezzo, il testo sopra il pezzo dopo arretra', () => {
    const before = [
      track([media('t1', 5, 6, 'x')], { id: 'ov' } as Partial<Track>),
      track([media('m1', 0, 4), media('m2', 4, 8)], { id: 'main', main: true } as Partial<Track>)
    ]
    const after = structuredClone(before)
    after[1].clips[0].timelineEnd = 3
    packTrack(after[1])
    followMain(before, after)
    expect(pos(after[0])).toEqual([['t1', 4, 5]])
  })
})

describe('gemello dello stack', () => {
  it('accorciando la metà di sopra si accorcia anche quella di sotto', () => {
    const m = (id: string, a: number, b: number) =>
      ({ id, trackId: 't', kind: 'media', sourceId: 's', sourceIn: 10 + a, sourceOut: 10 + b, speed: 1, timelineStart: a, timelineEnd: b }) as unknown as Clip
    const before = [
      track([m('b1', 0, 8), m('b2', 8, 14)], { id: 'ov' } as Partial<Track>),
      track([m('m1', 0, 8), m('m2', 8, 14)], { id: 'main', main: true } as Partial<Track>)
    ]
    const after = structuredClone(before)
    after[1].clips[0].timelineEnd = 6
    ;(after[1].clips[0] as unknown as { sourceOut: number }).sourceOut = 16
    packTrack(after[1])
    followMain(before, after)
    expect(pos(after[0])).toEqual([
      ['b1', 0, 6],
      ['b2', 6, 12]
    ])
    expect((after[0].clips[0] as unknown as { sourceOut: number }).sourceOut).toBe(16)
  })
})

describe('cosa NON è collegato', () => {
  it('una musica che copre più pezzi resta ferma quando sposto il primo pezzo', () => {
    const media = (id: string, a: number, b: number, sourceId = 's'): Clip =>
      ({ id, trackId: 't', kind: 'media', sourceId, timelineStart: a, timelineEnd: b }) as unknown as Clip
    const before = [
      track([media('m1', 0, 4), media('m2', 4, 8)], { id: 'main', main: true } as Partial<Track>),
      track([media('music', 0, 8, 'mp3')], { id: 'au', type: 'audio' } as Partial<Track>)
    ]
    const after = structuredClone(before)
    const c1 = after[0].clips[0]
    insertIntoMain(after[0], c1, 1) // primo pezzo in fondo
    followMain(before, after)
    expect(pos(after[1])).toEqual([['music', 0, 8]])
  })
})
