import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'
import {
  ASPECT_PRESETS,
  createMediaClip,
  createProject,
  createTrack,
  createTextClip,
  isMediaClip,
  migrateProject,
  timelineDuration,
  type AspectPreset,
  type Clip,
  type Effect,
  type EffectType,
  type Marker,
  type MediaClip,
  type PostMeta,
  type Project,
  type Source,
  type TextClip,
  type TextStyle,
  type Track,
  type TransitionPreset,
  type TrackType
} from '@shared/projectSchema'
import type { ExportResult, ExportSettings } from '@shared/export'
import { resolveTransformAt } from '@shared/anim'
import { resolveClipLayout } from '@shared/geometry'
import {
  placeWithRipple as rippleInsertIntoTrack,
  rippleClose as rippleCloseTrack,
  ensureMainTrack,
  packTrack,
  insertIntoMain,
  mainInsertIndex,
  followMain,
  resolveTrim
} from '@shared/timelineOps'
import { normalizeRamp, SPEED_RAMP_PRESETS, type SpeedRampPreset } from '@shared/speedRamp'
import { mediaUrl } from '@shared/media'
import { buildFaceTrack, detectFacesAt, type NormFace } from '../preview/faceDetect'
import { compositor } from '../preview/Compositor'
import { genId } from '@shared/ids'
import { REEL_TEMPLATES } from '@shared/templates'
import { parseSubtitles } from '@shared/subtitles'
import {
  recommendTier,
  type PerformanceTier,
  type SystemInfo
} from '@shared/performance'
import type { FfmpegCapabilities } from '@shared/capabilities'

export interface FoundClip {
  track: Track
  clip: Clip
  trackIndex: number
  clipIndex: number
}

/** Locate a clip and its position inside a project (works on plain or draft state). */
export function locateClip(project: Project, clipId: string): FoundClip | null {
  const tracks = project.timeline.tracks
  for (let ti = 0; ti < tracks.length; ti++) {
    const track = tracks[ti]
    const ci = track.clips.findIndex((c) => c.id === clipId)
    if (ci >= 0) return { track, clip: track.clips[ci], trackIndex: ti, clipIndex: ci }
  }
  return null
}

/**
 * The clips a selection-aware bulk edit should touch. When the target clip is part
 * of a real multi-selection (2+ clips, target included) the edit fans out to the
 * WHOLE selection; otherwise it stays on just that clip. This is what makes an
 * effect/filter applied (or later tweaked) from the panels hit every selected clip,
 * while single-selection and programmatic (AI) edits behave exactly as before.
 */
function bulkTargetIds(selectedClipIds: string[], clipId: string): string[] {
  return selectedClipIds.length > 1 && selectedClipIds.includes(clipId) ? selectedClipIds : [clipId]
}

/** Insert or replace a transform keyframe at time t (seconds from clip start). */
function upsertKeyframe(clip: MediaClip, t: number, tr: MediaClip['transform']): void {
  if (!clip.keyframes) clip.keyframes = []
  const snap = { x: tr.x, y: tr.y, w: tr.w, h: tr.h, rotation: tr.rotation, opacity: tr.opacity, fit: tr.fit, flipH: tr.flipH, flipV: tr.flipV }
  const idx = clip.keyframes.findIndex((k) => Math.abs(k.t - t) < 0.02)
  if (idx >= 0) clip.keyframes[idx] = { t: clip.keyframes[idx].t, transform: snap }
  else {
    clip.keyframes.push({ t, transform: snap })
    clip.keyframes.sort((a, b) => a.t - b.t)
  }
}

/** Apply a transform patch: when the clip is animated, write a keyframe at the
 *  playhead; otherwise edit the static base transform. */
function writeTransform(clip: MediaClip, patch: Partial<MediaClip['transform']>, playhead: number): void {
  if (clip.keyframes && clip.keyframes.length >= 1) {
    const dur = clip.timelineEnd - clip.timelineStart
    const t = Math.max(0, Math.min(dur, playhead - clip.timelineStart))
    upsertKeyframe(clip, t, { ...resolveTransformAt(clip, t), ...patch })
  } else {
    Object.assign(clip.transform, patch)
  }
}

interface State {
  project: Project
  systemInfo: SystemInfo | null
  capabilities: FfmpegCapabilities | null
  tier: PerformanceTier
  selectedClipId: string | null
  /** All selected clips (multi-select via marquee / shift-⌘-click). `selectedClipId`
   *  is the "primary" of this set and still drives the Inspector / preview overlays. */
  selectedClipIds: string[]
  selectedSourceId: string | null
  /** Track currently under the mouse in the timeline (so paste lands on it). */
  hoverTrackId: string | null
  /** Playhead position in seconds. */
  playhead: number
  isPlaying: boolean
  /** Playback speed/direction for the J/K/L shuttle (1 = normal; negative = reverse). */
  playbackRate: number
  /** Razor/blade tool: clicking a clip splits it at the cursor instead of selecting. */
  bladeMode: boolean
  /** Whether the keyboard-shortcuts cheat sheet overlay is open. */
  showShortcuts: boolean
  /** Timeline horizontal zoom. */
  pxPerSec: number
  /** Vertical track-height multiplier (shrink/grow the rows). */
  trackScale: number
  /** Whether the preview's move/resize handles are active. */
  transformEdit: boolean
  /** Whether the CapCut-style reframe (visual crop) editor is active on the preview. */
  reframeEdit: boolean
  /** Whether the blur-region (mask) handles are active on the preview. */
  maskEdit: boolean
  past: Project[]
  future: Project[]
  /** Source ids currently generating a preview proxy. */
  proxying: string[]
  /** Face-tracking progress, or null when idle. */
  faceTracking: { done: number; total: number } | null
  /** Pending manual face pick (detected faces to choose from), or null. */
  faceSelect: { clipId: string; faces: NormFace[] } | null
  /** Live export progress, or null when not exporting. */
  exporting: { percent: number; speed: string } | null
  /** Result of the last export (for the done/error toast). */
  lastExport: ExportResult | null
  /** A copied clip, for paste. */
  clipboard: Clip | null
  /** True while the AI assistant builds a reel: commits skip per-action history so
   *  the whole build collapses to ONE undo (beginAiBuild snapshots once up front). */
  aiBuilding: boolean
  /** Cloud modal: 'choose' (locale o cloud), 'save' (nome), 'login', 'list', or null. */
  cloudModal: 'choose' | 'save' | 'login' | 'list' | null
  /** Transient confirmation banner for cloud actions (auto-clears). */
  cloudToast: string | null
  /** A Save is waiting for the login to complete (so we auto-save right after). */
  pendingCloudSave: boolean
}

