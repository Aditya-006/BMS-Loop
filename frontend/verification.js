// Shared constants and helpers for the moderation UI. Classification happens
// on the server (server/pipeline/); nothing here decides anything. This is
// separate from suggestCategory() in data.js, which only helps a seller pick a
// category.

export const CLASSIFICATIONS = {
  Allowed: { key: 'allowed', short: 'Allowed', decision: 'approve' },
  'Requires further verification': { key: 'verify', short: 'Needs verification', decision: 'request_changes' },
  'Not allowed': { key: 'blocked', short: 'Not allowed', decision: 'reject' },
}

export const DECISIONS = {
  approve: { status: 'Approved', label: 'Approve', past: 'approved and published', matches: 'Allowed' },
  request_changes: { status: 'Changes Requested', label: 'Request changes', past: 'sent back with requested changes', matches: 'Requires further verification' },
  reject: { status: 'Rejected', label: 'Reject', past: 'rejected', matches: 'Not allowed' },
}

export const SYSTEM_ACTIONS = {
  auto_approve: 'Approved and published automatically',
  auto_reject: 'Rejected automatically',
  manual_review: 'Sent for manual review',
}

export const IMAGE_ASSESSMENT = {
  MATCH: { key: 'allowed', label: 'Photo matches' },
  MISMATCH: { key: 'blocked', label: 'Photo mismatch' },
  UNCERTAIN: { key: 'verify', label: 'Photo uncertain' },
}

// Downscale a chosen photo in the browser before upload (smaller uploads,
// stripped camera metadata). The server re-checks size and type with
// Cloudinary after the upload.
export function prepareImage(file, maxSide = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { reject(new Error('Choose a JPEG, PNG or WebP image.')); return }
    if (file.size > 20 * 1024 * 1024) { reject(new Error('That image is larger than 20 MB.')); return }
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.width * scale)
      canvas.height = Math.round(img.height * scale)
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(url)
      canvas.toBlob(blob => {
        if (!blob) { reject(new Error('That file could not be read as an image.')); return }
        if (blob.size > 5 * 1024 * 1024) { reject(new Error('Each photo must be 5 MB or smaller.')); return }
        resolve(new File([blob], 'photo.jpg', { type: 'image/jpeg' }))
      }, 'image/jpeg', quality)
    }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file could not be read as an image.')) }
    img.src = url
  })
}
