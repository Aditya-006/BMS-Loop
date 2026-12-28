// Turns a classification into the system action for the moderation workflow:
//
//   Allowed                        -> auto_approve  (publish immediately)
//   Not allowed                    -> auto_reject   (never published; seller told why)
//   Requires further verification  -> manual_review (pending, for an administrator)
//
// This does not classify anything; it only acts on what the pipeline returned.
// Whenever a valid, complete classification was not obtained, the answer is
// manual_review - the system never auto-approves or auto-rejects on a failure.
//
// Context (from the listing's history) can only make the outcome MORE
// conservative, never less:
//   hasHumanDecision       a moderator already decided this revision
//   previouslyRejected     the seller is resubmitting a rejected listing
//   unchangedResubmission  resubmitted without changing anything
//   afterChangesRequested  resubmitted after a moderator requested changes

import { CLASSES } from './decision.js'

export function resolveAutoAction(prediction, config, context = {}) {
  const settings = config.automation || {}
  const manual = why => ({ action: 'manual_review', automated: false, why })

  if (!prediction || !CLASSES.includes(prediction.classification) || typeof prediction.confidence !== 'number' || Number.isNaN(prediction.confidence)) {
    return manual('No valid classification was produced, so the listing is held for manual review.')
  }
  if (context.hasHumanDecision) return manual('A moderator has already decided this listing; a re-analysis never changes that decision.')
  if (prediction.engine?.degraded) return manual(`${prediction.engine.degraded}. Held for manual review instead of being actioned automatically.`)

  if (prediction.classification === 'Allowed') {
    if (settings.autoApproveAllowed === false) return manual('Automatic approval is switched off in the policy configuration.')
    if (context.previouslyRejected) return manual('This listing was rejected before. A moderator must approve the resubmission; editing it cannot approve it automatically.')
    if (context.unchangedResubmission) return manual('Resubmitted without changes after a moderation decision, so a moderator must review it.')
    if (context.afterChangesRequested && settings.autoApproveAfterChangesRequested === false) return manual('A moderator requested changes; the policy requires a moderator to approve the corrected listing.')
    if (prediction.image_verification && prediction.image_verification.image_assessment !== 'MATCH') return manual('The photos were not verified to match the listing.')
    return { action: 'auto_approve', automated: true, why: 'Classified as Allowed and the photos match the listing: approved and published automatically.' }
  }
  if (prediction.classification === 'Not allowed') {
    return settings.autoRejectNotAllowed === false
      ? manual('Automatic rejection is switched off in the policy configuration.')
      : { action: 'auto_reject', automated: true, why: 'Classified as Not allowed: rejected automatically.' }
  }
  return manual('Classified as Requires further verification: sent to the moderation dashboard.')
}
