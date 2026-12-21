# turnix-calls-sdk

Video and audio calls for websites and web apps, with [Turnix](https://turnix.io): hosted
signaling, automatic TURN fallback and a finished call window. The SDK and signaling are free;
only TURN relay traffic counts towards your plan.

- **`<turnix-call>`**: a complete call window as one HTML element: lobby, grid and speaker view,
  screen sharing, invite link, device settings, background blur.
- **`TurnixCall`**: the headless SDK for your own call screen: rooms, participants, media, app
  messages.
- **`LocalMedia`**: camera, microphone, device switching and screen sharing.

Calls are peer-to-peer (mesh), made for one-to-one and small groups. Your Turnix plan sets how
many people fit in a call and how many calls run at the same time (Free: 3 people, 2 calls;
Basic: 10 and 20; no limit from Startup).
No dependencies, TypeScript types included. For Flutter apps there is
[`turnix_calls`](https://pub.dev/packages/turnix_calls).

## Install

```bash
npm install turnix-calls-sdk
```

You need a Turnix project with Calls turned on (dashboard: **Calls → Calls setup**).

## Quick start

The call window, without a backend. For development and testing only: anyone on your website
who knows the room name can join.

```ts
import 'turnix-calls-sdk/ui'   // registers <turnix-call>
```

```html
<turnix-call public-key="tpk_…" room="my-first-room" style="height: 600px"></turnix-call>
```

For production your backend issues a join token per user, and nobody else gets in: see
[Usage](#usage) for the SDK and [The call window](#the-call-window-turnix-call-turnix-calls-sdkui)
for the element.

Guides and the API reference: <https://turnix.io/docs/calls>. For coding agents (Claude Code,
Cursor, …): <https://turnix.io/agents.md>.

## Usage

```ts
import { TurnixCall } from 'turnix-calls-sdk'

// Your backend gets a join token from Turnix (never put your API token in the browser):
//   POST https://turnix.io/api/v1/callsdk/tokens  (Authorization: Bearer <project API token>)
//   { "room": "daily-standup", "user_id": "u_42", "name": "Alice" }  ->  { "token", "signaling_url", … }
// When Turnix refuses, log its status, `error` and `code` there: they name the setup problem.
async function getCallToken() {
  const response = await fetch('/my-backend/call-token?room=daily-standup')
  if (!response.ok) throw new Error('Could not start the call') // neutral for users; the cause is in your server log
  return response.json() as Promise<{ token: string, signaling_url: string }>
}

const localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
const { token, signaling_url } = await getCallToken()

const call = new TurnixCall({
  signalingUrl: signaling_url,
  tokenProvider: getCallToken, // asked again for every automatic reconnect
  // TURN: leave iceServers unset. Every participant gets its own Turnix TURN
  // credentials on join (nearest region). Set it only to use your own STUN/TURN servers.
  // iceServers: [{ urls: 'turn:turn.example.com:3478', username: '…', credential: '…' }]
})

call.on('participantJoined', p => console.log(`${p.name} joined`))
call.on('participantUpdated', p => {
  // p.stream: MediaStream | null, p.connectionState: 'new' | 'connecting' | 'connected' | …
  // p.audioEnabled / p.videoEnabled: mute state announced by that participant
  // p.route: 'direct' | 'relay' (through TURN) once connected, else null
  videoFor(p.id).srcObject = p.stream
})
call.on('participantLeft', p => removeVideo(p.id))
call.on('error', err => console.warn(err.code, err.message))

const { self, participants } = await call.join('daily-standup', { token, localStream })

call.setMicrophoneEnabled(false) // mute; others get audioEnabled: false
call.setCameraEnabled(false)     // black video; others get videoEnabled: false
call.leave()
```

### API

`new TurnixCall(options)`

| Option               | Type                       | Default                    |                                                        |
|----------------------|----------------------------|----------------------------|--------------------------------------------------------|
| `signalingUrl`       | `string`                   |                            | `signaling_url` from the token response. Not needed with `publicKey` |
| `tokenProvider`      | `() => Promise<CallToken>` |                            | Gets a fresh join token from your backend; called for every reconnect (see [Reconnecting](#reconnecting)) |
| `publicKey`          | `string`                   |                            | No backend: the project's public key (see [Without a backend](#without-a-backend-client-only-mode)) |
| `apiUrl`             | `string`                   | `https://turnix.io/api/v1` | Turnix API, used with `publicKey`                      |
| `reconnectTimeoutMs` | `number`                   | 5 minutes                  | How long to try to get back into a call                |
| `iceServers`         | `RTCIceServer[]`           | Turnix TURN                | Your own STUN/TURN servers                             |
| `iceTransportPolicy` | `'all' \| 'relay'`         | `'all'`                    | `'relay'` forces TURN                                  |

`call.join(room, { token?, name?, localStream? })` resolves with
`{ self, participants, turnAvailable }` or rejects with a `TurnixCallError` (see [Errors](#errors)). Without `localStream` you join
receive-only.

Participants have `userId` (the `user_id` your backend put into their token,
else `null`) so you can map them to your users. A display name in the token
wins over `name`. `role` and `canTalk`: see [Roles](#roles-publisher-and-viewer).

Mute state: a participant's `audioEnabled`/`videoEnabled` is what they
announce. It starts from their tracks at join (no mic = `false`) and changes
with `setMicrophoneEnabled`/`setCameraEnabled`. Late joiners see it right away.

Properties: `state` (`'idle' | 'connecting' | 'joined' | 'reconnecting' | 'left'`), `room`,
`self`, `participants`, `localStream`, `iceServers` (in use for this join),
`turnAvailable` (see [No TURN server](#no-turn-server)).

Events: `stateChanged`, `participantJoined`, `participantLeft`,
`participantUpdated` (stream, connection or mute state), `selfUpdated` (your own
mute state), `message` (app data, see below), `error` (see [Errors](#errors)), `warning` (see [No TURN server](#no-turn-server)). `on()` returns an
unsubscribe function. Participant objects are snapshots; use the latest one.

`leave()` does not stop your camera/mic tracks; stop them yourself when done.

## Roles: publisher and viewer

For rooms where some only watch, your backend asks for the join token with a role:

```json
{ "room": "cam-1", "user_id": "u_42", "role": "viewer", "can_talk": true }
```

| Role | Sends | Connected to |
|---|---|---|
| `publisher` (default) | audio and video | everybody |
| `viewer` | nothing | publishers only |
| `viewer` with `can_talk` | audio | publishers only |

`participant.role` is `'publisher'` or `'viewer'`, and `participant.canTalk` tells whether they may
send audio. The same is on `call.self`. Viewers don't see each other: they are not in each other's
`participants` and get no messages from each other. If viewers should know how many are watching, let the
publisher tell them with `sendMessage`. Viewers count towards the size of the room.

A viewer can join with a camera and microphone, but the call does not send them. Better not to ask for them at all:

```ts
const media = mayTalk ? await LocalMedia.create({ audio: true, video: false }) : undefined
await call.join(room, { token, localMedia: media })
```

The role cannot be changed in the browser: it is in the signed token, the signaling server turns a
viewer's offers into "receives only", and the SDK of the other side refuses their media.

## Errors

`join()` rejects with a `TurnixCallError`, `sendMessage()` throws one, and the `error` event reports
the rest. It has

- `code`: what happened, see the table;
- `message`: details **for developers**, in English. Log it, don't show it to end users;
- `retryable`: `true` when trying again after a pause can help by itself.

```ts
try {
  await call.join(room, { localMedia })
} catch (err) {
  console.warn('[turnix]', err.code, err.message)                // for you
  showError(TEXTS[err.code] ?? 'The call could not be started.') // for your users
  if (err.retryable) showRetryButton()
}
```

| Code | When | What it means | What to tell the end user | Retry? |
|---|---|---|---|---|
| `unauthorized` | `join()`, reconnecting | Turnix refused: the token is missing, expired or for another room, or the website or app is not allowed for the project. Client-only mode: public key unknown or turned off. `message` says which | "You can't join this call right now." | No, except once with a **new token**. Everything else is a setup mistake: look in the dashboard (Calls setup) |
| `room_full` | `join()`, reconnecting | The room has reached its number of participants (your plan's limit, or a lower one set for the room) | "This call is full." | Not automatically. Offer a button: somebody may leave |
| `invalid_room` | `join()` | The room name is not allowed (a-z, 0-9, `-`, `_`, max 64). Client-only mode: or another field was refused | "The call could not be started." | No: fix the room name |
| `rate_limited` | `join()` | Your plan's limit of calls at the same time is reached. Client-only mode also: too many joins in a short time | "Too many people are joining right now. Please try again in a minute." | Yes, after a minute |
| `rate_limited` | `error` event | Too many `sendMessage` (20 at once, then 10 per second); that message was not delivered | Nothing | Yes, send it again more slowly. The call goes on |
| `connection_failed` | `join()` | Turnix or the signaling server cannot be reached or does not answer, or `tokenProvider` failed (see `cause`) | "Could not connect. Check your internet connection and try again." | Yes, after a few seconds |
| `connection_lost` | `error` event | The call is over: the connection was lost and automatic reconnecting did not work. `cause` has the last error | `cause.code` `room_full` or `unauthorized`: as above. Otherwise "The connection was lost." and a button to join again | See `retryable`: yes, unless `cause` cannot recover. The SDK has already tried for 5 minutes |
| `connection_lost` | `sendMessage()` | No connection right now (`state` is `reconnecting`). The call is not over | Nothing, or "Reconnecting…" | Yes, when `state` is `joined` again |
| `connection_lost` | `join()` | The connection broke while joining | As `connection_failed` | Yes, after a few seconds |
| `invalid_state` | `join()`, `sendMessage()` | Used at the wrong moment: joining twice, sending outside a call, `leave()` during `join()`, or an option is missing | Nothing | No: a mistake in the app (or the user left) |
| `bad_message` | `sendMessage()`, rarely `join()` | The data is not JSON, or the server did not understand a message | Nothing | No: a mistake in the app |
| `message_too_large` | `sendMessage()` | More than 4096 bytes of JSON | Nothing | No: send less |
| `unknown_peer` | `error` event | The participant in `to` is not in the room any more; the message was not delivered | Nothing | No. The call goes on |
| `peer_error` | `error` event | The connection to one participant had a problem (see `cause`). The call goes on | Nothing; show the `connectionState` of that participant instead | No: the SDK repairs connections itself |
| `already_joined`, `not_joined` | `error` event | The server and the SDK disagree about being in a room. Should not happen | Nothing | No: please report it |

Only `connection_lost` as an `error` event ends a call. "One participant cannot be reached" is not
an error: that participant's `connectionState` is `failed`.

### No TURN server

When a project has no active plan or its data allowance is used up, or when Turnix has no TURN server
to offer, people still join, but without TURN. Most then connect directly; those behind strict
firewalls (offices, some mobile networks) may see and hear nobody. The app finds out in three ways:

```ts
call.on('warning', (w) => {                    // register before join()
  if (w.code === 'no_turn') report(w.message)  // tell yourself or your admin, not the end user
})
const { turnAvailable } = await call.join(room, { localMedia })
call.turnAvailable                             // at any time during the call
```

The warning also comes when TURN ends during a call (the credentials ran out and there were no new
ones); the SDK keeps trying to get some. It is about your own side: two people can connect if at least one of them has TURN. With
your own `iceServers`, it means that there is no `turn:` address in them.

To fix it, look at the plan in the dashboard (Organization → Billing). The reason is deliberately
not sent to browsers; it is in the signaling server's log.

## Reconnecting

When the signaling connection is lost (network change, server restart), the SDK rejoins by
itself: `state` becomes `reconnecting`, then `joined` again. Audio and video that flow peer to
peer keep running, participants stay in the list, and ids stay the same. Join tokens are
short-lived, so give it a way to get new ones:

```ts
const call = new TurnixCall({ tokenProvider: () => fetch('/api/call-token', { method: 'POST' }).then(r => r.json()) })
await call.join(room, { localMedia })   // the first token comes from tokenProvider too
call.on('stateChanged', state => showBanner(state === 'reconnecting'))
```

`tokenProvider` returns `{ token, signalingUrl? }` and is called for every rejoin. When it throws,
it is asked again later; throw `new TurnixCallError('unauthorized', …)` to end the call instead.
Not needed with `publicKey`. Without either, the token from `join()` is used again, which works
only until it expires.

Attempts are 0.5 s to 10 s apart, for up to 5 minutes (`reconnectTimeoutMs`; `Infinity` for
devices that run unattended, `0` to turn it off). Errors that would come again (`unauthorized`,
`room_full`, `invalid_room`) end it at once. When it did not work out, `state` is `left` and the
`error` event reports `connection_lost`, with the last error in `cause`.

Needs a signaling server that knows `session` (an older one still works: you get back in, but
with new ids and new connections).

## App messages (`sendMessage`)

Send JSON data to the other participants, e.g. remote control or status:

```ts
call.on('message', (participant, data) => console.log(participant.name, data))  // register before join()

call.sendMessage({ type: 'battery', level: 80 })                  // everybody else in the room
call.sendMessage({ type: 'torch', on: true }, { to: camera.id })  // one participant
```

Messages go through the signaling server, up to 4 KB each (4096 bytes of JSON), 20 at once
and then 10 per second per participant. They are not stored: late joiners don't get earlier
ones (send the current status on `participantJoined`). Participant ids change on every `join()`;
an automatic reconnect keeps them.

Errors (see [Errors](#errors)): `sendMessage` throws `invalid_state` (not in a call), `bad_message`
(not JSON), `message_too_large`, `connection_lost` (also while reconnecting). The `error` event reports `rate_limited` and
`unknown_peer` (`to` is not in the room). The message is then not delivered; the call goes on.

`data` is untrusted: any participant can send anything. Check its shape, and check
`participant.userId` (from the join token) before obeying a command.

## Without a backend (client-only mode)

With the project's public key (Turnix dashboard: **Calls → Calls setup**) no backend and no
join token are needed. The key only works from the websites listed for it, and everyone
joins as a guest. **For development and testing only**: anyone who knows a room name can join. In production, issue join tokens from your backend instead.

```ts
const call = new TurnixCall({ publicKey: 'tpk_…' })
await call.join('my-first-room', { name: 'Alice', localMedia: media })
const { url, expiresAt } = await call.createInviteLink()   // for others: opens the call on Turnix's join page
```

Everybody in the room gets the same link, and a new one works for 24 hours. Whoever has it can
join, also from outside the listed websites.

Or without any code, as an HTML element with a finished call window:

```html
<script type="module" src="https://turnix.io/embed/v1/turnix-call.js"></script>
<turnix-call public-key="tpk_…" room="my-first-room"></turnix-call>
```

## The call window (`<turnix-call>`, `turnix-calls-sdk/ui`)

The finished UI of the SDK, the same one the Turnix dashboard and share links use:

- lobby with camera preview, mic level, device check and name;
- speaker view (whoever speaks, or a shared screen, is big; the rest in a strip), grid view,
  and in one-to-one calls the other person full size with you in a corner;
- pin a person, full screen per person or for the whole call;
- screen sharing (desktop browsers), "who is speaking" ring, mute and relay indicators;
- people panel with the invite link, offered only once you are in the call;
- settings for microphone, camera, speaker and noise suppression; toasts when people join or leave;
- keyboard: Ctrl/⌘+D mute, Ctrl/⌘+E camera, Esc closes panels.

From a bundle (React, Vue, …): `import 'turnix-calls-sdk/ui'` registers the element. With join
tokens from your backend set a function instead of `public-key`:

```ts
import 'turnix-calls-sdk/ui'

const el = document.querySelector('turnix-call')!
el.tokenProvider = async (name) => {
  const res = await fetch('/api/call-token', { method: 'POST', body: JSON.stringify({ name }) })
  if (!res.ok) throw new Error('The call could not be started.') // shown to the person; log the cause on your server
  return res.json()
}
el.inviteLink = 'https://example.com/call/standup'   // or an async function returning { url, expiresAt }
el.addEventListener('turnix-left', () => router.push('/'))
```

| Attribute | |
|---|---|
| `public-key`, `room` | Client-only mode (development and testing) |
| `token`, `signaling-url` | A join token you already have |
| `name`, `autojoin`, `audio-only` | Pre-filled name, join right away, no camera |
| `viewer` | For people with the role `viewer`: don't ask for camera and microphone. `viewer="talk"`: only for the microphone |
| `heading`, `description` | Lobby texts |
| `invite-url` | Link for "Invite people" (or the `inviteLink` property). With `public-key` Turnix creates one by itself; `hide="invite"` leaves it out |
| `relay-option`, `force-relay` | "Force TURN relay" switch in the lobby / always relay |
| `no-preview` | Don't open the camera before the user clicks something |
| `theme` | `dark` (default), `light` or `auto` (follows the system) |
| `logo`, `brand` | Your logo (image URL) and name, in the lobby and the call bar |
| `call-title` | Shown in the call bar instead of the room name |
| `hide` | Leave parts out, space-separated: `screen-share invite people layout fullscreen settings effects room timer network` |
| `effects-url`, `effects-model-url` | Self-host the files for background blur (see below) |

Texts: every text can be replaced, e.g. to translate the window. The full list with the
defaults is `DEFAULT_STRINGS` in `src/ui/strings.ts`:

```ts
el.strings = { joinNow: 'Beitreten', yourName: 'Dein Name', joined: name => `${name} ist beigetreten` }
```

Background blur is in the settings (and the ✨ button in the lobby): none, blur or strong blur,
remembered per browser. It uses the effects module below and is hidden where the browser can't
run it.

Events: `turnix-joined`, `turnix-left`, `turnix-state`, `turnix-error` (`{ code, message, retryable }`:
`message` is for developers, the window shows the person a text from `strings`), `turnix-warning`
(`{ code: 'no_turn', message }`, see [No TURN server](#no-turn-server)), `turnix-connection`
(`{ state: 'reconnecting' | 'connected' }`; the window shows it by itself). Methods: `join(name?)`,
`leave()`, `close()`. Theme: `--turnix-accent`, `--turnix-bg`, `--turnix-fg`, `--turnix-tile`,
`--turnix-radius`. Local example: `npm run example` → `/examples/ui/?room=test` (open it in two tabs).

Code: `src/ui/` (`call-element.ts`, `layout.ts` with the tile geometry, `levels.ts`, `styles.ts`,
`icons.ts` from Lucide). `npm run pack:embed` copies the build to the Rails app, which serves it
under `/embed/v1/` (including `ui/`); `npm run pack:dashboard` updates the dashboard's copy.

## Background effects (`turnix-calls-sdk/effects`)

Optional. The core SDK has only the hook (`LocalMedia.setVideoEffect`); this module brings
background blur and background pictures:

```ts
import { backgroundBlur, backgroundImage } from 'turnix-calls-sdk/effects'

await media.setVideoEffect(backgroundBlur())             // or backgroundBlur('strong'), backgroundBlur(12)
await media.setVideoEffect(backgroundImage('/office.jpg'))
await media.setVideoEffect(null)                          // plain camera
```

The call sends the processed picture automatically and keeps it through camera switches;
screen sharing is never processed. Nothing is downloaded until an effect starts. Then
MediaPipe's selfie segmentation (Google, Apache-2.0) finds the person in every frame, in the
browser: about 5 MB the first time (compressed; from `cdn.jsdelivr.net` and
`storage.googleapis.com`), cached after that. Sites with a strict Content-Security-Policy, or that
don't want those requests, host the files themselves and pass `mediapipeUrl` / `modelUrl`
(element: `effects-url` / `effects-model-url`). Slow machines drop frames instead of freezing.
Your own effect: anything with `start(track) → Promise<track>` and `stop()` (`VideoEffect`).
Example: `npm run example` → `/examples/effects/`.

## Camera, microphone and devices (`LocalMedia`)

```ts
import { LocalMedia, setAudioOutput } from 'turnix-calls-sdk'

const media = await LocalMedia.create({ audio: true, video: true })   // missing devices don't throw: see media.errors
preview.srcObject = media.stream                                     // one stream for its whole life
await call.join('standup', { token, localMedia: media })             // the call follows device changes

const { microphones, cameras, speakers } = await LocalMedia.listDevices()
await media.setMicrophone(microphones[1].deviceId)   // during the call too, no reconnect
await media.setCamera(cameras[0].deviceId)
await media.setVideo(false)                           // camera fully off (light off); setVideo(true) back on
await media.setAudioProcessing({ noiseSuppression: false })  // echoCancellation / noiseSuppression / autoGainControl
const stop = media.watchAudioLevel(level => meter.value = level)  // 0..1, ~10x per second
await setAudioOutput(remoteVideoElement, speakers[0].deviceId)    // speaker (where the browser supports it)
LocalMedia.onDevicesChanged(refreshMyDeviceList)
media.stop()                                          // release camera and microphone
```

A muted microphone stays muted after switching devices. Without `LocalMedia`,
`call.replaceTrack(kind, track)` does the same for your own tracks.

Connection reports: whenever a connection to another participant comes up or
fails, the SDK sends a short report to the signaling server (state, time to
connect, direct or TURN relay, candidate types, round-trip time; read from
`getStats()`, no IPs, no media). Turnix shows these per call in the dashboard.

## Development

Node 22.18 or newer (the tests and scripts run TypeScript directly).

```bash
npm install
npm run build        # -> dist/
npm test             # Node tests against the real signaling server (fake WebRTC)
npm run test:e2e     # 3 real Chromium tabs, real WebRTC (needs Playwright Chromium)
npm run test:e2e:roles  # viewers, and a modified client that sends anyway
npm run typecheck
```

Publishing: `npm publish` runs the type check, the tests and a clean build first
(`prepublishOnly`). Bump the version in `package.json` and `src/version.ts` together.

The tests import the signaling server from the sibling folder
`../turnix-signaling-server` (run `npm install` there too).

For the e2e test: `npx playwright-core install chromium` (or set
`CHROMIUM_PATH` to an installed Chrome/Chromium).

Long calls: `npm run test:e2e:long` runs relayed calls for hours against a real TURN server
(`HOURS`, `TURN_HOST`, `TURN_SECRET`; see the top of `test/e2e/long-call.e2e.ts`). The quick
version with short-lived credentials is part of `npm test`.

## Try the example

Two terminals:

```bash
cd ../turnix-signaling-server && npm start     # ws://localhost:8787/v1
cd turnix-call-sdk-web && npm run example        # http://localhost:8788/
```

Open <http://localhost:8788/> in two or three tabs, same room, **Join**. The
example has mute/camera buttons, a "TURN only" switch and a field for TURN
credentials (JSON). URL parameters: `?room=…&name=…&signaling=ws://host:port/v1`.

### With join tokens (full stack)

The example server can act as "your backend": with `TURNIX_API_TOKEN` set,
the page gets a join token from `POST /token`, which asks the Turnix API. The
API token stays on the server.

```bash
cd turnix-rails-backend && bin/rails server                  # :3000
cd turnix-signaling-server && \
  TOKEN_PUBLIC_KEY_FILE=../turnix-rails-backend/tmp/callsdk/signing_key.pub.pem npm start
cd turnix-calls-sdk && TURNIX_API_TOKEN=<project API token> npm run example
```

The dev key pair is created by Rails on the first token request. If the
signaling server starts before it exists, request one token first (or start
Rails and run `bin/rails runner 'Callsdk::SigningKey.private_key'`).
Same for the e2e test: add `TURNIX_API_TOKEN=… TOKEN_PUBLIC_KEY_FILE=…` to
`npm run test:e2e`.

## How it works

One `RTCPeerConnection` per remote participant (mesh). Offers, answers and
ICE candidates go through the signaling server as `signal` messages.
Negotiation uses the "perfect negotiation" pattern (polite = smaller peer id).
The first offer of every connection always comes from the impolite side, so a
new connection never starts with a collision.
