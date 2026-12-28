// Decision fusion.
//
// Combines every signal into exactly one of three classifications. The logic is
// deliberately asymmetric:
//   * "Not allowed" needs clear evidence: an explicit policy-rule hit in the
//     text, a prohibited item clearly visible in a photo, or a high-confidence
//     text-model finding quoting the listing.
//   * Anything uncertain, incomplete, inconsistent or higher-risk is held for a
//     human ("Requires further verification"). That includes every photo that
//     does not MATCH the listing.
//   * "Allowed" is only what is left when nothing is wrong, the product is
//     recognisably within scope AND the photos were verified to MATCH it.

import { clamp, round2, normalizeText } from './textUtils.js'

export const CLASSES = ['Allowed', 'Requires further verification', 'Not allowed']

const ACTIONS = {
  Allowed: { recommended_action: 'Approve', detail: 'Eligible for approval' },
  'Requires further verification': { recommended_action: 'Hold for review', detail: 'Hold for additional information or human review' },
  'Not allowed': { recommended_action: 'Reject', detail: 'Reject or block, with a clear reason' },
}

const unique = list => [...new Set(list.filter(Boolean))]
const sentence = list => list.map(item => /[.!?]$/.test(item.trim()) ? item.trim() : `${item.trim()}.`).join(' ')

function accuracyAssessment(signals, missing, image) {
  if (signals.some(s => s.consistency)) return 'Inconsistent'
  if (missing.length) return 'Incomplete'
  if (image?.image_assessment === 'MATCH') return 'Consistent'
  return 'Unverifiable'
}

