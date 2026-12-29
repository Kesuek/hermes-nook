/* Smoke + meeting-lifetime contract tests (node, no DOM).
   Covers: renders, events, mute/unmute capture, close during startup, late
   microphone grants, late STT results, session binding of transcripts and
   spoken replies, composer rejection (no retry), dispose cleanup. */
import plugin, { __test } from '../desktop/plugin.js'
import { host, __setBundles, SandboxedFrame } from '@hermes/plugin-sdk'

/* ---------------- fakes for the renderer APIs ---------------------------- */
const acs = []
class FakeAC {
  constructor() {
    this.sampleRate = 48000
    this.destination = {}
    this.closed = false
    this.procs = []
    acs.push(this)
  }
  createMediaStreamSource(stream) {
    return { connect() {}, disconnect() {}, stream }
  }
  createAnalyser() {
    return { fftSize: 1024, connect() {}, getFloatTimeDomainData(a) { a.fill(0) } }
  }
  createScriptProcessor() {
    const p = {
      onaudioprocess: null,
      connected: false,
      disconnected: false,
      connect() { this.connected = true },
      disconnect() { this.disconnected = true }
    }
    this.procs.push(p)
    return p
  }
  close() { this.closed = true; return Promise.resolve() }
}

function fakeStream() {
  const track = { stopped: false, stop() { this.stopped = true } }
  return { track, getTracks() { return [track] } }
}

const gum = { calls: 0, mode: 'resolve', pending: null }
function installGlobals() {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia() {
          gum.calls += 1
          if (gum.mode === 'pending') {
            return new Promise((res) => { gum.pending = res })
          }
          if (gum.mode === 'fail') return Promise.reject(new Error('denied'))
          return Promise.resolve(fakeStream())
        }
      }
    }
  })
  globalThis.window = {
    AudioContext: FakeAC,
    addEventListener() {},
    removeEventListener() {}
  }
  globalThis.Audio = class {
    constructor(url) {
      this.url = url
      this.onended = null
      this.onerror = null
      this.paused = false
    }
    play() { return Promise.resolve() }
    pause() { this.paused = true }
  }
}

/* ---------------- ctx / host mocks --------------------------------------- */
const registrations = []
const disposers = []
const restCalls = []
const submits = []
const rpcCalls = []
let restHook = null
const ctx = {
  register: (c) => registrations.push(c),
  i18n: {
    register: (b) => { __setBundles(b); globalThis.__i18nEn = b.en || {} },
    t: (k, ...a) => {
      const b = globalThis.__i18nEn || {}
      const e = b[k]
      return typeof e === 'function' ? e(...a) : (e != null ? e : k)
    }
  },
  onDispose: (fn) => disposers.push(fn),
  rest: async (path, opts) => {
    restCalls.push(path)
    if (restHook) {
      const hooked = await restHook(path, opts)
      if (hooked !== undefined) return hooked
    }
    if (path === '/bootstrap') return { scene_html: '<html></html>', layout: [{ key: 'Bed', x: 0, z: 0, yaw: 0 }], modules: { Bed: { boxes: [[0, 0.3, 0, 1, 0.7, 2]] } }, aktionen: {}, avatars: [] }
    if (path.startsWith('/asset')) return { b64: '' }
    if (path === '/settings') return { settings: {} }
    if (path === '/tts') return { ok: true, mime: 'audio/wav', b64: '' }
    if (path === '/stt') return { ok: true, transcript: 'hallo' }
    return {}
  }
}

let workspace = null
host.openWorkspace = (id, opts) => {
  workspace = opts
  return () => {
    workspace = null
    if (opts && typeof opts.onClose === 'function') opts.onClose()
  }
}
host.composer.submit = (sid, text) => {
  submits.push({ sid, text })
  return true
}
host.request = (method, args) => {
  rpcCalls.push({ method, args })
  return Promise.resolve({})
}

function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg)
    process.exitCode = 1
    throw new Error(msg)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 2000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await sleep(10)
  }
  return false
}

installGlobals()
plugin.register(ctx)
await waitFor(() => registrations.length > 0)
await sleep(30)

const T = __test

