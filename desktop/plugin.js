/**
 * hermes-nook — Hermes Desktop plugin (3D room, meeting, voice, living mode)
 *
 * Meeting-Flow:
 *   /meet (Plugin-Slash-Command, Python-Half) oder ⌘K "Hermes Nook: Meeting"
 *   -> Broadcast-Event plugin.hermes-nook.meet.open
 *   -> Dialog: Mikrofon / Lautsprecher / Start Meeting
 *   -> Pane (Webcam-Blick in den Raum) + Meeting-Overlay
 *
 * Szene: SDK-<SandboxedFrame> (data:-URL des vom Backend gepackten scene.html,
 * opaque origin / allow-scripts). Assets (GLBs) kommen per postMessage-Request
 * -> ctx.rest('/asset?name=…') -> Base64 zurück (data-only messages).
 *
 * Import surface: @hermes/plugin-sdk + react/jsx-runtime + react (disk door).
 */

import {
  host,
  atom,
  useValue,
  usePluginI18n,
  PANES_AREA,
  PALETTE_AREA,
  STATUSBAR_AREAS,
  SandboxedFrame
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useRef } from 'react'

const ID = 'hermes-nook'

/* Shared button + chat styling (injected once per pane root) */
const HN_CSS = `
  .hn-btn {
    font: inherit; font-size: 12px; line-height: 1.2;
    padding: 5px 10px; border-radius: 8px; cursor: pointer;
    display: inline-flex; align-items: center; gap: 5px;
    color: var(--ui-text-primary, inherit);
    background: rgba(255,255,255,.09);
    border: 1px solid var(--ui-stroke-secondary, rgba(255,255,255,.22));
    transition: background .12s ease, transform .06s ease;
  }
  .hn-btn:hover { background: rgba(255,255,255,.18); }
  .hn-btn:active { transform: translateY(1px); }
  .hn-btn:disabled { opacity: .45; cursor: default; }
  .hn-btn-sm { font-size: 11px; padding: 3px 8px; border-radius: 7px; }
  .hn-btn-primary {
    background: var(--ui-accent, #7aa2f7); color: var(--ui-bg-editor, #0b0f14);
    border-color: transparent; font-weight: 600;
  }
  .hn-btn-primary:hover { filter: brightness(1.08); background: var(--ui-accent, #7aa2f7); }
  .hn-btn-danger { border-color: rgba(229,72,77,.65); color: #ff8a8d; background: rgba(229,72,77,.12); }
  .hn-btn-danger:hover { background: rgba(229,72,77,.26); }
`
const cssTag = () => jsx('style', { children: HN_CSS })

/* i18n: tr() is wired to ctx.i18n.t in register(); components use usePluginI18n(ID) */
let tr = (k, ...a) => k

/* ------------------------------------------------------------------ */
/* State (module scope — a body-scoped atom loses every write)         */
/* ------------------------------------------------------------------ */

const $meetOpen = atom(false) // dialog visible
const $meetBind = atom('current') // popup choice: 'current' | 'new'
const $meeting = atom(false) // meeting running
const $phase = atom('idle') // idle | thinking | working | speaking | living
const $micId = atom('') // deviceId
const $spkId = atom('') // deviceId
const $mutedUser = atom(false)
const $mutedAgent = atom(false)
const $devices = atom({ mics: [], spks: [] })
const $chat = atom([]) // [{ who: 'user'|'agent', text, dim? }]
const $draft = atom('')
const $sceneHtml = atom('') // scene.html from backend bootstrap
const $sceneStatus = atom('')
const $sceneErr = atom('')
const $layout = atom([]) // [{ key, x, z, yaw }] — editable room layout
const $roomInfo = atom({ active: '', rooms: {}, templates: [] }) // saved rooms + floor-plan templates
const $newRoom = atom('') // name typed in the editor for "save as"
const $modDefs = atom({}) // Module.json definitions (boxes, anchors, pos)
const $edit = atom(false) // Grundriss-Editor sichtbar
const $sel = atom(-1) // selected layout index
const $layoutMsg = atom('')
const $voiceMsg = atom('') // Mic/STT/TTS-Statusmeldung
const $settings = atom({}) // backend settings (tts/stt flags, room layout, avatar)
const $settingsOpen = atom(false) // Einstellungen-Panel im Pane
const $sceneInfo = atom({ station: '', walking: false, phase: '', loop: '', loopDur: 0 }) // letzte scene.state-Meldung
const $settingsMsg = atom('')
const $fAvatar = atom('herman')
/* Filled from /bootstrap: avatars = every avatar GLB on disk (assets/room skinned GLBs + local
   plugin-data/<id>/avatars/*.glb). No hardcoded list — whatever exists shows in the dropdown. */
const $avatars = atom([])
const $fLiving = atom('25')
const $fClockZone = atom('Europe/Berlin')
const $fClockFormat = atom('24')
const $fClockDate = atom(true)
const $fClockSeconds = atom(false)
const wallKeys = ['wallBack', 'wallLeft', 'wallRight', 'wallFront']
const allWalls = (color) => Object.fromEntries(wallKeys.map((key) => [key, color]))
const finishDefaults = { wall: '#fff9ec', ink: '#319590', ceiling: '#f5f0e5', paper: 'strokes', paperSize: 80, paperBack: 'strokes', paperFront: 'strokes', paperLeft: 'strokes', paperRight: 'strokes' }
const wallPatterns = (f) => ['paperBack', 'paperFront', 'paperLeft', 'paperRight'].map((k) => String((f && f[k]) || 'strokes'))
const finishLoad = (li) => {
  const p0 = String(li.paper || finishDefaults.paper)
  const base = { ...finishDefaults, ...allWalls(li.wall || finishDefaults.wall), paper: p0 }
  for (const k of ['paperBack', 'paperFront', 'paperLeft', 'paperRight']) base[k] = String(li[k] || p0)
  return Object.fromEntries(Object.entries(base).map(([k, v]) => [k, li[k] ?? v]))
}
const resetFinish = () => ({ ...finishDefaults, ...allWalls(finishDefaults.wall) })
const $finish = atom(resetFinish())
const $fLightOn = atom(true)
const $fLightMulti = atom(true)
const $fLightPower = atom('100')
const $fLightSpread = atom('48')
const $fLightTint = atom('#32cfff')
const $photo = atom('')
const $video = atom('')
const $media = atom({
  PictureFrame: { seconds: 6, items: [] },
  Television: { seconds: 5, items: [] }
})
const $avatarKey = atom(0)
let pluginCtx = null

function watchedSessionId() {
  /* Desktop: focusedSessionId follows the interacted chat tile; activeSessionId
     is the primary runtime id (both null on a fresh draft). */
  const st = host.state || {}
  const val = (a) => (a && typeof a.get === 'function' ? a.get() || '' : '')
  return String(val(st.focusedSessionId) || val(st.activeSessionId) || '')
}

/* Session the meeting is bound to (captured at meeting start, never re-read):
   late events/transcripts/replies of another or a newer session must not leak in. */
function liveSessionId() {
  if ($meeting.get()) return meet.session || ''
  return watchedSessionId()
}

function matchSession(ev) {
  const sid = String((ev && (ev.session_id || ev.sessionId)) || '')
  if ($meeting.get()) {
    if (meet.session) return !!sid && sid === meet.session
    if (!sid) return false
    if (meet.pendingNew && Date.now() - (meet.pendingNewAt || 0) > 20000) {
      meet.pendingNew = false
      meet.pendingNewAt = 0
    }
    /* Fresh draft / forced new chat: do not grab the first event that floats
       by. Wait until the desktop reports a focused/active session that is NOT
       the one that was focused when we submitted, then bind to that id. */
    if (!meet.pendingNew) return false
    const live = watchedSessionId()
    if (!live) return false
    const prev = String(meet.preSubmitLive || '')
    if (prev && live === prev) return false
    if (sid === live) {
      meet.session = sid
      meet.pendingNew = false
      meet.pendingNewAt = 0
      meet.preSubmitLive = ''
      return true
    }
    return false
  }
  const want = watchedSessionId()
  if (!want) return true
  return !sid || sid === want
}

/* pane iframe(s) + scene bootstrap context (non-reactive).
   Mehr als ein Frame ist normal: ein wiederhergestellter Workspace-Tab + die
   Zone-Pane können beide gemountet sein. Deshalb Broadcast an ALLE bekannten
   Frames und Antworten an den Frame, der gefragt hat (ev.source). */
const sceneFrames = new Set()
let paneFrame = null
let sceneCtx = null
let sceneReady = false

function registerFrame(el) {
  if (!el) return
  sceneFrames.add(el)
  paneFrame = el
}

/* The packaged scene document (vendor inlined server-side) is handed to the SDK
   sandbox as a data: URL — no srcDoc, no script assembly in the plugin half. */
let sceneSrcCache = { html: '', url: '' }
function sceneDataUrl(html) {
  if (!html) return ''
  if (sceneSrcCache.html !== html) {
    sceneSrcCache = { html, url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) }
  }
  return sceneSrcCache.url
}

function unregisterFrame(el) {
  if (!el) return
  sceneFrames.delete(el)
  if (paneFrame === el) paneFrame = Array.from(sceneFrames).pop() || null
}

/* ------------------------------------------------------------------ */
/* Scene bridge helpers                                                */
/* ------------------------------------------------------------------ */

function postScene(msg, target) {
  try {
    if (target && typeof target.postMessage === 'function') {
      target.postMessage(msg, '*')
      return
    }
    for (const f of sceneFrames) {
      if (f && f.contentWindow) f.contentWindow.postMessage(msg, '*')
    }
  } catch {
    /* iframe weg */
  }
}

function sendSceneInit() {
  if (!sceneCtx || !sceneFrames.size) return
  const cfg = $settings.get() || {}
  const avatarName = cfg.avatar || 'herman'
  const av = ($avatars.get() || []).find((a) => a.value === avatarName)
  postScene({
    t: 'scene.init',
    modules: sceneCtx.modules,
    einrichtung: { items: $layout.get() },
    aktionen: sceneCtx.aktionen,
    avatar: avatarName,
    avatarFile: av && av.file ? av.file : '',
    clocks: cfg.clocks || {},
    photo: $photo.get() || '',
    video: $video.get() || '',
    media: {
      frame: ($media.get() || {}).PictureFrame || { seconds: 6, items: [] },
      tv: ($media.get() || {}).Television || { seconds: 5, items: [] }
    },
    lights: cfg.lights || {}
  })
  sceneReady = true
  $sceneStatus.set(tr('building'))
}

function applyRoomInfo(payload) {
  if (!payload) return
  $roomInfo.set({
    active: String(payload.active || ''),
    rooms: payload.rooms && typeof payload.rooms === 'object' ? payload.rooms : {},
    templates: Array.isArray(payload.templates) ? payload.templates : []
  })
}

function refreshRoomInfo() {
  if (!pluginCtx) return
  pluginCtx
    .rest('/rooms')
    .then(applyRoomInfo)
    .catch(() => {})
}

