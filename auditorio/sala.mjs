// Auditório do Haja: as regras de uma sala de chat ao vivo com muita gente, sem rede nem Cloudflare.
// O Worker (worker.mjs) só faz a fiação; tudo que decide fica aqui, testado em tests/auditorio.test.mjs.
//
// O desenho (README desta pasta): ninguém lê 500 mensagens por segundo. A sala recebe tudo, mas a cada
// segundo fecha UM lote com uma amostra e esse mesmo texto vai para todas as conexões. O custo de mandar
// passa a ser "um texto pronto x N sockets", sem montar JSON por pessoa.

/** NIP-53: mensagem de chat de uma transmissão ao vivo. */
export const KIND_CHAT_AO_VIVO = 1311
export const MAX_TEXTO = 280
export const MAX_ATRASO_S = 120
export const POR_LOTE = 25
export const MAX_PENDENTES = 5000
export const MSGS_POR_MINUTO = 20

/** Tag `a` de uma sala, no formato do NIP-53 (endereço da transmissão). A sala é só um nome. */
export const tagDaSala = (sala) => `30311:auditorio:${sala}`

/**
 * Confere a forma da mensagem (a assinatura é conferida por quem chama, com nostr-tools).
 * Devolve null se serve, ou o motivo em texto se não serve.
 */
export function motivoParaRecusar(ev, sala, agoraS) {
  if (!ev || typeof ev !== 'object') return 'invalid: not an event'
  if (ev.kind !== KIND_CHAT_AO_VIVO) return `blocked: only kind ${KIND_CHAT_AO_VIVO} here`
  if (typeof ev.content !== 'string' || ev.content.length === 0) return 'invalid: empty message'
  // Conta por caractere (code point), não por unidade UTF-16: emoji não estoura antes da hora.
  if ([...ev.content].length > MAX_TEXTO) return `invalid: more than ${MAX_TEXTO} characters`
  if (!Array.isArray(ev.tags) || !ev.tags.some((t) => t[0] === 'a' && t[1] === tagDaSala(sala))) {
    return 'invalid: event is for another room'
  }
  if (typeof ev.created_at !== 'number' || Math.abs(agoraS - ev.created_at) > MAX_ATRASO_S) {
    return 'invalid: created_at too far from now'
  }
  return null
}

/** Teto por chave e por minuto. Sem identidade: o teto é da chave que assinou. */
export class Limitador {
  constructor(porMinuto = MSGS_POR_MINUTO) { this.porMinuto = porMinuto; this.minuto = -1; this.contas = new Map() }
  aceita(pubkey, agoraS) {
    const m = Math.floor(agoraS / 60)
    if (m !== this.minuto) { this.minuto = m; this.contas.clear() }
    const n = (this.contas.get(pubkey) ?? 0) + 1
    this.contas.set(pubkey, n)
    return n <= this.porMinuto
  }
}

/**
 * Escolhe até `n` itens espalhados pela janela inteira (não só os primeiros), para o lote mostrar o segundo
 * todo e ninguém ganhar por ter chegado antes.
 */
export function amostrar(itens, n = POR_LOTE) {
  if (itens.length <= n) return itens.slice()
  const passo = itens.length / n
  const out = []
  for (let i = 0; i < n; i++) out.push(itens[Math.floor(i * passo)])
  return out
}

/** O que vai no lote por mensagem: quem (chave pública), quando e o quê. */
export const compactar = (ev) => [ev.pubkey, ev.created_at, ev.content]

/**
 * O agregador da sala: junta o que as bordas mandam e fecha um lote por segundo.
 * O lote já sai como texto: quem envia não monta JSON de novo para cada conexão.
 */
export class Agregador {
  constructor({ porLote = POR_LOTE, maxPendentes = MAX_PENDENTES, guardar = 5 } = {}) {
    this.porLote = porLote
    this.maxPendentes = maxPendentes
    this.guardar = guardar
    this.pendentes = []
    this.vistos = new Set()
    this.descartadas = 0
    this.recebidasNoSegundo = 0
    this.recebidasUltimoSegundo = 0
    this.seq = 0
    this.segundoFechado = null
    this.lotes = [] // [{ seq, texto }]
    this.bordas = new Map() // id -> { conexoes, msAtraso, visto }
  }

  /** Mensagens que uma borda já validou. Repetida (mesmo id) entra uma vez só. */
  receber(eventos) {
    for (const ev of eventos) {
      if (this.vistos.has(ev.id)) continue
      this.vistos.add(ev.id)
      this.recebidasNoSegundo++
      if (this.pendentes.length >= this.maxPendentes) { this.descartadas++; continue }
      this.pendentes.push(ev)
    }
  }