/* ---------------- baseline: renders + events ----------------------------- */
function walk(node, depth = 0) {
  if (!node || depth > 40) return
  if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return }
  if (typeof node !== 'object') return
  if (typeof node.type === 'function') {
    walk(node.type({ ...(node.props || {}) }), depth + 1)
    return
  }
  if (node.props && node.props.children != null) walk(node.props.children, depth + 1)
}
function findNodes(node, pred, out = [], depth = 0) {
  if (!node || depth > 60) return out
  if (Array.isArray(node)) { node.forEach((n) => findNodes(n, pred, out, depth + 1)); return out }
  if (typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  if (typeof node.type === 'function') {
    findNodes(node.type({ ...(node.props || {}) }), pred, out, depth + 1)
    return out
  }
  if (node.props && node.props.children != null) findNodes(node.props.children, pred, out, depth + 1)
  return out
}
let renders = 0
for (const r of registrations) {
  if (typeof r.render === 'function') { walk(r.render()); renders++ }
}
assert(renders > 0, 'registrations render')
host.__emit('plugin.hermes-nook.meet.open', {})
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
T.$settingsOpen.set(true)
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
T.$settingsOpen.set(false)
T.$edit.set(true)
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
T.$edit.set(false)
console.log('renders + dialog/settings/editor: ok')

/* ---------------- 1. mute / unmute stops and flushes capture ------------- */
gum.calls = 0
gum.mode = 'resolve'
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(T.$meeting.get() === true, 'meeting running')
assert(T.meet.session === 'sess-1', 'meeting bound to active session at start')
const firstStream = T.meet.stream
const firstProc = T.meet.proc
const firstAc = T.meet.actx
/* fake an in-flight utterance + rolling buffer */
T.meet.recording = true
T.meet.chunks = [new Float32Array(8)]
T.meet.ring = [new Float32Array(8), new Float32Array(8)]
T.setUserMuted(true)
assert(firstStream.track.stopped === true, 'mute stops the capture track')
assert(firstProc.disconnected === true, 'mute disconnects the recorder processor')
assert(firstAc.closed === true, 'mute closes the audio context')
assert(T.meet.stream === null && T.meet.poll === null && T.meet.proc === null, 'mute clears capture state')
assert(T.meet.recording === false && T.meet.chunks.length === 0 && T.meet.ring.length === 0, 'mute flushes buffers')
const sttBefore = restCalls.filter((p) => p === '/stt').length
await sleep(260) // micTick interval would run if poll were left behind
assert(restCalls.filter((p) => p === '/stt').length === sttBefore, 'no STT from muted audio')
assert(gum.calls === 1, 'mute does not reopen the mic')
T.setUserMuted(false)
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(gum.calls === 2, 'unmute opens a fresh capture')
assert(T.meet.stream !== firstStream, 'unmute uses a new stream')
T.stopMeetingAndClose()
await sleep(10)
assert(T.$meeting.get() === false, 'stop ends the meeting')
assert(workspace === null, 'stop closes the room tab')
console.log('mute/unmute: ok')

/* ---------------- 2. close during startup: pending mic grant ------------- */
gum.calls = 0
gum.mode = 'pending'
T.startMeeting()
await waitFor(() => gum.pending !== null)
assert(gum.pending !== null, 'getUserMedia pending during startup')
T.stopMeetingAndClose() // close while startup still waits for permission
await sleep(10)
const granted = fakeStream()
const pend = gum.pending
gum.pending = null
pend(granted)
await sleep(40)
assert(granted.track.stopped === true, 'late mic grant is released after close')
assert(T.meet.stream === null && T.meet.poll === null, 'late grant does not start capture')
console.log('close during startup: ok')

/* ---------------- 2b. failed mic open surfaces the error --------------- */
gum.calls = 0
gum.mode = 'fail'
T.$voiceMsg.set('')
T.startMeeting()
await waitFor(() => String(T.$voiceMsg.get()).length > 0)
assert(String(T.$voiceMsg.get()).includes('Mic'), 'failed mic open shows the mic error')
assert(T.meet.stream === null && T.meet.poll === null, 'failed mic open leaves no capture')
T.stopMeetingAndClose()
await sleep(10)

/* ---------------- 2c. late mic grant after mute is released, unmute reopens */
gum.calls = 0
gum.mode = 'pending'
T.startMeeting()
await waitFor(() => gum.pending !== null)
const pendMute = gum.pending
gum.pending = null
T.setUserMuted(true)
pendMute(fakeStream())
await sleep(30)
assert(T.meet.stream === null && T.meet.poll === null, 'late grant after mute does not start capture')
assert(T.$mutedUser.get() === true, 'still muted')
gum.mode = 'resolve'
const callsBeforeUnmute = gum.calls
T.setUserMuted(false)
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(gum.calls === callsBeforeUnmute + 1, 'unmute after mute opens a fresh capture')
T.stopMeetingAndClose()
await sleep(10)
gum.mode = 'resolve'
/* unmute after the meeting ended must not reopen the mic */
const callsAfterEnd = gum.calls
T.setUserMuted(false)
await sleep(20)
assert(gum.calls === callsAfterEnd, 'unmute after meeting end does not open the mic')
/* mic device switch while muted must not request a capture */
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
T.setUserMuted(true)
const callsMuted = gum.calls
await T.startMic() // what the mic-device select handler does
assert(gum.calls === callsMuted, 'mic switch while muted does not request getUserMedia')
T.setUserMuted(false) // restore unmuted state for the following tests
T.stopMeetingAndClose()
await sleep(10)

/* failed workspace open aborts before any capture starts */
const goodOpen = host.openWorkspace
host.openWorkspace = () => null // host refused the room tab
const callsFailOpen = gum.calls
T.startMeeting()
await sleep(40)
assert(T.$meeting.get() === false, 'failed workspace open does not start a meeting')
assert(gum.calls === callsFailOpen && T.meet.stream === null, 'failed workspace open does not open the mic')
host.openWorkspace = goodOpen
gum.mode = 'resolve'
console.log('failed open + mute/unmute edges: ok')

/* ---------------- 3. late STT result after close is discarded ------------ */
gum.mode = 'resolve'
let resolveStt = null
restHook = (path) => {
  if (path === '/stt') return new Promise((res) => { resolveStt = res })
  return undefined
}
submits.length = 0
T.$chat.set([])
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(T.meet.stream !== null, 'meeting capture active')
const pcm = [new Float32Array(48000 * 0.4)]
void T.finishUtterance(pcm)
await waitFor(() => resolveStt !== null)
T.stopMeetingAndClose()
await sleep(10)
resolveStt({ ok: true, transcript: 'late ghost text' })
resolveStt = null
await sleep(50)
assert(submits.length === 0, 'late transcript after close is not submitted')
assert(!T.$chat.get().some((m) => m.text === 'late ghost text'), 'late transcript not shown')
restHook = null
console.log('late STT after close: ok')

/* ---------------- 4. session change during transcription ---------------- */
gum.mode = 'resolve'
let pendingStt2 = null
restHook = (path) => {
  if (path === '/stt') return new Promise((res) => { pendingStt2 = res })
  return undefined
}
submits.length = 0
rpcCalls.length = 0
T.$chat.set([])
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(T.meet.session === 'sess-1', 'meeting session captured (sess-1)')
const origActive = host.state.activeSessionId
void T.finishUtterance(pcm)
await waitFor(() => pendingStt2 !== null)
host.state.activeSessionId = { get: () => 'sess-2' } // session changes WHILE /stt is in flight
pendingStt2({ ok: true, transcript: 'bound hello' })
pendingStt2 = null
await sleep(50)
restHook = null
const rpcHit = rpcCalls.find((c) => c.method === 'prompt.submit')
assert(submits.length === 0 && rpcHit && rpcHit.args.session_id === 'sess-1' && rpcHit.args.text === 'bound hello' && rpcHit.args.surface === 'voice-live', 'transcript goes to the original meeting session via voice-live RPC')
assert(T.$chat.get().filter((m) => m.who === 'user' && m.text === 'bound hello').length === 1, 'confirmed transcript pushed once')
/* unmounted composer (Nook tab in front): composer answers false, the same
   CONFIRMED session id is submitted over the gateway RPC; a hard failure
   there is final, adds no chat entry and surfaces the error */
submits.length = 0
rpcCalls.length = 0
host.composer.submit = () => false
const goodRequest = host.request
host.request = (method, args) => Promise.reject(new Error('rpc refused'))
T.$chat.set([])
T.$voiceMsg.set('')
const okRejected = await T.submitUserText('please fail', 'sess-1', T.meet.epoch)
assert(okRejected === false, 'failed submit returns false')
assert(rpcCalls.length === 0 && goodRequest !== null, 'sanity')
assert(T.$chat.get().length === 0, 'rejected message not added to chat')
assert(String(T.$voiceMsg.get()).length > 0, 'rejection surfaced to the user')
/* RPC fallback always addresses the confirmed session id, never null/other */
let rpcArgs = null
host.request = (method, args) => { rpcArgs = { method, args }; return Promise.resolve({}) }
T.$chat.set([])
const okViaRpc = await T.submitUserText('via rpc', 'sess-1', T.meet.epoch)
assert(okViaRpc === true && rpcArgs && rpcArgs.method === 'prompt.submit' && rpcArgs.args.session_id === 'sess-1' && rpcArgs.args.text === 'via rpc', 'composer-unmounted submit falls back to prompt.submit with the confirmed session id')
assert(T.$chat.get().some((m) => m.text === 'via rpc'), 'confirmed RPC submit lands in the chat')
/* draft address new: composer false -> fail closed, never an RPC without session */
let rpcNew = 0
host.request = (method, args) => { rpcNew += 1; return Promise.resolve({}) }
host.composer.submit = () => false
const okNewFalse = await T.safeSubmit('new', 'draft only')
assert(okNewFalse === false && rpcNew === 0, 'new draft address never falls back to RPC without a session id')
host.request = goodRequest
host.composer.submit = (sid, text) => { submits.push({ sid, text }); return true }
T.stopMeetingAndClose()
/* outside a meeting with no session: fail closed (no submit, no draft target) */
const submitsBeforeNoSid = submits.length
const okNoSid = await T.submitUserText('no session', '')
assert(okNoSid === false && submits.length === submitsBeforeNoSid, 'no session outside a meeting -> no submit')
host.state.activeSessionId = origActive
await sleep(10)
/* stale bound epoch: result from an older meeting epoch is discarded */
submits.length = 0
const okStale = await T.submitUserText('stale', 'sess-1', T.meet.epoch - 1)
assert(okStale === false && submits.length === 0, 'stale meeting epoch submit is discarded')
console.log('session binding + rejection: ok')

/* ---------------- 5. spoken replies bound to meeting + session ----------- */
const ttsPaths = []
restHook = (path, opts) => {
  if (path === '/tts') { ttsPaths.push(opts && opts.body && opts.body.text); return { ok: true, mime: 'audio/wav', b64: '' } }
  return undefined
}
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
/* events without a session id are rejected during a meeting */
host.__emit('message.start', { payload: {} })
host.__emit('message.complete', { payload: { text: 'ohne session' } })
await sleep(50)
assert(ttsPaths.length === 0, 'event without session id is ignored in a meeting')
assert(T.$chat.get().length === 0, 'event without session id does not enter the chat')
/* reply from another session is ignored */
host.__emit('message.start', { session_id: 'other-session', payload: {} })
host.__emit('message.complete', { session_id: 'other-session', payload: { text: 'fremde antwort' } })
await sleep(50)
assert(ttsPaths.length === 0, 'reply from another session is not spoken')
/* bound session turn is spoken */
host.__emit('message.start', { session_id: 'sess-1', payload: {} })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'Eigene Antwort.' } })
await waitFor(() => ttsPaths.length > 0)
assert(ttsPaths.length > 0, 'reply for the bound session is spoken')
await sleep(60)
/* turn/epoch binding + streaming starts with the spoken audio, restart resets */
const before = ttsPaths.length
host.__emit('message.start', { session_id: 'sess-1', payload: {} })
host.__emit('message.delta', { session_id: 'sess-1', payload: { text: 'halbes' } })
assert(!T.$chat.get().some((m) => String(m.text || '').includes('halbes')), 'delta stays buffered until speech starts')
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'halbes Ende.' } })
await waitFor(() => T.$chat.get().some((m) => String(m.text || '').includes('halbes Ende.')), 2000)
await sleep(80)
assert(T.$chat.get().filter((m) => m.who === 'agent').length === 1, 'reply appears once (no duplicate from speak finally)')
assert(ttsPaths.length === before + 1, 'reply was spoken once')
const beforeRestart = ttsPaths.length
T.startMeeting() // restart while the meeting is running
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(T.$chat.get().length === 0, 'restart clears the old chat')
host.__emit('message.delta', { session_id: 'sess-1', payload: { text: 'alt-fragment' } })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'alte antwort' } })
await sleep(80)
assert(T.$chat.get().length === 0, 'late delta/complete of the old turn is ignored after restart')
assert(ttsPaths.length === beforeRestart, 'old turn reply is not spoken after restart')
/* running playback is stopped by a meeting restart */
const audiosBefore = []
const OldAudio = globalThis.Audio
globalThis.Audio = class extends OldAudio {
  constructor(url) { super(url); audiosBefore.push(this) }
}
const holdTts = restHook
restHook = (path, opts) => {
  if (path === '/tts') return { ok: true, mime: 'audio/wav', b64: '' }
  return holdTts ? holdTts(path, opts) : undefined
}
host.__emit('message.start', { session_id: 'sess-1', payload: {} })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'Langer Satz.' } })
await waitFor(() => T.meet.audio !== null)
assert(T.meet.audio !== null, 'playback started')
const playing = T.meet.audio
T.startMeeting() // restart while audio plays
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
await sleep(30)
assert(playing.paused === true, 'restart pauses/stops the old playback')
assert(T.meet.stopAudioResolve === null, 'cancelled playback waiter is resolved')
globalThis.Audio = OldAudio
restHook = null
T.stopMeetingAndClose()
await sleep(20)
console.log('spoken reply binding + turn epoch + restart: ok')