async function loadBootstrap(ctx) {
  try {
    const b = await ctx.rest('/bootstrap')
    if (!b || !b.scene_html) {
      $sceneErr.set(tr('errBootstrap'))
      return
    }
    sceneCtx = {
      modules: b.modules || {},
      aktionen: b.aktionen || {}
    }
    $modDefs.set(b.modules || {})
    if (Array.isArray(b.avatars)) $avatars.set(b.avatars)
    $layout.set((b.layout || []).map((it) => ({ key: it.key, x: it.x, z: it.z, yaw: it.yaw || 0 })))
    $settings.set(b.settings || {})
    $photo.set(String(b.photo || ''))
    const applyMedia = (media) => {
      const norm = {
        PictureFrame: { seconds: 6, items: [], ...(media && media.PictureFrame ? media.PictureFrame : {}) },
        Television: { seconds: 5, items: [], ...(media && media.Television ? media.Television : {}) }
      }
      $media.set(norm)
      const firstImg = (norm.PictureFrame.items || []).find((it) => it && it.kind === 'image')
      const firstVid = (norm.Television.items || []).find((it) => it && it.kind === 'video')
      if (firstImg) $photo.set(String(firstImg.dataUrl || ''))
      if (firstVid) $video.set(String(firstVid.dataUrl || ''))
      if (sceneReady) postScene({ t: 'cmd', name: 'media', value: { frame: norm.PictureFrame, tv: norm.Television } })
    }
    if (b.media && typeof b.media === 'object') {
      applyMedia(b.media)
    } else {
      pluginCtx
        .rest('/media')
        .then((r) => applyMedia((r && r.media) || {}))
        .catch(() => {
          pluginCtx
            .rest('/video')
            .then((r) => {
              const v = String((r && r.video) || '')
              $video.set(v)
              if (v && sceneReady) postScene({ t: 'cmd', name: 'media', value: { video: v } })
            })
            .catch(() => {})
        })
    }
    refreshRoomInfo()
    const ttsCfg = (b.settings && b.settings.tts) || {}
    if (ttsCfg.muted === true) $mutedAgent.set(true)
    if (ttsCfg.enabled === false) $mutedAgent.set(true)
    $sceneHtml.set(b.scene_html)
  } catch (e) {
    $sceneErr.set(tr('errBackend') + String(e && e.message ? e.message : e))
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

function loadDevices() {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null
  if (!md || !md.enumerateDevices) return
  md.enumerateDevices()
    .then((list) => {
      const mics = []
      const spks = []
      for (const d of list) {
        if (d.kind === 'audioinput') mics.push({ id: d.deviceId, label: d.label || `Mikrofon ${mics.length + 1}` })
        if (d.kind === 'audiooutput') spks.push({ id: d.deviceId, label: d.label || `Lautsprecher ${spks.length + 1}` })
      }
      $devices.set({ mics, spks })
      if (!$micId.get() && mics.length) $micId.set(mics[0].id)
      if (!$spkId.get() && spks.length) $spkId.set(spks[0].id)
    })
    .catch(() => {})
}

function phaseLabel(p) {
  const k = { idle: 'phaseIdle', thinking: 'phaseThinking', working: 'phaseWorking', speaking: 'phaseSpeaking', living: 'phaseLiving' }[p]
  return k ? tr(k) : p
}

/* ------------------------------------------------------------------ */
/* Chat-Liste + Streaming (message.delta)                              */
/* ------------------------------------------------------------------ */

let streamMsg = null
let meetTurnEpoch = -1 // meeting epoch of the turn currently streaming; -1 = none

function chatPush(m) {
  const next = [...$chat.get(), m]
  $chat.set(next.length > 60 ? next.slice(-60) : next)
}
function streamBegin() {
  streamMsg = { who: 'agent', text: '', streaming: true }
  chatPush(streamMsg)
}
function streamDelta(t) {
  if (!streamMsg) streamBegin()
  if (typeof t !== 'string' || !t) return
  streamMsg.text += t
  $chat.set($chat.get().slice())
}
function streamFinish(text) {
  const final = typeof text === 'string' ? text : ''
  if (!streamMsg) {
    if (final) chatPush({ who: 'agent', text: final })
    return final
  }
  const m = streamMsg
  streamMsg = null
  if (final) m.text = final
  m.streaming = false
  $chat.set($chat.get().slice())
  return m.text
}

/* Meeting reply reveal: text is buffered while the model thinks/streams and
   only starts appearing in the meeting chat when the spoken audio actually
   starts (see startMeetReveal). Then it streams at a readable pace. */
const meetReveal = { pending: false, started: false, finished: false, buffered: '', final: '', done: false, shown: 0, timer: null }
function resetMeetReveal() {
  if (meetReveal.timer) { clearInterval(meetReveal.timer); meetReveal.timer = null }
  meetReveal.pending = false
  meetReveal.started = false
  meetReveal.finished = false
  meetReveal.buffered = ''
  meetReveal.final = ''
  meetReveal.done = false
  meetReveal.shown = 0
}
function meetRevealTick() {
  if (!meetReveal.started) return
  const target = meetReveal.done ? meetReveal.final : meetReveal.buffered
  if (!streamMsg) streamBegin()
  if (meetReveal.shown < target.length) {
    const step = Math.max(2, Math.ceil(target.length / 120))
    const next = target.slice(meetReveal.shown, meetReveal.shown + step)
    meetReveal.shown += next.length
    streamDelta(next)
  }
  if (meetReveal.done && meetReveal.shown >= meetReveal.final.length) {
    if (meetReveal.timer) { clearInterval(meetReveal.timer); meetReveal.timer = null }
    const final = meetReveal.final
    meetReveal.started = false
    meetReveal.pending = false
    meetReveal.finished = true
    streamFinish(final)
  }
}
function startMeetReveal(epoch) {
  if (epoch != null && epoch !== meet.epoch) return
  if (!$meeting.get()) return
  if (meetReveal.started || meetReveal.finished) return
  meetReveal.started = true
  meetReveal.pending = false
  if (!meetReveal.timer) meetReveal.timer = setInterval(meetRevealTick, 35)
  meetRevealTick()
}
function speechWillSpeak() {
  const ttsCfg = ($settings.get() && $settings.get().tts) || {}
  return $meeting.get() && !$mutedAgent.get() && ttsCfg.enabled !== false && !!meet.session
}

/* ------------------------------------------------------------------ */
/* Meeting audio: Mic + VAD -> /stt -> Session; Reply -> /tts -> Audio */
/* ------------------------------------------------------------------ */

const meet = {
  stream: null,
  actx: null,
  analyser: null,
  buf: null,
  poll: null,
  rec: null,
  src: null,
  sink: null,
  sampleRate: 48000,
  proc: null,
  srcNode: null,
  pcm: [],
  pcmLen: 0,
  ringPcm: [],
  ringLen: 0,
  chunks: [],
  ring: [],
  recording: false,
  t0: 0,
  quietSince: 0,
  busy: false,
  audio: null,
  /* lifecycle: epoch increments whenever a meeting starts/ends; session is
     captured at start. micGen invalidates pending getUserMedia grants. */
  epoch: 0,
  session: '',
  micGen: 0,
  pendingNew: false,
  pendingNewAt: 0,
  preSubmitLive: '',
  bindNew: false,
  forceNew: false,
  stopAudioResolve: null
}
let ttsUrl = ''

function micConstraints() {
  const id = $micId.get()
  const base = { echoCancellation: true, noiseSuppression: true }
  return { audio: id ? { ...base, deviceId: { exact: id } } : base }
}

function stopMic() {
  meet.micGen += 1 // invalidates any in-flight getUserMedia() grant
  if (meet.poll) {
    clearInterval(meet.poll)
    meet.poll = null
  }
  if (meet.rec && meet.rec.state !== 'inactive') {
    try {
      meet.rec.onstop = null
      meet.rec.stop()
    } catch {}
  }
  meet.rec = null
  meet.recording = false
  meet.chunks = []
  meet.ring = []
  meet.analyser = null
  meet.buf = null
  if (meet.stream) {
    for (const t of meet.stream.getTracks()) t.stop()
    meet.stream = null
  }
  if (meet.proc) {
    try {
      meet.proc.onaudioprocess = null
      meet.proc.disconnect()
    } catch {}
    meet.proc = null
  }
  meet.srcNode = null
  if (meet.actx) {
    try {
      meet.actx.close()
    } catch {}
    meet.actx = null
  }
}

async function startMic() {
  if (!$meeting.get() || $mutedUser.get()) return // muted/closed: capture stays off
  stopMic()
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null
  if (!md || !md.getUserMedia) {
    $voiceMsg.set(tr('errNoMic'))
    return
  }
  const gen = meet.micGen
  let stream = null
  try {
    stream = await md.getUserMedia(micConstraints())
  } catch (e) {
    if (gen === meet.micGen) $voiceMsg.set(tr('micPrefix') + String(e && e.message ? e.message : e))
    return
  }
  /* Late grant: the meeting was muted, stopped, closed or restarted while the
     permission prompt was open — release the device immediately. */
  if (gen !== meet.micGen || $mutedUser.get() || !$meeting.get()) {
    try {
      for (const t of stream.getTracks()) t.stop()
    } catch {}
    return
  }
  meet.stream = stream
  try {
    const AC = window.AudioContext || window.webkitAudioContext
    if (!AC) throw new Error(tr('errNoMic'))
    meet.actx = new AC()
    const src = meet.actx.createMediaStreamSource(meet.stream)
    meet.srcNode = src
    meet.analyser = meet.actx.createAnalyser()
    meet.analyser.fftSize = 1024
    meet.buf = new Float32Array(meet.analyser.fftSize)
    src.connect(meet.analyser)
    startContinuousRecorder()
    meet.poll = setInterval(micTick, 100)
  } catch (e) {
    stopMic()
    $voiceMsg.set(tr('micPrefix') + String(e && e.message ? e.message : e))
    return
  }
  $voiceMsg.set(tr('micOn'))
}

function startContinuousRecorder() {
  if (!meet.stream || !meet.actx) return
  try {
    const proc = meet.actx.createScriptProcessor(4096, 1, 1)
    meet.sampleRate = meet.actx.sampleRate || 48000
    const keepFrames = Math.max(1, Math.ceil((meet.sampleRate * 0.6) / 4096))
    proc.onaudioprocess = (ev) => {
      const inp = ev.inputBuffer.getChannelData(0)
      const frame = new Float32Array(inp)
      if ($mutedUser.get()) return // muted: nothing enters the buffer
      if (meet.recording) meet.chunks.push(frame)
      meet.ring.push(frame)
      while (meet.ring.length > keepFrames) meet.ring.shift()
    }
    const src = meet.srcNode || meet.actx.createMediaStreamSource(meet.stream)
    src.connect(proc)
    proc.connect(meet.actx.destination)
    meet.proc = proc
  } catch {
    meet.proc = null
  }
}

/* Mono-WAV (16 Bit PCM) aus Float32-Frames */
function encodeWav(frames, sampleRate) {
  let n = 0
  for (const f of frames || []) n += f.length
  const buf = new ArrayBuffer(44 + n * 2)
  const dv = new DataView(buf)
  const wr = (off, str) => {
    for (let i = 0; i < str.length; i++) dv.setUint8(off + i, str.charCodeAt(i))
  }
  wr(0, 'RIFF')
  dv.setUint32(4, 36 + n * 2, true)
  wr(8, 'WAVE')
  wr(12, 'fmt ')
  dv.setUint32(16, 16, true)
  dv.setUint16(20, 1, true)
  dv.setUint16(22, 1, true)
  dv.setUint32(24, sampleRate, true)
  dv.setUint32(28, sampleRate * 2, true)
  dv.setUint16(32, 2, true)
  dv.setUint16(34, 16, true)
  wr(36, 'data')
  dv.setUint32(40, n * 2, true)
  let o = 44
  for (const f of frames || []) {
    for (let i = 0; i < f.length; i++) {
      const v = Math.max(-1, Math.min(1, f[i]))
      dv.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true)
      o += 2
    }
  }
  return new Blob([buf], { type: 'audio/wav' })
}

function rms() {
  meet.analyser.getFloatTimeDomainData(meet.buf)
  let s = 0
  for (let i = 0; i < meet.buf.length; i++) s += meet.buf[i] * meet.buf[i]
  return Math.sqrt(s / meet.buf.length)
}

function abortRec() {
  /* nur die laufende Äußerung verwerfen — der Dauer-Recorder läuft weiter */
  meet.recording = false
  meet.chunks = []
}

function micTick() {
  if (!meet.stream || !meet.analyser) return
  if ($mutedUser.get()) {
    if (meet.recording) abortRec()
    meet.ring.length = 0
    return
  }
  const r = rms()
  const now = Date.now()
  if (!meet.recording) {
    if (r > 0.02) {
      /* speech onset + Vorlauf (letzte ~600 ms) */
      meet.recording = true
      meet.chunks = meet.ring.slice()
      meet.t0 = now
      meet.quietSince = 0
    }
  } else {
    if (r < 0.012) {
      if (!meet.quietSince) meet.quietSince = now
    } else {
      meet.quietSince = 0
    }
    const tooLong = now - meet.t0 > 20000
    if ((meet.quietSince && now - meet.quietSince > 1200) || tooLong) {
      meet.recording = false
      const chunks = meet.chunks
      meet.chunks = []
      void finishUtterance(chunks)
    }
  }
}

function safeSubmit(sid, text) {
  const target = String(sid || '').trim()
  if (!target) return Promise.resolve(false) // fail closed: no confirmed recipient
  const voiceBody = () => ({ session_id: target, text, surface: 'voice-live' })
  const viaRpc = () =>
    target === 'new'
      ? Promise.resolve(false) // a draft has no session id to address — only the composer surface can claim it
      : host.request('prompt.submit', voiceBody()).then(() => true).catch(() => false)
  const viaComposer = () => {
    if (!(host.composer && typeof host.composer.submit === 'function')) return Promise.resolve(false)
    try {
      const res = host.composer.submit(target, text)
      const done = res && typeof res.then === 'function' ? res : Promise.resolve(res)
      return done.then((ok) => (ok ? true : viaRpc())).catch(() => false)
    } catch {
      return Promise.resolve(false)
    }
  }
  /* Im Meeting zuerst der Gateway-RPC mit surface=voice-live: der Backend-
     Hinweis bringt dem Modell den gesprochenen Stil bei (natuerliche kurze
     Saetze, keine Pfade/IDs/Markdown) — der Chattext bleibt dabei synchron. */
  if ($meeting.get()) {
    return viaRpc().then((ok) => (ok ? true : viaComposer()))
  }
  if (host.composer && typeof host.composer.submit === 'function') {
    try {
      const res = host.composer.submit(target, text)
      const done = res && typeof res.then === 'function' ? res : Promise.resolve(res)
      /* The composer claims the submit only while its surface is mounted. With
         the Nook workspace tab in front it legitimately answers false; then
         submit the SAME confirmed session id over the gateway RPC the app
         itself uses — never to an unconfirmed/other recipient. */
      return done.then((ok) => (ok ? true : viaRpc())).catch(() => false)
    } catch {
      return Promise.resolve(false)
    }
  }
  return viaRpc()
}

/* Fallback when the fresh-draft composer surface is not mounted (e.g. the
   Nook workspace tab is in front): create the new session over the gateway and
   submit the first prompt to its confirmed runtime id. Never used for an
   existing session — only for the user-chosen fresh chat (session id 'new'). */
async function createFreshSession() {
  try {
    const res = await host.request('session.create', { source: 'desktop', cols: 120, fast: false })
    const sid = String((res && (res.session_id || res.sessionId || res.id)) || '')
    return sid
  } catch {
    return ''
  }
}

async function submitUserText(text, boundSid, boundEpoch) {
  const t = String(text || '').trim()
  if (!t) return false
  const ep = boundEpoch == null ? meet.epoch : boundEpoch
  let sid = String((boundSid == null ? liveSessionId() : boundSid) || '').trim()
  if (ep !== meet.epoch) return false // stale meeting epoch (closed/restarted)
  /* Meeting began on a fresh draft without a forced "new chat": adopt a
     session the desktop has reported in the meantime instead of forcing new. */
  if (!sid && $meeting.get() && !meet.forceNew) {
    const nowLive = watchedSessionId()
    if (nowLive) {
      meet.session = nowLive
      sid = nowLive
    }
  }
  /* Fresh draft: no session id exists yet. Address the fresh-draft composer
     ('new', which the SDK resolves to the mounted primary draft and fails
     closed when none is showing); the first message.start of that turn then
     binds the meeting to the newly created session. */
  const viaNew = !sid && $meeting.get()
  if (viaNew) sid = 'new'
  if (!sid) {
    $voiceMsg.set(tr('errNoSession'))
    return false
  }
  if (viaNew) {
    meet.pendingNew = true
    meet.pendingNewAt = Date.now()
    meet.preSubmitLive = watchedSessionId()
  }
  if ($meeting.get() && ep === meet.epoch) meetAckArm(ep)
  let ok = await safeSubmit(sid, t)
  if (!ok && viaNew && ep === meet.epoch) {
    /* Fresh draft composer not mounted (Nook tab in front) -> create the new
       session over the gateway, bind the meeting to it and submit via RPC. */
    const created = await createFreshSession()
    if (created) {
      meet.session = created
      meet.pendingNew = false
      meet.pendingNewAt = 0
      meet.preSubmitLive = ''
      ok = await safeSubmit(created, t)
      if (ok) sid = created
      else {
        meet.session = ''
        meet.pendingNew = true
        meet.pendingNewAt = Date.now()
      }
    }
  }
  if (!ok) meetAckDisarm()
  if (!ok && viaNew) { meet.pendingNew = false; meet.pendingNewAt = 0; meet.preSubmitLive = '' }
  if (ep !== meet.epoch) return false // late result after close/restart
  if (!ok) {
    $voiceMsg.set(tr('submitFailed'))
    sendEmote('sad')
    return false
  }
  chatPush({ who: 'user', text: t })
  return true
}

function bytesToB64(bytes) {
  let bin = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step))
  }
  return btoa(bin)
}

async function finishUtterance(pcm) {
  let n = 0
  for (const c of pcm || []) n += c.length
  const seconds = n / (meet.sampleRate || 48000)
  if (!n || seconds < 0.25 || meet.busy) return
  if (!$meeting.get()) return // no live meeting
  const ep = meet.epoch
  const sid = meet.session || null
  const blob = encodeWav(pcm || [], meet.sampleRate || 48000)
  meet.busy = true
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    /* JSON + base64 instead of multipart upload: the desktop bridge refuses
       file uploads against a remote (OAuth-gated) backend. */
    const r = await pluginCtx.rest('/stt', {
      method: 'POST',
      body: { audio_b64: bytesToB64(bytes), mime: 'audio/wav' },
      timeoutMs: 60000
    })
    if (ep !== meet.epoch || !$meeting.get()) return // meeting ended/restarted while STT ran
    if (r && r.ok) {
      if (r.transcript) {
        $voiceMsg.set(tr('heard') + r.transcript)
        void submitUserText(r.transcript, sid, ep)
      }
    } else {
      $voiceMsg.set(tr('sttErr') + ((r && r.error) || tr('unknown')))
      sendEmote('sad')
    }
  } catch (e) {
    if (ep === meet.epoch && $meeting.get()) {
      $voiceMsg.set(tr('sttErr') + String(e && e.message ? e.message : e))
      sendEmote('sad')
    }
  } finally {
    if (ep === meet.epoch) meet.busy = false
  }
}

let speechEpoch = 0
let speechAudioUrl = ''

function stopSpeech() {
  speechEpoch += 1
  if (meet.audio) {
    const a = meet.audio
    meet.audio = null
    try {
      a.onended = null
      a.onerror = null
      a.pause()
    } catch {}
    const r = meet.stopAudioResolve
    meet.stopAudioResolve = null
    if (r) {
      try {
        r()
      } catch {}
    }
  }
  for (const u of [speechAudioUrl, ttsUrl]) {
    if (!u) continue
    try {
      URL.revokeObjectURL(u)
    } catch {}
  }
  speechAudioUrl = ''
  ttsUrl = ''
  postScene({ t: 'cmd', name: 'lips', value: false })
  if ($phase.get() === 'speaking') {
    $phase.set('idle')
    postScene({ t: 'phase', value: 'idle' })
  }
}

/* ---- Sprach-Aufbereitung für TTS: natürliche Aussprache -------------------
   Keine Abkürzungen (z. B. → "zum Beispiel"), keine Symbole/Pfade/Identifier,
   weniger Fachjargon (TTS → Sprachausgabe, STT → Spracheingabe …). */
