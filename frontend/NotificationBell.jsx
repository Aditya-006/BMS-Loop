import { useEffect, useRef, useState } from 'react'
import { Bell, CheckCheck } from 'lucide-react'
import { formatWhen } from './api'

export function NotificationBell({ data, onOpen, onMarkRead, onSelect }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const close = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const unread = data?.unread || 0
  return <div className="notify" ref={ref}>
    <button className="icon-button notify-button" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} aria-expanded={open} onClick={() => { setOpen(!open); if (!open) onOpen() }}>
      <Bell size={18} />{unread > 0 && <span className="notify-count">{unread > 9 ? '9+' : unread}</span>}
    </button>
    {open && <div className="notify-panel" role="dialog" aria-label="Notifications">
      <div className="notify-head"><b>Notifications</b>{unread > 0 && <button className="ai-link" onClick={onMarkRead}><CheckCheck size={12} /> Mark all read</button>}</div>
      {data?.notifications?.length ? <ul>{data.notifications.map(n => <li key={n.id} className={n.read ? '' : 'notify-unread'}><button onClick={() => { setOpen(false); onSelect(n) }}><b>{n.title}</b>{n.message && <span>{n.message}</span>}<time>{formatWhen(n.at)}</time></button></li>)}</ul> : <p className="notify-empty">Nothing yet. Updates about your listings and offers appear here.</p>}
    </div>}
  </div>
}
