// Listing service on MongoDB: the single place where listings are created,
// edited, moderated and change status. The browser cannot set a status; every
// change comes from the moderation pipeline, a moderator, or a transaction
// step, and each is written to the audit log.
//
// Concurrency and duplicates:
//   * create is idempotent per (seller, clientRequestId)
//   * edits, resubmissions and moderator decisions are conditional updates on
//     the listing's revision and status, so a double click or two moderators
//     acting at once cannot both succeed
//   * an automated check takes a lease on the revision it analyses; a result
//     for a superseded revision is discarded
//   * related writes (listing + revision + feedback + audit + notifications)
//     happen in one MongoDB transaction

import { modelImageUrl } from '../integrations/cloudinary.js'
import { randomUUID } from 'node:crypto'
import { HttpError, id as validId, str, oneOf, int } from '../http.js'
import { resolveAutoAction } from '../pipeline/automation.js'
import { DuplicateError } from '../db/repoShared.js'
import { listingCategories, conditions, handoverLocations, MAX_LISTING_IMAGES } from '../../frontend/data.js'

export const STATUS = {
  PENDING: 'Pending Review', APPROVED: 'Approved', REJECTED: 'Rejected',
  CHANGES: 'Changes Requested', AGREEMENT: 'Under Agreement', SOLD: 'Sold',
}
export const PUBLIC_STATUSES = [STATUS.APPROVED, STATUS.AGREEMENT, STATUS.SOLD]
const EDITABLE = [STATUS.PENDING, STATUS.APPROVED, STATUS.REJECTED, STATUS.CHANGES]
const RESUBMITTABLE = [STATUS.CHANGES, STATUS.REJECTED]
const DECIDABLE = [STATUS.PENDING, STATUS.APPROVED, STATUS.REJECTED, STATUS.CHANGES]
const DECISIONS = {
  approve: { status: STATUS.APPROVED, label: 'Allowed' },
  request_changes: { status: STATUS.CHANGES, label: 'Requires further verification' },
  reject: { status: STATUS.REJECTED, label: 'Not allowed' },
}
const PRIORITY = { 'Not allowed': 0, 'Requires further verification': 1, Allowed: 3 }
const FIELDS = ['title', 'description', 'category', 'price', 'originalPrice', 'condition', 'location', 'images']
const ANALYSIS_TIMEOUT_MS = 3 * 60 * 1000
const MAX_SEARCH = 60

const nowIso = () => new Date().toISOString()
const analysingCutoff = () => new Date(Date.now() - ANALYSIS_TIMEOUT_MS).toISOString()
const isAnalysing = l => l.moderation?.state === 'analysing' && Date.now() - new Date(l.moderation.startedAt).getTime() < ANALYSIS_TIMEOUT_MS
const sameValue = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const fieldsOf = l => Object.fromEntries(FIELDS.map(f => [f, l[f] ?? null]))
const isAdmin = user => user?.role === 'admin'

