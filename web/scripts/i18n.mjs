// Interface messages: every `t('…')` in src (also when imported as `tr` / `_t`), plus the
// server's e-mail texts and error messages (see `serverKeys`).
//   node scripts/i18n.mjs extract        writes src/locales/messages.json (the sorted keys)
//   node scripts/i18n.mjs check [code…]  lists keys missing from (and unused in) catalogs; exit 1 if any
// Catalogs are src/locales/<code>.json; English needs entries only for plural forms.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')
const localesDir = path.join(root, 'locales')

function files(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    if (fs.statSync(p).isDirectory()) files(p, out)
    else if (/\.tsx?$/.test(p) && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** The keys of one file: first arguments (string literals) of the names bound to i18n's `t`. */
function keysOf(file) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const names = new Set()
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) && /(^|\/)i18n$/.test(s.moduleSpecifier.text) && s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings)) {
      for (const el of s.importClause.namedBindings.elements) if ((el.propertyName ?? el.name).text === 't') names.add(el.name.text)
    }
  }
  if (file.endsWith(`${path.sep}i18n.ts`)) return []
  const out = []
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && names.has(n.expression.text) && n.arguments[0]) {
      const a = n.arguments[0]
      if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) out.push(a.text)
      else console.warn(`${path.relative(root, file)}: t() with a computed key (${a.getText(sf).slice(0, 60)})`)
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return out
}

// Server texts (crates/server/src): e-mails (`tr(lang, "…")`, `tr_n(lang, "…", n, …)`) and
// literal error messages (`ApiError::bad("…")`, `Conflict("…".into())`, `NotFound("page")` →
// "page not found") and templates with placeholders (`ApiError::bad_t("{name} …", &[…])`),
// which the browser translates when it shows them. Messages built with `format!` stay English.
const serverRoot = path.join(root, '..', '..', 'crates', 'server', 'src')
const STR = '"((?:[^"\\\\]|\\\\.)*)"'
const SERVER_PATTERNS = [
  [new RegExp(`\\btr(?:_n)?\\(\\s*[\\w.&]+\\s*,\\s*${STR}`, 'g'), (s) => s],
  [new RegExp(`ApiError::(?:bad|BadRequest|Conflict|Denied|bad_t|conflict_t|denied_t)\\(\\s*${STR}`, 'g'), (s) => s],
  [new RegExp(`ApiError::NotFound\\(\\s*${STR}\\s*\\)`, 'g'), (s) => `${s} not found`],
  [new RegExp(`#\\[error\\(${STR}\\)\\]`, 'g'), (s) => (s.includes('{') ? null : s)],
]
const unescapeRust = (s) => s.replace(/\\\n\s*/g, '').replace(/\\(["\\'])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t')

function rustFiles(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    if (fs.statSync(p).isDirectory()) rustFiles(p, out)
    else if (p.endsWith('.rs')) out.push(p)
  }
  return out
}

function serverKeys(file) {
  const src = fs.readFileSync(file, 'utf8')
  const out = []
  for (const [re, key] of SERVER_PATTERNS) for (const m of src.matchAll(re)) {
    const k = key(unescapeRust(m[1]))
    if (k) out.push(k)
  }
  return out
}

const keys = [...new Set([...files(root).flatMap(keysOf), ...rustFiles(serverRoot).flatMap(serverKeys)])].sort((a, b) => a.localeCompare(b))
const [cmd, ...codes] = process.argv.slice(2)

if (cmd === 'extract') {
  fs.writeFileSync(path.join(localesDir, 'messages.json'), JSON.stringify(keys, null, 1) + '\n')
  console.log(`${keys.length} messages`)
} else if (cmd === 'check') {
  const langs = codes.length ? codes : fs.readdirSync(localesDir).filter((f) => /^[a-z]{2}(?:-x-[a-z]+)?\.json$/.test(f) && f !== 'en.json').map((f) => f.slice(0, -5))
  let bad = false
  for (const code of langs) {
    const overrides = JSON.parse(fs.readFileSync(path.join(localesDir, `${code}.json`), 'utf8'))
    const [base] = code.split('-x-')
    const isVariant = base !== code
    const cat = isVariant ? { ...JSON.parse(fs.readFileSync(path.join(localesDir, `${base}.json`), 'utf8')), ...overrides } : overrides
    const missing = keys.filter((k) => !(k in cat))
    const unused = Object.keys(cat).filter((k) => !keys.includes(k))
    // placeholders must survive translation
    const broken = keys.filter((k) => k in cat).filter((k) => {
      const want = (k.match(/\{\w+\}/g) ?? []).sort().join()
      const vals = typeof cat[k] === 'string' ? [cat[k]] : Object.values(cat[k])
      return vals.some((v) => !(want === '' || (v.match(/\{\w+\}/g) ?? []).filter((x) => want.includes(x)).length > 0))
    })
    console.log(`${code}: ${keys.length - missing.length}/${keys.length} translated, ${unused.length} unused, ${broken.length} with lost placeholders`)
    for (const k of missing.slice(0, 20)) console.log(`  missing: ${k}`)
    for (const k of broken.slice(0, 20)) console.log(`  placeholders: ${k}`)
    if (missing.length || broken.length || (isVariant && unused.length)) bad = true
  }
  process.exit(bad ? 1 : 0)
} else {
  console.log('usage: node scripts/i18n.mjs extract | check [code…]')
}