interface Actions {
  init: () => Promise<void>
  importViaDialog: () => Promise<void>
  importPaths: (paths: string[]) => Promise<void>
  addSourceToTimeline: (sourceId: string) => void
  addSourceToTrackAt: (sourceId: string, trackId: string, startSec: number) => void
  removeSource: (sourceId: string) => void
  selectClip: (id: string | null) => void
  /** Toggle a clip in the multi-selection (shift / ⌘-click). */
  toggleClipInSelection: (id: string) => void
  /** Replace the whole multi-selection (marquee drag). */
  setSelectedClips: (ids: string[]) => void
  /** Delete every selected clip in one undoable step. */
  removeSelectedClips: () => void
  /** Remember which track the mouse is over (paste targets it). */
  setHoverTrack: (id: string | null) => void
  /** Shift every selected clip by deltaSec on the timeline (one undo). */
  moveSelectedBy: (deltaSec: number) => void
  selectSource: (id: string | null) => void
  updateClip: (clipId: string, recipe: (clip: MediaClip) => void) => void
  /** Snapshot history once (call at the start of a drag gesture). */
  beginHistory: () => void
  /** Start an AI build: snapshot once, then commits skip history until endAiBuild. */
  beginAiBuild: () => void
  /** End an AI build: subsequent commits are undoable again. */
  endAiBuild: () => void
  /** Mutate a clip WITHOUT a history entry (use during a drag, after beginHistory). */
  liveUpdateClip: (clipId: string, recipe: (clip: MediaClip) => void) => void
  /** Keyframe-aware transform write (undoable). */
  setClipTransform: (clipId: string, patch: Partial<MediaClip['transform']>) => void
  /** Keyframe-aware transform write WITHOUT history (drag; after beginHistory). */
  liveSetClipTransform: (clipId: string, patch: Partial<MediaClip['transform']>) => void
  /** Live crop write WITHOUT history (reframe pan/zoom; after beginHistory). */
  liveSetClipCrop: (clipId: string, patch: Partial<MediaClip['crop']>) => void
  /** Live mask write WITHOUT history (reframe shape resize/move; after beginHistory). */
  liveSetClipMask: (clipId: string, patch: Partial<MediaClip['mask']>) => void
  /** Live volume write WITHOUT history (dragging the volume line on the waveform). */
  liveSetClipVolume: (clipId: string, volume: number) => void
  /** Turn the reframe (visual crop) editor on/off; seeds a sensible crop when turning on. */
  setReframeEdit: (on: boolean) => void
  /** Capture a transform keyframe at the playhead. */
  addKeyframe: (clipId: string) => void
  removeKeyframe: (clipId: string, t: number) => void
  clearKeyframes: (clipId: string) => void
  updateTextClip: (clipId: string, recipe: (clip: TextClip) => void) => void
  /** Text-clip update WITHOUT history (drag move/resize on the preview; after beginHistory). */
  liveUpdateTextClip: (clipId: string, recipe: (clip: TextClip) => void) => void
  removeClip: (clipId: string) => void
  /** Place a copy of the clip right after it on the same track. */
  duplicateClip: (clipId: string) => void
  copyClip: (clipId: string) => void
  /** Paste the copied clip at the playhead on a compatible track. */
  pasteClip: () => void
  /** Remove the clip and slide later clips on the same track left to close the gap. */
  rippleDelete: (clipId: string) => void
  flipClip: (clipId: string, axis: 'h' | 'v') => void
  /** Insert a ~2s freeze of the clip's current frame at the playhead (rippling right). */
  freezeFrame: (clipId: string) => Promise<void>
  addMarker: () => void
  removeMarker: (id: string) => void
  /** Merge a patch into the project's social copy (description / first comment / hooks).
   *  Saved with the project; written by the `set_post_meta` tool and the Social panel. */
  setPostMeta: (patch: Partial<PostMeta>) => void
  /** Wipe the social copy entirely (description / first comment / hooks / …). Called at
   *  the start of every AI/plan reel build so a new reel starts from a blank copy slate
   *  instead of inheriting the previous reel's (postMeta only merges, never replaces). */
  resetSocialCopy: () => void
  splitAtPlayhead: () => void
  moveClip: (clipId: string, newStart: number, newTrackId?: string) => void
  trimClip: (clipId: string, edge: 'start' | 'end', deltaSec: number) => void
  /** CapCut Q/W: toglie la parte della clip prima (left) o dopo (right) la lineetta. */
  trimToPlayhead: (side: 'left' | 'right') => void
  /** CapCut ↑/↓: porta la lineetta al taglio precedente (-1) o successivo (+1). */
  jumpToCut: (dir: -1 | 1) => void
  addTrack: (type: TrackType) => void
  /** Start a fresh empty timeline, keeping the imported media library. Undoable. */
  newProject: () => void
  /** Open the Save dialog (asks the name). Same name overwrites; new name = new project. */
  saveProject: () => Promise<void>
  /** Confirm the cloud save with the chosen name and an optional publish date
   *  ('YYYY-MM-DD', or null for none) — sets them, uploads, updates the id. */
  confirmCloudSave: (name: string, scheduledDate?: string | null) => Promise<void>
  /** Open the picker that asks: local file or cloud (VPS)? */
  openProject: () => Promise<void>
  /** Open a local .videoai file, replacing the current project. */
  openLocalProject: () => Promise<void>
  /** Download a project from the cloud by id and load it, replacing the current one. */
  loadCloudProject: (id: string) => Promise<void>
  /** Open/close the cloud modal ('choose' | 'login' | 'list'). */
  openCloud: (mode: 'choose' | 'login' | 'list') => void
  closeCloud: () => void
  /** After a successful login: resume a pending Save, else show the project list. */
  afterCloudLogin: () => Promise<void>
  /** Show a transient cloud confirmation banner (auto-clears after a few seconds). */
  setCloudToast: (msg: string | null) => void
  removeTrack: (trackId: string) => void
  moveTrack: (trackId: string, dir: 'up' | 'down') => void
  toggleTrackMuted: (trackId: string) => void
  setTrackScale: (scale: number) => void
  toggleTransformEdit: () => void
  toggleMaskEdit: () => void
  makeTwoPersonStack: (clipId: string) => void
  makeBlurRegion: (clipId: string) => void
  /** Auto-detect the speaking face and add a blur overlay that follows it. */
  trackFaceBlur: (clipId: string, seed?: { cx: number; cy: number }) => Promise<void>
  /** Detect faces at the playhead and, if several, ask which one to track. */
  beginFaceSelect: (clipId: string) => Promise<void>
  /** Track the face the user picked from the selection overlay. */
  pickFace: (index: number) => void
  cancelFaceSelect: () => void
  setMask: (clipId: string, patch: Partial<MediaClip['mask']>) => void
  /** Chroma key: pass a patch to enable/update, or null to remove it. */
  setChroma: (clipId: string, patch: Partial<{ keyColor: string; similarity: number; blend: number }> | null) => void
  setLut: (clipId: string, path: string | null) => void
  /** Pick a .cube LUT file and apply it to the clip. */
  importLut: (clipId: string) => Promise<void>
  /** Apply a one-click colour "look" (id from shared/looks.ts), or 'none'/null to clear. */
  setLook: (clipId: string, id: string | null, intensity?: number) => void
  /** Apply a reel "Modello" (id from shared/templates.ts) to EVERY video clip: look + transitions. */
  applyReelTemplate: (id: string) => void
  addTextClip: (text: string, stylePatch?: Partial<TextStyle>) => void
  /** Add many timed subtitle clips at once (from manual entry or an imported file). */
  addSubtitles: (segments: { start: number; end: number; text: string }[]) => void
  /** Open and import an SRT/VTT subtitle file as timed text clips. */
  importSubtitles: () => Promise<void>
  addEffect: (clipId: string, type: EffectType, params?: Record<string, number>) => void
  removeEffect: (clipId: string, effectId: string) => void
  updateEffect: (clipId: string, effectId: string, params: Record<string, number>) => void
  setFade: (clipId: string, edge: 'in' | 'out', sec: number) => void
  /** Apply a transition out of this clip into the next (overlaps them). */
  applyTransition: (clipId: string, durationSec: number, preset?: TransitionPreset) => void
  removeTransition: (clipId: string) => void
  /** Set playback speed (0.1–10); rescales the clip's timeline duration. */
  setSpeed: (clipId: string, speed: number) => void
  /** Apply a smooth speed-ramp preset to a clip (null = remove → constant speed). */
  setSpeedRamp: (clipId: string, preset: SpeedRampPreset | null) => void
  toggleReverse: (clipId: string) => void
  /** Detach a video clip's audio onto its own audio track (and mute the video's). */
  extractAudio: (clipId: string) => void
  toggleClipAudioFlag: (clipId: string, flag: 'mutedAudio' | 'denoise' | 'duck' | 'voiceDisguise') => void
  /** Place timeline markers on detected beats within the clip's span. */
  detectBeats: (clipId: string) => void
  /** Remove all auto-generated beat markers (the ones "Trova beat" added). */
  clearBeats: () => void
  setPlayhead: (t: number) => void
  togglePlay: () => void
  setPlaying: (p: boolean) => void
  /** J/K/L shuttle: 'fwd' steps speed up (1→2→4), 'back' reverses (-1→-2→-4), 'stop' pauses. */
  shuttle: (dir: 'fwd' | 'back' | 'stop') => void
  toggleBladeMode: () => void
  toggleShortcuts: (open?: boolean) => void
  /** Split every clip crossing `t` (the blade tool, at the click position). */
  splitAtTime: (t: number) => void
  setZoom: (px: number) => void
  setAspect: (a: AspectPreset) => void
  setTier: (t: PerformanceTier) => void
  canUndo: () => boolean
  canRedo: () => boolean
  undo: () => void
  redo: () => void
  startExport: (settings?: ExportSettings) => Promise<void>
  /** Slow, exact export: render every frame via the preview engine, then encode. */
  startHifiExport: (settings?: ExportSettings) => Promise<void>
  cancelExport: () => void
  dismissExport: () => void
}

export type EditorStore = State & Actions

const HISTORY_LIMIT = 80
const PERSIST_KEY = 'videoai:project'

function defaultEffectParams(type: EffectType): Record<string, number> {
  switch (type) {
    case 'gblur':
      return { sigma: 8 }
    case 'sepia':
      return { value: 0.6 }
    case 'grayscale':
      return { value: 1 }
    case 'sharpen':
      return { value: 1 }
    case 'vignette':
      return { value: 0.5 }
    case 'grain':
      return { value: 0.3 }
    default:
      return { value: 0 }
  }
}

/** Insert a new track. Text tracks go to the TOP of the timeline (row 0) so titles
 *  are easy to find/cut Canva-style — text always composites on top regardless of
 *  track order anyway. Video tracks go just above existing video; audio to the end. */
function insertTrack(project: Project, type: TrackType): Track {
  const track = createTrack(type)
  if (type === 'audio') {
    project.timeline.tracks.push(track)
  } else if (type === 'text') {
    project.timeline.tracks.unshift(track)
  } else {
    // Come CapCut: una nuova traccia video è una SOVRAPPOSIZIONE e va sopra (davanti) a
    // tutte le tracce video; la principale resta in fondo.
    const firstVideo = project.timeline.tracks.findIndex((t) => t.type === 'video')
    const firstAudio = project.timeline.tracks.findIndex((t) => t.type === 'audio')
    const at = firstVideo >= 0 ? firstVideo : firstAudio >= 0 ? firstAudio : project.timeline.tracks.length
    project.timeline.tracks.splice(at, 0, track)
  }
  return track
}

/** Dopo ogni modifica: c'è sempre una traccia principale e le sue clip sono attaccate;
 *  quello che sta sopra le sue clip le segue (collegamento, come CapCut). */
function keepMainPacked(project: Project, before?: Track[]): void {
  const main = ensureMainTrack(project.timeline.tracks)
  if (!main) return
  packTrack(main)
  if (before) followMain(before, project.timeline.tracks)
}

/** La traccia principale (la crea se il progetto non ha tracce video). */
export function mainVideoTrack(project: Project): Track {
  const main = ensureMainTrack(project.timeline.tracks)
  if (main) return main
  const t = { ...createTrack('video', 'Video 1'), main: true }
  const firstAudio = project.timeline.tracks.findIndex((x) => x.type === 'audio')
  project.timeline.tracks.splice(firstAudio >= 0 ? firstAudio : project.timeline.tracks.length, 0, t)
  return t
}

/**
 * Canva-style placement: clips of the same type NEVER overlap on a track. Returns the
 * first same-type track where [start,end) is free — the preferred one if possible,
 * else any other same-type track, else a brand-new track (so overlaps stack vertically).
 */
function freeTrackFor(
  project: Project,
  type: TrackType,
  start: number,
  end: number,
  preferredId?: string,
  excludeClipId?: string
): Track {
  const eps = 0.0015
  const free = (t: Track): boolean =>
    t.type === type &&
    !t.clips.some((c) => c.id !== excludeClipId && c.timelineStart < end - eps && c.timelineEnd > start + eps)
  const pref = preferredId ? project.timeline.tracks.find((t) => t.id === preferredId) : undefined
  if (pref && free(pref)) return pref
  for (const t of project.timeline.tracks) if (t !== pref && free(t)) return t
  return insertTrack(project, type)
}

// Magnetic placement / ripple / trim math lives in @shared/timelineOps (pure + unit-tested).
// `rippleInsertIntoTrack` / `rippleCloseTrack` are the store's historical names for them.

/** Load the last session's project so reloads/restarts don't lose work. */
function loadPersistedProject(): Project {
  try {
    const raw = localStorage.getItem(PERSIST_KEY)
    if (raw) return migrateProject(JSON.parse(raw))
  } catch (e) {
    console.warn('Could not load persisted project', e)
  }
  return createProject('Senza titolo', '9:16')
}

