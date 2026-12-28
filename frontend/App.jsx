import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDownUp, ArrowLeft, ArrowRight, BadgeCheck, Bell, BookOpen, Check,
  CheckCircle2, ChevronDown, CircleHelp, Clock3, Eye, EyeOff, Flag, Heart,
  House, LayoutDashboard, LayoutGrid, Laptop, Leaf, LockKeyhole, LogOut,
  Menu, MessageCircle, Package, Plus, Search, ShieldCheck, SlidersHorizontal,
  Sparkles, Star, Tag, UserRound, Wallet, X, Armchair, LampDesk, FlaskConical,
  BookMarked, MapPin, CircleDollarSign, ClipboardCheck, AlertTriangle, Send,
  CheckCheck, Settings2, ArrowUpRight, Handshake, ScanLine, Recycle,
  MessageSquareWarning, ShieldAlert, ShieldQuestion, WifiOff, Pencil, RefreshCw, Images, LoaderCircle
} from 'lucide-react'
import { useAuth } from '@clerk/react'
import { categories, demoFees, formatINR } from './data'
import { CLASSIFICATIONS, DECISIONS } from './verification'
import { VerificationPanel, DecisionForm, RevisionDiff } from './VerificationPanel'
import { StatusBadge, Button, Field } from './ui'
import { ListingForm } from './ListingForm'
import { MyListings, ActionRequired, FeedbackThread, needsAction } from './SellerListings'
import { AuthScreen } from './AuthScreen'
import { NotificationBell } from './NotificationBell'
import * as api from './api'
import { prepareImage } from './verification'

