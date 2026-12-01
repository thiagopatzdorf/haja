// A phone kills the WebSocket when the app goes to the background. Before the client reconnected, a reply typed
// after unlocking waited forever on the dead socket: the text vanished from the box and nothing reached the other side.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { finalizeEvent } from 'nostr-tools/pure'
import { connect } from '../lib/client.js'
import { openWrap, sendText } from '../lib/messages.js'
import { person, startRelay } from './helpers.mjs'

const fast = { retryMs: [50] }
const until = async (cond, ms = 3000) => {
  const t0 = Date.now()
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 20)) }
}

test('a reply sent after the phone dropped the socket still reaches the other side', async () => {
  const { relay, url } = await startRelay({ now: () => Math.floor(Date.now() / 1000) })
  const [mae, filho] = [person(), person()]
  const cm = await connect(url, mae.sk, fast)
  const cf = await connect(url, filho.sk, fast)
  const got = []
  cm.subscribe([{ kinds: [1059], '#p': [mae.pk] }], { onEvent: (w) => { const m = openWrap(mae.sk, w); if (m) got.push(m.text) } })

  relay.dropConnections()
  await sendText(cf, filho.sk, mae.pk, 'oi mãe') // typed while the socket is dead
  await until(() => got.includes('oi mãe'))
  cm.close(); cf.close(); await relay.close()
})

test('the app waking up reconnects at once instead of waiting for the next retry', async () => {
  const { relay, url } = await startRelay({ now: () => Math.floor(Date.now() / 1000) })
  const a = person()
  const states = []
  const c = await connect(url, a.sk, { retryMs: [60_000], onState: (s) => states.push(s) })
  relay.dropConnections()
  await until(() => states.includes('reconnecting'))
  c.wake()
  await until(() => c.authed)
  assert.deepEqual(states, ['online', 'reconnecting', 'online'])
  c.close(); await relay.close()
})

test('a publish with no answer fails in time instead of hanging forever', async () => {
  // A server that does AUTH and then never answers anything: the old client waited here for ever.
  class Mudo {
    constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onmessage?.({ data: JSON.stringify(['AUTH', 'x']) }) }) }
    send(raw) {
      const msg = JSON.parse(raw)
      if (msg[0] === 'AUTH') setTimeout(() => this.onmessage?.({ data: JSON.stringify(['OK', msg[1].id, true, '']) }))
    }
    close() { this.readyState = 3 }
  }
  const a = person()
  const c = await connect('ws://mudo', a.sk, { WebSocketImpl: Mudo, publishTimeoutMs: 100 })
  const ev = finalizeEvent({ kind: 1059, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'x' }, a.sk)
  const r = await c.publish(ev)
  assert.equal(r.ok, false)
  c.close()
})

test('a zombie socket (says OPEN, passes nothing) is replaced and the reply still arrives', async () => {
  // What the iPhone does after waking up: readyState stays 1 but nothing goes through either way.
  const sockets = []
  class Congelavel extends WebSocket {
    constructor(url) { super(url); this.morto = false; sockets.push(this) }
    send(x) { if (!this.morto) super.send(x) }
    set onmessage(f) { super.onmessage = (m) => { if (!this.morto) f(m) } }
  }
  const { relay, url } = await startRelay({ now: () => Math.floor(Date.now() / 1000) })
  const [mae, filho] = [person(), person()]
  const cm = await connect(url, mae.sk, fast)
  const cf = await connect(url, filho.sk, { ...fast, WebSocketImpl: Congelavel, okSlowMs: 200, pingTimeoutMs: 200, pingEveryMs: 0 })
  const got = []
  cm.subscribe([{ kinds: [1059], '#p': [mae.pk] }], { onEvent: (w) => { const m = openWrap(mae.sk, w); if (m) got.push(m.text) } })

  sockets[0].morto = true
  assert.equal(sockets[0].readyState, 1, 'the zombie still says OPEN')
  await sendText(cf, filho.sk, mae.pk, 'oi mãe, de novo')
  await until(() => got.includes('oi mãe, de novo'))
  assert.ok(sockets.length >= 2, 'a new socket replaced the zombie')
  cm.close(); cf.close(); await relay.close()
})