export const useEditor = create<EditorStore>()(
  immer((set, get) => {
    /** Apply a mutation as an undoable transaction. */
    const commit = (mutator: (s: State) => void): void => {
      // During an AI build, skip per-action history so the entire build is a single
      // undo (beginAiBuild already pushed one snapshot). Behaviour is unchanged otherwise.
      const before = get().project.timeline.tracks // immutabile: serve al collegamento
      if (get().aiBuilding) {
        set((s) => {
          mutator(s as unknown as State)
          keepMainPacked(s.project, before)
          s.project.modifiedAt = new Date().toISOString()
        })
        return
      }
      const prev = structuredClone(get().project)
      set((s) => {
        s.past.push(prev)
        if (s.past.length > HISTORY_LIMIT) s.past.shift()
        s.future = []
        mutator(s as unknown as State)
        keepMainPacked(s.project, before)
        s.project.modifiedAt = new Date().toISOString()
      })
    }

    /** Generate poster + timeline filmstrip for one source (background). */
    const genThumbs = (srcId: string, readPath: string, dur: number, keyPath: string): void => {
      window.api
        .generateThumbnails(readPath, dur, keyPath)
        .then((r) =>
          set((s) => {
            const so = s.project.sources.find((x) => x.id === srcId)
            if (so) {
              so.thumbnailPath = r.posterPath
              so.timelineThumbsPath = r.stripPath
              so.timelineThumbCols = r.stripCols
            }
          })
        )
        .catch(() => undefined)
    }

    /** Generate derived assets (preview proxy + thumbnails) for sources, in the
     *  background. Videos get a 540p proxy first, then thumbnails read from it
     *  (fast decode, codec-safe); images are their own thumbnail. */
    const kickMedia = (srcs: Source[]): void => {
      for (const src of srcs) {
        if (src.kind === 'image') {
          set((s) => {
            const so = s.project.sources.find((x) => x.id === src.id)
            if (so) {
              so.thumbnailPath = so.path
              so.timelineThumbsPath = so.path
              so.timelineThumbCols = 1
            }
          })
          continue
        }
        if (src.kind !== 'video') continue
        // Thumbnails read the original directly (hardware-decoded) so cached
        // strips appear instantly on restart, independent of the slower proxy.
        genThumbs(src.id, src.path, src.durationSec, src.path)
        set((s) => {
          if (!s.proxying.includes(src.id)) s.proxying.push(src.id)
        })
        window.api
          .generateProxy(src.path)
          .then((proxyPath) =>
            set((s) => {
              const so = s.project.sources.find((x) => x.id === src.id)
              if (so) so.proxyPath = proxyPath
              s.proxying = s.proxying.filter((id) => id !== src.id)
            })
          )
          .catch(() =>
            set((s) => {
              s.proxying = s.proxying.filter((id) => id !== src.id)
            })
          )
      }
    }

    return {
      project: loadPersistedProject(),
      systemInfo: null,
      capabilities: null,
      tier: 'balanced',
      selectedClipId: null,
      selectedClipIds: [],
      selectedSourceId: null,
      hoverTrackId: null,
      playhead: 0,
      isPlaying: false,
      playbackRate: 1,
      bladeMode: false,
      showShortcuts: false,
      pxPerSec: 60,
      trackScale: 1,
      transformEdit: false,
      reframeEdit: false,
      maskEdit: false,
      past: [],
      future: [],
      proxying: [],
      faceTracking: null,
      faceSelect: null,
      exporting: null,
      lastExport: null,
      clipboard: null,
      aiBuilding: false,
      cloudModal: null,
      cloudToast: null,
      pendingCloudSave: false,

      init: async () => {
        try {
          const [systemInfo, capabilities] = await Promise.all([
            window.api.getSystemInfo(),
            window.api.getCapabilities()
          ])
          set((s) => {
            s.systemInfo = systemInfo
            s.capabilities = capabilities
            s.tier = recommendTier(systemInfo.totalMemBytes, systemInfo.cpuCount)
          })
        } catch (e) {
          console.error('init() failed', e)
        }
        for (const src of get().project.sources) {
          // (Re)fetch peaks if missing OR too low-res for the duration: old projects
          // stored ~1 peak/sec (a few blobs per clip) — we now want a detailed,
          // readable waveform (~50/sec), so upgrade stale peaks automatically.
          const minPeaks = Math.min(20000, Math.round(src.durationSec * 8))
          if (!src.hasAudio || (src.peaks && src.peaks.length >= minPeaks)) continue
          window.api
            .getPeaks(src.path)
            .then((peaks) => {
              set((s) => {
                const so = s.project.sources.find((x) => x.id === src.id)
                if (so) so.peaks = peaks
              })
            })
            .catch(() => undefined)
        }
        // Clear persisted proxy/thumb paths (the temp files may be gone) and
        // rebuild; the generators are cached, so existing assets return instantly.
        set((s) => {
          for (const so of s.project.sources) {
            so.proxyPath = null
            so.thumbnailPath = null
            so.timelineThumbsPath = null
            so.timelineThumbCols = null
          }
        })
        kickMedia(get().project.sources)
      },

      importViaDialog: async () => {
        const paths = await window.api.openMediaDialog()
        if (paths.length) await get().importPaths(paths)
      },

      importPaths: async (paths) => {
        const probed = await Promise.allSettled(paths.map((p) => window.api.probeMedia(p)))
        const sources = probed
          .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof window.api.probeMedia>>> =>
            r.status === 'fulfilled'
          )
          .map((r) => r.value)
        set((s) => {
          for (const src of sources) {
            if (!s.project.sources.some((x) => x.path === src.path)) {
              s.project.sources.push(src)
            }
          }
        })
        for (const src of sources) {
          if (!src.hasAudio) continue
          window.api
            .getPeaks(src.path)
            .then((peaks) => {
              set((s) => {
                const so = s.project.sources.find((x) => x.id === src.id)
                if (so) so.peaks = peaks
              })
            })
            .catch(() => undefined)
        }
        kickMedia(sources)
      },

      addSourceToTimeline: (sourceId) => {
        const src = get().project.sources.find((s) => s.id === sourceId)
        if (!src) return
        commit((s) => {
          const wantType = src.kind === 'audio' ? 'audio' : 'video'
          let track = wantType === 'video' ? mainVideoTrack(s.project) : s.project.timeline.tracks.find((t) => t.type === wantType)
          if (!track) {
            track = createTrack(wantType)
            s.project.timeline.tracks.push(track)
          }
          const start = track.clips.reduce((m, c) => Math.max(m, c.timelineEnd), 0)
          const dur = src.kind === 'image' || src.durationSec <= 0 ? 5 : src.durationSec
          const clip = createMediaClip({
            trackId: track.id,
            sourceId: src.id,
            sourceIn: 0,
            sourceOut: dur,
            timelineStart: start
          })
          track.clips.push(clip)
          s.selectedClipId = clip.id
        })
      },

      addSourceToTrackAt: (sourceId, trackId, startSec) => {
        commit((s) => {
          const src = s.project.sources.find((x) => x.id === sourceId)
          const track = s.project.timeline.tracks.find((t) => t.id === trackId)
          if (!src || !track) return
          // Video/image go on video tracks, audio on audio tracks.
          if ((track.type === 'audio') !== (src.kind === 'audio')) return
          const dur = src.kind === 'image' || src.durationSec <= 0 ? 5 : src.durationSec
          const clip = createMediaClip({
            trackId: track.id,
            sourceId: src.id,
            sourceIn: 0,
            sourceOut: dur,
            timelineStart: Math.max(0, startSec)
          })
          // Sulla principale si infila TRA le clip (come CapCut); altrove si posa al punto
          // di rilascio spingendo solo le clip che tocca.
          if (track.main) insertIntoMain(track, clip, mainInsertIndex(track.clips, Math.max(0, startSec), dur))
          else rippleInsertIntoTrack(track, clip, Math.max(0, startSec))
          s.selectedClipId = clip.id
        })
      },

      removeSource: (sourceId) => {
        commit((s) => {
          s.project.sources = s.project.sources.filter((x) => x.id !== sourceId)
          for (const track of s.project.timeline.tracks) {
            track.clips = track.clips.filter((c) => !(isMediaClip(c) && c.sourceId === sourceId))
          }
          if (s.selectedSourceId === sourceId) s.selectedSourceId = null
          if (s.selectedClipId && !locateClip(s.project, s.selectedClipId)) s.selectedClipId = null
        })
      },

      selectClip: (id) =>
        set((s) => {
          s.selectedClipId = id
          s.selectedClipIds = id ? [id] : []
          s.reframeEdit = false // moving to another clip leaves the reframe editor
        }),
      toggleClipInSelection: (id) =>
        set((s) => {
          const i = s.selectedClipIds.indexOf(id)
          if (i >= 0) {
            s.selectedClipIds.splice(i, 1)
            s.selectedClipId = s.selectedClipIds[s.selectedClipIds.length - 1] ?? null
          } else {
            s.selectedClipIds.push(id)
            s.selectedClipId = id
          }
        }),
      setSelectedClips: (ids) =>
        set((s) => {
          s.selectedClipIds = [...ids]
          s.selectedClipId = ids.length ? ids[ids.length - 1] : null
        }),
      removeSelectedClips: () => {
        const st = get()
        // Fall back to the single selection so ⌫ always deletes what's selected (e.g. a
        // sticker picked by clicking it on the preview).
        const ids = st.selectedClipIds.length ? st.selectedClipIds : st.selectedClipId ? [st.selectedClipId] : []
        if (!ids.length) return
        commit((s) => {
          const sel = new Set(ids)
          for (const track of s.project.timeline.tracks) {
            const removed = track.clips.filter((c) => sel.has(c.id))
            if (!removed.length) continue
            const remaining = track.clips.filter((c) => !sel.has(c.id))
            // CapCut ripple delete: each survivor slides left by the total duration of
            // the removed clips that sat before it, so gaps close up.
            for (const r of remaining) {
              let shift = 0
              for (const rm of removed)
                if (rm.timelineStart < r.timelineStart - 0.0015) shift += rm.timelineEnd - rm.timelineStart
              r.timelineStart = Math.max(0, r.timelineStart - shift)
              r.timelineEnd = Math.max(0, r.timelineEnd - shift)
            }
            track.clips = remaining
          }
          s.selectedClipId = null
          s.selectedClipIds = []
        })
      },
      moveSelectedBy: (deltaSec) => {
        const ids = get().selectedClipIds
        if (!ids.length || !deltaSec) return
        commit((s) => {
          const sel = new Set(ids)
          // Clamp the shift so no selected clip is pushed before 0.
          let d = deltaSec
          for (const t of s.project.timeline.tracks)
            for (const c of t.clips) if (sel.has(c.id)) d = Math.max(d, -c.timelineStart)
          for (const t of s.project.timeline.tracks) {
            for (const c of t.clips)
              if (sel.has(c.id)) {
                c.timelineStart += d
                c.timelineEnd += d
              }
            t.clips.sort((a, b) => a.timelineStart - b.timelineStart)
          }
        })
      },
      selectSource: (id) => set((s) => void (s.selectedSourceId = id)),

      setHoverTrack: (id) => set((s) => void (s.hoverTrackId = id)),

      updateClip: (clipId, recipe) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) recipe(loc.clip)
        })
      },

      beginHistory: () => {
        const prev = structuredClone(get().project)
        set((s) => {
          s.past.push(prev)
          if (s.past.length > HISTORY_LIMIT) s.past.shift()
          s.future = []
        })
      },

      beginAiBuild: () => {
        const prev = structuredClone(get().project)
        set((s) => {
          s.past.push(prev)
          if (s.past.length > HISTORY_LIMIT) s.past.shift()
          s.future = []
          s.aiBuilding = true
        })
      },
      endAiBuild: () => set((s) => void (s.aiBuilding = false)),

      liveUpdateClip: (clipId, recipe) => {
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) recipe(loc.clip)
          s.project.modifiedAt = new Date().toISOString()
        })
      },

      liveUpdateTextClip: (clipId, recipe) => {
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && loc.clip.kind === 'text') recipe(loc.clip as TextClip)
          s.project.modifiedAt = new Date().toISOString()
        })
      },

      setClipTransform: (clipId, patch) => {
        const playhead = get().playhead
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) writeTransform(loc.clip, patch, playhead)
        })
      },

      liveSetClipTransform: (clipId, patch) => {
        const playhead = get().playhead
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) writeTransform(loc.clip, patch, playhead)
          s.project.modifiedAt = new Date().toISOString()
        })
      },

      liveSetClipCrop: (clipId, patch) => {
        const cl01 = (v: number): number => Math.max(0, Math.min(1, v))
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            const cr = loc.clip.crop
            if (patch.x !== undefined) cr.x = cl01(patch.x)
            if (patch.y !== undefined) cr.y = cl01(patch.y)
            if (patch.w !== undefined) cr.w = Math.max(0.02, Math.min(1, patch.w))
            if (patch.h !== undefined) cr.h = Math.max(0.02, Math.min(1, patch.h))
            s.project.modifiedAt = new Date().toISOString()
          }
        })
      },

      liveSetClipMask: (clipId, patch) => {
        const cl = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            const m = loc.clip.mask
            if (patch.shape !== undefined) m.shape = patch.shape
            if (patch.x !== undefined) m.x = cl(patch.x, -0.5, 1.5)
            if (patch.y !== undefined) m.y = cl(patch.y, -0.5, 1.5)
            if (patch.w !== undefined) m.w = cl(patch.w, 0.05, 2)
            if (patch.h !== undefined) m.h = cl(patch.h, 0.05, 2)
            if (patch.feather !== undefined) m.feather = cl(patch.feather, 0, 1)
            if (patch.invert !== undefined) m.invert = patch.invert
            s.project.modifiedAt = new Date().toISOString()
          }
        })
      },

      liveSetClipVolume: (clipId, volume) => {
        set((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            loc.clip.volume = Math.max(0, Math.min(4, volume))
            loc.clip.mutedAudio = false
            s.project.modifiedAt = new Date().toISOString()
          }
        })
      },

      addKeyframe: (clipId) => {
        const playhead = get().playhead
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          const clip = loc.clip
          const dur = clip.timelineEnd - clip.timelineStart
          const t = Math.max(0, Math.min(dur, playhead - clip.timelineStart))
          upsertKeyframe(clip, t, resolveTransformAt(clip, t))
        })
      },

      removeKeyframe: (clipId, t) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip) && loc.clip.keyframes) {
            loc.clip.keyframes = loc.clip.keyframes.filter((k) => Math.abs(k.t - t) > 0.001)
          }
        })
      },

      clearKeyframes: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) loc.clip.keyframes = []
        })
      },

      removeClip: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc) return
          s.project.timeline.tracks[loc.trackIndex].clips.splice(loc.clipIndex, 1)
          if (s.selectedClipId === clipId) s.selectedClipId = null
          s.selectedClipIds = s.selectedClipIds.filter((id) => id !== clipId)
        })
      },

      duplicateClip: (clipId) => {
        const src = locateClip(get().project, clipId)
        if (!src) return
        const orig = structuredClone(src.clip)
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc) return
          const dur = orig.timelineEnd - orig.timelineStart
          const at = orig.timelineEnd
          // RIPPLE: push every later clip on this track right by `dur` to make room.
          for (const c of loc.track.clips)
            if (c.id !== clipId && c.timelineStart >= at - 0.0015) {
              c.timelineStart += dur
              c.timelineEnd += dur
            }
          const copy: Clip = { ...orig, id: genId('clp'), timelineStart: at, timelineEnd: at + dur }
          loc.track.clips.splice(loc.clipIndex + 1, 0, copy)
          loc.track.clips.sort((a, b) => a.timelineStart - b.timelineStart)
          s.selectedClipId = copy.id
          s.selectedClipIds = [copy.id]
        })
      },

      copyClip: (clipId) => {
        const loc = locateClip(get().project, clipId)
        if (loc) set((s) => void (s.clipboard = structuredClone(loc.clip)))
      },

      pasteClip: () => {
        const clip = get().clipboard
        if (!clip) return
        const start = Math.max(0, get().playhead) // exactly at the red playhead line
        const hoverId = get().hoverTrackId // the track the mouse is over
        commit((s) => {
          const type: TrackType =
            clip.kind === 'text'
              ? 'text'
              : s.project.sources.find((x) => x.id === (clip as MediaClip).sourceId)?.hasVideo === false
                ? 'audio'
                : 'video'
          const dur = clip.timelineEnd - clip.timelineStart
          const copy: Clip = {
            ...structuredClone(clip),
            id: genId('clp'),
            timelineStart: start,
            timelineEnd: start + dur
          }
          const hover = hoverId ? s.project.timeline.tracks.find((t) => t.id === hoverId) : undefined
          const dest =
            hover && hover.type === type
              ? hover
              : s.project.timeline.tracks.find((t) => t.type === type) ?? insertTrack(s.project, type)
          // CapCut MAGNETIC paste: slot at the playhead, pushing later clips to make room.
          rippleInsertIntoTrack(dest, copy, start)
          s.selectedClipId = copy.id
          s.selectedClipIds = [copy.id]
        })
      },

      rippleDelete: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc) return
          const dur = loc.clip.timelineEnd - loc.clip.timelineStart
          const from = loc.clip.timelineStart
          loc.track.clips.splice(loc.clipIndex, 1)
          for (const c of loc.track.clips) {
            if (c.timelineStart >= from) {
              c.timelineStart = Math.max(0, c.timelineStart - dur)
              c.timelineEnd = Math.max(0, c.timelineEnd - dur)
            }
          }
          if (s.selectedClipId === clipId) s.selectedClipId = null
          s.selectedClipIds = s.selectedClipIds.filter((id) => id !== clipId)
        })
      },

      flipClip: (clipId, axis) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            if (axis === 'h') loc.clip.transform.flipH = !loc.clip.transform.flipH
            else loc.clip.transform.flipV = !loc.clip.transform.flipV
          }
        })
      },

      freezeFrame: async (clipId) => {
        const loc = locateClip(get().project, clipId)
        if (!loc || !isMediaClip(loc.clip)) return
        const clip = loc.clip
        const src = get().project.sources.find((x) => x.id === clip.sourceId)
        if (!src || src.kind !== 'video') return
        const playhead = get().playhead
        if (playhead <= clip.timelineStart || playhead >= clip.timelineEnd) return
        const srcT = clip.sourceIn + (playhead - clip.timelineStart) * clip.speed
        const HOLD = 2
        let pngPath: string
        try {
          pngPath = await window.api.extractFrame(src.path, srcT)
        } catch {
          return
        }
        const imgSrc = await window.api.probeMedia(pngPath)
        set((s) => {
          if (!s.project.sources.some((x) => x.path === imgSrc.path)) s.project.sources.push(imgSrc)
        })
        commit((s) => {
          const l = locateClip(s.project, clipId)
          if (!l || !isMediaClip(l.clip)) return
          const c = l.clip
          // Split at the playhead, ripple the right side + everything after by HOLD,
          // and drop a frozen still in the gap.
          const rightStart = playhead + HOLD
          const tailDur = c.timelineEnd - playhead
          const srcSplit = c.sourceIn + (playhead - c.timelineStart) * c.speed
          const right: MediaClip = {
            ...structuredClone(c),
            id: genId('clp'),
            timelineStart: rightStart,
            timelineEnd: rightStart + tailDur,
            sourceIn: srcSplit
          }
          c.timelineEnd = playhead
          c.sourceOut = srcSplit
          for (const other of l.track.clips) {
            if (other.id !== c.id && other.timelineStart >= playhead) {
              other.timelineStart += HOLD
              other.timelineEnd += HOLD
            }
          }
          const still: MediaClip = {
            ...createMediaClip({ trackId: l.track.id, sourceId: imgSrc.id, sourceIn: 0, sourceOut: HOLD, timelineStart: playhead }),
            timelineEnd: playhead + HOLD,
            freeze: true,
            transform: structuredClone(c.transform)
          }
          l.track.clips.push(right, still)
          l.track.clips.sort((a, b) => a.timelineStart - b.timelineStart)
          s.selectedClipId = still.id
        })
      },

      addMarker: () => {
        commit((s) => {
          s.project.markers.push({ id: genId('mk'), t: get().playhead, label: '', color: '#1fe6c2' })
        })
      },

      removeMarker: (id) => {
        commit((s) => void (s.project.markers = s.project.markers.filter((m) => m.id !== id)))
      },

      splitAtTime: (t) => {
        const { selectedClipId } = get()
        const proj = get().project
        // Cut every media/text clip the line `t` crosses — works wherever you click
        // (scissors at the playhead, or the blade tool at the cursor).
        const ids: string[] = []
        for (const tr of proj.timeline.tracks) {
          for (const c of tr.clips) {
            if (t > c.timelineStart && t < c.timelineEnd) ids.push(c.id)
          }
        }
        if (!ids.length) return
        // Snapshot originals (plain clones; structuredClone can't clone a draft).
        const origs = new Map<string, Clip>()
        for (const id of ids) {
          const loc = locateClip(proj, id)
          if (loc) origs.set(id, structuredClone(loc.clip))
        }
        commit((s) => {
          let nextSelected = selectedClipId
          for (const id of ids) {
            const loc = locateClip(s.project, id)
            const orig = origs.get(id)
            if (!loc || !orig) continue
            const clip = loc.clip
            let right: Clip
            if (isMediaClip(clip) && orig.kind === 'media') {
              const srcSplit = clip.sourceIn + (t - clip.timelineStart) * clip.speed
              right = { ...orig, id: genId('clp'), timelineStart: t, sourceIn: srcSplit, transitionOut: null }
              clip.timelineEnd = t
              clip.sourceOut = srcSplit
              clip.transitionOut = null
            } else {
              // Text clip: split the time span; both halves keep the same text/style.
              right = { ...orig, id: genId('clp'), timelineStart: t }
              clip.timelineEnd = t
            }
            loc.track.clips.splice(loc.clipIndex + 1, 0, right)
            if (selectedClipId === id) nextSelected = right.id
          }
          s.selectedClipId = nextSelected
        })
      },

      splitAtPlayhead: () => get().splitAtTime(get().playhead),

      moveClip: (clipId, newStart, newTrackId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc) return
          const c = loc.clip
          const type = loc.track.type
          const dur = c.timelineEnd - c.timelineStart
          const oldStart = c.timelineStart
          const start = Math.max(0, newStart)
          // CapCut MAGNETIC move: pull the clip out, then slot it into the destination
          // track at the drop point, re-packing so the others make room (no overlap, no
          // new track). Moving to ANOTHER track closes the gap left behind.
          const srcTrack = loc.track
          srcTrack.clips.splice(loc.clipIndex, 1)
          const wantTrack =
            newTrackId && s.project.timeline.tracks.find((t) => t.id === newTrackId)?.type === type
              ? s.project.timeline.tracks.find((t) => t.id === newTrackId)!
              : srcTrack
          if (wantTrack.id !== srcTrack.id) rippleCloseTrack(srcTrack, oldStart, dur)
          // Traccia principale: la clip si infila TRA le altre (decide il suo centro) e
          // tutto resta attaccato; sulle altre tracce si posa dove la lasci.
          if (wantTrack.main) insertIntoMain(wantTrack, c, mainInsertIndex(wantTrack.clips, start, dur))
          else rippleInsertIntoTrack(wantTrack, c, start)
        })
      },

      trimClip: (clipId, edge, deltaSec) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && loc.clip.kind === 'text') {
            // Testi: si allunga/accorcia il tratto, senza sovrapporsi al testo prima.
            const t = loc.clip
            const prevEndT = loc.track.clips
              .filter((x) => x.id !== t.id && x.timelineStart < t.timelineStart)
              .reduce((m, x) => Math.max(m, x.timelineEnd), 0)
            if (edge === 'start') t.timelineStart = Math.min(t.timelineEnd - 0.05, Math.max(prevEndT, t.timelineStart + deltaSec))
            else t.timelineEnd = Math.max(t.timelineStart + 0.05, t.timelineEnd + deltaSec)
            return
          }
          if (!loc || !isMediaClip(loc.clip)) return
          const c = loc.clip
          const siblings = loc.track.clips
          const src = s.project.sources.find((x) => x.id === c.sourceId)
          // Real footage (video/audio) can't be trimmed past its length; images and other
          // synthetic stills can be any length, so they get no source-duration bound.
          const srcDur = src && src.kind !== 'image' ? src.durationSec : Infinity
          // Sulla principale l'inizio può allargarsi: le clip dopo scorrono (le ricompatta
          // keepMainPacked), quindi la clip prima non fa da limite.
          const prevEnd = loc.track.main
            ? -Infinity
            : siblings
                .filter((x) => x.id !== c.id && x.timelineStart < c.timelineStart)
                .reduce((m, x) => Math.max(m, x.timelineEnd), 0)
          const oldEnd = c.timelineEnd
          const r = resolveTrim(c, edge, deltaSec, { prevEnd, srcDur })
          c.timelineStart = r.timelineStart
          c.timelineEnd = r.timelineEnd
          c.sourceIn = r.sourceIn
          c.sourceOut = r.sourceOut
          // RIPPLE (end edge only): clips at/after the OLD end shift by the same amount so
          // the following sections move WITH the trim — and you can lengthen a clip butted
          // right up against the next one. To overlap on purpose, drag a clip instead.
          if (r.rippleDelta) {
            for (const other of siblings) {
              if (other.id !== c.id && other.timelineStart >= oldEnd - 1e-4) {
                other.timelineStart += r.rippleDelta
                other.timelineEnd += r.rippleDelta
              }
            }
          }
          siblings.sort((a, b) => a.timelineStart - b.timelineStart)
        })
      },

      trimToPlayhead: (side) => {
        const st = get()
        const t = st.playhead
        const tracks = st.project.timeline.tracks
        const under = (id: string | null): Clip | null => {
          if (!id) return null
          const loc = locateClip(st.project, id)
          return loc && t > loc.clip.timelineStart && t < loc.clip.timelineEnd ? loc.clip : null
        }
        const main = tracks.find((x) => x.type === 'video' && x.main)
        const target =
          under(st.selectedClipId) ?? main?.clips.find((c) => t > c.timelineStart && t < c.timelineEnd) ?? null
        if (!target) return
        if (side === 'left') {
          const start = target.timelineStart
          get().trimClip(target.id, 'start', t - start)
          // sulla principale la clip resta al suo posto: la lineetta torna sul taglio
          if (main?.clips.some((c) => c.id === target.id)) get().setPlayhead(start)
        } else {
          get().trimClip(target.id, 'end', t - target.timelineEnd)
        }
      },

      jumpToCut: (dir) => {
        const st = get()
        const pts = new Set<number>([0])
        for (const tr of st.project.timeline.tracks)
          for (const c of tr.clips) {
            pts.add(c.timelineStart)
            pts.add(c.timelineEnd)
          }
        const sorted = [...pts].sort((a, b) => a - b)
        const t = st.playhead
        const to = dir > 0 ? sorted.find((p) => p > t + 1e-3) : [...sorted].reverse().find((p) => p < t - 1e-3)
        if (to != null) get().setPlayhead(to)
      },

      updateTextClip: (clipId, recipe) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && loc.clip.kind === 'text') recipe(loc.clip)
        })
      },

      addTrack: (type) => {
        commit((s) => {
          insertTrack(s.project, type)
        })
      },

      newProject: () => {
        commit((s) => {
          // Wipe the timeline back to one empty video + audio track, but keep the
          // imported sources so the media library is preserved. Undoable.
          // NEW identity (id/name/postMeta) so it becomes a DISTINCT cloud project —
          // otherwise the next Save would overwrite the one we just had open.
          s.project.id = genId('proj')
          s.project.name = 'Senza titolo'
          s.project.postMeta = undefined
          s.project.timeline = { tracks: [createTrack('video', 'Video 1'), createTrack('audio', 'Audio 1')] }
          s.selectedClipId = null
          s.transformEdit = false
          s.reframeEdit = false
          s.maskEdit = false
        })
        set((s) => void (s.playhead = 0))
      },

      saveProject: async () => {
        // Apri il dialogo che chiede il NOME (il salvataggio vero è in confirmCloudSave).
        set((s) => void (s.cloudModal = 'save'))
      },

      confirmCloudSave: async (name, scheduledDate) => {
        const finalName = (name || '').trim() || 'Senza titolo'
        const date = scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) ? scheduledDate : null
        // Ogni "Salva" è una VOCE NUOVA: id fresco → non sovrascrive mai un altro progetto.
        set((s) => {
          s.project.id = genId('proj')
          s.project.name = finalName
          if (date) s.project.scheduledDate = date
          else delete s.project.scheduledDate
        })
        try {
          const r = await window.api.cloudSave(JSON.stringify(get().project))
          if (r.needPassword) {
            set((s) => {
              s.cloudModal = 'login'
              s.pendingCloudSave = true
            })
            return
          }
          if (!r.ok) {
            get().setCloudToast('Salvataggio fallito: ' + (r.error || 'errore'))
            return
          }
          // Allinea l'id locale a quello deciso dal server (per nome) → niente duplicati.
          if (r.id) set((s) => void (s.project.id = r.id as string))
          set((s) => void (s.cloudModal = null))
          get().setCloudToast('Salvato sul cloud ✓')
        } catch (e) {
          get().setCloudToast('Salvataggio fallito')
          console.warn('Salvataggio cloud fallito', e)
        }
      },

      openProject: async () => {
        get().openCloud('choose')
      },

      openLocalProject: async () => {
        try {
          const res = await window.api.openProjectFile()
          if (!res) return
          const parsed = migrateProject(JSON.parse(res.json))
          for (const so of parsed.sources) {
            so.proxyPath = null
            so.thumbnailPath = null
            so.timelineThumbsPath = null
            so.timelineThumbCols = null
          }
          set((s) => {
            s.project = parsed
            s.past = []
            s.future = []
            s.selectedClipId = null
            s.playhead = 0
            s.isPlaying = false
            s.cloudModal = null
          })
          kickMedia(get().project.sources)
        } catch (e) {
          get().setCloudToast('Apertura file locale fallita')
          console.warn('Apertura locale fallita', e)
        }
      },

      loadCloudProject: async (id) => {
        try {
          const res = await window.api.cloudGet(id)
          if (!res.ok || !res.json) {
            get().setCloudToast('Apertura fallita: ' + (res.error || 'errore'))
            return
          }
          const parsed = migrateProject(JSON.parse(res.json))
          // Temp-file paths from the saving machine are stale; clear & rebuild them.
          for (const so of parsed.sources) {
            so.proxyPath = null
            so.thumbnailPath = null
            so.timelineThumbsPath = null
            so.timelineThumbCols = null
          }
          set((s) => {
            s.project = parsed
            s.past = []
            s.future = []
            s.selectedClipId = null
            s.playhead = 0
            s.isPlaying = false
            s.cloudModal = null
          })
          kickMedia(get().project.sources)
        } catch (e) {
          get().setCloudToast('Apertura fallita')
          console.warn('Apertura progetto cloud fallita', e)
        }
      },

      openCloud: (mode) => set((s) => void (s.cloudModal = mode)),
      closeCloud: () => set((s) => void (s.cloudModal = null)),
      afterCloudLogin: async () => {
        const pending = get().pendingCloudSave
        set((s) => void (s.pendingCloudSave = false))
        if (pending) {
          // Riprendi il salvataggio con il nome già scelto prima del login.
          await get().confirmCloudSave(get().project.name)
        } else {
          set((s) => void (s.cloudModal = 'list'))
        }
      },
      setCloudToast: (msg) => {
        set((s) => void (s.cloudToast = msg))
        if (msg) setTimeout(() => set((s) => void (s.cloudToast = s.cloudToast === msg ? null : s.cloudToast)), 3000)
      },

      removeTrack: (trackId) => {
        commit((s) => {
          s.project.timeline.tracks = s.project.timeline.tracks.filter((t) => t.id !== trackId)
          if (s.project.timeline.tracks.length === 0) s.project.timeline.tracks.push(createTrack('video', 'Video 1'))
          const stillThere = s.selectedClipId ? locateClip(s.project, s.selectedClipId) : null
          if (!stillThere) s.selectedClipId = null
        })
      },

      toggleTrackMuted: (trackId) => {
        commit((s) => {
          const t = s.project.timeline.tracks.find((x) => x.id === trackId)
          if (t) t.muted = !t.muted
        })
      },

      moveTrack: (trackId, dir) => {
        commit((s) => {
          const ts = s.project.timeline.tracks
          const i = ts.findIndex((t) => t.id === trackId)
          if (i < 0) return
          const j = dir === 'up' ? i - 1 : i + 1
          if (j < 0 || j >= ts.length) return
          const [moved] = ts.splice(i, 1)
          ts.splice(j, 0, moved)
        })
      },

      setTrackScale: (scale) => set((s) => void (s.trackScale = Math.max(0.55, Math.min(1.8, scale)))),

      toggleTransformEdit: () =>
        set((s) => {
          s.transformEdit = !s.transformEdit
          if (!s.transformEdit) s.reframeEdit = false // leaving move/resize also leaves reframe
        }),

      setReframeEdit: (on) =>
        set((s) => {
          s.reframeEdit = on
          if (!on) return
          s.transformEdit = true // the reframe lives inside the move/resize mode
          const loc = s.selectedClipId ? locateClip(s.project, s.selectedClipId) : null
          if (!loc) return
          const mc = loc.clip
          if (!isMediaClip(mc)) return
          const src = s.project.sources.find((x) => x.id === mc.sourceId)
          const cr = mc.crop
          // Seed the crop with the centred rect that matches the current cover-fit, so the
          // reframe frame starts exactly on what's already shown (then pan/zoom from there).
          if (src && src.width > 0 && src.height > 0 && cr.w > 0.999 && cr.h > 0.999) {
            const ca = s.project.canvas.width / s.project.canvas.height
            const sa = src.width / src.height
            if (sa > ca) {
              cr.w = ca / sa
              cr.h = 1
              cr.x = (1 - cr.w) / 2
              cr.y = 0
            } else {
              cr.h = sa / ca
              cr.w = 1
              cr.x = 0
              cr.y = (1 - cr.h) / 2
            }
          }
        }),

      toggleMaskEdit: () => set((s) => void (s.maskEdit = !s.maskEdit)),

      makeTwoPersonStack: (clipId) => {
        const cur = locateClip(get().project, clipId)
        if (!cur || !isMediaClip(cur.clip)) return
        const orig = structuredClone(cur.clip)
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          loc.clip.crop = { x: 0, y: 0, w: 0.5, h: 1 }
          loc.clip.transform = { ...loc.clip.transform, x: 0, y: 0, w: 1, h: 0.5, fit: 'cover' }

          // Il riquadro di sotto va su una sovrapposizione LIBERA in quel tratto (mai sulla
          // principale, mai sopra un'altra clip): di solito è sempre la stessa traccia.
          let overlay = s.project.timeline.tracks.find(
            (t) =>
              t.type === 'video' &&
              t.id !== loc.track.id &&
              !t.main &&
              !t.clips.some((c) => c.timelineStart < orig.timelineEnd - 0.0015 && c.timelineEnd > orig.timelineStart + 0.0015)
          )
          if (!overlay) overlay = insertTrack(s.project, 'video')

          const bottom: MediaClip = {
            ...orig,
            id: genId('clp'),
            trackId: overlay.id,
            crop: { x: 0.5, y: 0, w: 0.5, h: 1 },
            transform: { ...orig.transform, x: 0, y: 0.5, w: 1, h: 0.5, fit: 'cover' }
          }
          overlay.clips.push(bottom)
          s.selectedClipId = bottom.id
        })
      },

      makeBlurRegion: (clipId) => {
        const cur = locateClip(get().project, clipId)
        if (!cur || !isMediaClip(cur.clip)) return
        const orig = structuredClone(cur.clip)
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          // La sfocatura va su una traccia DAVANTI alla clip (indice più basso): ne riuso una
          // libera in quel tratto, e ne creo una nuova solo se sono tutte occupate. Prima
          // ne creava sempre una nuova, e i piani si spargevano su tante tracce.
          const free = (t: Track): boolean =>
            t.type === 'video' &&
            !t.main &&
            !t.clips.some((c) => c.timelineStart < orig.timelineEnd - 0.0015 && c.timelineEnd > orig.timelineStart + 0.0015)
          let overlay = s.project.timeline.tracks.slice(0, loc.trackIndex).reverse().find(free)
          if (!overlay) {
            overlay = createTrack('video')
            s.project.timeline.tracks.splice(loc.trackIndex, 0, overlay)
          }
          const dup: MediaClip = {
            ...orig,
            id: genId('clp'),
            trackId: overlay.id,
            effects: [...orig.effects, { id: genId('fx'), type: 'gblur', enabled: true, params: { sigma: 18 } }],
            mask: { shape: 'ellipse', x: 0.35, y: 0.35, w: 0.3, h: 0.3, feather: 0.3, invert: false }
          }
          overlay.clips.push(dup)
          s.selectedClipId = dup.id
        })
      },

      beginFaceSelect: async (clipId) => {
        const proj = get().project
        const loc = locateClip(proj, clipId)
        if (!loc || !isMediaClip(loc.clip)) return
        const clip = loc.clip
        const src = proj.sources.find((x) => x.id === clip.sourceId)
        if (!src || !src.hasVideo) return
        const srcT = clip.sourceIn + (get().playhead - clip.timelineStart) * (clip.speed || 1)
        const url = mediaUrl(src.proxyPath ?? src.path)
        let faces: NormFace[] = []
        try {
          faces = await detectFacesAt(url, Math.max(clip.sourceIn, Math.min(clip.sourceOut, srcT)))
        } catch {
          /* none */
        }
        if (faces.length <= 1) {
          // Nothing to choose — just track the (only/largest) face directly.
          void get().trackFaceBlur(clipId, faces[0] ? { cx: faces[0].cx, cy: faces[0].cy } : undefined)
          return
        }
        set((s) => void (s.faceSelect = { clipId, faces }))
      },

      pickFace: (index) => {
        const fs = get().faceSelect
        if (!fs) return
        const f = fs.faces[index]
        set((s) => void (s.faceSelect = null))
        if (f) void get().trackFaceBlur(fs.clipId, { cx: f.cx, cy: f.cy })
      },

      cancelFaceSelect: () => set((s) => void (s.faceSelect = null)),

      trackFaceBlur: async (clipId, seed) => {
        const proj = get().project
        const loc = locateClip(proj, clipId)
        if (!loc || !isMediaClip(loc.clip)) return
        const clip = loc.clip
        const src = proj.sources.find((x) => x.id === clip.sourceId)
        if (!src || !src.hasVideo) return
        const W = proj.canvas.width
        const H = proj.canvas.height
        const url = mediaUrl(src.proxyPath ?? src.path)
        const dur = Math.max(0.5, clip.sourceOut - clip.sourceIn)
        const n = Math.max(6, Math.min(40, Math.round(dur)))
        const times = Array.from({ length: n }, (_, i) => clip.sourceIn + ((i + 0.5) * dur) / n)
        set((s) => void (s.faceTracking = { done: 0, total: n }))
        let track: Awaited<ReturnType<typeof buildFaceTrack>>
        try {
          track = await buildFaceTrack(
            url,
            times,
            (done, total) => set((s) => void (s.faceTracking = { done, total })),
            seed
          )
        } catch {
          set((s) => void (s.faceTracking = null))
          return
        }
        set((s) => void (s.faceTracking = null))
        if (!track.length) return // no face found

        // Map source-normalized face boxes through the clip's crop+transform to a
        // canvas-normalized ellipse (enlarged to cover the whole face).
        const layout = resolveClipLayout(clip.crop, clip.transform, src.width, src.height, W, H)
        const sr = layout.sourceRect
        const cr = layout.contentRect
        const ENLARGE = 1.7
        const maskKeyframes = track.map((p) => {
          const cxPx = cr.x + ((p.cx * src.width - sr.x) / sr.w) * cr.w
          const cyPx = cr.y + ((p.cy * src.height - sr.y) / sr.h) * cr.h
          const wn = Math.min(1.2, ((p.w * src.width) / sr.w) * (cr.w / W) * ENLARGE)
          const hn = Math.min(1.2, ((p.h * src.height) / sr.h) * (cr.h / H) * ENLARGE)
          return {
            t: (p.t - clip.sourceIn) / clip.speed,
            mask: {
              shape: 'ellipse' as const,
              x: cxPx / W - wn / 2,
              y: cyPx / H - hn / 2,
              w: wn,
              h: hn,
              feather: 0.4,
              invert: false
            }
          }
        })

        const orig = structuredClone(clip)
        commit((s) => {
          const l = locateClip(s.project, clipId)
          if (!l || !isMediaClip(l.clip)) return
          // Blur overlay on a NEW track ABOVE the source (lower index = in front).
          const overlay = createTrack('video')
          s.project.timeline.tracks.splice(l.trackIndex, 0, overlay)
          const dup: MediaClip = {
            ...orig,
            id: genId('clp'),
            trackId: overlay.id,
            effects: [
              ...orig.effects.filter((e) => e.type !== 'gblur'),
              { id: genId('fx'), type: 'gblur', enabled: true, params: { sigma: 22 } }
            ],
            mask: { ...maskKeyframes[0].mask },
            maskKeyframes,
            keyframes: undefined
          }
          overlay.clips.push(dup)
          s.selectedClipId = dup.id
        })
      },

      setMask: (clipId, patch) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) Object.assign(loc.clip.mask, patch)
        })
      },

      addTextClip: (text, stylePatch) => {
        commit((s) => {
          let track = s.project.timeline.tracks.find((t) => t.type === 'text')
          if (!track) track = insertTrack(s.project, 'text')
          // Canva-style: text spans the whole track by default (playhead → end), so
          // you trim/split+delete to make it stop, rather than stretch a tiny clip.
          const start = get().playhead
          const end = Math.max(timelineDuration(s.project.timeline), start + 5)
          const clip = createTextClip({ trackId: track.id, text, timelineStart: start, durationSec: end - start })
          if (stylePatch) Object.assign(clip.style, stylePatch)
          track.clips.push(clip)
          s.selectedClipId = clip.id
          s.selectedClipIds = [clip.id] // so ⌫ deletes it straight away (delete uses selectedClipIds)
        })
      },

      addSubtitles: (segments) => {
        if (!segments.length) return
        commit((s) => {
          let track = s.project.timeline.tracks.find((t) => t.type === 'text')
          if (!track) track = insertTrack(s.project, 'text')
          for (const seg of segments) {
            const clip = createTextClip({
              trackId: track.id,
              text: seg.text,
              timelineStart: Math.max(0, seg.start),
              durationSec: Math.max(0.2, seg.end - seg.start)
            })
            // Subtitle look: bottom-centred, medium, with a readable shadow.
            Object.assign(clip.style, { fontSizeFrac: 0.05, posY: 0.88, effect: 'shadow', bold: true })
            track.clips.push(clip)
          }
          track.clips.sort((a, b) => a.timelineStart - b.timelineStart)
        })
      },

      importSubtitles: async () => {
        try {
          const res = await window.api.openSubtitleFile()
          if (!res) return
          const segments = parseSubtitles(res.text)
          if (segments.length) get().addSubtitles(segments)
        } catch (e) {
          console.warn('Import sottotitoli fallito', e)
        }
      },

      addEffect: (clipId, type, params) => {
        commit((s) => {
          const ids = bulkTargetIds(s.selectedClipIds, clipId)
          const fanout = ids.length > 1
          for (const id of ids) {
            const loc = locateClip(s.project, id)
            if (!loc || !isMediaClip(loc.clip)) continue
            // When fanning out a bare toggle-add across a selection, don't duplicate an
            // effect a clip already has. Single-clip and preset (params) adds always add,
            // so single-selection behaviour is unchanged.
            if (fanout && !params && loc.clip.effects.some((e: Effect) => e.type === type)) continue
            loc.clip.effects.push({
              id: genId('fx'),
              type,
              enabled: true,
              params: { ...defaultEffectParams(type), ...params }
            })
          }
        })
      },

      removeEffect: (clipId, effectId) => {
        commit((s) => {
          const primary = locateClip(s.project, clipId)
          if (!primary || !isMediaClip(primary.clip)) return
          const target = primary.clip.effects.find((e: Effect) => e.id === effectId)
          if (!target) return
          // Position of this effect among the primary clip's same-type effects, so the
          // CORRESPONDING one is removed from every selected clip (not just any of that type).
          const idx = primary.clip.effects.filter((e: Effect) => e.type === target.type).indexOf(target)
          for (const id of bulkTargetIds(s.selectedClipIds, clipId)) {
            const loc = locateClip(s.project, id)
            if (!loc || !isMediaClip(loc.clip)) continue
            const sameType = loc.clip.effects.filter((e: Effect) => e.type === target.type)
            const victim = id === clipId ? target : (sameType[idx] ?? sameType[sameType.length - 1])
            if (victim) loc.clip.effects = loc.clip.effects.filter((e: Effect) => e.id !== victim.id)
          }
        })
      },

      updateEffect: (clipId, effectId, params) => {
        commit((s) => {
          const primary = locateClip(s.project, clipId)
          if (!primary || !isMediaClip(primary.clip)) return
          const target = primary.clip.effects.find((e: Effect) => e.id === effectId)
          if (!target) return
          Object.assign(target.params, params)
          const ids = bulkTargetIds(s.selectedClipIds, clipId)
          if (ids.length <= 1) return
          // Propagate the same tweak to the corresponding (same type + position) effect
          // on every other selected clip, so editing is shared across the selection.
          const idx = primary.clip.effects.filter((e: Effect) => e.type === target.type).indexOf(target)
          for (const id of ids) {
            if (id === clipId) continue
            const loc = locateClip(s.project, id)
            if (!loc || !isMediaClip(loc.clip)) continue
            const sameType = loc.clip.effects.filter((e: Effect) => e.type === target.type)
            const twin = sameType[idx] ?? sameType[sameType.length - 1]
            if (twin) Object.assign(twin.params, params)
          }
        })
      },

      setFade: (clipId, edge, sec) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            if (edge === 'in') loc.clip.fadeInSec = Math.max(0, sec)
            else loc.clip.fadeOutSec = Math.max(0, sec)
          }
        })
      },

      applyTransition: (clipId, durationSec, preset = 'fade') => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          const a = loc.clip
          // The next clip on this track. The cut between them stays exactly put — the
          // transition straddles the cut (half on each side), it does NOT overlap clips.
          const b = loc.track.clips
            .filter((c) => c.id !== a.id && c.timelineStart > a.timelineStart + 0.01)
            .sort((x, y) => x.timelineStart - y.timelineStart)[0]
          if (!b) return
          const aDur = a.timelineEnd - a.timelineStart
          const bDur = b.timelineEnd - b.timelineStart
          // D/2 is taken from each clip, so cap D at the shorter clip's length.
          const d = Math.max(0.1, Math.min(durationSec, aDur, bDur))
          a.transitionOut = { type: 'xfade', preset, durationSec: d }
        })
      },

      removeTransition: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) loc.clip.transitionOut = null
        })
      },

      setSpeed: (clipId, speed) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            const c = loc.clip
            const v = Math.max(0.1, Math.min(10, speed))
            const srcDur = Math.max(0.05, c.sourceOut - c.sourceIn)
            c.speed = v
            c.timelineEnd = c.timelineStart + srcDur / v
          }
        })
      },

      setSpeedRamp: (clipId, preset) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) {
            // Normalised to avg 1 → keeps the clip's source coverage and duration; the ramp
            // just redistributes speed within (slow-mo wave, ease-in/out).
            loc.clip.speedRamp = preset ? normalizeRamp(SPEED_RAMP_PRESETS[preset]) : null
          }
        })
      },

      toggleReverse: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) loc.clip.reverse = !loc.clip.reverse
        })
      },

      extractAudio: (clipId) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          const c = loc.clip
          const src = s.project.sources.find((x) => x.id === c.sourceId)
          if (!src || !src.hasAudio || c.mutedAudio) return
          let atrack = s.project.timeline.tracks.find((t) => t.type === 'audio')
          if (!atrack) atrack = insertTrack(s.project, 'audio')
          const ac = createMediaClip({
            trackId: atrack.id,
            sourceId: c.sourceId,
            sourceIn: c.sourceIn,
            sourceOut: c.sourceOut,
            timelineStart: c.timelineStart
          })
          ac.timelineEnd = c.timelineEnd
          ac.volume = c.volume
          ac.speed = c.speed
          ac.reverse = c.reverse
          atrack.clips.push(ac)
          atrack.clips.sort((a, b) => a.timelineStart - b.timelineStart)
          c.mutedAudio = true
          s.selectedClipId = ac.id
        })
      },

      setChroma: (clipId, patch) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (!loc || !isMediaClip(loc.clip)) return
          if (patch === null) {
            delete loc.clip.chroma
            return
          }
          const cur = loc.clip.chroma ?? { keyColor: '#00ff00', similarity: 0.3, blend: 0.1 }
          loc.clip.chroma = { ...cur, ...patch }
        })
      },

      setLut: (clipId, path) => {
        commit((s) => {
          for (const id of bulkTargetIds(s.selectedClipIds, clipId)) {
            const loc = locateClip(s.project, id)
            if (!loc || !isMediaClip(loc.clip)) continue
            if (path) loc.clip.lut = path
            else delete loc.clip.lut
          }
        })
      },

      setLook: (clipId, id, intensity) => {
        commit((s) => {
          for (const cid of bulkTargetIds(s.selectedClipIds, clipId)) {
            const loc = locateClip(s.project, cid)
            if (!loc || !isMediaClip(loc.clip)) continue
            if (!id || id === 'none') delete loc.clip.look
            else loc.clip.look = { id, intensity: intensity ?? loc.clip.look?.intensity ?? 1 }
          }
        })
      },

      applyReelTemplate: (id) => {
        const tpl = REEL_TEMPLATES.find((t) => t.id === id)
        if (!tpl) return
        commit((s) => {
          for (const track of s.project.timeline.tracks) {
            if (track.type !== 'video') continue
            const clips = [...track.clips].sort((a, b) => a.timelineStart - b.timelineStart)
            clips.forEach((c, i) => {
              if (!isMediaClip(c)) return
              if (tpl.look) c.look = { id: tpl.look, intensity: 1 }
              else delete c.look
              const isLast = i === clips.length - 1
              c.transitionOut =
                !isLast && tpl.transition
                  ? { type: 'xfade', preset: tpl.transition, durationSec: tpl.transDur }
                  : null
            })
          }
        })
      },

      importLut: async (clipId) => {
        try {
          const path = await window.api.openLutFile()
          if (path) get().setLut(clipId, path)
        } catch (e) {
          console.warn('Import LUT fallito', e)
        }
      },

      toggleClipAudioFlag: (clipId, flag) => {
        commit((s) => {
          const loc = locateClip(s.project, clipId)
          if (loc && isMediaClip(loc.clip)) loc.clip[flag] = !loc.clip[flag]
        })
      },

      detectBeats: (clipId) => {
        const loc = locateClip(get().project, clipId)
        if (!loc || !isMediaClip(loc.clip)) return
        const c = loc.clip
        const src = get().project.sources.find((x) => x.id === c.sourceId)
        if (!src || !src.peaks || !src.peaks.length || src.durationSec <= 0) return
        const peaks = src.peaks
        const perSec = peaks.length / src.durationSec
        // Energy-onset heuristic: local maxima well above a moving average, spaced out.
        const win = Math.max(4, Math.round(perSec * 0.4))
        const minGap = Math.max(1, Math.round(perSec * 0.3))
        const beats: number[] = []
        let last = -minGap
        for (let i = 1; i < peaks.length - 1; i++) {
          let sum = 0
          let n = 0
          for (let j = Math.max(0, i - win); j < Math.min(peaks.length, i + win); j++) {
            sum += peaks[j]
            n++
          }
          const avg = sum / Math.max(1, n)
          if (peaks[i] > avg * 1.5 && peaks[i] >= peaks[i - 1] && peaks[i] > peaks[i + 1] && i - last >= minGap) {
            const srcT = i / perSec
            if (srcT >= c.sourceIn && srcT <= c.sourceOut) {
              beats.push(c.timelineStart + (srcT - c.sourceIn) / (c.speed || 1))
              last = i
            }
          }
        }
        if (!beats.length) return
        commit((s) => {
          // Idempotent: drop any previous auto beats first, so re-running replaces
          // rather than piling up duplicates.
          s.project.markers = s.project.markers.filter((m) => m.kind !== 'beat')
          for (const t of beats) s.project.markers.push({ id: genId('mk'), t, label: '', color: '#5cf3da', kind: 'beat' })
        })
      },

      clearBeats: () => {
        commit((s) => void (s.project.markers = s.project.markers.filter((m) => m.kind !== 'beat')))
      },

      setPlayhead: (t) => set((s) => void (s.playhead = Math.max(0, t))),
      togglePlay: () => set((s) => void ((s.isPlaying = !s.isPlaying), (s.playbackRate = 1))),
      setPlaying: (p) => set((s) => void ((s.isPlaying = p), p || (s.playbackRate = 1))),
      shuttle: (dir) =>
        set((s) => {
          if (dir === 'stop') {
            s.isPlaying = false
            s.playbackRate = 1
            return
          }
          if (dir === 'fwd') {
            s.playbackRate = s.isPlaying && s.playbackRate >= 1 ? Math.min(4, s.playbackRate * 2) : 1
          } else {
            s.playbackRate = s.isPlaying && s.playbackRate <= -1 ? Math.max(-4, s.playbackRate * 2) : -1
          }
          s.isPlaying = true
        }),
      toggleBladeMode: () => set((s) => void (s.bladeMode = !s.bladeMode)),
      toggleShortcuts: (open) => set((s) => void (s.showShortcuts = open ?? !s.showShortcuts)),
      // Min 0.02 px/s lets a 10-hour timeline fit on screen (36000s × 0.02 ≈ 720px).
      setZoom: (px) => set((s) => void (s.pxPerSec = Math.max(0.02, Math.min(2000, px)))),

      setAspect: (a) => {
        commit((s) => {
          const { width, height } = ASPECT_PRESETS[a]
          s.project.canvas.width = width
          s.project.canvas.height = height
        })
      },

      setPostMeta: (patch) => {
        commit((s) => {
          s.project.postMeta = { ...(s.project.postMeta ?? {}), ...patch }
        })
      },

      resetSocialCopy: () => {
        commit((s) => {
          s.project.postMeta = undefined
        })
      },

      setTier: (t) => set((s) => void (s.tier = t)),

      canUndo: () => get().past.length > 0,
      canRedo: () => get().future.length > 0,

      undo: () => {
        const cur = structuredClone(get().project)
        set((s) => {
          const prev = s.past.pop()
          if (!prev) return
          s.future.push(cur)
          s.project = prev
        })
      },

      redo: () => {
        const cur = structuredClone(get().project)
        set((s) => {
          const next = s.future.pop()
          if (!next) return
          s.past.push(cur)
          s.project = next
        })
      },

      startExport: async (settings = {}) => {
        const project = get().project
        if (timelineDuration(project.timeline) <= 0) {
          set((s) => void (s.lastExport = { error: 'La timeline è vuota.' }))
          return
        }
        const scale = settings.outputScale ?? 1
        // Bitrate scales with pixel count (resolution) and the quality preset.
        const baseMbit = scale >= 2 ? 40 : scale >= 1.3 ? 20 : scale <= 0.7 ? 6 : 12
        const qMul = settings.quality === 'high' ? 1.6 : settings.quality === 'low' ? 0.6 : 1
        const videoBitrate = `${Math.max(2, Math.round(baseMbit * qMul))}M`
        set((s) => void (s.lastExport = null))
        // The overlay appears only once the first progress event arrives, i.e.
        // after the save dialog is confirmed and ffmpeg actually starts.
        const off = window.api.onExportProgress((p) => {
          set((s) => void (s.exporting = { percent: p.percent, speed: p.speed }))
        })
        try {
          const result = await window.api.startExport(project, {
            useVideoToolbox: true,
            outputScale: scale,
            fps: settings.fps,
            quality: settings.quality,
            format: settings.format,
            videoBitrate
          })
          set((s) => {
            s.exporting = null
            s.lastExport = result.canceled ? null : result
          })
          // Auto: carica il video finito sul cloud → scaricabile dal telefono/PC.
          if (result.ok && !result.canceled && result.outPath) {
            get().setCloudToast('Carico il video sul cloud…')
            const r = await window.api.cloudPublishVideo(JSON.stringify(get().project), result.outPath, settings.format || 'mp4')
            if (r.id) set((s) => void (s.project.id = r.id as string))
            if (r.ok) get().setCloudToast('Video sul cloud ✓ — scaricabile dal telefono')
            else if (r.error === 'no-password') get().setCloudToast('Collega il cloud (Salva ☁) per scaricarlo dal telefono')
            else get().setCloudToast('Upload video non riuscito: ' + (r.error || ''))
          }
        } catch (e) {
          set((s) => {
            s.exporting = null
            s.lastExport = { error: String(e) }
          })
        } finally {
          off()
        }
      },

      cancelExport: () => {
        void window.api.cancelExport()
        set((s) => void (s.exporting = null))
      },

      startHifiExport: async (settings = {}) => {
        const project = get().project
        const dur = timelineDuration(project.timeline)
        if (dur <= 0) {
          set((s) => void (s.lastExport = { error: 'La timeline è vuota.' }))
          return
        }
        const scale = settings.outputScale ?? 1
        const fps = settings.fps && settings.fps > 0 ? settings.fps : project.canvas.fps
        // Hi-fi renders every frame: warn before a very long (slow) job.
        const frames = Math.ceil(dur * fps)
        if (frames > 1800) {
          const mins = Math.ceil(dur / 60)
          if (
            !confirm(
              `Alta fedeltà: renderizzerà ${frames} fotogrammi (~${mins} min di timeline) uno per uno, può richiedere molto tempo. Continuare?`
            )
          )
            return
        }
        const format = settings.format === 'mov' ? 'mov' : 'mp4'
        const baseMbit = scale >= 2 ? 40 : scale >= 1.3 ? 20 : scale <= 0.7 ? 6 : 12
        const qMul = settings.quality === 'high' ? 1.6 : settings.quality === 'low' ? 0.6 : 1
        const videoBitrate = `${Math.max(2, Math.round(baseMbit * qMul))}M`
        const begin = await window.api.hifiBegin(format, project.name)
        if (!begin) return // cancelled in the save dialog
        set((s) => {
          s.lastExport = null
          s.exporting = { percent: 0, speed: 'rendering' }
        })
        try {
          await compositor.exportFrames(scale, fps, async (dataUrl, index, total) => {
            await window.api.hifiFrame(begin.id, index, dataUrl)
            set((s) => void (s.exporting = { percent: ((index + 1) / total) * 99, speed: 'rendering' }))
          })
          set((s) => void (s.exporting = { percent: 99, speed: 'encoding' }))
          const result = await window.api.hifiFinish(
            begin.id,
            project,
            { useVideoToolbox: true, videoBitrate, fps },
            fps,
            begin.outPath
          )
          set((s) => {
            s.exporting = null
            s.lastExport = result
          })
        } catch (e) {
          await window.api.hifiCancel(begin.id)
          set((s) => {
            s.exporting = null
            s.lastExport = { error: String(e) }
          })
        }
      },

      dismissExport: () => set((s) => void (s.lastExport = null))
    }
  })
)

// Autosave the project (debounced) so reloads/restarts don't lose work.
// Only fires when the project reference actually changes (not on playhead/
// selection/zoom updates), thanks to immer's structural sharing.
let persistTimer: ReturnType<typeof setTimeout> | null = null
let lastPersisted: Project | null = null
useEditor.subscribe((state) => {
  if (state.project === lastPersisted) return
  lastPersisted = state.project
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify(useEditor.getState().project))
    } catch (e) {
      console.warn('Could not persist project', e)
    }
  }, 400)
})
