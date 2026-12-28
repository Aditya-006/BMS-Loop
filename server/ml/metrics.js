// Evaluation metrics for the three-way listing classifier.
import { LABELS } from '../pipeline/textModel.js'

export function evaluatePredictions(pairs) {
  // pairs: [{ actual, predicted }]
  const matrix = Object.fromEntries(LABELS.map(a => [a, Object.fromEntries(LABELS.map(p => [p, 0]))]))
  for (const { actual, predicted } of pairs) matrix[actual][predicted] += 1
  const total = pairs.length
  const correct = LABELS.reduce((sum, label) => sum + matrix[label][label], 0)
  const perClass = {}
  for (const label of LABELS) {
    const tp = matrix[label][label]
    const fp = LABELS.reduce((sum, other) => sum + (other === label ? 0 : matrix[other][label]), 0)
    const fn = LABELS.reduce((sum, other) => sum + (other === label ? 0 : matrix[label][other]), 0)
    const precision = tp + fp ? tp / (tp + fp) : null
    const recall = tp + fn ? tp / (tp + fn) : null
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null
    perClass[label] = { support: tp + fn, precision, recall, f1 }
  }
  const f1s = LABELS.map(l => perClass[l].f1).filter(v => v !== null)
  const allowed = perClass.Allowed.support
  const prohibited = perClass['Not allowed'].support
  return {
    n: total,
    accuracy: total ? correct / total : null,
    macro_f1: f1s.length ? f1s.reduce((a, b) => a + b, 0) / f1s.length : null,
    per_class: perClass,
    confusion_matrix: matrix,
    // The two errors that matter most for a marketplace:
    false_rejection_rate: allowed ? matrix.Allowed['Not allowed'] / allowed : null,       // legitimate listing predicted Not allowed
    legitimate_held_rate: allowed ? matrix.Allowed['Requires further verification'] / allowed : null,
    false_approval_rate: prohibited ? matrix['Not allowed'].Allowed / prohibited : null,  // prohibited listing predicted Allowed
    prohibited_held_rate: prohibited ? matrix['Not allowed']['Requires further verification'] / prohibited : null,
  }
}

const pct = value => (value === null || value === undefined ? '   n/a' : `${(value * 100).toFixed(1).padStart(5)}%`)

export function formatReport(report, title) {
  const lines = [`\n${title}`, '='.repeat(title.length), `Examples: ${report.n}`, `Accuracy: ${pct(report.accuracy)}    Macro F1: ${pct(report.macro_f1)}`, '', 'Per-category performance', `${'class'.padEnd(32)} support  precision  recall     F1`]
  for (const label of LABELS) {
    const c = report.per_class[label]
    lines.push(`${label.padEnd(32)} ${String(c.support).padStart(7)}  ${pct(c.precision).padStart(9)}  ${pct(c.recall)}  ${pct(c.f1)}`)
  }
  lines.push('', 'Confusion matrix (rows = administrator label, columns = prediction)')
  lines.push(`${''.padEnd(32)} ${LABELS.map(l => l.slice(0, 12).padStart(13)).join('')}`)
  for (const actual of LABELS) lines.push(`${actual.padEnd(32)} ${LABELS.map(p => String(report.confusion_matrix[actual][p]).padStart(13)).join('')}`)
  lines.push('', 'Critical error rates',
    `False rejection (legitimate -> Not allowed):        ${pct(report.false_rejection_rate)}`,
    `Legitimate held for verification:                   ${pct(report.legitimate_held_rate)}`,
    `False approval (prohibited -> Allowed):             ${pct(report.false_approval_rate)}`,
    `Prohibited held for verification (caught by human): ${pct(report.prohibited_held_rate)}`)
  if (report.n < 300) lines.push('', `NOTE: only ${report.n} examples. These figures have wide uncertainty and must not be quoted as the system's accuracy.`)
  return lines.join('\n')
}
