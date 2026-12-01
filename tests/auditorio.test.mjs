// Regras do auditório (auditorio/sala.mjs): o que entra na sala, o teto por chave, a amostra e o lote único.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import {
  Agregador, Limitador, amostrar, motivoParaRecusar, custoPorHora, tagDaSala,
  KIND_CHAT_AO_VIVO, MAX_TEXTO, POR_LOTE,
} from '../auditorio/sala.mjs'

const AGORA = 1_800_000_000
const msg = (over = {}) => ({ kind: KIND_CHAT_AO_VIVO, content: 'oi', created_at: AGORA, tags: [['a', tagDaSala('show')]], ...over })

test('mensagem de outra sala é recusada (não vaza de um auditório para outro)', () => {
  assert.equal(motivoParaRecusar(msg({ tags: [['a', tagDaSala('outro')]] }), 'show', AGORA), 'invalid: event is for another room')
})

test('mensagem privada (gift wrap) não entra no auditório: sala é só chat aberto', () => {
  assert.match(motivoParaRecusar(msg({ kind: 1059 }), 'show', AGORA), /^blocked/)
})

test('texto acima do teto é recusado, mas emoji conta como um caractere', () => {
  assert.equal(motivoParaRecusar(msg({ content: '😀'.repeat(MAX_TEXTO) }), 'show', AGORA), null)
  assert.match(motivoParaRecusar(msg({ content: 'a'.repeat(MAX_TEXTO + 1) }), 'show', AGORA), /more than/)
})

test('mensagem com data longe de agora é recusada (reenvio de mensagem velha)', () => {
  assert.match(motivoParaRecusar(msg({ created_at: AGORA - 3600 }), 'show', AGORA), /created_at/)
})

test('a mesma chave passa do teto por minuto e é barrada, outra chave não', () => {
  const l = new Limitador(3)
  assert.deepEqual([1, 2, 3, 4].map(() => l.aceita('a', AGORA)), [true, true, true, false])
  assert.equal(l.aceita('b', AGORA), true)
  assert.equal(l.aceita('a', AGORA + 60), true, 'minuto novo zera o teto')
})

test('a amostra cobre o segundo inteiro, não só quem chegou primeiro', () => {
  const itens = Array.from({ length: 1000 }, (_, i) => i)
  const a = amostrar(itens, 10)
  assert.equal(a.length, 10)
  assert.equal(a[0], 0)
  assert.ok(a.at(-1) >= 900, `último da amostra ${a.at(-1)} veio do começo da janela`)
})

test('mil mensagens num segundo viram UM lote com a amostra, igual para todas as bordas', () => {
  const ag = new Agregador()
  const eventos = Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}`, pubkey: 'p', created_at: 1, content: `${i}` }))
  ag.troca({ borda: '0', conexoes: 10, eventos: eventos.slice(0, 500) }, 1000)
  ag.troca({ borda: '1', conexoes: 10, eventos: eventos.slice(500) }, 1500)
  const r0 = ag.troca({ borda: '0', conexoes: 10, ultimoSeq: 1 }, 2000)
  const r1 = ag.troca({ borda: '1', conexoes: 10, ultimoSeq: 1 }, 2100)
  assert.equal(r0.lotes.length, 1)
  assert.equal(r0.lotes[0], r1.lotes[0], 'as bordas receberam textos diferentes: o lote foi montado duas vezes')
  const [tipo, seq, meta, evs] = JSON.parse(r0.lotes[0])
  assert.equal(tipo, 'LOTE')
  assert.equal(seq, 2)
  assert.equal(meta.recebidas, 1000)
  assert.equal(meta.presentes, 20)
  assert.equal(evs.length, POR_LOTE)
})

test('o lote leva autor, hora e texto, sem id nem assinatura (10 KB por segundo por pessoa viraram ~3 KB)', () => {
  const ev = finalizeEvent({ ...msg(), content: 'boa noite' }, generateSecretKey())
  const ag = new Agregador()
  ag.troca({ borda: '0', conexoes: 1, eventos: [ev] }, 1000)
  const [, , , linhas] = JSON.parse(ag.troca({ borda: '0', conexoes: 1, ultimoSeq: 1 }, 2000).lotes[0])
  assert.deepEqual(linhas, [[ev.pubkey, ev.created_at, 'boa noite']])
  assert.ok(!JSON.stringify(linhas).includes(ev.sig), 'a assinatura foi junto no lote')
})

test('mensagem repetida por duas bordas conta uma vez só', () => {
  const ag = new Agregador()
  ag.troca({ borda: '0', conexoes: 1, eventos: [{ id: 'x' }] }, 1000)
  ag.troca({ borda: '1', conexoes: 1, eventos: [{ id: 'x' }] }, 1100)
  const r = ag.troca({ borda: '0', conexoes: 1, ultimoSeq: 1 }, 2000)
  assert.equal(JSON.parse(r.lotes[0])[2].recebidas, 1)
})

test('fila cheia descarta e conta o descarte, em vez de crescer sem fim', () => {
  const ag = new Agregador({ maxPendentes: 10 })
  ag.receber(Array.from({ length: 15 }, (_, i) => ({ id: `${i}` })))
  assert.equal(ag.pendentes.length, 10)
  assert.equal(ag.descartadas, 5)
})

test('borda que parou de falar sai da contagem de presentes', () => {
  const ag = new Agregador()
  ag.troca({ borda: '0', conexoes: 100 }, 1000)
  ag.troca({ borda: '1', conexoes: 50 }, 6500)
  assert.equal(ag.estado(6500).conexoes, 50)
})

test('borda atrasada recebe só os lotes que ainda existem, sem repetir os que já mandou', () => {
  const ag = new Agregador({ guardar: 2 })
  for (let s = 1; s <= 5; s++) ag.troca({ borda: '0', conexoes: 1 }, s * 1000)
  assert.deepEqual(ag.lotesDepoisDe(0).map((l) => l.seq), [4, 5])
  assert.deepEqual(ag.lotesDepoisDe(5), [])
})

test('custo por hora: 100 bordas + agregador acordados custam centavos, não centenas de dólares', () => {
  const c = custoPorHora({ bordas: 100, entradasPorS: 500 })
  // 101 objetos x 0,128 GB x 3600 s = 46.540,8 GB-s -> US$ 0,58; 209 req/s x 3600 = 752.400 -> US$ 0,11
  assert.equal(Math.round(c.gbS * 10) / 10, 46540.8)
  assert.equal(c.requisicoes, (100 * 2 + 500 / 20) * 3600)
  assert.ok(c.usdPorHora > 0.6 && c.usdPorHora < 0.8, `US$ ${c.usdPorHora}/h`)
})

test('evento assinado de verdade passa na forma (o mesmo que o gerador de carga manda)', () => {
  const ev = finalizeEvent({ ...msg(), created_at: AGORA }, generateSecretKey())
  assert.equal(motivoParaRecusar(ev, 'show', AGORA), null)
})
