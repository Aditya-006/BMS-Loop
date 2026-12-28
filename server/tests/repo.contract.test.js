// Repository contract: the behaviour every service relies on. Runs against
// MongoDB when available (see support/harness.js), otherwise the in-memory
// repository, so the two implementations are held to the same rules.

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createTestDatabase } from './support/harness.js'
import { DuplicateError } from '../db/repoShared.js'

const db = await createTestDatabase()
const { repo } = db
after(() => db.cleanup())
console.log(`repository contract running against: ${db.kind}${db.schemaCheckedWrites ? " (writes checked by Mongoose schemas)" : ""}`)

let seq = 0
const user = extra => repo.users.create({ authProvider: 'clerk', authProviderId: `user_${++seq}`, email: `u${seq}-${Date.now()}@bmsce.ac.in`, name: 'Test User', role: 'student', department: '', status: 'active', preferences: { showEmail: false, showSaved: false }, savedListingIds: [], ...extra })
const listingDoc = (sellerId, extra = {}) => ({
  sellerId, sellerName: 'Test User', sellerDepartment: '', title: 'Engineering Mathematics textbook', description: 'Clean copy with no missing pages at all.',
  category: 'Books & notes', price: 300, originalPrice: null, condition: 'Good', location: 'Library entrance', images: [],
  status: 'Pending Review', isPublished: false, publishedAt: null, revision: 1, moderation: { state: 'pending', revision: 1 }, aiPriority: 2, productType: null, sample: false, rating: null, reviews: 0, ...extra,
})

test('users: unique email and auth provider id; ids are strings', async () => {
  const u = await user()
  assert.match(u.id, /^[a-f0-9]{24}$/)
  await assert.rejects(user({ email: u.email }), DuplicateError)
  await assert.rejects(user({ authProviderId: u.authProviderId }), DuplicateError)
  // Accounts without a provider id (imported) do not collide with each other.
  await user({ authProviderId: undefined })
  await user({ authProviderId: undefined })
  assert.equal((await repo.users.findByAuthId(u.authProviderId)).email, u.email)
})

test('users: saved items are a set, capped by the service rules', async () => {
  const u = await user()
  const l = await repo.listings.create(listingDoc(u.id))
  await repo.users.addSaved(u.id, l.id)
  const twice = await repo.users.addSaved(u.id, l.id)
  assert.deepEqual(twice.savedListingIds, [l.id])
  assert.deepEqual((await repo.users.removeSaved(u.id, l.id)).savedListingIds, [])
})

test('listings: idempotent creation key is unique per seller', async () => {
  const u = await user()
  const other = await user()
  await repo.listings.create(listingDoc(u.id, { clientRequestId: 'req-abcdefgh' }))
  await assert.rejects(repo.listings.create(listingDoc(u.id, { clientRequestId: 'req-abcdefgh' })), DuplicateError)
  await repo.listings.create(listingDoc(other.id, { clientRequestId: 'req-abcdefgh' }))
  assert.ok(await repo.listings.findByClientRequestId(u.id, 'req-abcdefgh'))
})

test('listings: conditional updates succeed once and fail when conditions changed', async () => {
  const u = await user()
  const l = await repo.listings.create(listingDoc(u.id))
  const first = await repo.listings.updateWhere(l.id, { revision: 1, status: ['Pending Review', 'Approved'] }, { revision: 2, status: 'Approved', isPublished: true })
  assert.equal(first.revision, 2)
  assert.equal(await repo.listings.updateWhere(l.id, { revision: 1 }, { revision: 3 }), null, 'stale revision')
  assert.equal(await repo.listings.updateWhere(l.id, { status: 'Rejected' }, { revision: 3 }), null, 'wrong status')
  const leased = await repo.listings.updateWhere(l.id, { notAnalysingSince: new Date(Date.now() - 60000).toISOString() }, { 'moderation.state': 'analysing', 'moderation.leaseId': 'lease-1', 'moderation.startedAt': new Date().toISOString() })
  assert.equal(leased.moderation.leaseId, 'lease-1')
  assert.equal(await repo.listings.updateWhere(l.id, { notAnalysingSince: new Date(Date.now() - 60000).toISOString() }, { 'moderation.leaseId': 'lease-2' }), null, 'lease already held')
  assert.equal(await repo.listings.updateWhere(l.id, { leaseId: 'lease-2' }, { status: 'Rejected' }), null, 'wrong lease')
  assert.equal((await repo.listings.updateWhere(l.id, { leaseId: 'lease-1' }, { 'moderation.state': 'completed' })).moderation.state, 'completed')
})

