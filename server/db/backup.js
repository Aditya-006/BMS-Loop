// Independent database export and restore (in addition to Atlas backups).
//
// Format: one file per collection, one MongoDB Extended JSON (canonical) document
// per line. Canonical EJSON keeps ObjectIds, dates and numbers exactly, so a
// restore gives back the same documents and references. (Plain JSON would turn
// ObjectIds and dates into strings and break every reference.) The same files
// can also be loaded with `mongoimport --mode=insert`.
//
// Photos are stored in Cloudinary, not here; documents keep their publicId/url.

import { createWriteStream, createReadStream, existsSync, mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import mongoose from 'mongoose'
import { ALL_MODELS } from './models.js'

const { EJSON } = mongoose.mongo.BSON
const SKIP = new Set(['RateLimit']) // short-lived counters

const collectionsToBackUp = () => Object.entries(ALL_MODELS).filter(([name]) => !SKIP.has(name)).map(([, model]) => model.collection.collectionName)

// Exports every collection of `db` (a native Db, default: the app's connection) into `dir`.
export async function exportDatabase(dir, { db = mongoose.connection.db, log = () => {} } = {}) {
  mkdirSync(dir, { recursive: true })
  const counts = {}
  for (const name of collectionsToBackUp()) {
    const out = createWriteStream(resolve(dir, `${name}.jsonl`))
    let n = 0
    for await (const doc of db.collection(name).find({}).sort({ _id: 1 })) {
      if (!out.write(`${EJSON.stringify(doc, { relaxed: false })}\n`)) await new Promise(r => out.once('drain', r))
      n += 1
    }
    await new Promise((r, j) => { out.on('error', j); out.end(r) })
    counts[name] = n
    log(`${name}: ${n}`)
  }
  writeFileSync(resolve(dir, 'manifest.json'), JSON.stringify({ format: 'bmsloop-ejson-v1', exportedAt: new Date().toISOString(), database: db.databaseName, counts }, null, 2))
  return counts
}

// Restores an export into `db`. Refuses to write into non-empty collections
// unless `replace` is set (then each collection is emptied first).
export async function restoreDatabase(dir, { db = mongoose.connection.db, replace = false, log = () => {} } = {}) {
  const manifestFile = resolve(dir, 'manifest.json')
  if (!existsSync(manifestFile)) throw new Error(`${manifestFile} not found: not a BMS Loop export.`)
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  if (manifest.format !== 'bmsloop-ejson-v1') throw new Error(`Unsupported export format ${manifest.format}. Re-export with this version.`)
  const files = readdirSync(dir).filter(f => f.endsWith('.jsonl'))
  if (!replace) {
    for (const f of files) {
      const name = f.replace(/\.jsonl$/, '')
      if (await db.collection(name).estimatedDocumentCount() > 0) throw new Error(`Collection ${name} is not empty. Restore into an empty database, or pass --replace to overwrite.`)
    }
  }
  const counts = {}
  for (const f of files) {
    const name = f.replace(/\.jsonl$/, '')
    const collection = db.collection(name)
    if (replace) await collection.deleteMany({})
    let batch = []
    let n = 0
    const flush = async () => { if (batch.length) { await collection.insertMany(batch, { ordered: true }); n += batch.length; batch = [] } }
    for await (const line of createInterface({ input: createReadStream(resolve(dir, f)), crlfDelay: Infinity })) {
      if (!line.trim()) continue
      batch.push(EJSON.parse(line, { relaxed: false }))
      if (batch.length >= 500) await flush()
    }
    await flush()
    counts[name] = n
    if (manifest.counts?.[name] !== undefined && manifest.counts[name] !== n) throw new Error(`${name}: restored ${n} documents but the export lists ${manifest.counts[name]}.`)
    log(`${name}: ${n}`)
  }
  return { counts, manifest }
}

// Compares two databases collection by collection (counts and every document).
export async function compareDatabases(a, b) {
  const differences = []
  for (const name of collectionsToBackUp()) {
    const [x, y] = await Promise.all([a.collection(name).find({}).sort({ _id: 1 }).toArray(), b.collection(name).find({}).sort({ _id: 1 }).toArray()])
    if (x.length !== y.length) { differences.push(`${name}: ${x.length} vs ${y.length} documents`); continue }
    for (let i = 0; i < x.length; i += 1) {
      if (EJSON.stringify(x[i], { relaxed: false }) !== EJSON.stringify(y[i], { relaxed: false })) { differences.push(`${name}: document ${x[i]._id} differs`); break }
    }
  }
  return differences
}
