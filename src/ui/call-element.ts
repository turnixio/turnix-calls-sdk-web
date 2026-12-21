/**
 * <turnix-call>: the finished call window of turnix-calls-sdk (the SDK's UI).
 * One HTML element, no framework, no build step:
 *
 *   <script type="module" src="https://turnix.io/embed/v1/turnix-call.js"></script>
 *   <turnix-call public-key="tpk_…" room="my-room"></turnix-call>
 *
 * What it does: a lobby with camera preview, device check and name; then the call
 * with speaker view (one person big, the rest in a strip), grid view, a corner
 * self view in one-to-one calls, pinning, full screen per person, screen sharing,
 * "who is speaking", a people panel with the invite link, device settings and
 * notifications when people join or leave.
 *
 * Attributes
 *   public-key     project public key (client-only mode, for development and testing)
 *   room           room name: a-z, 0-9, "-" and "_"
 *   token          join token from your backend, instead of `public-key`
 *   signaling-url  only with `token` or a local signaling server
 *   api-url        Turnix API base; default: the host this script was loaded from
 *   name           display name (pre-filled in the lobby)
 *   autojoin       join right away (needs `name`)
 *   audio-only     no camera
 *   viewer         for people who only watch (join token with the role `viewer`): don't ask for
 *                  camera and microphone; `viewer="talk"`: only for the microphone
 *   heading        lobby title (default "Ready to join?")
 *   description    text under the lobby title
 *   invite-url     link people can use to join; shown once you are in the call. With
 *                  `public-key` Turnix creates one by itself (leave out: hide="invite")
 *   relay-option   show a "Force TURN relay" switch in the lobby (testing)
 *   force-relay    send all media through TURN
 *   no-preview     don't open the camera before the user clicks something
 *   theme          dark (default), light, or auto (follows the system)
 *   logo           image URL shown in the lobby and the call bar
 *   brand          name shown next to the logo
 *   call-title     shown in the call bar instead of the room name
 *   hide           space-separated parts to leave out: screen-share invite people
 *                  layout fullscreen settings effects room timer network
 *   effects-url    where MediaPipe is loaded from for background blur (self-hosting)
 *   effects-model-url  segmentation model URL (self-hosting)
 *
 * Properties: `tokenProvider` (name) => Promise<{ token, signalingUrl | signaling_url, room }>
 * for join tokens from your backend; `inviteLink` string or () => Promise<string | { url, expiresAt }>;
 * `strings`: any texts to replace (see strings.ts), e.g. for another language.
 *
 * Events (CustomEvent, bubbling, composed): `turnix-joined` { room, name },
 * `turnix-left` { reason: 'left' | 'connection_lost' }, `turnix-state` { state },
 * `turnix-error` { code, message, retryable } (`message` is for developers; the window shows a
 * text for the person), `turnix-warning` { code: 'no_turn', message }, `turnix-connection` { state: 'reconnecting' | 'connected' }
 * (signaling lost during the call and back; the call window shows it by itself).
 *
 * Methods: join(name?), leave(), close() (leaves and releases camera and microphone).
 *
 * Styling: size it like any block element (default 560px high). CSS variables:
 * --turnix-accent, --turnix-bg, --turnix-fg, --turnix-tile, --turnix-panel, --turnix-radius, --turnix-font.
 */
import { DEFAULT_API_URL, TurnixCall, TurnixCallError, type InviteLink, type TurnixCallErrorCode, type Participant } from '../call.ts'
import { backgroundBlur, backgroundEffectsSupported } from '../effects.ts'
import { LocalMedia, screenShareSupported, setAudioOutput, speakerSelectionSupported, type AudioProcessing, type DeviceList } from '../media.ts'
import { icon, type IconName } from './icons.ts'
import { computeLayout, type LayoutResult, type ViewMode } from './layout.ts'
import { LevelMeter } from './levels.ts'
import { DEFAULT_STRINGS, type CallStrings } from './strings.ts'
import { STYLE } from './styles.ts'

export type { InviteLink }

export type CallScreen = 'lobby' | 'joining' | 'call' | 'left'

/** What `tokenProvider` returns: the response of POST /api/v1/callsdk/tokens works as is. */
export interface IssuedToken {
  token: string
  signalingUrl?: string
  signaling_url?: string
  room?: string | { name: string }
}

const ROOM_FORMAT = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SELF = '__self__'
const PREFS_KEY = 'turnix-call-devices'
const NAME_KEY = 'turnix-call-name'
const SPEAKING_LEVEL = 0.06
const AVATAR_COLORS = ['#6366f1', '#0ea5e9', '#14b8a6', '#f59e0b', '#ec4899', '#8b5cf6', '#22c55e', '#ef4444']

interface Prefs {
  microphoneId?: string | null
  cameraId?: string | null
  speakerId?: string | null
  audioProcessing?: Partial<AudioProcessing>
  micOn?: boolean
  camOn?: boolean
  background?: Background
}

type Background = 'none' | 'blur' | 'strong'

/** Parts that `hide="…"` can leave out. */
export type HideablePart = 'screen-share' | 'invite' | 'people' | 'layout' | 'fullscreen' | 'settings' | 'effects' | 'room' | 'timer' | 'network'

interface Tile {
  el: HTMLElement
  video: HTMLVideoElement
  avatar: HTMLElement
  name: HTMLElement
  state: HTMLElement
  pin: HTMLButtonElement
  full: HTMLButtonElement
}

/** Loaded from <host>/embed/…: use that host's API (turnix.io in production, your own host when self-hosting). */
function apiUrlFromScript(): string {
  try {
    const url = new URL(import.meta.url)
    if (url.pathname.includes('/embed/')) return `${url.origin}/api/v1`
  } catch {
    // bundled: fall through
  }
  return DEFAULT_API_URL
}

/** Only the time for today, else with the day. */
function timeText(date: Date): string {
  const day = date.toDateString() === new Date().toDateString() ? {} : { month: 'short', day: 'numeric' } as const
  return date.toLocaleString([], { ...day, hour: '2-digit', minute: '2-digit' })
}

/**
 * On a server (Next.js, Nuxt and other SSR builds) there is no HTMLElement. Importing this
 * module must not throw there; the element itself is only ever created in a browser.
 */
const ElementBase: typeof HTMLElement = typeof HTMLElement === 'undefined' ? (class {} as unknown as typeof HTMLElement) : HTMLElement

export class TurnixCallElement extends ElementBase {
  static observedAttributes = ['room', 'heading', 'description', 'invite-url', 'name', 'logo', 'brand', 'call-title', 'hide']

  /** Join tokens from your backend: called with the display name when the user joins. */
  tokenProvider?: (name: string) => Promise<IssuedToken>

  #root: HTMLElement
  #screen: CallScreen = 'lobby'
  #media: LocalMedia | null = null
  #mediaStarting: Promise<void> | null = null
  #mediaNote = ''
  #call: TurnixCall | null = null
  #remotes = new Map<string, Participant>()
  #order: string[] = []
  #tiles = new Map<string, Tile>()
  #pinned: string | null = null
  #view: ViewMode = 'auto'
  #layoutResult: LayoutResult | null = null
  #active: string | null = null
  #lastSpoke = new Map<string, number>()
  #levels = new LevelMeter()
  #lastLevels = new Map<string, number>()
  #timers: ReturnType<typeof setInterval>[] = []
  #joinedAt = 0
  #callSeconds = 0
  #displayName = ''
  #error = ''
  #endReason: 'left' | 'connection_lost' = 'left'
  #busy: '' | 'mic' | 'cam' | 'screen' = ''
  #panelOpen = false
  #settingsOpen = false
  #aloneDismissed = false
  #soundBlocked = false
  #speakerId: string | null = null
  #inviteSource: string | (() => Promise<string | InviteLink>) | undefined
  #invite: InviteLink | null = null
  #inviteState: 'idle' | 'loading' | 'error' = 'idle'
  #resize?: ResizeObserver
  #unwatchDevices?: () => void
  #toastBox!: HTMLElement
  #t: CallStrings = DEFAULT_STRINGS
  #background: Background = 'none'
  #bgBusy = false
  /** Video track each own <video> shows (a swapped track is not picked up by an element already playing the stream). */
  #shown = new WeakMap<HTMLVideoElement, MediaStreamTrack | null>()

