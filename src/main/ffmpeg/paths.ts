import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import { app } from 'electron'
import { existsSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'

/**
 * In a packaged app the static binaries are extracted out of app.asar into
 * app.asar.unpacked (configured via electron-builder asarUnpack later).
 */
function unpacked(p: string): string {
  return p.replace('app.asar', 'app.asar.unpacked')
}

// `app` is undefined outside Electron (e.g. unit tests); fall back to the raw path.
const isPackaged = (): boolean => {
  try {
    return !!app?.isPackaged
  } catch {
    return false
  }
}

export function getFfmpegPath(): string {
  const p = ffmpegStatic as unknown as string | null
  if (!p) throw new Error('Binario ffmpeg (ffmpeg-static) non trovato')
  return isPackaged() ? unpacked(p) : p
}

export function getFfprobePath(): string {
  // ffprobe-static 3.x distribuisce un binario Intel anche nella cartella arm64 (senza
  // Rosetta non parte): sui Mac Apple Silicon si usa quello nativo di @ffprobe-installer.
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const native = darwinArm64Ffprobe()
    if (native) return native
    if (existsSync('/opt/homebrew/bin/ffprobe')) return '/opt/homebrew/bin/ffprobe'
  }
  const p = ffprobeStatic.path
  if (!p) throw new Error('Binario ffprobe (ffprobe-static) non trovato')
  return isPackaged() ? unpacked(p) : p
}

function darwinArm64Ffprobe(): string | null {
  try {
    const req = createRequire(__filename)
    const p = join(dirname(req.resolve('@ffprobe-installer/darwin-arm64/package.json')), 'ffprobe')
    return existsSync(p) ? p : null
  } catch {
    return null
  }
}
