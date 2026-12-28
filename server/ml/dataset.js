import { readFileSync, existsSync } from 'node:fs'
import { LABELS } from '../pipeline/textModel.js'

// Accepts the administrator-labelled JSONL written by the service
// (server/data/labelled.jsonl) or the examples.json test fixture.
export function loadDataset(file) {
  if (!existsSync(file)) throw new Error(`Dataset not found: ${file}`)
  const raw = readFileSync(file, 'utf8')
  let rows
  if (file.endsWith('.json')) {
    const parsed = JSON.parse(raw)
    rows = (parsed.examples || parsed).map(e => ({ listing: e.listing, label: e.label || e.expected, listing_id: e.listing_id || e.name, source: e.label_source || 'fixture' }))
  } else {
    rows = raw.split('\n').filter(Boolean).map(line => JSON.parse(line)).map(e => ({ listing: e.listing, label: e.label, listing_id: e.listing_id || e.listingId, recorded_at: e.recorded_at || e.createdAt, source: e.label_source || e.labelSource || 'unknown' }))
  }
  // Keep only the latest administrator decision per listing.
  const latest = new Map()
  for (const row of rows) {
    if (!row.listing || !LABELS.includes(row.label)) continue
    latest.set(row.listing_id ?? Symbol('row'), row)
  }
  return [...latest.values()].map(row => ({ ...row, listing: { ...row.listing, hasImage: (row.listing.images || []).length > 0 } }))
}

// Deterministic stratified split so evaluation is reproducible.
export function stratifiedSplit(rows, testFraction = 0.2, seed = 13) {
  let state = seed
  const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 }
  const train = []
  const test = []
  for (const label of LABELS) {
    const group = rows.filter(r => r.label === label)
    for (let i = group.length - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [group[i], group[j]] = [group[j], group[i]] }
    const nTest = group.length >= 5 ? Math.max(1, Math.round(group.length * testFraction)) : 0
    test.push(...group.slice(0, nTest))
    train.push(...group.slice(nTest))
  }
  return { train, test }
}

export function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue
    const key = argv[i].slice(2)
    args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true
  }
  return args
}
