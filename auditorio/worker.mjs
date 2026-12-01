// Auditório do Haja na Cloudflare: Worker + Durable Objects. Só fiação; as regras estão em sala.mjs.
//
//   pessoa ──WebSocket──► Borda (DO, até ~10 mil conexões cada, sorteada na entrada)
//                            │ a cada 1 s: leva o que recebeu, traz o lote pronto
//                            ▼
//                        Agregador (DO, um por sala): amostra, fecha UM lote por segundo
//
// Mensagem ENVIADA por WebSocket não é cobrada nos Durable Objects, nem o tráfego de saída: o custo fica
// no tempo de objeto acordado (bordas + 1) e nas requisições. Conta em sala.mjs, custoPorHora().
import { DurableObject } from 'cloudflare:workers'
import { verifyEvent } from 'nostr-tools/pure'
import { Agregador as Regras, Limitador, motivoParaRecusar, custoPorHora } from './sala.mjs'

const SALA_OK = /^[a-z0-9-]{1,40}$/
const MAX_BORDAS = 512
const MAX_SAIDA = 2000

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { 'content-type': 'application/json' } })

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    // Prova, não produto: sem a chave do teste ninguém abre conexão (fecha por padrão se a chave não existir),
    // para um estranho não manter objetos acordados na nossa conta.
    if (!env.CHAVE_TESTE || url.searchParams.get('k') !== env.CHAVE_TESTE) return json({ erro: 'chave' }, 401)

    const m = url.pathname.match(/^\/sala\/([^/]+)\/(ws|estado)$/)
    if (!m || !SALA_OK.test(m[1])) return json({ erro: 'rota' }, 404)
    const [, sala, rota] = m

    if (rota === 'estado') {
      const ag = env.AGREGADOR.get(env.AGREGADOR.idFromName(sala))
      const e = await ag.estado()
      return json({ ...e, custo: custoPorHora({ bordas: e.bordas, entradasPorS: e.recebidasUltimoSegundo }) })
    }

    if (req.headers.get('Upgrade') !== 'websocket') return json({ erro: 'esperava websocket' }, 426)
    const bordas = Math.min(MAX_BORDAS, Math.max(1, Number(url.searchParams.get('bordas') || env.BORDAS || 16)))
    const b = Math.floor(Math.random() * bordas)
    const stub = env.BORDA.get(env.BORDA.idFromName(`${sala}:${b}`))
    const alvo = new URL(req.url)
    alvo.search = `?sala=${sala}&borda=${b}`
    return stub.fetch(new Request(alvo, req))
  },
}

export class Borda extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.saida = []
    this.ultimoSeq = 0
    this.proximo = 0
    this.msAtraso = 0
    this.limite = new Limitador()
    this.quem = null
  }

  async ident() {
    if (!this.quem) this.quem = await this.ctx.storage.get('quem')
    return this.quem
  }

  async fetch(req) {
    const u = new URL(req.url)
    const quem = { sala: u.searchParams.get('sala'), borda: u.searchParams.get('borda') }
    if (!this.quem) { this.quem = quem; await this.ctx.storage.put('quem', quem) }
    const [cliente, servidor] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(servidor) // API de hibernação: até 32.768 conexões por objeto
    if (!(await this.ctx.storage.getAlarm())) {
      this.proximo = Date.now() + 1000
      await this.ctx.storage.setAlarm(this.proximo)
    }
    return new Response(null, { status: 101, webSocket: cliente })
  }

  async webSocketMessage(ws, data) {
    let msg
    try { msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)) } catch { return }
    if (!Array.isArray(msg) || msg[0] !== 'EVENT') return
    const ev = msg[1]
    const id = typeof ev?.id === 'string' ? ev.id : ''
    const { sala } = await this.ident()
    const agora = Math.floor(Date.now() / 1000)
    const motivo = motivoParaRecusar(ev, sala, agora)
      ?? (!verifyEvent(ev) ? 'invalid: bad signature' : null)
      ?? (!this.limite.aceita(ev.pubkey, agora) ? 'rate-limited: slow down' : null)
      ?? (this.saida.length >= MAX_SAIDA ? 'rate-limited: room is full this second' : null)
    if (motivo) return ws.send(JSON.stringify(['OK', id, false, motivo]))
    this.saida.push(ev)
    ws.send(JSON.stringify(['OK', id, true, '']))
  }

  webSocketClose(ws, code) {
    try { ws.close(code, 'tchau') } catch { /* já fechado */ }
  }

  async alarm() {
    const conexoes = this.ctx.getWebSockets()
    if (conexoes.length === 0) return // sem ninguém, a borda dorme e não paga
    const agora = Date.now()
    if (this.proximo) this.msAtraso = Math.max(0, agora - this.proximo)
    this.proximo = Math.max(agora + 200, (this.proximo || agora) + 1000)
    await this.ctx.storage.setAlarm(this.proximo)

    const { sala, borda } = await this.ident()
    const eventos = this.saida
    this.saida = []
    const ag = this.env.AGREGADOR.get(this.env.AGREGADOR.idFromName(sala))
    const r = await ag.troca({ borda, conexoes: conexoes.length, msAtraso: this.msAtraso, eventos, ultimoSeq: this.ultimoSeq })
    // Acordou sem memória (reinício do objeto): manda só o lote mais novo, não os antigos de novo.
    const lotes = this.ultimoSeq === 0 ? r.lotes.slice(-1) : r.lotes
    this.ultimoSeq = r.seq
    for (const texto of lotes) {
      for (const ws of conexoes) {
        try { ws.send(texto) } catch { /* conexão caiu entre a lista e o envio */ }
      }
    }
  }
}

export class Agregador extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.regras = new Regras()
  }
  troca(args) { return this.regras.troca(args, Date.now()) }
  estado() { return this.regras.estado(Date.now()) }
}