/* ---------------- 5b. scene goes through the SDK sandbox (data: URL) ------- */
T.startMeeting()
await waitFor(() => workspace !== null && workspace.render)
const paneTree = workspace.render()
const frames = findNodes(paneTree, (n) => n.type === SandboxedFrame)
assert(frames.length === 1, 'scene is rendered with the SDK <SandboxedFrame>')
assert(String(frames[0].props.src).startsWith('data:text/html;charset=utf-8,'), 'SandboxedFrame src is a data: URL')
assert(decodeURIComponent(String(frames[0].props.src).split(',').slice(1).join(',')) === '<html></html>', 'data URL carries the packaged scene document')
assert(findNodes(paneTree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'srcDoc')).length === 0, 'no srcDoc is built in plugin.js')
T.stopMeetingAndClose()
await sleep(10)
console.log('scene sandbox via SandboxedFrame: ok')

/* ---------------- 5c. ordinary chat outside a meeting never enters the log - */
T.startMeeting()
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
T.stopMeetingAndClose()
await sleep(10)
assert(T.$meeting.get() === false && T.$chat.get().length === 0, 'meeting closed, log empty')
T.$draft.set('entwurf aus meeting A')
const ttsBeforeOrdinary = ttsPaths.length
host.__emit('message.start', { session_id: 'sess-1', payload: {} })
host.__emit('message.delta', { session_id: 'sess-1', payload: { text: 'normale antwort' } })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'normale antwort fertig' } })
await sleep(60)
assert(T.$chat.get().length === 0, 'ordinary chat while closed does not enter the Nook transcript')
assert(ttsPaths.length === ttsBeforeOrdinary, 'ordinary chat while closed is not spoken')
T.startMeeting() // meeting B
await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
assert(T.$chat.get().length === 0, 'meeting B starts with an empty log')
assert(T.$draft.get() === '', 'meeting B starts with an empty draft')
host.__emit('message.delta', { session_id: 'sess-1', payload: { text: 'spaet von A' } })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'spaete antwort A' } })
await sleep(60)
assert(T.$chat.get().length === 0, 'replies from the closed meeting A never show in meeting B')
assert(ttsPaths.length === ttsBeforeOrdinary, 'replies from closed meeting A are not spoken in B')
T.stopMeetingAndClose()
await sleep(10)
console.log('chat/draft bound to meeting lifetime: ok')