// Nothing is kept in browser storage any more: accounts, listings, saved items,
// offers and settings all live in MongoDB behind the API.
function IconForCategory({ name, size = 18 }) {
  const icons = {
    'All items': LayoutGrid,
    'Books & notes': BookOpen,
    Electronics: Laptop,
    Furniture: Armchair,
    'Hostel essentials': LampDesk,
    'Lab equipment': FlaskConical,
    Other: Package,
  }
  const Icon = icons[name] || Package
  return <Icon size={size} strokeWidth={1.8} aria-hidden="true" />
}
function Header({ page, setPage, user, onOpenSell, mobileOpen, setMobileOpen, actionCount = 0, notifications, onNotificationsOpen, onNotificationsRead, onNotificationSelect }) {
  const nav = [
    { id: 'marketplace', label: 'Marketplace', icon: House },
    { id: 'transactions', label: 'Transactions', icon: Wallet },
    { id: 'dashboard', label: 'My activity', icon: LayoutDashboard },
  ]
  return <header className="site-header">
    <div className="header-inner">
      <button className="brand" onClick={() => setPage('marketplace')} aria-label="BMS Loop home">
        <span className="brand-mark"><Recycle size={21} strokeWidth={2.2} /></span>
        <span className="brand-wordmark">BMS <b>Loop</b><small>THE CAMPUS EXCHANGE</small></span>
      </button>
      <nav className={`main-nav ${mobileOpen ? 'main-nav-open' : ''}`} aria-label="Main navigation">
        {nav.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-link ${page === id ? 'nav-link-active' : ''}`} onClick={() => { setPage(id); setMobileOpen(false) }}><Icon size={17} />{label}{id === 'dashboard' && actionCount > 0 && <span className="nav-count" aria-label={`${actionCount} listing${actionCount === 1 ? '' : 's'} need your attention`}>{actionCount}</span>}</button>)}
        {user?.role === 'admin' && <button className={`nav-link ${page === 'admin' ? 'nav-link-active' : ''}`} onClick={() => { setPage('admin'); setMobileOpen(false) }}><ShieldCheck size={17} />Moderation</button>}
      </nav>
      <div className="header-actions">
        <button className="button button-primary header-sell" onClick={onOpenSell}><Plus size={17} /> Sell an item</button>
        <NotificationBell data={notifications} onOpen={onNotificationsOpen} onMarkRead={onNotificationsRead} onSelect={onNotificationSelect} />
        <button className="avatar-button" aria-label="Open profile" onClick={() => setPage('dashboard')}>{user?.avatarUrl ? <img src={user.avatarUrl} alt="" /> : <span>{(user?.name || 'Student').split(' ').map(x => x[0]).slice(0, 2).join('').toUpperCase()}</span>}</button>
        <button className="icon-button mobile-menu-button" aria-label={mobileOpen ? 'Close navigation' : 'Open navigation'} onClick={() => setMobileOpen(!mobileOpen)}>{mobileOpen ? <X size={20} /> : <Menu size={20} />}</button>
      </div>
    </div>
  </header>
}
function ProductCard({ product, saved, onSave, onOpen }) {
  const percent = product.originalPrice > product.price ? Math.round((1 - product.price / product.originalPrice) * 100) : 0
  return <article className="product-card">
    <button className="product-image-wrap" onClick={() => onOpen(product)} aria-label={`View ${product.title}`}>
      <img src={product.image} alt={product.imageAlt || product.title} loading="lazy" />
      <span className="condition-tag">{product.condition}</span>
      {percent > 0 && <span className="saving-tag">{percent}% less</span>}
    </button>
    <div className="product-card-body">
      <div className="product-category">{product.category}</div>
      <button className="product-title" onClick={() => onOpen(product)}>{product.title}</button>
      <div className="product-price-row"><strong>{formatINR(product.price)}</strong>{product.originalPrice > product.price && <del>{formatINR(product.originalPrice)}</del>}</div>
      <div className="product-meta"><span><Star size={13} fill="currentColor" /> {product.rating?.toFixed(1) || 'New'}</span><span className="meta-dot">·</span><span>{product.seller}</span></div>
      <div className="product-card-footer">
        <span className="verified-mini"><BadgeCheck size={14} /> BMSCE verified</span>
        <button className={`save-button ${saved ? 'save-button-active' : ''}`} onClick={() => onSave(product.id)} aria-label={saved ? `Remove ${product.title} from saved items` : `Save ${product.title}`} aria-pressed={saved}><Heart size={17} fill={saved ? 'currentColor' : 'none'} /></button>
      </div>
    </div>
  </article>
}
function EmptyState({ icon: Icon = Package, title, description, action, onAction }) {
  return <div className="empty-state"><span className="empty-icon"><Icon size={25} /></span><h3>{title}</h3><p>{description}</p>{action && <Button onClick={onAction}>{action}</Button>}</div>
}
function Marketplace({ market, onQuery, onLoadMore, saved, onSave, onOpen, onSell, search, setSearch, category, setCategory, sort, setSort }) {
  const [showFilters, setShowFilters] = useState(false)
  const [condition, setCondition] = useState('Any condition')
  const [maxPrice, setMaxPrice] = useState('2500')
  const [filtersApplied, setFiltersApplied] = useState(false)
  // Filtering, sorting and paging run in MongoDB; the search box is debounced.
  useEffect(() => {
    const timer = window.setTimeout(() => onQuery({
      category, q: search.trim(), sort,
      condition: filtersApplied && condition !== 'Any condition' ? condition : '',
      maxPrice: filtersApplied ? maxPrice : '',
    }), search ? 300 : 0)
    return () => window.clearTimeout(timer)
  }, [category, search, sort, condition, maxPrice, filtersApplied])
  const visibleProducts = market.items
  return <main className="page-shell">
    <section className="market-hero">
      <div className="hero-copy">
        <div className="eyebrow"><span className="eyebrow-line" /> MADE FOR THE BMSCE COMMUNITY</div>
        <h1>Good things deserve<br /><em>another round.</em></h1>
        <p>Find pre-loved essentials from people on your campus. Spend a little less, waste a little less.</p>
        <div className="hero-actions"><Button onClick={() => document.getElementById('market-listings')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>Explore listings <ArrowRight size={16} /></Button><button className="text-button" onClick={onSell}>Have something to pass on? <span>Sell an item</span></button></div>
        <div className="hero-proof"><span><ShieldCheck size={15} /> BMSCE email community</span><span><MapPin size={15} /> Campus handovers</span></div>
      </div>
      <div className="hero-art" aria-label="Illustration of circular reuse">
        <div className="hero-art-caption"><span className="hero-art-number">01 / 03</span><span>Keep useful things in use.</span></div>
        <div className="hero-circle hero-circle-one"></div><div className="hero-circle hero-circle-two"></div>
        <div className="hero-stamp"><Recycle size={33} /><span>PASS IT<br />FORWARD</span></div>
        <div className="hero-art-note"><Leaf size={15} /> Better for your budget. Better for the planet.</div>
      </div>
    </section>
    <section className="trust-strip" aria-label="Marketplace principles">
      <div><span className="trust-icon"><BadgeCheck size={18} /></span><span><b>Campus-only community</b><small>College email eligibility</small></span></div>
      <div><span className="trust-icon"><Handshake size={18} /></span><span><b>Agree before you meet</b><small>Negotiation-friendly listings</small></span></div>
      <div><span className="trust-icon"><Recycle size={18} /></span><span><b>Reuse with purpose</b><small>Built around SDG 12</small></span></div>
    </section>
    <section className="market-section" id="market-listings">
      <div className="section-heading">
        <div><div className="eyebrow">THE CAMPUS EXCHANGE</div><h2>Find your next <em>good thing.</em></h2><p>Useful finds, shared by students like you.</p></div>
        <span className="listing-count">{market.loading && !visibleProducts.length ? 'Loading…' : `${market.total ?? visibleProducts.length} ${(market.total ?? visibleProducts.length) === 1 ? 'item' : 'items'} available`}</span>
      </div>
      <div className="search-toolbar">
        <label className="search-box"><Search size={19} /><input aria-label="Search listings" placeholder="Search books, tech, hostel essentials…" value={search} onChange={e => setSearch(e.target.value)} /><kbd>⌕</kbd></label>
        <button className={`button button-outline filter-toggle ${showFilters ? 'filter-toggle-active' : ''}`} onClick={() => setShowFilters(!showFilters)}><SlidersHorizontal size={16} /> Filters</button>
        <label className="sort-select"><ArrowDownUp size={15} /><select aria-label="Sort listings" value={sort} onChange={e => setSort(e.target.value)}><option value="recommended">Recommended</option><option value="newest">Recently listed</option><option value="price-low">Price: low to high</option><option value="price-high">Price: high to low</option></select><ChevronDown size={14} /></label>
      </div>
      {showFilters && <div className="filter-panel">
        <Field label="Condition"><select value={condition} onChange={e => { setCondition(e.target.value); setFiltersApplied(true) }}><option>Any condition</option><option>Like new</option><option>Good</option><option>Fair</option></select></Field>
        <Field label={`Maximum price · ${formatINR(Number(maxPrice))}`}><input type="range" min="100" max="5000" step="100" value={maxPrice} onChange={e => { setMaxPrice(e.target.value); setFiltersApplied(true) }} /></Field>
        <Button variant="quiet" onClick={() => { setCondition('Any condition'); setMaxPrice('2500'); setFiltersApplied(false) }}>Reset filters</Button>
      </div>}
      <div className="category-tabs" aria-label="Filter by category">
        {categories.map(item => <button key={item.name} onClick={() => setCategory(item.name)} className={`category-tab ${category === item.name ? 'category-tab-active' : ''}`} aria-pressed={category === item.name}><IconForCategory name={item.name} size={17} />{item.name}</button>)}
      </div>
      {market.error && <div className="admin-warning admin-warning-offline"><WifiOff size={18} /><div><b>Could not load listings</b><p>{market.error}</p></div></div>}
      {visibleProducts.length ? <><div className="product-grid">{visibleProducts.map(product => <ProductCard key={product.id} product={product} saved={saved.includes(product.id)} onSave={onSave} onOpen={onOpen} />)}</div>{market.nextCursor && <div className="load-more"><Button variant="outline" onClick={onLoadMore} disabled={market.loading}>{market.loading ? <LoaderCircle size={15} className="spin" /> : null} Show more listings</Button></div>}</> : market.loading ? <div className="load-more"><LoaderCircle size={20} className="spin" /></div> : <EmptyState icon={Search} title="No items found" description="Try a different search, category, or price range." action="Clear search" onAction={() => { setSearch(''); setCategory('All items'); setFiltersApplied(false); setCondition('Any condition'); setMaxPrice('2500') }} />}
    </section>
    <section className="impact-banner">
      <div className="impact-mark"><Recycle size={27} /></div><div className="impact-copy"><span className="eyebrow">SMALL CHOICES, SHARED IMPACT</span><h2>One campus. <em>More circular.</em></h2><p>Buying second-hand keeps useful things moving through the community instead of into the bin.</p></div><div className="impact-goal"><span>OUR GUIDING GOAL</span><strong>SDG 12</strong><small>Responsible consumption<br />& production</small></div>
    </section>
    <footer className="site-footer"><span>© 2026 BMS Loop</span><span>Designed for a more circular campus <Leaf size={14} /></span></footer>
  </main>
}
function ProductModal({ product, onClose, onNegotiate, onEdit, saved, onSave }) {
  const [shown, setShown] = useState(0)
  useEffect(() => { setShown(0) }, [product?.id])
  useEffect(() => {
    if (!product) return undefined
    const handle = e => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [product, onClose])
  if (!product) return null
  const gallery = product.images?.length ? product.images : [product.image]
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><section className="product-modal modal-panel" role="dialog" aria-modal="true" aria-labelledby="product-modal-title">
    <button className="modal-close" onClick={onClose} aria-label="Close product details"><X size={19} /></button>
    <div className="modal-product-image"><img src={gallery[shown] || product.image} alt={product.imageAlt || product.title} />{gallery.length > 1 && <div className="modal-thumbs">{gallery.map((src, i) => <button key={src} className={i === shown ? 'modal-thumb-active' : ''} onClick={() => setShown(i)} aria-label={`Show photo ${i + 1}`}><img src={src} alt="" /></button>)}</div>}</div>
    <div className="modal-product-content"><div className="modal-topline"><span className="product-category">{product.category}</span><StatusBadge status={product.status} /></div><h2 id="product-modal-title">{product.title}</h2><div className="modal-price">{formatINR(product.price)}{product.originalPrice > product.price && <del>{formatINR(product.originalPrice)}</del>}</div><p className="modal-description">{product.description}</p><div className="product-detail-facts"><span><Tag size={15} /> {product.condition} condition</span><span><MapPin size={15} /> {product.location}</span><span><Clock3 size={15} /> Listed {product.posted || 'recently'}</span></div>
      <div className="seller-card"><div className="seller-avatar">{product.seller.split(' ').map(x => x[0]).slice(0, 2).join('')}</div><div className="seller-info"><b>{product.seller} <BadgeCheck size={14} /></b><small>{product.department || 'BMSCE community member'}</small><span><Star size={13} fill="currentColor" /> {product.rating?.toFixed(1) || 'New seller'} · {product.reviews || 0} reviews</span></div><span className="seller-verified">Verified<br />community</span></div>
      {product.isMine
        ? <div className="modal-actions"><Button onClick={() => onEdit(product)} disabled={!product.canEdit && product.canEdit !== undefined}><Pencil size={16} /> Edit listing</Button><span className="own-listing-note">This is your listing.</span></div>
        : <div className="modal-actions"><Button onClick={() => onNegotiate(product)} disabled={product.status !== 'Approved'} title={product.status !== 'Approved' ? 'Only listings that are live in the marketplace can receive offers.' : undefined}><MessageCircle size={16} /> Make an offer</Button><Button variant="outline" onClick={() => onSave(product.id)}><Heart size={16} fill={saved ? 'currentColor' : 'none'} /> {saved ? 'Saved' : 'Save item'}</Button></div>}
      <p className="modal-safety"><ShieldCheck size={15} /> Meet in a public campus spot. Never share passwords or payment codes.</p>
    </div>
  </section></div>
}
function OfferModal({ product, existing = null, onClose, onSubmit }) {
  const [offer, setOffer] = useState(String(existing?.amount || product?.price || ''))
  const [message, setMessage] = useState(existing?.message || '')
  const [busy, setBusy] = useState(false)
  const [key] = useState(() => `offer-${api.newRequestId()}`)
  const [error, setError] = useState('')
  if (!product) return null
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><section className="modal-panel offer-modal" role="dialog" aria-modal="true" aria-labelledby="offer-title"><button className="modal-close" onClick={onClose} aria-label="Close offer form"><X size={19} /></button><span className="modal-kicker"><Handshake size={16} /> START A CONVERSATION</span><h2 id="offer-title">Make an offer.</h2><p className="muted">Offer a fair price for <b>{product.title}</b>. The seller is notified in the app and the item is reserved for you.</p><form onSubmit={async e => { e.preventDefault(); if (!Number(offer) || Number(offer) < 1) { setError('Enter a valid offer amount.'); return } setBusy(true); try { await onSubmit({ product, existing, amount: Number(offer), message: message.trim(), idempotencyKey: key }); onClose() } catch (err) { setError(err.message); setBusy(false) } }}><Field label="Your offer (₹)" error={error}><input type="number" min="1" max="1000000" value={offer} onChange={e => { setOffer(e.target.value); setError('') }} required /></Field><Field label="Message (optional)"><textarea rows="3" maxLength="240" placeholder="Hi! Is this still available? I can meet near…" value={message} onChange={e => setMessage(e.target.value)} /></Field><div className="offer-price-note">Listed price: <b>{formatINR(product.price)}</b></div><Button type="submit" className="full-width" disabled={busy}><Send size={16} /> {existing ? 'Update offer' : 'Send offer'}</Button></form></section></div>
}
function ProfileEditor({ user, onSaved }) {
  const [department, setDepartment] = useState(user.department || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async patch => {
    setBusy(true); setError('')
    try { onSaved(await api.updateMe(patch)) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const pickAvatar = async e => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setBusy(true); setError('')
    try { const image = await api.uploadPhoto(await prepareImage(file, 600), 'avatar'); onSaved(await api.updateMe({ avatarAssetId: image.assetId })) } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return <div className="profile-editor">
    <label className="button button-quiet button-small">{busy ? <LoaderCircle size={13} className="spin" /> : null} Change photo<input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={pickAvatar} /></label>
    {user.avatarUrl && <button className="button button-quiet button-small" disabled={busy} onClick={() => save({ avatarAssetId: null })}>Remove photo</button>}
    <form onSubmit={e => { e.preventDefault(); save({ department }) }}><input aria-label="Department" maxLength={80} placeholder="Department (optional)" value={department} onChange={e => setDepartment(e.target.value)} /><button className="button button-outline button-small" disabled={busy || department === (user.department || '')}>Save</button></form>
    {error && <small className="field-error">{error}</small>}
  </div>
}
function Dashboard({ user, mine, savedListings, saved, onSave, onOpen, onEdit, onResubmit, onSell, onPage, tab, setTab, onUserChange }) {
  const privacy = user.preferences
  const setPrivacy = async next => { try { onUserChange(await api.updateMe({ preferences: next })) } catch { /* toggles revert on reload */ } }
  const actionCount = mine.filter(needsAction).length
  return <main className="page-shell subpage-shell"><div className="page-title-row"><div><div className="eyebrow">YOUR CAMPUS ACCOUNT</div><h1>Your activity, <em>in one place.</em></h1><p>Keep track of listings, saved finds, and the next handover.</p></div><Button onClick={onSell}><Plus size={16} /> List an item</Button></div>
    <section className="profile-overview"><div className="profile-avatar">{user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : (user.name || 'Student').split(' ').map(x => x[0]).slice(0, 2).join('').toUpperCase()}</div><div className="profile-main"><h2>{user.name} <BadgeCheck size={17} /></h2><p>{user.email}{user.department ? ` · ${user.department}` : ''}</p><span className="verified-chip"><CheckCircle2 size={13} /> {user.roleLabel} · college email verified</span><ProfileEditor user={user} onSaved={onUserChange} /></div><div className="profile-stats"><div><strong>{mine.length}</strong><small>Your listings</small></div><div><strong>{saved.length}</strong><small>Saved items</small></div><div><strong>{mine.filter(p => p.status === 'Approved').length}</strong><small>Live listings</small></div></div></section>
    {actionCount > 0 && tab !== 'action' && <button className="action-banner" onClick={() => setTab('action')}><MessageSquareWarning size={18} /><span><b>{actionCount} listing{actionCount === 1 ? ' needs' : 's need'} your attention</b><small>A moderator left feedback or a listing was not approved. Open Action required to see the exact feedback.</small></span><ArrowRight size={16} /></button>}
    <div className="dashboard-layout"><aside className="dashboard-sidebar"><span className="sidebar-label">ACCOUNT</span><button className={tab === 'listings' ? 'side-nav-active' : ''} onClick={() => setTab('listings')}><Package size={17} /> My listings <span>{mine.length}</span></button><button className={tab === 'action' ? 'side-nav-active' : ''} onClick={() => setTab('action')}><MessageSquareWarning size={17} /> Action required <span className={actionCount ? 'count-alert' : ''}>{actionCount}</span></button><button className={tab === 'saved' ? 'side-nav-active' : ''} onClick={() => setTab('saved')}><Heart size={17} /> Saved items <span>{saved.length}</span></button><button onClick={() => onPage('transactions')}><Wallet size={17} /> Transactions</button><button className={tab === 'privacy' ? 'side-nav-active' : ''} onClick={() => setTab('privacy')}><Eye size={17} /> Privacy settings</button><div className="sidebar-note"><LockKeyhole size={16} /><p>Your contact details stay private by default.</p></div></aside><section className="dashboard-content">
      {tab === 'listings' && <><div className="content-heading"><div><h2>My listings</h2><p>Everything you have listed, with its current status. Editing a listing sends it through the check again.</p></div></div><MyListings listings={mine} onOpen={onOpen} onEdit={onEdit} onSell={onSell} EmptyState={EmptyState} /></>}
      {tab === 'action' && <><div className="content-heading"><div><h2>Action required</h2><p>Feedback from moderators and the automated check, exactly as written. Edit the listing to fix it, or resubmit it for review.</p></div></div><ActionRequired listings={mine} onEdit={onEdit} onResubmit={onResubmit} EmptyState={EmptyState} /></>}
      {tab === 'saved' && <><div className="content-heading"><div><h2>Saved items</h2><p>Your shortlist for later.</p></div></div>{saved.length ? <div className="saved-list">{savedListings.map(p => <div className="saved-row" key={p.id}><button className="saved-row-main" onClick={() => onOpen(p)}><img src={p.image} alt="" /><span><b>{p.title}</b><small>{p.category}</small><strong>{formatINR(p.price)}</strong></span></button><button className="icon-button" onClick={() => onSave(p.id)} aria-label={`Remove ${p.title} from saved items`}><Heart size={17} fill="currentColor" /></button></div>)}</div> : <EmptyState icon={Heart} title="No saved items" description="Tap the heart on a listing to keep it here." action="Browse marketplace" onAction={() => onPage('marketplace')} />}</>}
      {tab === 'privacy' && <><div className="content-heading"><div><h2>Privacy controls</h2><p>Choose what is visible to other community members.</p></div></div><div className="privacy-list"><div><span className="privacy-symbol"><EyeOff size={18} /></span><div><b>Show email on my profile</b><p>Keep your college email hidden unless you choose to share it.</p></div><button className={`switch ${privacy.showEmail ? 'switch-on' : ''}`} role="switch" aria-checked={privacy.showEmail} onClick={() => setPrivacy({ ...privacy, showEmail: !privacy.showEmail })}><span /></button></div><div><span className="privacy-symbol"><Heart size={18} /></span><div><b>Show my saved items</b><p>Your saved products are private by default.</p></div><button className={`switch ${privacy.showSaved ? 'switch-on' : ''}`} role="switch" aria-checked={privacy.showSaved} onClick={() => setPrivacy({ ...privacy, showSaved: !privacy.showSaved })}><span /></button></div><p className="privacy-disclaimer"><LockKeyhole size={15} /> Your email is never shown to buyers. These settings are saved to your account.</p></div></>}
    </section></div>
    <footer className="site-footer"><span>© 2026 BMS Loop</span><span>Keep useful things in use <Leaf size={14} /></span></footer>
  </main>
}
function Transactions({ transactions, onEditOffer, onCancel, onComplete, onPage }) {
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState(null)
  const [handoverOtp, setHandoverOtp] = useState('')
  const [error, setError] = useState('')
  const mine = transactions.filter(t => t.role === 'buyer')
  const handovers = transactions.filter(t => t.status !== 'cancelled')
  const confirmHandover = async e => {
    e.preventDefault()
    try {
      await onComplete(selected, handoverOtp)
      setNotice(`Handover confirmed for “${selected.listing.title}”. No payment is processed by BMS Loop.`)
      setSelected(null); setHandoverOtp(''); setError('')
    } catch (err) { setError(err.message) }
  }
  const statusLabel = t => (t.status === 'agreed' ? 'Under Agreement' : t.status === 'completed' ? 'Sold' : 'Rejected')
  return <main className="page-shell subpage-shell"><div className="page-title-row"><div><div className="eyebrow">AGREEMENTS & HANDOVERS</div><h1>Transactions, <em>made clearer.</em></h1><p>Keep the agreement, fee breakdown, and campus handover details together.</p></div><span className="demo-indicator"><span /> NO PAYMENTS YET</span></div>
    <div className="transaction-notice"><ShieldCheck size={19} /><div><b>How the planned escrow flow works</b><p>In production, payment would be held securely and released after buyer OTP confirmation. No payment or escrow account is connected yet; agreements and handovers are recorded on your account.</p></div></div>
    {notice && <div className="success-notice"><CheckCircle2 size={17} />{notice}</div>}
    <section className="transaction-section"><div className="content-heading"><div><h2>Your offers</h2><p>Offers you have made. Each one reserves the item for you.</p></div></div>
      {mine.length ? <div className="transaction-list">{mine.map(t => <article className="transaction-card" key={t.id}><img src={t.listing?.image || api.placeholderImage('Other')} alt="" /><div className="transaction-card-main"><b>{t.listing?.title}</b><span>Offer sent · {t.listing?.sellerName}</span><small>{t.message || 'No message added.'}</small></div><div className="transaction-card-price"><span>Your offer</span><strong>{formatINR(t.amount)}</strong><StatusBadge status={t.status === 'cancelled' ? 'Rejected' : statusLabel(t)} />{t.status === 'cancelled' && <small>Cancelled</small>}</div><div className="transaction-card-actions">{t.status === 'agreed' && <><Button variant="outline" onClick={() => onEditOffer(t)}>Edit offer</Button><Button variant="quiet" onClick={async () => { try { await onCancel(t); setNotice('Offer cancelled. The item is available again.') } catch (err) { setNotice(err.message) } }}>Cancel</Button></>}</div></article>)}</div> : <EmptyState icon={MessageCircle} title="No offers yet" description="Open a listing and make an offer to start a conversation." action="Browse marketplace" onAction={() => onPage('marketplace')} />}
    </section>
    <section className="transaction-section"><div className="content-heading"><div><h2>Handover tracker</h2><p>Items you are buying or selling that are ready for a campus handover.</p></div></div>
      {handovers.length ? <div className="handover-list">{handovers.map(t => <article className="handover-card" key={t.id}><div className="handover-product"><img src={t.listing?.image || api.placeholderImage('Other')} alt="" /><div><b>{t.listing?.title}</b><small>{t.role === 'buyer' ? `From ${t.listing?.sellerName}` : 'You are selling'} · {t.listing?.location}</small><StatusBadge status={statusLabel(t)} /></div></div><div className="handover-breakdown"><span>Agreed price <b>{formatINR(t.amount)}</b></span><span>Buyer fee ({demoFees.buyerPercent}%) <b>{formatINR(Math.round(t.amount * demoFees.buyerPercent / 100))}</b></span><span>Seller fee ({demoFees.sellerPercent}%) <b>{formatINR(Math.round(t.amount * demoFees.sellerPercent / 100))}</b></span><span className="breakdown-total">Illustrative total <b>{formatINR(t.amount + Math.round(t.amount * demoFees.buyerPercent / 100))}</b></span></div>{t.status === 'completed' ? <span className="completed-label"><CheckCircle2 size={16} /> Handover complete</span> : t.role === 'buyer' ? <Button onClick={() => { setSelected(t); setHandoverOtp(''); setError(''); setNotice('') }}><ScanLine size={16} /> Confirm handover</Button> : <span className="completed-label handover-code-label"><Clock3 size={16} /> Handover code: <b className="handover-code">{t.handoverCode || '------'}</b><small>Show this to the buyer only when you hand over the item.</small></span>}</article>)}</div> : <EmptyState icon={ClipboardCheck} title="No active handovers" description="Once an offer is agreed, it will appear here." />}
    </section>
    {selected && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSelected(null) }}><section className="modal-panel offer-modal" role="dialog" aria-modal="true" aria-labelledby="handover-title"><button className="modal-close" onClick={() => setSelected(null)} aria-label="Close handover"><X size={19} /></button><span className="modal-kicker"><ScanLine size={16} /> BUYER CONFIRMATION</span><h2 id="handover-title">Confirm the handover.</h2><p className="muted">The seller sees a 6-digit code on their Transactions page. Ask for it only after you have received and checked the item.</p><form onSubmit={confirmHandover}><Field label="Handover code from the seller" error={error} hint="Entering the code marks the item as sold."><input value={handoverOtp} onChange={e => { setHandoverOtp(e.target.value.replace(/\D/g, '').slice(0, 6)); setError('') }} inputMode="numeric" maxLength={6} placeholder="6-digit code" required /></Field><Button type="submit" className="full-width"><CheckCheck size={16} /> Confirm handover</Button></form></section></div>}
    <footer className="site-footer"><span>© 2026 BMS Loop</span><span>Keep useful things in use <Leaf size={14} /></span></footer>
  </main>
}
const AI_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'Not allowed', label: 'Not allowed', icon: ShieldAlert },
  { id: 'Requires further verification', label: 'Needs verification', icon: ShieldQuestion },
  { id: 'Allowed', label: 'Allowed', icon: ShieldCheck },
  { id: 'none', label: 'Not analysed' },
]
const aiClass = p => (p.verification?.state === 'done' && p.verification.result ? p.verification.result.classification : 'none')
const ADMIN_TABS = {
  pending: { label: 'Manual review', statuses: ['Pending Review'], empty: 'Listings the automated check could not approve or reject appear here.' },
  waiting: { label: 'Waiting on seller', statuses: ['Changes Requested'], empty: 'Listings where you requested changes appear here until the seller resubmits.' },
  other: { label: 'Published & rejected', statuses: ['Approved', 'Rejected', 'Under Agreement', 'Sold'], empty: 'Published or rejected listings appear here.' },
}
function Admin({ user, data, onTab, onLoadMore, onDecide, onRerun, onRefresh, service }) {
  const [filter, setFilter] = useState('all')
  const [message, setMessage] = useState('')
  const [pendingDecision, setPendingDecision] = useState(null)
  const [cardError, setCardError] = useState({})
  if (user.role !== 'admin') return <main className="page-shell subpage-shell"><EmptyState icon={LockKeyhole} title="Moderators only" description="This account is not a moderator. An administrator can grant the role." /></main>
  const tab = data.tab
  const counts = data.counts || {}
  const count = key => ADMIN_TABS[key].statuses.reduce((sum, st) => sum + (counts[st] || 0), 0)
  const base = data.listings
  const queue = filter === 'all' ? base : base.filter(p => aiClass(p) === filter)
  const commit = async (product, decision, details = {}) => {
    const updated = await onDecide(product, decision, details)
    setPendingDecision(null)
    const override = updated.lastModeratorDecision?.override
    setMessage(`“${product.title}” ${DECISIONS[decision].past}${override ? ' (automated result overridden)' : ''}. ${decision === 'approve' ? '' : 'The seller has been notified and can see your message in Action required. '}Recorded in the audit log.`)
  }
  const choose = async (product, decision) => {
    setCardError(old => ({ ...old, [product.id]: '' }))
    const result = product.verification?.state === 'done' && product.verification.revision === product.revision ? product.verification.result : null
    if (decision === 'approve' && result?.classification === 'Allowed') {
      try { await commit(product, decision) } catch (err) { setCardError(old => ({ ...old, [product.id]: err.message })) }
    } else setPendingDecision({ id: product.id, decision })
  }
  const imageOn = service.state === 'online' && service.engine?.components?.image_recognition?.active
  return <main className="page-shell subpage-shell"><div className="page-title-row"><div><div className="eyebrow">TRUST & SAFETY</div><h1>Moderation <em>desk.</em></h1><p>Allowed listings with matching photos are published automatically and Not allowed listings are rejected automatically. Everything else waits here. You can override any automatic action.</p></div><Button variant="outline" onClick={onRefresh} disabled={data.loading}>{data.loading ? <LoaderCircle size={15} className="spin" /> : <RefreshCw size={15} />} Refresh</Button></div>
    {service.state === 'offline'
      ? <div className="admin-warning admin-warning-offline"><WifiOff size={18} /><div><b>Server or database unavailable</b><p>{service.error || 'The API could not be reached.'}</p></div></div>
      : service.state === 'online' && <div className={`admin-warning ${imageOn ? '' : 'admin-warning-offline'}`}>{imageOn ? <Sparkles size={18} /> : <AlertTriangle size={18} />}<div><b>{service.engine.label}</b><p>{imageOn
        ? `Photos are recognised by ${service.engine.components.image_recognition.model} without seeing the listing text, then compared with the title, description and category. Models are used zero-shot, not trained on BMS Loop data.`
        : 'No model key is configured on the server, so photos cannot be verified. Listings with photos cannot be approved automatically and will all wait here; clearly prohibited text is still rejected automatically.'} Confidence is an estimate for one listing, not a measured accuracy. Policy {service.engine.policy_version}.</p></div></div>}
    {message && <div className="success-notice"><CheckCircle2 size={17} />{message}<button onClick={() => setMessage('')} aria-label="Dismiss message"><X size={15} /></button></div>}
    <div className="admin-stats"><div><span>Awaiting manual review</span><strong>{count('pending')}</strong><small><Clock3 size={13} /> Needs attention</small></div><div><span>Waiting on seller</span><strong>{count('waiting')}</strong><small><MessageSquareWarning size={13} /> Changes requested</small></div><div><span>Published listings</span><strong>{counts.Approved || 0}</strong><small><CheckCircle2 size={13} /> Visible in marketplace</small></div></div>
    <div className="admin-tabs">{Object.entries(ADMIN_TABS).map(([key, t]) => <button key={key} className={tab === key ? 'admin-tab-active' : ''} onClick={() => { onTab(key); setFilter('all') }}>{t.label}{key !== 'other' && <span>{count(key)}</span>}</button>)}</div>
    <div className="ai-filter-row" role="group" aria-label="Filter by automated result"><span>Automated result:</span>{AI_FILTERS.map(({ id, label, icon: Icon }) => <button key={id} className={`ai-filter ${filter === id ? 'ai-filter-active' : ''} ${CLASSIFICATIONS[id] ? `ai-filter-${CLASSIFICATIONS[id].key}` : ''}`} aria-pressed={filter === id} onClick={() => setFilter(id)}>{Icon && <Icon size={12} />}{label} <b>{id === 'all' ? base.length : base.filter(p => aiClass(p) === id).length}</b></button>)}</div>
    {queue.length ? <div className="moderation-list">{queue.map(p => {
      const result = p.verification?.state === 'done' ? p.verification.result : null
      const lastHuman = p.lastModeratorDecision
      const latestRevision = p.revisions?.at(-1)
      const own = p.ownerEmail === user.email
      const canDecide = ['Pending Review', 'Approved', 'Rejected', 'Changes Requested'].includes(p.status) && !p.checking && !own
      return <article className={`moderation-card moderation-card-${result ? CLASSIFICATIONS[result.classification].key : 'none'}`} key={p.id}>
        <div className="moderation-photos">{p.images.length ? p.images.map((src, i) => <img key={src} src={src} alt={`${p.title}, photo ${i + 1}`} />) : <div className="moderation-no-photo"><Images size={20} /><span>No photo</span></div>}</div>
        <div className="moderation-main"><div className="moderation-top"><span className="product-category">{p.category}</span><StatusBadge status={p.status} /></div><h3>{p.title}</h3><p>{p.description}</p><div className="moderation-meta"><span><UserRound size={14} /> {p.seller} · {p.ownerEmail}</span><span><Tag size={14} /> {formatINR(p.price)}{p.originalPrice ? ` (orig. ${formatINR(p.originalPrice)})` : ''}</span><span><BadgeCheck size={14} /> {p.condition}</span><span><MapPin size={14} /> {p.location}</span></div>
          {p.revision > 1 && <p className="revision-badge">Version {p.revision} · {latestRevision?.kind === 'resubmitted' ? 'resubmitted without changes' : 'edited by the seller'}{latestRevision?.sellerNote ? <> — seller says: “{latestRevision.sellerNote}”</> : ''}</p>}
          {lastHuman && <p className="last-decision">Last moderator decision: <b>{DECISIONS[lastHuman.action]?.past}</b> by {lastHuman.moderatorEmail} on version {lastHuman.revision}{lastHuman.override ? ' (override)' : ''}{lastHuman.note ? ` — “${lastHuman.note}”` : ''}</p>}
        </div>
        <div className="moderation-actions">
          {own && <small className="ai-muted">Your own listing — another moderator must review it.</small>}
          {canDecide && p.status !== 'Approved' && <Button onClick={() => choose(p, 'approve')}><Check size={15} /> Approve</Button>}
          {canDecide && <Button variant="outline" onClick={() => choose(p, 'request_changes')}><MessageSquareWarning size={15} /> Request changes</Button>}
          {canDecide && p.status !== 'Rejected' && <Button variant="outline" onClick={() => choose(p, 'reject')}><X size={15} /> Reject</Button>}
        </div>
        {cardError[p.id] && <p className="form-error moderation-error"><AlertTriangle size={15} /> {cardError[p.id]}</p>}
        {pendingDecision?.id === p.id && <DecisionForm product={p} decision={pendingDecision.decision} onCancel={() => setPendingDecision(null)} onConfirm={details => commit(p, pendingDecision.decision, details)} />}
        <RevisionDiff listing={p} />
        {p.feedback?.length > 0 && <div className="moderation-feedback"><b>Feedback sent to the seller</b><FeedbackThread feedback={p.feedback} showModerator /></div>}
        <VerificationPanel product={p} onRerun={onRerun} />
      </article>
    })}{data.nextCursor && <div className="load-more"><Button variant="outline" onClick={onLoadMore} disabled={data.loading}>Load more</Button></div>}</div> : data.loading ? <div className="load-more"><LoaderCircle size={20} className="spin" /></div> : <EmptyState icon={ClipboardCheck} title={filter !== 'all' ? 'Nothing matches this filter' : 'Nothing here'} description={filter !== 'all' ? 'Choose a different filter.' : ADMIN_TABS[tab].empty} />}
    <footer className="site-footer"><span>© 2026 BMS Loop </span><span>Review carefully. Keep the campus trusted. <ShieldCheck size={14} /></span></footer>
  </main>
}
function Toast({ toast, onClose }) {
  useEffect(() => {
    if (!toast) return undefined
    const timer = window.setTimeout(onClose, Math.min(12000, Math.max(3500, String(toast).length * 60)))
    return () => window.clearTimeout(timer)
  }, [toast, onClose])
  if (!toast) return null
  return <div className="toast-message" role="status"><CheckCircle2 size={18} /><span>{toast}</span><button onClick={onClose} aria-label="Dismiss notification"><X size={15} /></button></div>
}
export default function App() {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth()
  const [user, setUser] = useState(null)
  const [authError, setAuthError] = useState('')
  const [market, setMarket] = useState({ items: [], total: null, nextCursor: null, loading: true, error: '', query: null })
  const [mine, setMine] = useState([])
  const [savedListings, setSavedListings] = useState([])
  const [transactions, setTransactions] = useState([])
  const [notifications, setNotifications] = useState({ notifications: [], unread: 0 })
  const [adminData, setAdminData] = useState({ tab: 'pending', listings: [], nextCursor: null, counts: {}, loading: false })
  const [page, setPage] = useState('marketplace')
  const [dashTab, setDashTab] = useState('listings')
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('All items')
  const [sort, setSort] = useState('recommended')
  const [selectedProduct, setSelectedProduct] = useState(null)
  const [offerDraft, setOfferDraft] = useState(null)
  const [formListing, setFormListing] = useState(undefined) // undefined = closed, null = new, object = edit
  const [mobileOpen, setMobileOpen] = useState(false)
  const [toast, setToast] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [service, setService] = useState({ state: 'checking' })
  const showToast = message => setToast(message)
  api.setTokenProvider(() => (isSignedIn ? getToken() : Promise.resolve(null)))

  // The Clerk session identifies the person; the account itself (role,
  // profile, saved items) comes from MongoDB via /api/me.
  useEffect(() => {
    if (!isLoaded) return
    if (!isSignedIn) { setUser(null); return }
    api.fetchMe().then(u => { setUser(u); setAuthError('') }).catch(err => setAuthError(err.message))
  }, [isLoaded, isSignedIn])

  const saved = user?.savedListingIds || []
  const loadMarket = async (query, cursor = null) => {
    setMarket(old => ({ ...old, loading: true, error: '', ...(cursor ? {} : { query }) }))
    try {
      const sortParam = query.sort === 'price-low' || query.sort === 'price-high' ? query.sort : undefined
      const r = await api.fetchMarket({ ...query, sort: sortParam, limit: 24 }, cursor)
      setMarket(old => ({ items: cursor ? [...old.items, ...r.listings] : r.listings, total: r.total ?? old.total, nextCursor: r.nextCursor, loading: false, error: '', query: cursor ? old.query : query }))
    } catch (err) { setMarket(old => ({ ...old, loading: false, error: err.message })) }
  }
  const refreshMine = async () => { try { setMine(await api.fetchMyListings()) } catch { /* shown via other calls */ } }
  const refreshNotifications = async () => { try { setNotifications(await api.fetchNotifications()) } catch { /* ignore */ } }
  const refreshTransactions = async () => { try { setTransactions(await api.fetchTransactions()) } catch { /* ignore */ } }
  const refreshAdmin = async (tab = adminData.tab) => {
    if (user?.role !== 'admin') return
    setAdminData(old => ({ ...old, tab, loading: true, ...(old.tab !== tab ? { listings: [] } : {}) }))
    try {
      const [r, health] = await Promise.all([api.fetchAdminListings(tab), api.fetchHealth().catch(() => null)])
      setAdminData({ tab, listings: r.listings, nextCursor: r.nextCursor, counts: r.counts, loading: false })
      setService(health?.ok ? { state: 'online', ...health } : { state: 'offline', error: 'The database is unavailable.' })
    } catch (err) { setAdminData(old => ({ ...old, loading: false })); setService({ state: 'offline', error: err.message }) }
  }
  const loadMoreAdmin = async () => {
    setAdminData(old => ({ ...old, loading: true }))
    try {
      const r = await api.fetchAdminListings(adminData.tab, adminData.nextCursor)
      setAdminData(old => ({ ...old, listings: [...old.listings, ...r.listings], nextCursor: r.nextCursor, counts: r.counts, loading: false }))
    } catch { setAdminData(old => ({ ...old, loading: false })) }
  }
  const refreshAll = () => Promise.all([refreshMine(), refreshNotifications(), refreshTransactions(), market.query ? loadMarket(market.query) : null])

  useEffect(() => { if (user) { refreshMine(); refreshNotifications(); refreshTransactions() } }, [user?.id])
  useEffect(() => { if (user && page === 'dashboard' && dashTab === 'saved') api.fetchSaved().then(setSavedListings).catch(() => {}) }, [user?.id, page, dashTab, saved.length])
  useEffect(() => {
    if (!user) return undefined
    if (page === 'admin') refreshAdmin()
    // Keep in step with changes made elsewhere (moderators, other devices).
    const timer = window.setInterval(() => { refreshNotifications(); if (page === 'dashboard') refreshMine(); if (page === 'admin') refreshAdmin() }, 30000)
    return () => window.clearInterval(timer)
  }, [page, user?.id])

  const handleSave = async id => {
    const isSaved = saved.includes(id)
    try {
      setUser(await api.setSaved(id, !isSaved))
      showToast(isSaved ? 'Removed from saved items.' : 'Added to saved items.')
    } catch (err) { showToast(err.message) }
  }
  const outcomeMessage = (listing, mode) => {
    const prefix = mode === 'edited' ? 'Changes saved. ' : mode === 'resubmitted' ? 'Resubmitted. ' : ''
    if (listing.status === 'Approved') return `${prefix}Your listing passed the check and is now live in the marketplace.`
    if (listing.status === 'Rejected') return `${prefix}Your listing was not approved: ${listing.feedback?.at(-1)?.message || 'see Action required.'}`
    return `${prefix}Your listing needs a manual check. A moderator will review it; you can follow it under My activity.`
  }
  const handleSaved = async (listing, mode) => {
    setFormListing(undefined)
    setSelectedProduct(null)
    showToast(outcomeMessage(listing, mode))
    setPage('dashboard')
    setDashTab(listing.status === 'Rejected' || listing.status === 'Changes Requested' ? 'action' : 'listings')
    await refreshAll()
  }
  const handleResubmit = async (listing, note) => {
    const updated = await api.resubmitListing(listing.id, note, listing.revision)
    showToast(outcomeMessage(updated, 'resubmitted'))
    await refreshAll()
    if (updated.status !== 'Rejected') setDashTab('listings')
  }
  const handleDecision = async (product, decision, { note = '', category: violation = null } = {}) => {
    const updated = await api.decideListing(product.id, decision, note, violation, product.revision, `dec-${api.newRequestId()}`)
    await refreshAdmin()
    return updated
  }
  const handleRerun = async product => {
    try {
      const updated = await api.reverifyListing(product.id)
      showToast(`Analysis complete: ${updated.verification?.result?.classification || 'see the result'}.`)
    } catch (err) { showToast(err.message) }
    await refreshAdmin()
  }
  const handleOffer = async ({ product, existing, amount, message, idempotencyKey }) => {
    if (existing) await api.updateOffer(existing.id, amount, message)
    else await api.createOffer(product.id, amount, message, idempotencyKey)
    showToast(existing ? 'Offer updated.' : 'Offer sent. The item is reserved for you and the seller has been notified.')
    setPage('transactions')
    await refreshAll()
  }
  const openNotification = async n => {
    if (n.type?.startsWith('offer') || n.type === 'handover_completed') setPage('transactions')
    else { setPage('dashboard'); setDashTab(n.type === 'moderator_request_changes' || n.type?.endsWith('rejected') || n.type === 'moderator_reject' ? 'action' : 'listings') }
  }
  const logout = async () => {
    await signOut().catch(() => {})
    setUser(null); setMine([]); setTransactions([]); setNotifications({ notifications: [], unread: 0 })
    setPage('marketplace'); setSearch('')
  }

  if (!isLoaded || (isSignedIn && !user && !authError)) return <main className="auth-loading"><LoaderCircle size={22} className="spin" /> Loading BMS Loop…</main>
  if (!isSignedIn) return <><AuthScreen /><Toast toast={toast} onClose={() => setToast('')} /></>
  if (authError) return <main className="auth-loading auth-blocked"><AlertTriangle size={22} /><div><b>We couldn't open your account</b><p>{authError}</p><Button variant="outline" onClick={logout}>Sign out</Button></div></main>
  const actionCount = mine.filter(needsAction).length
  return <div className="app">
    <Header page={page} setPage={setPage} user={user} onOpenSell={() => setFormListing(null)} mobileOpen={mobileOpen} setMobileOpen={setMobileOpen} actionCount={actionCount} notifications={notifications} onNotificationsOpen={refreshNotifications} onNotificationsRead={async () => { await api.markNotificationsRead(); refreshNotifications() }} onNotificationSelect={openNotification} />
    {page === 'marketplace' && <Marketplace market={market} onQuery={loadMarket} onLoadMore={() => loadMarket(market.query, market.nextCursor)} saved={saved} onSave={handleSave} onOpen={setSelectedProduct} onSell={() => setFormListing(null)} search={search} setSearch={setSearch} category={category} setCategory={setCategory} sort={sort} setSort={setSort} />}
    {page === 'dashboard' && <Dashboard user={user} mine={mine} savedListings={savedListings} saved={saved} onSave={handleSave} onOpen={setSelectedProduct} onEdit={p => setFormListing(mine.find(x => x.id === p.id) || p)} onResubmit={handleResubmit} onSell={() => setFormListing(null)} onPage={setPage} tab={dashTab} setTab={setDashTab} onUserChange={setUser} />}
    {page === 'transactions' && <Transactions transactions={transactions} onEditOffer={t => setOfferDraft({ product: { id: t.listingId, title: t.listing.title, price: t.listing.price }, existing: t })} onCancel={async t => { await api.cancelOffer(t.id); await refreshAll() }} onComplete={async (t, code) => { await api.completeHandover(t.id, code); await refreshAll() }} onPage={setPage} />}
    {page === 'admin' && <Admin user={user} data={adminData} onTab={tab => refreshAdmin(tab)} onLoadMore={loadMoreAdmin} onDecide={handleDecision} onRerun={handleRerun} onRefresh={() => refreshAdmin()} service={service} />}
    <button className="account-menu-button" onClick={() => setMenuOpen(true)}><Settings2 size={15} /> Account</button>
    {menuOpen && <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setMenuOpen(false) }}><section className="modal-panel offer-modal" role="dialog" aria-modal="true" aria-labelledby="account-title"><button className="modal-close" onClick={() => setMenuOpen(false)} aria-label="Close account menu"><X size={19} /></button><span className="modal-kicker"><Settings2 size={16} /> ACCOUNT</span><h2 id="account-title">{user.name}</h2><p className="muted">Signed in as <b>{user.email}</b> · {user.roleLabel}.</p><div className="demo-control-row"><div><b>Sign out</b><small>Your listings, saved items and offers stay on your account.</small></div><Button variant="quiet" onClick={() => { setMenuOpen(false); logout() }}><LogOut size={15} /> Sign out</Button></div></section></div>}
    <ProductModal product={selectedProduct} onClose={() => setSelectedProduct(null)} onNegotiate={p => { setSelectedProduct(null); setOfferDraft({ product: p, existing: null }) }} onEdit={p => { setSelectedProduct(null); setFormListing(mine.find(x => x.id === p.id) || p) }} saved={selectedProduct ? saved.includes(selectedProduct.id) : false} onSave={handleSave} />
    {offerDraft && <OfferModal product={offerDraft.product} existing={offerDraft.existing} onClose={() => setOfferDraft(null)} onSubmit={handleOffer} />}
    {formListing !== undefined && <ListingForm listing={formListing} onClose={() => setFormListing(undefined)} onSaved={handleSaved} />}
    <Toast toast={toast} onClose={() => setToast('')} />
  </div>
}
