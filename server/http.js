// HTTP helpers shared by the local dev server and the Vercel function.

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message)
    this.status = status
    if (details) this.details = details
  }
}

export const MAX_BODY_BYTES = 256 * 1024 // JSON only; photos go straight to Cloudinary

// Reads a JSON body. Works with plain Node requests and with Vercel's request
// object, which may already have parsed the body.
export async function readJson(req, { raw = false } = {}) {
  const type = String(req.headers['content-type'] || '')
  if (!raw && !type.startsWith('application/json')) throw new HttpError(415, 'Send JSON.')
  let text
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) {
    text = String(req.rawBody)
  } else {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large.')
      chunks.push(chunk)
    }
    text = Buffer.concat(chunks).toString('utf8')
  }
  if (raw) return text
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'Request is too large.')
  try {
    const parsed = JSON.parse(text || '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw new HttpError(400, 'Body must be a JSON object.')
  }
}

// ---- input validation --------------------------------------------------------
// Every value that reaches the database passes through one of these, so no
// request can smuggle a query operator ({ "$ne": null }) into a filter.
export const OBJECT_ID_RE = /^[a-f0-9]{24}$/

export function id(value, name = 'id') {
  const v = String(value ?? '')
  if (!OBJECT_ID_RE.test(v)) throw new HttpError(400, `Invalid ${name}.`)
  return v
}
export function optionalId(value, name) {
  return value === undefined || value === null || value === '' ? null : id(value, name)
}
export function str(value, { name = 'value', min = 0, max = 1000, optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return ''
    throw new HttpError(422, `${name} is required.`)
  }
  if (typeof value !== 'string' && typeof value !== 'number') throw new HttpError(422, `${name} must be text.`)
  const v = String(value).trim()
  if (v.length < min || v.length > max) throw new HttpError(422, `${name} must be ${min} to ${max} characters.`)
  return v
}
export function oneOf(value, allowed, name = 'value') {
  if (!allowed.includes(value)) throw new HttpError(422, `${name} must be one of: ${allowed.join(', ')}.`)
  return value
}
export function int(value, { name = 'value', min = 0, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(422, `${name} must be a whole number between ${min} and ${max}.`)
  return n
}
export function idempotencyKey(value) {
  if (value === undefined || value === null || value === '') return null
  const v = String(value)
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(v)) throw new HttpError(400, 'Invalid idempotency key.')
  return v
}
export function cursor(value) {
  if (!value) return null
  const v = String(value)
  if (v.length > 300 || !/^[A-Za-z0-9_-]+$/.test(v)) throw new HttpError(400, 'Invalid cursor.')
  return v
}