/* ---------------- 5d. fresh draft: meeting binds to the session lazily ---- */
{
  const origActive2 = host.state.activeSessionId
  host.state.activeSessionId = { get: () => null } // fresh draft: no runtime id yet
  let lastSubmit = null
  host.composer.submit = (sid, text) => { lastSubmit = { sid, text }; submits.push({ sid, text }); return true }
  T.$chat.set([])
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  assert(T.meet.session === '', 'fresh draft: meeting starts without a bound session id')
  host.__emit('message.start', { session_id: 'req-foreign', payload: {} })
  host.__emit('message.complete', { session_id: 'req-foreign', payload: { text: 'fremd' } })
  await sleep(40)
  assert(T.$chat.get().length === 0 && T.meet.session === '', 'unrelated session events do not bind or leak into a fresh-draft meeting')
  /* typed/voice message goes to the fresh-draft composer address 'new' */
  const okNew = await T.submitUserText('erste nachricht')
  assert(okNew === true && lastSubmit && lastSubmit.sid === 'new', 'fresh draft submits to the composer address new')
  assert(T.meet.pendingNew === true, 'meeting waits for the fresh session id')
  /* while the desktop reports another focused/active session, the pending new-draft
     flag must not adopt a foreign event */
  host.state.activeSessionId = { get: () => 'sess-other' }
  host.__emit('message.start', { session_id: 'sess-foreign', payload: {} })
  await sleep(20)
  assert(T.meet.session === '' && !T.$chat.get().some((m) => m.who === 'agent'), 'pendingNew never adopts while another session is live/reported')
  host.__emit('message.start', { session_id: 'sess-new', payload: {} })
  await sleep(20)
  assert(T.meet.session === '' && T.meet.pendingNew === true, 'events before the desktop reports the new session id do not bind blindly')
  host.state.activeSessionId = { get: () => 'sess-new' }
  host.__emit('message.start', { session_id: 'sess-new', payload: {} })
  assert(T.meet.session === 'sess-new' && T.meet.pendingNew === false, 'first turn of the now-reportedly-focused new session binds the meeting')
  host.__emit('message.delta', { session_id: 'sess-new', payload: { text: 'antwort' } })
  host.__emit('message.complete', { session_id: 'sess-new', payload: { text: 'antwort fertig' } })
  await waitFor(() => T.$chat.get().some((m) => m.who === 'agent' && String(m.text).includes('antwort fertig')), 2000)
  assert(T.$chat.get().some((m) => m.who === 'agent' && String(m.text).includes('antwort')), 'new session turn shows in the chat')
  /* voice path on a fresh draft also targets new */
  T.stopMeetingAndClose()
  await sleep(10)
  host.state.activeSessionId = { get: () => null }
  host.composer.submit = (sid, txt) => { lastSubmit = { sid, txt }; submits.push({ sid: 'x', text: txt }); return true }
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  restHook = (path) => (path === '/stt' ? { ok: true, transcript: 'per sprache' } : undefined)
  await T.finishUtterance(pcm)
  await sleep(30)
  restHook = null
  assert(T.meet.session === '', 'still unbound until the desktop reports the new session')
  assert(lastSubmit && lastSubmit.sid === 'new' && lastSubmit.txt === 'per sprache', 'voice on fresh draft submits to new')
  host.__emit('message.start', { session_id: 'sess-voice', payload: {} })
  await sleep(10)
  assert(T.meet.session === '', 'voice-created session waits for the reported focused id')
  host.state.activeSessionId = { get: () => 'sess-voice' }
  host.__emit('message.start', { session_id: 'sess-voice', payload: {} })
  assert(T.meet.session === 'sess-voice', 'voice-created session binds once the desktop reports it')
  /* live active-session variant: desktop reports a runtime id on the first event */
  T.stopMeetingAndClose()
  await sleep(10)
  host.state.activeSessionId = { get: () => null }
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  await T.submitUserText('live turn')
  host.state.activeSessionId = { get: () => 'sess-live' }
  host.__emit('message.start', { session_id: 'sess-live', payload: {} })
  assert(T.meet.session === 'sess-live', 'submitted fresh turn binds once the desktop reports the focused session')
  T.stopMeetingAndClose()
  /* expired pendingNew (submit was too long ago) must not adopt anything */
  host.state.activeSessionId = { get: () => null }
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  await T.submitUserText('late turn')
  assert(T.meet.pendingNew === true, 'pendingNew armed for the late turn')
  T.meet.pendingNewAt = Date.now() - 60000
  host.__emit('message.start', { session_id: 'sess-expired', payload: {} })
  await sleep(20)
  assert(T.meet.session === '' && T.meet.pendingNew === false, 'expired pendingNew does not adopt a late session event')
  await T.submitUserText('fresh turn')
  host.__emit('message.start', { session_id: 'sess-fresh2', payload: {} })
  await sleep(10)
  assert(T.meet.session === '', 'after expiry a new submit again waits for the reported id')
  host.state.activeSessionId = { get: () => 'sess-fresh2' }
  host.__emit('message.start', { session_id: 'sess-fresh2', payload: {} })
  assert(T.meet.session === 'sess-fresh2', 'a fresh submit after expiry binds once the desktop reports it')
  /* explicit popup choice "new chat" even while another chat is active */
  T.stopMeetingAndClose()
  await sleep(10)
  host.state.activeSessionId = { get: () => 'sess-old' }
  T.$meetBind.set('new')
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  assert(T.meet.session === '' && T.meet.forceNew === true, 'popup new-chat choice ignores the active session id')
  let forcedSubmit = null
  host.composer.submit = (sid, text) => { forcedSubmit = { sid, text }; return true }
  const okForced = await T.submitUserText('neuer chat')
  await sleep(10)
  assert(okForced === true && forcedSubmit && forcedSubmit.sid === 'new', 'forced new chat submits to the fresh-draft composer')
  host.__emit('message.start', { session_id: 'sess-old', payload: {} })
  await sleep(10)
  assert(T.meet.session === '', 'events of the previously active chat do not bind the forced new chat')
  host.state.activeSessionId = { get: () => 'sess-new3' }
  host.__emit('message.start', { session_id: 'sess-new3', payload: {} })
  assert(T.meet.session === 'sess-new3', 'forced new chat binds to the newly focused session')
  T.stopMeetingAndClose()
  /* composer unmounted (Nook tab in front): 'new' submit falls back to session.create + prompt.submit */
  host.state.activeSessionId = { get: () => 'sess-old' }
  T.$meetBind.set('new')
  host.composer.submit = () => false
  const rpcLog = []
  host.request = (method, args) => {
    rpcLog.push({ method, args })
    if (method === 'session.create') return Promise.resolve({ session_id: 'sess-created' })
    if (method === 'prompt.submit') return Promise.resolve({ status: 'queued' })
    return Promise.resolve({})
  }
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  await waitFor(() => T.meet.session === 'sess-created', 1000)
  assert(T.meet.session === 'sess-created' && T.meet.forceNew === false, 'new-chat session is created immediately at meeting start and bound')
  assert(rpcLog.filter((c) => c.method === 'session.create').length === 1, 'session.create runs once at start, before any message')
  const okCreated = await T.submitUserText('hallo neuer chat')
  await sleep(20)
  assert(okCreated === true, 'unmounted fresh-draft composer still submits through session.create fallback')
  assert(rpcLog.filter((c) => c.method === 'session.create').length === 1, 'submit does not create a second session')
  assert(rpcLog.some((c) => c.method === 'prompt.submit' && c.args.session_id === 'sess-created' && c.args.text === 'hallo neuer chat'), 'fallback submits to the created session id')
  assert(T.meet.session === 'sess-created' && T.meet.pendingNew === false, 'meeting binds to the created session')
  host.__emit('message.start', { session_id: 'sess-created', payload: {} })
  host.__emit('message.delta', { session_id: 'sess-created', payload: { text: 'antwort' } })
  host.__emit('message.complete', { session_id: 'sess-created', payload: { text: 'antwort fertig' } })
  await waitFor(() => T.$chat.get().some((m) => m.who === 'agent' && String(m.text).includes('antwort fertig')), 2000)
  assert(T.$chat.get().some((m) => m.who === 'agent' && String(m.text).includes('antwort')), 'event from created session shows in meeting chat')
  T.stopMeetingAndClose()
  host.request = (method, args) => { rpcCalls.push({ method, args }); return Promise.resolve({}) }
  host.composer.submit = (sid, text) => { submits.push({ sid, text }); return true }
  T.$meetBind.set('current')
  host.state.activeSessionId = origActive2
  host.composer.submit = (sid, text) => { submits.push({ sid, text }); return true }
  await sleep(10)
  console.log('fresh-draft lazy session binding: ok')
}

