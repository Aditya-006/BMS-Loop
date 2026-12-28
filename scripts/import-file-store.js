// One-time import of data created with the previous file-based server
// (server/data/listings.json, users.json, labelled.jsonl, images/).
// Photos are uploaded to Cloudinary; users are created without a Clerk ID and
// are linked automatically when their owner first signs in with the same
// verified college email. Safe to re-run: existing records are skipped.

import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { User, Listing, ListingRevision, ModeratorFeedback, ImageAsset, LabelledExample } from '../server/db/models.js'
import { createCloudinary, signatureFor } from '../server/integrations/cloudinary.js'

export async function importFileStore(dir, env) {
  const listingsFile = resolve(dir, 'listings.json')
  if (!existsSync(listingsFile)) { console.log(`No ${listingsFile}; nothing to import.`); return }
  const listings = Object.values(JSON.parse(readFileSync(listingsFile, 'utf8')))
  const users = existsSync(resolve(dir, 'users.json')) ? JSON.parse(readFileSync(resolve(dir, 'users.json'), 'utf8')) : {}
  const cloudinary = createCloudinary(env)
  const domain = env.ALLOWED_EMAIL_DOMAIN || 'bmsce.ac.in'
  let imported = 0

  async function userFor(email, name) {
    const existing = await User.findOne({ email })
    if (existing) return existing
    return User.create({ email, name: name || email.split('@')[0], role: 'student', status: email.endsWith(`@${domain}`) ? 'active' : 'deactivated' })
  }
  async function uploadLocal(ref, owner) {
    const file = resolve(dir, 'images', ref.split('/').pop())
    if (!existsSync(file)) return null
    const bytes = readFileSync(file)
    const publicId = `bmsloop/imported/listings/${owner._id}/${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`
    const found = await ImageAsset.findOne({ publicId })
    if (found) return found
    const timestamp = Math.floor(Date.now() / 1000)
    const form = new FormData()
    form.set('file', new Blob([bytes]))
    form.set('public_id', publicId)
    form.set('timestamp', String(timestamp))
    form.set('api_key', env.CLOUDINARY_API_KEY)
    form.set('signature', signatureFor({ public_id: publicId, timestamp }, env.CLOUDINARY_API_SECRET))
    const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudinary.cloudName}/image/upload`, { method: 'POST', body: form })
    const r = await response.json()
    if (!response.ok) { console.warn(`  photo skipped (${r?.error?.message || response.status})`); return null }
    return ImageAsset.create({ publicId: r.public_id, url: r.secure_url, ownerId: owner._id, purpose: 'listing', format: r.format === 'jpeg' ? 'jpg' : r.format, bytes: r.bytes, width: r.width, height: r.height, status: 'pending' })
  }

  for (const l of listings) {
    if (l.ownerEmail === 'sample-seller@example.invalid') continue // samples come from db:seed
    if (await Listing.exists({ clientRequestId: `import-${l.id}`.slice(0, 80) })) continue
    const owner = await userFor(l.ownerEmail, users[l.ownerEmail]?.name || l.sellerName)
    const images = []
    for (const img of l.current.images || []) {
      if (img.kind === 'url') images.push({ assetId: null, publicId: null, url: img.ref })
      else { const asset = await uploadLocal(img.ref, owner); if (asset) images.push({ assetId: asset._id, publicId: asset.publicId, url: asset.url }) }
    }
    const fields = { ...l.current, images }
    delete fields.kind
    const listing = await Listing.create({
      sellerId: owner._id, sellerName: l.sellerName, sellerDepartment: '', ...fields, status: l.status,
      isPublished: ['Approved', 'Under Agreement', 'Sold'].includes(l.status), publishedAt: l.publishedAt, revision: l.revision,
      clientRequestId: `import-${l.id}`.slice(0, 80), moderation: { state: 'pending', revision: l.revision }, aiPriority: 2,
      createdAt: l.createdAt, updatedAt: l.updatedAt,
    })
    await ImageAsset.updateMany({ _id: { $in: images.map(i => i.assetId).filter(Boolean) } }, { $set: { status: 'attached', listingId: listing._id } })
    for (const r of l.revisions) {
      await ListingRevision.create({ listingId: listing._id, revision: r.revision, kind: r.kind, snapshot: { ...r.snapshot, images: r.revision === l.revision ? images : [] }, changedFields: r.changedFields, sellerNote: r.sellerNote, previousStatus: r.previousStatus ?? null, outcome: r.outcome ? { at: r.outcome.at, status: r.outcome.status, action: r.outcome.action, classification: r.outcome.classification, confidence: r.outcome.confidence, reason: r.outcome.reason } : undefined })
    }
    for (const f of l.feedback) {
      await ModeratorFeedback.create({ listingId: listing._id, sellerId: owner._id, revision: f.revision, moderatorId: null, source: f.from, type: f.type, message: f.message, category: f.category || null, addressed: f.revision < l.revision, addressedInRevision: f.revision < l.revision ? l.revision : null, createdAt: f.at })
    }
    imported += 1
  }
  const labelsFile = resolve(dir, 'labelled.jsonl')
  if (existsSync(labelsFile) && !(await LabelledExample.exists({ labelSource: 'imported' }))) {
    const rows = readFileSync(labelsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    for (const r of rows) {
      const listing = await Listing.findOne({ clientRequestId: `import-${r.listing_id}`.slice(0, 80) })
      if (listing) await LabelledExample.create({ listingId: listing._id, revision: r.revision, listing: r.listing, label: r.label, adminDecision: r.admin_decision === 'request_info' ? 'request_changes' : r.admin_decision, reviewerNote: r.reviewer_note, override: r.override, labelSource: 'imported' })
    }
  }
  console.log(`Imported ${imported} listings from ${dir}. The old audit.jsonl stays in place as a historical record.`)
}
