import { useEffect, useState } from 'react'
import {
  AlertTriangle, Camera, Check, ChevronDown, History, Info, LoaderCircle, RefreshCw,
  ShieldAlert, ShieldCheck, ShieldQuestion, Sparkles, X, Zap,
} from 'lucide-react'
import { CLASSIFICATIONS, DECISIONS, IMAGE_ASSESSMENT, SYSTEM_ACTIONS } from './verification'
import { fetchAudit, formatWhen } from './api'
import { formatINR } from './data'

const VERDICT_ICONS = { allowed: ShieldCheck, verify: ShieldQuestion, blocked: ShieldAlert }
const humanise = code => String(code || '').replace(/_/g, ' ')

// Icon + text + colour, so the three outcomes are distinguishable without
// relying on colour alone.
export function VerdictBadge({ classification, size = 'md' }) {
  const meta = CLASSIFICATIONS[classification]
  if (!meta) return <span className={`verdict-badge verdict-none verdict-${size}`}><Info size={13} /> Not analysed</span>
  const Icon = VERDICT_ICONS[meta.key]
  return <span className={`verdict-badge verdict-${meta.key} verdict-${size}`}><Icon size={size === 'sm' ? 12 : 14} strokeWidth={2.2} /> {classification}</span>
}

function ImageBadge({ assessment }) {
  const meta = IMAGE_ASSESSMENT[assessment] || IMAGE_ASSESSMENT.UNCERTAIN
  return <span className={`verdict-badge verdict-${meta.key} verdict-sm`}><Camera size={12} /> {assessment || 'UNCERTAIN'}</span>
}

function ConfidenceMeter({ value, tone }) {
  const percent = Math.round((Number(value) || 0) * 100)
  return <div className="confidence-meter" title="The system's estimated confidence in this decision for this listing. It is not a measured accuracy figure.">
    <div className="confidence-track" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Confidence in this decision"><span className={`confidence-fill confidence-${tone}`} style={{ width: `${percent}%` }} /></div>
    <span className="confidence-label"><b>{percent}%</b> confidence</span>
  </div>
}

// What the photos show, per photo, against what the listing claims.
function ImageVerification({ result }) {
  const iv = result?.image_verification
  if (!iv) return null
  return <div className={`image-check image-check-${(IMAGE_ASSESSMENT[iv.image_assessment] || IMAGE_ASSESSMENT.UNCERTAIN).key}`}>
    <div className="image-check-head">
      <b><Camera size={13} /> Photo check</b>
      <ImageBadge assessment={iv.image_assessment} />
      {iv.prohibited_item_detected && <span className="verdict-badge verdict-blocked verdict-sm"><ShieldAlert size={12} /> Prohibited item visible</span>}
      {!iv.performed && <span className="ai-chip ai-chip-warn">Not performed</span>}
    </div>
    <p className="image-check-reason">{iv.reason}</p>
    {iv.performed && <dl className="image-check-facts"><dt>Listed as</dt><dd>{iv.expected_product}</dd><dt>Detected</dt><dd>{iv.detected_objects?.length ? iv.detected_objects.join(', ') : 'nothing identifiable'}</dd></dl>}
    {iv.images?.length > 0 && <div className="image-check-grid">{iv.images.map(img => <figure key={img.index} className={`image-check-item image-check-item-${(IMAGE_ASSESSMENT[img.assessment] || IMAGE_ASSESSMENT.UNCERTAIN).key}`}>
      {img.ref ? <img src={img.ref} alt={`Photo ${img.index}`} /> : <div className="image-check-missing">Photo {img.index}</div>}
      <figcaption>
        <span className="image-check-item-head"><b>Photo {img.index}</b><ImageBadge assessment={img.assessment} /></span>
        <span><i>Shows:</i> {img.primary_object}</span>
        {img.quality && <span className="ai-muted">{img.quality}{img.photo_type ? ` · ${humanise(img.photo_type)}` : ''}</span>}
        {img.prohibited_items?.map((p, i) => <span key={i} className="image-check-prohibited"><ShieldAlert size={11} /> {p.item} ({p.certainty})</span>)}
        <span className="image-check-item-reason">{img.reason}</span>
      </figcaption>
    </figure>)}</div>}
    <p className="ai-muted">Photos are recognised without the listing text, then compared with it. A photo cannot prove ownership, authenticity or that an item works.</p>
  </div>
}