  // persistent parts
  #lobby!: HTMLElement
  #previewVideo!: HTMLVideoElement
  #nameInput!: HTMLInputElement
  #relayInput!: HTMLInputElement
  #callEl!: HTMLElement
  #stage!: HTMLElement
  #more!: HTMLButtonElement
  #banner!: HTMLElement
  #reconnecting = false
  /** What stopped us from getting back into a lost call. */
  #lostCode?: TurnixCallErrorCode
  #alone!: HTMLElement
  #panel!: HTMLElement
  #bar!: HTMLElement
  #ended!: HTMLElement
  #modal!: HTMLElement

  constructor() {
    super()
    const shadow = this.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = STYLE
    this.#root = h('div', { class: 'root' })
    shadow.append(style, this.#root)
    this.#build()
  }

  // ---- public API -------------------------------------------------------------

  get state(): CallScreen { return this.#screen }
  /** The running TurnixCall (null outside a call), for your own extras. */
  get call(): TurnixCall | null { return this.#call }
  get media(): LocalMedia | null { return this.#media }

  /** Texts to replace, e.g. `{ joinNow: 'Beitreten' }`. */
  get strings(): CallStrings { return this.#t }
  set strings(value: Partial<CallStrings> | undefined) {
    this.#t = { ...DEFAULT_STRINGS, ...value }
    this.#rerenderAll()
  }

  get inviteLink(): string | (() => Promise<string | InviteLink>) | undefined { return this.#inviteSource }
  set inviteLink(value: string | (() => Promise<string | InviteLink>) | undefined) {
    this.#inviteSource = value
    this.#invite = null
    this.#inviteState = 'idle'
    if (this.#screen === 'call') {
      this.#renderAlone()
      this.#renderPanel()
      this.#updateBar()
    }
  }

  connectedCallback() {
    this.#speakerId = loadPrefs().speakerId ?? null
    const saved = safeGet(NAME_KEY)
    if (!this.#nameInput.value) this.#nameInput.value = this.getAttribute('name') ?? saved ?? ''
    this.#background = loadPrefs().background ?? 'none'
    this.#rerenderAll()
    this.#timers.push(setInterval(() => this.#tickLevels(), 120))
    this.#timers.push(setInterval(() => this.#tickClock(), 1000))
    this.#resize = new ResizeObserver(() => this.#layout())
    this.#resize.observe(this.#stage)
    window.addEventListener('keydown', this.#onKey)
    window.addEventListener('beforeunload', this.#onBeforeUnload)
    document.addEventListener('fullscreenchange', this.#onFullscreen)
    if (this.hasAttribute('autojoin') && this.getAttribute('name')) void this.join()
    else if (!this.hasAttribute('no-preview')) void this.#startMedia()
  }

  disconnectedCallback() {
    this.close()
    for (const t of this.#timers) clearInterval(t)
    this.#timers = []
    this.#resize?.disconnect()
    this.#levels.close()
    this.#levels = new LevelMeter()
    window.removeEventListener('keydown', this.#onKey)
    window.removeEventListener('beforeunload', this.#onBeforeUnload)
    document.removeEventListener('fullscreenchange', this.#onFullscreen)
  }

  attributeChangedCallback(attr: string, old: string | null, value: string | null) {
    // name set later (frameworks set attributes after creating the element): fill the field unless the user typed something else
    if (attr === 'name' && (!this.#nameInput.value || this.#nameInput.value === old)) this.#nameInput.value = value ?? ''
    this.#rerenderAll()
  }

  #rerenderAll() {
    this.#nameInput.placeholder = this.#t.namePlaceholder
    this.#renderBrand()
    if (this.#screen === 'lobby' || this.#screen === 'joining') this.#updateLobby()
    if (this.#screen === 'call') {
      this.#renderAlone()
      this.#renderPanel()
      this.#updateBar()
      this.#refreshSelf()
    }
    if (this.#screen === 'left') this.#renderEnded()
    if (this.#settingsOpen) void this.#renderSettings()
  }

  #hidden(part: HideablePart): boolean {
    return (this.getAttribute('hide') ?? '').split(/[\s,]+/).includes(part)
  }

  /** Someone who only watches, or may also `talk`. In the call the join token decides, before it the attribute. */
  get #watching(): '' | 'silent' | 'talk' {
    const self = this.#call?.self
    if (self) return self.role === 'publisher' ? '' : self.canTalk ? 'talk' : 'silent'
    const attr = this.getAttribute('viewer')
    return attr === null ? '' : attr === 'talk' ? 'talk' : 'silent'
  }

  get #noCamera(): boolean { return this.hasAttribute('audio-only') || this.#watching !== '' }
  get #noMicrophone(): boolean { return this.#watching === 'silent' }

  get #effectsAvailable(): boolean {
    return !this.#hidden('effects') && !this.#noCamera && backgroundEffectsSupported()
  }

  /** Logo and brand name in the lobby and the call bar. */
  #renderBrand() {
    const logo = this.getAttribute('logo')
    const brand = this.getAttribute('brand')
    for (const box of this.#root.querySelectorAll<HTMLElement>('.brand')) {
      box.hidden = !logo && !brand
      box.replaceChildren(...[
        logo ? h('img', { src: logo, alt: brand ?? '' }) : null,
        brand ? h('span', { text: brand }) : null
      ].filter(x => x !== null))
    }
  }

  /** Joins the call. `name` falls back to the name field, then the `name` attribute. */
  async join(name?: string): Promise<void> {
    if (this.#screen === 'joining' || this.#screen === 'call') return
    const displayName = (name ?? this.#nameInput.value ?? this.getAttribute('name') ?? '').trim().slice(0, 64)
    const publicKey = this.getAttribute('public-key') ?? undefined
    let token = this.getAttribute('token') ?? undefined
    let signalingUrl = this.getAttribute('signaling-url') ?? undefined
    let room = (this.getAttribute('room') ?? '').trim().toLowerCase()

    this.#error = ''
    if (!displayName) return this.#fail('invalid_state', this.#t.enterName, this.#t.enterName)
    if (!this.tokenProvider && !token && !ROOM_FORMAT.test(room)) return this.#fail('invalid_room', 'The "room" attribute may only contain a-z, 0-9, "-" and "_".')
    if (!this.tokenProvider && !publicKey && !token && !signalingUrl) return this.#fail('invalid_state', 'Set the "public-key" attribute (or "token" and "signaling-url").')

    this.#displayName = displayName
    this.#nameInput.value = displayName
    safeSet(NAME_KEY, displayName)
    this.#setScreen('joining')

    try {
      if (!this.#media) await this.#startMedia()
      if (this.tokenProvider) {
        const issued = await this.tokenProvider(displayName)
        token = issued.token
        signalingUrl = issued.signalingUrl ?? issued.signaling_url ?? signalingUrl
        const r = typeof issued.room === 'string' ? issued.room : issued.room?.name
        if (r) room = r
      }
      if ((this.#screen as CallScreen) !== 'joining') return // closed meanwhile
      const relay = this.hasAttribute('force-relay') || (this.hasAttribute('relay-option') && this.#relayInput.checked)
      const renew = this.tokenProvider
      const call = new TurnixCall({
        // Rejoining after a lost connection needs a fresh token; the first one we got ourselves.
        tokenProvider: renew && (async () => await renew(displayName)),
        publicKey: token ? undefined : publicKey,
        signalingUrl,
        apiUrl: this.getAttribute('api-url') ?? apiUrlFromScript(),
        iceTransportPolicy: relay ? 'relay' : 'all'
      })
      this.#call = call
      this.#invite = null // the last one may be for another room, or expired
      this.#inviteState = 'idle'
      call.on('participantJoined', (p) => {
        this.#upsert(p)
        if (this.#screen === 'call') this.#toast(this.#t.joined(p.name))
      })
      call.on('participantUpdated', p => this.#upsert(p))
      call.on('participantLeft', (p) => {
        this.#removeRemote(p.id)
        this.#toast(this.#t.left(p.name))
      })
      call.on('stateChanged', (state) => {
        this.#reconnecting = state === 'reconnecting'
        this.#renderBanner()
        if (this.#screen === 'call' && (state === 'reconnecting' || state === 'joined')) {
          this.#emit('turnix-connection', { state: state === 'joined' ? 'connected' : state })
        }
      })
      call.on('selfUpdated', () => this.#refreshSelf())
      call.on('error', (err) => {
        console.warn('[turnix-call]', err.code, err.message)
        if (err.code === 'connection_lost') {
          this.#lostCode = err.cause instanceof TurnixCallError ? err.cause.code : undefined
          this.#finish('connection_lost')
        }
        this.#emit('turnix-error', { code: err.code, message: err.message, retryable: err.retryable })
      })
      call.on('warning', (warning) => {
        console.warn('[turnix-call]', warning.code, warning.message)
        this.#emit('turnix-warning', warning)
      })
      const joined = await call.join(room, { token, name: displayName, localMedia: this.#media ?? undefined })
      if (this.#call !== call) return
      this.#displayName = joined.self.name
      // A viewer sends nothing (or no picture): the lights on their devices must not be on.
      if (this.#noMicrophone) this.#stopMedia()
      else if (this.#watching) void this.#media?.setVideo(false)
      for (const p of joined.participants) this.#upsert(p)
      this.#joinedAt = Date.now()
      this.#aloneDismissed = false
      this.#setScreen('call')
      this.#emit('turnix-joined', { room: call.room ?? room, name: joined.self.name })
    } catch (err) {
      this.#call?.leave()
      this.#call = null
      this.#clearRemotes()
      const e = err instanceof TurnixCallError ? err : new TurnixCallError('connection_failed', (err as Error)?.message || this.#t.couldNotJoin)
      // The page's own words (an Error from `tokenProvider`) are meant for the person; a TypeError is a failed `fetch`.
      const own = e !== err && !(err instanceof TypeError) ? e.message : undefined
      this.#fail(e.code, e.message, own, e.retryable)
    }
  }

  /** Leaves the call (camera and microphone are released). */
  leave(): void {
    if (this.#screen !== 'call' && this.#screen !== 'joining') return
    if (this.#screen === 'joining') {
      this.#call?.leave()
      this.#call = null
      this.#clearRemotes()
      this.#setScreen('lobby')
      return
    }
    this.#finish('left')
  }

  /** Leaves and releases camera and microphone (e.g. before removing the element). */
  close(): void {
    if (this.#screen === 'call') this.#finish('left')
    this.#call?.leave()
    this.#call = null
    this.#stopMedia()
  }

  // ---- screens --------------------------------------------------------------------

  #setScreen(screen: CallScreen) {
    this.#screen = screen
    this.#lobby.hidden = screen !== 'lobby' && screen !== 'joining'
    this.#callEl.hidden = screen !== 'call'
    this.#ended.hidden = screen !== 'left'
    if (screen === 'lobby' || screen === 'joining') this.#updateLobby()
    if (screen === 'call') {
      this.#ensureSelfTile()
      this.#refreshSelf()
      this.#layout()
      this.#renderAlone()
      this.#renderPanel()
      this.#renderBanner()
      this.#updateBar()
      this.#tickClock()
    }
    if (screen === 'left') this.#renderEnded()
    this.#emit('turnix-state', { state: screen })
  }

  /** Back to the lobby. `message` goes to the developer, `text` to the person. */
  #fail(code: TurnixCallErrorCode, message: string, text = this.#errorText(code), retryable = false) {
    this.#error = text
    this.#setScreen('lobby')
    if (message !== text) console.warn('[turnix-call]', code, message)
    this.#emit('turnix-error', { code, message, retryable })
  }

  /** What went wrong, for the person in front of the screen. */
  #errorText(code: TurnixCallErrorCode | undefined): string {
    switch (code) {
      case 'room_full': return this.#t.callFull
      case 'unauthorized': return this.#t.notAllowed
      case 'rate_limited': return this.#t.tooManyJoins
      case 'connection_failed':
      case 'connection_lost': return this.#t.noConnection
      default: return this.#t.couldNotJoin
    }
  }

  #finish(reason: 'left' | 'connection_lost') {
    if (this.#screen !== 'call') return
    this.#callSeconds = Math.round((Date.now() - this.#joinedAt) / 1000)
    this.#call?.leave()
    this.#call = null
    this.#clearRemotes()
    this.#stopMedia()
    this.#panelOpen = false
    this.#settingsOpen = false
    this.#modal.hidden = true
    if (document.fullscreenElement && (document.fullscreenElement === this || this.shadowRoot?.contains(document.fullscreenElement))) void document.exitFullscreen().catch(() => {})
    this.#endReason = reason
    this.#setScreen('left')
    this.#emit('turnix-left', { reason })
  }

  // ---- media -----------------------------------------------------------------------

  #startMedia(): Promise<void> {
    if (this.#media || this.#noMicrophone) return Promise.resolve()
    if (this.#mediaStarting) return this.#mediaStarting
    this.#mediaStarting = (async () => {
      const prefs = loadPrefs()
      this.#mediaNote = ''
      try {
        const m = await LocalMedia.create({
          audio: true,
          video: !this.#noCamera && (prefs.camOn ?? true),
          microphoneId: prefs.microphoneId,
          cameraId: prefs.cameraId,
          audioProcessing: prefs.audioProcessing
        })
        if (!this.isConnected) {
          m.stop()
          return
        }
        if (m.audioTrack && prefs.micOn === false) m.audioTrack.enabled = false
        m.on('trackChanged', () => this.#refreshSelf())
        m.on('trackEnded', kind => this.#toast(kind === 'audio' ? this.#t.micDisconnected : this.#t.cameraDisconnected))
        m.on('screenShareChanged', (on) => {
          if (!on) this.#toast(this.#t.stoppedPresenting)
          this.#refreshSelf()
        })
        m.on('videoEffectFailed', (err) => {
          this.#background = 'none'
          this.#toast(this.#t.bgFailed(err.message))
          if (this.#settingsOpen) void this.#renderSettings()
        })
        this.#media = m
        const failed = Object.entries(m.errors).map(([kind, err]) => `${kind === 'audio' ? this.#t.microphoneWord : this.#t.cameraWord}: ${this.#describe(err!)}`)
        if (failed.length) this.#mediaNote = this.#t.mediaUnavailable(failed.join('; '))
        // background effect from last time (loads in the background; the plain camera shows meanwhile)
        if (prefs.background && prefs.background !== 'none' && this.#effectsAvailable) void this.#setBackground(prefs.background, false)
      } catch (err) {
        this.#mediaNote = this.#t.noMedia(this.#describe(err as Error))
      } finally {
        this.#mediaStarting = null
        this.#refreshSelf()
      }
    })()
    return this.#mediaStarting
  }

  #stopMedia() {
    this.#media?.stop()
    this.#media = null
    this.#previewVideo.srcObject = null
    this.#shown.delete(this.#previewVideo)
    this.#levels.set(SELF, null)
  }

  get #micOn() { return !!this.#media?.audioTrack?.enabled }
  get #camOn() { return !!this.#media?.cameraOn }
  get #sharing() { return !!this.#media?.screenSharing }

  async #toggleMic() {
    if (this.#noMicrophone) return
    const m = this.#media
    if (!m) return this.#startMedia()
    if (!m.audioTrack) {
      this.#busy = 'mic'
      this.#refreshSelf()
      try {
        await m.setAudio(true)
      } catch (err) {
        this.#toast(this.#t.couldNotMic(this.#describe(err as Error)))
      } finally {
        this.#busy = ''
      }
    } else if (this.#call && this.#screen === 'call') {
      this.#call.setMicrophoneEnabled(!m.audioTrack.enabled)
    } else {
      m.audioTrack.enabled = !m.audioTrack.enabled
    }
    savePrefs(m, this.#speakerId, { micOn: this.#micOn })
    this.#refreshSelf()
  }

  async #toggleCamera() {
    if (this.#watching) return
    const m = this.#media
    if (!m) return this.#startMedia()
    if (m.screenSharing) return
    this.#busy = 'cam'
    this.#refreshSelf()
    try {
      await m.setVideo(!m.cameraOn)
    } catch (err) {
      this.#toast(this.#t.couldNotCamera(this.#describe(err as Error)))
    } finally {
      this.#busy = ''
    }
    savePrefs(m, this.#speakerId, { camOn: this.#camOn })
    this.#refreshSelf()
  }

  async #toggleScreen() {
    const m = this.#media
    if (!m) return
    if (m.screenSharing) return m.stopScreenShare()
    this.#busy = 'screen'
    this.#updateBar()
    try {
      await m.startScreenShare()
      this.#pinned = null
    } catch (err) {
      const name = (err as Error).name
      if (name !== 'NotAllowedError' && name !== 'AbortError') this.#toast(this.#t.couldNotShare((err as Error).message))
    } finally {
      this.#busy = ''
      this.#refreshSelf()
    }
  }

  /** Background blur (optional module, MediaPipe loaded on first use). */
  async #setBackground(choice: Background, remember = true) {
    this.#background = choice
    const m = this.#media
    if (remember && m) savePrefs(m, this.#speakerId, { background: choice })
    if (!m) return
    this.#bgBusy = choice !== 'none'
    if (this.#settingsOpen) void this.#renderSettings()
    try {
      if (choice === 'none') {
        await m.setVideoEffect(null)
      } else {
        await m.setVideoEffect(backgroundBlur(choice === 'strong' ? 'strong' : 'light', {
          mediapipeUrl: this.getAttribute('effects-url') ?? undefined,
          modelUrl: this.getAttribute('effects-model-url') ?? undefined
        }))
      }
    } catch (err) {
      if (this.#background === choice) this.#background = 'none'
      this.#toast(this.#t.bgFailed((err as Error).message))
    } finally {
      this.#bgBusy = false
      this.#refreshSelf()
      if (this.#settingsOpen) void this.#renderSettings()
    }
  }

  /** Shows the current own video track in `video` (re-attached when the track was swapped). */
  #showSelf(video: HTMLVideoElement) {
    const track = this.#media?.videoTrack ?? null
    if (this.#shown.get(video) === track && video.srcObject) return
    this.#shown.set(video, track)
    video.srcObject = track ? new MediaStream([track]) : null
  }

  /** Mic/camera/screen changed: lobby, own tile, bar and level meter follow. */
  #refreshSelf() {
    const m = this.#media
    this.#levels.set(SELF, m?.audioTrack ?? null)
    this.#showSelf(this.#previewVideo)
    if (this.#screen === 'lobby' || this.#screen === 'joining') this.#updateLobby()
    const tile = this.#tiles.get(SELF)
    if (tile) {
      this.#showSelf(tile.video)
      const hasVideo = !!m?.videoTrack && m.videoTrack.enabled
      tile.el.classList.toggle('novideo', !hasVideo)
      tile.el.classList.toggle('muted', !this.#micOn)
      tile.el.classList.toggle('mirror', !this.#sharing)
      tile.el.classList.toggle('screen', this.#sharing)
      tile.name.textContent = this.#sharing ? this.#t.selfPresenting(this.#displayName) : this.#t.selfName(this.#displayName)
      setAvatar(tile.avatar, this.#displayName)
    }
    if (this.#screen === 'call') {
      this.#updateBar()
      this.#renderBanner()
      this.#layout()
      if (this.#panelOpen) this.#renderPanel()
    }
  }

  // ---- participants ---------------------------------------------------------------

  #ensureSelfTile() {
    if (this.#tiles.has(SELF)) return
    const tile = this.#makeTile(SELF)
    tile.video.muted = true
    tile.el.classList.add('self', 'mirror')
  }

  #upsert(p: Participant) {
    this.#remotes.set(p.id, p)
    if (!this.#order.includes(p.id)) this.#order.push(p.id)
    const tile = this.#tiles.get(p.id) ?? this.#makeTile(p.id)
    if (p.stream && tile.video.srcObject !== p.stream) {
      tile.video.srcObject = p.stream
      this.#play(tile.video)
      if (this.#speakerId) void setAudioOutput(tile.video, this.#speakerId).catch(() => {})
    }
    this.#levels.set(p.id, p.stream?.getAudioTracks()[0] ?? null)
    tile.name.textContent = p.screenSharing ? this.#t.presentingName(p.name) : p.name
    setAvatar(tile.avatar, p.name)
    tile.el.classList.toggle('novideo', !p.stream || !p.videoEnabled || p.stream.getVideoTracks().length === 0)
    tile.el.classList.toggle('muted', !p.audioEnabled)
    tile.el.classList.toggle('screen', p.screenSharing)
    tile.el.classList.toggle('relay', p.route === 'relay')
    const waiting = p.connectionState !== 'connected'
    tile.el.classList.toggle('connecting', waiting)
    tile.state.innerHTML = waiting ? `${p.connectionState === 'failed' ? icon('alert', 14) : `<span class="spin">${icon('loader', 14)}</span>`} ${this.#connectionText(p.connectionState)}` : ''
    if (this.#screen === 'call') {
      this.#layout()
      this.#renderAlone()
      this.#updateBar()
      if (this.#panelOpen) this.#renderPanel()
    }
  }

  #removeRemote(id: string) {
    this.#remotes.delete(id)
    this.#order = this.#order.filter(x => x !== id)
    this.#lastSpoke.delete(id)
    this.#levels.set(id, null)
    const tile = this.#tiles.get(id)
    if (tile) {
      tile.video.srcObject = null
      tile.el.remove()
      this.#tiles.delete(id)
    }
    if (this.#pinned === id) this.#pinned = null
    if (this.#active === id) this.#active = null
    if (this.#screen === 'call') {
      this.#layout()
      this.#renderAlone()
      this.#updateBar()
      if (this.#panelOpen) this.#renderPanel()
    }
  }

  #clearRemotes() {
    for (const id of [...this.#remotes.keys()]) {
      this.#levels.set(id, null)
      const tile = this.#tiles.get(id)
      if (tile) {
        tile.video.srcObject = null
        tile.el.remove()
      }
      this.#tiles.delete(id)
    }
    this.#remotes.clear()
    this.#order = []
    this.#pinned = null
    this.#active = null
    this.#soundBlocked = false
  }

  #play(video: HTMLVideoElement) {
    video.play().catch((err: Error) => {
      if (err.name === 'NotAllowedError') {
        this.#soundBlocked = true
        this.#renderBanner()
      }
    })
  }

  #makeTile(id: string): Tile {
    const video = h('video', { autoplay: true, playsinline: true })
    video.playsInline = true
    const avatar = h('div', { class: 'avatar' })
    const name = h('span', { class: 'name' })
    const state = h('div', { class: 'state' })
    const pin = h('button', { type: 'button', 'aria-label': this.#t.pin, title: this.#t.pin, 'aria-pressed': 'false', html: icon('pin', 16) })
    const full = h('button', { type: 'button', 'aria-label': this.#t.fullScreen, title: this.#t.fullScreen, html: icon('maximize', 16) })
    const el = h('div', { class: 'tile novideo', 'data-id': id },
      video, avatar, state,
      h('div', { class: 'tools' }, pin, document.fullscreenEnabled && !this.#hidden('fullscreen') ? full : null),
      h('div', { class: 'label' },
        h('span', { class: 'mic', title: this.#t.muted, html: icon('micOff', 14) }),
        name,
        this.#hidden('network') ? null : h('span', { class: 'relay', title: this.#t.relayed, html: icon('route', 14) })))
    pin.addEventListener('click', () => this.#togglePin(id))
    full.addEventListener('click', () => { void el.requestFullscreen?.().catch(() => {}) })
    el.addEventListener('dblclick', () => this.#togglePin(id))
    const tile = { el, video, avatar, name, state, pin, full }
    this.#tiles.set(id, tile)
    this.#stage.append(el)
    return tile
  }

  #togglePin(id: string) {
    this.#pinned = this.#pinned === id ? null : id
    this.#layout()
  }

  // ---- layout -----------------------------------------------------------------------

  #layout() {
    if (this.#screen !== 'call') return
    const W = this.#stage.clientWidth
    const H = this.#stage.clientHeight
    if (!W || !H) return
    const sharingId = this.#order.find(id => this.#remotes.get(id)?.screenSharing) ?? null
    const result = computeLayout({
      width: W,
      height: H,
      selfId: SELF,
      remoteIds: this.#order,
      view: this.#view,
      pinnedId: this.#pinned,
      sharingId,
      selfSharing: this.#sharing,
      activeSpeakerId: this.#active
    })
    this.#layoutResult = result
    const small = result.arrangement === 'speaker'
    for (const [id, tile] of this.#tiles) {
      const r = result.rects.get(id)
      const hidden = !r
      tile.el.classList.toggle('offstage', hidden)
      if (r) Object.assign(tile.el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` })
      const isMain = id === result.mainId
      tile.el.classList.toggle('contain', isMain && result.arrangement !== 'solo')
      tile.el.classList.toggle('pip', id === result.pipId)
      tile.el.classList.toggle('small', (small && !isMain) || id === result.pipId)
      tile.el.classList.toggle('pinned', this.#pinned === id)
      tile.pin.setAttribute('aria-pressed', String(this.#pinned === id))
      tile.pin.title = this.#pinned === id ? this.#t.unpin : this.#t.pin
    }
    if (result.overflow) {
      const r = result.overflow.rect
      this.#more.hidden = false
      this.#more.textContent = `+${result.overflow.count}`
      this.#more.title = this.#t.showEverybody
      Object.assign(this.#more.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` })
    } else {
      this.#more.hidden = true
    }
    this.#updateBar()
  }

  #tickLevels() {
    const levels = this.#levels.read()
    this.#lastLevels = levels
    const now = Date.now()
    for (const [id, l] of levels) if (l > SPEAKING_LEVEL) this.#lastSpoke.set(id, now)
    const speaking = (id: string) => now - (this.#lastSpoke.get(id) ?? 0) < 450
    for (const [id, tile] of this.#tiles) tile.el.classList.toggle('speaking', speaking(id) && (id !== SELF || this.#micOn))

    // lobby meter and settings meter
    const self = levels.get(SELF) ?? 0
    const bars = this.#root.querySelectorAll<HTMLElement>('.meter i')
    bars.forEach((bar, k) => { bar.style.height = `${4 + Math.min(1, Math.max(0, self * 5 - k * 0.6)) * 14}px` })
    this.#root.querySelector('.meter')?.classList.toggle('live', self > SPEAKING_LEVEL)
    const lb = this.#root.querySelector<HTMLElement>('.levelbar i')
    if (lb) lb.style.width = `${Math.round(Math.min(1, self * 1.6) * 100)}%`

    // active speaker: the loudest remote; switch only when the current one has been quiet for a moment
    if (this.#screen !== 'call') return
    let loudest: string | null = null
    let max = SPEAKING_LEVEL
    for (const id of this.#order) {
      const l = levels.get(id) ?? 0
      if (l > max) {
        max = l
        loudest = id
      }
    }
    if (loudest && loudest !== this.#active && (!this.#active || now - (this.#lastSpoke.get(this.#active) ?? 0) > 1500)) {
      this.#active = loudest
      const r = this.#layoutResult
      if (r && r.arrangement === 'speaker' && !this.#pinned && r.mainId !== loudest) this.#layout()
    }
  }

  #tickClock() {
    if (this.#screen !== 'call') return
    const clock = this.#bar.querySelector('.clock')
    if (clock) clock.textContent = formatDuration((Date.now() - this.#joinedAt) / 1000)
  }

  // ---- building the DOM ----------------------------------------------------------

  #build() {
    // lobby
    this.#previewVideo = h('video', { autoplay: true, playsinline: true })
    this.#previewVideo.muted = true
    this.#previewVideo.playsInline = true
    this.#nameInput = h('input', { type: 'text', id: 'name', maxlength: '64', autocomplete: 'name', placeholder: DEFAULT_STRINGS.namePlaceholder })
    this.#nameInput.addEventListener('input', () => this.#updateLobby())
    this.#relayInput = h('input', { type: 'checkbox' })
    this.#lobby = h('div', { class: 'lobby' })
    this.#lobby.addEventListener('submit', (e) => {
      e.preventDefault()
      void this.join()
    })
    this.#buildLobby()

    // call
    this.#stage = h('div', { class: 'stage' })
    this.#more = h('button', { type: 'button', class: 'more', hidden: true })
    this.#more.addEventListener('click', () => {
      this.#view = 'grid'
      this.#pinned = null
      this.#layout()
    })
    this.#stage.append(this.#more)
    this.#banner = h('div', { class: 'banner', hidden: true })
    this.#alone = h('div', { class: 'alone', hidden: true })
    this.#toastBox = h('div', { class: 'toasts', 'aria-live': 'polite' })
    this.#panel = h('aside', { class: 'panel', hidden: true })
    this.#bar = h('div', { class: 'bar' })
    this.#callEl = h('div', { class: 'call', hidden: true },
      h('div', { class: 'body' }, h('div', { class: 'stagewrap' }, this.#stage, this.#banner, this.#alone, this.#toastBox), this.#panel),
      this.#bar)
    this.#buildBar()

    this.#ended = h('div', { class: 'ended', hidden: true })
    this.#modal = h('div', { class: 'modal', hidden: true })
    this.#modal.addEventListener('click', (e) => {
      if (e.target === this.#modal) this.#closeSettings()
    })
    this.#root.append(this.#lobby, this.#callEl, this.#ended, this.#modal)
  }

  /** Lobby parts, built once: the name field must never be moved while someone types. */
  #lb!: {
    avatar: HTMLElement, pname: HTMLElement, meter: HTMLElement, pbar: HTMLElement,
    chip: HTMLElement, heading: HTMLElement, description: HTMLElement, warn: HTMLElement,
    relay: HTMLElement, relayTitle: HTMLElement, relayHelp: HTMLElement, nameLabel: HTMLElement,
    error: HTMLElement, join: HTMLButtonElement, note: HTMLElement
  }

  #buildLobby() {
    const lb = {
      avatar: h('div', { class: 'avatar' }),
      pname: h('div', { class: 'pname' }),
      meter: h('div', { class: 'meter', 'aria-hidden': 'true' }, ...[0, 1, 2, 3, 4].map(() => h('i'))),
      pbar: h('div', { class: 'pbar' }),
      chip: h('span', { class: 'chip' }),
      heading: h('h2'),
      description: h('p', { class: 'muted' }),
      warn: h('div', { class: 'warn' }),
      relay: h('label', { class: 'check' }),
      relayTitle: h('b'),
      relayHelp: h('span', { class: 'muted' }),
      nameLabel: h('label', { for: 'name' }),
      error: h('div', { class: 'error' }),
      join: h('button', { type: 'submit', class: 'btn primary big' }),
      note: h('p', { class: 'note' })
    }
    this.#lb = lb
    lb.relay.append(this.#relayInput, h('span', {}, lb.relayTitle, h('br'), lb.relayHelp))
    const preview = h('div', { class: 'preview' }, this.#previewVideo, lb.avatar, lb.pname, lb.meter, lb.pbar)
    const form = h('form', { class: 'join' },
      h('div', { class: 'brand', hidden: true }),
      lb.chip, lb.heading, lb.description, lb.warn,
      h('div', { class: 'field' }, lb.nameLabel, this.#nameInput),
      lb.relay, lb.error, lb.join, lb.note)
    this.#lobby.append(preview, form)
  }

  #updateLobby() {
    const lb = this.#lb
    const joining = this.#screen === 'joining'
    const name = this.#nameInput.value.trim()
    const camOn = this.#camOn && !!this.#media?.videoTrack
    const t = this.#t
    const room = this.getAttribute('call-title') || this.getAttribute('room')
    const description = this.getAttribute('description')

    setAvatar(lb.avatar, name || t.you)
    lb.avatar.hidden = camOn
    this.#previewVideo.hidden = !camOn
    lb.pname.textContent = name || t.you
    lb.meter.hidden = !this.#micOn
    lb.nameLabel.textContent = t.yourName
    lb.relayTitle.textContent = t.forceRelay
    lb.relayHelp.textContent = t.forceRelayHelp

    const micBtn = ctl(this.#micOn ? 'mic' : 'micOff', this.#micOn ? t.micOffTip : t.micOnTip, () => void this.#toggleMic(), !this.#micOn ? 'off' : '')
    micBtn.hidden = this.#noMicrophone
    const camBtn = ctl(camOn ? 'video' : 'videoOff', camOn ? t.cameraOffTip : t.cameraOnTip, () => void this.#toggleCamera(), !camOn ? 'off' : '')
    camBtn.hidden = this.#noCamera
    const bgBtn = ctl('sparkles', t.backgroundTip, () => void this.#openSettings(), this.#background !== 'none' ? 'on' : '')
    bgBtn.hidden = !this.#effectsAvailable
    const setBtn = ctl('settings', t.settingsTip, () => void this.#openSettings())
    setBtn.hidden = this.#hidden('settings')
    micBtn.disabled = this.#busy === 'mic'
    camBtn.disabled = this.#busy === 'cam'
    lb.pbar.replaceChildren(micBtn, camBtn, bgBtn, setBtn)

    lb.chip.hidden = !room || this.#hidden('room')
    lb.chip.innerHTML = room ? `${icon('link', 13)} ${escapeHtml(room)}` : ''
    lb.heading.textContent = this.getAttribute('heading') || t.readyToJoin
    lb.description.hidden = !description
    lb.description.textContent = description ?? ''
    lb.warn.hidden = !this.#mediaNote
    lb.warn.innerHTML = this.#mediaNote ? `${icon('alert', 16)}<span>${escapeHtml(this.#mediaNote)}</span>` : ''
    lb.relay.hidden = !this.hasAttribute('relay-option')
    lb.error.hidden = !this.#error
    lb.error.innerHTML = this.#error ? `${icon('alert', 16)}<span>${escapeHtml(this.#error)}</span>` : ''

    lb.join.disabled = joining || !name
    const label = joining ? t.joining : t.joinNow
    if (lb.join.dataset.label !== label) {
      lb.join.dataset.label = label
      lb.join.replaceChildren(h('span', { html: joining ? `<span class="spin">${icon('loader', 18)}</span>` : icon('phone', 18) }), label)
    }
    this.#nameInput.disabled = joining
    lb.note.textContent = this.#noMicrophone ? t.watchNote : this.#media
      ? t.joinNote(this.#micOn, this.#noCamera ? null : camOn)
      : this.#mediaStarting ? t.startingMedia : t.mediaAsk
  }

  #buildBar() {
    this.#bar.replaceChildren()
    const left = h('div', { class: 'left' }, h('span', { class: 'brand', hidden: true }), h('span', { class: 'room' }), h('span', { class: 'sep' }), h('span', { class: 'clock' }))
    const center = h('div', { class: 'center' })
    const right = h('div', { class: 'right' })
    this.#bar.append(left, center, right)
  }

  #updateBar() {
    if (this.#screen !== 'call') return
    const [left, center, right] = [...this.#bar.children] as HTMLElement[]
    const t = this.#t
    const roomEl = left!.querySelector<HTMLElement>('.room')!
    roomEl.textContent = this.getAttribute('call-title') || (this.#call?.room ?? this.getAttribute('room') ?? '')
    roomEl.hidden = this.#hidden('room') && !this.getAttribute('call-title')
    left!.querySelector<HTMLElement>('.sep')!.hidden = roomEl.hidden || this.#hidden('timer')
    left!.querySelector<HTMLElement>('.clock')!.hidden = this.#hidden('timer')
    const camOn = this.#camOn && !!this.#media?.videoTrack
    const micBtn = ctl(this.#micOn ? 'mic' : 'micOff', this.#micOn ? t.mute : t.unmute, () => void this.#toggleMic(), this.#micOn ? '' : 'off')
    micBtn.disabled = this.#busy === 'mic' || !this.#media
    micBtn.hidden = this.#noMicrophone
    const camBtn = ctl(camOn || this.#sharing ? 'video' : 'videoOff', this.#sharing ? t.cameraPaused : camOn ? t.stopVideo : t.startVideo, () => void this.#toggleCamera(), camOn || this.#sharing ? '' : 'off')
    camBtn.disabled = this.#busy === 'cam' || !this.#media || this.#sharing
    camBtn.hidden = this.#noCamera
    const shareBtn = ctl(this.#sharing ? 'screenOff' : 'screen', this.#sharing ? t.stopPresenting : t.present, () => void this.#toggleScreen(), this.#sharing ? 'on' : '')
    shareBtn.hidden = !screenShareSupported() || this.#noCamera || this.#hidden('screen-share')
    shareBtn.disabled = this.#busy === 'screen' || !this.#media
    const leaveBtn = ctl('phoneOff', t.leave, () => this.leave(), 'leave')

    const peopleBtn = (extra = false) => {
      const b = ctl('users', t.people, () => this.#togglePanel(), this.#panelOpen ? 'on' : '')
      b.hidden = this.#hidden('people')
      b.append(h('span', { class: 'count', text: String(this.#remotes.size + 1) }))
      if (extra) {
        b.classList.add('extra')
        b.style.display = 'none'
      }
      return b
    }
    const inviteBtn = ctl('userPlus', t.invitePeople, () => this.#togglePanel(true), '')
    inviteBtn.hidden = !this.#inviteAvailable
    const arrangement = this.#layoutResult?.arrangement ?? 'solo'
    const toGrid = arrangement !== 'grid'
    const viewBtn = ctl(toGrid ? 'grid' : 'speaker', toGrid ? t.gridView : t.speakerView, () => {
      this.#view = toGrid ? 'grid' : 'speaker'
      this.#pinned = null
      this.#layout()
    })
    viewBtn.disabled = this.#remotes.size === 0
    viewBtn.hidden = this.#hidden('layout')
    const fs = !!document.fullscreenElement && (document.fullscreenElement === this)
    const fullBtn = ctl(fs ? 'minimize' : 'maximize', fs ? t.exitFullScreen : t.fullScreen, () => {
      if (fs) void document.exitFullscreen().catch(() => {})
      else void this.requestFullscreen?.().catch(() => {})
    })
    fullBtn.hidden = !document.fullscreenEnabled || this.#hidden('fullscreen')
    const settingsBtn = (extra = false) => {
      const b = ctl('settings', t.settings, () => void this.#openSettings())
      b.hidden = this.#hidden('settings') && !this.#effectsAvailable
      if (extra) {
        b.classList.add('extra')
        b.style.display = 'none'
      }
      return b
    }
    center!.replaceChildren(micBtn, camBtn, shareBtn, peopleBtn(true), settingsBtn(true), leaveBtn)
    right!.replaceChildren(inviteBtn, peopleBtn(), viewBtn, fullBtn, settingsBtn())
  }

  #renderBanner() {
    const b = this.#banner
    if (this.#screen === 'call' && this.#reconnecting) {
      b.replaceChildren(h('span', { class: 'spin', html: icon('loader', 16) }), h('span', { text: this.#t.reconnecting }))
      b.hidden = false
    } else if (this.#screen === 'call' && this.#sharing) {
      const stop = h('button', { type: 'button', class: 'btn small primary', text: this.#t.stopPresenting })
      stop.addEventListener('click', () => void this.#media?.stopScreenShare())
      b.replaceChildren(h('span', { html: icon('screen', 16) }), h('span', { text: this.#t.presentingBanner }), stop)
      b.hidden = false
    } else if (this.#screen === 'call' && this.#soundBlocked) {
      const on = h('button', { type: 'button', class: 'btn small primary', text: this.#t.turnOnSound })
      on.addEventListener('click', () => {
        this.#soundBlocked = false
        for (const [id, t] of this.#tiles) if (id !== SELF) this.#play(t.video)
        this.#renderBanner()
      })
      b.replaceChildren(h('span', { html: icon('volume', 16) }), h('span', { text: this.#t.soundPaused }), on)
      b.hidden = false
    } else {
      b.hidden = true
    }
  }

  // ---- invite --------------------------------------------------------------------

  get #inviteAvailable() {
    return !this.#hidden('invite') && !!(this.#inviteSource || this.getAttribute('invite-url') || this.#call?.options.publicKey)
  }

  async #loadInvite() {
    if (this.#invite || this.#inviteState !== 'idle' || !this.#inviteAvailable) return // after an error: only with "Try again"
    const attr = this.getAttribute('invite-url')
    const call = this.#call
    const source = this.#inviteSource ?? attr ?? (call?.options.publicKey ? () => call.createInviteLink() : undefined)
    if (typeof source === 'string') {
      this.#invite = { url: source }
      return
    }
    if (!source) return
    this.#inviteState = 'loading'
    this.#rerenderInvite()
    try {
      const res = await source()
      if (this.#call !== call) return // left meanwhile
      this.#invite = typeof res === 'string' ? { url: res } : { url: res.url, expiresAt: res.expiresAt ?? (res as { expires_at?: string }).expires_at ?? null }
      this.#inviteState = 'idle'
    } catch (err) {
      if (this.#call !== call) return
      console.warn('[turnix] could not create the invite link:', err)
      this.#inviteState = 'error'
    }
    this.#rerenderInvite()
  }

  #rerenderInvite() {
    this.#renderAlone()
    if (this.#panelOpen) this.#renderPanel()
  }

  #inviteBox(): HTMLElement {
    const t = this.#t
    if (!this.#invite) {
      if (this.#inviteState === 'error') {
        const retry = h('button', { type: 'button', class: 'btn small', text: t.tryAgain })
        retry.addEventListener('click', () => {
          this.#inviteState = 'idle'
          void this.#loadInvite()
        })
        return h('div', { class: 'invite' }, h('div', { class: 'error', text: t.inviteError }), retry)
      }
      return h('div', { class: 'invite' }, h('div', { class: 'note', html: `<span class="spin" style="display:inline-block;vertical-align:-3px">${icon('loader', 14)}</span> ${escapeHtml(t.creatingInvite)}` }))
    }
    const url = this.#invite.url
    const copy = h('button', { type: 'button', class: 'btn small primary' }, h('span', { html: icon('copy', 15) }), t.copyLink)
    copy.addEventListener('click', () => {
      void navigator.clipboard?.writeText(url).then(() => {
        copy.replaceChildren(h('span', { html: icon('check', 15) }), t.copied)
        setTimeout(() => copy.replaceChildren(h('span', { html: icon('copy', 15) }), t.copyLink), 1800)
      }, () => this.#toast(t.copyFailed))
    })
    const share = h('button', { type: 'button', class: 'btn small' }, h('span', { html: icon('share', 15) }), t.share)
    share.addEventListener('click', () => { void navigator.share?.({ title: t.shareTitle, url }).catch(() => {}) })
    share.hidden = typeof navigator.share !== 'function'
    const expires = this.#invite.expiresAt ? new Date(this.#invite.expiresAt) : null
    const linkText = h('span', { text: url.replace(/^https?:\/\//, ''), title: url })
    return h('div', { class: 'invite' },
      h('div', { class: 'linkrow' }, linkText),
      h('div', { class: 'actions' }, copy, share),
      h('div', { class: 'note', text: t.anyoneCanJoin(expires && !Number.isNaN(expires.getTime()) ? timeText(expires) : null) }))
  }

  #renderAlone() {
    const show = this.#screen === 'call' && this.#remotes.size === 0 && !this.#aloneDismissed
    this.#alone.hidden = !show
    if (!show) return
    const close = h('button', { type: 'button', class: 'iconbtn', 'aria-label': this.#t.close, html: icon('x', 16) })
    close.addEventListener('click', () => {
      this.#aloneDismissed = true
      this.#renderAlone()
    })
    if (this.#inviteAvailable) {
      void this.#loadInvite()
      this.#alone.replaceChildren(
        h('div', { class: 'head' }, h('h3', { text: this.#t.aloneTitle }), close),
        h('p', { class: 'note', style: 'margin:0', text: this.#t.aloneText }),
        this.#inviteBox())
    } else {
      this.#alone.replaceChildren(
        h('div', { class: 'head' }, h('h3', { text: this.#t.waitingTitle }), close),
        h('p', { class: 'note', style: 'margin:0', text: this.#t.waitingText }))
    }
  }

  // ---- people panel ---------------------------------------------------------------

  #togglePanel(forInvite = false) {
    this.#panelOpen = forInvite ? true : !this.#panelOpen
    this.#renderPanel()
    this.#updateBar()
    requestAnimationFrame(() => this.#layout())
  }

  #renderPanel() {
    this.#panel.hidden = !this.#panelOpen || this.#screen !== 'call'
    if (this.#panel.hidden) return
    const t = this.#t
    const close = h('button', { type: 'button', class: 'iconbtn', 'aria-label': t.close, html: icon('x', 18) })
    close.addEventListener('click', () => this.#togglePanel())
    const body = h('div', { class: 'pbody' })
    if (this.#inviteAvailable) {
      void this.#loadInvite()
      body.append(h('div', { class: 'invite' }, h('span', { class: 'label-sm', text: t.invitePeople }), this.#inviteBox()))
    }
    const list = h('ul', { class: 'people' })
    list.append(this.#personRow(t.selfName(this.#displayName), this.#displayName, this.#micOn, this.#camOn, this.#sharing, null, 'connected'))
    for (const id of this.#order) {
      const p = this.#remotes.get(id)
      if (p) list.append(this.#personRow(p.name, p.name, p.audioEnabled, p.videoEnabled, p.screenSharing, p.route, p.connectionState))
    }
    body.append(h('div', { class: 'invite' }, h('span', { class: 'label-sm', text: t.inTheCall(this.#remotes.size + 1) }), list))
    if (!this.#hidden('network')) body.append(h('div', { class: 'netinfo', text: this.#networkText() }))
    this.#panel.setAttribute('aria-label', t.people)
    this.#panel.replaceChildren(h('div', { class: 'phead' }, h('h3', { text: t.people }), close), body)
  }

  #personRow(label: string, name: string, mic: boolean, cam: boolean, screen: boolean, route: string | null, state: string): HTMLElement {
    const circle = h('span', { class: 'circle' })
    setCircle(circle, name)
    const t = this.#t
    const network = !this.#hidden('network')
    const sub = screen ? t.presenting : state === 'connected' ? (network && route === 'relay' ? t.viaTurn : network && route === 'direct' ? t.direct : '') : this.#connectionText(state)
    return h('li', { class: 'person' }, circle,
      h('div', { class: 'who' }, h('div', { text: label }), sub ? h('small', { text: sub }) : null),
      h('div', { class: 'ico' },
        h('span', { class: mic ? '' : 'bad', title: mic ? t.micIsOn : t.muted, html: icon(mic ? 'mic' : 'micOff', 16) }),
        h('span', { class: cam || screen ? '' : 'bad', title: screen ? t.presenting : cam ? t.cameraIsOn : t.cameraIsOff, html: icon(screen ? 'screen' : cam ? 'video' : 'videoOff', 16) })))
  }

  #networkText(): string {
    const call = this.#call
    if (!call) return ''
    const parts: string[] = []
    const turn = call.iceServers.flatMap(s => [s.urls].flat()).find(u => /^turns?:/.test(u))
    const host = turn ? /^turns?:([^:?]+)/.exec(turn)?.[1] : null
    parts.push(host ? this.#t.turnServer(host) : this.#t.noTurn)
    if (call.options.iceTransportPolicy === 'relay') parts.push(this.#t.relayForced)
    const relayed = [...this.#remotes.values()].filter(p => p.route === 'relay').length
    if (this.#remotes.size) parts.push(this.#t.relayedCount(relayed, this.#remotes.size))
    return parts.join(' · ')
  }

  // ---- settings dialog --------------------------------------------------------------

  async #openSettings() {
    if (!this.#media) await this.#startMedia()
    this.#settingsOpen = true
    this.#modal.hidden = false
    this.#unwatchDevices?.()
    try {
      this.#unwatchDevices = LocalMedia.onDevicesChanged(() => void this.#renderSettings())
    } catch {
      this.#unwatchDevices = undefined
    }
    await this.#renderSettings()
  }

  #closeSettings() {
    this.#settingsOpen = false
    this.#modal.hidden = true
    this.#unwatchDevices?.()
    this.#unwatchDevices = undefined
  }

  async #renderSettings() {
    if (!this.#settingsOpen) return
    let devices: DeviceList = { microphones: [], cameras: [], speakers: [] }
    try {
      devices = await LocalMedia.listDevices()
    } catch {
      // no device access: empty lists
    }
    const m = this.#media
    const t = this.#t
    const select = (label: string, list: { deviceId: string, label: string }[], current: string | null, onChange: (id: string | null) => Promise<void> | void, disabled = false) => {
      const s = h('select', { disabled: disabled || list.length === 0 })
      s.append(h('option', { value: '', text: t.systemDefault }))
      list.forEach((d, k) => s.append(h('option', { value: d.deviceId, text: d.label || `${label} ${k + 1}` })))
      s.value = current && list.some(d => d.deviceId === current) ? current : ''
      s.addEventListener('change', () => {
        void Promise.resolve(onChange(s.value || null)).catch((err: Error) => this.#toast(t.couldNotSwitch(this.#describe(err))))
      })
      return h('div', { class: 'field' }, h('label', { text: label }), s)
    }
    const close = h('button', { type: 'button', class: 'iconbtn', 'aria-label': t.close, html: icon('x', 18) })
    close.addEventListener('click', () => this.#closeSettings())
    const done = h('button', { type: 'button', class: 'btn primary', text: t.done })
    done.addEventListener('click', () => this.#closeSettings())

    const proc = m?.audioProcessing
    const check = (key: keyof AudioProcessing, label: string) => {
      const input = h('input', { type: 'checkbox' })
      input.checked = proc?.[key] ?? true
      input.disabled = !m
      input.addEventListener('change', () => {
        void m?.setAudioProcessing({ [key]: input.checked }).then(() => savePrefs(m, this.#speakerId))
      })
      return h('label', { class: 'check' }, input, h('span', { text: label }))
    }

    // background effects: three choices
    let background: HTMLElement | null = null
    if (this.#effectsAvailable) {
      const choices: [Background, string][] = [['none', t.bgNone], ['blur', t.bgBlur], ['strong', t.bgStrong]]
      const seg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': t.background })
      for (const [value, label] of choices) {
        const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(this.#background === value), disabled: this.#bgBusy }, h('span', { class: `swatch ${value}` }), label)
        b.addEventListener('click', () => void this.#setBackground(value))
        seg.append(b)
      }
      const cameraOff = !this.#media?.videoTrack || this.#sharing
      background = h('div', { class: 'field' }, h('span', { class: 'label-sm', text: t.background }), seg,
        this.#bgBusy ? h('p', { class: 'note', html: `<span class="spin" style="display:inline-block;vertical-align:-3px">${icon('loader', 14)}</span> ${escapeHtml(t.bgLoading)}` }) : null,
        !this.#bgBusy && cameraOff && this.#background !== 'none' ? h('p', { class: 'note', text: t.bgCameraOff }) : null)
    }
    const devicesHidden = this.#hidden('settings')

    this.#modal.replaceChildren(h('div', { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t.settings },
      h('div', { class: 'dhead' }, h('h3', { text: t.settings }), close),
      background,
      devicesHidden ? null : select(t.microphone, devices.microphones, m?.microphoneId ?? null, async (id) => {
        await m?.setMicrophone(id)
        if (m) savePrefs(m, this.#speakerId)
        this.#refreshSelf()
      }, !m),
      devicesHidden ? null : h('div', { class: 'levelbar', title: t.micLevel }, h('i')),
      this.#noCamera || devicesHidden
        ? null
        : select(t.camera, devices.cameras, m?.cameraId ?? null, async (id) => {
          await m?.setCamera(id)
          if (m) savePrefs(m, this.#speakerId)
          this.#refreshSelf()
        }, !m || this.#sharing),
      devicesHidden
        ? null
        : speakerSelectionSupported()
        ? select(t.speaker, devices.speakers, this.#speakerId, async (id) => {
          this.#speakerId = id
          if (m) savePrefs(m, id)
          for (const [tid, t] of this.#tiles) if (tid !== SELF) await setAudioOutput(t.video, id)
        })
        : h('p', { class: 'note', text: t.speakerUnsupported }),
      devicesHidden
        ? null
        : h('div', { class: 'field' }, h('span', { class: 'label-sm', text: t.micProcessing }),
          check('noiseSuppression', t.noiseSuppression),
          check('echoCancellation', t.echoCancellation),
          check('autoGainControl', t.autoGain)),
      h('div', { class: 'actions', style: 'justify-content:flex-end' }, done)))
  }

  // ---- misc ---------------------------------------------------------------------------

  #toast(text: string) {
    const t = h('div', { class: 'toast', text })
    this.#toastBox.append(t)
    while (this.#toastBox.children.length > 3) this.#toastBox.firstElementChild?.remove()
    setTimeout(() => t.remove(), 3500)
  }

  #renderEnded() {
    const lost = this.#endReason === 'connection_lost'
    const t = this.#t
    const rejoin = h('button', { type: 'button', class: 'btn primary big' }, h('span', { html: icon('phone', 18) }), t.rejoin)
    rejoin.addEventListener('click', () => void this.join(this.#displayName))
    const lobby = h('button', { type: 'button', class: 'btn big', text: t.backToLobby })
    lobby.addEventListener('click', () => {
      this.#error = ''
      this.#setScreen('lobby')
      if (!this.hasAttribute('no-preview')) void this.#startMedia()
    })
    this.#ended.replaceChildren(
      h('h2', { text: lost ? t.lostTitle : t.leftTitle }),
      h('p', { class: 'muted', style: 'margin:0', text: lost ? (this.#lostCode === 'room_full' || this.#lostCode === 'unauthorized' ? this.#errorText(this.#lostCode) : t.lostText) : t.inCallFor(formatDuration(this.#callSeconds)) }),
      h('div', { class: 'actions', style: 'justify-content:center' }, rejoin, lobby))
  }

  #describe(err: Error): string {
    switch (err.name) {
      case 'NotAllowedError': return this.#t.blocked
      case 'NotFoundError': return this.#t.notFound
      case 'NotReadableError': return this.#t.inUse
      default: return err.message || err.name
    }
  }

  #connectionText(state: string): string {
    if (state === 'failed') return this.#t.couldNotConnect
    if (state === 'disconnected') return this.#t.reconnecting
    if (state === 'closed') return this.#t.disconnected
    return this.#t.connecting
  }

  #emit(type: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }))
  }

  #onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (this.#settingsOpen) this.#closeSettings()
      else if (this.#panelOpen) this.#togglePanel()
      return
    }
    if (this.#screen !== 'call' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return
    const key = e.key.toLowerCase()
    if (key === 'd') {
      e.preventDefault()
      void this.#toggleMic()
    } else if (key === 'e') {
      e.preventDefault()
      void this.#toggleCamera()
    }
  }

  #onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (this.#screen === 'call') e.preventDefault()
  }

  #onFullscreen = () => {
    if (this.#screen !== 'call') return
    this.#updateBar()
    requestAnimationFrame(() => this.#layout())
  }
}

// ---- helpers ----------------------------------------------------------------------

type Child = Node | string | null | undefined | false
type Props = Record<string, string | boolean | undefined>

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue
    if (key === 'class') el.className = String(value)
    else if (key === 'text') el.textContent = String(value)
    else if (key === 'html') el.innerHTML = String(value)
    else if (key === 'hidden') el.hidden = true
    else if (key === 'disabled') (el as HTMLButtonElement).disabled = true
    else if (key === 'value') (el as HTMLInputElement).value = String(value)
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  for (const child of children) if (child) el.append(child)
  return el
}

/** Round control button with a tooltip. */
function ctl(name: IconName, tip: string, onClick: () => void, variant: '' | 'off' | 'on' | 'leave' = ''): HTMLButtonElement {
  const b = h('button', { type: 'button', class: `ctl ${variant}`.trim(), 'aria-label': tip, 'data-tip': tip, html: icon(name, 20) })
  if (variant === 'off' || variant === 'on') b.setAttribute('aria-pressed', String(variant === 'on'))
  b.addEventListener('click', onClick)
  return b
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const s = parts.length > 1 ? parts[0]!.charAt(0) + parts[parts.length - 1]!.charAt(0) : (parts[0] ?? '?').slice(0, 1)
  return s.toUpperCase() || '?'
}

function colorFor(name: string): string {
  let n = 0
  for (const c of name) n = (n * 31 + c.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[n % AVATAR_COLORS.length]!
}

function setCircle(circle: HTMLElement, name: string) {
  circle.textContent = initials(name)
  circle.style.background = colorFor(name)
}

function setAvatar(avatar: HTMLElement, name: string) {
  let circle = avatar.firstElementChild as HTMLElement | null
  if (!circle) {
    circle = h('span', { class: 'circle' })
    avatar.append(circle)
  }
  setCircle(circle, name)
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const two = (n: number) => String(n).padStart(2, '0')
  return hh ? `${hh}:${two(mm)}:${two(ss)}` : `${two(mm)}:${two(ss)}`
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]!)
}

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // storage blocked
  }
}

function loadPrefs(): Prefs {
  try {
    return JSON.parse(safeGet(PREFS_KEY) ?? '{}') as Prefs
  } catch {
    return {}
  }
}

function savePrefs(m: LocalMedia, speakerId: string | null, extra: Partial<Prefs> = {}) {
  const old = loadPrefs()
  safeSet(PREFS_KEY, JSON.stringify({
    ...old,
    microphoneId: m.microphoneId ?? old.microphoneId,
    cameraId: m.cameraId ?? old.cameraId,
    speakerId,
    audioProcessing: m.audioProcessing,
    ...extra
  } satisfies Prefs))
}
