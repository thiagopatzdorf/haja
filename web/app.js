// Haja web client. Layout rules: docs/DESIGN.md (checked by tests/layout.e2e.mjs).
// History lives on this device (localStorage); the relay keeps 7 days at most.
import { connect, finalizeEvent, generateSecretKey, getPublicKey, npubEncode, nsecEncode, openWrap, parsePubkey, parseSecret, qrcode, readInbox, sendText } from './vendor/nostr.js'

const $ = (id) => document.getElementById(id)
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem('haja.' + k)) ?? d } catch { return d } },
  set: (k, v) => { try { localStorage.setItem('haja.' + k, JSON.stringify(v)) } catch {} },
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const relayUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host

let sk = null
let me = null
let client = null
let current = null
let contacts = store.get('contacts', {}) // pubkey -> { name }
let chats = store.get('history', {}) // pubkey -> [{id, from, text, at, agent}]

// ---------- small helpers ----------
let toastTimer = null
function status(t) {
  const el = $('status')
  clearTimeout(toastTimer)
  if (!t) { el.hidden = true; return }
  el.textContent = t
  el.hidden = false
  toastTimer = setTimeout(() => { el.hidden = true }, 3200)
}
const shortKey = (pk) => { const n = npubEncode(pk); return n.slice(0, 10) + '…' + n.slice(-4) }
const label = (pk) => contacts[pk]?.name || shortKey(pk)
function initials(pk) {
  const n = contacts[pk]?.name
  if (!n) return npubEncode(pk).slice(5, 7)
  const parts = n.trim().split(/\s+/)
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
}
// Colour from the key: same person, same colour, on every device. Lightness 30% keeps white initials readable.
const hue = (pk) => parseInt(pk.slice(0, 6), 16) % 360
function paintAvatar(el, pk) { el.textContent = initials(pk); el.style.background = `hsl(${hue(pk)} 45% 30%)` }
const dayKey = (t) => new Date(t * 1000).toDateString()
function dayLabel(t) {
  const d = new Date(t * 1000), today = new Date(), y = new Date(Date.now() - 864e5)
  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === y.toDateString()) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
}
const timeOf = (t) => new Date(t * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
function listTime(t) {
  const d = new Date(t * 1000)
  if (d.toDateString() === new Date().toDateString()) return timeOf(t)
  if (Date.now() - d < 6 * 864e5) return d.toLocaleDateString(undefined, { weekday: 'short' })
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'numeric' })
}
const myLink = () => `${location.origin}/#to=${npubEncode(me)}`

// ---------- views ----------
function show(vista) { document.body.dataset.vista = vista }

function boot() {
  const saved = store.get('key', null)
  if (saved) return start(parseSecret(saved))
  $('welcome').hidden = false
  // Movement is optional: no video for reduced motion or data saver (the poster stays).
  const v = $('heroVideo')
  const quieto = matchMedia('(prefers-reduced-motion: reduce)').matches || navigator.connection?.saveData
  if (!quieto) v.play().catch(() => {})
  $('createForm').onsubmit = (e) => {
    e.preventDefault()
    const key = generateSecretKey()
    store.set('key', hex(key))
    start(key, $('name').value.trim())
  }
  $('haveKey').onclick = () => $('keyDialog').showModal()
  $('importForm').onsubmit = (e) => {
    e.preventDefault()
    try {
      const key = parseSecret($('import').value)
      store.set('key', hex(key))
      $('keyDialog').close()
      start(key)
    } catch { $('importError').textContent = 'That is not a valid secret key.'; $('importError').hidden = false }
  }
}