const AUDIT_LABEL = {
  listing_created: () => 'Seller submitted the listing',
  listing_edited: d => `Seller edited the listing (${(d.changedFields || []).join(', ')})`,
  listing_resubmitted: () => 'Seller resubmitted without changes',
  transaction_agreed: d => `A buyer's offer of ₹${d.amount} reserved the item`,
  transaction_cancelled: () => 'The agreement was cancelled',
  transaction_completed: () => 'The handover was confirmed (sold)',
}
function AuditTrail({ listingId, version }) {
  const [state, setState] = useState({ loading: true, entries: [], error: '' })
  useEffect(() => {
    let cancelled = false
    fetchAudit(listingId)
      .then(data => { if (!cancelled) setState({ loading: false, entries: data.entries, error: '' }) })
      .catch(error => { if (!cancelled) setState({ loading: false, entries: [], error: error.message }) })
    return () => { cancelled = true }
  }, [listingId, version])
  if (state.loading) return <p className="ai-muted"><LoaderCircle size={13} className="spin" /> Loading audit trail…</p>
  if (state.error) return <p className="ai-muted">Audit trail unavailable: {state.error}</p>
  return <div className="audit-trail">
    <ol>{state.entries.map(entry => { const d = entry.data || {}; return <li key={entry.id}>
      <span className="audit-time">{formatWhen(entry.createdAt)}{entry.revision ? ` · v${entry.revision}` : ''}</span>
      {entry.type === 'prediction'
        ? <span><b>Automated check:</b> {d.classification} ({Math.round((d.confidence || 0) * 100)}%), photo {d.imageAssessment || 'n/a'} · {d.engineMode}</span>
        : entry.type === 'system_action'
        ? <span><b>System:</b> {SYSTEM_ACTIONS[d.action] || d.action} — {d.why}</span>
        : entry.type === 'admin_decision'
        ? <span><b>Moderator {DECISIONS[d.decision]?.past || d.decision}</b> by {d.moderatorEmail}{d.override && <em className="override-tag">override of “{d.modelClassification}”</em>}{d.note && <> — “{d.note}”</>}</span>
        : <span>{AUDIT_LABEL[entry.type]?.(d) || entry.type.replace(/_/g, ' ')}</span>}
    </li> })}</ol>
    <p className="ai-muted">The audit log is append-only: the app's database user can add entries but not change or delete them.</p>
  </div>
}

// For moderators: what changed between the last two versions.
export function RevisionDiff({ listing }) {
  const revisions = listing.revisions || []
  const current = revisions.at(-1)
  const previous = revisions.at(-2)
  if (!current || !previous || !current.changedFields?.length) return null
  const show = (snapshot, field) => field === 'images'
    ? <span className="diff-photos">{snapshot.images.length ? snapshot.images.map(img => <img key={img.ref} src={img.ref} alt="" />) : 'no photos'}</span>
    : field === 'price' || field === 'originalPrice' ? (snapshot[field] ? formatINR(snapshot[field]) : '—') : String(snapshot[field] ?? '—')
  return <div className="revision-diff"><b>Changed in version {current.revision}</b>
    <table><tbody>{current.changedFields.map(field => <tr key={field}><th>{field === 'originalPrice' ? 'original price' : field}</th><td className="diff-old">{show(previous.snapshot, field)}</td><td className="diff-new">{show(current.snapshot, field)}</td></tr>)}</tbody></table>
  </div>
}

