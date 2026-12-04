/**
 * A form the loan team asked for, filled and signed without printing (Dec 3).
 * Step 1 asks only what the lender and the application don't already know, with a live preview of the real form.
 * Step 2 is the typed signature. HomeDeed writes the signed PDF; the borrower can download their own copy.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError, formPreview, signedFormUrl, type FormQuestion, type LenderForm } from "./api";

type Props = { app: string; loan: string; requestId: string; lender: string; onClose: () => void; onSent: (note: string) => void };
const errorText = (e: unknown) => e instanceof ApiError || e instanceof Error ? e.message : "That didn't work. Please try again.";
/** A question asked only after a certain choice (such as the FHA amount after FHA) shows only once that choice is made. */
/** Saved answers, plus details filled in from the application (such as the property address) where nothing is saved yet. */
const startingAnswers = (f: LenderForm) => {
  const start: Record<string, string> = { ...(f.answers ?? {}) };
  for (const q of f.questions) if (q.default && !start[q.id]) start[q.id] = q.default;
  return start;
};

export const applies = (q: FormQuestion, all: FormQuestion[], answers: Record<string, string>) => {
  if (!q.when) return true;
  const group = all.find(g => g.kind === "choice" && g.options?.some(o => o.box === q.when));
  return !!group && answers[group.id] === q.when;
};
const initialsOf = (name: string) => name.split(/\s+/).filter(p => /^[A-Za-z]/.test(p)).map(p => p[0].toUpperCase()).join("").slice(0, 4);

