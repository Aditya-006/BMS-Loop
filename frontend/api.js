// Client for the BMS Loop API. All data lives in MongoDB behind the API; the
// browser holds no database credentials and decides nothing about permissions.
// Every request carries the Clerk session token, which the server verifies.

import { initialProducts } from './data'

const API_BASE = (import.meta.env?.VITE_API_URL || '').replace(/\/$/, '')
let tokenProvider = async () => null
export const setTokenProvider = fn => { tokenProvider = fn }

export class ApiError extends Error {
  constructor(message, status, fields) {
    super(message)
    this.status = status
    this.fields = fields || {}
  }
}

async function request(method, path, body, { timeoutMs = 120000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const token = await tokenProvider()
    const response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const isJson = (response.headers.get('content-type') || '').startsWith('application/json')
    const data = isJson ? await response.json() : null
    if (!response.ok || !data) {
      const fallback = response.status === 503 ? 'The database is temporarily unavailable. Please try again shortly.' : response.status >= 500 || !isJson ? 'The BMS Loop server is not reachable.' : `Request failed (${response.status}).`
      throw new ApiError(data?.error || fallback, response.status, data?.fields)
    }
    return data
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error.name === 'AbortError') throw new ApiError('The server took too long to respond.', 0)
    throw new ApiError('The BMS Loop server is not reachable.', 0)
  } finally {
    clearTimeout(timer)
  }
}

// ---- display helpers --------------------------------------------------------
// Card placeholder for listings without a photo. Never sent for analysis.
export function placeholderImage(category) {
  return (initialProducts.find(p => p.category === category) || initialProducts[0]).image
}
export function timeAgo(iso) {
  if (!iso) return 'recently'
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.round(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}
export const formatWhen = iso => {
  try { return new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) } catch { return iso }
}
export function toProduct(listing) {
  const images = listing.images || []
  return { ...listing, images, hasPhoto: images.length > 0, image: images[0] || placeholderImage(listing.category), imageAlt: listing.title, posted: timeAgo(listing.publishedAt || listing.createdAt), verified: true }
}
export const newRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, '')

// ---- account ----------------------------------------------------------------
export const fetchMe = () => request('GET', '/api/me', null, { timeoutMs: 15000 }).then(r => r.user)
export const updateMe = fields => request('PATCH', '/api/me', fields).then(r => r.user)
export const fetchSaved = () => request('GET', '/api/me/saved').then(r => r.listings.map(toProduct))
export const setSaved = (listingId, saved) => request(saved ? 'PUT' : 'DELETE', `/api/me/saved/${encodeURIComponent(listingId)}`).then(r => r.user)

// ---- listings ---------------------------------------------------------------
export function fetchMarket(query = {}, cursor = null) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...query, cursor })) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
  return request('GET', `/api/listings?${qs}`).then(r => ({ ...r, listings: r.listings.map(toProduct) }))
}
export const fetchListing = id => request('GET', `/api/listings/${encodeURIComponent(id)}`).then(r => toProduct(r.listing))
export const fetchMyListings = () => request('GET', '/api/my/listings?limit=100').then(r => r.listings.map(toProduct))
export const createListing = fields => request('POST', '/api/listings', fields).then(r => toProduct(r.listing))
export const updateListing = (id, fields) => request('PUT', `/api/listings/${encodeURIComponent(id)}`, fields).then(r => toProduct(r.listing))
export const resubmitListing = (id, note, expectedRevision) => request('POST', `/api/listings/${encodeURIComponent(id)}/resubmit`, { note, expectedRevision }).then(r => toProduct(r.listing))

// ---- photos (direct to Cloudinary with a server-issued signature) -----------
export async function uploadPhoto(file, purpose = 'listing') {
  const { uploadUrl, fields } = await request('POST', '/api/uploads/sign', { purpose, contentType: file.type, bytes: file.size })
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v))
  form.append('file', file)
  const response = await fetch(uploadUrl, { method: 'POST', body: form })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new ApiError(data?.error?.message ? `Upload failed: ${data.error.message}` : 'Upload failed. Try again.', response.status)
  }
  return request('POST', '/api/uploads/confirm', { publicId: fields.public_id }).then(r => r.image)
}
export const importPhoto = (url, purpose = 'listing') => request('POST', '/api/uploads/import', { url, purpose }).then(r => r.image)
export const deletePhoto = assetId => request('DELETE', `/api/uploads/${encodeURIComponent(assetId)}`)

// ---- transactions -----------------------------------------------------------
export const fetchTransactions = () => request('GET', '/api/transactions').then(r => r.transactions)
export const createOffer = (listingId, amount, message, idempotencyKey) => request('POST', '/api/transactions', { listingId, amount, message, idempotencyKey }).then(r => r.transaction)
export const updateOffer = (id, amount, message) => request('PATCH', `/api/transactions/${encodeURIComponent(id)}`, { amount, message }).then(r => r.transaction)
export const cancelOffer = id => request('POST', `/api/transactions/${encodeURIComponent(id)}/cancel`, {}).then(r => r.transaction)
export const completeHandover = (id, handoverCode) => request('POST', `/api/transactions/${encodeURIComponent(id)}/complete`, { handoverCode }).then(r => r.transaction)

// ---- notifications ----------------------------------------------------------
export const fetchNotifications = () => request('GET', '/api/notifications', null, { timeoutMs: 15000 })
export const markNotificationsRead = ids => request('POST', '/api/notifications/read', ids ? { ids } : {})

// ---- moderation -------------------------------------------------------------
export function fetchAdminListings(tab, cursor = null) {
  const qs = new URLSearchParams({ tab, ...(cursor ? { cursor } : {}) })
  return request('GET', `/api/admin/listings?${qs}`).then(r => ({ ...r, listings: r.listings.map(toProduct) }))
}
export const decideListing = (id, decision, note, category, expectedRevision, idempotencyKey) => request('POST', `/api/admin/listings/${encodeURIComponent(id)}/decision`, { decision, note, category, expectedRevision, idempotencyKey }).then(r => toProduct(r.listing))
export const reverifyListing = id => request('POST', `/api/admin/listings/${encodeURIComponent(id)}/reverify`, {}).then(r => toProduct(r.listing))
export const fetchAudit = listingId => request('GET', `/api/admin/audit?listingId=${encodeURIComponent(listingId)}`)
export const fetchHealth = () => request('GET', '/api/health', null, { timeoutMs: 8000 })
