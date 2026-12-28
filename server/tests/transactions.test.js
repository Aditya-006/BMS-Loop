// Offer limits and handover codes at the service level.

import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryRepo } from './support/memoryRepo.js'
import { createTransactionService } from '../services/transactions.js'

const repo = createMemoryRepo()
const limit = async () => {}
const service = createTransactionService({ repo, env: { MAX_ACTIVE_AGREEMENTS: '3' }, limit })
const mkUser = n => repo.users.create({ authProvider: 'clerk', authProviderId: `u_${n}`, email: `${n}@bmsce.ac.in`, name: n, role: 'student', department: '', status: 'active', preferences: { showEmail: false, showSaved: false }, savedListingIds: [] })
const mkListing = sellerId => repo.listings.create({ sellerId, sellerName: 'S', sellerDepartment: '', title: 'Desk lamp in working order', description: 'LED desk lamp, works well, small scratch.', category: 'Room essentials', price: 200, originalPrice: null, condition: 'Good', location: 'Library entrance', images: [], status: 'Approved', isPublished: true, publishedAt: new Date().toISOString(), revision: 1, moderation: { state: 'completed', revision: 1 }, aiPriority: 3, productType: null, sample: false, rating: null, reviews: 0 })

test('a buyer can hold at most MAX_ACTIVE_AGREEMENTS reservations at once', async () => {
  const seller = await mkUser('seller-a')
  const buyer = await mkUser('buyer-a')
  const listings = [await mkListing(seller.id), await mkListing(seller.id), await mkListing(seller.id), await mkListing(seller.id)]
  const made = []
  for (const l of listings.slice(0, 3)) made.push(await service.create(buyer, { listingId: l.id, amount: 150 }))
  await assert.rejects(service.create(buyer, { listingId: listings[3].id, amount: 150 }), e => e.status === 409)
  await service.cancel(buyer, made[0].id)
  assert.equal((await service.create(buyer, { listingId: listings[3].id, amount: 150 })).status, 'agreed', 'cancelling frees a slot')
})

test('handover codes are random per agreement and visible to the seller only', async () => {
  const seller = await mkUser('seller-b')
  const buyer = await mkUser('buyer-b')
  const a = await service.create(buyer, { listingId: (await mkListing(seller.id)).id, amount: 100 })
  const b = await service.create(buyer, { listingId: (await mkListing(seller.id)).id, amount: 100 })
  assert.equal(a.handoverCode, undefined)
  const sellerView = await service.list(seller)
  const codeA = sellerView.find(t => t.id === a.id).handoverCode
  const codeB = sellerView.find(t => t.id === b.id).handoverCode
  assert.match(codeA, /^\d{6}$/)
  assert.match(codeB, /^\d{6}$/)
  if (codeA !== codeB) await assert.rejects(service.complete(buyer, a.id, { handoverCode: codeB }), e => e.status === 422, "another agreement's code does not work")
  assert.equal((await service.complete(buyer, a.id, { handoverCode: codeA })).status, 'completed')
})
