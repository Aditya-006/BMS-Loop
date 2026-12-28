// Cloudinary integration without the SDK.
//
//   signParams()        server-side signature for a direct browser upload
//   getResource()       Admin API: trusted metadata (bytes, format) after upload
//   uploadFromUrl()     server-side signed upload of a remote https image
//   deleteResources()   Admin API bulk delete
//
// Signature: sort params alphabetically, join as k=v with &, append the API
// secret, SHA-1 hex. file, cloud_name, resource_type and api_key are excluded.
// Docs: https://cloudinary.com/documentation/authentication_signatures

import { createHash } from 'node:crypto'
import { HttpError } from '../http.js'

export function signatureFor(params, apiSecret) {
  const toSign = Object.keys(params)
    .filter(k => !['file', 'cloud_name', 'resource_type', 'api_key'].includes(k) && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map(k => `${k}=${Array.isArray(params[k]) ? params[k].join(',') : params[k]}`)
    .join('&')
  return createHash('sha1').update(toSign + apiSecret).digest('hex')
}

// The image model works best with photos at most 1568 px on the long side; larger
// originals only add cost and latency. Cloudinary resizes on delivery, so the
// model gets a resized copy while the stored original is untouched.
export function modelImageUrl(url) {
  try {
    const u = new URL(url)
    if (u.hostname !== 'res.cloudinary.com' || !u.pathname.includes('/image/upload/')) return url
    if (/\/image\/upload\/c_limit,w_1568/.test(u.pathname)) return url
    u.pathname = u.pathname.replace('/image/upload/', '/image/upload/c_limit,w_1568,h_1568,q_auto:good,f_jpg/')
    return u.href
  } catch { return url }
}

export function createCloudinary(env = process.env) {
  const cloudName = env.CLOUDINARY_CLOUD_NAME
  const apiKey = env.CLOUDINARY_API_KEY
  const apiSecret = env.CLOUDINARY_API_SECRET
  const apiBase = (env.CLOUDINARY_API_URL || 'https://api.cloudinary.com').replace(/\/$/, '')
  const configured = Boolean(cloudName && apiKey && apiSecret)
  const basicAuth = () => `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`
  const need = () => { if (!configured) throw new HttpError(503, 'Image storage is not configured on the server.') }
  // Network failures and timeouts become a clean 503 instead of a 500.
  const call = (url, init = {}, ms = 15000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
    .catch(() => { throw new HttpError(503, 'Image storage could not be reached. Try again shortly.') })

  function signParams(params) {
    need()
    const timestamp = Math.floor(Date.now() / 1000)
    const signed = { ...params, timestamp }
    return { ...signed, api_key: apiKey, signature: signatureFor(signed, apiSecret), upload_url: `${apiBase}/v1_1/${cloudName}/image/upload`, cloud_name: cloudName }
  }

  async function getResource(publicId) {
    need()
    const response = await call(`${apiBase}/v1_1/${cloudName}/resources/image/upload/${publicId.split('/').map(encodeURIComponent).join('/')}`, { headers: { authorization: basicAuth() } })
    if (response.status === 404) return null
    if (!response.ok) throw new HttpError(502, 'Could not check the uploaded image.')
    return response.json()
  }

  async function uploadFromUrl(url, params) {
    need()
    const signed = { ...params, timestamp: Math.floor(Date.now() / 1000) }
    const form = new URLSearchParams({ ...Object.fromEntries(Object.entries(signed).map(([k, v]) => [k, String(v)])), file: url, api_key: apiKey, signature: signatureFor(signed, apiSecret) })
    const response = await call(`${apiBase}/v1_1/${cloudName}/image/upload`, { method: 'POST', body: form }, 30000)
    const data = await response.json().catch(() => ({}))
    if (!response.ok) throw new HttpError(422, data?.error?.message ? `Could not import that image: ${data.error.message}` : 'Could not import that image link.')
    return data
  }

  async function deleteResources(publicIds) {
    need()
    if (!publicIds.length) return { deleted: {} }
    const qs = publicIds.map(id => `public_ids[]=${encodeURIComponent(id)}`).join('&')
    const response = await call(`${apiBase}/v1_1/${cloudName}/resources/image/upload?${qs}`, { method: 'DELETE', headers: { authorization: basicAuth() } })
    if (!response.ok) throw new HttpError(502, 'Could not delete images from storage.')
    return response.json()
  }

  return { configured, cloudName, signParams, getResource, uploadFromUrl, deleteResources }
}