export function decide({ config, listing, text, scope, signals: deterministic, missing: deterministicMissing, llm, textModel, image }) {
  const t = config.thresholds
  const signals = [...deterministic]
  const missing = [...deterministicMissing]
  const llmOk = llm.status === 'ok'

  // ---- fold text-model output into signals --------------------------------
  let llmViolations = []
  if (llmOk) {
    // Quoted evidence must really be in the listing; ungrounded claims are dropped.
    llmViolations = llm.violations.filter(v => v.evidence && text.full.includes(normalizeText(v.evidence)))
    if (llm.violations.length > llmViolations.length) {
      signals.push({ source: 'text_model', severity: 'info', code: 'ungrounded_model_claim_discarded', message: 'The text model cited evidence that could not be found in the listing; that claim was ignored.' })
    }
    for (const flag of llm.riskFlags) {
      if (!signals.some(s => s.code === flag)) signals.push({ source: 'text_model', severity: 'review', code: flag, message: `Model flag: ${flag.replace(/_/g, ' ')}.` })
    }
    for (const item of llm.missingInformation) if (!missing.some(m => m.toLowerCase() === item.toLowerCase())) missing.push(item)
  } else if (llm.status === 'error') {
    signals.push({ source: 'text_model', severity: 'info', code: 'model_analysis_unavailable', message: `Text-model analysis failed (${llm.error}); this result uses the other checks only.` })
  }

  if (textModel?.status === 'ok') {
    const pNot = textModel.probabilities['Not allowed']
    if (pNot >= t.textModelReviewProbability && !signals.some(s => s.severity === 'block')) {
      signals.push({ source: 'trained_text_classifier', severity: 'review', code: 'text_model_flags_listing', message: `The trained text classifier estimates a ${Math.round(pNot * 100)}% probability that this listing is not allowed. On its own this only triggers review.` })
    }
  }

  if (scope.treatment === 'unknown' && !(llmOk && llm.classification === 'Allowed' && llm.confidence >= t.allowMinConfidence)) {
    signals.push({ source: 'campus_policy', severity: 'review', code: 'product_type_not_recognised', message: 'The item could not be matched to a product type within the marketplace scope.' })
  }
  // Allowed requires verified photos. imageSignals() normally already raised a
  // review flag; this guard makes sure nothing slips through without one.
  if (image?.image_assessment !== 'MATCH' && !signals.some(s => s.source === 'image_verification' && s.severity !== 'info') && !signals.some(s => s.code === 'missing_image')) {
    signals.push({ source: 'image_verification', severity: 'review', code: 'image_not_verified', message: 'The photos were not verified to match the listing.' })
  }

  const blocks = signals.filter(s => s.severity === 'block')
  const reviews = signals.filter(s => s.severity === 'review')
  const imageBlocks = blocks.filter(s => s.source === 'image_verification')

  // ---- choose the classification ------------------------------------------
  let classification
  let confidence
  let reason
  const llmRejects = llmOk && llm.classification === 'Not allowed' && llmViolations.length > 0

  if (blocks.length) {
    // The text model never sees the photos, so it can only contradict
    // text-rule evidence, never a prohibited item seen in an image.
    const llmDisagrees = !imageBlocks.length && llmOk && llm.classification === 'Allowed' && llm.confidence >= t.modelDisagreementAllowConfidence
    if (llmDisagrees) {
      classification = 'Requires further verification'
      confidence = 0.6
      signals.push({ source: 'decision', severity: 'review', code: 'rule_model_disagreement', message: 'A policy rule matched prohibited wording, but the text model judged the listing legitimate. A human should resolve this.' })
      reason = `A policy rule flagged this listing (${blocks[0].message}) but the text model disagrees: ${llm.reason} Held for human review rather than rejected.`
    } else {
      classification = 'Not allowed'
      confidence = llmRejects || (imageBlocks.length && blocks.length > imageBlocks.length) ? 0.97 : 0.9
      const grouped = new Map()
      for (const b of blocks) {
        const key = `${b.source}:${b.category || b.code}`
        grouped.set(key, [...(grouped.get(key) || []), b])
      }
      const summary = [...grouped.values()].map(group => group.length > 1 && group.every(b => b.term) && group[0].source !== 'image_verification'
        ? `${group[0].message.split(':')[0]}: the listing explicitly mentions ${group.map(b => `"${b.term}"`).join(', ')}.`
        : sentence(group.map(b => b.message)))
      reason = `${sentence(summary)}${image?.image_assessment === 'MISMATCH' && imageBlocks.length ? ` ${image.reason.split(' Image ')[0]}` : ''}${llmRejects ? ` The text model reached the same conclusion: ${llm.reason}` : ''}`
    }
  } else if (llmRejects && llm.confidence >= t.rejectMinConfidence) {
    classification = 'Not allowed'
    confidence = Math.min(0.95, llm.confidence)
    for (const v of llmViolations) signals.push({ source: 'text_model', severity: 'block', category: v.category, code: `prohibited_${v.category}`, evidence: v.evidence, message: `Model finding: "${v.evidence}"` })
    reason = `${llm.reason} Evidence: ${llmViolations.map(v => `"${v.evidence}"`).join('; ')}.`
  } else if (llmOk && llm.classification === 'Not allowed') {
    classification = 'Requires further verification'
    confidence = 0.65
    signals.push({ source: 'text_model', severity: 'review', code: 'model_suspects_violation', message: `The text model suspects a policy violation but without enough grounded evidence or confidence to reject: ${llm.reason}` })
    reason = `Possible policy violation that could not be confirmed. ${llm.reason}`
  } else if (reviews.length || (llmOk && llm.classification === 'Requires further verification')) {
    classification = 'Requires further verification'
    const strength = reviews.length + (llmOk && llm.classification === 'Requires further verification' ? 1 : 0)
    confidence = clamp(0.62 + 0.07 * strength, 0.62, 0.93)
    // Image problems first: they are usually what the seller must fix.
    const ordered = [...reviews.filter(r => r.source === 'image_verification'), ...reviews.filter(r => r.source !== 'image_verification')]
    const parts = ordered.slice(0, 4).map(r => r.message)
    if (!parts.length && llmOk) parts.push(llm.reason)
    reason = `Not enough to approve or reject automatically. ${sentence(parts)}${ordered.length > 4 ? ` (+${ordered.length - 4} more flags)` : ''}`
  } else {
    classification = 'Allowed'
    if (llmOk) {
      confidence = clamp(0.55 + 0.42 * llm.confidence, 0, 0.97)
      reason = `${llm.reason} Photo check: ${image.reason} No policy-rule, completeness or price concerns were raised.`
    } else {
      confidence = t.baselineAllowedConfidence
      reason = `Recognised as an ordinary in-scope item ("${scope.matchedTerm}"). Title, description, condition and price are complete and consistent, and no policy rule matched. Photo check: ${image.reason}`
    }
    if (textModel?.status === 'ok') confidence = clamp(confidence + 0.05 * (textModel.probabilities.Allowed - 0.5), 0, 0.97)
    if (confidence < t.allowMinConfidence) {
      classification = 'Requires further verification'
      signals.push({ source: 'decision', severity: 'review', code: 'low_confidence', message: `Confidence in approving (${round2(confidence)}) is below the configured minimum (${t.allowMinConfidence}).` })
      reason = `No specific problem was found, but confidence is too low to recommend approval. ${reason}`
      confidence = clamp(1 - confidence, 0.5, 0.8)
    }
  }

  const flagged = signals.filter(s => s.severity === 'block' || s.severity === 'review')
  return {
    classification,
    confidence: round2(confidence),
    accuracy_assessment: accuracyAssessment(signals, missing, image),
    reason: reason.replace(/\s+/g, ' ').trim(),
    risk_flags: unique(flagged.map(s => s.code)),
    missing_information: classification === 'Allowed' ? [] : unique(missing),
    recommended_action: ACTIONS[classification].recommended_action,
    recommended_action_detail: ACTIONS[classification].detail,
    signals,
  }
}
