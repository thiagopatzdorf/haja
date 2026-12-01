// Static files of the web client with a content version, so the Cloudflare edge can keep them (Borda primeiro, 26/11/2026).
//
// Before: every file went out `no-cache`, so the edge never kept app.js, the CSS, the fonts or the video, and every
// visit crossed to the cluster (medido 26/11: haja.chat DYNAMIC). `no-cache` was there for a good reason (a fix to app.js
// took hours to arrive while the zone rewrote the Cache-Control), and this keeps that promise a different way:
//   - index.html stays `no-cache` and points at `app.js?v=<hash>`, `style.css?v=<hash>`... ;
//   - app.js points at `./vendor/nostr.js?v=<hash>` the same way;
//   - a request whose `v` is the CURRENT hash of the file gets `immutable` (a new deploy is a new URL, so nothing stale);
//   - any other request (no `v`, old `v`) gets `no-cache`, exactly as before.
// Hashes are computed once at start: the image is read-only, a deploy is a new process.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const IMUTAVEL = 'public, max-age=31536000, immutable'
const REESCREVE = new Set(['.html', '.js', '.css'])

function arquivos(dir, base = dir) {
  const out = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...arquivos(p, base))
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'))
  }
  return out
}

const hash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)

// Relative references that name a real file of web/ get `?v=<hash>`; anything else (links out, data:, #) is left alone.
export function versionar(texto, deOnde, hashes) {
  const pasta = path.posix.dirname(deOnde)
  const trocar = (ref) => {
    if (/^[a-z]+:|^\/\/|^#|\?/i.test(ref)) return ref
    const alvo = path.posix.normalize(ref.startsWith('/') ? ref.slice(1) : path.posix.join(pasta, ref))
    const h = hashes.get(alvo)
    return h ? `${ref}?v=${h}` : ref
  }
  if (deOnde.endsWith('.html')) return texto.replace(/(\b(?:src|href|poster)=")([^"]+)(")/g, (_, a, ref, b) => a + trocar(ref) + b)
  if (deOnde.endsWith('.css')) return texto.replace(/(url\(\s*)(['"]?)([^'")]+)\2(\s*\))/g, (_, a, q, ref, b) => a + q + trocar(ref) + q + b)
  return texto.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\2/g, (_, a, q, ref) => a + q + trocar(ref) + q)
}

// rel -> { hash, corpo } ; corpo is the rewritten Buffer for .html/.js outside vendor/, null when the file is served as is.
export function montarVersoes(webDir) {
  const lista = fs.existsSync(webDir) ? arquivos(webDir) : []
  const brutos = new Map(lista.map((r) => [r, fs.readFileSync(path.join(webDir, r))]))
  const hashes = new Map([...brutos].map(([r, b]) => [r, hash(b)]))
  const out = new Map([...brutos].map(([r]) => [r, { hash: hashes.get(r), corpo: null }]))
  const reescrever = (filtro) => {
    for (const [r, b] of brutos) {
      if (!filtro(r) || !REESCREVE.has(path.extname(r)) || r.startsWith('vendor/')) continue
      const novo = Buffer.from(versionar(b.toString('utf8'), r, hashes))
      if (novo.equals(b)) continue
      hashes.set(r, hash(novo))
      out.set(r, { hash: hashes.get(r), corpo: novo })
    }
  }
  // JS and CSS first, then HTML: the page must point at the version of app.js that already points at the right bundle.
  reescrever((r) => r.endsWith('.js') || r.endsWith('.css'))
  reescrever((r) => r.endsWith('.html'))
  return out
}
