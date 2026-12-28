// Stage 2b - completeness and text-level consistency. These checks only ever
// produce review/info signals: an incomplete or inaccurate description is not a
// prohibited product.

import { termRegex, findSpans, tokenize } from './textUtils.js'

const anyTerm = (terms, text) => terms.find(term => findSpans(text, termRegex(term)).length > 0)

export function checkCompleteness(config, text, listing, scope) {
  const t = config.thresholds
  const signals = []
  const missing = []
  const review = (code, message, extra = {}) => signals.push({ source: 'completeness', severity: 'review', code, message, ...extra })

  // Images
  const usable = listing.images.filter(img => img.kind === 'url' || img.kind === 'upload')
  if (!usable.length) {
    missing.push('At least one clear photo of the actual item')
    review('missing_image', listing.images.some(img => img.kind === 'invalid') ? 'The image reference is not a valid image URL or upload.' : 'No product photo was provided.')
  }

  // Title
  const titleTokens = tokenize(text.title).filter(token => /[a-z]/.test(token))
  const vague = config.conditionSignals.vagueTitles.includes(text.title.replace(/[^a-z ]/g, '').trim())
  if (vague || titleTokens.length === 0 || (titleTokens.length < 2 && !scope.productType)) {
    missing.push('A specific title naming the item')
    review('vague_title', 'The title does not say clearly what the item is.')
  }

  // Description
  const words = tokenize(text.description)
  if (text.description.length < t.minDescriptionChars || words.length < t.minDescriptionWords) {
    missing.push('A fuller description (what it is, age, wear, what is included)')
    review('description_too_short', `The description is very short (${words.length} words), so the listing cannot be assessed reliably.`)
  }

  // Condition
  if (!listing.condition) {
    missing.push('Item condition')
    review('condition_missing', 'No condition was selected.')
  } else {
    const negated = config.conditionSignals.negatedDamagePhrases.some(phrase => text.full.includes(phrase))
    const damage = anyTerm(config.conditionSignals.damageTerms, text.full)
    if (damage && !negated && /like new|new|excellent/i.test(listing.condition)) {
      review('condition_mismatch', `Condition is given as "${listing.condition}" but the text mentions "${damage}".`, { consistency: true })
    } else if (damage && !negated) {
      signals.push({ source: 'completeness', severity: 'info', code: 'damage_disclosed', message: `Seller discloses a defect ("${damage}").` })
    }
  }

  // Specifications for major electronics
  const type = scope.productType
  if (type?.requiresSpecs) {
    const hasBrand = config.specSignals.brands.some(brand => findSpans(text.full, termRegex(brand)).length > 0)
    const hasModelNumber = /\b[a-z]{1,10}[\s-]?\d{2,5}[a-z]{0,3}\b/.test(text.full)
    const hasSpec = config.specSignals.specPatterns.some(pattern => new RegExp(pattern, 'i').test(text.full))
    if (!hasBrand && !hasModelNumber) missing.push('Brand and exact model')
    if (!hasSpec) missing.push('Key specifications (for example RAM, storage, processor, screen size)')
    if ((!hasBrand && !hasModelNumber) || !hasSpec) {
      review('missing_specifications', `Important details for a ${type.id} are missing, so the product cannot be identified precisely.`)
    }
  }

  // Title vs description: different brands named in each.
  if (type?.group?.startsWith('electronics')) {
    const brandsIn = value => config.specSignals.brands.filter(brand => findSpans(value, termRegex(brand)).length > 0)
    const families = [['apple', 'iphone', 'ipad', 'macbook'], ['samsung', 'galaxy'], ['xiaomi', 'redmi', 'mi', 'poco'], ['lenovo', 'thinkpad', 'ideapad'], ['dell', 'inspiron', 'alienware'], ['hp', 'pavilion'], ['asus', 'vivobook', 'zenbook'], ['google', 'pixel'], ['motorola', 'moto'], ['microsoft', 'surface'], ['amazon', 'kindle']]
    const family = brand => (families.find(group => group.includes(brand)) || [brand])[0]
    const inTitle = new Set(brandsIn(text.title).map(family))
    const inDescription = new Set(brandsIn(text.description).map(family))
    if (inTitle.size && inDescription.size && ![...inTitle].some(brand => inDescription.has(brand))) {
      review('title_description_mismatch', `The title names ${[...inTitle].join(', ')} but the description names ${[...inDescription].join(', ')}.`, { consistency: true })
    }
  }

  return { signals, missing }
}
