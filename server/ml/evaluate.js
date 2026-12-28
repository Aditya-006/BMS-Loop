// Evaluate against administrator labels.
//
//   npm run ml:evaluate                               # full pipeline on server/data/labelled.jsonl
//   npm run ml:evaluate -- --data server/tests/examples.json
//   npm run ml:evaluate -- --engine text-model        # the trained text classifier alone
//   npm run ml:evaluate -- --with-llm                 # include the multimodal model (API cost)
//   npm run ml:evaluate -- --sweep                    # threshold sweep for allowMinConfidence
//
// By default the multimodal model is skipped so evaluation is free and
// reproducible; pass --with-llm to measure the hybrid system.

import { resolve } from 'node:path'
import { ROOT_DIR, loadEnv, loadPolicy } from '../config.js'
import { createPipeline } from '../pipeline/index.js'
import { LABELS, loadTextModel, predictProba } from '../pipeline/textModel.js'
import { loadDataset, parseArgs } from './dataset.js'
import { evaluatePredictions, formatReport } from './metrics.js'

const args = parseArgs(process.argv.slice(2))
const config = loadPolicy()
const dataFile = resolve(ROOT_DIR, args.data || 'server/data/labelled.jsonl')
let rows
try { rows = loadDataset(dataFile) } catch (error) { console.error(error.message); process.exit(1) }
if (!rows.length) { console.error('Dataset has no usable labelled examples.'); process.exit(1) }
// Labelled examples reference Cloudinary photos by URL.
for (const row of rows) row.listing = { ...row.listing, images: (row.listing.images || []).map(img => (typeof img === 'string' ? img : img.url)).filter(Boolean) }

async function runPipeline(overrides = {}) {
  const cfg = { ...config, thresholds: { ...config.thresholds, ...overrides } }
  const pipeline = createPipeline({ config: cfg, env: args['with-llm'] ? loadEnv() : {}, rootDir: ROOT_DIR })
  const pairs = []
  for (const row of rows) {
    const result = await pipeline.verify(row.listing, { skipLlm: !args['with-llm'] })
    pairs.push({ actual: row.label, predicted: result.classification, row, result })
  }
  return { pairs, engine: pipeline.describeEngine() }
}

if (args.engine === 'text-model') {
  const model = loadTextModel(resolve(ROOT_DIR, config.textModel.path))
  if (!model) { console.error('No trained text model found. Run `npm run ml:train` first.'); process.exit(1) }
  const argmax = probs => LABELS.reduce((best, label) => (probs[label] > probs[best] ? label : best), LABELS[0])
  console.log('WARNING: if this dataset overlaps the training data, these numbers are optimistic. Prefer the held-out metrics printed by ml:train.')
  console.log(formatReport(evaluatePredictions(rows.map(r => ({ actual: r.label, predicted: argmax(predictProba(model, r.listing)) }))), `Text classifier - ${args.data || 'labelled.jsonl'}`))
} else if (args.sweep) {
  console.log('allowMinConfidence sweep (full pipeline)\nthreshold  accuracy  false-approval  false-rejection  legit-held')
  for (const threshold of [0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9]) {
    const { pairs } = await runPipeline({ allowMinConfidence: threshold })
    const r = evaluatePredictions(pairs)
    const pct = v => (v === null ? '  n/a' : `${(v * 100).toFixed(1)}%`)
    console.log(`${String(threshold).padEnd(10)} ${pct(r.accuracy).padEnd(9)} ${pct(r.false_approval_rate).padEnd(15)} ${pct(r.false_rejection_rate).padEnd(16)} ${pct(r.legitimate_held_rate)}`)
  }
} else {
  const { pairs, engine } = await runPipeline()
  console.log(`Engine: ${args['with-llm'] ? engine.label : 'Rules baseline (multimodal model skipped; pass --with-llm to include it)'}`)
  console.log(formatReport(evaluatePredictions(pairs), `Full pipeline - ${args.data || 'server/data/labelled.jsonl'}`))
  const wrong = pairs.filter(p => p.actual !== p.predicted)
  if (wrong.length) {
    console.log(`\nDisagreements with administrator labels (${wrong.length}):`)
    for (const p of wrong.slice(0, 25)) console.log(`- "${p.row.listing.title}": admin=${p.actual} | predicted=${p.predicted} | flags=${p.result.risk_flags.join(', ') || 'none'}`)
  }
}
