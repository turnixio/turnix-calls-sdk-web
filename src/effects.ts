/**
 * Background effects for the camera: blur, or a picture behind you.
 *
 *   import { backgroundBlur } from 'turnix-calls-sdk/effects'
 *   await media.setVideoEffect(backgroundBlur())          // LocalMedia
 *   await media.setVideoEffect(backgroundBlur('strong'))
 *   await media.setVideoEffect(backgroundImage('/office.jpg'))
 *   await media.setVideoEffect(null)                       // plain camera again
 *
 * Optional and loaded on demand: nothing is downloaded until an effect starts.
 * Then the person is found in every frame with MediaPipe's selfie segmentation
 * (Google, Apache-2.0): about 5 MB from jsDelivr and Google's model storage the
 * first time, cached by the browser after that. Self-host the files with the
 * `mediapipeUrl` and `modelUrl` options. Everything runs in the browser; no
 * picture leaves it except the call itself.
 */
import type { VideoEffect } from './media.ts'

export const MEDIAPIPE_VERSION = '1.3.0'
export const DEFAULT_MEDIAPIPE_URL = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`
export const DEFAULT_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite'

export interface BackgroundEffectOptions {
  /** Folder with `vision_bundle.mjs` and `wasm/` of @mediapipe/tasks-vision. */
  mediapipeUrl?: string
  /** Segmentation model (.tflite). */
  modelUrl?: string
  /** Frames per second of the processed video. Default 24. */
  frameRate?: number
}

/** True where the browser can run the effects (canvas capture and WebAssembly). */
export function backgroundEffectsSupported(): boolean {
  return typeof document !== 'undefined'
    && typeof WebAssembly === 'object'
    && typeof HTMLCanvasElement !== 'undefined'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function'
}

/** Blurs everything behind you. `'light'` (default), `'strong'`, or a radius in pixels. */
export function backgroundBlur(strength: 'light' | 'strong' | number = 'light', options: BackgroundEffectOptions = {}): BackgroundEffect {
  const radius = strength === 'light' ? 8 : strength === 'strong' ? 18 : Math.max(1, strength)
  return new BackgroundEffect({ kind: 'blur', radius }, options)
}

/** Puts a picture behind you (URL; it must allow cross-origin use if it is on another host). */
export function backgroundImage(url: string, options: BackgroundEffectOptions = {}): BackgroundEffect {
  return new BackgroundEffect({ kind: 'image', url }, options)
}

/** Downloads the segmentation engine ahead of time (e.g. when the settings open). */
export function preloadBackgroundEffects(options: BackgroundEffectOptions = {}): Promise<void> {
  return loadSegmenter(options.mediapipeUrl ?? DEFAULT_MEDIAPIPE_URL, options.modelUrl ?? DEFAULT_MODEL_URL).then(() => {})
}

// ---- MediaPipe (loaded at runtime, not bundled) ------------------------------------

interface Mask { width: number, height: number, getAsFloat32Array(): Float32Array }
interface Segmenter {
  segmentForVideo(frame: HTMLVideoElement, timestamp: number, callback: (result: { confidenceMasks?: Mask[] }) => void): void
}

const segmenters = new Map<string, Promise<Segmenter>>()

function loadSegmenter(base: string, model: string): Promise<Segmenter> {
  const key = `${base}|${model}`
  let promise = segmenters.get(key)
  if (!promise) {
    promise = (async () => {
      const url = `${base.replace(/\/$/, '')}/vision_bundle.mjs`
      // Runtime URL: bundlers must leave it alone.
      const vision = await import(/* @vite-ignore */ /* webpackIgnore: true */ url) as {
        FilesetResolver: { forVisionTasks(path: string): Promise<unknown> }
        ImageSegmenter: { createFromOptions(fileset: unknown, options: unknown): Promise<Segmenter> }
      }
      const fileset = await vision.FilesetResolver.forVisionTasks(`${base.replace(/\/$/, '')}/wasm`)
      const create = (delegate: 'GPU' | 'CPU') => vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: model, delegate },
        runningMode: 'VIDEO',
        outputCategoryMask: false,
        outputConfidenceMasks: true
      })
      try {
        return await create('GPU')
      } catch {
        return await create('CPU')
      }
    })()
    promise.catch(() => segmenters.delete(key)) // allow a retry after a network error
    segmenters.set(key, promise)
  }
  return promise
}

// ---- the effect -----------------------------------------------------------------------

type Background = { kind: 'blur', radius: number } | { kind: 'image', url: string }

/** Timer that keeps running in background tabs (a worker), falling back to setInterval. */
function ticker(fps: number, fn: () => void): () => void {
  const ms = Math.round(1000 / fps)
  try {
    const src = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms})`], { type: 'text/javascript' }))
    const worker = new Worker(src)
    URL.revokeObjectURL(src)
    worker.onmessage = fn
    return () => worker.terminate()
  } catch {
    const timer = setInterval(fn, ms)
    return () => clearInterval(timer)
  }
}

export class BackgroundEffect implements VideoEffect {
  readonly name: string
  readonly background: Background
  #options: BackgroundEffectOptions
  #run: { stop: () => void } | null = null
  #image: Promise<HTMLImageElement> | null = null

  constructor(background: Background, options: BackgroundEffectOptions = {}) {
    this.background = background
    this.name = background.kind === 'blur' ? `blur-${background.radius}` : 'image'
    this.#options = options
  }

