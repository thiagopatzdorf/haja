// Minimal Nostr client that answers the relay's NIP-42 AUTH challenge by itself.
// Runs in the browser and in Node >= 22 (both have a global WebSocket).
//
// It survives a dead socket: a phone closes the WebSocket when the app goes to the background, and before this a
// reply typed after unlocking waited forever on the dead socket (the text vanished and nothing was sent). Now the
// client reconnects by itself, signs AUTH again, re-opens every live subscription, resends what was not confirmed,
// and a publish that gets no answer in time fails instead of hanging, so the app can give the text back.
//
// iPhone also leaves "zombie" sockets: after the phone wakes up the socket still says OPEN, but nothing goes
// through (2026-11-15, the reply still froze after the first fix, which only reconnected on a CLOSED socket).
// So the client never trusts readyState: a ping (a REQ the relay must answer with EOSE) proves the line is alive,
// on wake-up, every `pingEveryMs` while open, and when a publish gets no OK quickly; no answer = new socket.
import { finalizeEvent } from 'nostr-tools/pure'

export function connect(url, secretKey, {
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = 10_000,
  publishTimeoutMs = 15_000,
  retryMs = [500, 1000, 2000, 5000, 10_000],
  pingTimeoutMs = 3000,
  pingEveryMs = 30_000,
  okSlowMs = 4000,
  onState = () => {},
} = {}) {
  return new Promise((resolve, reject) => {
    let ws = null
    let authed = false
    let authId = null
    let closedByUser = false
    let everAuthed = false
    let attempt = 0
    let retryTimer = null
    let authTimer = null
    let pingTimer = null
    let beat = null
    const pings = new Map() // ping sub id -> resolve
    const pending = new Map() // event id -> { ev, res, timer }
    const subs = new Map() // sub id -> { filters, onEvent, onEose }

    const sendRaw = (msg) => { if (authed && ws?.readyState === 1) ws.send(JSON.stringify(msg)) }

    const api = {
      get authed() { return authed },
      publish(ev) {
        return new Promise((res) => {
          const timer = setTimeout(() => {
            pending.delete(ev.id)
            res({ ok: false, message: 'no answer from the server' })
            api.wake()
          }, publishTimeoutMs)
          // No OK quickly = the socket may be a zombie: prove it, and on silence reconnect (pending is resent).
          const slow = setTimeout(() => { if (pending.has(ev.id)) check() }, okSlowMs)
          pending.set(ev.id, { ev, res, timer, slow })
          sendRaw(['EVENT', ev])
        })
      },
      subscribe(filters, { onEvent = () => {}, onEose = () => {} } = {}) {
        const id = Math.random().toString(36).slice(2, 10)
        subs.set(id, { filters, onEvent, onEose })
        sendRaw(['REQ', id, ...filters])
        return { id, close: () => { if (subs.delete(id)) sendRaw(['CLOSE', id]) } }
      },
      /** Fetches what is stored now (until EOSE) and closes the subscription. */
      query(filters) {
        return new Promise((res, rej) => {
          const out = []
          const sub = api.subscribe(filters, {
            onEvent: (ev) => out.push(ev),
            onEose: (err) => { sub.close(); err ? rej(new Error(err)) : res(out) },
          })
        })
      },
      /** Call when the app comes back to the foreground or the network returns: reconnects now if the socket is gone. */
      wake() {
        if (closedByUser || !everAuthed) return
        if (!ws || ws.readyState === 2 || ws.readyState === 3) { clearTimeout(retryTimer); attempt = 0; open() } else check()
      },
      close() { closedByUser = true; clearTimeout(retryTimer); clearTimeout(authTimer); clearTimeout(pingTimer); clearInterval(beat); ws?.close() },
    }

    // Asks the relay for nothing; it must answer EOSE. Silence means the socket is dead even if it says OPEN.
    function check() {
      if (closedByUser || !authed || pingTimer) return
      const sock = ws
      const id = 'ping' + Math.random().toString(36).slice(2, 8)
      pingTimer = setTimeout(() => {
        pingTimer = null
        pings.delete(id)
        if (ws === sock && !closedByUser) { onState('reconnecting'); attempt = 0; open(); try { sock.close() } catch {} }
      }, pingTimeoutMs)
      pings.set(id, () => { clearTimeout(pingTimer); pingTimer = null })
      try { sock.send(JSON.stringify(['REQ', id, { ids: ['0'.repeat(64)], limit: 1 }])) } catch {}
    }

    function afterAuth() {
      authed = true
      attempt = 0
      // Everything that was live before the socket died comes back: subscriptions and unconfirmed events.
      for (const [id, s] of subs) ws.send(JSON.stringify(['REQ', id, ...s.filters]))
      for (const p of pending.values()) ws.send(JSON.stringify(['EVENT', p.ev]))
      onState('online')
      clearInterval(beat)
      if (pingEveryMs > 0) beat = setInterval(check, pingEveryMs)
      if (!everAuthed) { everAuthed = true; resolve(api) }
    }

    function retry() {
      if (closedByUser) return
      onState('reconnecting')
      const wait = retryMs[Math.min(attempt, retryMs.length - 1)]
      attempt += 1
      clearTimeout(retryTimer)
      retryTimer = setTimeout(open, wait)
    }

    function open() {
      authed = false
      clearTimeout(pingTimer); pingTimer = null; pings.clear()
      const sock = new WebSocketImpl(url)
      ws = sock
      clearTimeout(authTimer)
      authTimer = setTimeout(() => {
        if (ws !== sock || authed) return
        if (!everAuthed) return reject(new Error('haja: relay did not ask for AUTH in time'))
        sock.close()
      }, timeoutMs)

      sock.onmessage = (m) => {
        if (ws !== sock) return
        let msg
        try { msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString()) } catch { return }
        const [type] = msg
        if (type === 'AUTH') {
          const auth = finalizeEvent({
            kind: 22242,
            created_at: Math.floor(Date.now() / 1000),
            tags: [['relay', url], ['challenge', msg[1]]],
            content: '',
          }, secretKey)
          authId = auth.id
          sock.send(JSON.stringify(['AUTH', auth]))
        } else if (type === 'OK' && msg[1] === authId) {
          clearTimeout(authTimer)
          if (!msg[2]) {
            closedByUser = true
            if (!everAuthed) reject(new Error(`haja: auth refused (${msg[3]})`))
            return sock.close()
          }
          afterAuth()
        } else if (type === 'OK') {
          const p = pending.get(msg[1])
          if (!p) return
          clearTimeout(p.timer)
          clearTimeout(p.slow)
          pending.delete(msg[1])
          p.res({ ok: msg[2], message: msg[3] })
        } else if (type === 'EVENT') {
          subs.get(msg[1])?.onEvent(msg[2])
        } else if (type === 'EOSE') {
          const ping = pings.get(msg[1])
          if (ping) { pings.delete(msg[1]); ping(); sock.send(JSON.stringify(['CLOSE', msg[1]])); return }
          subs.get(msg[1])?.onEose()
        } else if (type === 'CLOSED') {
          subs.get(msg[1])?.onEose(msg[2])
        }
      }
      sock.onerror = () => {
        if (ws !== sock) return
        if (!everAuthed) { clearTimeout(authTimer); closedByUser = true; reject(new Error(`haja: cannot reach ${url}`)) }
      }
      sock.onclose = () => {
        if (ws !== sock) return
        authed = false
        clearTimeout(authTimer)
        clearInterval(beat)
        if (everAuthed) retry()
      }
    }

    open()
  })
}