export function VerificationPanel({ product, onRerun }) {
  const [open, setOpen] = useState(false)
  const [showAudit, setShowAudit] = useState(false)
  const [rerunning, setRerunning] = useState(false)
  const verification = product.verification
  const result = verification?.state === 'done' ? verification.result : null
  const systemAction = product.lastSystemAction?.revision === product.revision ? { ...product.lastSystemAction, note: product.lastSystemAction.note } : null
  const rerun = async () => { setRerunning(true); try { await onRerun(product) } finally { setRerunning(false) } }
  const tools = <div className="ai-panel-tools">
    {result && <button type="button" className="ai-link" onClick={() => setOpen(!open)} aria-expanded={open}><ChevronDown size={12} className={open ? 'flip' : ''} /> {open ? 'Hide' : 'Show'} analysis details</button>}
    <button type="button" className="ai-link" onClick={() => setShowAudit(!showAudit)} aria-expanded={showAudit}><History size={12} /> Audit trail</button>
    <button type="button" className="ai-link" onClick={rerun} disabled={rerunning || product.checking}>{rerunning ? <LoaderCircle size={12} className="spin" /> : <RefreshCw size={12} />} Re-run analysis</button>
    {result && <span className="ai-muted">Analysed {formatWhen(result.analysed_at)} · version {verification.revision}</span>}
  </div>

  if (!result) {
    const message = product.checking ? 'The automated check is running for this version.'
      : verification?.state === 'error' ? 'The automated check failed for this version, so it was held for manual review. Re-run it, or review the listing manually.'
      : 'This listing has not been through the automated check (it is sample data created before the check existed).'
    return <section className="ai-panel ai-panel-none" aria-label="Automated check" aria-busy={product.checking}>
      <div className="ai-panel-head"><span className="ai-kicker"><Sparkles size={13} /> AUTOMATED CHECK</span>{product.checking ? <span className="verdict-badge verdict-none verdict-md"><LoaderCircle size={13} className="spin" /> Analysing…</span> : <VerdictBadge />}</div>
      <p className="ai-reason">{message}</p>
      {tools}
      {showAudit && <AuditTrail listingId={product.id} version={product.revision} />}
    </section>
  }

  const meta = CLASSIFICATIONS[result.classification]
  const flagged = (result.signals || []).filter(s => s.severity === 'block' || s.severity === 'review')
  const notes = (result.signals || []).filter(s => s.severity === 'info')
  const components = result.engine?.components || {}
  return <section className={`ai-panel ai-panel-${meta.key}`} aria-label="Automated check result">
    <div className="ai-panel-head">
      <span className="ai-kicker"><Sparkles size={13} /> AUTOMATED CHECK</span>
      <VerdictBadge classification={result.classification} />
      <ConfidenceMeter value={result.confidence} tone={meta.key} />
      {systemAction && <span className="ai-action">{systemAction.action !== 'manual_review' && <Zap size={12} />} System action: <b>{SYSTEM_ACTIONS[systemAction.action] || systemAction.action}</b></span>}
    </div>
    <p className="ai-reason">{result.reason}</p>
    <div className="ai-chips">
      <span className="ai-chip"><b>Description accuracy:</b> {result.accuracy_assessment}</span>
      <span className={`ai-chip ${components.image_recognition?.active ? '' : 'ai-chip-warn'}`}>{result.engine?.label}</span>
      {result.engine?.degraded && <span className="ai-chip ai-chip-warn"><AlertTriangle size={11} /> {result.engine.degraded}</span>}
      {systemAction?.action === 'manual_review' && result.classification !== 'Requires further verification' && <span className="ai-chip ai-chip-warn"><AlertTriangle size={11} /> {systemAction.note}</span>}
    </div>
    <ImageVerification result={result} />
    {flagged.length > 0 && <div className="ai-list"><b>Risk flags</b><ul>{flagged.map((s, i) => <li key={`${s.code}-${i}`} className={s.severity === 'block' ? 'flag-block' : 'flag-review'}>{s.severity === 'block' ? <X size={12} /> : <AlertTriangle size={12} />}<span>{s.message}<code>{s.code}</code></span></li>)}</ul></div>}
    {result.missing_information?.length > 0 && <div className="ai-list"><b>Missing information to request</b><ul>{result.missing_information.map(item => <li key={item} className="flag-missing"><Info size={12} /><span>{item}</span></li>)}</ul></div>}
    {tools}
    {open && <div className="ai-details">
      <div><b>Pipeline components</b><ul className="ai-components">{Object.entries(components).map(([name, info]) => <li key={name}>{info.active ? <Check size={12} /> : <X size={12} />}<span><i>{humanise(name)}</i>{info.model ? ` · ${info.model}` : ''}{info.note ? ` — ${info.note}` : ''}</span></li>)}</ul></div>
      <div>{notes.length > 0 ? <><b>Notes</b><ul className="ai-notes">{notes.map((s, i) => <li key={`${s.code}-${i}`}>{s.message}</li>)}</ul></> : <><b>Notes</b><p>None.</p></>}</div>
      <div><b>Submission</b><dl className="ai-submission"><dt>Product type</dt><dd>{result.product_type || 'not recognised'}</dd><dt>Photos</dt><dd>{product.images?.length || 'none provided (card shows a placeholder)'}</dd><dt>Policy</dt><dd>{result.engine?.policy_version}</dd><dt>Verification ID</dt><dd><code>{result.verification_id}</code></dd></dl></div>
    </div>}
    {showAudit && <AuditTrail listingId={product.id} version={product.revision} />}
  </section>
}

