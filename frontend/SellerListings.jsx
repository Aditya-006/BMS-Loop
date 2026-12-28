import { useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, Clock3, History, LoaderCircle, MessageSquareWarning, Pencil, RotateCcw, Send, ShieldAlert } from 'lucide-react'
import { formatINR } from './data'
import { formatWhen } from './api'
import { SYSTEM_ACTIONS } from './verification'
import { Button, StatusBadge } from './ui'

export const needsAction = listing => listing.status === 'Changes Requested' || listing.status === 'Rejected'

const FEEDBACK_LABEL = {
  changes_requested: 'Changes requested',
  rejected: 'Rejected by a moderator',
  auto_rejected: 'Rejected by the automated check',
}
const KIND_LABEL = { created: 'Submitted', edited: 'Edited and resubmitted', resubmitted: 'Resubmitted without changes' }
const FIELD_LABEL = { title: 'title', description: 'description', category: 'category', price: 'price', originalPrice: 'original price', condition: 'condition', location: 'handover spot', images: 'photos' }

// One-line status explanation for the seller's own listings.
export function SellerStatusNote({ listing }) {
  const latest = listing.feedback?.at(-1)
  if (listing.checking) return <small className="seller-review-note"><LoaderCircle size={12} className="spin" /> Automated check running…</small>
  switch (listing.status) {
    case 'Pending Review': return <small className="seller-review-note"><Clock3 size={12} /> Waiting for a moderator to review it. It is not visible to buyers yet.</small>
    case 'Approved': return <small className="seller-review-note seller-review-ok"><CheckCircle2 size={12} /> Live in the marketplace.</small>
    case 'Changes Requested': return <small className="seller-review-note seller-review-info"><MessageSquareWarning size={12} /> A moderator asked for changes. See Action required.</small>
    case 'Rejected': return <small className="seller-review-note seller-review-rejected"><AlertTriangle size={12} /> {latest ? `Not approved: ${latest.message}` : 'Not approved.'}</small>
    default: return null
  }
}

// The exact feedback, newest first, with earlier feedback kept and expandable.
export function FeedbackThread({ feedback = [], showModerator = false }) {
  const [showAll, setShowAll] = useState(false)
  if (!feedback.length) return null
  const ordered = [...feedback].reverse()
  const visible = showAll ? ordered : ordered.slice(0, 1)
  return <div className="feedback-thread">
    {visible.map((item, i) => <article key={item.id} className={`feedback-item feedback-${item.type} ${i === 0 ? 'feedback-latest' : ''}`}>
      <header>
        {item.type === 'changes_requested' ? <MessageSquareWarning size={15} /> : <ShieldAlert size={15} />}
        <b>{FEEDBACK_LABEL[item.type] || item.type}</b>
        {i === 0 && <span className="feedback-latest-tag">Latest</span>}
        <time dateTime={item.at}>{formatWhen(item.at)}</time>
      </header>
      <p>{item.message}</p>
      <small>{item.from === 'system' ? 'Automated check' : showModerator && item.moderator ? item.moderator : item.author || 'Moderator'} · on version {item.revision}{item.category ? ` · ${item.category}` : ''}{item.addressed ? ` · addressed in version ${item.addressedInRevision}` : ''}</small>
    </article>)}
    {ordered.length > 1 && <button type="button" className="ai-link" onClick={() => setShowAll(!showAll)} aria-expanded={showAll}><ChevronDown size={12} className={showAll ? 'flip' : ''} /> {showAll ? 'Show latest only' : `Show earlier feedback (${ordered.length - 1})`}</button>}
  </div>
}

export function RevisionTimeline({ revisions = [] }) {
  return <ol className="revision-timeline">
    {[...revisions].reverse().map(r => <li key={r.revision}>
      <span className="revision-dot" />
      <div>
        <b>Version {r.revision} · {KIND_LABEL[r.kind] || r.kind}</b>
        <time dateTime={r.at}>{formatWhen(r.at)}</time>
        {r.changedFields?.length > 0 && <p>Changed: {r.changedFields.map(f => FIELD_LABEL[f] || f).join(', ')}</p>}
        {r.sellerNote && <p className="revision-note">Your note: “{r.sellerNote}”</p>}
        {r.outcome && <p className="revision-outcome">Result: {SYSTEM_ACTIONS[r.outcome.action] || r.outcome.action?.replace(/_/g, ' ')} → <StatusBadge status={r.outcome.status} /></p>}
      </div>
    </li>)}
  </ol>
}