async function start(key, name) {
  sk = key
  me = getPublicKey(sk)
  $('welcome').hidden = true
  $('app').hidden = false
  show('lista')
  renderContacts()
  try {
    client = await connect(relayUrl, sk, { onState: (s) => { document.body.dataset.rede = s } })
  } catch (e) { return status('Cannot reach the server. Check your connection.') }
  const profile = store.get('profile', {})
  if (name) profile.name = name
  store.set('profile', profile)
  // The relay forgets everything after 7 days, so the profile is republished on every start.
  if (profile.name) client.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ name: profile.name }) }, sk))

  for (const m of await readInbox(client, sk)) keep(m)
  client.subscribe([{ kinds: [1059], '#p': [me], since: Math.floor(Date.now() / 1000) - 2 * 24 * 3600 }], {
    onEvent: (w) => { const m = openWrap(sk, w); if (m) keep(m) },
  })
  addFromHash()
  window.addEventListener('hashchange', addFromHash)
  // A phone kills the socket in the background: reconnect the moment the app is back, not on the next retry tick.
  const wake = () => client?.wake()
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake() })
  window.addEventListener('pageshow', wake)
  window.addEventListener('online', wake)
  renderContacts()
  watchNames()
}

const peerOf = (m) => (m.from === me ? m.to : m.from)

function keep(m) {
  const peer = peerOf(m)
  if (!peer) return
  if (!contacts[peer]) { contacts[peer] = { name: null }; store.set('contacts', contacts); watchNames() }
  const list = chats[peer] || (chats[peer] = [])
  if (list.some((x) => x.id === m.id)) return
  list.push({ id: m.id, from: m.from, text: m.text, at: m.at, agent: m.agent })
  list.sort((a, b) => a.at - b.at)
  store.set('history', chats)
  renderContacts()
  if (current === peer) renderMessages()
}

// Names come from a LIVE subscription to the contacts' profiles (kind 0), not a one-off query:
// a friend who signs up a second after we added them (slow network) still shows up by name.
let namesSub = null
function watchNames() {
  const pks = Object.keys(contacts)
  if (!pks.length || !client) return
  namesSub?.close()
  namesSub = client.subscribe([{ kinds: [0], authors: pks }], {
    onEvent: (ev) => {
      try {
        const name = JSON.parse(ev.content).name
        if (!name || !contacts[ev.pubkey]) return
        contacts[ev.pubkey].name = String(name).slice(0, 40)
        store.set('contacts', contacts)
        renderContacts()
        if (current === ev.pubkey) renderHead()
      } catch {}
    },
  })
}

function renderContacts() {
  const ul = $('contacts')
  ul.replaceChildren()
  const order = Object.keys(contacts).sort((a, b) => (chats[b]?.at(-1)?.at || 0) - (chats[a]?.at(-1)?.at || 0))
  $('vazio').hidden = order.length > 0
  ul.hidden = order.length === 0
  for (const pk of order) {
    const li = document.createElement('li')
    const btn = document.createElement('button')
    btn.className = 'contact' + (pk === current ? ' on' : '')
    const av = document.createElement('span')
    av.className = 'avatar'
    av.setAttribute('aria-hidden', 'true')
    paintAvatar(av, pk)
    const textos = document.createElement('span')
    textos.className = 'textos'
    const nome = document.createElement('span')
    nome.className = 'nome'
    nome.textContent = label(pk)
    const previa = document.createElement('span')
    previa.className = 'previa'
    const last = chats[pk]?.at(-1)
    previa.textContent = last ? (last.from === me ? 'You: ' : '') + last.text : 'Say hi'
    textos.append(nome, previa)
    const hora = document.createElement('span')
    hora.className = 'hora'
    hora.textContent = last ? listTime(last.at) : ''
    btn.append(av, textos, hora)
    btn.onclick = () => open(pk)
    li.append(btn)
    ul.append(li)
  }
  if (current) renderHead()
}

function renderHead() {
  $('peer').textContent = label(current)
  paintAvatar($('peerAvatar'), current)
}

function open(pk) {
  current = pk
  $('chatEmpty').hidden = true
  $('chatHead').hidden = false
  $('sendForm').hidden = false
  show('conversa')
  renderContacts()
  renderMessages()
  if (matchMedia('(min-width: 760px)').matches) $('text').focus()
}

const robo = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 2h2v3h4a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h4V2zM9 10a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm6 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm-6 5v1.5h6V15H9z"/></svg>'

