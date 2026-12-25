
import plugin, { __test } from '../desktop/plugin.js'
import { host, __setBundles } from '@hermes/plugin-sdk'

const registrations = []
const disposers = []
const restCalls = []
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
    if (path === '/bootstrap') return { scene_html: '<html></html>', layout: [{ key: 'Bed', x: 0, z: 0, yaw: 0 }], modules: { Bed: { boxes: [[0, 0.3, 0, 1, 0.7, 2]] } }, aktionen: {} }
    if (path.startsWith('/asset')) return { b64: '' }
    if (path === '/voices') return { current: 'felix', available: ['felix', 'testvox', 'lena'], source: 'test' }
    if (path === '/settings') return { settings: {} }
    if (path === '/tts') return { ok: true, mime: 'audio/wav', b64: '' }
    if (path === '/stt') return { ok: true, transcript: 'hallo' }
    return {}
  }
}

plugin.register(ctx)
await new Promise((r) => setTimeout(r, 10))

function walk(node, depth = 0) {
  if (!node || depth > 40) return
  if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1)); return }
  if (typeof node !== 'object') return
  if (typeof node.type === 'function') {
    const out = node.type({ ...(node.props || {}) })
    walk(out, depth + 1)
    return
  }
  if (node.props && node.props.children != null) walk(node.props.children, depth + 1)
}

let renders = 0
for (const r of registrations) {
  if (typeof r.render === 'function') { walk(r.render()); renders++ }
}
console.log('registered:', registrations.map((r) => r.id).join(','), '| renders:', renders)

// open meet dialog via event
host.__emit('plugin.meet-your-agent.meet.open', {})
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
console.log('meet dialog open: ok')

// settings panel + room editor render
__test.$settingsOpen.set(true)
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
__test.$settingsOpen.set(false)
__test.$edit.set(true)
for (const r of registrations) if (typeof r.render === 'function') walk(r.render())
__test.$edit.set(false)
console.log('settings + editor render: ok')

// simulate events
host.__emit('message.start', { session_id: 'sess-1', payload: {} })
host.__emit('tool.start', { session_id: 'sess-1', payload: { name: 'x' } })
host.__emit('message.complete', { session_id: 'sess-1', payload: { text: 'Hallo Welt' } })
console.log('events: ok')
console.log('rest calls:', restCalls.join(' '))
for (const d of disposers) d()
console.log('SMOKE OK')
