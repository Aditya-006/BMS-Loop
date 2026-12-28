import { createHash } from 'node:crypto'
import { normalizeText, deobfuscate } from './textUtils.js'

// Only these fields ever reach the classifier. Seller name, department, email,
// rating and every other personal attribute are deliberately dropped here so
// the decision is about the product listing, never about who is selling it.
const ALLOWED_FIELDS = ['id', 'title', 'description', 'category', 'price', 'originalPrice', 'condition', 'images']

const toNumberOrNull = value => {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

// Accepts a string (data URL or http(s) URL) or { src, ref } where src is the
// content to analyse and ref is how the listing refers to the image (for
// example /api/images/<sha256>.jpg for a stored upload).
function describeImage(raw) {
  const value = String((raw && typeof raw === 'object' ? raw.src : raw) || '').trim()
  const providedRef = raw && typeof raw === 'object' && raw.ref ? String(raw.ref).slice(0, 300) : null
  if (!value) return providedRef ? { kind: 'invalid', ref: providedRef } : null
  const dataMatch = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(value)
  if (dataMatch) {
    return {
      kind: 'upload',
      mediaType: dataMatch[1],
      base64: dataMatch[2],
      sha256: createHash('sha256').update(dataMatch[2], 'base64').digest('hex'),
      ref: providedRef,
    }
  }
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return { kind: 'url', url: url.href, https: url.protocol === 'https:', sha256: createHash('sha256').update(url.href).digest('hex'), ref: url.href }
    }
  } catch { /* fall through */ }
  return { kind: 'invalid', ref: value.slice(0, 120) }
}

export function normalizeListing(input = {}) {
  const picked = {}
  for (const key of ALLOWED_FIELDS) if (input[key] !== undefined) picked[key] = input[key]

  const title = String(picked.title ?? '').slice(0, 200).trim()
  const description = String(picked.description ?? '').slice(0, 4000).trim()
  const rawImages = Array.isArray(picked.images) ? picked.images : picked.images ? [picked.images] : []
  const images = rawImages.slice(0, 4).map(describeImage).filter(Boolean)

  const listing = {
    id: picked.id ? String(picked.id).slice(0, 80) : null,
    title,
    description,
    category: String(picked.category ?? '').slice(0, 60).trim(),
    price: toNumberOrNull(picked.price),
    originalPrice: toNumberOrNull(picked.originalPrice),
    condition: String(picked.condition ?? '').slice(0, 40).trim(),
    images,
  }

  const titleNorm = normalizeText(title)
  const descriptionNorm = normalizeText(description)
  const fullNorm = `${titleNorm} . ${descriptionNorm}`
  return {
    listing,
    text: { title: titleNorm, description: descriptionNorm, full: fullNorm, deobfuscated: deobfuscate(fullNorm) },
  }
}

// Snapshot that is safe to persist: uploaded image bytes are replaced by their
// hash (the bytes themselves are stored once under server/data/images/).
export function listingSnapshot(listing) {
  return {
    id: listing.id,
    title: listing.title,
    description: listing.description,
    category: listing.category,
    price: listing.price,
    originalPrice: listing.originalPrice,
    condition: listing.condition,
    images: listing.images.map(img => ({ kind: img.kind, ref: img.ref, sha256: img.sha256 ?? null, mediaType: img.mediaType ?? null })),
  }
}
