// Offers, agreements and handovers (previously stored only in the browser).
// Creating an offer reserves the listing (Under Agreement); a partial unique
// index allows only one active agreement per listing.

import { randomInt, timingSafeEqual } from 'node:crypto'
import { HttpError, id as validId, str } from '../http.js'
import { DuplicateError } from '../db/repoShared.js'

export function createTransactionService({ repo, env = {}, limit }) {
  // Each agreement gets its own 6-digit handover code. Only the seller sees it;
  // the buyer enters it after receiving the item, which shows the two met.
  const MAX_ACTIVE_AGREEMENTS = Number(env.MAX_ACTIVE_AGREEMENTS) || 3
  const newHandoverCode = () => String(randomInt(0, 1000000)).padStart(6, '0')
  const sameCode = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
  const view = (t, user) => {
    const role = t.buyerId === user.id ? 'buyer' : 'seller'
    return {
      id: t.id, listingId: t.listingId, role, amount: t.amount, message: t.message || '',
      status: t.status, listing: t.listingSnapshot, createdAt: t.createdAt, agreedAt: t.agreedAt, completedAt: t.completedAt, cancelledAt: t.cancelledAt,
      ...(role === 'seller' && t.status === 'agreed' ? { handoverCode: t.handoverCode || null } : {}),
    }
  }
  const amountOf = value => {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 1 || n > 1000000) throw new HttpError(422, 'Enter a valid offer amount.')
    return Math.round(n)
  }

  async function create(user, input = {}) {
    await limit(`offer:${user.id}`, 20, 600)
    const listingId = validId(input.listingId, 'listing id')
    const key = input.idempotencyKey ? String(input.idempotencyKey) : null
    if (key && !/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw new HttpError(400, 'Invalid idempotency key.')
    if (key) {
      const existing = await repo.transactions.findByIdempotencyKey(user.id, key)
      if (existing) return view(existing, user)
    }
    const amount = amountOf(input.amount)
    const message = str(input.message, { name: 'Message', max: 240, optional: true })
    const listing = await repo.listings.findById(listingId)
    if (!listing || !listing.isPublished) throw new HttpError(404, 'Listing not found.')
    if (listing.sellerId === user.id) throw new HttpError(403, 'You cannot make an offer on your own listing.')
    if (listing.status !== 'Approved') throw new HttpError(409, 'This item is no longer available.')
    const active = (await repo.transactions.listForUser(user.id, 100)).filter(t => t.buyerId === user.id && t.status === 'agreed').length
    if (active >= MAX_ACTIVE_AGREEMENTS) throw new HttpError(409, `You already have ${active} items reserved. Complete or cancel one before reserving another.`)
    const at = new Date().toISOString()
    try {
      const created = await repo.transaction(async tx => {
        const reserved = await tx.listings.updateWhere(listingId, { status: 'Approved' }, { status: 'Under Agreement' })
        if (!reserved) throw new HttpError(409, 'Someone else reached an agreement on this item first.')
        const t = await tx.transactions.create({
          listingId, buyerId: user.id, sellerId: listing.sellerId, amount, message, status: 'agreed',
          listingSnapshot: { title: listing.title, price: listing.price, image: listing.images?.[0]?.url || null, location: listing.location, sellerName: listing.sellerName },
          ...(key ? { idempotencyKey: key } : {}), agreedAt: at, handoverCode: newHandoverCode(),
        })
        await tx.audit.create({ type: 'transaction_agreed', listingId, actorId: user.id, actorType: 'user', revision: listing.revision, data: { transactionId: t.id, amount } })
        await tx.notifications.createMany([{ userId: listing.sellerId, listingId, type: 'offer_agreed', title: `New offer on “${listing.title}”`, message: `${user.name} offered ₹${amount}.${message ? ` “${message}”` : ''}`, read: false }])
        return t
      })
      return view(created, user)
    } catch (error) {
      if (error instanceof DuplicateError) {
        if (key) { const existing = await repo.transactions.findByIdempotencyKey(user.id, key); if (existing) return view(existing, user) }
        throw new HttpError(409, 'Someone else reached an agreement on this item first.')
      }
      throw error
    }
  }

  async function mustGet(user, transactionId) {
    const t = await repo.transactions.findById(validId(transactionId, 'transaction id'))
    if (!t || (t.buyerId !== user.id && t.sellerId !== user.id)) throw new HttpError(404, 'Transaction not found.')
    return t
  }

  async function update(user, transactionId, input = {}) {
    const t = await mustGet(user, transactionId)
    if (t.buyerId !== user.id) throw new HttpError(403, 'Only the buyer can change an offer.')
    const set = {}
    if (input.amount !== undefined) set.amount = amountOf(input.amount)
    if (input.message !== undefined) set.message = str(input.message, { name: 'Message', max: 240, optional: true })
    const updated = await repo.transactions.updateWhere(t.id, { status: 'agreed', buyerId: user.id }, set)
    if (!updated) throw new HttpError(409, 'This offer can no longer be changed.')
    return view(updated, user)
  }

  async function cancel(user, transactionId) {
    const t = await mustGet(user, transactionId)
    const at = new Date().toISOString()
    const updated = await repo.transaction(async tx => {
      const u = await tx.transactions.updateWhere(t.id, { status: 'agreed' }, { status: 'cancelled', cancelledAt: at })
      if (!u) throw new HttpError(409, 'This agreement is no longer active.')
      await tx.listings.updateWhere(t.listingId, { status: 'Under Agreement' }, { status: 'Approved' })
      await tx.audit.create({ type: 'transaction_cancelled', listingId: t.listingId, actorId: user.id, actorType: 'user', data: { transactionId: t.id } })
      const other = user.id === t.buyerId ? t.sellerId : t.buyerId
      await tx.notifications.createMany([{ userId: other, listingId: t.listingId, type: 'offer_cancelled', title: `Agreement cancelled: “${t.listingSnapshot?.title || 'item'}”`, message: `${user.name} cancelled the agreement.`, read: false }])
      return u
    })
    return view(updated, user)
  }

  async function complete(user, transactionId, input = {}) {
    await limit(`handover:${user.id}`, 10, 600)
    const t = await mustGet(user, transactionId)
    if (t.buyerId !== user.id) throw new HttpError(403, 'Only the buyer confirms the handover.')
    if (t.status !== 'agreed') throw new HttpError(409, 'This agreement is no longer active.')
    await limit(`handover-code:${t.id}`, 5, 3600) // at most 5 guesses per agreement per hour
    if (!t.handoverCode || !sameCode(String(input.handoverCode || ''), t.handoverCode)) throw new HttpError(422, 'That handover code is not correct. Ask the seller for the code shown in their Transactions page.')
    const at = new Date().toISOString()
    const updated = await repo.transaction(async tx => {
      const u = await tx.transactions.updateWhere(t.id, { status: 'agreed', buyerId: user.id }, { status: 'completed', completedAt: at })
      if (!u) throw new HttpError(409, 'This agreement is no longer active.')
      const sold = await tx.listings.updateWhere(t.listingId, { status: 'Under Agreement' }, { status: 'Sold' })
      if (!sold) throw new HttpError(409, 'The listing is not under agreement.')
      await tx.audit.create({ type: 'transaction_completed', listingId: t.listingId, actorId: user.id, actorType: 'user', data: { transactionId: t.id } })
      await tx.notifications.createMany([{ userId: t.sellerId, listingId: t.listingId, type: 'handover_completed', title: `Handover confirmed: “${t.listingSnapshot?.title || 'item'}”`, message: 'The buyer confirmed receiving the item.', read: false }])
      return u
    })
    return view(updated, user)
  }

  return {
    create, update, cancel, complete,
    async list(user) { return (await repo.transactions.listForUser(user.id, 100)).map(t => view(t, user)) },
  }
}