/* ---------------- 5e. German speech substitutions only for German -------- */
{
  const de = T.cleanForSpeech('Das ist z.B. gut und u.a. nötig, bzw. ca. 5% mehr.')
  assert(de.includes('zum Beispiel') && de.includes('unter anderem') && de.includes('beziehungsweise'), 'German reply gets German speech substitutions')
  assert(de.includes('Prozent'), 'German reply spells % as Prozent')
  const en = T.cleanForSpeech('This is e.g. fine; the API uses TTS over 3D JSON and costs 5% more >= 2 items.')
  assert(!en.includes('Sprachausgabe') && !en.includes('Schnittstelle') && !en.includes('dreidimensional') && !en.includes('Prozent'), 'English reply keeps English words (no German substitutions)')
  assert(en.includes('percent'), 'English reply spells % as percent')
  const enEtc = T.cleanForSpeech('Use the API, JSON, etc. and compare vs. the old one.')
  assert(enEtc.includes('et cetera') && !enEtc.includes('und so weiter'), 'English etc. becomes et cetera')
  const de2 = T.cleanForSpeech('Die TTS läuft über die API.')
  assert(de2.includes('Sprachausgabe') && de2.includes('Schnittstelle'), 'German acronym expansion only for German')
  console.log('German-only speech substitutions: ok')
}

