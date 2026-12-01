// The phone kills the socket in the background; the reply typed after unlocking must still arrive (2026-11-15, "travou").
import { createRequire } from 'node:module'
import { createRelay } from '../relay/relay.mjs'
import { connect } from '../lib/client.js'
import { readInbox } from '../lib/messages.js'
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools'
const { chromium } = createRequire(import.meta.filename)('playwright')
const r = createRelay({ port: 0 }); const ws = await r.listen(); const u = ws.replace('ws', 'http')
const mae = generateSecretKey()
const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage()
await p.goto(u + '/#to=' + nip19.npubEncode(getPublicKey(mae)))
await p.fill('#name', 'Thiago'); await p.click('#create')
await p.waitForSelector('#sendForm:not([hidden])', { timeout: 10000 }).catch(async () => { await p.click('#contacts li') })
await p.waitForSelector('#sendForm:not([hidden])')
r.dropConnections() // the phone went to the background
await p.waitForTimeout(300)
await p.fill('#text', 'oi mãe, cheguei'); await p.click('#send')
const cm = await connect(ws, mae)
let ok = false
for (let i = 0; i < 50 && !ok; i++) { ok = (await readInbox(cm, mae)).some((m) => m.text === 'oi mãe, cheguei'); if (!ok) await p.waitForTimeout(200) }
const vazia = (await p.inputValue('#text')) === ''
if (!ok) { console.error('FAIL: the reply sent after the socket dropped never arrived'); process.exitCode = 1 } else console.log('reconexao ok: reply after a dropped socket arrived', vazia ? '' : '(box not cleared)')
cm.close(); await b.close(); await r.close()
