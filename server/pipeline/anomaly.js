// Stage 3 - suspicious-listing and anomaly detection.
//
// Everything here is a *review* signal. An unusual price or a repeated listing
// is a reason to ask questions, never proof of fraud, so this stage cannot
// produce a "Not allowed" outcome on its own.

import { termRegex, findSpans, tokenize, jaccard, median } from './textUtils.js'
import { formatINR } from './format.js'

export function detectAnomalies(config, text, listing, scope, history = []) {
  const t = config.thresholds
  const signals = []
  const missing = []
  const review = (code, message, extra = {}) => signals.push({ source: 'anomaly_detection', severity: 'review', code, message, ...extra })
  const { price, originalPrice } = listing
  const type = scope.productType

  if (price === null || price <= 0) {
    missing.push('A valid selling price')
    review('price_missing', 'No valid selling price was provided.')
    return { signals, missing }
  }

  if (originalPrice && originalPrice > 0) {
    if (price > originalPrice * t.priceAboveOriginalRatio) {
      review('price_above_original', `The asking price (${formatINR(price)}) is higher than the stated original price (${formatINR(originalPrice)}) for a used item.`)
    } else if (originalPrice >= t.priceFarBelowOriginalMinOriginalINR && price < originalPrice * t.priceFarBelowOriginalRatio) {
      review('price_far_below_original', `The asking price (${formatINR(price)}) is under ${Math.round(t.priceFarBelowOriginalRatio * 100)}% of the stated original price (${formatINR(originalPrice)}). This can be genuine, but is worth confirming.`)
    }
  }

  // Compare with past approved listings of the same product type when there
  // are enough of them; otherwise fall back to the configured reference range.
  const peers = type ? history.filter(h => h.productType === type.id && h.outcome === 'approved' && h.price > 0 && h.listingId !== listing.id).map(h => Math.log(h.price)) : []
  if (peers.length >= t.historyMinSamples) {
    const med = median(peers)
    const mad = median(peers.map(v => Math.abs(v - med))) * 1.4826 || 0.25
    const z = Math.abs(Math.log(price) - med) / mad
    if (z > t.historyRobustZ) {
      review('price_outlier_vs_history', `The price (${formatINR(price)}) is far from the typical price of ${peers.length} previously approved "${type.id}" listings (median ${formatINR(Math.round(Math.exp(med)))}).`, { basis: 'approved_listing_history' })
    }
  } else if (type?.priceRangeINR) {
    const [low, high] = type.priceRangeINR
    if (price < low * t.priceRangeLowFactor) {
      review('price_unusually_low', `The price (${formatINR(price)}) is well below the configured reference range for "${type.id}" (${formatINR(low)}–${formatINR(high)}).`, { basis: 'configured_reference_range' })
    } else if (price > high * t.priceRangeHighFactor) {
      review('price_unusually_high', `The price (${formatINR(price)}) is well above the configured reference range for "${type.id}" (${formatINR(low)}–${formatINR(high)}).`, { basis: 'configured_reference_range' })
    }
  }

  // Expensive items: ownership and authenticity cannot be established from a
  // listing alone, so a human asks for supporting evidence.
  const highValue = price >= t.highValuePriceINR
  if (highValue) {
    const evidenceTerm = config.specSignals.ownershipEvidenceTerms.find(term => findSpans(text.full, termRegex(term)).length > 0)
    review('high_value_item', `High-value listing (${formatINR(price)}). Ownership and authenticity cannot be established from the listing alone.${evidenceTerm ? ` The seller mentions "${evidenceTerm}", which has not been verified.` : ''}`)
    missing.push('Proof of ownership (bill, invoice, or a photo of the serial/IMEI number)')
  }

  // Multiple identical high-value products.
  if (price >= t.duplicateMinPriceINR) {
    const cutoff = Date.now() - t.duplicateWindowDays * 86400000
    const titleTokens = tokenize(text.title)
    const similar = history.filter(h => h.listingId !== listing.id && h.price >= t.duplicateMinPriceINR && new Date(h.at).getTime() >= cutoff && jaccard(titleTokens, tokenize(h.title)) >= t.duplicateSimilarity)
    const distinct = new Set(similar.map(h => h.listingId))
    if (distinct.size >= t.duplicateMinCount) {
      review('multiple_identical_high_value', `${distinct.size} other recent listings have a near-identical title and a price above ${formatINR(t.duplicateMinPriceINR)}.`)
    }
    const quantity = /\b(\d{1,4})\s*(pcs|pieces|units|nos|sets|qty|quantity)\b/.exec(text.full)
    const bulkTerm = config.conditionSignals.bulkTerms.find(term => findSpans(text.full, termRegex(term)).length > 0)
    if ((quantity && Number(quantity[1]) >= t.bulkQuantityMin) || bulkTerm) {
      review('bulk_high_value_stock', `The listing suggests several units of a higher-value item are for sale (${quantity ? quantity[0] : `"${bulkTerm}"`}), which is unusual for personal resale.`)
    }
  }

  return { signals, missing }
}