export function MyListings({ listings, onOpen, onEdit, onSell, EmptyState }) {
  const [openHistory, setOpenHistory] = useState(null)
  if (!listings.length) return <EmptyState title="Nothing listed yet" description="Your items will appear here after you submit your first listing." action="Sell your first item" onAction={onSell} />
  return <div className="my-listing-list">{listings.map(p => <div className="my-listing-block" key={p.id}>
    <div className="my-listing">
      <img src={p.image} alt="" />
      <div className="my-listing-info"><b>{p.title}</b><span>{p.category} · {formatINR(p.price)}{p.revision > 1 ? ` · version ${p.revision}` : ''}</span><StatusBadge status={p.status} /><SellerStatusNote listing={p} /></div>
      <div className="my-listing-actions">
        {p.canEdit && <button className="button button-outline button-small" onClick={() => onEdit(p)}><Pencil size={13} /> Edit</button>}
        <button className="button button-quiet button-small" onClick={() => setOpenHistory(openHistory === p.id ? null : p.id)} aria-expanded={openHistory === p.id}><History size={13} /> History</button>
        {['Approved', 'Under Agreement', 'Sold'].includes(p.status) && <button className="button button-quiet button-small" onClick={() => onOpen(p)}>View</button>}
      </div>
    </div>
    {openHistory === p.id && <div className="my-listing-history"><FeedbackThread feedback={p.feedback} /><RevisionTimeline revisions={p.revisions} /></div>}
  </div>)}</div>
}

function ResubmitForm({ listing, onResubmit, onCancel }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async e => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try { await onResubmit(listing, note.trim()) } catch (err) { setError(err.message); setBusy(false) }
  }
  return <form className="resubmit-form" onSubmit={submit}>
    <label>Message for the moderator (optional)<textarea rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder="Explain what you did, e.g. “I can show the bill at handover.”" /></label>
    <p className="ai-muted">Resubmitting without editing sends the listing to a moderator. To fix the listing itself, use Edit listing instead.</p>
    {error && <small className="field-error">{error}</small>}
    <div className="decision-form-actions"><button type="button" className="button button-quiet button-small" onClick={onCancel} disabled={busy}>Cancel</button><button type="submit" className="button button-primary button-small" disabled={busy}>{busy ? <><LoaderCircle size={13} className="spin" /> Checking…</> : <><Send size={13} /> Resubmit for review</>}</button></div>
  </form>
}

// "Action required": listings with moderator feedback or a rejection.
export function ActionRequired({ listings, onEdit, onResubmit, EmptyState }) {
  const [resubmitting, setResubmitting] = useState(null)
  const items = listings.filter(needsAction).sort((a, b) => (b.feedback?.at(-1)?.at || '').localeCompare(a.feedback?.at(-1)?.at || ''))
  if (!items.length) return <EmptyState icon={CheckCircle2} title="Nothing needs your attention" description="If a moderator asks for changes to one of your listings, their feedback will appear here." />
  return <div className="action-list">{items.map(p => <article className={`action-card action-card-${p.status === 'Rejected' ? 'rejected' : 'changes'}`} key={p.id}>
    <div className="action-card-top">
      <img src={p.image} alt="" />
      <div className="action-card-title"><b>{p.title}</b><span>{p.category} · {formatINR(p.price)} · version {p.revision}</span><StatusBadge status={p.status} /></div>
      <div className="action-card-buttons">
        {p.canEdit && <Button onClick={() => onEdit(p)}><Pencil size={14} /> Edit listing</Button>}
        {p.canResubmit && <Button variant="outline" onClick={() => setResubmitting(resubmitting === p.id ? null : p.id)}><RotateCcw size={14} /> Resubmit for review</Button>}
      </div>
    </div>
    <FeedbackThread feedback={p.feedback} />
    {resubmitting === p.id && <ResubmitForm listing={p} onCancel={() => setResubmitting(null)} onResubmit={async (listing, note) => { await onResubmit(listing, note); setResubmitting(null) }} />}
    <details className="action-history"><summary><History size={13} /> Submission history ({p.revisions.length})</summary><RevisionTimeline revisions={p.revisions} /></details>
  </article>)}</div>
}