function renderMessages() {
  const ol = $('messages')
  ol.replaceChildren()
  const list = chats[current] || []
  let lastDay = null
  list.forEach((m, i) => {
    const d = dayKey(m.at)
    if (d !== lastDay) {
      lastDay = d
      const sep = document.createElement('li')
      sep.className = 'dia'
      sep.textContent = dayLabel(m.at)
      ol.append(sep)
    }
    const prev = list[i - 1], next = list[i + 1]
    const sameAsPrev = prev && prev.from === m.from && dayKey(prev.at) === d && m.at - prev.at < 300
    const sameAsNext = next && next.from === m.from && dayKey(next.at) === d && next.at - m.at < 300
    const li = document.createElement('li')
    li.className = 'msg ' + (m.from === me ? 'mine' : 'theirs') + (sameAsPrev ? ' cont' : '') + (sameAsNext ? ' cont-next' : '')
    if (m.agent) {
      li.dataset.agente = m.agent
      const pill = document.createElement('span')
      pill.className = 'pill-agente'
      pill.innerHTML = robo
      pill.append(`via ${m.agent} · agent`)
      li.append(pill)
    }
    const p = document.createElement('p')
    p.textContent = m.text
    const t = document.createElement('time')
    t.textContent = timeOf(m.at)
    li.append(p, t)
    ol.append(li)
  })
  ol.scrollTop = ol.scrollHeight
}

function addContact(input) {
  const raw = input.includes('#to=') ? input.split('#to=')[1] : input
  const pk = parsePubkey(raw.trim())
  if (pk === me) throw new Error('That link is yours.')
  if (!contacts[pk]) { contacts[pk] = { name: null }; store.set('contacts', contacts) }
  watchNames()
  open(pk)
}

function addFromHash() {
  const m = location.hash.match(/#to=(npub1[0-9a-z]+)/)
  if (!m) return
  try { addContact(m[1]) } catch (e) { status(e.message) }
  window.history.replaceState(null, '', location.pathname)
}

// ---------- events ----------
async function send() {
  const text = $('text').value
  if (!text.trim() || !current || !client) return
  $('text').value = ''
  grow()
  try {
    await sendText(client, sk, current, text)
  } catch (err) { status('Not sent, try again: ' + err.message); if (!$('text').value) $('text').value = text; grow() }
}
$('sendForm').onsubmit = (e) => { e.preventDefault(); send() }
$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send() }
})
function grow() { const t = $('text'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 160) + 'px' }
$('text').addEventListener('input', grow)
$('back').onclick = () => { current = null; show('lista'); $('chatHead').hidden = true; $('sendForm').hidden = true; $('messages').replaceChildren(); $('chatEmpty').hidden = false; renderContacts() }

function openNew() { $('add').value = ''; $('addError').hidden = true; $('newDialog').showModal() }
$('novo').onclick = openNew
$('pasteEmpty').onclick = openNew
$('addForm').onsubmit = (e) => {
  e.preventDefault()
  try { addContact($('add').value); $('newDialog').close() } catch (err) {
    $('addError').textContent = err.message === 'That link is yours.' ? err.message : 'That is not a Haja link or npub.'
    $('addError').hidden = false
  }
}

function openMe() {
  const link = myLink()
  $('myLink').value = link
  const qr = qrcode(0, 'M')
  qr.addData(link)
  qr.make()
  $('qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true })
  $('nsec').hidden = true
  $('meDialog').showModal()
  $('myLink').scrollLeft = 0 // show where the link starts (haja.chat/…), not the tail of the key
}
$('me').onclick = openMe
$('shareEmpty').onclick = openMe
$('copy').onclick = async () => { try { await navigator.clipboard.writeText(myLink()); status('Link copied') } catch { $('myLink').select() } }
$('share').onclick = async () => {
  const text = 'Talk to me on Haja, no phone number needed:'
  if (navigator.share) { try { await navigator.share({ title: 'Haja', text, url: myLink() }); return } catch { return } }
  window.open('https://wa.me/?text=' + encodeURIComponent(`${text} ${myLink()}`), '_blank', 'noopener')
}
$('reveal').onclick = () => { $('nsec').value = nsecEncode(sk); $('nsec').hidden = false }
// Tap outside a sheet closes it.
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', (e) => { if (e.target === d) d.close() })

boot()
