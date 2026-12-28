// Database maintenance commands (use a database user with index-management
// rights for "indexes"; the app's own user should not need them).
//
//   npm run db:indexes                  create all indexes defined in server/db/models.js
//   npm run db:seed                     add the sample listings (once; skipped if present)
//   npm run db:export-labels [file]     write labelled examples to JSONL for npm run ml:train
//   npm run db:export [dir]             independent off-site export of every collection (canonical EJSON lines)
//   npm run db:restore -- <dir> --into <db> [--replace]   restore an export (refuses non-empty targets)
//   npm run db:backup-drill             export, restore into <db>_restore_drill, compare, drop the copy
//   npm run db:import-files [dir]       one-time import from the old file store (server/data)

import { mkdirSync, writeFileSync, readFileSync, existsSync, createWriteStream } from 'node:fs'
import { resolve } from 'node:path'
import mongoose from 'mongoose'
import { loadEnv, ROOT_DIR } from '../server/config.js'
import { connectMongo, disconnectMongo } from '../server/db/connection.js'
import { exportDatabase, restoreDatabase, compareDatabases } from '../server/db/backup.js'
import { ALL_MODELS, User, Listing, ListingRevision, LabelledExample } from '../server/db/models.js'
import { initialProducts } from '../frontend/data.js'

const env = loadEnv()
const [command, arg] = process.argv.slice(2)
const flag = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null }
process.env.MONGODB_URI = env.MONGODB_URI

async function run() {
  await connectMongo(env)
  if (command === 'indexes') {
    for (const [name, model] of Object.entries(ALL_MODELS)) {
      await model.createCollection().catch(() => {})
      await model.createIndexes()
      console.log(`indexes ok: ${name}`)
    }
  } else if (command === 'seed') {
    if (await Listing.exists({ sample: true })) { console.log('Sample listings already present; nothing to do.'); return }
    const seller = await User.findOneAndUpdate(
      { email: 'sample-seller@example.invalid' },
      { $setOnInsert: { email: 'sample-seller@example.invalid', name: 'Sample listings', role: 'student', status: 'deactivated', authProvider: 'clerk' } },
      { upsert: true, new: true },
    )
    const at = Date.now()
    for (const [i, p] of initialProducts.entries()) {
      const createdAt = new Date(at - (i + 1) * 7 * 3600000)
      const fields = { title: p.title, description: p.description, category: p.category, price: p.price, originalPrice: p.originalPrice ?? null, condition: p.condition, location: p.location, images: [{ assetId: null, publicId: null, url: p.image }] }
      const listing = await Listing.create({ sellerId: seller._id, sellerName: p.seller, sellerDepartment: p.department, ...fields, status: 'Approved', isPublished: true, publishedAt: createdAt, revision: 1, moderation: { state: 'pending', revision: 1 }, aiPriority: 2, sample: true, rating: p.rating ?? null, reviews: p.reviews ?? 0, createdAt })
      await ListingRevision.create({ listingId: listing._id, revision: 1, kind: 'imported', snapshot: fields, changedFields: [], outcome: { at: createdAt, status: 'Approved', action: 'sample', note: 'Sample listing created before verification existed.' } })
    }
    console.log(`Seeded ${initialProducts.length} sample listings.`)
  } else if (command === 'export-labels') {
    const file = resolve(ROOT_DIR, arg || 'server/data/labelled.jsonl')
    mkdirSync(resolve(file, '..'), { recursive: true })
    const rows = await LabelledExample.find({}).sort({ createdAt: 1 }).lean()
    writeFileSync(file, rows.map(r => JSON.stringify({ listing_id: String(r.listingId), recorded_at: r.createdAt, listing: r.listing, label: r.label, label_source: r.labelSource, admin_decision: r.adminDecision, override: r.override })).join('\n') + (rows.length ? '\n' : ''))
    console.log(`Wrote ${rows.length} labelled examples to ${file}`)
  } else if (command === 'export') {
    // Independent of Atlas backups: canonical Extended JSON per collection, to store off-site.
    const dir = resolve(ROOT_DIR, arg || `backups/${new Date().toISOString().replace(/[:.]/g, '-')}`)
    await exportDatabase(dir, { log: console.log })
    console.log(`Export written to ${dir}. Copy it to separate storage. Photos live in Cloudinary and are not part of this export.`)
  } else if (command === 'restore') {
    // node scripts/db.js restore <dir> --into <database> [--replace]
    const into = flag('--into')
    if (!arg || !into) throw new Error('Usage: npm run db:restore -- <export dir> --into <database name> [--replace]')
    const target = mongoose.connection.client.db(into)
    if (into === env.MONGODB_DB && !process.argv.includes('--replace')) throw new Error(`Refusing to restore into the live database ${into} without --replace. Restore into a new database first and check it.`)
    const { counts } = await restoreDatabase(resolve(ROOT_DIR, arg), { db: target, replace: process.argv.includes('--replace'), log: console.log })
    console.log(`Restored ${Object.values(counts).reduce((a, b) => a + b, 0)} documents into ${into}. Run "npm run db:indexes" with MONGODB_DB=${into} before pointing the app at it.`)
  } else if (command === 'backup-drill') {
    // Export the database, restore it into <db>_restore_drill, compare every document, then drop the copy.
    const source = mongoose.connection.db
    const scratchName = `${source.databaseName}_restore_drill`
    const scratch = mongoose.connection.client.db(scratchName)
    const dir = resolve(ROOT_DIR, `backups/drill-${new Date().toISOString().replace(/[:.]/g, '-')}`)
    const started = Date.now()
    await scratch.dropDatabase()
    const exported = await exportDatabase(dir, { db: source })
    await restoreDatabase(dir, { db: scratch })
    const differences = await compareDatabases(source, scratch)
    await scratch.dropDatabase()
    const total = Object.values(exported).reduce((a, b) => a + b, 0)
    if (differences.length) { console.error(`Backup drill FAILED:\n  ${differences.join('\n  ')}`); process.exitCode = 1; return }
    console.log(`Backup drill passed: ${total} documents exported, restored into ${scratchName}, compared and identical (${((Date.now() - started) / 1000).toFixed(1)} s). Export kept at ${dir}.`)
  } else if (command === 'import-files') {
    await import('./import-file-store.js').then(m => m.importFileStore(resolve(ROOT_DIR, arg || 'server/data'), env))
  } else {
    console.log('Usage: node scripts/db.js indexes | seed | export-labels [file] | export [dir] | restore <dir> --into <db> [--replace] | backup-drill | import-files [dir]')
    process.exitCode = 1
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1 }).finally(() => disconnectMongo().catch(() => {}))
