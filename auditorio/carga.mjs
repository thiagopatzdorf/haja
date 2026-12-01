#!/usr/bin/env node
// Gerador de carga do auditório: abre N conexões, põe W delas para escrever, mede o que chega.
//
//   AUD_CHAVE=<chave do teste> node auditorio/carga.mjs --base wss://haja-auditorio.<sub>.workers.dev \
//     --sala prova --conexoes 20000 --escritores 300 --duracao 120 --bordas 4
//
// Saída: um JSON com o que foi MEDIDO (conexões abertas, falhas, lotes por segundo, latência da escrita até
// a tela de quem lê, bytes por conexão) e o /estado da sala no fim (com a conta de custo por hora).
// Um processo Node segura algumas dezenas de milhares de conexões; para mais, rode vários (outras máquinas).
import WebSocket from 'ws'
import dns from 'node:dns/promises'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { KIND_CHAT_AO_VIVO, tagDaSala } from './sala.mjs'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith('--') ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
)
const base = args.base ?? 'ws://127.0.0.1:8787'
const sala = args.sala ?? 'prova'
const N = Number(args.conexoes ?? 100)
const W = Math.min(N, Number(args.escritores ?? 10))
const duracaoS = Number(args.duracao ?? 30)
const aberturaPorS = Number(args.abertura ?? 1000)
const amostraN = Math.min(N, Number(args.amostra ?? 200))
const escritaS = Number(args.intervalo ?? 3) // cada escritor manda 1 mensagem a cada 3 s (teto da sala: 20/min por chave)
const chave = process.env.AUD_CHAVE ?? ''
const qs = `k=${encodeURIComponent(chave)}${args.bordas ? `&bordas=${args.bordas}` : ''}`
const urlWs = `${base}/sala/${sala}/ws?${qs}`
const urlEstado = `${base.replace(/^ws/, 'http')}/sala/${sala}/estado?k=${encodeURIComponent(chave)}`

// DNS resolvido UMA vez e as conexões espalhadas pelos IPs da borda. Medido em 21/11: resolvendo a cada
// conexão, o pool de 4 threads do libuv fazia fila (handshake p50 de 3 s, ~50 conexões/s por processo) e o
// gargalo era o gerador, não a Cloudflare. Vários IPs também evitam o teto de portas locais por destino.
const host = new URL(urlWs).hostname
const ips = /^[\d.]+$/.test(host) ? [host] : await dns.resolve4(host).catch(() => [])
let proximoIp = 0
const lookup = (_h, opts, cb) => {
  if (!ips.length) return import('node:dns').then((d) => d.lookup(_h, opts, cb))
  const ip = ips[proximoIp++ % ips.length]
  return opts?.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)
}

const m = { abertas: 0, falhas: 0, caidas: 0, lotes: 0, bytes: 0, escritasOk: 0, escritasRecusadas: 0, motivos: {} }
const latencias = []
const handshakes = []
const conexoes = []
const inicio = Date.now()
let medindo = false
let tMedida = 0

function abrir(i) {
  const ws = new WebSocket(urlWs, { perMessageDeflate: false, handshakeTimeout: 20000, lookup })
  const amostra = i < amostraN
  const t0 = Date.now()
  ws.on('open', () => { m.abertas++; handshakes.push(Date.now() - t0) })
  ws.on('error', () => {})
  ws.on('unexpected-response', () => { m.falhas++ })
  ws.on('close', () => { if (ws._aberta) m.caidas++ })
  ws.once('open', () => { ws._aberta = true })
  ws.on('message', (buf) => {
    const s = buf.toString()
    if (s.startsWith('["OK"')) {
      const [, , ok, motivo] = JSON.parse(s)
      if (ok) m.escritasOk++
      else { m.escritasRecusadas++; m.motivos[motivo] = (m.motivos[motivo] ?? 0) + 1 }
      return
    }
    if (!medindo) return
    m.lotes++
    m.bytes += buf.length
    if (!amostra) return
    const agora = Date.now()
    const [, , , evs] = JSON.parse(s)
    for (const [, , texto] of evs) {
      const t = Number(texto.match(/^t=(\d+)/)?.[1])
      if (t) latencias.push(agora - t)
    }
  })
  conexoes.push(ws)
}

function escrever(ws, sk) {
  if (ws.readyState !== WebSocket.OPEN) return
  const ev = finalizeEvent({
    kind: KIND_CHAT_AO_VIVO,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['a', tagDaSala(sala)]],
    content: `t=${Date.now()} oi do auditório`,
  }, sk)
  ws.send(JSON.stringify(['EVENT', ev]))
}

const pct = (arr, p) => {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

// 1) abrir em rampa
await new Promise((resolve) => {
  let i = 0
  const lote = Math.max(1, Math.round(aberturaPorS / 10))
  const t = setInterval(() => {
    for (let k = 0; k < lote && i < N; k++) abrir(i++)
    if (i >= N) { clearInterval(t); resolve() }
  }, 100)
})
// espera as aberturas terminarem (ou 30 s)
for (let s = 0; s < 300 && m.abertas + m.falhas < N; s++) await new Promise((r) => setTimeout(r, 100))
const aberturaS = (Date.now() - inicio) / 1000

// 2) escrever e medir
medindo = true
tMedida = Date.now()
const chavesEscritores = Array.from({ length: W }, () => generateSecretKey())
const timers = chavesEscritores.map((sk, j) => {
  const ws = conexoes[conexoes.length - 1 - j] // escritores no fim: a amostra de leitura fica no começo
  const atraso = Math.floor(Math.random() * escritaS * 1000)
  return setTimeout(() => {
    escrever(ws, sk)
    timers.push(setInterval(() => escrever(ws, sk), escritaS * 1000))
  }, atraso)
})
await new Promise((r) => setTimeout(r, duracaoS * 1000))
medindo = false
const medidaS = (Date.now() - tMedida) / 1000
for (const t of timers) { clearTimeout(t); clearInterval(t) }

let estado = null
try { estado = await (await fetch(urlEstado)).json() } catch (e) { estado = { erro: String(e) } }

const abertasAgora = conexoes.filter((ws) => ws.readyState === WebSocket.OPEN).length
console.log(JSON.stringify({
  alvo: { ips: ips.length, conexoes: N, escritores: W, mensagensPorS: Math.round((W / escritaS) * 10) / 10, duracaoS, bordas: args.bordas ?? 'padrão' },
  medido: {
    aberturaS,
    handshakeMs: { p50: pct(handshakes, 50), p95: pct(handshakes, 95), max: pct(handshakes, 100) },
    abertas: m.abertas,
    falhas: m.falhas,
    caidas: m.caidas,
    abertasNoFim: abertasAgora,
    lotesPorConexaoPorS: Math.round((m.lotes / Math.max(1, abertasAgora) / medidaS) * 100) / 100,
    bytesPorConexaoPorS: Math.round(m.bytes / Math.max(1, abertasAgora) / medidaS),
    escritasOk: m.escritasOk,
    escritasRecusadas: m.escritasRecusadas,
    motivosDeRecusa: m.motivos,
    latenciaMs: { amostras: latencias.length, p50: pct(latencias, 50), p95: pct(latencias, 95), p99: pct(latencias, 99), max: pct(latencias, 100) },
  },
  estado,
}, null, 2))

for (const ws of conexoes) ws.terminate()
process.exit(0)