test('listings: keyset pagination returns every row exactly once in order', async () => {
  const u = await user()
  for (let i = 0; i < 7; i += 1) await repo.listings.create(listingDoc(u.id, { price: 100 + (i % 3) * 10, status: 'Approved', isPublished: true, publishedAt: new Date(Date.now() - i * 1000).toISOString() }))
  for (const sort of ['published', 'price-low', 'price-high']) {
    const seen = []
    let c = null
    do {
      const page = await repo.listings.page({ filter: { sellerId: u.id, isPublished: true }, sort, cursor: c, limit: 3 })
      seen.push(...page.items)
      c = page.nextCursor
    } while (c)
    assert.equal(seen.length, 7, sort)
    assert.equal(new Set(seen.map(l => l.id)).size, 7, sort)
    if (sort === 'price-low') assert.deepEqual(seen.map(l => l.price), [...seen.map(l => l.price)].sort((a, b) => a - b))
  }
  assert.equal(await repo.listings.count({ sellerId: u.id, search: 'MATHEMATICS' }), 7, 'case-insensitive search')
  assert.equal(await repo.listings.count({ sellerId: u.id, search: '.*' }), 0, 'search input is not a regex')
})

test('transactions: all-or-nothing', async () => {
  const u = await user()
  const l = await repo.listings.create(listingDoc(u.id))
  await assert.rejects(repo.transaction(async tx => {
    await tx.listings.updateWhere(l.id, {}, { status: 'Approved' })
    await tx.feedback.create({ listingId: l.id, sellerId: u.id, revision: 1, moderatorId: null, source: 'system', type: 'auto_rejected', message: 'x', category: null, addressed: false })
    throw new Error('boom')
  }), /boom/)
  assert.equal((await repo.listings.findById(l.id)).status, 'Pending Review')
  assert.equal((await repo.feedback.listByListing(l.id)).length, 0)
})

test('transactions collection: one active agreement per listing; idempotency key per buyer', async () => {
  const seller = await user()
  const a = await user()
  const b = await user()
  const l = await repo.listings.create(listingDoc(seller.id))
  const base = { listingId: l.id, sellerId: seller.id, amount: 300, message: '', status: 'agreed', listingSnapshot: { title: 'x' } }
  await repo.transactions.create({ ...base, buyerId: a.id, idempotencyKey: 'offer-aaaaaaaa' })
  await assert.rejects(repo.transactions.create({ ...base, buyerId: b.id }), DuplicateError)
  await assert.rejects(repo.transactions.create({ ...base, buyerId: a.id, status: 'cancelled', idempotencyKey: 'offer-aaaaaaaa' }), DuplicateError)
  await repo.transactions.create({ ...base, buyerId: b.id, status: 'cancelled' })
})

test('feedback: history kept; addressed flags set in bulk', async () => {
  const u = await user()
  const l = await repo.listings.create(listingDoc(u.id))
  for (const message of ['first request', 'second request']) await repo.feedback.create({ listingId: l.id, sellerId: u.id, revision: 1, moderatorId: null, source: 'moderator', type: 'changes_requested', message, category: null, addressed: false })
  assert.equal(await repo.feedback.markAddressed(l.id, 2, new Date().toISOString()), 2)
  const rows = await repo.feedback.listByListing(l.id)
  assert.deepEqual(rows.map(r => [r.message, r.addressed, r.addressedInRevision]), [['first request', true, 2], ['second request', true, 2]])
})