const VIOLATION_OPTIONS = ['Prohibited item', 'Counterfeit or fraud', 'Academic misconduct', 'Privacy or security', 'Unsafe or hazardous', 'Misleading listing', 'Other']
const FEEDBACK_PRESETS = [
  'The uploaded image does not match the listed product. Please upload an actual photograph of the item.',
  'Please provide a more detailed product description.',
  'The listed price appears inconsistent. Please verify it.',
  "Please upload clearer images showing the product's actual condition.",
]

// Approve / Request changes / Reject. Request changes and reject always need
// a message for the seller; approving against the automated result needs a reason.
export function DecisionForm({ product, decision, onCancel, onConfirm }) {
  const result = product.verification?.state === 'done' && product.verification.revision === product.revision ? product.verification.result : null
  const override = Boolean(result) && result.classification !== DECISIONS[decision].matches
  const suggestions = decision === 'request_changes'
    ? [...(result?.image_verification && result.image_verification.image_assessment !== 'MATCH' && result.image_verification.performed ? [`The photo check found: ${result.image_verification.reason} Please upload a photo of the actual item.`] : []), ...FEEDBACK_PRESETS, ...(result?.missing_information?.length ? [`Please add: ${result.missing_information.join('; ')}.`] : [])]
    : []
  const [note, setNote] = useState('')
  const [violation, setViolation] = useState(VIOLATION_OPTIONS[0])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const min = decision === 'request_changes' ? 10 : 5
  const needsNote = decision !== 'approve' || override
  const submit = async e => {
    e.preventDefault()
    if (needsNote && note.trim().length < min) { setError(decision === 'request_changes' ? 'Write the feedback the seller will see.' : override ? 'Explain briefly why you are overriding the automated result.' : 'Give the seller a reason.'); return }
    setBusy(true)
    try { await onConfirm({ note: note.trim(), category: decision === 'reject' ? violation : null }) } catch (err) { setError(err.message); setBusy(false) }
  }
  const label = decision === 'request_changes' ? 'Feedback for the seller (they will see this exactly as written)' : decision === 'reject' ? 'Reason shown to the seller' : 'Reason for override'
  return <form className={`decision-form ${override ? 'decision-form-override' : ''}`} onSubmit={submit}>
    <div className="decision-form-title">{override ? <><AlertTriangle size={15} /> <span><b>Override:</b> the automated check said “{result.classification}”. You are choosing to {DECISIONS[decision].label.toLowerCase()}.</span></> : <b>{DECISIONS[decision].label}</b>}</div>
    {decision === 'reject' && <label>Reason category<select value={violation} onChange={e => setViolation(e.target.value)}>{VIOLATION_OPTIONS.map(option => <option key={option}>{option}</option>)}</select></label>}
    {suggestions.length > 0 && <div className="feedback-presets" aria-label="Suggested feedback"><span>Insert:</span>{suggestions.map(text => <button type="button" key={text} onClick={() => { setNote(old => (old ? `${old.trim()} ${text}` : text)); setError('') }}>{text.length > 60 ? `${text.slice(0, 58)}…` : text}</button>)}</div>}
    {(needsNote || decision === 'approve') && <label>{needsNote ? `${label} (required)` : 'Note (optional, moderators only)'}<textarea rows={3} maxLength={1000} value={note} onChange={e => { setNote(e.target.value); setError('') }} autoFocus /></label>}
    {error && <small className="field-error">{error}</small>}
    <div className="decision-form-actions"><button type="button" className="button button-quiet button-small" onClick={onCancel} disabled={busy}>Cancel</button><button type="submit" className="button button-primary button-small" disabled={busy}>{busy ? <LoaderCircle size={13} className="spin" /> : null} Confirm {DECISIONS[decision].label.toLowerCase()}</button></div>
  </form>
}
