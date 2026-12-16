import { Emitter } from './emitter.ts'

/**
 * Camera and microphone for a call: device lists, switching devices (also
 * during a call, without reconnecting), audio processing, mic level and
 * speaker selection.
 *
 * ```ts
 * const media = await LocalMedia.create({ audio: true, video: true })
 * preview.srcObject = media.stream
 * await call.join('standup', { token, localMedia: media })   // follows device changes
 * await media.setMicrophone(devices.microphones[1].deviceId)  // others keep hearing you
 * ```
 *
 * `stream` is one MediaStream for the whole lifetime; its tracks are swapped
 * in place (a call follows them). For your own preview, attach the current
 * track again on `trackChanged`: browsers may keep showing the old one.
 */

export type MediaKind = 'audio' | 'video'

export interface DeviceInfo {
  deviceId: string
  /** Empty until the user allowed camera/microphone access once. */
  label: string
  groupId: string
}

export interface DeviceList {
  microphones: DeviceInfo[]
  cameras: DeviceInfo[]
  /** Empty where the browser cannot choose the output (e.g. Safari, Firefox without flag). */
  speakers: DeviceInfo[]
}

/** Browser audio processing; all on by default (what you want for calls). */
export interface AudioProcessing {
  echoCancellation: boolean
  noiseSuppression: boolean
  autoGainControl: boolean
}

export interface LocalMediaOptions {
  audio?: boolean
  video?: boolean
  /** Preferred devices; fall back to the default if not available anymore. */
  microphoneId?: string | null
  cameraId?: string | null
  audioProcessing?: Partial<AudioProcessing>
  /** Extra video constraints, e.g. `{ width: 1280, height: 720 }`. */
  videoConstraints?: MediaTrackConstraints
}

export type LocalMediaEvents = {
  /** A track was added, replaced or removed (TurnixCall listens to this). */
  trackChanged: (kind: MediaKind, track: MediaStreamTrack | null, previous: MediaStreamTrack | null) => void
  /** A track ended outside the app (device unplugged, permission revoked). */
  trackEnded: (kind: MediaKind) => void
  /** Screen sharing started or stopped (also when stopped from the browser's own bar). */
  screenShareChanged: (sharing: boolean) => void
  /** The video effect could not start; the plain camera is sent instead and the effect is off. */
  videoEffectFailed: (error: Error) => void
}

/**
 * Processes the camera picture before it is sent, e.g. background blur
 * (`turnix-calls-sdk/effects`). Set it with `LocalMedia.setVideoEffect()`.
 */
export interface VideoEffect {
  readonly name: string
  /**
   * Starts processing `input` (a camera track) and returns the track to send.
   * Called again with a new track after a camera switch: end the previous run first.
   */
  start(input: MediaStreamTrack): Promise<MediaStreamTrack>
  /** Stops processing and the returned track. Must not stop the input track. */
  stop(): void
}

export const DEFAULT_AUDIO_PROCESSING: AudioProcessing = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }

function mediaDevices(): MediaDevices {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera/microphone access is not available (needs HTTPS or localhost)')
  }
  return navigator.mediaDevices
}

export class LocalMedia extends Emitter<LocalMediaEvents> {
  readonly stream: MediaStream
  #processing: AudioProcessing
  #videoConstraints: MediaTrackConstraints
  #microphoneId: string | null
  #cameraId: string | null
  #stopped = false
  /** While sharing the screen: the shared track, and whether the camera was on before. */
  #screenTrack: MediaStreamTrack | null = null
  #cameraWanted = false
  #effect: VideoEffect | null = null
  /** While an effect runs: the real camera track (the stream holds the effect's output). */
  #rawCamera: MediaStreamTrack | null = null

  private constructor(stream: MediaStream, options: LocalMediaOptions) {
    super()
    this.stream = stream
    this.#processing = { ...DEFAULT_AUDIO_PROCESSING, ...options.audioProcessing }
    this.#videoConstraints = options.videoConstraints ?? {}
    this.#microphoneId = options.microphoneId ?? null
    this.#cameraId = options.cameraId ?? null
    for (const track of stream.getTracks()) this.#watchEnded(track)
  }

