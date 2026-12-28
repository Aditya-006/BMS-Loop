// Stage 2a - marketplace scope: which kind of product is this, and how does the
// campus policy treat that kind? This is a lexicon lookup, not a learned model;
// the semantic judgement comes from the multimodal analyser when it is enabled.

import { termRegex, findSpans } from './textUtils.js'

const RISK_ORDER = { campus_rule: 3, review: 2, allowed: 1 }

export function compileProductTypes(config) {
  return config.productTypes.map(type => ({
    ...type,
    matchers: type.terms.map(term => ({ term, regex: termRegex(term) })),
  }))
}

function matchesIn(types, text) {
  const found = []
  for (const type of types) {
    let best = null
    for (const matcher of type.matchers) {
      if (findSpans(text, matcher.regex).length && (!best || matcher.term.length > best.length)) best = matcher.term
    }
    if (best) found.push({ type, term: best })
  }
  return found
}

export function detectScope(types, config, text, listing) {
  const signals = []
  const titleMatches = matchesIn(types, text.title)
  const matches = titleMatches.length ? titleMatches : matchesIn(types, text.description)
  if (!matches.length) {
    return { productType: null, treatment: 'unknown', matchedIn: null, signals }
  }

  const treatmentOf = type => {
    const groupPolicy = config.groupPolicy[type.group] || 'review'
    if (groupPolicy !== 'campus_rule') return groupPolicy
    return config.campusRules[type.campusRule] || 'review'
  }
  // Prefer the most specific (longest) term; break ties toward the stricter
  // treatment so "kettle and bucket" is handled as a kettle.
  matches.sort((a, b) => (b.term.length - a.term.length) || ((RISK_ORDER[config.groupPolicy[b.type.group]] || 0) - (RISK_ORDER[config.groupPolicy[a.type.group]] || 0)))
  const restricted = matches.find(m => treatmentOf(m.type) !== 'allowed')
  const longest = matches[0]
  // A restricted type wins unless it is merely a substring of a longer benign
  // term (e.g. "kettlebell" never reaches here thanks to word boundaries).
  const chosen = restricted && !longest.term.includes(restricted.term) ? restricted : longest
  const type = chosen.type
  const treatment = treatmentOf(type)

  if (treatment === 'prohibited') {
    signals.push({ source: 'campus_policy', severity: 'block', category: 'campus_regulations', code: `campus_rule_prohibits_${type.campusRule}`, term: chosen.term, message: `Campus rule "${type.campusRule}" is configured as prohibited and the listing is for "${chosen.term}".` })
  } else if (treatment === 'review' && type.campusRule) {
    signals.push({ source: 'campus_policy', severity: 'review', category: 'campus_regulations', code: `campus_rule_check_${type.campusRule}`, term: chosen.term, message: `Whether "${chosen.term}" may be sold depends on a college/hostel rule ("${type.campusRule}") that is not confirmed as allowed in the policy configuration.` })
  } else if (treatment === 'review') {
    const label = type.group === 'lab_specialised' ? 'Specialised laboratory equipment' : 'Medical or safety-related equipment'
    signals.push({ source: 'campus_policy', severity: 'review', category: type.group, code: `higher_risk_${type.group}`, term: chosen.term, message: `${label} ("${chosen.term}") needs a human check for ownership, safety and suitability.` })
  }

  if (listing.category && listing.category !== 'Other' && type.categories?.length && !type.categories.includes(listing.category)) {
    signals.push({ source: 'consistency', severity: 'info', code: 'category_may_be_incorrect', message: `Listed under "${listing.category}", but "${chosen.term}" is usually filed under ${type.categories.join(' or ')}.` })
  }

  return { productType: type, treatment, matchedTerm: chosen.term, matchedIn: titleMatches.length ? 'title' : 'description', signals }
}
