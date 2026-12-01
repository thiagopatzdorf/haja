# Auditório do Haja: chat ao vivo com muita gente

<!-- resumo: Prova do auditório do Haja: chat ao vivo (NIP-53) para muita gente em Durable Objects da Cloudflare; bordas de até ~12 mil conexões, um agregador por sala, um lote por segundo; medido em 21/11/2026 até 20 mil conexões, com o teto por borda e o custo lido da própria Cloudflare. -->

Nasceu de uma pergunta no X (21/11/2026): *"chat ao vivo pra ~1M de pessoas conectadas juntas, qual stack você montaria?"*.
A resposta daqui não é uma linguagem: é **mandar o mesmo texto para todo mundo uma vez por segundo, onde o tráfego de saída é de graça**.

```
pessoa ──WebSocket──► Borda (Durable Object, sorteada na entrada)
                         │ a cada 1 s: leva o que recebeu, traz o lote pronto
                         ▼
                     Agregador (Durable Object, um por sala)
                         amostra até 25 mensagens do segundo e fecha UM lote, já em texto
```

- **Ninguém lê 500 mensagens por segundo.** A sala recebe tudo e mostra uma amostra espalhada pelo segundo inteiro
  (`amostrar`), com a contagem do que chegou (`recebidas`) e de quem está na sala (`presentes`).
- **O lote é montado uma vez** e o mesmo texto vai para todas as bordas e todas as conexões (teste
  `as bordas receberam textos diferentes`).
- **Mensagem é Nostr de verdade** (kind 1311, NIP-53, assinada pela chave da pessoa, a mesma identidade do Haja).
  A borda confere a assinatura, a sala (tag `a`), a hora e o teto de 20 por minuto por chave. O lote leva só
  `[autor, hora, texto]`.
- **Sala é aberta.** Ponta a ponta numa sala de 1 milhão seria cifrar cada mensagem 1 milhão de vezes; mensagem
  privada (kind 1059) não entra aqui, continua no relay do Haja.

| arquivo | o quê |
|---|---|
| `sala.mjs` | todas as regras, sem rede: forma da mensagem, teto por chave, amostra, agregador, conta de custo |
| `worker.mjs` | Worker + `Borda` + `Agregador` (só fiação) |
| `carga.mjs` | gerador de carga: abre N conexões, põe W para escrever, mede lote, latência, bytes |
| `../tests/auditorio.test.mjs` | 14 testes das regras (`npm test` na pasta do Haja) |

## O que foi medido (21/11/2026, `haja-auditorio.mbc-vigia.workers.dev`, gerador na factory-01)

| rodada | conexões | bordas | por borda | abriram | caíram | lotes/s por pessoa | latência p50 / p95 | bytes/s por pessoa |
|---|---|---|---|---|---|---|---|---|
| r1 | 2.000 | 4 | 500 | 1.988 (12 em tempo esgotado) | 0 | 1,00 | 1,7 s / 2,6 s | 2.802 |
| r5 | 12.000 | 1 | 12.000 | 12.000 | 0 | 1,00 | 2,6 s / 3,0 s | 2.820 |
| **r6** | 20.000 | **1** | ~19.300 | 19.278 (722 recusadas) | 117 | **0,70** | **3,8 s / 4,7 s** | — |
| **r7** | 20.000 | **4** | ~5.000 | 20.000 | 0 | **1,00** | **2,3 s / 2,6 s** | 2.861 |

Escrita: 300 chaves, uma mensagem a cada 3 s cada (~100 mensagens/s na sala), nenhuma recusada.

O que isso diz:

1. **Teto de uma borda: entre 12 mil e 19 mil conexões.** Com 12 mil ela entrega tudo; com ~19 mil o alarme de 1 s atrasa
   1,2 s, chega 0,7 lote/s e conexões novas são recusadas. Para planejar, **10 mil por borda**: 1 milhão = **100 bordas**.
2. **Dividir resolve.** As mesmas 20 mil em 4 bordas voltam a 1 lote/s, sem queda, com a latência de antes.
3. **Latência de 2 a 3 s** é do desenho (a mensagem espera o tique da borda, o fechamento do segundo e o tique de volta),
   não de carga. Serve para chat de transmissão ("near real time"); dá para baixar empurrando a escrita na hora.
4. **2,8 KB/s por pessoa.** O lote com o evento Nostr inteiro (id + assinatura) dava 9,3 KB/s; o compacto, 2,8.
5. **O que não foi medido: 1 milhão de uma vez.** O gerador numa máquina só abre ~160 conexões/s (o handshake leva ~1,8 s
   saindo de um IP só) e segura algumas dezenas de milhares. 1 milhão pede ~50 geradores em máquinas e IPs diferentes:
   é gasto, fica para quando alguém decidir.

### Custo, lido da Cloudflare (GraphQL `durableObjectsPeriodicGroups`, 21/11)

Todas as rodadas do dia somadas: bordas 330 s ativas (42,3 GB-s), agregadores 8,2 GB-s, 63 mil requisições,
1,35 milhão de mensagens enviadas (enviar não é cobrado). **≈ US$ 0,01, dentro da franquia mensal do Workers Paid.**

As bordas ficaram conectadas ~5.500 s somadas, mas só **6% desse tempo foi cobrado**: entre um tique e outro elas
hibernam. Por isso `custoPorHora()` é o **teto** (supõe todo objeto acordado o tempo todo):

| | teto por hora (`custoPorHora`) |
|---|---|
| 1 milhão de pessoas, 100 bordas + agregador, 500 mensagens/s | **US$ 0,69** (GB-s US$ 0,58 + requisições US$ 0,11) |
| + entrada de 1 milhão de conexões (1 requisição de Worker cada) | + US$ 0,30 uma vez |

Comparação que motivou o desenho: o mesmo 2,8 KB/s para 1 milhão é ~10 TB por hora de saída. No GCP isso passa de
**US$ 800/h** só de tráfego; nos Workers a saída não é cobrada.

## Rodar

```bash
# local (Durable Objects no wrangler dev)
cd auditorio && printf 'CHAVE_TESTE=local\n' > .dev.vars && npx wrangler@4 dev
AUD_CHAVE=local node auditorio/carga.mjs --base ws://127.0.0.1:8787 --conexoes 2000 --escritores 150 --bordas 4

# contra a Cloudflare (na factory-01: chave em `haja/AUDITORIO_CHAVE_TESTE` no cofre)
AUD_CHAVE=... node auditorio/carga.mjs --base wss://haja-auditorio.mbc-vigia.workers.dev --sala x --conexoes 4000 --bordas 4
curl "https://haja-auditorio.mbc-vigia.workers.dev/sala/x/estado?k=..."   # bordas, conexões, atraso, custo
```

Publicar: `npx wrangler@4 deploy` nesta pasta com `CLOUDFLARE_API_TOKEN` do cofre; a chave do teste vai por
`wrangler secret put CHAVE_TESTE`. Sem a chave o Worker recusa tudo (401), para um estranho não manter bordas acordadas
na nossa conta. Parado, não custa: borda sem conexão não agenda alarme e dorme. **Tirar do ar:**
`npx wrangler@4 delete --name haja-auditorio` (devolve 1 dos 500 Workers da conta).

## O que falta para virar produto

- Cliente: a tela de sala no app do Haja (hoje só o gerador de carga fala com o auditório).
- Escrita sem esperar o tique (baixa a latência de ~2,3 s para ~1 s).
- Moderação: apagar mensagem e silenciar chave pelo dono da sala.
- A prova de 1 milhão de uma vez (geradores espalhados; decisão de gasto).