/* ---------------- 5f. spoken interim lines during a long meeting turn ---- */
{
  const origM = { ...T.MEET_ACK }
  Object.assign(T.MEET_ACK, { delayMs: 40, toolMs: 70, everyMs: 150, quietMs: 400, tickMs: 10 })
  const OrigAudio = globalThis.Audio
  globalThis.Audio = class extends OrigAudio {
    play() {
      setTimeout(() => { if (!this.paused && this.onended) this.onended() }, 0)
      return Promise.resolve()
    }
  }
  let lines = []
  restHook = (path, opts) => {
    if (path === '/tts') { lines.push(opts && opts.body && opts.body.text); return { ok: true, mime: 'audio/wav', b64: '' } }
    return undefined
  }
  host.state.activeSessionId = { get: () => 'sess-1' }
  T.$meeting.set(false)
  T.$chat.set([])
  lines = []
  T.startMeeting()
  await waitFor(() => T.meet.stream !== null && T.meet.poll !== null)
  /* user speaks: gate arms; the model is quiet -> a short acknowledgement */
  await T.submitUserText('rechne was', 'sess-1', T.meet.epoch)
  host.__emit('message.start', { session_id: 'sess-1', payload: {} })
  await waitFor(() => lines.length >= 1, 1000)
  assert(lines.length >= 1 && lines[0] === 'One moment.', 'meeting acknowledges after a short silence (' + JSON.stringify(lines) + ')')
  /* a long-running tool gets progress lines, alternating the kind's two lines */
  host.__emit('tool.start', { session_id: 'sess-1', payload: { name: 'terminal' } })
  await waitFor(() => lines.some((x) => x.includes('working through the details')), 1500)
  assert(lines.some((x) => x.includes('working through the details')), 'long tool speaks the code progress line')
  await waitFor(() => lines.some((x) => x.includes('putting it all together')), 1500)
  assert(lines.some((x) => x.includes('putting it all together')), 'second progress line alternates for the same kind')
  /* reply text arrives: no further interim lines; the final reply is spoken once */
  host.__emit('message.delta', { session_id: 'sess-1', payload: { text: 'Fertig' } })
  const nText = lines.length
  await sleep(450)
  assert(lines.length === nText, 'no interim line after reply text started (' + JSON.stringify(lines) + ')')
  host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'Fertig' } })
  await waitFor(() => lines.includes('Fertig'), 1000)
  assert(lines.includes('Fertig'), 'final reply is still spoken')
  assert(!T.meetAck.armed, 'gate is disarmed after message.complete')
  /* mute suppresses interim lines; meeting end disarms */
  T.stopMeetingAndClose()
  globalThis.Audio = OrigAudio
  Object.assign(T.MEET_ACK, origM)
  restHook = null
  await sleep(20)
  console.log('meeting interim spoken lines: ok')
}

/* ---------------- 6. dispose while a mic grant is pending ---------------- */
gum.calls = 0
gum.mode = 'pending'
T.startMeeting()
await waitFor(() => gum.pending !== null)
const pendDispose = gum.pending
gum.pending = null
for (const d of disposers) d()
const grantedDispose = fakeStream()
pendDispose(grantedDispose)
await sleep(30)
assert(grantedDispose.track.stopped === true, 'dispose releases a late mic grant')
await sleep(10)
assert(T.$meeting.get() === false && T.meet.stream === null, 'dispose ends meeting and releases capture')
console.log('dispose: ok')
console.log('SMOKE OK')