  /** Fecha o lote do segundo anterior, se ainda não fechou. Idempotente dentro do mesmo segundo. */
  fecharSePreciso(agoraMs) {
    const segundo = Math.floor(agoraMs / 1000)
    if (this.segundoFechado === segundo) return
    this.segundoFechado = segundo
    const escolhidas = amostrar(this.pendentes, this.porLote)
    this.seq++
    const presentes = this.conexoes(agoraMs)
    // Lote compacto: [autor, hora, texto]. Medido em 21/11: com o evento inteiro (id + assinatura) o lote de 25
    // mensagens pesava ~10 KB e cada pessoa baixava 9,3 KB/s. A borda já conferiu a assinatura de cada uma.
    const linhas = escolhidas.map(compactar)
    const texto = JSON.stringify(['LOTE', this.seq, { recebidas: this.recebidasNoSegundo, presentes }, linhas])
    this.lotes.push({ seq: this.seq, texto })
    if (this.lotes.length > this.guardar) this.lotes.shift()
    this.pendentes = []
    this.vistos.clear()
    this.recebidasUltimoSegundo = this.recebidasNoSegundo
    this.recebidasNoSegundo = 0
  }

  /** Lotes que a borda ainda não tem. Borda atrasada demais recebe só os que sobraram (perde o resto). */
  lotesDepoisDe(seq) {
    return this.lotes.filter((l) => l.seq > seq)
  }

  /** Uma ida da borda: entrega o que ela recebeu, informa quantas conexões tem, leva os lotes novos. */
  troca({ borda, conexoes, msAtraso = 0, eventos = [], ultimoSeq = 0 }, agoraMs) {
    this.bordas.set(borda, { conexoes, msAtraso, visto: agoraMs })
    // Fecha ANTES de receber: o que chega agora é do segundo novo e vai no próximo lote, não no que está fechando.
    this.fecharSePreciso(agoraMs)
    this.receber(eventos)
    return { lotes: this.lotesDepoisDe(ultimoSeq).map((l) => l.texto), seq: this.seq }
  }

  /** Soma das conexões das bordas que falaram nos últimos 5 s (borda que sumiu não conta). */
  conexoes(agoraMs) {
    let n = 0
    for (const b of this.bordas.values()) if (agoraMs - b.visto < 5000) n += b.conexoes
    return n
  }

  estado(agoraMs) {
    const vivas = [...this.bordas.entries()].filter(([, b]) => agoraMs - b.visto < 5000)
    const ms = vivas.map(([, b]) => b.msAtraso).sort((a, b) => a - b)
    return {
      seq: this.seq,
      bordas: vivas.length,
      conexoes: this.conexoes(agoraMs),
      descartadas: this.descartadas,
      recebidasUltimoSegundo: this.recebidasUltimoSegundo,
      bytesUltimoLote: this.lotes.at(-1)?.texto.length ?? 0,
      msAtrasoMax: ms.at(-1) ?? 0,
      msAtrasoMediana: ms.length ? ms[Math.floor(ms.length / 2)] : 0,
      porBorda: Object.fromEntries(vivas.map(([id, b]) => [id, { conexoes: b.conexoes, msAtraso: b.msAtraso }])),
    }
  }
}

// Preço público dos Durable Objects no Workers Paid, conferido em 2026-11-21 em
// https://developers.cloudflare.com/durable-objects/platform/pricing/ : US$ 12,50 por milhão de GB-s
// (cobrado sobre 128 MB por objeto ativo), US$ 0,15 por milhão de requisições (WebSocket recebido conta 1/20;
// mensagem de WebSocket ENVIADA não é cobrada). Franquia mensal (400 mil GB-s, 1 milhão de req.) ignorada:
// a conta é do pior caso.
export const PRECO = { usdPorMilhaoGbS: 12.5, usdPorMilhaoReq: 0.15, gbPorObjeto: 0.128 }

/**
 * TETO do custo por hora da sala na Cloudflare, a partir do que foi medido (bordas, mensagens recebidas/s).
 * Supõe todo objeto acordado o tempo todo; medido em 21/11, as bordas hibernam entre os tiques e só 6% do tempo
 * conectado foi cobrado (README). Tráfego de saída não é cobrado nos Workers, por isso não entra.
 */
export function custoPorHora({ bordas, entradasPorS, conexoesNovasPorS = 0 }, preco = PRECO) {
  const objetos = bordas + 1 // as bordas e o agregador, sempre acordados (o tique de 1 s não deixa hibernar)
  const gbS = objetos * preco.gbPorObjeto * 3600
  const reqPorS =
    bordas * 2 + // o alarme de 1 s de cada borda + a ida dela ao agregador
    entradasPorS / 20 + // WebSocket recebido conta 1/20 (o repasse ao agregador vai junto na troca, sem custo a mais)
    conexoesNovasPorS // o upgrade de cada conexão nova é uma requisição
  const req = reqPorS * 3600
  const usd = (gbS / 1e6) * preco.usdPorMilhaoGbS + (req / 1e6) * preco.usdPorMilhaoReq
  return { usdPorHora: Math.round(usd * 1000) / 1000, gbS, requisicoes: Math.round(req) }
}