  async start(input: MediaStreamTrack): Promise<MediaStreamTrack> {
    this.stop()
    if (!backgroundEffectsSupported()) throw new Error('Background effects are not supported in this browser')
    const segmenter = await loadSegmenter(this.#options.mediapipeUrl ?? DEFAULT_MEDIAPIPE_URL, this.#options.modelUrl ?? DEFAULT_MODEL_URL)
    const image = this.background.kind === 'image' ? await this.#loadImage(this.background.url) : null

    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = new MediaStream([input])
    await video.play()

    const out = document.createElement('canvas')
    const ctx = out.getContext('2d')!
    const person = document.createElement('canvas')
    const pctx = person.getContext('2d')!
    const maskCanvas = document.createElement('canvas')
    const mctx = maskCanvas.getContext('2d')!
    const small = document.createElement('canvas')
    const sctx = small.getContext('2d')!
    let maskData: ImageData | null = null
    const filterWorks = 'filter' in ctx && (() => { ctx.filter = 'blur(1px)'; const ok = ctx.filter === 'blur(1px)'; ctx.filter = 'none'; return ok })()

    const fps = this.#options.frameRate ?? 24
    const track = out.captureStream(fps).getVideoTracks()[0]
    if (!track) throw new Error('Canvas capture is not available')
    track.contentHint = 'motion'

    let last = 0
    let hasMask = false
    let skipSegment = false
    const draw = () => {
      const w = video.videoWidth
      const h = video.videoHeight
      if (video.readyState < 2 || !w || !h || input.readyState !== 'live') return
      if (out.width !== w || out.height !== h) {
        out.width = person.width = w
        out.height = person.height = h
      }
      let ts = performance.now()
      if (ts <= last) ts = last + 1
      last = ts
      if (!skipSegment) try {
        segmenter.segmentForVideo(video, ts, (result) => {
          const masks = result.confidenceMasks
          const mask = masks?.[0]
          if (!mask) return
          const data = mask.getAsFloat32Array()
          // selfie_segmenter: one mask, 1 = person; multiclass models: class 0 = background
          const personIsOne = masks.length === 1
          if (maskCanvas.width !== mask.width || maskCanvas.height !== mask.height || !maskData) {
            maskCanvas.width = mask.width
            maskCanvas.height = mask.height
            maskData = mctx.createImageData(mask.width, mask.height)
          }
          const px = maskData.data
          for (let i = 0; i < data.length; i++) {
            const p = personIsOne ? data[i]! : 1 - data[i]!
            // soft edge between 0.35 and 0.75 confidence
            px[i * 4 + 3] = Math.max(0, Math.min(255, ((p - 0.35) / 0.4) * 255))
          }
          mctx.putImageData(maskData, 0, 0)
          hasMask = true
        })
      } catch {
        // a dropped frame; keep the last mask
      }

      // background
      ctx.globalCompositeOperation = 'source-over'
      if (image) {
        const s = Math.max(w / image.naturalWidth, h / image.naturalHeight)
        const iw = image.naturalWidth * s
        const ih = image.naturalHeight * s
        ctx.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih)
      } else {
        const radius = this.background.kind === 'blur' ? this.background.radius : 8
        if (filterWorks) {
          ctx.filter = `blur(${Math.round(radius * w / 640)}px)`
          ctx.drawImage(video, 0, 0, w, h)
          ctx.filter = 'none'
        } else {
          // Safari without canvas filters: shrink and enlarge again
          const f = Math.max(2, radius / 2)
          small.width = Math.max(1, Math.round(w / f))
          small.height = Math.max(1, Math.round(h / f))
          sctx.drawImage(video, 0, 0, small.width, small.height)
          ctx.imageSmoothingEnabled = true
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(small, 0, 0, w, h)
        }
      }
      if (!hasMask) return
      // the person, cut out with the mask, on top
      pctx.globalCompositeOperation = 'copy'
      pctx.drawImage(video, 0, 0, w, h)
      pctx.globalCompositeOperation = 'destination-in'
      pctx.imageSmoothingEnabled = true
      if (filterWorks) pctx.filter = 'blur(2px)'
      pctx.drawImage(maskCanvas, 0, 0, w, h)
      if (filterWorks) pctx.filter = 'none'
      ctx.drawImage(person, 0, 0)
    }

    // Slow machine: ticks queue up behind a long frame. Skip those instead of
    // running frame after frame (that would freeze the page).
    const interval = 1000 / fps
    let lastEnd = 0
    let segmentEvery = 1
    let n = 0
    const tick = () => {
      const start = performance.now()
      if (start - lastEnd < interval / 2) return
      n++
      skipSegment = n % segmentEvery !== 0
      draw()
      lastEnd = performance.now()
      const took = lastEnd - start
      // segment fewer frames when it is slow; the mask moves less than the picture
      if (took > interval && segmentEvery < 4) segmentEvery++
      else if (took < interval / 3 && segmentEvery > 1) segmentEvery--
    }
    const stopTicker = ticker(fps, tick)
    this.#run = {
      stop: () => {
        stopTicker()
        track.stop()
        video.srcObject = null
      }
    }
    return track
  }

  stop(): void {
    this.#run?.stop()
    this.#run = null
  }

  #loadImage(url: string): Promise<HTMLImageElement> {
    this.#image ??= new Promise((resolve, reject) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error(`Could not load the background picture ${url}`))
      img.src = url
    })
    return this.#image
  }
}
