// Small shared building blocks (moved out of App.jsx so the listing form,
// seller feedback and moderation components can reuse them).

export function StatusBadge({ status }) {
  const className = status === 'Approved' ? 'status-available'
    : status === 'Under Agreement' ? 'status-agreement'
    : status === 'Sold' ? 'status-sold'
    : status === 'Pending Review' ? 'status-pending'
    : status === 'Changes Requested' ? 'status-info'
    : 'status-rejected'
  return <span className={`status-badge ${className}`}><span />{status}</span>
}
export function Button({ children, variant = 'primary', className = '', ...props }) {
  return <button className={`button button-${variant} ${className}`} {...props}>{children}</button>
}
export function Field({ label, hint, error, children, className = '' }) {
  return <div className={`field ${className}`}><label>{label}</label>{children}{hint && !error && <small className="field-hint">{hint}</small>}{error && <small className="field-error">{error}</small>}</div>
}
