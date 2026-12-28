// Backup and restore against a real MongoDB (skipped on the in-memory repository):
// export every collection, restore into a separate database, and check that
// every document, including ObjectId and Date types, comes back identical.

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDatabase } from './support/harness.js'

const db = await createTestDatabase()
after(() => db.cleanup())
const real = db.kind === 'mongodb'
console.log(`backup tests running against: ${real ? 'mongodb' : 'memory (skipped: needs MongoDB)'}`)

test('export and restore round-trip keeps every document and type', { skip: !real }, async () => {
  const mongoose = (await import('mongoose')).default
  const { exportDatabase, restoreDatabase, compareDatabases } = await import('../db/backup.js')
  const { repo } = db
  const u = await repo.users.create({ authProvider: 'clerk', authProviderId: `user_bk_${Date.now()}`, email: `backup-${Date.now()}@bmsce.ac.in`, name: 'Backup Test', role: 'student', department: 'CSE', status: 'active', preferences: { showEmail: false, showSaved: true }, savedListingIds: [] })
  const l = await repo.listings.create({ sellerId: u.id, sellerName: 'Backup Test', sellerDepartment: '', title: 'Data structures textbook', description: 'Good condition copy with notes in pencil.', category: 'Books & notes', price: 250, originalPrice: 600, condition: 'Good', location: 'Library entrance', images: [], status: 'Approved', isPublished: true, publishedAt: new Date().toISOString(), revision: 1, moderation: { state: 'completed', revision: 1 }, aiPriority: 3, productType: null, sample: false, rating: null, reviews: 0 })
  await repo.users.addSaved(u.id, l.id)
  await repo.notifications.createMany([{ userId: u.id, listingId: l.id, type: 'listing_approved', title: 'Approved', message: 'Your listing is live.', read: false }])

  const dir = mkdtempSync(join(tmpdir(), 'bmsloop-backup-'))
  const source = mongoose.connection.db
  const target = mongoose.connection.client.db(`${source.databaseName}_restore`)
  try {
    const counts = await exportDatabase(dir, { db: source })
    assert.ok(counts.users >= 1 && counts.listings >= 1 && counts.notifications >= 1)
    const line = readFileSync(join(dir, 'listings.jsonl'), 'utf8').split('\n').find(x => x.includes('Data structures textbook'))
    assert.match(line, /"sellerId":\{"\$oid":"[a-f0-9]{24}"\}/, 'ObjectIds are exported as ObjectIds, not strings')
    assert.match(line, /"createdAt":\{"\$date":/, 'dates are exported as dates')

    await restoreDatabase(dir, { db: target })
    assert.deepEqual(await compareDatabases(source, target), [], 'restored database is identical')
    const restored = await target.collection('listings').findOne({ title: 'Data structures textbook' })
    assert.ok(restored.sellerId instanceof mongoose.Types.ObjectId)
    assert.ok(restored.createdAt instanceof Date)
    const restoredUser = await target.collection('users').findOne({ _id: restored.sellerId })
    assert.equal(restoredUser.savedListingIds[0].toString(), restored._id.toString(), 'references still resolve after restore')

    await assert.rejects(restoreDatabase(dir, { db: target }), /not empty/, 'refuses to restore over existing data without replace')
    await restoreDatabase(dir, { db: target, replace: true })
  } finally {
    await target.dropDatabase().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})