/* Language-agnostic cleanup: code, links, markdown scaffolding, paths, emoji. */
const SPEECH_GENERIC = [
  [/```[\s\S]*?```/g, ' '], // Code-Blöcke
  [/`([^`]*)`/g, (m, code) => ' ' + code.replace(/[_\-./]+/g, ' ') + ' '],
  [/!\[([^\]]*)\]\([^)]*\)/g, ' '], // Bilder weg
  [/\[([^\]]*)\]\([^)]*\)/g, '$1'], // Links → Linktext
  [/https?:\/\/\S+/g, ' '],
  [/^\s*(?:[-*+]|\d+\.) /gm, ' '],
  [/^#{1,6}\s*/gm, ' '],
  [/\|/g, ', '],
  [/[*_~>#]/g, ' '],
  [/[_]+/g, ' '],
  [/[A-Za-z0-9]\.py\b/g, (m) => m.replace(/\.py$/, '')], // Dateinamen ohne Endung
  [/[\/\\]/g, ' '],
  [/[\p{Extended_Pictographic}]/gu, ' '] // Emojis
]

/* German speech substitutions — applied ONLY to German replies (a German
   abbreviation like "z.B." or "bzw." must not rewrite English text). */
const SPEECH_DE = [
  [/\bz\.\s?B\.?\b/gi, 'zum Beispiel'],
  [/\bzB\b/g, 'zum Beispiel'],
  [/\bu\.\s?a\.?\b/gi, 'unter anderem'],
  [/\bu\.\s?ä\.?\b/gi, 'und ähnliche'],
  [/\bd\.\s?h\.?\b/gi, 'das heißt'],
  [/\bdh\b/g, 'das heißt'],
  [/\bggf\.?\b/gi, 'gegebenenfalls'],
  [/\bevtl\.?\b/gi, 'eventuell'],
  [/\bbzw\.?\b/gi, 'beziehungsweise'],
  [/\busw\.?\b/gi, 'und so weiter'],
  [/\betc\.?\b/gi, 'und so weiter'],
  [/\bca\.?\b/gi, 'circa'],
  [/\bmax\.?\b/gi, 'maximal'],
  [/\bNr\.\s?/gi, 'Nummer '],
  [/\bAbs\.\s?/gi, 'Absatz '],
  [/\bvgl\.?\b/gi, 'vergleiche'],
  [/\binkl\.?\b/gi, 'inklusive'],
  [/\bzzgl\.?\b/gi, 'zuzüglich'],
  [/\bStd\.?\b/gi, 'Stunden'],
  [/\bSek\.?\b/gi, 'Sekunden'],
  [/(\d+)\s?min\b/gi, '$1 Minuten'],
  [/\bkm\/h\b/gi, 'Kilometer pro Stunde'],
  [/\bTTS\b/g, 'Sprachausgabe'],
  [/\bSTT\b/g, 'Spracheingabe'],
  [/\bLLM\b/g, 'Sprachmodell'],
  [/\bAPI\b/g, 'Schnittstelle'],
  [/\bGLB\b/g, 'Modelldatei'],
  [/\bJSON\b/g, 'Datenformat'],
  [/\b3D\b/g, 'dreidimensional'],
  [/\bUI\b/g, 'Oberfläche'],
  [/\bCLI\b/g, 'Kommandozeile'],
  [/&/g, ' und '],
  [/→/g, ', '],
  [/%/g, ' Prozent '],
  [/€/g, ' Euro '],
  [/§/g, ' Paragraph '],
  [/\bvs\.?\b/gi, 'versus'],
  [/=/, ' gleich '],
  [/\+/, ' plus ']
]

/* English replies: only language-neutral symbol rewrites, no German words. */
const SPEECH_EN = [
  [/→/g, ', '],
  [/&/g, ' and '],
  [/%/g, ' percent '],
  [/€/g, ' euro '],
  [/§/g, ' section '],
  [/=/, ' equals '],
  [/\+/, ' plus '],
  [/\betc\.?\b/gi, 'et cetera']
]

/* Small, dependency-free language guess: umlauts/ß or a share of common
   German function words. Good enough to pick the TTS substitution table. */
const DE_WORDS = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'und', 'oder', 'aber', 'ist', 'sind', 'war', 'nicht',
  'kein', 'keine', 'ich', 'du', 'er', 'sie', 'es', 'wir', 'ihr', 'mit', 'für', 'auf', 'ein',
  'eine', 'einen', 'einem', 'im', 'am', 'zum', 'zur', 'von', 'zu', 'bei', 'nach', 'über', 'unter',
  'vor', 'aus', 'durch', 'gegen', 'ohne', 'um', 'als', 'wenn', 'dann', 'dass', 'wie', 'noch',
  'schon', 'sehr', 'kann', 'wird', 'werden', 'hat', 'haben', 'sich', 'auch', 'nur', 'mehr',
  'mal', 'bitte', 'danke', 'hallo', 'ja', 'nein', 'hier', 'da', 'jetzt', 'schon'
])

function isGermanText(text) {
  const t = String(text || '')
  if (/[äöüßÄÖÜ]/.test(t)) return true
  const words = t.toLowerCase().match(/[a-z]+/g) || []
  if (words.length < 2) return false
  let hits = 0
  for (const w of words) if (DE_WORDS.has(w)) hits += 1
  return hits >= 2 && hits / words.length >= 0.12
}

function cleanForSpeech(text) {
  let t = String(text || '')
  const lang = isGermanText(t) ? SPEECH_DE : SPEECH_EN
  for (const [re, rep] of SPEECH_GENERIC) t = t.replace(re, rep)
  for (const [re, rep] of lang) t = t.replace(re, rep)
  /* Technische Protokollsaetze (IDs, Keys, Pfade, Code-Tokens) nicht vorlesen —
     gesprochen wird nur die natuerliche Konversation. */
  t = t
    .split(/(?<=[.!?…])\s+/)
    .filter((sent) => !(/[A-Za-z0-9]+_[A-Za-z0-9_]+/.test(sent) ||
      /\b\d{8}_\d{6}/.test(sent) ||
      /\b[0-9a-f]{6,}\b/i.test(sent) ||
      /\b\w+\.(?:py|js|ts|tsx|json|md|txt|glb|png|jpg|log|yaml|yml|csv|sh|db|sqlite)\b/i.test(sent) ||
      /\b\w+:\s*(?:true|false|null)\b/i.test(sent) ||
      /\b(?:null|undefined|true|false)\b/.test(sent)))
    .join(' ')
  /* Satzzeichen normalisieren: doppelte Kommas, Klammern → Kommapausen */
  t = t.replace(/[()\[\]{}]/g, ', ')
  t = t.replace(/\s*,\s*,+/g, ', ')
  t = t.replace(/([.!?])[,\s]+/g, '$1 ')
  t = t.replace(/\s+,/g, ',')
  t = t.replace(/\.\s*\.\s*\./g, '.')
  t = t.replace(/\s+/g, ' ').trim()
  if (!t) return ''
  /* Kurz halten: gesprochen wird nur der Anfang (max ~300 Zeichen, max 3 Sätze). */
  if (t.length > 300) {
    const cut = t.slice(0, 300)
    const dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
    t = dot > 60 ? cut.slice(0, dot + 1) : cut.slice(0, 280).replace(/[,;:]?\s*\S*$/, '') + '.'
  }
  return t
}

/* Sätze einzeln synthetisieren: das erste Audio spielt, während der nächste
   Satz noch generiert — die Stimme (VoxCPM2, ~1,2x Echtzeit) startet so
   nach dem ersten kurzen Satz statt erst nach dem ganzen Text. */
function splitSentences(text) {
  const parts = String(text || '')
    .split(/(?<=[.!?…])\s+/)
    .map((x) => x.trim())
    .filter(Boolean)
  const out = []
  for (const part of parts) {
    if (out.length && (part.length < 12 || out[out.length - 1].length < 24)) {
      out[out.length - 1] = out[out.length - 1] + ' ' + part
    } else {
      out.push(part)
    }
  }
  return out.slice(0, 3)
}

async function synthSentence(text) {
  const r = await pluginCtx.rest('/tts', { method: 'POST', body: { text }, timeoutMs: 90000 })
  if (!r || !r.ok) throw new Error((r && r.error) || 'TTS-Fehler')
  const bin = atob(r.b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return URL.createObjectURL(new Blob([bytes], { type: r.mime || 'audio/wav' }))
}

async function playClip(url, epoch, onStart) {
  if (epoch !== speechEpoch) return
  const audio = new Audio(url)
  meet.audio = audio
  speechAudioUrl = url
  const spk = $spkId.get()
  if (spk && audio.setSinkId) {
    try {
      await audio.setSinkId(spk)
    } catch {}
  }
  if (epoch !== speechEpoch) {
    try {
      audio.pause()
    } catch {}
    return
  }
  await new Promise((resolve) => {
    /* stopSpeech() resolves this waiter so a cancelled playback never leaves
       the speaker loop (and its pending synth URL) hanging. */
    const done = () => {
      if (meet.stopAudioResolve === done) meet.stopAudioResolve = null
      resolve()
    }
    meet.stopAudioResolve = done
    audio.onended = done
    audio.onerror = done
    let announced = false
    const announce = () => { if (!announced) { announced = true; if (typeof onStart === 'function') { try { onStart() } catch {} } } }
    audio.play().then(() => announce(), () => done())
  })
  if (meet.audio === audio) meet.audio = null
}

async function speak(text, opts, onStart) {
  const interim = !!(opts && opts.interim)
  const ttsCfg = ($settings.get() && $settings.get().tts) || {}
  if (ttsCfg.enabled === false) return
  if ($mutedAgent.get() || !$meeting.get() || !meet.session) return
  if (interim && $phase.get() === 'speaking') return // never cut a reply that is already being spoken
  const boundSession = meet.session
  const meetEpoch = meet.epoch
  const stale = () => meetEpoch !== meet.epoch || !$meeting.get() || meet.session !== boundSession
  const sentences = splitSentences(cleanForSpeech(text))
  if (!sentences.length) return
  stopSpeech()
  const epoch = speechEpoch
  const setLips = (on) => {
    if (interim) postScene({ t: 'cmd', name: 'lips', value: !!on })
  }
  if (interim) setLips(true)
  const errMsg = (e) => {
    if (epoch === speechEpoch && !stale()) {
      $voiceMsg.set(tr('ttsErr') + String(e && e.message ? e.message : e))
      sendEmote('sad')
    }
  }
  let pending = synthSentence(sentences[0]).catch((e) => {
    errMsg(e)
    return null
  })
  for (let i = 0; i < sentences.length; i++) {
    const url = await pending
    if (epoch !== speechEpoch || stale()) {
      if (url) URL.revokeObjectURL(url)
      setLips(false)
      return
    }
    if (!url) break
    const nextUrl = i + 1 < sentences.length
      ? synthSentence(sentences[i + 1]).catch((e) => {
          errMsg(e)
          return null
        })
      : null
    if (!interim) {
      $phase.set('speaking')
      postScene({ t: 'phase', value: 'speaking' })
    }
    await playClip(url, epoch, i === 0 && !interim ? onStart : null)
    try {
      URL.revokeObjectURL(url)
    } catch {}
    if (speechAudioUrl === url) speechAudioUrl = ''
    if (epoch !== speechEpoch || stale()) {
      if (nextUrl) nextUrl.then((u) => u && URL.revokeObjectURL(u))
      setLips(false)
      return
    }
    pending = nextUrl
  }
  setLips(false)
  if (!interim && epoch === speechEpoch && !stale() && $phase.get() === 'speaking') {
    $phase.set('idle')
    postScene({ t: 'phase', value: 'idle' })
    touchActivity()
  }
}

/* ---- Spoken interim lines in a meeting (like Desktop voice mode) ----------
   Desktop Voice Chat acknowledges a request after a short silence and then
   keeps saying a short progress line while tools run, until reply text
   arrives. The meeting does the same through the meeting TTS; lines are
   cached-short sentences per tool kind and never interrupt a live reply. */
const MEET_ACK = { delayMs: 700, toolMs: 4000, everyMs: 10000, quietMs: 12000, tickMs: 200 }
const meetAck = {
  armed: false,
  epoch: 0,
  timer: null,
  armedAt: 0,
  replySeen: false,
  playing: false,
  ackDone: false,
  lastLineAt: 0,
  lastProgressAt: 0,
  tool: null,
  toolSince: 0,
  lastTool: '',
  lastKind: '',
  lastLater: false
}

function ackKindForTool(name) {
  const n = String(name || '').toLowerCase()
  if (!n) return 'default'
  if (/^(web|browser|search|fetch|extract|weather|news|http)/.test(n) || /search|fetch|extract|weather|news|http/.test(n)) return 'web'
  if (/^(terminal|execute_code|process|patch|write_file|read_file|search_files|code|shell|run)/.test(n)) return 'code'
  return 'default'
}
function progressKindForTool(name) {
  const n = String(name || '').toLowerCase()
  if (!n) return 'default'
  if (/^(web_search|search_web|google_search)/.test(n) || /search/.test(n)) return 'search'
  if (/^(web_extract|web_fetch|fetch_url|fetch|browser)/.test(n)) return 'read'
  if (/^(terminal|execute_code|process|shell|run_|read_file|search_files|write_file|patch)/.test(n)) return 'code'
  return 'default'
}
function progressLineKey(kind, later) {
  const cap = kind === 'search' ? 'Search' : kind === 'read' ? 'Read' : kind === 'code' ? 'Code' : 'Default'
  return 'mcProg' + cap + (later ? 'Later' : '')
}
function meetAckArm(epoch) {
  meetAckDisarm()
  if (!$meeting.get()) return
  meetAck.armed = true
  meetAck.epoch = epoch
  meetAck.armedAt = Date.now()
  meetAck.replySeen = false
  meetAck.playing = false
  meetAck.ackDone = false
  meetAck.lastLineAt = 0
  meetAck.lastProgressAt = 0
  meetAck.tool = null
  meetAck.toolSince = 0
  meetAck.lastTool = ''
  meetAck.lastKind = ''
  meetAck.lastLater = false
  meetAck.timer = setInterval(meetAckTick, MEET_ACK.tickMs)
}
function meetAckDisarm() {
  meetAck.armed = false
  meetAck.replySeen = false
  if (meetAck.timer) {
    clearInterval(meetAck.timer)
    meetAck.timer = null
  }
}
function meetAckNoteTool(name) {
  const n = String(name || '').trim() || 'tool'
  meetAck.tool = n
  meetAck.toolSince = Date.now()
  meetAck.lastTool = n
}
function meetAckSpeak(line) {
  if (!line) return
  meetAck.playing = true
  meetAck.lastLineAt = Date.now()
  const ep = meet.epoch
  Promise.resolve(speak(line, { interim: true }))
    .catch(() => {})
    .finally(() => {
      if (ep === meet.epoch) meetAck.playing = false
    })
}
function meetAckTick() {
  if (!meetAck.armed) return
  if (meetAck.epoch !== meet.epoch || !$meeting.get()) { meetAckDisarm(); return }
  if (meetAck.replySeen || meetAck.playing) return
  if ($mutedAgent.get() || !meet.session) return
  if (($settings.get() && $settings.get().tts && $settings.get().tts.enabled === false)) return
  const now = Date.now()
  if (!meetAck.ackDone) {
    if (now - meetAck.armedAt < MEET_ACK.delayMs) return
    meetAck.ackDone = true
    const kind = ackKindForTool(meetAck.tool || meetAck.lastTool)
    meetAckSpeak(tr(kind === 'web' ? 'mcAckWeb' : kind === 'code' ? 'mcAckCode' : 'mcAckDefault'))
    return
  }
  const toolLong = !!meetAck.tool && now - meetAck.toolSince >= MEET_ACK.toolMs
  const quietLong = now - (meetAck.lastLineAt || meetAck.armedAt) >= MEET_ACK.quietMs
  if (!(toolLong || quietLong)) return
  if (meetAck.lastProgressAt && now - meetAck.lastProgressAt < MEET_ACK.everyMs) return
  const kind = progressKindForTool(meetAck.tool || meetAck.lastTool)
  const later = meetAck.lastKind === kind && !meetAck.lastLater
  meetAck.lastProgressAt = now
  meetAck.lastKind = kind
  meetAck.lastLater = later
  meetAckSpeak(tr(progressLineKey(kind, later)))
}

async function startMeetingAudio() {
  meet.epoch += 1
  const ep = meet.epoch
  meet.busy = false
  meet.pendingNew = false
  meet.pendingNewAt = 0
  meet.preSubmitLive = ''
  $voiceMsg.set('')
  if (meet.forceNew) {
    /* "Neuer Chat" chosen in the popup: create the session immediately at
       meeting start and bind to its confirmed runtime id — submissions then
       address a real session, even while the Nook tab hides the composer. */
    meet.session = ''
    const created = await createFreshSession()
    if (ep !== meet.epoch) return
    if (created) {
      meet.session = created
      meet.forceNew = false
    }
  } else {
    meet.session = watchedSessionId()
  }
  if (!$mutedUser.get()) await startMic()
}

function stopMeetingAudio() {
  meetAckDisarm()
  resetMeetReveal()
  meet.epoch += 1
  meet.session = ''
  meet.pendingNew = false
  meet.pendingNewAt = 0
  meet.preSubmitLive = ''
  meet.forceNew = false
  meet.busy = false
  stopMic()
  stopSpeech()
  $voiceMsg.set('')
}

/* Mute owns the capture: stop the stream and flush the rolling buffer so no
   muted audio can enter the next transcription; unmute opens a fresh capture. */
function setUserMuted(next) {
  $mutedUser.set(!!next)
  if (next) {
    stopMic()
    $voiceMsg.set(tr('micMuted'))
  } else if ($meeting.get()) {
    void startMic()
  }
}

/* End the live meeting safely (mic, speech, state) — used by Stop, workspace
   tab close and plugin disposal. */
function endMeeting() {
  if (greetTimer) {
    clearTimeout(greetTimer)
    greetTimer = null
  }
  $meeting.set(false)
  meetTurnEpoch = -1
  streamMsg = null
  $chat.set([])
  $draft.set('')
  stopMeetingAudio()
}

function stopMeetingAndClose() {
  endMeeting()
  closeNookWorkspace()
}

/* ------------------------------------------------------------------ */
/* Meet-Dialog                                                         */
/* ------------------------------------------------------------------ */

function MeetDialog() {
  const t = usePluginI18n(ID)
  const open = useValue($meetOpen)
  const dv = useValue($devices)
  const mics = dv.mics
  const spks = dv.spks
  const micId = useValue($micId)
  const spkId = useValue($spkId)
  const bindChoice = useValue($meetBind)
  const focusedId = useValue((host.state && host.state.focusedSessionId) || { get: () => null })
  const activeId = useValue((host.state && host.state.activeSessionId) || { get: () => null })
  const liveId = String(focusedId || activeId || '')

  useEffect(() => {
    if (!open) return
    $meetBind.set(watchedSessionId() ? 'current' : 'new')
    loadDevices()
    const esc = (e) => {
      if (e && e.key === 'Escape') $meetOpen.set(false)
    }
    if (typeof window !== 'undefined') window.addEventListener('keydown', esc)
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('keydown', esc)
    }
  }, [open])

  if (!open) return null

  const close = () => $meetOpen.set(false)
  const start = () => startMeeting()

  const box = {
    background: 'var(--ui-bg-elevated, var(--ui-bg-editor))',
    color: 'var(--ui-text-secondary)',
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 12,
    padding: 20,
    width: 360,
    maxWidth: '92vw',
    maxHeight: '88vh',
    overflowY: 'auto',
    boxShadow: '0 10px 40px rgba(0,0,0,.45)'
  }
  const label = { fontSize: 12, opacity: 0.7, marginBottom: 4 }
  const select = {
    width: '100%',
    padding: '6px 8px',
    background: 'transparent',
    color: 'inherit',
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 8
  }
  const actions = { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }
  const btn = (primary) => (primary ? 'hn-btn hn-btn-primary' : 'hn-btn')

  return jsxs('div', {
    role: 'dialog',
    onClick: (e) => {
      if (e.target === e.currentTarget) close()
    },
    style: {
      position: 'fixed',
      inset: 0,
      zIndex: 9999,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 12,
      background: 'rgba(0,0,0,.55)'
    },
    children: [
      cssTag(),
      jsxs('div', {
        style: box,
        children: [
          jsxs('div', {
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
            children: [
              jsx('div', { style: { fontSize: 15, fontWeight: 600 }, children: t('meetingTitle') }),
              jsx('button', {
                id: 'nook-meet-x',
                title: t('closeEsc'),
                className: 'hn-btn hn-btn-sm',
                onClick: close,
                children: '✕'
              })
            ]
          }),
          jsxs('div', {
            style: { display: 'grid', gap: 12 },
            children: [
              jsxs('label', {
                children: [
                  jsx('div', { style: label, children: t('microphone') }),
                  jsx('select', {
                    id: 'nook-meet-mic',
                    style: select,
                    value: micId,
                    onChange: (e) => $micId.set(e.target.value),
                    children: mics.length
                      ? mics.map((x) => jsx('option', { value: x.id, children: x.label }, x.id))
                      : jsx('option', { value: '', children: t('noMics') })
                  })
                ]
              }),
              jsxs('label', {
                children: [
                  jsx('div', { style: label, children: t('speaker') }),
                  jsx('select', {
                    id: 'nook-meet-spk',
                    style: select,
                    value: spkId,
                    onChange: (e) => $spkId.set(e.target.value),
                    children: spks.length
                      ? spks.map((x) => jsx('option', { value: x.id, children: x.label }, x.id))
                      : jsx('option', { value: '', children: t('noSpks') })
                  })
                ]
              }),
              jsxs('label', {
                children: [
                  jsx('div', { style: label, children: t('meetBindLabel') }),
                  jsx('div', {
                    id: 'nook-meet-bound',
                    style: { fontSize: 11, opacity: 0.75, marginBottom: 6, wordBreak: 'break-all' },
                    children: liveId ? t('meetBindActive') + ' · ' + liveId : t('meetBindNone')
                  }),
                  jsx('select', {
                    id: 'nook-meet-bind',
                    style: select,
                    value: bindChoice,
                    onChange: (e) => $meetBind.set(e.target.value),
                    children: [
                      jsx('option', { value: 'current', disabled: !liveId, children: t('meetBindCurrent') }, 'current'),
                      jsx('option', { value: 'new', children: t('meetBindNew') }, 'new')
                    ]
                  })
                ]
              })
            ]
          }),
          jsxs('div', {
            style: actions,
            children: [
              jsx('button', { id: 'nook-meet-cancel', className: btn(false), onClick: close, children: t('cancel') }),
              jsx('button', { id: 'nook-meet-start', className: btn(true), onClick: start, children: t('startMeeting') })
            ]
          })
        ]
      })
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Statusbar chip + dialog carrier (always mounted)                    */
/* ------------------------------------------------------------------ */

function MeetChip() {
  const meeting = useValue($meeting)
  const open = useValue($meetOpen)
  return jsxs('div', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
    children: [
      jsx('button', {
        id: 'nook-meet-chip',
        title: 'Hermes Nook',
        className: meeting ? 'hn-btn hn-btn-sm hn-btn-primary' : 'hn-btn hn-btn-sm',
        onClick: () => $meetOpen.set(!open),
        children: meeting ? '● Meet' : 'Meet'
      }),
      cssTag(),
      jsx(MeetDialog, {})
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Workspace-Tab: das eigentliche „Fenster" mit der Raum-Ansicht       */
/* ------------------------------------------------------------------ */

let workspaceDisposer = null
let greetTimer = null

function closeNookWorkspace() {
  stopRoomTimers()
  if (!workspaceDisposer) return false
  try {
    workspaceDisposer()
  } catch {
    /* schon zu */
  }
  workspaceDisposer = null
  return true
}

/* Closing the room tab ends every tab-bound timer; living mode has no window
   left to animate in (a plain meeting stop keeps the tab and living mode). */
function stopRoomTimers() {
  if (livingTimer) {
    clearTimeout(livingTimer)
    livingTimer = null
  }
  try {
    stopLiving()
  } catch {}
}

function startMeeting() {
  if ($meeting.get()) endMeeting() // restart: kill the old mic/speech/turn first
  if (!openNookWorkspace()) return // no room tab -> no meeting, no capture
  const bindChoice = $meetBind.get() === 'new' || ($meetBind.get() === 'current' && !watchedSessionId()) ? 'new' : 'current'
  meet.forceNew = bindChoice === 'new'
  meet.bindNew = meet.forceNew
  streamMsg = null
  meetTurnEpoch = -1
  $chat.set([])
  $draft.set('')
  $meeting.set(true)
  $meetOpen.set(false)
  touchActivity()
  void startMeetingAudio()
  /* kurze Begrüßung, sobald die Szene steht */
  if (greetTimer) clearTimeout(greetTimer)
  greetTimer = setTimeout(() => {
    greetTimer = null
    if (!$meeting.get()) return
    postScene({ t: 'cmd', name: 'wave' })
    sendEmote('smile')
  }, 2600)
}

function openNookWorkspace() {
  /* host.openWorkspace dockt die Raum-Ansicht als Tab in die Hauptzone und
     zeigt sie sofort — das verlässliche „Fenster" neben dem Chat. */
  if (typeof host.openWorkspace !== 'function') return false
  try {
    if (!workspaceDisposer) {
      const disposer = host.openWorkspace('hermes-nook', {
        title: 'Hermes Nook',
        minWidth: 420,
        render: () => jsx(AvatarPane, {}),
        onClose: () => {
          workspaceDisposer = null
          stopRoomTimers()
          if ($meeting.get()) endMeeting()
        }
      })
      if (typeof disposer !== 'function') return false
      workspaceDisposer = disposer
    }
    return true
  } catch (e) {
    $voiceMsg.set(tr('winErr') + String(e && e.message ? e.message : e))
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Einstellungen: Avatar, Raum                                          */
/* ------------------------------------------------------------------ */

function SettingsPanel() {
  const t = usePluginI18n(ID)
  const cfg = useValue($settings)
  const msg = useValue($settingsMsg)
  const fAvatar = useValue($fAvatar)
  const avatars = useValue($avatars)
  const fLiving = useValue($fLiving)
  const fClockZone = useValue($fClockZone)
  const fClockFormat = useValue($fClockFormat)
  const fClockDate = useValue($fClockDate)
  const fClockSeconds = useValue($fClockSeconds)
  const fLightOn = useValue($fLightOn)
  const fLightMulti = useValue($fLightMulti)
  const fLightPower = useValue($fLightPower)
  const fLightSpread = useValue($fLightSpread)
  const fLightTint = useValue($fLightTint)
  const finish = useValue($finish)
  const changeFinish = (key, value) => $finish.set({ ...$finish.get(), ...(key === 'wall' ? allWalls(value) : {}), [key]: value })
  const zones = (() => {
    try {
      const list = typeof Intl !== 'undefined' && Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : []
      return list && list.length ? list : ['Europe/Berlin', 'UTC']
    } catch {
      return ['Europe/Berlin', 'UTC']
    }
  })()
  const pickVideo = (e) => {
    const f = e && e.target && e.target.files && e.target.files[0]
    if (!f) return
    const rd = new FileReader()
    rd.onload = () => {
      const dataUrl = String(rd.result || '')
      if (!dataUrl) return
      pluginCtx
        .rest('/video', { method: 'PUT', body: { dataUrl } })
        .then((r) => {
          const url = (r && r.video) || dataUrl
          $video.set(url)
          postScene({ t: 'cmd', name: 'media', value: { video: url } })
          $settingsMsg.set(tr('saved'))
        })
        .catch((err) => $settingsMsg.set(tr('errorPrefix') + String(err && err.message ? err.message : err)))
    }
    rd.readAsDataURL(f)
    e.target.value = ''
  }
  const pickPhoto = (e) => {
    const f = e && e.target && e.target.files && e.target.files[0]
    if (!f) return
    const rd = new FileReader()
    rd.onload = () => {
      const dataUrl = String(rd.result || '')
      if (!dataUrl) return
      pluginCtx
        .rest('/photo', { method: 'PUT', body: { dataUrl } })
        .then((r) => {
          const url = (r && r.photo) || dataUrl
          $photo.set(url)
          postScene({ t: 'cmd', name: 'media', value: { photo: url } })
          $settingsMsg.set(tr('saved'))
        })
        .catch((err) => $settingsMsg.set(tr('errorPrefix') + String(err && err.message ? err.message : err)))
    }
    rd.readAsDataURL(f)
    e.target.value = ''
  }

  useEffect(() => {
    const c = $settings.get() || {}
    $fAvatar.set(String(c.avatar || 'herman'))
    $fLiving.set(String(c.living_idle_seconds || 25))
    const cl = c.clocks || {}
    $fClockZone.set(String(cl.zone || 'Europe/Berlin'))
    $fClockFormat.set(String(cl.format || '24'))
    $fClockDate.set(cl.date !== false)
    $fClockSeconds.set(!!cl.seconds)
    const li = c.lights || {}
    $finish.set(finishLoad(li))
    $fLightOn.set(li.on !== false)
    $fLightMulti.set(li.multi !== false)
    $fLightPower.set(String(li.power !== undefined ? li.power : 100))
    $fLightSpread.set(String(li.spread !== undefined ? li.spread : 48))
    $fLightTint.set(String(li.tint || '#32cfff'))
  }, [])

  const save = () => {
    const prev = $settings.get() || {}
    const body = {
      avatar: String($fAvatar.get() || 'herman'),
      living_idle_seconds: Math.max(5, Math.min(3600, Number($fLiving.get()) || 25)),
      clocks: {
        zone: String($fClockZone.get() || 'Europe/Berlin'),
        format: String($fClockFormat.get() || '24'),
        date: !!$fClockDate.get(),
        seconds: !!$fClockSeconds.get()
      },
      lights: {
        on: !!$fLightOn.get(),
        multi: !!$fLightMulti.get(),
        power: Math.max(0, Math.min(300, Number($fLightPower.get()) || 0)),
        spread: Math.max(5, Math.min(130, Number($fLightSpread.get()) || 48)),
        tint: String($fLightTint.get() || '#32cfff')
      }
    }
    pluginCtx
      .rest('/settings', { method: 'PUT', body })
      .then((r) => {
        if (!r || !r.settings) {
          $settingsMsg.set(tr('saveFailed'))
          return
        }
        $settings.set(r.settings)
        if (body.avatar && body.avatar !== (prev.avatar || 'herman')) $avatarKey.set($avatarKey.get() + 1)
        postScene({ t: 'cmd', name: 'clocks', value: body.clocks })
        postScene({ t: 'cmd', name: 'lights', value: body.lights })
        $settingsMsg.set(tr('saved'))
      })
      .catch((e) => $settingsMsg.set(tr('errorPrefix') + String(e && e.message ? e.message : e)))
  }

  const sel = { fontSize: 12, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'inherit' }
  const inp = { ...sel, width: '100%', boxSizing: 'border-box' }
  const lbl = { fontSize: 11, opacity: 0.7 }

  return jsxs('div', {
    style: { padding: 10, fontSize: 12, color: 'var(--ui-text-secondary)', display: 'flex', flexDirection: 'column', gap: 10 },
    children: [
      cssTag(),
      jsxs('div', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
        children: [
          jsx('span', { style: { fontWeight: 600 }, children: t('settings') }),
          jsx('button', {
            id: 'nook-settings-close',
            className: 'hn-btn hn-btn-sm',
            onClick: () => $settingsOpen.set(false),
            children: t('backToCamera')
          })
        ]
      }),
      jsxs('label', {
        children: [
          jsx('div', { style: lbl, children: t('avatar') }),
          jsx('select', {
            id: 'nook-set-avatar',
            style: sel,
            value: fAvatar,
            onChange: (e) => $fAvatar.set(e.target.value),
            children: (avatars.some((a) => a.value === fAvatar) || !fAvatar
              ? avatars
              : [{ value: fAvatar, label: fAvatar }, ...avatars]
            ).map((a) =>
              jsx('option', { value: a.value, children: a.value === 'hermobot' ? t('hermobotLabel') : (a.label || a.value) }, a.value)
            )
          })
        ]
      }),
      jsxs('label', {
        children: [
          jsx('div', { style: lbl, children: t('livingIdle') }),
          jsx('input', {
            id: 'nook-set-living',
            type: 'number',
            min: 5,
            max: 3600,
            style: inp,
            value: fLiving,
            onChange: (e) => $fLiving.set(e.target.value)
          })
        ]
      }),
      jsxs('label', {
        children: [
          jsx('div', { style: lbl, children: t('clockZone') }),
          jsx('select', {
            id: 'nook-set-clock-zone',
            style: sel,
            value: fClockZone,
            onChange: (e) => $fClockZone.set(e.target.value),
            children: (zones.includes(fClockZone) ? zones : [fClockZone, ...zones]).map((z) =>
              jsx('option', { value: z, children: z.replace(/_/g, ' ') }, z)
            )
          })
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
        children: [
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'checkbox', checked: fClockFormat === '12', onChange: (e) => $fClockFormat.set(e.target.checked ? '12' : '24') }),
              jsx('span', { children: t('clock12') })
            ]
          }),
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'checkbox', checked: !!fClockDate, onChange: (e) => $fClockDate.set(e.target.checked) }),
              jsx('span', { children: t('clockDate') })
            ]
          }),
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'checkbox', checked: !!fClockSeconds, onChange: (e) => $fClockSeconds.set(e.target.checked) }),
              jsx('span', { children: t('clockSeconds') })
            ]
          })
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
        children: [
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'checkbox', checked: !!fLightOn, onChange: (e) => $fLightOn.set(e.target.checked) }),
              jsx('span', { children: t('lightStrips') })
            ]
          }),
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'checkbox', checked: !!fLightMulti, onChange: (e) => $fLightMulti.set(e.target.checked) }),
              jsx('span', { children: t('lightMulti') })
            ]
          }),
          jsxs('label', {
            style: { display: 'flex', gap: 4, alignItems: 'center' },
            children: [
              jsx('input', { type: 'color', value: fLightTint, onChange: (e) => { $fLightTint.set(e.target.value); $fLightMulti.set(false) } }),
              jsx('span', { children: t('lightColor') })
            ]
          })
        ]
      }),
      jsxs('label', {
        children: [
          jsx('div', { style: lbl, children: t('lightPower') }),
          jsx('input', {
            type: 'range', min: 0, max: 300, step: 5, style: inp,
            value: fLightPower,
            onChange: (e) => $fLightPower.set(e.target.value)
          })
        ]
      }),
      jsxs('label', {
        children: [
          jsx('div', { style: lbl, children: t('lightSpread') }),
          jsx('input', {
            type: 'range', min: 5, max: 130, step: 1, style: inp,
            value: fLightSpread,
            onChange: (e) => $fLightSpread.set(e.target.value)
          })
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 6, flexWrap: 'wrap' },
        children: [
          jsx('button', {
            id: 'nook-set-save',
            className: 'hn-btn hn-btn-primary',
            onClick: save,
            children: t('save')
          }),
          jsx('button', {
            id: 'nook-set-room',
            className: 'hn-btn',
            onClick: () => {
              $settingsOpen.set(false)
              $edit.set(true)
            },
            children: t('roomEditOpen')
          })
        ]
      }),
      jsx('div', { children: msg }),
      jsx('div', {
        style: { fontSize: 11, opacity: 0.6 },
        children: t('settingsHint')
      })
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Raum-Layout: Boxen, Kollision, 2D-Grundriss-Editor                  */
/* ------------------------------------------------------------------ */

const ROOM_W = 4.8
const ROOM_D = 7.6
const RX0 = -2.4
const RZ0 = -4.2

/* local boxes of a module in world metres (AABB per box, yaw in 90° steps) */
function itemBoxes(item, def, includeLow) {
  const out = []
  if (!def || !def.boxes) return out
  const yaw = ((item.yaw || 0) * Math.PI) / 180
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  for (const b of def.boxes) {
    const cx = b[0]
    const cy = b[1]
    const cz = b[2]
    const w = b[3]
    const h = b[4]
    const d = b[5]
    if (!includeLow && cy + h / 2 < 0.25) continue /* Teppich / Boden */
    const wx = item.x + cx * c + cz * s
    const wz = item.z - cx * s + cz * c
    const hw = (Math.abs(c) * w + Math.abs(s) * d) / 2
    const hd = (Math.abs(s) * w + Math.abs(c) * d) / 2
    out.push({ x0: wx - hw, x1: wx + hw, z0: wz - hd, z1: wz + hd })
  }
  return out
}

function layoutIssues(items, defs) {
  const issues = []
  const boxes = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const def = defs[it.key]
    if (!def) continue
    for (const bx of itemBoxes(it, def, false)) {
      if (bx.x0 < -2.45 || bx.x1 > 2.45 || bx.z0 < -4.25 || bx.z1 > 3.45) issues.push({ kind: 'bounds', i })
      boxes.push({ i, ...bx })
    }
  }
  for (let a = 0; a < boxes.length; a++) {
    for (let b = a + 1; b < boxes.length; b++) {
      const A = boxes[a]
      const B = boxes[b]
      if (A.i === B.i) continue
      if (Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0) > 0.02 && Math.min(A.z1, B.z1) - Math.max(A.z0, B.z0) > 0.02) {
        issues.push({ kind: 'overlap', a: A.i, b: B.i })
      }
    }
  }
  return issues
}

const drag = { i: -1, offX: 0, offZ: 0, svg: null }
const ROOM_S = 100 // 1 m = 100 viewBox units

function svgPoint(e) {
  const el = drag.svg
  if (!el) return { x: 0, z: 0 }
  /* Exakte Umrechnung ueber das SVG-CTM: preserveAspectRatio 'meet' letterboxt,
     ein reines Breite/Hoehe-Verhaeltnis der Bounding-Box verzerrt sonst eine Achse. */
  try {
    const ctm = el.getScreenCTM && el.getScreenCTM()
    if (ctm && el.createSVGPoint) {
      const pt = el.createSVGPoint()
      pt.x = e.clientX
      pt.y = e.clientY
      const q = pt.matrixTransform(ctm.inverse())
      return { x: RX0 + q.x / ROOM_S, z: RZ0 + q.y / ROOM_S }
    }
  } catch {}
  const r = el.getBoundingClientRect()
  return {
    x: RX0 + ((e.clientX - r.left) / r.width) * ROOM_W,
    z: RZ0 + ((e.clientY - r.top) / r.height) * ROOM_D
  }
}

/* Ankerpunkte eines Moduls in Weltkoordinaten (lokale Anker wie in der Szene
   per yaw rotiert + Modulposition) mit Blickrichtung */
function itemAnchors(item, def) {
  const yaw = ((item.yaw || 0) * Math.PI) / 180
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  const out = []
  for (const [name, a] of Object.entries((def && def.anchors) || {})) {
    if (!Array.isArray(a) || a.length < 3) continue
    const cx = Number(a[0]) || 0
    const cz = Number(a[2]) || 0
    const ay = ((Number(a[3]) || 0) * Math.PI) / 180
    const dx0 = Math.sin(ay)
    const dz0 = Math.cos(ay)
    out.push({
      name,
      x: item.x + cx * c + cz * s,
      z: item.z - cx * s + cz * c,
      dx: dx0 * c + dz0 * s,
      dz: -dx0 * s + dz0 * c
    })
  }
  return out
}

function uniqueAnchors(list) {
  const seen = new Set()
  const out = []
  for (const a of list) {
    const k = Math.round(a.x * 20) + ':' + Math.round(a.z * 20)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(a)
  }
  return out
}

function snap(v) {
  return Math.round(v / 0.05) * 0.05
}

function updateItem(i, patch) {
  const next = $layout.get().map((it, k) => (k === i ? { ...it, ...patch } : it))
  $layout.set(next)
  $layoutMsg.set('')
}

function RoomEditor() {
  const t = usePluginI18n(ID)
  const items = useValue($layout)
  const defs = useValue($modDefs)
  const sel = useValue($sel)
  const msg = useValue($layoutMsg)
  const roomInfo = useValue($roomInfo)
  const newRoom = useValue($newRoom)
  const finish = useValue($finish)
  const mediaCfg = useValue($media)

  useEffect(() => {
    if (!roomInfo.active) refreshRoomInfo()
    const li = (($settings.get() || {}).lights) || {}
    $finish.set(finishLoad(li))
  }, [])

  const issues = layoutIssues(items, defs)
  const bad = new Set()
  for (const it of issues) {
    if (it.i != null) bad.add(it.i)
    if (it.a != null) bad.add(it.a)
    if (it.b != null) bad.add(it.b)
  }

  const onDown = (e, i) => {
    drag.svg = e.currentTarget.ownerSVGElement
    const pt = svgPoint(e)
    const it = $layout.get()[i]
    drag.i = i
    drag.offX = pt.x - it.x
    drag.offZ = pt.z - it.z
    $sel.set(i)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {}
  }
  const onMove = (e) => {
    if (drag.i < 0) return
    const pt = svgPoint(e)
    updateItem(drag.i, { x: snap(pt.x - drag.offX), z: snap(pt.z - drag.offZ) })
  }
  const onUp = () => {
    drag.i = -1
  }

  const S = ROOM_S
  const vw = ROOM_W * S
  const vh = ROOM_D * S

  const modKeys = Object.keys(defs).filter((k) => k !== 'Room' && k !== 'Light' && k !== 'Rug')
  const selItem = sel >= 0 && sel < items.length ? items[sel] : null

  const selStyle = { fontSize: 11, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'inherit' }

  const cleanItems = () =>
    $layout.get().map((it) => ({ key: it.key, x: +Number(it.x).toFixed(3), z: +Number(it.z).toFixed(3), yaw: it.yaw || 0 }))

  const applyRoomResult = (res, msgKey) => {
    if (res && res.settings) {
      $settings.set(res.settings)
      applyRoomInfo(res)
      const next = (res.settings.layout || []).map((it) => ({ key: it.key, x: it.x, z: it.z, yaw: it.yaw || 0 }))
      $layout.set(next)
      $sel.set(-1)
      postScene({ t: 'layout', items: next })
    }
    if (msgKey) $layoutMsg.set(tr(msgKey))
  }

  const saveFinish = () =>
    pluginCtx
      .rest('/settings', { method: 'PUT', body: { lights: { ...finish } } })
      .then((r) => {
        if (r && r.settings) {
          $settings.set(r.settings)
          postScene({ t: 'cmd', name: 'lights', value: r.settings.lights || finish })
        }
      })
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))

  const save = () => {
    const clean = cleanItems()
    const name = roomInfo.active || 'Living Room'
    saveFinish()
      .then(() => pluginCtx.rest('/rooms', { method: 'PUT', body: { name, layout: clean } }))
      .then((res) => {
        applyRoomInfo(res)
        $layoutMsg.set(tr('saved'))
        postScene({ t: 'layout', items: clean })
      })
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const changeFinish = (key, value) => {
    const next = { ...$finish.get(), ...(key === 'wall' ? allWalls(value) : {}), [key]: value }
    $finish.set(next)
    const cur = (($settings.get() || {}).lights) || {}
    postScene({ t: 'cmd', name: 'lights', value: { ...cur, ...next } })
  }

  const applyMedia = (moduleKey, next) => {
    const norm = {
      seconds: Math.max(1, Math.min(300, Number(next && next.seconds) || (moduleKey === 'PictureFrame' ? 6 : 5))),
      items: Array.isArray(next && next.items) ? next.items : []
    }
    const merged = { ...($media.get() || {}), [moduleKey]: norm }
    $media.set(merged)
    postScene({ t: 'cmd', name: 'media', value: { frame: merged.PictureFrame, tv: merged.Television } })
    pluginCtx
      .rest('/media/' + encodeURIComponent(moduleKey), { method: 'PUT', body: norm })
      .then((r) => {
        const pl = (r && r.playlist) || norm
        const m = { ...($media.get() || {}), [moduleKey]: pl }
        $media.set(m)
        postScene({ t: 'cmd', name: 'media', value: { frame: m.PictureFrame, tv: m.Television } })
        $layoutMsg.set(tr('saved'))
      })
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const addMediaFiles = (moduleKey, fileList) => {
    const files = Array.from(fileList || [])
    if (!files.length) return
    Promise.all(
      files.map((f) => new Promise((resolve, reject) => {
        const rd = new FileReader()
        rd.onload = () => resolve({
          kind: String(f.type || '').startsWith('video/') ? 'video' : 'image',
          name: String(f.name || 'media'),
          dataUrl: String(rd.result || '')
        })
        rd.onerror = () => reject(new Error('read failed'))
        rd.readAsDataURL(f)
      }))
    )
      .then((added) => {
        const cur = ($media.get() || {})[moduleKey] || { seconds: moduleKey === 'PictureFrame' ? 6 : 5, items: [] }
        applyMedia(moduleKey, { seconds: cur.seconds, items: [...(cur.items || []), ...added].slice(-24) })
      })
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const removeMediaItem = (moduleKey, index) => {
    const cur = ($media.get() || {})[moduleKey] || { seconds: moduleKey === 'PictureFrame' ? 6 : 5, items: [] }
    applyMedia(moduleKey, { seconds: cur.seconds, items: (cur.items || []).filter((_, i) => i !== index) })
  }

  const moveMediaItem = (moduleKey, index, dir) => {
    const cur = ($media.get() || {})[moduleKey] || { seconds: moduleKey === 'PictureFrame' ? 6 : 5, items: [] }
    const items = [...(cur.items || [])]
    const j = index + dir
    if (j < 0 || j >= items.length) return
    const tmp = items[index]
    items[index] = items[j]
    items[j] = tmp
    applyMedia(moduleKey, { seconds: cur.seconds, items })
  }

  const saveAs = () => {
    const name = String($newRoom.get() || '').trim()
    if (!name) {
      $layoutMsg.set(tr('roomNameNeeded'))
      return
    }
    pluginCtx
      .rest('/rooms', { method: 'PUT', body: { name, layout: cleanItems(), activate: true } })
      .then((res) => {
        $newRoom.set('')
        applyRoomResult(res, 'roomSavedAs')
      })
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const activateRoom = (name) => {
    if (!name || name === roomInfo.active) return
    pluginCtx
      .rest('/rooms/activate', { method: 'POST', body: { name } })
      .then((res) => applyRoomResult(res, 'roomLoaded'))
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const removeRoom = () => {
    const name = roomInfo.active
    if (!name) return
    pluginCtx
      .rest('/rooms?name=' + encodeURIComponent(name), { method: 'DELETE' })
      .then((res) => applyRoomResult(res, 'roomDeleted'))
      .catch((e) => $layoutMsg.set(tr('saveFailedPrefix') + String(e && e.message ? e.message : e)))
  }

  const useTemplate = (id) => {
    const tpl = (roomInfo.templates || []).find((x) => x.id === id)
    if (!tpl) return
    $layout.set((tpl.items || []).map((it) => ({ key: it.key, x: it.x, z: it.z, yaw: it.yaw || 0 })))
    $sel.set(-1)
    $layoutMsg.set(tr('templateLoaded'))
  }

  const sidePanel = { flex: '0 1 230px', minWidth: 190, display: 'flex', flexDirection: 'column', gap: 8 }

  return jsxs('div', {
    style: { padding: 10, fontSize: 11, color: 'var(--ui-text-secondary)', display: 'flex', flexDirection: 'column', gap: 8 },
    children: [
      cssTag(),
      jsxs('div', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 },
        children: [
          jsx('span', { style: { fontWeight: 600 }, children: t('roomEditorTitle') }),
          jsx('button', {
            id: 'nook-edit-close',
            className: 'hn-btn hn-btn-sm',
            onClick: () => $edit.set(false),
            children: t('backToCamera')
          })
        ]
      }),
      jsxs('div', {
        style: { display: 'flex', gap: 10, alignItems: 'stretch', flexWrap: 'wrap' },
        children: [
          jsx('div', {
            style: { flex: '1 1 340px', minWidth: 260, height: 'min(54vh, 500px)', display: 'flex', justifyContent: 'center' },
            children: jsx('svg', {
              ref: (el) => {
                drag.svg = el
              },
              viewBox: `0 0 ${vw} ${vh}`,
              preserveAspectRatio: 'xMidYMid meet',
              style: { width: '100%', height: '100%', display: 'block', background: 'var(--ui-bg-editor)', border: '1px solid var(--ui-stroke-secondary)', borderRadius: 6, touchAction: 'none' },
              onPointerMove: onMove,
              onPointerUp: onUp,
              onPointerCancel: onUp,
              children: [
                jsx('rect', { x: 0, y: 0, width: vw, height: vh, fill: 'transparent', stroke: 'var(--ui-stroke-secondary)', strokeWidth: 1 }, 'room'),
                ...[0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4].map((m) =>
                  jsx('line', { x1: 0, x2: vw, y1: m * S, y2: m * S, stroke: 'var(--ui-stroke-secondary)', strokeOpacity: 0.25, strokeWidth: 0.5 }, 'gz' + m)
                ),
                ...items.map((it, i) => {
                  const def = defs[it.key]
                  const rects = itemBoxes(it, def, true)
                  const isSel = i === sel
                  const isBad = bad.has(i)
                  const stroke = isBad ? '#e5484d' : isSel ? 'var(--ui-accent)' : 'var(--ui-text-quaternary)'
                  const anchors = itemAnchors(it, def)
                  const dots = uniqueAnchors(anchors)
                  /* Anker-Seite: Zentrum der Anker relativ zum Modulmittelpunkt */
                  let side = null
                  if (anchors.length) {
                    let ax = 0
                    let az = 0
                    for (const a of anchors) {
                      ax += a.x
                      az += a.z
                    }
                    ax = ax / anchors.length - it.x
                    az = az / anchors.length - it.z
                    const len = Math.hypot(ax, az)
                    if (len > 0.08) side = { dx: ax / len, dz: az / len }
                  }
                  return jsxs(
                    'g',
                    {
                      style: { cursor: 'grab' },
                      onPointerDown: (e) => onDown(e, i),
                      children: [
                        ...rects.map((r, k) =>
                          jsx(
                            'rect',
                            {
                              x: (r.x0 - RX0) * S,
                              y: (r.z0 - RZ0) * S,
                              width: (r.x1 - r.x0) * S,
                              height: (r.z1 - r.z0) * S,
                              fill: isSel ? 'var(--ui-accent)' : 'var(--ui-text-quaternary)',
                              fillOpacity: isSel ? 0.25 : 0.14,
                              stroke,
                              strokeWidth: isSel ? 1.5 : 0.8,
                              rx: 1
                            },
                            'r' + k
                          )
                        ),
                        jsx('text', {
                          x: (it.x - RX0) * S,
                          y: (it.z - RZ0) * S,
                          fontSize: 9,
                          textAnchor: 'middle',
                          fill: 'var(--ui-text-secondary)',
                          style: { pointerEvents: 'none', userSelect: 'none' },
                          children: it.key
                        }),
                        /* Anker-Seite: Pfeil vom Modulmittel Richtung Anker */
                        side
                          ? jsxs(
                              'g',
                              { style: { pointerEvents: 'none' }, children: [
                                jsx('line', {
                                  x1: (it.x - RX0) * S + side.dx * 14,
                                  y1: (it.z - RZ0) * S + side.dz * 14,
                                  x2: (it.x - RX0) * S + side.dx * 46,
                                  y2: (it.z - RZ0) * S + side.dz * 46,
                                  stroke: 'var(--ui-accent)',
                                  strokeOpacity: isSel ? 0.95 : 0.55,
                                  strokeWidth: isSel ? 2 : 1.4,
                                  strokeDasharray: '4 3'
                                }, 'sa' + i),
                                jsx('polygon', {
                                  points: [
                                    `${(it.x - RX0) * S + side.dx * 54},${(it.z - RZ0) * S + side.dz * 54}`,
                                    `${(it.x - RX0) * S + side.dx * 44 - side.dz * 5},${(it.z - RZ0) * S + side.dz * 44 + side.dx * 5}`,
                                    `${(it.x - RX0) * S + side.dx * 44 + side.dz * 5},${(it.z - RZ0) * S + side.dz * 44 - side.dx * 5}`
                                  ].join(' '),
                                  fill: 'var(--ui-accent)',
                                  fillOpacity: isSel ? 0.95 : 0.55
                                }, 'sh' + i)
                              ] }
                            )
                          : null,
                        /* Ankerpunkte als Punkte + Blickrichtung */
                        ...dots.map((a, k) =>
                          jsxs(
                            'g',
                            { style: { pointerEvents: 'none' }, children: [
                              jsx('line', {
                                x1: (a.x - RX0) * S,
                                y1: (a.z - RZ0) * S,
                                x2: (a.x - RX0) * S + a.dx * 10,
                                y2: (a.z - RZ0) * S + a.dz * 10,
                                stroke: 'var(--ui-accent)',
                                strokeOpacity: isSel ? 0.85 : 0.4,
                                strokeWidth: isSel ? 1.5 : 1
                              }, 'al' + k),
                              jsx('circle', {
                                cx: (a.x - RX0) * S,
                                cy: (a.z - RZ0) * S,
                                r: isSel ? 4.5 : 3.2,
                                fill: 'var(--ui-accent)',
                                fillOpacity: isSel ? 0.95 : 0.55,
                                stroke: 'var(--ui-bg-editor)',
                                strokeWidth: 0.6
                              }, 'a' + k)
                            ] },
                            'ag' + k
                          )
                        )
                      ]
                    },
                    i + ':' + it.key
                  )
                })
              ]
            })
          }),
          jsxs('div', {
            style: sidePanel,
            children: [
              jsxs('div', {
                style: { display: 'flex', flexDirection: 'column', gap: 4 },
                children: [
                  jsx('div', { style: { fontSize: 10, opacity: 0.7 }, children: t('roomLabel') }),
                  jsxs('div', {
                    style: { display: 'flex', gap: 4, alignItems: 'center' },
                    children: [
                      jsx('select', {
                        id: 'nook-room-select',
                        value: roomInfo.active || '',
                        style: { ...selStyle, flex: '1 1 auto' },
                        onChange: (e) => activateRoom(e.target.value),
                        children: Object.keys(roomInfo.rooms || {})
                          .sort((a, b) => a.localeCompare(b))
                          .map((n) =>
                            jsx('option', { value: n, children: `${n} (${(roomInfo.rooms[n] || []).length})` }, n)
                          )
                      }),
                      jsx('button', {
                        id: 'nook-room-del',
                        className: 'hn-btn hn-btn-sm',
                        onClick: removeRoom,
                        children: '🗑'
                      })
                    ]
                  }),
                  jsx('select', {
                    id: 'nook-room-template',
                    value: '',
                    style: selStyle,
                    onChange: (e) => useTemplate(e.target.value),
                    children: [
                      jsx('option', { value: '', children: t('roomTemplate') }),
                      ...(roomInfo.templates || []).map((tpl) =>
                        jsx('option', { value: tpl.id, children: `${tpl.label} (${(tpl.items || []).length})` }, tpl.id)
                      )
                    ]
                  }),
                  jsxs('div', {
                    style: { display: 'flex', gap: 4 },
                    children: [
                      jsx('input', {
                        id: 'nook-room-newname',
                        style: { ...selStyle, flex: '1 1 auto', minWidth: 0, boxSizing: 'border-box' },
                        value: newRoom,
                        placeholder: t('roomNewPh'),
                        onChange: (e) => $newRoom.set(e.target.value)
                      }),
                      jsx('button', {
                        id: 'nook-room-saveas',
                        className: 'hn-btn hn-btn-sm',
                        onClick: saveAs,
                        children: t('roomSaveAs')
                      })
                    ]
                  })
                ]
              }),
              jsxs('div', {
                style: { borderTop: '1px solid var(--ui-stroke-secondary)', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 },
                children: [
                  jsx('div', { style: { fontWeight: 600 }, children: t('roomFinish') }),
                  jsxs('div', {
                    style: { display: 'flex', flexWrap: 'wrap', gap: 8 },
                    children: ['wall', 'ceiling', ...wallKeys, ...(wallPatterns(finish).every((id) => id === 'plain') ? [] : ['ink'])].map((key) =>
                      jsxs('label', {
                        style: { display: 'flex', gap: 4, alignItems: 'center' },
                        children: [
                          jsx('input', { type: 'color', value: finish[key] || '#fff9ec', onChange: (e) => changeFinish(key, e.target.value) }),
                          jsx('span', { children: t('finish_' + key) })
                        ]
                      }, 'rf-' + key)
                    )
                  }),
                  jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 }, children: [
                      jsx('div', { style: { opacity: 0.7 }, children: t('paperLabel') }),
                      ...['wallBack', 'wallFront', 'wallLeft', 'wallRight'].map((surface) => {
                        const pkey = 'paper' + surface.slice(4)
                        return jsxs('label', {
                          style: { display: 'flex', gap: 6, alignItems: 'center' },
                          children: [
                            jsx('span', { style: { flex: '0 0 88px' }, children: t('finish_' + surface) }),
                            jsx('select', {
                              'data-paper': surface,
                              style: { ...selStyle, flex: '1 1 auto' },
                              value: finish[pkey] || finish.paper || 'strokes',
                              onChange: (e) => changeFinish(pkey, e.target.value),
                              children: ['strokes', 'plain', 'linen', 'stripes', 'deco', 'leaves', 'diamonds'].map((id) =>
                                jsx('option', { value: id, children: t('paper_' + id) }, 'rp-' + surface + '-' + id)
                              )
                            })
                          ]
                        }, 'pp-' + surface)
                      })
                    ]
                  }),
                  wallPatterns(finish).some((id) => id !== 'plain')
                    ? jsxs('label', {
                        style: { display: 'flex', gap: 6, alignItems: 'center' },
                        children: [
                          jsx('span', { children: t('paperSize') + ' · ' + finish.paperSize + ' cm' }),
                          jsx('input', {
                            type: 'range', min: 20, max: 200, step: 5, style: { flex: '1 1 auto' },
                            value: finish.paperSize,
                            onChange: (e) => changeFinish('paperSize', Number(e.target.value))
                          })
                        ]
                      })
                    : null,
                  jsx('button', {
                    type: 'button',
                    className: 'hn-btn hn-btn-sm',
                    onClick: () => changeFinish('wall', finishDefaults.wall),
                    children: t('finishReset')
                  })
                ]
              }),
              selItem
                ? jsxs('div', {
                    style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
                    children: [
                      jsx('span', { style: { fontWeight: 600 }, children: `${selItem.key}  (${Number(selItem.x).toFixed(2)}, ${Number(selItem.z).toFixed(2)}) ${selItem.yaw || 0}°` }),
                      jsx('button', {
                        id: 'nook-edit-rot',
                        className: 'hn-btn hn-btn-sm',
                        onClick: () => updateItem(sel, { yaw: (((selItem.yaw || 0) + 90) % 360) }),
                        children: '↻ 90°'
                      }),
                      jsx('button', {
                        id: 'nook-edit-del',
                        className: 'hn-btn hn-btn-sm',
                        onClick: () => {
                          $layout.set($layout.get().filter((_, k) => k !== sel))
                          $sel.set(-1)
                        },
                        children: t('remove')
                      })
                    ]
                  })
                : jsx('div', { style: { opacity: 0.7 }, children: t('moveHint') }),
              (() => {
                if (!selItem) return null
                const def = defs[selItem.key] || {}
                const mcfg = def.config && def.config.media
                if (!mcfg) return null
                const moduleKey = selItem.key
                const pl = (mediaCfg || {})[moduleKey] || { seconds: mcfg.seconds || 5, items: [] }
                const items = pl.items || []
                return jsxs('div', {
                  style: { borderTop: '1px solid var(--ui-stroke-secondary)', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 6 },
                  children: [
                    jsx('div', { style: { fontWeight: 600 }, children: mcfg.label || t('mediaLabel') }),
                    items.length
                      ? jsx('div', {
                          style: { display: 'flex', flexDirection: 'column', gap: 3 },
                          children: items.map((it, idx) =>
                            jsxs('div', {
                              style: { display: 'flex', gap: 4, alignItems: 'center', fontSize: 10 },
                              children: [
                                jsx('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: `${it.kind === 'video' ? '🎬' : '🖼'} ${it.name || (it.kind === 'video' ? 'Video' : 'Bild')}` }),
                                jsx('button', { className: 'hn-btn hn-btn-sm', onClick: () => moveMediaItem(moduleKey, idx, -1), children: '↑' }),
                                jsx('button', { className: 'hn-btn hn-btn-sm', onClick: () => moveMediaItem(moduleKey, idx, 1), children: '↓' }),
                                jsx('button', { className: 'hn-btn hn-btn-sm', onClick: () => removeMediaItem(moduleKey, idx), children: '✕' })
                              ]
                            }, 'mi-' + idx)
                          )
                        })
                      : jsx('div', { style: { opacity: 0.65 }, children: t('mediaEmpty') }),
                    jsxs('label', {
                      children: [
                        jsx('div', { style: { fontSize: 10, opacity: 0.7 }, children: t('mediaAdd') }),
                        jsx('input', {
                          id: moduleKey === 'PictureFrame' ? 'nook-set-photo' : 'nook-set-video',
                          type: 'file',
                          multiple: true,
                          accept: 'image/*,video/*',
                          style: { fontSize: 10, maxWidth: '100%' },
                          onChange: (e) => {
                            addMediaFiles(moduleKey, e.target.files)
                            e.target.value = ''
                          }
                        })
                      ]
                    }),
                    jsxs('label', {
                      style: { display: 'flex', gap: 6, alignItems: 'center' },
                      children: [
                        jsx('span', { children: t('mediaSeconds') }),
                        jsx('input', {
                          type: 'number', min: 1, max: 300, step: 1, style: { ...selStyle, width: 64 },
                          value: pl.seconds || mcfg.seconds || 5,
                          onChange: (e) => applyMedia(moduleKey, { seconds: Number(e.target.value) || mcfg.seconds || 5, items })
                        })
                      ]
                    })
                  ]
                })
              })(),
              jsxs('div', {
                style: { display: 'flex', gap: 6, alignItems: 'center' },
                children: [
                  jsx('select', {
                    id: 'nook-edit-add',
                    value: '',
                    style: { fontSize: 12, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'inherit', width: '100%' },
                    onChange: (e) => {
                      const key = e.target.value
                      if (!key) return
                      const next = $layout.get().concat([{ key, x: 0, z: 0.2, yaw: 0 }])
                      $layout.set(next)
                      $sel.set(next.length - 1)
                    },
                    children: [
                      jsx('option', { value: '', children: t('addModule') }),
                      ...modKeys.map((k) => jsx('option', { value: k, children: k }, k))
                    ]
                  })
                ]
              }),
              issues.length
                ? jsx('div', { style: { color: '#e5484d' }, children: t('conflicts', issues.length) })
                : jsx('div', { style: { opacity: 0.7 }, children: t('noConflicts') }),
              jsxs('div', {
                style: { display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'space-between' },
                children: [
                  jsx('button', {
                    id: 'nook-edit-save',
                    className: 'hn-btn hn-btn-sm hn-btn-primary',
                    onClick: save,
                    children: t('apply')
                  }),
                  jsx('span', { children: msg })
                ]
              }),
              jsx('div', { style: { fontSize: 10, opacity: 0.65 }, children: t('anchorLegend') })
            ]
          })
        ]
      })
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Pane: 3D-Szene (SandboxedFrame, data:-URL) + Meeting-Overlay        */
/* ------------------------------------------------------------------ */

function AvatarPane() {
  const t = usePluginI18n(ID)
  const meeting = useValue($meeting)
  const phase = useValue($phase)
  const chat = useValue($chat)
  const chatRef = useRef(null)
  useEffect(() => {
    const el = chatRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [chat])
  const draft = useValue($draft)
  const mutedUser = useValue($mutedUser)
  const mutedAgent = useValue($mutedAgent)
  const micId = useValue($micId)
  const spkId = useValue($spkId)
  const dv = useValue($devices)
  const mics = dv.mics
  const spks = dv.spks
  const sceneHtml = useValue($sceneHtml)
  const sceneStatus = useValue($sceneStatus)
  const sceneErr = useValue($sceneErr)
  const voiceMsg = useValue($voiceMsg)

  const editing = useValue($edit)
  const settingsOpen = useValue($settingsOpen)
  const info = useValue($sceneInfo)
  const avatarKey = useValue($avatarKey)
  const away = info.walking || (info.station && info.station !== 'desk') || phase === 'living'
  const frameRef = { current: null }
  useEffect(() => {
    const el = frameRef.current
    if (el) registerFrame(el)
    return () => {
      if (el) unregisterFrame(el)
    }
  }, [sceneHtml, avatarKey])

  const send = () => {
    const text = String($draft.get() || '').trim()
    if (!text) return
    $draft.set('')
    void submitUserText(text).then((ok) => {
      if (!ok && !$draft.get()) $draft.set(text) // keep the draft when the host rejected it
    })
  }

  return jsxs('div', {
    style: { position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 240 },
    children: [
      cssTag(),
      sceneHtml
        ? jsx(
            SandboxedFrame,
            {
              src: sceneDataUrl(sceneHtml),
              title: 'Hermes Nook room',
              ref: (el) => {
                frameRef.current = el
              },
              style: { flex: '1 1 auto', width: '100%', border: 0, display: 'block', minHeight: 160 }
            },
            'nook-iframe-' + avatarKey
          )
        : jsx('div', {
            style: {
              flex: '1 1 auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 12,
              opacity: 0.7
            },
            children: sceneErr || sceneStatus
          }),
      jsxs('div', {
        style: {
          position: 'absolute',
          left: 8,
          right: 8,
          bottom: 8,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          pointerEvents: 'none'
        },
        children: [
          jsxs('div', {
            style: {
              pointerEvents: 'auto',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 11,
              color: 'var(--ui-text-secondary)'
            },
            children: [
              jsx('span', {
                title: voiceMsg || '',
                children: `${t('phasePrefix')}${phaseLabel(phase)}${meeting ? '' : t('meetingOff')}${voiceMsg ? ' · ' + voiceMsg.slice(0, 60) : ''}${sceneErr ? ' · ' + sceneErr : ''}`
              }),
              jsxs('span', {
                style: { display: 'inline-flex', gap: 6, flexWrap: 'wrap' },
                children: [
                  jsx('button', {
                    id: 'nook-edit-open',
                    className: 'hn-btn hn-btn-sm',
                    onClick: () => $edit.set(true),
                    children: t('floorPlan')
                  }),
                  jsx('button', {
                    id: 'nook-settings-open',
                    className: 'hn-btn hn-btn-sm',
                    onClick: () => $settingsOpen.set(true),
                    children: t('settings')
                  }),
                  meeting
                    ? jsx('button', {
                        id: 'nook-mute-user',
                        className: 'hn-btn hn-btn-sm',
                        onClick: () => setUserMuted(!$mutedUser.get()),
                        children: mutedUser ? t('micOffBtn') : t('micOnBtn')
                      })
                    : jsx('button', {
                        id: 'nook-meet-start-pane',
                        className: 'hn-btn hn-btn-sm hn-btn-primary',
                        onClick: () => startMeeting(),
                        children: t('startMeetingBtn')
                      }),
                  jsx('button', {
                    id: 'nook-mute-agent',
                    className: 'hn-btn hn-btn-sm',
                    onClick: () => {
                      const next = !$mutedAgent.get()
                      $mutedAgent.set(next)
                      if (next) stopSpeech()
                    },
                    children: mutedAgent ? t('agentOffBtn') : t('agentOnBtn')
                  }),
                  meeting
                    ? jsx('button', {
                        id: 'nook-meet-stop',
                        className: 'hn-btn hn-btn-sm hn-btn-danger',
                        onClick: () => stopMeetingAndClose(),
                        children: t('stopMeetingBtn')
                      })
                    : null
                ]
              })
            ]
          }),
          jsx('div', {
            id: 'nook-chat-log',
            ref: chatRef,
            style: {
              pointerEvents: 'auto',
              maxHeight: 150,
              overflowY: 'auto',
              fontSize: 12,
              lineHeight: 1.35,
              color: 'var(--ui-text-primary, #e8ecf2)',
              opacity: away ? 0.7 : 1,
              background: 'rgba(8, 10, 14, 0.62)',
              backdropFilter: 'blur(6px)',
              WebkitBackdropFilter: 'blur(6px)',
              border: '1px solid rgba(255,255,255,0.10)',
              borderRadius: 10,
              padding: '8px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 2
            },
            children: chat.length
              ? chat.map((m, i) =>
                  jsx('div', { style: { opacity: m.dim || away ? 0.6 : 1, wordBreak: 'break-word' }, children: `${m.who === 'user' ? t('you') : 'Agent'}: ${m.text}` }, i)
                )
              : jsx('div', { style: { opacity: 0.55 }, children: t('chatEmpty') })
          }),
          jsxs('div', {
            style: { pointerEvents: 'auto', display: 'flex', gap: 6 },
            children: [
              jsx('input', {
                id: 'nook-meet-input',
                value: draft,
                placeholder: away ? t('msgAway') : t('msgPlaceholder'),
                onChange: (e) => $draft.set(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && !e.shiftKey) send()
                },
                style: {
                  flex: '1 1 auto',
                  padding: '5px 8px',
                  fontSize: 12,
                  borderRadius: 6,
                  border: '1px solid var(--ui-stroke-secondary)',
                  background: 'transparent',
                  color: 'inherit'
                }
              }),
              jsx('button', { id: 'nook-meet-send', className: 'hn-btn hn-btn-primary', onClick: send, children: t('send') })
            ]
          }),
          jsxs('div', {
            style: { pointerEvents: 'auto', display: 'flex', gap: 6, fontSize: 11 },
            children: [
              jsx('select', {
                id: 'nook-meet-mic-2',
                value: micId,
                onChange: (e) => {
                  $micId.set(e.target.value)
                  if ($meeting.get()) void startMic()
                },
                children: mics.map((x) => jsx('option', { value: x.id, children: x.label }, x.id))
              }),
              jsx('select', {
                id: 'nook-meet-spk-2',
                value: spkId,
                onChange: (e) => $spkId.set(e.target.value),
                children: spks.map((x) => jsx('option', { value: x.id, children: x.label }, x.id))
              })
            ]
          })
        ]
      }),
      settingsOpen
        ? jsx('div', {
            style: { position: 'absolute', inset: 0, zIndex: 10, overflowY: 'auto', background: 'var(--ui-bg-editor, #0b0f14)' },
            children: jsx(SettingsPanel, {})
          })
        : null,
      editing
        ? jsx('div', {
            style: { position: 'absolute', inset: 0, zIndex: 10, overflowY: 'auto', background: 'var(--ui-bg-editor, #0b0f14)' },
            children: jsx(RoomEditor, {})
          })
        : null
    ]
  })
}

/* ------------------------------------------------------------------ */
/* Event-Bridge: Session-Events -> Phase; Iframe-Assets               */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Living-Mode + Anker-Semantik (T-015 / T-014 / T-016)                */
/* ------------------------------------------------------------------ */

let livingTimer = null
let livingNext = null
let livingRunning = false
let livingTarget = ''
let livingEatAt = 0
let livingDwellMs = 10000
let livingSince = 0

function sendGo(station) {
  if (!station) return
  postScene({ t: 'cmd', name: 'go', value: station })
}

function stopLiving() {
  if (livingNext) clearInterval(livingNext)
  livingNext = null
  livingTarget = ''
  livingSince = 0
  if (!livingRunning) return
  livingRunning = false
  if ($phase.get() === 'living') {
    $phase.set('idle')
    postScene({ t: 'phase', value: 'idle' })
  }
  sendGo('desk')
}

/* 'roam' = zufälliger freier Punkt im Raum (kein Anker) — wahlloses Umherwandern */
const LIVING_PLACES = ['window', 'stove', 'bed', 'files', 'fridge', 'dining', 'roam']

function sleepStation() {
  return (($settings.get() || {}).avatar || 'herman') === 'hermobot' ? 'dock' : 'bed'
}

function isSleepStation(st) {
  return st === 'bed' || st === 'dock'
}

function pickLivingStation() {
  let options = LIVING_PLACES.filter((x) => x !== livingTarget)
  /* Riva lädt statt zu schlafen (Ladestation): bed -> dock */
  if (sleepStation() === 'dock') options = options.map((x) => (x === 'bed' ? 'dock' : x))
  const st = options[Math.floor(Math.random() * options.length)]
  livingTarget = st
  livingSince = 0
  /* Wartezeit am Ziel: Bett = Schlaf, 1–3 Stunden; sonst 9–12 s.
     Jedes Session-Event weckt ihn (touchActivity -> stopLiving -> zurück an den Desk). */
  livingDwellMs = isSleepStation(st)
    ? (60 + Math.random() * 120) * 60 * 1000
    : st === 'roam'
      ? 7000 + Math.random() * 5000
      : st === 'dining'
        ? 20000 + Math.random() * 20000 /* am Tisch sitzen + essen */
        : 9000 + Math.random() * 3000
  livingEatAt = 0
  sendGo(st)
}

function livingStep() {
  if (!livingRunning) return
  if ($phase.get() !== 'living') return
  const info = $sceneInfo.get()
  if (!livingTarget) {
    pickLivingStation()
    return
  }
  if (info.walking) {
    livingSince = 0
    return
  }
  if (info.station === livingTarget) {
    if (!livingSince) {
      livingSince = Date.now()
      /* Aufenthaltsdauer aus der Clip-Länge: Station max. 1–2 Wiederholungen
         (Schublade auf/zu nicht endlos), Bett bleibt der Langschlaf. */
      if (!isSleepStation(livingTarget) && livingTarget !== 'roam' && livingTarget !== 'dining') {
        const dur = Number(info.loopDur) || 0
        if (dur > 0.2) {
          /* Kochen ist ein Sonderfall: länger rühren (6–10 Cook-Loops ≈ 25–45 s),
             sonst 1–2 Wiederholungen (Schublade auf/zu, Fensterblick …). */
          const reps = livingTarget === 'stove' ? 6 + Math.floor(Math.random() * 5) : 1 + Math.floor(Math.random() * 2)
          livingDwellMs = Math.round(dur * 1000 * reps + 600)
        }
      }
    }
    /* Am Esstisch: nach 4 s einmal DiningEat, dann weiter sitzen */
    if (livingTarget === 'dining' && info.loop === 'DiningIdle' && !livingEatAt) livingEatAt = Date.now() + 4000
    if (livingTarget === 'dining' && livingEatAt && Date.now() >= livingEatAt) {
      livingEatAt = 0
      postScene({ t: 'cmd', name: 'eat', value: '' })
    }
    if (Date.now() - livingSince >= livingDwellMs) pickLivingStation()
  } else {
    /* Ziel nicht angekommen/erreichbar (z. B. Anker zugestellt) -> nach 4 s neu wählen */
    if (!livingSince) livingSince = Date.now()
    if (Date.now() - livingSince >= 4000) pickLivingStation()
  }
}

function startLiving() {
  if (livingRunning) return
  livingRunning = true
  $phase.set('living')
  sendEmote('yawn')
  livingTarget = ''
  livingSince = 0
  livingNext = setInterval(livingStep, 1000)
  livingStep()
}

const LIVING_IDLE_SECONDS = 25

function livingIdleMs() {
  const sec = Number(($settings.get() || {}).living_idle_seconds)
  return Math.max(5, Number.isFinite(sec) && sec > 0 ? sec : LIVING_IDLE_SECONDS) * 1000
}

function touchActivity() {
  if (livingRunning) stopLiving()
  if (livingTimer) clearTimeout(livingTimer)
  livingTimer = setTimeout(startLiving, livingIdleMs())
  return true
}

/* Meeting-Idle: wenn eine Weile nichts passiert (nach dem Sprechen), steht
   Der Avatar steht auf und geht an eine Station (Fenster/Akten/Küche). Jedes Event bricht
   das ab; message.start schickt ihn zurück an den Schreibtisch. */
function sendEmote(name) {
  postScene({ t: 'cmd', name: 'emote', value: name })
}

function emoteForError(prefix) {
  if (String(prefix || '').indexOf('TTS') >= 0) sendEmote('sad')
  else sendEmote('sad')
}

/* Werkzeug -> Anker-Station (symbolisch: Akten=Arbeit an Notizen/Memory,
   Küche=Skills, Rohrpost=IOWAP/Delegation, Fenster=Web/Pause). */
const TOOL_STATIONS = [
  [/^skills?_/i, 'stove'],
  [/^(memory|session_search|todo)/i, 'files'],
  [/iowap|delegate|subagent|spawn/i, 'tube'],
  [/^(web_|browse|firecrawl|playwright|browser)/i, 'window'],
  [/^(read_file|write_file|patch|search_files|list_dir|list_files|glob|grep|terminal|bash|exec)/i, 'files'],
  [/(_file|_files|_dir)$/i, 'files']
]

function stationForTool(name) {
  for (const [re, st] of TOOL_STATIONS) if (re.test(String(name || ''))) return st
  return ''
}

function bindEvents(ctx) {
  const disposers = []
  let timer = null
  const setPhase = (p) => {
    if ($phase.get() === p) return
    $phase.set(p)
    postScene({ t: 'phase', value: p })
  }
  const bump = (p, ms) => {
    setPhase(p)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => setPhase('idle'), ms)
  }

  touchActivity()

  disposers.push(
    host.onEvent('message.start', (ev) => {
      if (!matchSession(ev)) return
      touchActivity()
      if (!$meeting.get()) return // no meeting -> the Nook transcript stays untouched
      meetTurnEpoch = meet.epoch
      resetMeetReveal()
      if (speechWillSpeak()) {
        meetReveal.pending = true
        meetReveal.buffered = ''
      } else {
        streamBegin()
      }
      meetAckDisarm()
      meetAckArm(meet.epoch)
      bump('thinking', 20000)
      const info = $sceneInfo.get()
      if (info.walking || (info.station && info.station !== 'desk')) sendGo('desk')
    }),
    host.onEvent('message.delta', (ev) => {
      if (!matchSession(ev)) return
      touchActivity()
      if (!$meeting.get()) return // ordinary chat outside a meeting never enters the Nook log
      if (meetTurnEpoch !== meet.epoch) return // fragment of an older turn
      const p = (ev && ev.payload) || {}
      if (typeof p.text === 'string' && p.text) {
        meetAck.replySeen = true // model is speaking a reply: no more interim lines this turn
        if (meetReveal.pending || meetReveal.started) {
          meetReveal.buffered += p.text
          if (meetReveal.started) meetRevealTick()
        } else {
          streamDelta(p.text)
        }
      }
      bump('working', 8000)
    }),
    host.onEvent('thinking.delta', (ev) => matchSession(ev) && touchActivity() && bump('thinking', 8000)),
    host.onEvent('reasoning.delta', (ev) => matchSession(ev) && touchActivity() && bump('thinking', 8000)),
    host.onEvent('tool.start', (ev) => {
      if (!matchSession(ev)) return
      touchActivity()
      bump('working', 8000)
      const p = (ev && ev.payload) || {}
      const name = String(p.name || (p.tool && p.tool.name) || p.toolName || '')
      meetAckNoteTool(name)
      const st = stationForTool(name)
      if (st && $meeting.get()) sendGo(st)
    }),
    host.onEvent('tool.generating', (ev) => matchSession(ev) && touchActivity() && bump('working', 8000)),
    host.onEvent('tool.complete', (ev) => {
      if (!matchSession(ev)) return
      touchActivity()
      bump('working', 4000)
      meetAck.tool = null
    }),
    host.onEvent('message.complete', (ev) => {
      if (!matchSession(ev)) return
      touchActivity()
      if (!$meeting.get()) {
        bump('speaking', 3000) // ordinary desktop chat: animate, never record or speak
        return
      }
      if (meetTurnEpoch !== meet.epoch) return // late result of an older turn
      meetAckDisarm()
      const payload = (ev && ev.payload) || {}
      const text = typeof payload.text === 'string' ? payload.text : ''
      meetTurnEpoch = -1
      if (meetReveal.pending || meetReveal.started) {
        /* Text bleibt gepuffert, bis die Sprachausgabe wirklich ansetzt. */
        meetReveal.final = text || meetReveal.buffered
        meetReveal.done = true
        if (meetReveal.final) {
          const ep = meet.epoch
          void speak(meetReveal.final, null, () => startMeetReveal(ep))
            .catch(() => {})
            .finally(() => startMeetReveal(ep))
        } else {
          startMeetReveal(meet.epoch)
          bump('speaking', 3000)
        }
        return
      }
      const finalText = streamFinish(text)
      if (finalText) {
        void speak(finalText)
      } else {
        bump('speaking', 3000)
      }
    })
  )

  disposers.push(
    host.onEvent('plugin.hermes-nook.meet.open', () => {
      $meetOpen.set(true)
    })
  )

  /* Agent commands the avatar (nook_scene tool): go <station>, eat, emote/wave */
  disposers.push(
    host.onEvent('plugin.hermes-nook.scene.cmd', (ev) => {
      const p = (ev && typeof ev === 'object' ? (ev.payload && typeof ev.payload === 'object' ? ev.payload : ev) : {}) || {}
      const cmd = String(p.cmd || '').toLowerCase()
      const value = String(p.value || '').toLowerCase()
      const halt = () => {
        if (livingNext) {
          clearInterval(livingNext)
          livingNext = null
        }
        livingRunning = false
        livingTarget = ''
        livingSince = 0
        livingEatAt = 0
        if (livingTimer) {
          clearTimeout(livingTimer)
          livingTimer = null
        }
        if ($phase.get() === 'living') {
          $phase.set('idle')
          postScene({ t: 'phase', value: 'idle' })
        }
      }
      if (cmd === 'go' && value) {
        halt()
        sendGo(value)
      } else if (cmd === 'eat') {
        postScene({ t: 'cmd', name: 'eat', value: '' })
      } else if (cmd === 'emote') {
        sendEmote(value || 'wave')
      } else if (cmd === 'wave') {
        sendEmote('wave')
      } else if (cmd === 'gesture') {
        halt()
        postScene({ t: 'cmd', name: 'gesture', value })
      } else if (cmd === 'light') {
        halt()
        postScene({ t: 'cmd', name: 'light', value })
      } else if (cmd === 'tv') {
        postScene({ t: 'cmd', name: 'tv', value: value || 'off' })
      }
    })
  )

  const onMessage = (ev) => {
    const d = ev.data
    if (!d || typeof d !== 'object') return
    let from = null
    for (const f of sceneFrames) {
      if (f && f.contentWindow === ev.source) {
        from = f
        break
      }
    }
    if (!from) return
    if (d.t === 'scene.ready') {
      paneFrame = from
      sendSceneInit()
    } else if (d.t === 'scene.lights' && d.detail && typeof d.detail === 'object') {
      const li = d.detail
      const cur = $settings.get() || {}
      if (li.tint) $fLightTint.set(String(li.tint))
      $fLightMulti.set(li.multi !== false)
      const body = { lights: { ...(cur.lights || {}), ...li } }
      pluginCtx.rest('/settings', { method: 'PUT', body }).then((r) => { if (r && r.settings) $settings.set(r.settings) }).catch(() => {})
    } else if (d.t === 'asset.request') {
      ctx
        .rest('/asset?name=' + encodeURIComponent(d.name))
        .then((r) => postScene({ t: 'asset.reply', id: d.id, b64: r.b64 }, ev.source))
        .catch((e) => postScene({ t: 'asset.reply', id: d.id, error: String(e && e.message ? e.message : e) }, ev.source))
    } else if (d.t === 'scene.built') {
      $sceneStatus.set(tr('loaded'))
    } else if (d.t === 'scene.state') {
      $sceneInfo.set({
        station: String(d.station || ''),
        walking: !!d.walking,
        phase: String(d.phase || ''),
        loop: String(d.loop || ''),
        loopDur: Number(d.loopDur) || 0
      })
    } else if (d.t === 'scene.error') {
      $sceneErr.set(String(d.message || 'Szene-Fehler'))
    }
  }
  if (typeof window !== 'undefined') window.addEventListener('message', onMessage)

  ctx.onDispose(() => {
    try {
      endMeeting()
      closeNookWorkspace()
    } catch {
      /* Plugin wird ohnehin entladen */
    }
    for (const dsp of disposers) {
      try {
        if (dsp) dsp()
      } catch {
        /* keinop */
      }
    }
    if (timer) clearTimeout(timer)
    if (livingTimer) clearTimeout(livingTimer)
    if (livingNext) clearInterval(livingNext)
    if (typeof window !== 'undefined') window.removeEventListener('message', onMessage)
  })
}

/* ------------------------------------------------------------------ */
/* Plugin export                                                       */
/* ------------------------------------------------------------------ */

export default {
  id: ID,
  name: 'Hermes Nook',
  register(ctx) {
    pluginCtx = ctx
    tr = (k, ...a) => ctx.i18n.t(k, ...a)
    /* plugin strings: en + de (app locale wins, then en) */
    ctx.i18n.register({
      en: {
        building: 'building …',
        errBootstrap: 'Empty bootstrap — backend does not deliver scene.html',
        errBackend: 'Backend unreachable (/bootstrap): ',
        errNoMic: 'No microphone access in this client',
        micPrefix: 'Mic: ',
        micOn: 'Mic on',
        mcAckCode: 'On it.',
        mcAckDefault: 'One moment.',
        mcAckWeb: 'Let me check that.',
        mcProgCode: 'Still on it, working through the details.',
        mcProgCodeLater: 'Still working, putting it all together.',
        mcProgDefault: 'Still working on it.',
        mcProgDefaultLater: 'Just a moment, this takes a little while.',
        mcProgRead: 'Still checking, reading through the details.',
        mcProgReadLater: 'Still reading, pulling out what matters.',
        mcProgSearch: 'Still checking, looking through sources.',
        mcProgSearchLater: 'Still checking, comparing what I found.',
        micMuted: 'Mic off (capture stopped)',
        errNoSession: 'No confirmed session — message not sent',
        submitFailed: 'Message was rejected — not sent',
        heard: 'heard: ',
        sttErr: 'STT error: ',
        ttsErr: 'TTS error: ',
        unknown: 'unknown',
        closeEsc: 'Close (Esc)',
        microphone: 'Microphone',
        noMics: '— no microphones found —',
        speaker: 'Speaker',
        noSpks: '— no speakers found —',
        cancel: 'Cancel',
        meetingTitle: 'Meeting',
        startMeeting: 'Start Meeting',
        winErr: 'Window: ',
        saveFailed: 'Save failed',
        errorPrefix: 'Error: ',
        settings: 'Settings',
        backToCamera: 'Back to camera',
        avatar: 'Avatar',
        hermobotLabel: 'Hermobot (charging dock)',
        livingIdle: 'Living mode after … seconds idle (default 25)',
    chatEmpty: 'No messages yet — speak or type below.',
    anchorLegend: 'Dots = anchor points (line = facing), arrow = anchor side',
        save: 'Save',
        roomEditOpen: 'Edit room (floor plan)',
        settingsHint: 'STT/TTS: Hermes config (stt.* / tts.*), room layout via floor plan.',
        meetBindLabel: 'Session binding',
        meetBindActive: 'Bound on start to active chat',
        meetBindNone: 'No active chat — a fresh chat is started',
        meetBindCurrent: 'Active chat',
        meetBindNew: 'New chat (fresh draft)',
        clockZone: 'Wall clocks: time zone',
        clock12: '12-hour format',
        clockDate: 'Show date',
        clockSeconds: 'Show seconds',
        framePhoto: 'Pictures & videos',
        tvVideo: 'TV playlist',
        lightStrips: 'Light strips on',
        lightMulti: 'Multicolor light',
        lightColor: 'Light color',
        lightPower: 'Brightness',
        lightSpread: 'Light spread',
        roomFinish: 'Walls and ceiling',
        mediaLabel: 'Pictures & videos',
        mediaEmpty: 'No media yet',
        mediaAdd: 'Add pictures/videos',
        mediaSeconds: 'Image duration (s)',
        finish_wall: 'All walls',
        finish_wallBack: 'Back · door',
        finish_wallFront: 'Front',
        finish_wallLeft: 'Left · window',
        finish_wallRight: 'Right',
        finish_ceiling: 'Ceiling',
        finish_ink: 'Pattern',
        paperLabel: 'Wallpaper',
        paper_strokes: 'Color strokes',
        paper_plain: 'Solid',
        paper_linen: 'Linen',
        paper_stripes: 'Stripes',
        paper_deco: 'Art Deco',
        paper_leaves: 'Leaves',
        paper_diamonds: 'Diamonds',
        paperSize: 'Repeat size',
        finishReset: 'Reset surfaces',
        saved: 'saved ✓',
        saveFailedPrefix: 'Save failed: ',
        floorPlan: 'Floor plan',
        startMeetingBtn: '▶ Start meeting',
        roomEditorTitle: 'Edit room',
        roomLabel: 'Room',
        roomTemplate: 'Template …',
        roomNewPh: 'name for the new room',
        roomSaveAs: 'Save as',
        roomLoaded: 'room loaded ✓',
        roomSavedAs: 'saved as new room ✓',
        roomDeleted: 'room deleted',
        roomNameNeeded: 'enter a name for the new room',
        templateLoaded: 'template loaded — "Save as" to keep it',
        moveHint: 'Tap or drag furniture to move',
        remove: 'Remove',
        addModule: 'Add module …',
        conflicts: (n) => `Conflicts: ${n} (marked red) — overlap or wall`,
        noConflicts: 'No conflicts',
        apply: 'Apply',
        phaseIdle: 'ready',
        phaseThinking: 'thinking …',
        phaseWorking: 'working …',
        phaseSpeaking: 'speaking',
        phaseLiving: 'alone in the room',
        phasePrefix: 'Phase: ',
        meetingOff: ' · meeting off',
        stopMeetingBtn: '■ Stop',
        micOnBtn: '🎤 Mic on',
        micOffBtn: '🔇 Mic off',
        agentOnBtn: '🔊 Agent on',
        agentOffBtn: '🔇 Agent muted',
        you: 'You',
        send: 'Send',
        msgAway: 'Agent is away …',
        msgPlaceholder: 'Write a message …',
        loaded: 'loaded',
        palClose: 'Hermes Nook: Close window',
        palMeet: 'Hermes Nook: Start meeting'
      },
      de: {
        building: 'baut auf …',
        errBootstrap: 'Bootstrap leer — Backend liefert scene.html nicht',
        errBackend: 'Backend nicht erreichbar (/bootstrap): ',
        errNoMic: 'Kein Mikrofon-Zugriff in diesem Client',
        micPrefix: 'Mikro: ',
        micOn: 'Mikro an',
        micMuted: 'Mikro aus (Aufnahme gestoppt)',
        errNoSession: 'Keine bestätigte Session — nicht gesendet',
        submitFailed: 'Nachricht wurde abgelehnt — nicht gesendet',
        heard: 'gehört: ',
        sttErr: 'STT-Fehler: ',
        ttsErr: 'TTS-Fehler: ',
        unknown: 'unbekannt',
        closeEsc: 'Schließen (Esc)',
        microphone: 'Mikrofon',
        noMics: '— keine Mikrofone gefunden —',
        speaker: 'Lautsprecher',
        noSpks: '— keine Lautsprecher gefunden —',
        cancel: 'Abbrechen',
        meetingTitle: 'Meeting',
        startMeeting: 'Start Meeting',
        winErr: 'Fenster: ',
        saveFailed: 'Speichern fehlgeschlagen',
        errorPrefix: 'Fehler: ',
        settings: 'Einstellungen',
        backToCamera: 'Zurück zur Kamera',
        avatar: 'Avatar',
        hermobotLabel: 'Hermobot (Ladestation)',
        livingIdle: 'Living-Mode nach … Sekunden Leerlauf (Standard 25)',
    chatEmpty: 'Noch keine Nachrichten — sprich oder tippe unten.',
    anchorLegend: 'Punkte = Ankerpunkte (Linie = Blickrichtung), Pfeil = Anker-Seite',
        save: 'Speichern',
        roomEditOpen: 'Raum einrichten (Grundriss)',
        settingsHint: 'STT/TTS: Hermes-Config (stt.* / tts.*), Raum-Layout per Grundriss.',
        meetBindLabel: 'Session-Bindung',
        meetBindActive: 'Wird beim Start an aktiven Chat gebunden',
        meetBindNone: 'Kein aktiver Chat — es wird ein neuer Chat gestartet',
        meetBindCurrent: 'Aktiver Chat',
        meetBindNew: 'Neuer Chat (frischer Draft)',
        clockZone: 'Wanduhren: Zeitzone',
        clock12: '12-Stunden-Format',
        clockDate: 'Datum anzeigen',
        clockSeconds: 'Sekunden anzeigen',
        framePhoto: 'Foto für Bilderrahmen',
        tvVideo: 'TV-Video (stumm, Schleife)',
        lightStrips: 'Lichtleisten an',
        lightMulti: 'Mehrfarbiges Licht',
        lightColor: 'Lichtfarbe',
        lightPower: 'Helligkeit',
        lightSpread: 'Lichtbreite',
        roomFinish: 'Wände und Decke',
        mediaLabel: 'Bilder & Videos',
        mediaEmpty: 'Noch keine Medien',
        mediaAdd: 'Bilder/Videos hinzufügen',
        mediaSeconds: 'Bilddauer (Sek.)',
        finish_wall: 'Alle Wände',
        finish_wallBack: 'Hinten · Tür',
        finish_wallFront: 'Vorn',
        finish_wallLeft: 'Links · Fenster',
        finish_wallRight: 'Rechts',
        finish_ceiling: 'Decke',
        finish_ink: 'Musterfarbe',
        paperLabel: 'Tapete',
        paper_strokes: 'Bunte Striche',
        paper_plain: 'Einfarbig',
        paper_linen: 'Leinen',
        paper_stripes: 'Streifen',
        paper_deco: 'Art déco',
        paper_leaves: 'Blätter',
        paper_diamonds: 'Rauten',
        paperSize: 'Mustergröße',
        finishReset: 'Oberflächen zurücksetzen',
        saved: 'gespeichert ✓',
        saveFailedPrefix: 'Speichern fehlgeschlagen: ',
        floorPlan: 'Grundriss',
        startMeetingBtn: '▶ Meeting starten',
        roomEditorTitle: 'Raum einrichten',
        roomLabel: 'Raum',
        roomTemplate: 'Vorlage …',
        roomNewPh: 'Name für neuen Raum',
        roomSaveAs: 'Speichern als',
        roomLoaded: 'Raum geladen ✓',
        roomSavedAs: 'als neuer Raum gespeichert ✓',
        roomDeleted: 'Raum gelöscht',
        roomNameNeeded: 'Bitte einen Namen für den neuen Raum eingeben',
        templateLoaded: 'Vorlage geladen — mit "Speichern als" sichern',
        moveHint: 'Möbel antippen/anziehen zum Verschieben',
        remove: 'Entfernen',
        addModule: 'Modul hinzufügen …',
        conflicts: (n) => `Konflikte: ${n} (rot markiert) — Überlappung oder Wand`,
        noConflicts: 'Keine Konflikte',
        apply: 'Übernehmen',
        mcAckCode: 'Bin dran.',
        mcAckDefault: 'Moment noch.',
        mcAckWeb: 'Schau gleich nach.',
        mcProgCode: 'Bin noch dran, gehe die Details durch.',
        mcProgCodeLater: 'Arbeite noch, setze alles zusammen.',
        mcProgDefault: 'Bin noch dran.',
        mcProgDefaultLater: 'Moment noch, das dauert ein bisschen.',
        mcProgRead: 'Schau noch was nach, lese die Details.',
        mcProgReadLater: 'Lese noch, ziehe das Wichtigste heraus.',
        mcProgSearch: 'Schau noch was nach, gehe die Quellen durch.',
        mcProgSearchLater: 'Schau noch was nach, vergleiche, was ich gefunden habe.',
        phaseIdle: 'bereit',
        phaseThinking: 'denkt nach …',
        phaseWorking: 'arbeitet …',
        phaseSpeaking: 'spricht',
        phaseLiving: 'allein im Raum',
        phasePrefix: 'Phase: ',
        meetingOff: ' · Meeting aus',
        stopMeetingBtn: '■ Beenden',
        micOnBtn: '🎤 Mic an',
        micOffBtn: '🔇 Mic aus',
        agentOnBtn: '🔊 Agent laut',
        agentOffBtn: '🔇 Agent stumm',
        you: 'Du',
        send: 'Senden',
        msgAway: 'Agent ist unterwegs …',
        msgPlaceholder: 'Nachricht schreiben …',
        loaded: 'geladen',
        palClose: 'Hermes Nook: Fenster schließen',
        palMeet: 'Hermes Nook: Meeting starten'
      }
    })
    bindEvents(ctx)
    void loadBootstrap(ctx)

    /* Das Raum-Fenster läuft über host.openWorkspace (Tab mit Schließen-Knopf).
       Die alte Zone-Pane nur noch als Fallback für App-Builds ohne openWorkspace —
       sie erzeugte sonst doppelte Szenen-Frames und wiederhergestellte Alt-Tabs. */
    if (typeof host.openWorkspace !== 'function') {
      ctx.register({
        id: 'pane',
        area: PANES_AREA,
        title: 'Hermes Nook',
        data: { placement: 'right', width: '380px' },
        render: () => jsx(AvatarPane, {})
      })
    }

    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      render: () => jsx(MeetChip, {})
    })

    ctx.register({
      id: 'window-close',
      area: PALETTE_AREA,
      data: {
        id: 'hermes-nook.window.close',
        label: tr('palClose'),
        keywords: ['meet', 'fenster', 'schließen', 'close', 'window', 'avatar'],
        run: () => closeNookWorkspace()
      }
    })

    ctx.register({
      id: 'meet',
      area: PALETTE_AREA,
      data: {
        id: 'hermes-nook.meet',
        label: tr('palMeet'),
        keywords: ['meet', 'agent', 'avatar', 'meeting'],
        run: () => {
          openNookWorkspace()
          $meetOpen.set(true)
        }
      }
    })
  }
}

/* test hook (inert in the app — the loader uses the default export only) */
export const __test = {
  $meetBind,
  $settingsOpen,
  $settings,
  $edit,
  $chat,
  $phase,
  $settingsMsg,
  $meeting,
  $mutedUser,
  $voiceMsg,
  $draft,
  $avatars,
  $layout,
  $media,
  $finish,
  $modDefs,
  meet,
  cleanForSpeech,
  splitSentences,
  watchedSessionId,
  liveSessionId,
  matchSession,
  setUserMuted,
  startMic,
  stopMic,
  startMeeting,
  startMeetingAudio,
  stopMeetingAudio,
  endMeeting,
  stopMeetingAndClose,
  finishUtterance,
  submitUserText,
  safeSubmit,
  speak,
  stopSpeech,
  MEET_ACK,
  meetAck,
  meetAckArm,
  meetAckDisarm,
  meetAckTick
}