export function createListingService({ repo, pipeline, config, env = {}, limit }) {
  const notify = (tx, docs) => tx.notifications.createMany(docs.filter(Boolean))
  const audit = (tx, type, actor, listing, data = {}, revision = listing?.revision ?? null) => tx.audit.create({
    type, listingId: listing?.id ?? null, actorId: actor?.id ?? null,
    actorType: actor ? (actor.role === 'admin' && type === 'admin_decision' ? 'moderator' : 'user') : 'system',
    revision, data,
  })

  // ---- validation -----------------------------------------------------------
  // Returns clean fields. Photos are Cloudinary assets the seller uploaded
  // through the signed upload flow (or ones already on this listing).
  async function validate(user, input = {}, existing = null) {
    const errors = {}
    const value = {}
    const take = (field, fn) => { try { value[field] = fn() } catch (e) { errors[field] = e.message } }
    take('title', () => { const v = str(input.title, { name: 'Title', min: 4, max: 80 }); return v })
    take('description', () => str(input.description, { name: 'Description', min: 12, max: 500 }))
    take('category', () => oneOf(input.category, listingCategories, 'Category'))
    take('condition', () => oneOf(input.condition, conditions, 'Condition'))
    take('location', () => oneOf(input.location ?? existing?.location ?? handoverLocations[0], handoverLocations, 'Handover spot'))
    take('price', () => {
      const n = Number(input.price)
      if (!Number.isFinite(n) || n < 1 || n > 1000000) throw new Error('Enter a price between ₹1 and ₹10,00,000.')
      return Math.round(n * 100) / 100
    })
    take('originalPrice', () => {
      const raw = input.originalPrice
      if (raw === null || raw === undefined || raw === '' || Number(raw) === 0) return null
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 0 || n > 1000000) throw new Error('Original price must be between ₹0 and ₹10,00,000.')
      return Math.round(n * 100) / 100
    })
    const assetIds = Array.isArray(input.images) ? input.images : []
    if (assetIds.length > MAX_LISTING_IMAGES) errors.images = `Add at most ${MAX_LISTING_IMAGES} photos.`
    let ids = []
    try { ids = [...new Set(assetIds.slice(0, MAX_LISTING_IMAGES).map(v => validId(typeof v === 'object' && v ? v.assetId : v, 'photo')))] } catch { errors.images = 'One of the photos is invalid.' }
    if (Object.keys(errors).length) throw new HttpError(422, Object.values(errors)[0], { fields: errors })

    const assets = ids.length ? await repo.assets.findByIds(ids) : []
    const byId = new Map(assets.map(a => [a.id, a]))
    value.images = ids.map(assetId => {
      const a = byId.get(assetId)
      const usable = a && a.ownerId === user.id && a.purpose === 'listing' && (a.status === 'pending' || (existing && a.listingId === existing.id && ['attached', 'detached'].includes(a.status)))
      if (!usable) throw new HttpError(422, 'One of the photos is not available. Upload it again.', { fields: { images: 'Photo not available.' } })
      return { assetId: a.id, publicId: a.publicId, url: a.url, width: a.width ?? null, height: a.height ?? null }
    })
    return value
  }

  const changedFields = (before, after) => FIELDS.filter(f => (f === 'images'
    ? !sameValue((before.images || []).map(i => i.assetId || i.url), (after.images || []).map(i => i.assetId || i.url))
    : !sameValue(before[f], after[f])))

  async function syncAssets(tx, listingId, before, after) {
    const beforeIds = (before || []).map(i => i.assetId).filter(Boolean)
    const afterIds = (after || []).map(i => i.assetId).filter(Boolean)
    const at = nowIso()
    await tx.assets.setStatus(afterIds, ['pending', 'detached', 'attached'], { status: 'attached', listingId, attachedAt: at, detachedAt: null })
    await tx.assets.setStatus(beforeIds.filter(x => !afterIds.includes(x)), ['attached'], { status: 'detached', detachedAt: at })
  }

  // ---- automated moderation -------------------------------------------------
  async function moderate(listingId, context) {
    const current = await repo.listings.findById(listingId)
    if (!current) return
    const revision = current.revision
    const leaseId = randomUUID()
    const startedAt = nowIso()
    const leased = await repo.listings.updateWhere(listingId, { revision, notAnalysingSince: analysingCutoff() }, {
      'moderation.state': 'analysing', 'moderation.revision': revision, 'moderation.leaseId': leaseId, 'moderation.startedAt': startedAt, 'moderation.error': null,
    })
    if (!leased) return // another check is already running for this revision

    let prediction = null
    let failure = null
    try {
      const history = await anomalyHistory()
      const input = { id: listingId, ...fieldsOf(leased), images: leased.images.map(i => ({ src: modelImageUrl(i.url), ref: i.url })) }
      prediction = await pipeline.verify(input, { history })
    } catch (error) {
      failure = error
    }

    const revisionDoc = await repo.revisions.get(listingId, revision)
    const statusLocked = context.trigger === 'rerun' && leased.status !== STATUS.PENDING
    const at = nowIso()
    try {
      await repo.transaction(async tx => {
        if (failure || !prediction) {
          // Never auto-approve or auto-reject without a valid classification.
          console.error('[moderation] pipeline failed', failure)
          const updated = await tx.listings.updateWhere(listingId, { leaseId, revision }, {
            'moderation.state': 'failed', 'moderation.finishedAt': at, 'moderation.error': 'The automated check failed.',
            ...(statusLocked ? {} : { status: STATUS.PENDING, isPublished: false }),
            lastSystemAction: { action: 'manual_review', note: 'The automated check failed; held for manual review.', revision, at },
            aiPriority: 2,
          })
          if (!updated) throw new StaleResult()
          if (!statusLocked && revisionDoc && !revisionDoc.outcome) await tx.revisions.setOutcome(listingId, revision, { at, status: STATUS.PENDING, action: 'manual_review', note: 'Automated check failed.' })
          await audit(tx, 'system_action', null, updated, { action: 'manual_review', automated: false, why: 'Pipeline error; held for manual review.' })
          return
        }

        const { listing_snapshot: snapshot, signals, ...result } = prediction
        const auto = resolveAutoAction(prediction, config, {
          hasHumanDecision: current.lastModeratorDecision?.revision === revision || statusLocked,
          previouslyRejected: context.previousStatus === STATUS.REJECTED,
          unchangedResubmission: Boolean(context.unchanged),
          afterChangesRequested: context.previousStatus === STATUS.CHANGES,
        })
        let status = leased.status
        if (auto.action === 'auto_approve') status = STATUS.APPROVED
        else if (auto.action === 'auto_reject') status = STATUS.REJECTED
        else if (!statusLocked) status = STATUS.PENDING
        const iv = result.image_verification || {}

        const stored = await tx.moderation.create({
          listingId, revision, verificationId: result.verification_id, trigger: context.trigger,
          classification: result.classification, confidence: result.confidence, accuracyAssessment: result.accuracy_assessment,
          reason: result.reason, riskFlags: result.risk_flags, missingInformation: result.missing_information,
          textAnalysis: result.text_model?.status === 'ok' ? result.text_model : (result.engine?.components?.listing_text_model || null),
          imageRecognition: {
            performed: Boolean(iv.performed), assessment: iv.image_assessment, detectedObjects: iv.detected_objects || [],
            expectedProduct: iv.expected_product, matchesListing: Boolean(iv.matches_listing), prohibitedItemDetected: Boolean(iv.prohibited_item_detected),
            prohibitedItems: iv.prohibited_items || [], reason: iv.reason, images: iv.images || [], models: iv.models || null,
          },
          productType: result.product_type, signals, engine: result.engine,
          systemAction: { action: auto.action, automated: auto.automated, why: auto.why, statusAfter: status },
          analysedAt: result.analysed_at, durationMs: result.duration_ms,
        })
        const updated = await tx.listings.updateWhere(listingId, { leaseId, revision }, {
          status, isPublished: PUBLIC_STATUSES.includes(status),
          ...(auto.action === 'auto_approve' ? { publishedAt: at } : {}),
          'moderation.state': 'completed', 'moderation.finishedAt': at, 'moderation.resultId': stored.id,
          'moderation.classification': result.classification, 'moderation.confidence': result.confidence,
          'moderation.imageAssessment': iv.image_assessment || null,
          aiPriority: PRIORITY[result.classification] ?? 2,
          productType: typeof result.product_type === 'string' && !result.product_type.startsWith('model:') ? result.product_type : null,
          lastSystemAction: { action: auto.action, note: auto.why, revision, at, classification: result.classification, confidence: result.confidence },
        })
        if (!updated) throw new StaleResult()
        if (auto.action === 'auto_reject') {
          await tx.feedback.create({ listingId, sellerId: current.sellerId, revision, moderatorId: null, source: 'system', type: 'auto_rejected', message: result.reason.slice(0, 1000), category: null, addressed: false })
        }
        if (!statusLocked && revisionDoc) {
          await tx.revisions.setOutcome(listingId, revision, { at, status, action: auto.action, classification: result.classification, confidence: result.confidence, reason: result.reason.slice(0, 2000), riskFlags: result.risk_flags, imageAssessment: iv.image_assessment || null })
        }
        await audit(tx, 'prediction', null, updated, { verificationId: result.verification_id, moderationResultId: stored.id, classification: result.classification, confidence: result.confidence, imageAssessment: iv.image_assessment || null, trigger: context.trigger, engineMode: result.engine?.mode })
        await audit(tx, 'system_action', null, updated, { action: auto.action, automated: auto.automated, why: auto.why, statusAfter: status })
        if (context.trigger !== 'rerun' || status !== leased.status) {
          const message = status === STATUS.APPROVED ? { type: 'listing_approved', title: `“${updated.title}” is live`, message: 'Your listing passed the automated check and is now in the marketplace.' }
            : status === STATUS.REJECTED ? { type: 'listing_rejected', title: `“${updated.title}” was not approved`, message: result.reason.slice(0, 500) }
            : { type: 'listing_in_review', title: `“${updated.title}” is waiting for a moderator`, message: 'The automated check could not approve or reject it, so a moderator will review it.' }
          await notify(tx, [{ userId: current.sellerId, listingId, read: false, ...message }])
        }
      })
    } catch (error) {
      if (error instanceof StaleResult) return // a newer edit superseded this check
      throw error
    }
  }

  async function anomalyHistory() {
    const since = new Date(Date.now() - 90 * 86400000).toISOString()
    const rows = await repo.listings.anomalyHistory({ since, limit: 1000 })
    return rows.map(r => ({ listingId: r.id, at: r.createdAt, title: r.title, price: r.price, productType: r.productType, outcome: PUBLIC_STATUSES.includes(r.status) ? 'approved' : r.status === STATUS.REJECTED ? 'rejected' : 'held' }))
  }

  // ---- seller actions -------------------------------------------------------
  async function create(user, input = {}) {
    await limit(`listing-write:${user.id}`, 20, 600)
    const clientRequestId = input.clientRequestId ? String(input.clientRequestId) : null
    if (clientRequestId && !/^[A-Za-z0-9_-]{8,80}$/.test(clientRequestId)) throw new HttpError(400, 'Invalid request id.')
    if (clientRequestId) {
      const existing = await repo.listings.findByClientRequestId(user.id, clientRequestId)
      if (existing) return existing.id // duplicate submission: return the original
    }
    const value = await validate(user, input, null)
    const sellerNote = str(input.note, { name: 'Note', max: 500, optional: true })
    let listing
    try {
      listing = await repo.transaction(async tx => {
        const created = await tx.listings.create({
          sellerId: user.id, sellerName: user.name, sellerDepartment: user.department || '',
          ...value, status: STATUS.PENDING, isPublished: false, publishedAt: null, revision: 1,
          ...(clientRequestId ? { clientRequestId } : {}),
          moderation: { state: 'pending', revision: 1 }, aiPriority: 2, productType: null, sample: false, rating: null, reviews: 0,
        })
        await tx.revisions.create({ listingId: created.id, revision: 1, kind: 'created', snapshot: value, changedFields: [], sellerNote, previousStatus: null, createdBy: user.id, outcome: null })
        await syncAssets(tx, created.id, [], value.images)
        await audit(tx, 'listing_created', user, created, {})
        return created
      })
    } catch (error) {
      if (error instanceof DuplicateError && clientRequestId) {
        const existing = await repo.listings.findByClientRequestId(user.id, clientRequestId)
        if (existing) return existing.id
      }
      throw error
    }
    await moderate(listing.id, { trigger: 'created', previousStatus: null, unchanged: false })
    return listing.id
  }

  async function mustGet(listingId) {
    const listing = await repo.listings.findById(validId(listingId, 'listing id'))
    if (!listing) throw new HttpError(404, 'Listing not found.')
    return listing
  }
  function assertOwner(listing, user) {
    if (listing.sellerId !== user.id) throw new HttpError(403, 'You can only change your own listings.')
  }
  function expectRevision(listing, input) {
    const expected = int(input.expectedRevision, { name: 'expectedRevision', min: 1, max: 100000 })
    if (expected !== listing.revision) throw new HttpError(409, 'This listing has changed since you opened it (perhaps it was already submitted). Reload and try again.')
    return expected
  }

  async function edit(user, listingId, input = {}) {
    await limit(`listing-write:${user.id}`, 20, 600)
    const listing = await mustGet(listingId)
    assertOwner(listing, user)
    if (!EDITABLE.includes(listing.status)) throw new HttpError(409, `A listing that is ${listing.status.toLowerCase()} cannot be edited.`)
    if (isAnalysing(listing)) throw new HttpError(409, 'This listing is still being checked. Try again in a moment.')
    const expected = expectRevision(listing, input)
    const value = await validate(user, input, listing)
    const changed = changedFields(fieldsOf(listing), value)
    if (!changed.length) throw new HttpError(422, 'Nothing has changed. Edit the listing, or use "Resubmit for review".')
    const sellerNote = str(input.note, { name: 'Note', max: 500, optional: true })
    const next = expected + 1
    const at = nowIso()
    await repo.transaction(async tx => {
      // Unpublished while the new version is checked.
      const updated = await tx.listings.updateWhere(listing.id, { revision: expected, status: EDITABLE, notAnalysingSince: analysingCutoff() }, {
        ...value, revision: next, status: STATUS.PENDING, isPublished: false, sellerName: user.name,
        moderation: { state: 'pending', revision: next }, aiPriority: 2,
      })
      if (!updated) throw new HttpError(409, 'This listing changed while you were editing it. Reload and try again.')
      await tx.revisions.create({ listingId: listing.id, revision: next, kind: 'edited', snapshot: value, changedFields: changed, sellerNote, previousStatus: listing.status, createdBy: user.id, outcome: null })
      await tx.feedback.markAddressed(listing.id, next, at)
      await syncAssets(tx, listing.id, listing.images, value.images)
      await audit(tx, 'listing_edited', user, updated, { changedFields: changed, previousStatus: listing.status })
    })
    await moderate(listing.id, { trigger: 'edited', previousStatus: listing.status, unchanged: false })
    return listing.id
  }

  async function resubmit(user, listingId, input = {}) {
    await limit(`listing-write:${user.id}`, 20, 600)
    const listing = await mustGet(listingId)
    assertOwner(listing, user)
    if (!RESUBMITTABLE.includes(listing.status)) throw new HttpError(409, 'Only listings with requested changes or a rejection can be resubmitted.')
    if (isAnalysing(listing)) throw new HttpError(409, 'This listing is still being checked. Try again in a moment.')
    const expected = expectRevision(listing, input)
    const sellerNote = str(input.note, { name: 'Note', max: 500, optional: true })
    const next = expected + 1
    const at = nowIso()
    await repo.transaction(async tx => {
      const updated = await tx.listings.updateWhere(listing.id, { revision: expected, status: RESUBMITTABLE, notAnalysingSince: analysingCutoff() }, {
        revision: next, status: STATUS.PENDING, isPublished: false, moderation: { state: 'pending', revision: next }, aiPriority: 2,
      })
      if (!updated) throw new HttpError(409, 'This listing changed meanwhile. Reload and try again.')
      await tx.revisions.create({ listingId: listing.id, revision: next, kind: 'resubmitted', snapshot: fieldsOf(listing), changedFields: [], sellerNote, previousStatus: listing.status, createdBy: user.id, outcome: null })
      await tx.feedback.markAddressed(listing.id, next, at)
      await audit(tx, 'listing_resubmitted', user, updated, { previousStatus: listing.status, unchanged: true })
    })
    await moderate(listing.id, { trigger: 'resubmitted', previousStatus: listing.status, unchanged: true })
    return listing.id
  }

  // ---- moderator actions ----------------------------------------------------
  async function decide(admin, listingId, input = {}) {
    if (!isAdmin(admin)) throw new HttpError(403, 'Only moderators can review listings.')
    await limit(`moderate:${admin.id}`, 120, 60)
    const listing = await mustGet(listingId)
    const decision = oneOf(input.decision, Object.keys(DECISIONS), 'decision')
    const key = input.idempotencyKey ? String(input.idempotencyKey) : null
    if (key && !/^[A-Za-z0-9_-]{8,80}$/.test(key)) throw new HttpError(400, 'Invalid idempotency key.')
    if (key && listing.lastModeratorDecision?.idempotencyKey === key) return listing.id // repeated click / retry
    if (listing.sellerId === admin.id) throw new HttpError(403, 'You cannot moderate your own listing.')
    if (!DECIDABLE.includes(listing.status)) throw new HttpError(409, `A listing that is ${listing.status.toLowerCase()} cannot be moderated.`)
    if (isAnalysing(listing)) throw new HttpError(409, 'This listing is still being checked. Wait for the result first.')
    if (input.expectedRevision !== undefined) expectRevision(listing, input)
    if (decision === 'approve' && listing.status === STATUS.APPROVED) throw new HttpError(409, 'This listing is already approved.')
    if (decision === 'reject' && listing.status === STATUS.REJECTED) throw new HttpError(409, 'This listing is already rejected.')

    const target = DECISIONS[decision]
    const result = listing.moderation?.state === 'completed' && listing.moderation.revision === listing.revision && listing.moderation.resultId
      ? await repo.moderation.findById(listing.moderation.resultId) : null
    const override = result ? result.classification !== target.label : false
    const note = str(input.note, { name: 'Note', max: 1000, optional: true })
    if (decision === 'request_changes' && note.length < 10) throw new HttpError(422, 'Write the feedback the seller should see (at least 10 characters).')
    if (decision === 'reject' && note.length < 5) throw new HttpError(422, 'Give the seller a reason for the rejection (at least 5 characters).')
    if (decision === 'approve' && override && note.length < 5) throw new HttpError(422, 'Explain briefly why you are overriding the automated result.')
    const category = decision === 'reject' && input.category ? str(input.category, { name: 'Category', max: 60 }) : null
    const at = nowIso()

    await repo.transaction(async tx => {
      const updated = await tx.listings.updateWhere(listing.id, { revision: listing.revision, status: listing.status, notAnalysingSince: analysingCutoff() }, {
        status: target.status, isPublished: PUBLIC_STATUSES.includes(target.status),
        ...(decision === 'approve' ? { publishedAt: at } : {}),
        lastModeratorDecision: { action: decision, moderatorId: admin.id, moderatorEmail: admin.email, note, override, revision: listing.revision, at, idempotencyKey: key },
      })
      if (!updated) throw new HttpError(409, 'Another moderator or the seller changed this listing just now. Reload to see the latest version.')
      if (decision !== 'approve') {
        await tx.feedback.create({ listingId: listing.id, sellerId: listing.sellerId, revision: listing.revision, moderatorId: admin.id, source: 'moderator', type: decision === 'reject' ? 'rejected' : 'changes_requested', message: note, category, addressed: false })
      }
      await audit(tx, 'admin_decision', admin, updated, { decision, override, note, category, previousStatus: listing.status, modelClassification: result?.classification ?? null, moderatorEmail: admin.email })
      await tx.labels.create({
        listingId: listing.id, revision: listing.revision, listing: fieldsOf(listing), label: target.label, adminDecision: decision,
        violationCategory: category, reviewerNote: note, reviewerId: admin.id,
        imageVerification: result ? { assessment: result.imageRecognition?.assessment, detectedObjects: result.imageRecognition?.detectedObjects, prohibitedItemDetected: result.imageRecognition?.prohibitedItemDetected } : null,
        modelPrediction: result ? { classification: result.classification, confidence: result.confidence, riskFlags: result.riskFlags, engineMode: result.engine?.mode, policyVersion: result.engine?.policy_version } : null,
        override, labelSource: 'administrator',
      })
      const titles = { approve: `“${listing.title}” was approved`, request_changes: `Changes requested for “${listing.title}”`, reject: `“${listing.title}” was rejected` }
      await notify(tx, [{ userId: listing.sellerId, listingId: listing.id, type: `moderator_${decision}`, title: titles[decision], message: decision === 'approve' ? 'A moderator approved your listing. It is now live.' : note, read: false }])
    })
    return listing.id
  }

  async function rerun(admin, listingId) {
    if (!isAdmin(admin)) throw new HttpError(403, 'Only moderators can re-run the analysis.')
    await limit(`rerun:${admin.id}`, 30, 600)
    const listing = await mustGet(listingId)
    if (isAnalysing(listing)) throw new HttpError(409, 'This listing is already being checked.')
    const last = await repo.revisions.get(listing.id, listing.revision)
    await moderate(listing.id, { trigger: 'rerun', previousStatus: last?.previousStatus ?? null, unchanged: last?.kind === 'resubmitted' })
    return listing.id
  }

  // ---- views ----------------------------------------------------------------
  // Buyers never see moderation data or the seller's email; sellers see feedback
  // and their history but not the model's internal flags; moderators see all.
  function publicView(l, viewer) {
    return {
      id: l.id, title: l.title, description: l.description, category: l.category, price: l.price, originalPrice: l.originalPrice ?? null,
      condition: l.condition, location: l.location, images: (l.images || []).map(i => i.url),
      seller: l.sellerName, department: l.sellerDepartment || 'BMSCE community member', rating: l.rating ?? null, reviews: l.reviews || 0,
      status: l.status, createdAt: l.createdAt, publishedAt: l.publishedAt, isMine: Boolean(viewer) && viewer.id === l.sellerId,
    }
  }
  function ownerView(l, viewer, feedback = [], revisions = []) {
    return {
      ...publicView(l, viewer),
      imageRefs: (l.images || []).map(i => ({ assetId: i.assetId, url: i.url })),
      revision: l.revision, updatedAt: l.updatedAt, checking: isAnalysing(l),
      canEdit: EDITABLE.includes(l.status) && !isAnalysing(l) && !l.sample,
      canResubmit: RESUBMITTABLE.includes(l.status) && !isAnalysing(l),
      feedback: feedback.map(f => ({ id: f.id, at: f.createdAt, revision: f.revision, from: f.source, type: f.type, message: f.message, category: f.category, addressed: f.addressed, addressedInRevision: f.addressedInRevision, author: f.source === 'system' ? 'Automated check' : 'BMS Loop moderator' })),
      revisions: revisions.map(r => ({ revision: r.revision, at: r.createdAt, kind: r.kind, changedFields: r.changedFields || [], sellerNote: r.sellerNote || '', outcome: r.outcome?.status ? { at: r.outcome.at, status: r.outcome.status, action: r.outcome.action } : null })),
    }
  }

  async function hydrate(listings, viewer, { admin = false } = {}) {
    if (!listings.length) return []
    const ids = listings.map(l => l.id)
    const [feedback, revisions, results] = await Promise.all([
      repo.feedback.listByListings(ids),
      repo.revisions.listByListings(ids),
      admin ? repo.moderation.findByIds(listings.map(l => l.moderation?.resultId).filter(Boolean)) : [],
    ])
    const people = admin ? await repo.users.findByIds([...new Set([...listings.map(l => l.sellerId), ...feedback.map(f => f.moderatorId).filter(Boolean)])]) : []
    const emailOf = new Map(people.map(p => [p.id, p.email]))
    const resultOf = new Map(results.map(r => [r.id, r]))
    return listings.map(l => {
      const fb = feedback.filter(f => f.listingId === l.id)
      const rv = revisions.filter(r => r.listingId === l.id).sort((a, b) => a.revision - b.revision)
      const view = ownerView(l, viewer, fb, rv)
      if (!admin) return view
      const result = l.moderation?.resultId ? resultOf.get(l.moderation.resultId) : null
      return {
        ...view,
        ownerEmail: emailOf.get(l.sellerId) || null,
        feedback: view.feedback.map((f, i) => ({ ...f, moderator: fb[i].moderatorId ? emailOf.get(fb[i].moderatorId) || null : null })),
        revisions: rv.map(r => ({ ...r, at: r.createdAt })),
        lastSystemAction: l.lastSystemAction || null,
        lastModeratorDecision: l.lastModeratorDecision ? { ...l.lastModeratorDecision, idempotencyKey: undefined } : null,
        verification: {
          state: isAnalysing(l) ? 'analysing' : l.moderation?.state === 'completed' ? 'done' : l.moderation?.state === 'failed' ? 'error' : null,
          revision: l.moderation?.revision ?? null,
          result: result ? resultToClient(result) : null,
        },
      }
    })
  }

  return {
    create, edit, resubmit, decide, rerun, moderate, publicView,
    async getFor(viewer, listingId) {
      const l = await mustGet(listingId)
      if (isAdmin(viewer)) return (await hydrate([l], viewer, { admin: true }))[0]
      if (viewer && l.sellerId === viewer.id) return (await hydrate([l], viewer))[0]
      if (PUBLIC_STATUSES.includes(l.status)) return publicView(l, viewer)
      throw new HttpError(404, 'Listing not found.') // pending/rejected listings are invisible to others
    },
    async publicPage(viewer, query = {}) {
      const filter = { status: STATUS.APPROVED, isPublished: true }
      if (query.category && query.category !== 'All items') filter.category = oneOf(query.category, listingCategories, 'category')
      if (query.condition && query.condition !== 'Any condition') filter.condition = oneOf(query.condition, conditions, 'condition')
      if (query.maxPrice) filter.maxPrice = int(query.maxPrice, { name: 'maxPrice', min: 1, max: 1000000 })
      if (query.q) filter.search = str(query.q, { name: 'Search', max: MAX_SEARCH })
      const sort = { 'price-low': 'price-low', 'price-high': 'price-high' }[query.sort] || 'published'
      const pageSize = int(query.limit, { name: 'limit', min: 1, max: 48, fallback: 24 })
      const [page, total] = await Promise.all([
        repo.listings.page({ filter, sort, cursor: query.cursor || null, limit: pageSize }),
        query.cursor ? null : repo.listings.count(filter),
      ])
      return { listings: page.items.map(l => publicView(l, viewer)), nextCursor: page.nextCursor, total }
    },
    async byIds(viewer, ids) {
      const rows = await repo.listings.findByIds(ids)
      return rows.filter(l => PUBLIC_STATUSES.includes(l.status)).map(l => publicView(l, viewer))
    },
    async mine(user, query = {}) {
      const page = await repo.listings.page({ filter: { sellerId: user.id }, sort: 'created', cursor: query.cursor || null, limit: int(query.limit, { name: 'limit', min: 1, max: 100, fallback: 50 }) })
      return { listings: await hydrate(page.items, user), nextCursor: page.nextCursor }
    },
    async adminPage(admin, query = {}) {
      if (!isAdmin(admin)) throw new HttpError(403, 'Only moderators can view the moderation queue.')
      const tabs = { pending: [STATUS.PENDING], waiting: [STATUS.CHANGES], other: [STATUS.APPROVED, STATUS.REJECTED, STATUS.AGREEMENT, STATUS.SOLD] }
      const tab = oneOf(query.tab || 'pending', Object.keys(tabs), 'tab')
      const page = await repo.listings.page({ filter: { status: tabs[tab] }, sort: tab === 'pending' ? 'queue' : 'updated', cursor: query.cursor || null, limit: int(query.limit, { name: 'limit', min: 1, max: 50, fallback: 20 }) })
      const [listings, counts] = await Promise.all([hydrate(page.items, admin, { admin: true }), repo.listings.countByStatus()])
      return { listings, nextCursor: page.nextCursor, counts }
    },
  }
}

class StaleResult extends Error {}

// Moderation result document -> the shape the moderation dashboard already uses.
export function resultToClient(r) {
  const ir = r.imageRecognition || {}
  return {
    verification_id: r.verificationId, analysed_at: r.analysedAt || r.createdAt, classification: r.classification, confidence: r.confidence,
    accuracy_assessment: r.accuracyAssessment, reason: r.reason, risk_flags: r.riskFlags || [], missing_information: r.missingInformation || [],
    product_type: r.productType, signals: r.signals || [], engine: r.engine || {}, system_action: r.systemAction || null,
    image_verification: {
      performed: ir.performed, image_assessment: ir.assessment, detected_objects: ir.detectedObjects || [], expected_product: ir.expectedProduct,
      matches_listing: ir.matchesListing, prohibited_item_detected: ir.prohibitedItemDetected, prohibited_items: ir.prohibitedItems || [], reason: ir.reason, images: ir.images || [],
    },
  }
}
