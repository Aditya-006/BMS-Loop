// Product and profile photos on Cloudinary. MongoDB stores only references
// (public ID, secure URL, size, owner, listing) in the imageassets collection.
//
// Upload flow (browser never sees the API secret):
//   1. POST /api/uploads/sign     -> server signs { public_id, allowed_formats, timestamp }
//   2. browser uploads the file directly to Cloudinary with that signature
//   3. POST /api/uploads/confirm  -> server reads the real size/format from
//      Cloudinary's Admin API, rejects (and deletes) anything invalid, and
//      records a "pending" asset owned by the user
//   4. creating or editing a listing attaches the asset; removing it detaches it
// A daily cleanup deletes abandoned pending uploads and detached photos after
// a retention period.

import { randomUUID } from 'node:crypto'
import { HttpError, id as validId, str, oneOf } from '../http.js'
import { DuplicateError } from '../db/repoShared.js'

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const FORMATS = ['jpg', 'jpeg', 'png', 'webp']
const CONTENT_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

export function createUploadService({ repo, cloudinary, env = {}, limit }) {
  const folder = `bmsloop/${(env.CLOUDINARY_FOLDER || env.VERCEL_ENV || 'dev').replace(/[^a-z0-9_-]/gi, '')}`
  const prefixFor = (user, purpose) => `${folder}/${purpose}s/${user.id}/`
  const retentionDays = Number(env.IMAGE_RETENTION_DAYS) || 30

  function sign(user, input = {}) {
    const purpose = oneOf(input.purpose || 'listing', ['listing', 'avatar'], 'purpose')
    oneOf(input.contentType, Object.keys(CONTENT_TYPES), 'File type (JPEG, PNG or WebP)')
    const bytes = Number(input.bytes)
    if (!Number.isFinite(bytes) || bytes < 1 || bytes > MAX_IMAGE_BYTES) throw new HttpError(422, 'Each photo must be 5 MB or smaller.')
    return limit(`upload:${user.id}`, 40, 600).then(() => {
      const params = cloudinary.signParams({ public_id: `${prefixFor(user, purpose)}${randomUUID()}`, allowed_formats: 'jpg,png,webp' })
      return { uploadUrl: params.upload_url, fields: { api_key: params.api_key, timestamp: params.timestamp, signature: params.signature, public_id: params.public_id, allowed_formats: params.allowed_formats } }
    })
  }

  async function record(user, purpose, resource) {
    const format = String(resource.format || '').toLowerCase()
    const bytes = Number(resource.bytes)
    if (!FORMATS.includes(format) || !(bytes > 0) || bytes > MAX_IMAGE_BYTES) {
      await cloudinary.deleteResources([resource.public_id]).catch(() => {})
      throw new HttpError(422, !FORMATS.includes(format) ? 'Photos must be JPEG, PNG or WebP images.' : 'Each photo must be 5 MB or smaller.')
    }
    try {
      return await repo.assets.create({
        publicId: resource.public_id, url: resource.secure_url, ownerId: user.id, listingId: null, purpose,
        format, bytes, width: resource.width ?? null, height: resource.height ?? null, status: 'pending',
      })
    } catch (error) {
      if (error instanceof DuplicateError) {
        const existing = await repo.assets.findByPublicId(resource.public_id)
        if (existing?.ownerId === user.id) return existing // confirm called twice
      }
      throw error
    }
  }
  const view = a => ({ assetId: a.id, url: a.url, width: a.width ?? null, height: a.height ?? null, bytes: a.bytes, status: a.status })

  async function confirm(user, input = {}) {
    await limit(`upload:${user.id}`, 40, 600)
    const publicId = str(input.publicId, { name: 'publicId', min: 10, max: 255 })
    const purpose = ['listing', 'avatar'].find(p => publicId.startsWith(prefixFor(user, p)))
    // The signed public_id embeds the user's ID, so nobody can claim another user's upload.
    if (!purpose || !/^[A-Za-z0-9/_-]+$/.test(publicId)) throw new HttpError(403, 'That upload does not belong to you.')
    const resource = await cloudinary.getResource(publicId)
    if (!resource) throw new HttpError(404, 'Upload not found. Try uploading the photo again.')
    return view(await record(user, purpose, resource))
  }

  async function importFromUrl(user, input = {}) {
    await limit(`upload:${user.id}`, 40, 600)
    const raw = str(input.url, { name: 'Image link', min: 10, max: 2000 })
    let url
    try { url = new URL(raw) } catch { throw new HttpError(422, 'Paste a direct https:// image link.') }
    if (url.protocol !== 'https:') throw new HttpError(422, 'Paste a direct https:// image link.')
    const purpose = oneOf(input.purpose || 'listing', ['listing', 'avatar'], 'purpose')
    // Cloudinary fetches the remote image, so this server never requests arbitrary URLs.
    const resource = await cloudinary.uploadFromUrl(url.href, { public_id: `${prefixFor(user, purpose)}${randomUUID()}`, allowed_formats: 'jpg,png,webp' })
    return view(await record(user, purpose, resource))
  }

  async function remove(user, assetId) {
    const asset = await repo.assets.findById(validId(assetId, 'photo'))
    if (!asset || asset.ownerId !== user.id) throw new HttpError(404, 'Photo not found.') // never reveal or delete others' photos
    if (asset.status === 'attached') throw new HttpError(409, 'This photo is on a listing. Remove it by editing the listing.')
    if (asset.status === 'deleted') return { deleted: true }
    await cloudinary.deleteResources([asset.publicId])
    await repo.assets.setStatus([asset.id], ['pending', 'detached'], { status: 'deleted', deletedAt: new Date().toISOString() })
    return { deleted: true }
  }

  // Idempotent: safe if Vercel runs it twice or skips a day.
  async function cleanup() {
    const pendingBefore = new Date(Date.now() - 24 * 3600000).toISOString()
    const detachedBefore = new Date(Date.now() - retentionDays * 86400000).toISOString()
    let deleted = 0
    for (let round = 0; round < 10; round += 1) {
      const batch = await repo.assets.findForCleanup({ pendingBefore, detachedBefore, limit: 100 })
      if (!batch.length) break
      await cloudinary.deleteResources(batch.map(a => a.publicId))
      deleted += await repo.assets.setStatus(batch.map(a => a.id), ['pending', 'detached'], { status: 'deleted', deletedAt: new Date().toISOString() })
    }
    return { deleted, pendingBefore, detachedBefore }
  }

  return { sign, confirm, importFromUrl, remove, cleanup, MAX_IMAGE_BYTES }
}
