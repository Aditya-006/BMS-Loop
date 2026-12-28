// Stage 5 - learned text classifier (optional).
//
// A small, dependency-free multinomial logistic regression over hashed
// TF-IDF word n-grams. It exists so that administrator-labelled listings can
// be turned into a real supervised model with `npm run ml:train`.
//
// No model file ships with the project because no labelled BMS Loop data
// exists yet. Until one is trained, loadTextModel() returns null and the
// pipeline reports this stage as "not trained".

import { readFileSync, existsSync } from 'node:fs'
import { tokenize } from './textUtils.js'

export const LABELS = ['Allowed', 'Requires further verification', 'Not allowed']

function hash(str, dim) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0) % dim
}

function priceBucket(price) {
  if (!price || price <= 0) return 'none'
  return String(Math.min(6, Math.floor(Math.log10(price))))
}

// Features use listing content only - never anything about the seller.
export function featureTokens(listing) {
  const title = tokenize(listing.title || '')
  const description = tokenize(listing.description || '')
  const tokens = []
  const add = (list, prefix) => {
    list.forEach((token, i) => {
      tokens.push(`${prefix}:${token}`)
      if (i + 1 < list.length) tokens.push(`${prefix}:${token}_${list[i + 1]}`)
    })
  }
  add(title, 't')
  add(description, 'd')
  tokens.push(`cat:${(listing.category || 'none').toLowerCase()}`)
  tokens.push(`cond:${(listing.condition || 'none').toLowerCase()}`)
  tokens.push(`price:${priceBucket(listing.price)}`)
  tokens.push(`img:${(listing.images?.length || listing.hasImage) ? 'yes' : 'no'}`)
  if (listing.originalPrice && listing.price) tokens.push(`ratio:${Math.min(12, Math.round((listing.price / listing.originalPrice) * 10))}`)
  return tokens
}

export function vectorize(listing, dim, idf) {
  const counts = new Map()
  for (const token of featureTokens(listing)) {
    const index = hash(token, dim)
    counts.set(index, (counts.get(index) || 0) + 1)
  }
  let norm = 0
  const entries = []
  for (const [index, count] of counts) {
    const value = (1 + Math.log(count)) * (idf ? (idf[index] || 1) : 1)
    entries.push([index, value])
    norm += value * value
  }
  norm = Math.sqrt(norm) || 1
  return entries.map(([index, value]) => [index, value / norm])
}

function softmax(scores) {
  const max = Math.max(...scores)
  const exps = scores.map(s => Math.exp(s - max))
  const sum = exps.reduce((a, b) => a + b, 0)
  return exps.map(e => e / sum)
}

export function predictProba(model, listing) {
  const x = vectorize(listing, model.dim, model.idf)
  const scores = model.bias.slice()
  for (const [index, value] of x) {
    for (let c = 0; c < LABELS.length; c += 1) scores[c] += model.weights[c][index] * value
  }
  const probs = softmax(scores)
  return Object.fromEntries(LABELS.map((label, c) => [label, probs[c]]))
}

export function trainTextModel(examples, { dim = 4096, epochs = 60, learningRate = 0.5, l2 = 1e-4, seed = 7 } = {}) {
  // Document frequencies -> smoothed IDF.
  const df = new Float64Array(dim)
  for (const example of examples) {
    const seen = new Set(featureTokens(example.listing).map(token => hash(token, dim)))
    for (const index of seen) df[index] += 1
  }
  const idf = Array.from(df, count => Math.log((1 + examples.length) / (1 + count)) + 1)

  const data = examples.map(example => ({ x: vectorize(example.listing, dim, idf), y: LABELS.indexOf(example.label) }))
  // Inverse-frequency class weights so a rare class is not ignored.
  const classCounts = LABELS.map((_, c) => data.filter(d => d.y === c).length)
  const classWeights = classCounts.map(count => (count ? data.length / (LABELS.length * count) : 0))

  const weights = LABELS.map(() => new Float64Array(dim))
  const bias = new Array(LABELS.length).fill(0)
  let state = seed
  const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296 }

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const order = data.map((_, i) => i)
    for (let i = order.length - 1; i > 0; i -= 1) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]] }
    const lr = learningRate / (1 + epoch * 0.05)
    for (const i of order) {
      const { x, y } = data[i]
      const scores = bias.slice()
      for (const [index, value] of x) for (let c = 0; c < LABELS.length; c += 1) scores[c] += weights[c][index] * value
      const probs = softmax(scores)
      for (let c = 0; c < LABELS.length; c += 1) {
        const gradient = (probs[c] - (c === y ? 1 : 0)) * classWeights[y]
        bias[c] -= lr * gradient
        for (const [index, value] of x) weights[c][index] -= lr * (gradient * value + l2 * weights[c][index])
      }
    }
  }
  return { type: 'hashed-tfidf-softmax', version: 1, dim, idf, bias, weights: weights.map(w => Array.from(w)), labels: LABELS, classCounts: Object.fromEntries(LABELS.map((l, c) => [l, classCounts[c]])) }
}

export function loadTextModel(path) {
  if (!path || !existsSync(path)) return null
  try {
    const model = JSON.parse(readFileSync(path, 'utf8'))
    if (model.type !== 'hashed-tfidf-softmax' || !Array.isArray(model.weights)) return null
    return model
  } catch {
    return null
  }
}