  /**
   * Asks for camera/microphone. A missing or blocked device does not fail:
   * you get the kinds that worked (check `audioTrack` / `videoTrack`) and
   * `errors` says why the others did not.
   */
  static async create(options: LocalMediaOptions = {}): Promise<LocalMedia> {
    const media = new LocalMedia(new MediaStream(), options)
    const wanted: MediaKind[] = []
    if (options.audio ?? true) wanted.push('audio')
    if (options.video ?? true) wanted.push('video')
    if (wanted.length === 0) return media
    try {
      const stream = await mediaDevices().getUserMedia(media.#constraints(wanted))
      for (const track of stream.getTracks()) media.#setTrack(track.kind as MediaKind, track, false)
    } catch (err) {
      // One request for both fails if either fails: try them one by one.
      if (wanted.length === 1) {
        media.errors[wanted[0]!] = err as Error
        return media
      }
      for (const kind of wanted) {
        try {
          await media.#enable(kind, false)
        } catch (kindErr) {
          media.errors[kind] = kindErr as Error
        }
      }
    }
    return media
  }

  /** Why a kind is missing after create()/enable (e.g. NotAllowedError, NotFoundError). */
  readonly errors: Partial<Record<MediaKind, Error>> = {}

  get audioTrack(): MediaStreamTrack | null { return this.stream.getAudioTracks()[0] ?? null }
  get videoTrack(): MediaStreamTrack | null { return this.stream.getVideoTracks()[0] ?? null }
  /** Device actually in use (or the preferred one while off). */
  get microphoneId(): string | null { return this.audioTrack?.getSettings().deviceId ?? this.#microphoneId }
  get cameraId(): string | null {
    if (this.#screenTrack) return this.#cameraId
    return (this.#rawCamera ?? this.videoTrack)?.getSettings().deviceId ?? this.#cameraId
  }
  /** The effect applied to the camera, if any. */
  get videoEffect(): VideoEffect | null { return this.#effect }
  get audioProcessing(): AudioProcessing { return { ...this.#processing } }

  /** Lists devices. Labels are only filled after access was granted once. */
  static async listDevices(): Promise<DeviceList> {
    const all = await mediaDevices().enumerateDevices()
    const pick = (kind: MediaDeviceKind) => all
      .filter(d => d.kind === kind && d.deviceId !== '')
      .map(d => ({ deviceId: d.deviceId, label: d.label, groupId: d.groupId }))
    return {
      microphones: pick('audioinput'),
      cameras: pick('videoinput'),
      speakers: speakerSelectionSupported() ? pick('audiooutput') : []
    }
  }

  /** Calls `handler` when devices are plugged in/out. Returns an unsubscribe function. */
  static onDevicesChanged(handler: () => void): () => void {
    const md = mediaDevices()
    md.addEventListener('devicechange', handler)
    return () => md.removeEventListener('devicechange', handler)
  }

  /** Switch microphone (null = system default). Keeps the mute state. */
  async setMicrophone(deviceId: string | null): Promise<void> {
    this.#microphoneId = deviceId
    if (this.audioTrack) await this.#enable('audio', true)
  }

  /** Switch camera (null = system default). Keeps the on/off state. */
  async setCamera(deviceId: string | null): Promise<void> {
    this.#cameraId = deviceId
    if (this.videoTrack && !this.#screenTrack) await this.#enable('video', true)
  }

  /**
   * Turns a device fully on/off (off releases it: the camera light goes out).
   * For a quick mute without releasing the device use TurnixCall.setMicrophoneEnabled.
   */
  async setAudio(on: boolean): Promise<void> {
    if (on) await this.#enable('audio', true)
    else this.#setTrack('audio', null, true)
  }

  async setVideo(on: boolean): Promise<void> {
    if (this.#screenTrack) { // sharing: the camera comes back when sharing stops
      this.#cameraWanted = on
      return
    }
    if (on) await this.#enable('video', true)
    else {
      this.#releaseCamera()
      this.#setTrack('video', null, true)
    }
  }

  /**
   * Applies `effect` to the camera (null = plain camera). Takes effect at once if
   * the camera is on, otherwise when it comes on; not applied to a shared screen.
   * Throws (and keeps the previous state) if the effect cannot start.
   */
  async setVideoEffect(effect: VideoEffect | null): Promise<void> {
    if (effect === this.#effect) return
    const old = this.#effect
    this.#effect = effect
    const camera = this.#screenTrack ? null : (this.#rawCamera ?? this.videoTrack)
    if (!camera) {
      old?.stop()
      return
    }
    if (!effect) {
      this.#rawCamera = null
      this.#setTrack('video', camera, true, false)
      old?.stop()
      return
    }
    let out: MediaStreamTrack
    try {
      out = await effect.start(camera)
    } catch (err) {
      this.#effect = old
      throw err
    }
    if (this.#effect !== effect || this.#stopped || (this.#rawCamera ?? this.videoTrack) !== camera) {
      effect.stop() // changed meanwhile
      return
    }
    out.enabled = camera.enabled
    this.#rawCamera = camera
    this.#setTrack('video', out, true, false)
    this.#watchRaw(camera)
    if (old) old.stop()
  }

  /** True while the video track is a shared screen (`startScreenShare`). */
  get screenSharing(): boolean { return this.#screenTrack !== null }

  /** Whether the camera is on, or comes back on after screen sharing. */
  get cameraOn(): boolean { return this.#screenTrack ? this.#cameraWanted : !!this.videoTrack?.enabled }

  /**
   * Sends a screen, window or tab instead of the camera (the browser asks which).
   * The camera is released meanwhile and comes back after `stopScreenShare()` or
   * when the user stops sharing from the browser's own controls.
   */
  async startScreenShare(): Promise<void> {
    if (this.#stopped) throw new Error('LocalMedia was stopped')
    if (this.#screenTrack) return
    if (!screenShareSupported()) throw new Error('Screen sharing is not available in this browser')
    const display = await mediaDevices().getDisplayMedia({ video: { frameRate: { ideal: 15, max: 30 } }, audio: false })
    const track = display.getVideoTracks()[0]
    if (!track) throw new Error('No screen was chosen')
    if (this.#stopped) {
      track.stop()
      throw new Error('LocalMedia was stopped')
    }
    track.contentHint = 'detail'
    this.#cameraWanted = !!this.videoTrack?.enabled
    this.#releaseCamera()
    this.#screenTrack = track
    this.#setTrack('video', track, true)
    track.onended = () => { void this.stopScreenShare() }
    this.emit('screenShareChanged', true)
  }

  /** Stops screen sharing; the camera comes back if it was on. */
  async stopScreenShare(): Promise<void> {
    const track = this.#screenTrack
    if (!track) return
    track.onended = null
    this.#screenTrack = null
    this.emit('screenShareChanged', false)
    if (this.#cameraWanted && !this.#stopped) {
      try {
        await this.#enable('video', true)
        return
      } catch (err) {
        this.errors.video = err as Error
      }
    }
    this.#setTrack('video', null, true)
  }

  /** Changes echo cancellation / noise suppression / auto gain on the live microphone. */
  async setAudioProcessing(changes: Partial<AudioProcessing>): Promise<void> {
    this.#processing = { ...this.#processing, ...changes }
    const track = this.audioTrack
    if (!track) return
    try {
      await track.applyConstraints(this.#audioConstraints())
      const s = track.getSettings()
      // Some browsers accept the constraints but ignore them: then reopen the microphone.
      if (Object.entries(changes).some(([k, v]) => k in s && s[k as keyof MediaTrackSettings] !== v)) throw new Error('not applied')
    } catch {
      await this.#enable('audio', true)
    }
  }

  /**
   * Microphone level, 0..1, about 10 times per second (for a level meter).
   * Returns a stop function.
   */
  watchAudioLevel(handler: (level: number) => void): () => void {
    const Ctx = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return () => {}
    const ctx = new Ctx()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    const data = new Float32Array(analyser.fftSize)
    let source: MediaStreamAudioSourceNode | null = null
    let connected: MediaStreamTrack | null = null
    const timer = setInterval(() => {
      const track = this.audioTrack
      if (track !== connected) { // device switched: follow the new track
        source?.disconnect()
        source = track ? ctx.createMediaStreamSource(new MediaStream([track])) : null
        source?.connect(analyser)
        connected = track
      }
      if (!track || !track.enabled) return handler(0)
      void ctx.resume()
      analyser.getFloatTimeDomainData(data)
      let sum = 0
      for (const v of data) sum += v * v
      handler(Math.min(1, Math.sqrt(sum / data.length) * 4))
    }, 100)
    return () => {
      clearInterval(timer)
      source?.disconnect()
      void ctx.close()
    }
  }

  /** Releases camera and microphone. */
  stop(): void {
    this.#stopped = true
    this.#releaseCamera()
    this.#effect = null
    this.#screenTrack = null
    for (const track of this.stream.getTracks()) {
      track.stop()
      this.stream.removeTrack(track)
    }
    this.removeAllListeners()
  }

  // ---- internals ------------------------------------------------------------

  #audioConstraints(): MediaTrackConstraints {
    return {
      ...this.#processing,
      ...(this.#microphoneId ? { deviceId: { exact: this.#microphoneId } } : {})
    }
  }

  #videoTrackConstraints(): MediaTrackConstraints {
    return { ...this.#videoConstraints, ...(this.#cameraId ? { deviceId: { exact: this.#cameraId } } : {}) }
  }

  #constraints(kinds: MediaKind[]): MediaStreamConstraints {
    return {
      audio: kinds.includes('audio') ? this.#audioConstraints() : false,
      video: kinds.includes('video') ? this.#videoTrackConstraints() : false
    }
  }

  /** Camera with an effect: open the camera, run it through the effect, send the effect's track. */
  async #enableCameraWithEffect(effect: VideoEffect, notify: boolean): Promise<void> {
    const enabled = this.videoTrack?.enabled ?? true
    this.#releaseCamera() // many cameras cannot be opened twice
    let raw: MediaStreamTrack
    try {
      raw = await this.#open('video')
    } catch (err) {
      this.#setTrack('video', null, notify)
      throw err
    }
    let out: MediaStreamTrack
    try {
      out = await effect.start(raw)
    } catch (err) {
      // Effect broken (e.g. no WebGL/WebAssembly): send the plain camera instead.
      this.#effect = null
      raw.enabled = enabled
      this.#setTrack('video', raw, notify)
      this.emit('videoEffectFailed', err as Error)
      return
    }
    if (this.#stopped) {
      effect.stop()
      raw.stop()
      return
    }
    out.enabled = enabled
    this.#rawCamera = raw
    this.#setTrack('video', out, notify, false)
    this.#watchRaw(raw)
  }

  /** Stops the real camera behind an effect (the effect stays chosen). */
  #releaseCamera() {
    const raw = this.#rawCamera
    if (!raw) return
    this.#rawCamera = null
    raw.onended = null
    raw.stop()
    this.#effect?.stop()
  }

  #watchRaw(raw: MediaStreamTrack) {
    raw.onended = () => {
      if (this.#rawCamera !== raw) return
      this.#rawCamera = null
      this.#effect?.stop()
      this.#setTrack('video', null, true)
      this.emit('trackEnded', 'video')
    }
  }

  async #open(kind: MediaKind): Promise<MediaStreamTrack> {
    try {
      return (await mediaDevices().getUserMedia(this.#constraints([kind]))).getTracks()[0]!
    } catch (err) {
      const name = (err as Error).name
      // Chosen device gone: use the default instead.
      if (name === 'OverconstrainedError' || name === 'NotFoundError') {
        if (kind === 'audio' && this.#microphoneId) this.#microphoneId = null
        else if (kind === 'video' && this.#cameraId) this.#cameraId = null
        else throw err
        return (await mediaDevices().getUserMedia(this.#constraints([kind]))).getTracks()[0]!
      }
      throw err
    }
  }

  /** Opens the current device for `kind` and puts it in place of the old track. */
  async #enable(kind: MediaKind, notify: boolean): Promise<void> {
    if (this.#stopped) throw new Error('LocalMedia was stopped')
    if (kind === 'video' && this.#effect) return this.#enableCameraWithEffect(this.#effect, notify)
    const previous = kind === 'audio' ? this.audioTrack : this.videoTrack
    const open = () => this.#open(kind)
    let track: MediaStreamTrack
    try {
      track = await open()
    } catch (err) {
      // Many cameras cannot be opened twice: release the old one and retry.
      if (!previous || (err as Error).name !== 'NotReadableError') throw err
      previous.stop()
      track = await open()
    }
    if (previous) track.enabled = previous.enabled // keep mute state
    this.#setTrack(kind, track, notify)
  }

  /** `stopPrevious` false: the old track lives on (e.g. the real camera behind an effect). */
  #setTrack(kind: MediaKind, track: MediaStreamTrack | null, notify: boolean, stopPrevious = true) {
    const previous = kind === 'audio' ? this.audioTrack : this.videoTrack
    if (previous === track) return
    if (previous) {
      this.stream.removeTrack(previous)
      previous.onended = null
      if (stopPrevious) previous.stop()
    }
    if (track) {
      this.stream.addTrack(track)
      this.#watchEnded(track)
    }
    if (notify) this.emit('trackChanged', kind, track, previous)
  }

  #watchEnded(track: MediaStreamTrack) {
    if (track === this.#screenTrack) return // has its own onended (stopScreenShare)
    track.onended = () => {
      if (!this.stream.getTracks().includes(track)) return
      this.stream.removeTrack(track)
      this.emit('trackChanged', track.kind as MediaKind, null, track)
      this.emit('trackEnded', track.kind as MediaKind)
    }
  }
}

/** True where the browser can share a screen (desktop browsers; not iOS/Android). */
export function screenShareSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
}

/**
 * Level of any audio track or stream (e.g. a remote participant's), 0..1, about
 * 10 times per second: for "who is speaking" indicators. Returns a stop function.
 */
export function watchAudioLevel(source: MediaStream | MediaStreamTrack, handler: (level: number) => void, intervalMs = 100): () => void {
  const Ctx = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctx) return () => {}
  const ctx = new Ctx()
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  const data = new Float32Array(analyser.fftSize)
  let node: MediaStreamAudioSourceNode | null = null
  let connected: MediaStreamTrack | null = null
  const timer = setInterval(() => {
    const track = source instanceof MediaStream ? source.getAudioTracks()[0] ?? null : source
    if (track !== connected) {
      node?.disconnect()
      node = track && track.readyState === 'live' ? ctx.createMediaStreamSource(new MediaStream([track])) : null
      node?.connect(analyser)
      connected = track
    }
    if (!track || !track.enabled || !node) return handler(0)
    if (ctx.state === 'suspended') void ctx.resume()
    analyser.getFloatTimeDomainData(data)
    let sum = 0
    for (const v of data) sum += v * v
    handler(Math.min(1, Math.sqrt(sum / data.length) * 4))
  }, intervalMs)
  return () => {
    clearInterval(timer)
    node?.disconnect()
    void ctx.close()
  }
}

/** True where the browser lets you choose the speaker (HTMLMediaElement.setSinkId). */
export function speakerSelectionSupported(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype
}

/** Plays `element` (a remote participant's <video>/<audio>) on the given speaker. */
export async function setAudioOutput(element: HTMLMediaElement, deviceId: string | null): Promise<boolean> {
  if (!speakerSelectionSupported()) return false
  await (element as HTMLMediaElement & { setSinkId(id: string): Promise<void> }).setSinkId(deviceId ?? '')
  return true
}
