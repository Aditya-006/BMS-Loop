// Sign-in with a college email and a one-time code, using Clerk.
// Same screens as before (email -> code); Clerk now sends and checks the code,
// and creates the session. New addresses are signed up in the same flow.
// The server separately enforces @bmsce.ac.in and a verified email.

import { useState } from 'react'
import { useSignIn, useSignUp } from '@clerk/react'
import { ArrowLeft, ArrowRight, BadgeCheck, Handshake, LockKeyhole, Recycle, ShieldCheck } from 'lucide-react'
import { Button, Field } from './ui'

const DOMAIN = import.meta.env.VITE_ALLOWED_EMAIL_DOMAIN || 'bmsce.ac.in'
const errorInfo = error => {
  const first = error?.errors?.[0] || error
  return { code: first?.code || '', message: first?.longMessage || first?.message || error?.message || 'Something went wrong. Try again.' }
}

export function AuthScreen() {
  const { signIn } = useSignIn()
  const { signUp } = useSignUp()
  const [email, setEmail] = useState('')
  const [step, setStep] = useState('email')
  const [otp, setOtp] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [isNew, setIsNew] = useState(false)
  const finish = { navigate: () => {} } // single-page app: the session change re-renders App

  const submitEmail = async e => {
    e.preventDefault()
    const normalized = email.trim().toLowerCase()
    if (!new RegExp(`^[^\\s@]+@${DOMAIN.replace(/\./g, '\\.')}$`).test(normalized)) { setError(`Use your college email address ending in @${DOMAIN}.`); return }
    setBusy(true)
    setError('')
    try {
      const created = await signIn.create({ identifier: normalized, signUpIfMissing: true })
      if (created?.error) throw created.error
      const sent = await signIn.emailCode.sendCode()
      if (sent?.error) throw sent.error
      setEmail(normalized)
      setStep('otp')
    } catch (err) { setError(errorInfo(err).message) } finally { setBusy(false) }
  }

  const submitOtp = async e => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const verified = await signIn.emailCode.verifyCode({ code: otp.trim() })
      // No account yet: Clerk verified the email and marks the sign-in as
      // transferable (signIn.isTransferable); move the attempt to sign-up.
      const transferable = signIn.isTransferable || errorInfo(verified?.error).code === 'sign_up_if_missing_transfer'
      if (verified?.error && !transferable) throw verified.error
      if (transferable) {
        setIsNew(true)
        const [firstName, ...rest] = name.trim().split(/\s+/)
        const transferred = await signUp.create({ transfer: true, ...(firstName ? { firstName, lastName: rest.join(' ') || undefined } : {}) })
        if (transferred?.error) throw transferred.error
        if (signUp.status !== 'complete') throw new Error('Add your name to finish creating your account.')
        await signUp.finalize(finish)
        return
      }
      if (signIn.status === 'complete') await signIn.finalize(finish)
      else throw new Error('Additional verification is required for this account.')
    } catch (err) { setError(errorInfo(err).message); setBusy(false) }
  }

  const resend = async () => {
    setError('')
    const sent = await signIn.emailCode.sendCode()
    if (sent?.error) setError(errorInfo(sent.error).message)
  }

  return <main className="auth-layout">
    <section className="auth-brand-panel">
      <button className="brand brand-on-dark" onClick={() => { setStep('email'); setError('') }}><span className="brand-mark"><Recycle size={21} /></span><span className="brand-wordmark">BMS <b>Loop</b><small>THE CAMPUS EXCHANGE</small></span></button>
      <div className="auth-panel-copy"><span className="eyebrow eyebrow-light">A BETTER WAY TO PASS IT ON</span><h1>Your campus has<br />more to <em>give.</em></h1><p>A trusted place for the BMSCE community to find, share, and rehome everyday essentials.</p><div className="auth-panel-note"><ShieldCheck size={18} /><span><b>One campus community</b><small>Access starts with a BMSCE email address.</small></span></div></div>
      <div className="auth-panel-bottom"><span>BUILT AROUND SDG 12</span><span>Reuse · Rehome · Repeat</span></div>
      <div className="auth-decoration auth-decoration-one"></div><div className="auth-decoration auth-decoration-two"></div>
    </section>
    <section className="auth-form-panel">
      <div className="auth-form-wrap">
        <div className="auth-form-top"><span className="mini-lock"><LockKeyhole size={17} /></span><span>THE BMSCE COMMUNITY</span></div>
        {step === 'email' ? <>
          <div className="auth-heading"><h2>Welcome to<br /><em>your campus loop.</em></h2><p>Sign in with your college email to continue to the marketplace.</p></div>
          <form onSubmit={submitEmail} noValidate>
            <Field label="BMSCE email address" error={error} hint={`Only addresses ending in @${DOMAIN} are eligible.`}><input type="email" autoComplete="email" placeholder={`you@${DOMAIN}`} value={email} onChange={e => { setEmail(e.target.value); setError('') }} required /></Field>
            <Button type="submit" className="auth-submit" disabled={busy}>Continue with college email <ArrowRight size={17} /></Button>
          </form>
          <div className="auth-divider"><span></span>WHY CAMPUS-ONLY?<span></span></div>
          <div className="auth-benefits"><div><BadgeCheck size={17} /><span><b>Community eligibility</b><small>Designed for BMSCE students and faculty.</small></span></div><div><Handshake size={17} /><span><b>Meet on campus</b><small>Make handovers easier to coordinate.</small></span></div></div>
        </> : <>
          <button className="back-link" onClick={() => { setStep('email'); setError(''); setOtp('') }}><ArrowLeft size={15} /> Change email address</button>
          <div className="auth-heading"><h2>Check it's <em>you.</em></h2><p>We emailed a 6-digit code to <b>{email}</b>.</p></div>
          <form onSubmit={submitOtp} noValidate>
            <Field label="Your name" hint={isNew ? 'Needed to create your account.' : 'Only needed the first time you sign in.'}><input autoComplete="name" placeholder="How should we address you?" value={name} onChange={e => setName(e.target.value)} /></Field>
            <Field label="6-digit verification code" error={error}><input inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="Code from your email" value={otp} onChange={e => { setOtp(e.target.value.replace(/\D/g, '').slice(0, 6)); setError('') }} required /></Field>
            <Button type="submit" className="auth-submit" disabled={busy || otp.length < 6}>Verify and enter <ArrowRight size={17} /></Button>
            <button type="button" className="text-button resend-code" onClick={resend}>Didn't get it? Send a new code</button>
          </form>
        </>}
        <div id="clerk-captcha" />
        <p className="auth-legal"><LockKeyhole size={13} /> Codes are sent by our sign-in provider. We never ask for a password.</p>
      </div>
    </section>
  </main>
}
