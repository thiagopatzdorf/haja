// Layout check (docs/DESIGN.md §6). Renders every screen at phone and desktop sizes, dark and light,
// and fails on the defects a person sees first. Run: node tests/layout.e2e.mjs [screenshot-dir]
// With HAJA_URL it checks a running Haja (production) instead of a local relay.
import { createRequire } from 'node:module'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure'
import { createRelay } from '../relay/relay.mjs'
import { connect } from '../lib/client.js'
import { npubEncode, sendText } from '../lib/messages.js'

const { chromium } = createRequire(import.meta.url)('playwright')
const shots = process.argv[2]
const relay = process.env.HAJA_URL ? null : createRelay({ port: 0 })
const base = process.env.HAJA_URL ? process.env.HAJA_URL.replace(/\/$/, '') : (await relay.listen()).replace('ws://', 'http://')
const wsUrl = base.replace(/^http/, 'ws')

const VIEWPORTS = [
  { nome: 'iphone-375', width: 375, height: 812, celular: true },
  { nome: 'iphone-390', width: 390, height: 844, celular: true },
  { nome: 'desktop', width: 1280, height: 800, celular: false },
]
const failures = []

// Runs inside the page: every rule of DESIGN.md §6 that can be measured.
function medir(celular) {
  const out = []
  const visivel = (el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
  }
  // 1. The bug in the first screenshot: an element marked hidden that still renders.
  for (const el of document.querySelectorAll('[hidden]')) {
    if (getComputedStyle(el).display !== 'none') out.push(`hidden attribute ignored: ${el.id || el.tagName}`)
  }
  // 2. One screen at a time on a phone.
  const telas = [...document.querySelectorAll('[data-tela]')].filter(visivel).map((e) => e.dataset.tela)
  if (celular && telas.length !== 1) out.push(`phone shows ${telas.length} screens at once: ${telas.join(', ') || 'none'}`)
  if (!telas.length) out.push('no screen visible')
  // 3. No horizontal scroll.
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`horizontal scroll: ${document.documentElement.scrollWidth}px > ${innerWidth}px`)
  // 4. Tap targets.
  for (const el of document.querySelectorAll('button, a[href], input:not([type=hidden]), textarea, summary')) {
    if (!visivel(el)) continue
    const r = el.getBoundingClientRect()
    if (r.height < 43.5 || r.width < 43.5) out.push(`tap target ${Math.round(r.width)}x${Math.round(r.height)}: ${el.id || el.className || el.textContent.trim().slice(0, 30)}`)
  }
  // 5. Inputs at least 16 px (iOS zooms below that).
  for (const el of document.querySelectorAll('input, textarea')) {
    if (visivel(el) && parseFloat(getComputedStyle(el).fontSize) < 16) out.push(`input under 16px: ${el.id}`)
  }
  // 6. Contrast of every visible text node against its real background.
  const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number)
  const lum = ([r, g, b]) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
  }
  const fundo = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const c = rgb(getComputedStyle(e).backgroundColor)
      if (c.length >= 3 && (c[3] === undefined || c[3] > 0.9)) return c.slice(0, 3)
    }
    return rgb(getComputedStyle(document.body).backgroundColor).slice(0, 3)
  }
  const vistos = new Set()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement
    if (!n.textContent.trim() || !el || vistos.has(el) || !visivel(el) || el.closest('[aria-hidden="true"], svg')) continue
    vistos.add(el)
    const s = getComputedStyle(el)
    const a = lum(rgb(s.color).slice(0, 3)), b = lum(fundo(el))
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    const grande = parseFloat(s.fontSize) >= 24 || (parseFloat(s.fontSize) >= 18.66 && Number(s.fontWeight) >= 700)
    if (ratio < (grande ? 3 : 4.5)) out.push(`contrast ${ratio.toFixed(2)}: "${n.textContent.trim().slice(0, 30)}"`)
  }
  // 7. Agent messages carry the agent pill.
  for (const li of document.querySelectorAll('[data-agente]')) {
    if (!li.querySelector('.pill-agente')) out.push('agent message without the agent pill')
  }
  return out
}

async function conferir(page, vp, tema, nome) {
  const erros = await page.evaluate(medir, vp.celular)
  for (const e of erros) failures.push(`[${vp.nome} ${tema} ${nome}] ${e}`)
  if (shots) await page.screenshot({ path: `${shots}/haja-${nome}-${vp.nome}-${tema}.png` })
}

const browser = await chromium.launch()
try {
  // A friend (a node client) who will message the person, once with an agent.
  const amigo = generateSecretKey()
  const ca = await connect(wsUrl, amigo)
  await ca.publish(finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ name: 'Marina Costa' }) }, amigo))

  for (const tema of ['dark', 'light']) {
    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: tema, deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      await page.goto(base)
      await page.waitForSelector('[data-tela="boas-vindas"]:not([hidden])')
      await conferir(page, vp, tema, 'boas-vindas')

      await page.fill('#name', 'Thiago')
      await page.click('#create')
      await page.waitForSelector('[data-tela="lista"]:not([hidden])')
      await page.waitForTimeout(300)
      await conferir(page, vp, tema, 'lista-vazia')

      const eu = await page.evaluate(() => JSON.parse(localStorage.getItem('haja.key')))
      const meuPk = getPublicKey(Uint8Array.from(eu.match(/../g).map((h) => parseInt(h, 16))))
      await sendText(ca, amigo, meuPk, 'Oi! Achei teu Haja pelo link que mandaste no grupo. Bora marcar aquele café?')
      await sendText(ca, amigo, meuPk, 'Lembrete: reunião amanhã às 15h, sala 2.', { agent: 'claude' })
      await page.waitForSelector('#contacts .contact')
      await page.waitForTimeout(400)
      await conferir(page, vp, tema, 'lista')

      await page.click('#contacts .contact')
      await page.waitForSelector('[data-tela="conversa"]:not([hidden]) #messages li')
      await page.fill('#text', 'Bora! Quinta às 10h?')
      await page.click('#send')
      await page.waitForSelector('#messages li.mine')
      await page.waitForTimeout(300)
      await conferir(page, vp, tema, 'conversa')

      if (vp.celular) await page.click('#back')
      await page.click('#me')
      await page.waitForSelector('#meDialog[open]')
      await page.waitForTimeout(200)
      await conferir(page, vp, tema, 'meu-link')
      await ctx.close()
    }
  }
  ca.close()
} finally {
  await browser.close()
  if (relay) await relay.close()
}

if (failures.length) {
  console.error(`layout: ${failures.length} problem(s)\n` + failures.slice(0, 60).join('\n'))
  process.exit(1)
}
console.log(`layout ok: ${VIEWPORTS.length} sizes x 2 themes x 5 screens, no problem found`)
void npubEncode
