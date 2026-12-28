// Shared by the MongoDB repository and the in-memory test repository.

export class DuplicateError extends Error {
  constructor(key) {
    super(`Duplicate value for ${key || 'a unique field'}`)
    this.code = 'DUPLICATE'
    this.key = key
  }
}

// Sort orders for listing pages: [[field, direction], ...]; _id breaks ties.
export const LISTING_SORTS = {
  published: [['publishedAt', -1]],
  created: [['createdAt', -1]],
  updated: [['updatedAt', -1]],
  'price-low': [['price', 1]],
  'price-high': [['price', -1]],
  queue: [['aiPriority', 1], ['updatedAt', -1]],
}

export function encodeCursor(values, id) {
  return Buffer.from(JSON.stringify({ v: values, id })).toString('base64url')
}
export function decodeCursor(value) {
  if (!value) return null
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'))
    if (!parsed || !/^[a-f0-9]{24}$/.test(parsed.id) || !Array.isArray(parsed.v)) return null
    return parsed
  } catch {
    return null
  }
}
