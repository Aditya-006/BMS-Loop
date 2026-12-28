// Shared text helpers for the deterministic stages of the pipeline.

export function normalizeText(value = '') {
  return String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
}

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' }

// Undo simple evasion: l33t substitutions and letters split by spaces/dots
// ("v a p e", "w.e.e.d"). Only used to raise a *review* flag, never to block.
export function deobfuscate(normalized) {
  let out = normalized.replace(/[013457@$!]/g, ch => LEET[ch] ?? ch)
  out = out.replace(/\b(?:[a-z][\s.\-_*]){2,}[a-z]\b/g, match => match.replace(/[\s.\-_*]/g, ''))
  return out
}

export function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Word-boundary matcher for a configured term. Tolerates plural "s"/"es" and
// treats spaces and hyphens interchangeably ("e-cigarette" / "e cigarette").
export function termRegex(term) {
  const body = escapeRegex(normalizeText(term)).replace(/(\\-|\s)+/g, '[\\s\\-]+')
  return new RegExp(`(?<![a-z0-9])${body}(?:s|es)?(?![a-z0-9])`, 'g')
}

export function findSpans(text, regex) {
  const spans = []
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g')
  let m
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) { re.lastIndex += 1; continue }
    spans.push({ start: m.index, end: m.index + m[0].length, text: m[0] })
  }
  return spans
}

export const overlaps = (a, b) => a.start < b.end && b.start < a.end

export function tokenize(text) {
  return normalizeText(text).match(/[a-z0-9]+(?:'[a-z]+)?/g) || []
}

// Words immediately before a character offset (for negation checks).
export function wordsBefore(text, offset, count = 3) {
  return tokenize(text.slice(Math.max(0, offset - 60), offset)).slice(-count)
}

export function excerpt(text, span, pad = 30) {
  const start = Math.max(0, span.start - pad)
  const end = Math.min(text.length, span.end + pad)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

export function jaccard(aTokens, bTokens) {
  const a = new Set(aTokens)
  const b = new Set(bTokens)
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const t of a) if (b.has(t)) shared += 1
  return shared / (a.size + b.size - shared)
}

export function median(values) {
  if (!values.length) return NaN
  const sorted = [...values].sort((x, y) => x - y)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
export const round2 = value => Math.round(value * 100) / 100
