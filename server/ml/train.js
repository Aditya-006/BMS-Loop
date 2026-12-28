// Train the supervised text classifier from administrator-labelled listings.
//
//   npm run ml:train                         # uses server/data/labelled.jsonl
//   npm run ml:train -- --data path.jsonl    # another dataset
//   npm run ml:train -- --force              # train below the minimum (experiments only)
//
// The script refuses to train on too little data by default, holds out a
// stratified test split, and writes the held-out metrics next to the model.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { ROOT_DIR, loadPolicy } from '../config.js'
import { LABELS, trainTextModel, predictProba } from '../pipeline/textModel.js'
import { loadDataset, stratifiedSplit, parseArgs } from './dataset.js'
import { evaluatePredictions, formatReport } from './metrics.js'

const args = parseArgs(process.argv.slice(2))
const config = loadPolicy()
const dataFile = resolve(ROOT_DIR, args.data || 'server/data/labelled.jsonl')
const outFile = resolve(ROOT_DIR, args.out || config.textModel.path)
const minPerClass = Number(args['min-per-class']) || config.textModel.minExamplesPerClass

let rows
try { rows = loadDataset(dataFile) } catch (error) { console.error(error.message); console.error('No labelled data yet. Labels are created when administrators approve, hold or reject listings in the moderation dashboard.'); process.exit(1) }

const counts = Object.fromEntries(LABELS.map(label => [label, rows.filter(r => r.label === label).length]))
console.log(`Dataset: ${dataFile}`)
console.log('Examples per class:', counts)

const short = LABELS.filter(label => counts[label] < minPerClass)
if (short.length && !args.force) {
  console.error(`\nNot training: fewer than ${minPerClass} examples for ${short.map(l => `"${l}"`).join(', ')}.`)
  console.error('Collect more administrator-reviewed listings first, or pass --force for an experiment (the model will be marked as experimental).')
  process.exit(1)
}

const { train, test } = stratifiedSplit(rows, Number(args['test-fraction']) || 0.2)
if (!train.length) { console.error('No training examples.'); process.exit(1) }
const model = trainTextModel(train, { dim: Number(args.dim) || 4096, epochs: Number(args.epochs) || 60 })

const argmax = probs => LABELS.reduce((best, label) => (probs[label] > probs[best] ? label : best), LABELS[0])
const report = test.length ? evaluatePredictions(test.map(r => ({ actual: r.label, predicted: argmax(predictProba(model, r.listing)) }))) : null

model.meta = {
  trained_at: new Date().toISOString(),
  dataset: args.data || 'server/data/labelled.jsonl',
  n_examples: rows.length,
  n_train: train.length,
  n_test: test.length,
  class_counts: counts,
  experimental: short.length > 0,
  synthetic: rows.some(r => r.source !== 'administrator'),
  held_out_metrics: report,
}
mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, JSON.stringify(model))
console.log(`\nModel written to ${outFile} (${train.length} training examples).`)
if (report) console.log(formatReport(report, 'Held-out test split - text classifier only'))
else console.log('No held-out split (too few examples per class) - no metrics computed.')
if (model.meta.experimental) console.log('\nThis model is marked EXPERIMENTAL: it was trained below the minimum data requirement.')
console.log('\nRestart the verification service to load the new model. It contributes a review signal only; it cannot reject a listing by itself.')
