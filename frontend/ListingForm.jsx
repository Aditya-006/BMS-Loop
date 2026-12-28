import { useRef, useState } from 'react'
import { AlertTriangle, ArrowRight, Check, CheckCircle2, ImagePlus, Link2, LoaderCircle, MessageSquareWarning, Pencil, Plus, ShieldCheck, Sparkles, Trash2, Wallet, X } from 'lucide-react'
import { categories, categoryDeposits, conditions, formatINR, handoverLocations, MAX_LISTING_IMAGES, suggestCategory } from './data'
import { createListing, updateListing, formatWhen, uploadPhoto, importPhoto, deletePhoto, newRequestId } from './api'
import { prepareImage } from './verification'
import { Button, Field } from './ui'

const fromListing = listing => ({
  title: listing?.title ?? '',
  category: listing?.category ?? '',
  price: listing ? String(listing.price) : '',
  originalPrice: listing?.originalPrice ? String(listing.originalPrice) : '',
  condition: listing?.condition ?? 'Good',
  location: listing?.location ?? handoverLocations[0],
  description: listing?.description ?? '',
  images: (listing?.imageRefs || []).map(i => ({ assetId: i.assetId, url: i.url, existing: true })),
  note: '',
})

// One form for creating and editing. Photos go straight to Cloudinary with a
// server-signed upload as soon as they are chosen. Saving sends the listing
// (with photo references only) through the full moderation pipeline again;
// the form cannot set a status.
export function ListingForm({ listing = null, onClose, onSaved }) {
  const editing = Boolean(listing)
  const [form, setForm] = useState(() => fromListing(listing))
  const [urlDraft, setUrlDraft] = useState('')
  const [suggestion, setSuggestion] = useState('')
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(0)
  const requestId = useRef(newRequestId()) // same id if the form is submitted twice
  const update = (key, value) => { setForm(old => ({ ...old, [key]: value })); setErrors(old => ({ ...old, [key]: undefined })); setFormError('') }
  const deposit = categoryDeposits[form.category] ?? categoryDeposits.Other
  const room = MAX_LISTING_IMAGES - form.images.length
  const latestFeedback = listing?.feedback?.at(-1)

  const addImages = images => setForm(old => ({ ...old, images: [...old.images, ...images].slice(0, MAX_LISTING_IMAGES) }))
  const addFiles = async e => {
    const files = [...(e.target.files || [])].slice(0, room - uploading)
    e.target.value = ''
    setErrors(old => ({ ...old, images: undefined }))
    setUploading(n => n + files.length)
    for (const file of files) {
      try {
        addImages([await uploadPhoto(await prepareImage(file))])
      } catch (err) { setErrors(old => ({ ...old, images: err.message })) } finally { setUploading(n => n - 1) }
    }
  }
  const addUrl = async () => {
    const value = urlDraft.trim()
    if (!/^https:\/\/\S+$/.test(value)) { setErrors(old => ({ ...old, images: 'Paste a direct https:// image link.' })); return }
    setUploading(n => n + 1)
    try {
      addImages([await importPhoto(value)])
      setUrlDraft('')
    } catch (err) { setErrors(old => ({ ...old, images: err.message })) } finally { setUploading(n => n - 1) }
  }
  const removeImage = index => {
    const image = form.images[index]
    update('images', form.images.filter((_, i) => i !== index))
    // A photo uploaded in this form and never saved is deleted right away;
    // photos already on the listing are detached when the edit is saved.
    if (image && !image.existing) deletePhoto(image.assetId).catch(() => {})
  }

  const validate = () => {
    const next = {}
    if (form.title.trim().length < 4) next.title = 'Use a more descriptive title (at least 4 characters).'
    if (!form.category) next.category = 'Choose a category.'
    if (!Number(form.price) || Number(form.price) < 1) next.price = 'Enter a valid price in rupees.'
    if (form.originalPrice && Number(form.originalPrice) < 0) next.originalPrice = 'Original price cannot be negative.'
    if (form.description.trim().length < 12) next.description = 'Add a little more detail to help buyers (at least 12 characters).'
    setErrors(next)
    return !Object.keys(next).length
  }

  const submit = async e => {
    e.preventDefault()
    if (busy || uploading || !validate()) return
    setBusy(true)
    setFormError('')
    const payload = {
      ...form, title: form.title.trim(), description: form.description.trim(), price: Number(form.price), originalPrice: form.originalPrice === '' ? null : Number(form.originalPrice),
      images: form.images.map(i => i.assetId),
      ...(editing ? { expectedRevision: listing.revision } : { clientRequestId: requestId.current }),
    }
    try {
      const saved = editing ? await updateListing(listing.id, payload) : await createListing(payload)
      onSaved(saved, editing ? 'edited' : 'created')
    } catch (err) {
      setErrors(err.fields || {})
      setFormError(err.message)
      setBusy(false)
    }
  }

  return <div className="modal-backdrop sell-backdrop" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose() }}><section className="modal-panel sell-modal" role="dialog" aria-modal="true" aria-labelledby="sell-title">
    <div className="sell-modal-header"><div>
      <span className="modal-kicker">{editing ? <><Pencil size={16} /> EDIT LISTING</> : <><Plus size={16} /> SELL ON BMS LOOP</>}</span>
      <h2 id="sell-title">{editing ? 'Update your listing.' : 'Give it a new home.'}</h2>
      <p className="muted">{editing ? 'Saving sends your listing through the full check again.' : 'Add the details. Your listing is checked automatically when you submit it.'}</p>
    </div><button className="modal-close" onClick={onClose} disabled={busy} aria-label="Close listing form"><X size={19} /></button></div>
    {editing && latestFeedback && <div className={`form-feedback form-feedback-${latestFeedback.type}`}><MessageSquareWarning size={17} /><div><b>{latestFeedback.from === 'system' ? 'Automated check' : 'Moderator feedback'} · {formatWhen(latestFeedback.at)}</b><p>{latestFeedback.message}</p></div></div>}
    <form onSubmit={submit} className="sell-form" noValidate>
      <div className="sell-form-main">
        <Field label="Item title" error={errors.title}><input value={form.title} onChange={e => { update('title', e.target.value); setSuggestion('') }} placeholder="e.g. Engineering Mathematics textbook" maxLength={80} /></Field>
        <div className="ai-suggestion-row"><span><Sparkles size={15} /> Category assistant <small>· rule-based suggestion</small></span><button type="button" className="text-button" onClick={() => { const s = suggestCategory(form.title); setSuggestion(s); if (!form.category || form.category === 'Other') update('category', s) }}>Suggest category</button></div>
        {suggestion && <div className="suggestion-result"><CheckCircle2 size={15} /> Suggested: <b>{suggestion}</b>{suggestion !== form.category && <button type="button" onClick={() => update('category', suggestion)}>Use suggestion</button>}</div>}
        <Field label="Category" error={errors.category}><select value={form.category} onChange={e => update('category', e.target.value)}><option value="">Choose a category</option>{categories.filter(c => c.name !== 'All items').map(c => <option key={c.name}>{c.name}</option>)}<option>Other</option></select></Field>
        <div className="form-two-col"><Field label="Your price (₹)" error={errors.price}><input type="number" min="1" max="1000000" value={form.price} onChange={e => update('price', e.target.value)} placeholder="e.g. 350" /></Field><Field label="Original price (₹)" error={errors.originalPrice}><input type="number" min="0" max="1000000" value={form.originalPrice} onChange={e => update('originalPrice', e.target.value)} placeholder="Optional" /></Field></div>
        <div className="form-two-col"><Field label="Item condition" error={errors.condition}><select value={form.condition} onChange={e => update('condition', e.target.value)}>{conditions.map(c => <option key={c}>{c}</option>)}</select></Field><Field label="Preferred handover spot" error={errors.location}><select value={form.location} onChange={e => update('location', e.target.value)}>{handoverLocations.map(l => <option key={l}>{l}</option>)}</select></Field></div>
        <Field label="Description" hint="Mention wear, included accessories, and anything a buyer should know." error={errors.description}><textarea rows="4" maxLength={500} value={form.description} onChange={e => update('description', e.target.value)} placeholder="Describe the item honestly…" /></Field>
        <Field label={`Product photos (${form.images.length}/${MAX_LISTING_IMAGES})`} hint="Upload clear photos of the actual item. Every photo is checked against your title and description; stock or unrelated photos hold the listing for review." error={errors.images}>
          <div className="photo-grid">
            {form.images.map((image, index) => <div className="photo-tile" key={image.assetId}><img src={image.url} alt={`Photo ${index + 1}`} /><span>{index === 0 ? 'Cover' : `Photo ${index + 1}`}</span><button type="button" onClick={() => removeImage(index)} aria-label={`Remove photo ${index + 1}`}><Trash2 size={13} /></button></div>)}
            {Array.from({ length: uploading }, (_, i) => <div className="photo-tile photo-uploading" key={`up-${i}`}><LoaderCircle size={18} className="spin" /><span>Uploading…</span></div>)}
            {room - uploading > 0 && <label className="photo-add"><ImagePlus size={18} /><span>Upload</span><input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={addFiles} hidden /></label>}
          </div>
          {room - uploading > 0 && <div className="image-input-row"><input type="url" value={urlDraft} onChange={e => setUrlDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addUrl() } }} placeholder="or paste an https://… image link" aria-label="Image URL" /><button type="button" className="button button-outline button-small" onClick={addUrl}><Link2 size={13} /> Add link</button></div>}
        </Field>
        {editing && <Field label="Note to the moderator (optional)" hint="For example, what you changed in response to feedback."><textarea rows="2" maxLength={500} value={form.note} onChange={e => update('note', e.target.value)} placeholder="I replaced the photo with one of the actual book." /></Field>}
        {formError && <p className="form-error" role="alert"><AlertTriangle size={15} /> {formError}</p>}
      </div>
      <aside className="sell-form-aside">
        <div className="deposit-card"><span className="deposit-icon"><Wallet size={19} /></span><span className="eyebrow">REFUNDABLE LISTING DEPOSIT</span><strong>{formatINR(deposit)}</strong><p>Demo amount for {form.category || 'your chosen category'}. The amount is illustrative and not collected.</p><div className="deposit-rule"><Check size={14} /> Returned after successful transaction (planned workflow)</div></div>
        <div className="review-note"><ShieldCheck size={18} /><div><b>{editing ? 'Checked again before it goes live' : 'Checked before it goes live'}</b><p>{editing
          ? `${listing.status === 'Approved' ? 'Your listing is hidden from the marketplace while the new version is checked. ' : ''}${listing.status === 'Rejected' ? 'Because this listing was rejected, a moderator must approve the new version. ' : ''}If it passes, it goes live straight away; prohibited items are rejected with a reason, and anything uncertain goes to a moderator.`
          : 'Your text and photos are checked as soon as you submit. Listings that pass go live straight away, prohibited items are rejected with a reason, and anything uncertain goes to a moderator.'}</p></div></div>
        <Button type="submit" className="full-width" disabled={busy || uploading > 0}>{busy ? <><LoaderCircle size={16} className="spin" /> Checking your listing…</> : editing ? <>Save and resubmit <ArrowRight size={16} /></> : <>Submit listing <ArrowRight size={16} /></>}</Button>
        <p className="form-disclaimer">{busy ? 'This can take a few seconds while the photos are checked.' : uploading ? 'Waiting for photos to finish uploading…' : 'No payment is taken.'}</p>
      </aside>
    </form>
  </section></div>
}