test('rate limits count across calls', async () => {
  const key = `test-${Date.now()}`
  for (let i = 1; i <= 3; i += 1) assert.equal((await repo.rateLimit(key, 3, 60)).allowed, true)
  assert.equal((await repo.rateLimit(key, 3, 60)).allowed, false)
})

test('image assets: status transitions only from allowed states; cleanup selection', async () => {
  const u = await user()
  const old = new Date(Date.now() - 48 * 3600000).toISOString()
  const asset = await repo.assets.create({ publicId: `p/${Date.now()}`, url: 'https://res.cloudinary.test/x.jpg', ownerId: u.id, listingId: null, purpose: 'listing', format: 'jpg', bytes: 1000, width: 1, height: 1, status: 'pending' })
  assert.equal(await repo.assets.setStatus([asset.id], ['attached'], { status: 'detached' }), 0)
  assert.equal(await repo.assets.setStatus([asset.id], ['pending'], { status: 'attached' }), 1)
  await assert.rejects(repo.assets.create({ publicId: asset.publicId, url: 'https://x/y.jpg', ownerId: u.id, purpose: 'listing', format: 'jpg', bytes: 1, status: 'pending' }), DuplicateError)
  const due = await repo.assets.findForCleanup({ pendingBefore: new Date(Date.now() + 1000).toISOString(), detachedBefore: old, limit: 50 })
  assert.ok(!due.some(a => a.id === asset.id), 'attached assets are never cleaned up')
})

// Regression: Mongoose cannot set a plain nested object to null. These fields
// start out null (a revision has no outcome until its check finishes; a user may
// have no photo), so they must be stored and read back as null on MongoDB too.
test('nullable nested fields: revision outcome, avatar, image recognition', async () => {
  const u = await user({ avatar: null })
  assert.equal((await repo.users.findById(u.id)).avatar ?? null, null)
  const withAvatar = await repo.users.update(u.id, { avatar: { publicId: 'bmsloop/dev/avatars/x', url: 'https://res.cloudinary.com/x.jpg' } })
  assert.equal(withAvatar.avatar.publicId, 'bmsloop/dev/avatars/x')
  assert.equal((await repo.users.update(u.id, { avatar: null })).avatar ?? null, null)

  const l = await repo.listings.create(listingDoc(u.id))
  const rev = await repo.revisions.create({ listingId: l.id, revision: 1, kind: 'created', snapshot: { title: l.title, description: l.description, category: l.category, price: l.price, condition: l.condition, location: l.location, images: [] }, changedFields: [], sellerNote: '', previousStatus: null, createdBy: u.id, outcome: null })
  assert.equal(rev.outcome ?? null, null)
  const set = await repo.revisions.setOutcome(l.id, 1, { at: new Date().toISOString(), status: 'Approved', action: 'auto_approve', classification: 'Allowed', confidence: 0.9, reason: 'ok', riskFlags: [], imageAssessment: 'MATCH' })
  assert.equal(set.outcome.status, 'Approved')

  const result = await repo.moderation.create({ listingId: l.id, revision: 1, verificationId: `v-${Date.now()}`, trigger: 'created', classification: 'Requires further verification', confidence: 0.5, reason: 'no photo', riskFlags: [], missingInformation: [], textAnalysis: null, imageRecognition: null, systemAction: null, signals: [], engine: {} })
  assert.equal(result.imageRecognition ?? null, null)
  const withImage = await repo.moderation.create({ listingId: l.id, revision: 1, verificationId: `v2-${Date.now()}`, trigger: 'rerun', classification: 'Requires further verification', confidence: 0.5, reason: 'unclear', riskFlags: [], missingInformation: [], imageRecognition: { performed: true, assessment: null, detectedObjects: [], prohibitedItems: [] }, systemAction: { action: 'manual_review', automated: false, why: 'unclear', statusAfter: 'Pending Review' } })
  assert.equal(withImage.imageRecognition.performed, true)
})