export function FillAndSign({ app, loan, requestId, lender, onClose, onSent }: Props) {
  const [form, setForm] = useState<LenderForm | null>(null);
  const [loadError, setLoadError] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [step, setStep] = useState<"answer" | "sign" | "done">("answer");
  const [name, setName] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [flagged, setFlagged] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  // Once signed, closing tells the panel (which then refreshes and drops this request from To send).
  const finish = () => { if (note) onSent(note); else onClose(); };
  const latest = useRef(finish);
  latest.current = finish;
  useEffect(() => {
    api.lenderForm(app, loan, requestId).then(f => {
      setForm(f); setName(f.your_name); setAnswers(startingAnswers(f));
      if (f.phase === "signing") setStep("sign");
    }).catch(e => setLoadError(errorText(e)));
    close.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") latest.current(); };
    window.addEventListener("keydown", key);
    const body = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", key); document.body.style.overflow = body; };
  }, [app, loan, requestId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const twoStep = form?.flow === "review", signing = form?.phase === "signing";
  const missing = (form?.questions ?? []).filter(q => q.required && applies(q, form!.questions, answers) && !(answers[q.id] ?? "").trim());
  async function sendAnswers() {
    setBusy(true); setError("");
    try {
      const result = await api.answerLenderForm(app, loan, requestId, answers);
      setNote(result.status === "sent_email_failed" ? `Answers for ${form!.title} sent. The email to your loan team could not be delivered.` : `Answers for ${form!.title} sent to ${lender}.`);
      setStep("done");
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function flag(reason: string) {
    setBusy(true); setError("");
    try { await api.flagLenderForm(app, loan, requestId, reason); setFlagged(true); setNote(`Sent to ${lender}. They'll fix ${form!.title} and send it back for you to sign.`); setStep("done"); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function sign() {
    setBusy(true); setError("");
    try {
      const result = await api.signLenderForm(app, loan, requestId, { answers, signer: name.trim(), consent });
      setNote(result.status === "sent_email_failed" ? `${form!.title} signed and sent. The email to your loan team could not be delivered.` : `${form!.title} signed and sent to ${lender}.`);
      setStep("done");
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  return createPortal(
    <div className="ff-layer" role="dialog" aria-modal="true" aria-labelledby="ff-title">
      <header className="ff-top">
        <div className="ff-titles"><small>{lender} asked you to {twoStep && !signing ? "answer a few questions" : "fill and sign"}</small><h2 id="ff-title">{form?.title ?? "Loading the form…"}</h2></div>
        {step !== "done" && <ol className="ff-steps" aria-label="Steps">
          <li className={step === "answer" ? "on" : "done"}><i>1</i>{twoStep ? "Your answers" : "Answer"}</li>
          <li className={step === "sign" ? "on" : ""}><i>2</i>Review and sign</li></ol>}
        <button ref={close} type="button" className="ff-x" aria-label="Close" disabled={busy} onClick={finish}>×</button>
      </header>
      {loadError ? <div className="ff-body one"><p className="lt-error" role="alert">{loadError}</p></div>
        : !form ? <div className="ff-body one"><p className="ff-muted" role="status">Loading the form…</p></div>
        : step === "done" ? <Done form={form} app={app} loan={loan} requestId={requestId} lender={lender} onClose={finish} note={(twoStep && !signing) || flagged ? note : ""} />
        : <div className="ff-body">
            <div className="ff-main">
              {form.status === "rejected" && form.reason && <p className="ff-back" role="status"><b>Your loan team sent this back:</b> "{form.reason}" Fill it in again and sign.</p>}
              {form.returned_reason && step === "answer" && <p className="ff-back" role="status"><b>Your loan team asked you to update your answers:</b> "{form.returned_reason}"</p>}
              {twoStep && step === "answer" && <p className="ff-muted">You'll sign after {lender} adds their part. You can review the whole form first.</p>}
              {step === "answer" ? <AnswerStep form={form} answers={answers} setAnswers={setAnswers} name={name} />
                : <SignStep form={form} answers={answers} name={name} setName={setName} consent={consent} setConsent={setConsent} onEdit={signing ? undefined : () => setStep("answer")} />}
              {error && <p className="lt-error" role="alert">{error}</p>}
              <div className="ff-actions">
                {step === "answer" ? <>
                  <button type="button" className="lt-b" onClick={onClose}>Finish later</button>
                  {twoStep ? <button type="button" className="lt-b p" disabled={busy || missing.length > 0} onClick={() => void sendAnswers()}>{busy ? "Sending…" : "Send my answers"}</button>
                    : <button type="button" className="lt-b p" disabled={missing.length > 0} onClick={() => setStep("sign")}>Review and sign</button>}
                  {missing.length > 0 && <small className="ff-muted">Answer {missing.length === 1 ? "the question" : `all ${form.questions.filter(q => q.required).length} questions`} to continue.</small>}
                </> : <>
                  {signing ? <SomethingWrong busy={busy} onSend={reason => void flag(reason)} />
                    : <button type="button" className="lt-b" disabled={busy} onClick={() => setStep("answer")}>Back</button>}
                  <button type="button" className="lt-b p" disabled={busy || !consent || name.trim().length < 3} onClick={() => void sign()}>
                    {busy ? "Signing…" : `Sign and send to ${lender}`}</button>
                </>}
              </div>
            </div>
            <Preview app={app} loan={loan} requestId={requestId} pages={form.pages} answers={answers} />
          </div>}
    </div>, document.querySelector(".app") ?? document.body);
}

function AnswerStep({ form, answers, setAnswers, name }: { form: LenderForm; answers: Record<string, string>; setAnswers: (f: (a: Record<string, string>) => Record<string, string>) => void; name: string }) {
  const [showFilled, setShowFilled] = useState(false);
  const filled = [...form.lender_values.map(v => ({ ...v, from: form.lender })), ...form.application_values.map(v => ({ ...v, from: "Your application" }))];
  const set = (id: string, value: string) => setAnswers(a => ({ ...a, [id]: value }));
  return <>
    {form.description && <p className="ff-lede">{form.description}</p>}
    {filled.length > 0 && <section className="ff-filled">
      <button type="button" className="ff-filled-head" aria-expanded={showFilled} onClick={() => setShowFilled(v => !v)}>
        <span className="ff-tick" aria-hidden="true">✓</span>
        <span><b>{filled.length} {filled.length === 1 ? "detail is" : "details are"} already filled in</b><small>From {form.lender} and your application</small></span>
        <em>{showFilled ? "Hide" : "Review"}</em></button>
      {showFilled && <dl>{filled.map(f => <div key={f.label}><dt>{f.label}<small>{f.from}</small></dt><dd>{f.value || <span className="ff-muted">Not on file</span>}</dd></div>)}</dl>}
      {showFilled && form.application_values.length > 0 && <p className="ff-muted ff-note">Something wrong in your application details? Update your application, then come back to sign.</p>}
    </section>}
    {form.questions.filter(q => applies(q, form.questions, answers)).map(q => <Question key={q.id} q={q} value={answers[q.id] ?? ""} onChange={v => set(q.id, v)} />)}
    {form.initials && <p className="ff-initials"><span>{initialsOf(name) || "Your initials"}</span>Your initials go on each page that asks for them.</p>}
  </>;
}

function Question({ q, value, onChange }: { q: FormQuestion; value: string; onChange: (v: string) => void }) {
  const id = `ff-${q.id.replace(/[^A-Za-z0-9]/g, "-")}`;
  if (q.kind === "choice") return (
    <fieldset className="ff-q">
      <legend>{q.question}{!q.required && <span className="ff-opt"> (optional)</span>}</legend>
      {q.hint && <p className="ff-hint">{q.hint}</p>}
      <div className="ff-choices">{q.options!.map(o =>
        <label key={o.box} className={`ff-choice${value === o.box ? " on" : ""}`}>
          <input type={q.required ? "radio" : "checkbox"} name={id} checked={value === o.box} onChange={() => onChange(value === o.box && !q.required ? "" : o.box)} />
          {o.label}</label>)}</div>
    </fieldset>);
  return (
    <div className="ff-q">
      <label htmlFor={id}>{q.question}</label>
      {q.hint && <p className="ff-hint" id={`${id}-hint`}>{q.hint}</p>}
      <input id={id} className="ff-input" value={value} aria-describedby={q.hint ? `${id}-hint` : undefined}
             type={q.kind === "date" ? "date" : "text"} inputMode={q.kind === "number" ? "decimal" : undefined} maxLength={200}
             onChange={e => onChange(e.target.value)} />
    </div>);
}

function SignStep({ form, answers, name, setName, consent, setConsent, onEdit }: {
  form: LenderForm; answers: Record<string, string>; name: string; setName: (v: string) => void; consent: boolean; setConsent: (v: boolean) => void; onEdit?: () => void;
}) {
  const shown = (q: FormQuestion) => q.kind === "choice" ? q.options!.find(o => o.box === answers[q.id])?.label ?? "None" : answers[q.id] || "Left blank";
  return <>
    <section className="ff-summary">
      <div className="ff-summary-head"><b>Your answers</b>{onEdit && <button type="button" className="ff-link" onClick={onEdit}>Change</button>}</div>
      <dl>{form.questions.filter(q => applies(q, form.questions, answers)).map(q => <div key={q.id}><dt>{q.question}</dt><dd>{shown(q)}</dd></div>)}</dl>
    </section>
    {!onEdit && form.lender_values.length > 0 && <section className="ff-summary">
      <div className="ff-summary-head"><b>Added by {form.lender}</b></div>
      <dl>{form.lender_values.map(v => <div key={v.label + v.value}><dt>{v.label}</dt><dd>{v.value}</dd></div>)}</dl>
    </section>}
    {!onEdit && <p className="ff-muted">Check the whole form in the preview. If something is wrong, tell your loan team instead of signing.</p>}
    <div className="ff-q">
      <label htmlFor="ff-sign">Type your full name to sign</label>
      <p className="ff-hint">Use your name as your loan team has it{form.your_name ? `: ${form.your_name}` : ""}.</p>
      <input id="ff-sign" className="ff-input" value={name} maxLength={120} autoComplete="name" onChange={e => setName(e.target.value)} />
      <div className="ff-sig" aria-hidden="true">{name.trim() || " "}</div>
    </div>
    <label className="ff-consent"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /><span>{form.consent}</span></label>
    {form.co_signer && <p className="ff-muted ff-note">This form also has a co-borrower signature line. Your loan team will arrange that signature separately.</p>}
  </>;
}

function Preview({ app, loan, requestId, pages, answers }: { app: string; loan: string; requestId: string; pages: number; answers: Record<string, string> }) {
  const [page, setPage] = useState(1);
  const [src, setSrc] = useState("");
  const [loading, setLoading] = useState(true);
  const key = useMemo(() => JSON.stringify(answers), [answers]);
  useEffect(() => {
    const stop = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      formPreview(app, loan, requestId, page, answers, stop.signal)
        .then(url => setSrc(old => { if (old) URL.revokeObjectURL(old); return url; })).catch(() => undefined).finally(() => setLoading(false));
    }, 450);   // wait for a pause in typing
    return () => { stop.abort(); window.clearTimeout(timer); };
  }, [app, loan, requestId, page, key]);   // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <aside className="ff-preview" aria-label="Preview of the form">
      <div className="ff-preview-head"><b>Preview</b>
        {pages > 1 && <span className="ff-pages">{Array.from({ length: pages }, (_, i) =>
          <button key={i} type="button" className={page === i + 1 ? "on" : ""} aria-pressed={page === i + 1} onClick={() => setPage(i + 1)}>Page {i + 1}</button>)}</span>}
      </div>
      <div className={`ff-sheet${loading ? " busy" : ""}`}>{src ? <img src={src} alt={`Page ${page} of the form with your answers so far`} /> : <p className="ff-muted">Loading the preview…</p>}</div>
      <p className="ff-muted ff-note">Your answers appear on the real form as you type. Nothing is sent until you sign.</p>
    </aside>);
}

/** On a two-step form, before signing: tell the loan team what's wrong instead of signing. */
function SomethingWrong({ busy, onSend }: { busy: boolean; onSend: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) return <button type="button" className="lt-b" disabled={busy} onClick={() => setOpen(true)}>Something's wrong</button>;
  return <span className="ff-wrong">
    <input className="ff-input" value={reason} maxLength={500} placeholder="What needs to change?" aria-label="What needs to change?" onChange={e => setReason(e.target.value)} />
    <button type="button" className="lt-b" disabled={busy || reason.trim().length < 5} onClick={() => onSend(reason.trim())}>Send to loan team</button>
  </span>;
}

function Done({ form, app, loan, requestId, lender, onClose, note = "" }: { form: LenderForm; app: string; loan: string; requestId: string; lender: string; onClose: () => void; note?: string }) {
  if (note) return (
    <div className="ff-body one">
      <div className="ff-done">
        <span className="ff-done-mark" aria-hidden="true">✓</span>
        <h3>{note}</h3>
        <p>{form.flow === "review" && form.phase !== "signing" ? `${lender} will add their part. You'll get an email when ${form.title} is ready for you to review and sign.` : ""}</p>
        <div className="ff-actions center"><button type="button" className="lt-b p" onClick={onClose}>Done</button></div>
      </div>
    </div>);
  return (
    <div className="ff-body one">
      <div className="ff-done">
        <span className="ff-done-mark" aria-hidden="true">✓</span>
        <h3>Signed and sent to {lender}</h3>
        <p>Your loan team will review {form.title}. You'll see it under Sent, and they'll let you know if anything needs to change.</p>
        <div className="ff-actions center">
          <a className="lt-b" href={signedFormUrl(app, loan, requestId)}>Download your signed copy</a>
          <button type="button" className="lt-b p" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>);
}
