/**
 * The borrower's loan team. A chip in the Vault header says what the lender needs; it opens a side panel with
 * each request as a card (pick a file already in the Vault, or upload a new one) and the messages with the loan team.
 * The Vault itself never moves. The request already knows the loan and the document, so there are no dropdowns.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError, blankFormUrl, signedFormUrl, type LenderStatus, type WithdrawalStatus } from "./api";
import { FillAndSign } from "./FillAndSign";
import { LoanMessages } from "./LoanMessages";
import { LOAN_KINDS, vault } from "./vault";
import type { ApplicationListItem, DocumentSummary } from "./types";

type Req = { request_id: string; title: string; document_tag?: string | null; source_id?: string | null; status: string; reason: string | null; revision: number | null; kind?: "upload" | "form" | "pdf";
  completion?: "sign" | "return" | null; note?: string | null; updated?: boolean;
  flow?: "sign_now" | "review"; phase?: "answering" | "completing" | "signing" | null; returned_reason?: string | null; flagged_reason?: string | null };
type TeamLoan = { app: string; loan_id: string; lender: string; stage: string; lender_status?: LenderStatus;
  withdrawal_status?: WithdrawalStatus | null; requests: Req[] | null };

const CLOSED = ["Complete", "Exported", "Withdrawn", "Expired"];
const lenderUnavailable = (loan: TeamLoan) => loan.lender_status === "suspended" || loan.lender_status === "closed";
const isOpen = (r: Req) => r.status === "requested" || r.status === "rejected";
const hd = (id: string) => `HD-${id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
const errorText = (e: unknown) => e instanceof ApiError || e instanceof Error ? e.message : "That didn't work. Please try again.";

/** The document type a request most likely means, from its title, so "Upload new" files it under the right type. */
export function guessTag(title: string): string | null {
  const t = title.toLowerCase();
  if (/pay ?stub|earnings statement/.test(t)) return "paystub";
  if (/\bw-?2\b/.test(t)) return "w2";
  if (/bank/.test(t)) return "bank_statement";
  if (/driver|licen[cs]e|photo id/.test(t)) return "drivers_license";
  if (/social security|\bssn\b/.test(t)) return "ssn_card";
  return null;
}

/** Vault files for one request, best match first: same type, then words from the request in the file name, then newest. */
export function rankForRequest(docs: DocumentSummary[], title: string): DocumentSummary[] {
  const tag = guessTag(title);
  const words = title.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
  const score = (d: DocumentSummary) => (d.document_tag === tag ? 10 : 0)
    + words.filter(w => d.original_name.toLowerCase().includes(w)).length;
  return docs.filter(d => d.status !== "failed")
    .sort((a, b) => score(b) - score(a) || Date.parse(b.uploaded_at ?? "") - Date.parse(a.uploaded_at ?? ""));
}

type LoanLinkStatus = "private" | "linked" | "withdrawal-pending" | "withdrawn" | "expired";
let loanLinks = new Map<string, LoanLinkStatus>();
export function useApplicationLoanStatus(appId: string): LoanLinkStatus | undefined {
  const [status, setStatus] = useState(() => loanLinks.get(appId));
  useEffect(() => {
    const update = () => setStatus(loanLinks.get(appId));
    window.addEventListener("homeflow:loan-links", update);
    update();
    return () => window.removeEventListener("homeflow:loan-links", update);
  }, [appId]);
  return status;
}

function linkStatus(loans: TeamLoan[]): LoanLinkStatus {
  if (!loans.length) return "private";
  if (loans.every(loan => loan.stage === "Withdrawn")) return "withdrawn";
  if (loans.every(loan => loan.stage === "Expired")) return "expired";
  if (loans.some(loan => loan.withdrawal_status === "pending")) return "withdrawal-pending";
  return "linked";
}
async function loadApplicationLoans(app: string): Promise<TeamLoan[]> {
  const targets = await api.lenders(app);
  return Promise.all(targets.map(async target => ({
    app, ...target, requests: await api.documentRequests(app, target.loan_id).catch(() => null),
  })));
}

function useTeamLoans(applications: Pick<ApplicationListItem, "application_id">[], panelOpen: boolean) {
  const apps = applications.map(a => a.application_id).join(",");
  const [snapshot, setSnapshot] = useState<{ apps: string; loans: TeamLoan[]; error: string }>();
  const generation = useRef(0);
  const load = useCallback(async () => {
    const request = ++generation.current;
    const scope = apps ? apps.split(",") : [];
    const results = await Promise.allSettled(scope.map(loadApplicationLoans));
    if (generation.current !== request) return;
    const failed = results.find(result => result.status === "rejected");
    setSnapshot(previous => ({
      apps,
      loans: results.flatMap((result, index) => result.status === "fulfilled" ? result.value
        : previous?.loans.filter(loan => loan.app === scope[index]) ?? []),
      error: failed?.status === "rejected" ? errorText(failed.reason) : "",
    }));
    updateLoanLinks(scope, results);
  }, [apps]);
  useEffect(() => {
    void load();
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, panelOpen ? 30_000 : 60_000);
    return () => {
      generation.current++;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, panelOpen]);
  return { loans: snapshot?.apps === apps ? snapshot.loans : [], error: snapshot?.apps === apps ? snapshot.error : "", load };
}

function updateLoanLinks(scope: string[], results: PromiseSettledResult<TeamLoan[]>[]) {
  const updated = new Map(loanLinks);
  results.forEach((result, index) => {
    const app = scope[index];
    if (result.status === "fulfilled") updated.set(app, linkStatus(result.value));
    else if (updated.get(app) === "private") updated.delete(app);
  });
  loanLinks = updated;
  window.dispatchEvent(new Event("homeflow:loan-links"));
}

/** Pick a Vault file for one request. The best match is selected for you. */
function FromVault({ docs, title, tag, lender, busy, onSend, onCancel }: {
  docs: DocumentSummary[]; title: string; tag?: string | null; lender: string; busy: boolean; onSend: (fileId: string) => void; onCancel: () => void;
}) {
  const ranked = rankForRequest(tag ? docs.filter(d => d.document_tag === tag) : docs, title).slice(0, 5);
  const [chosen, setChosen] = useState(ranked[0]?.file_id ?? "");
  // Files HomeFlow could not read are left out on purpose; say so instead of claiming the Vault is empty.
  const unreadable = docs.some(d => d.status === "failed");
  if (!ranked.length) return <div className="lt-pick"><p className="hint">{unreadable
      ? "None of your Vault files can be sent yet: we could not read them. Replace them with clearer copies in your Vault, or use Upload new."
      : "Your Vault has no files yet. Use Upload new instead."}</p>
    <button type="button" className="btn sec" onClick={onCancel}>Close</button></div>;
  return (
    <fieldset className="lt-pick">
      <legend>Choose a file from your Vault</legend>
      {ranked.map((d, i) => (
        <label key={d.file_id} className={`lt-opt${chosen === d.file_id ? " on" : ""}`}>
          <input type="radio" name={`pick-${title}`} checked={chosen === d.file_id} onChange={() => setChosen(d.file_id)} />
          <span><b>{d.original_name}</b><small>{d.display_name}{d.uploaded_at ? ` · added ${new Date(d.uploaded_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}</small></span>
          {i === 0 && <em className="lt-best">Best match</em>}
        </label>))}
      <div className="lt-actions">
        <button type="button" className="btn sec" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn" disabled={busy || !chosen} onClick={() => onSend(chosen)}>{busy ? "Sending…" : `Send to ${lender}`}</button>
      </div>
    </fieldset>
  );
}

const CHEVRON = <svg className="lt-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;

/** One request. Open: its two ways to send. Closed: one line that opens it. */
function RequestRow({ loan, req, docs, open, place, onOpen, onDone, submitted = false }: {
  loan: TeamLoan; req: Req; docs: DocumentSummary[]; open: boolean; place: string; onOpen: () => void; onDone: (note: string) => void; submitted?: boolean;
}) {
  const [picking, setPicking] = useState(false);
  const [filling, setFilling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  async function send(fileId: string) {
    setBusy(true); setError("");
    try {
      const doc = docs.find(d => d.file_id === fileId);
      if (!submitted && doc && doc.application_id !== loan.app) await vault.attach(fileId, loan.app).catch(() => undefined);   // already attached is fine
      const result = await api.sendDocument(loan.app, loan.loan_id, fileId, req.request_id);
      setPicking(false);
      onDone(result.status === "sent_email_failed" ? `${req.title} sent. The email to your loan team could not be delivered.` : `${req.title} sent to ${loan.lender}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function upload(f?: File) {
    if (!f) return;
    if (req.completion === "return" && !/\.pdf$/i.test(f.name)) {
      setError("Return the completed form as a PDF.");
      return;
    }
    setBusy(true); setError("");
    try {
      const tag = req.document_tag ?? guessTag(req.title);
      const folder = LOAN_KINDS.find(k => k.tag === tag)?.folder ?? "";
      const saved = await vault.upload(f, tag ?? "other", folder, null, { auto: !tag, applicationId: submitted ? undefined : loan.app });
      const result = await api.sendDocument(loan.app, loan.loan_id, saved.duplicate_of ?? saved.file_id, req.request_id);
      onDone(result.status === "sent_email_failed" ? `${req.title} sent. The email to your loan team could not be delivered.` : `${req.title} uploaded and sent to ${loan.lender}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const rejected = req.status === "rejected";
  const form = req.completion === "sign", returned = req.completion === "return";
  const phase = req.phase;
  const how = phase === "answering" ? (req.returned_reason ? `Update your answers: "${req.returned_reason}"` : "Answer a few questions. You'll sign later")
    : phase === "completing" ? (req.flagged_reason ? "You asked for a change. Your loan team is fixing it" : "Your loan team is adding their part")
    : phase === "signing" ? "Ready to review and sign"
    : form ? "Fill and sign here, no printing" : returned ? "Download it, fill it in, then upload it here" : open ? "Asked by your loan team" : place;
  const sub = rejected && req.reason ? `Sent back: "${req.reason}"` : req.updated ? `Updated by your loan team · ${how}` : how;
  if (!open) return (
    <li><button type="button" className="lt-line" onClick={onOpen} aria-label={`${req.title}. ${sub}. Open to send it`}>
      <span className={`lt-ring${rejected ? " back" : ""}`} aria-hidden="true" />
      <span className="lt-text"><b>{req.title}</b><small className={rejected ? "warn" : ""}>{sub}</small></span>{form && <em className="lt-chip form">Fill and sign</em>}{returned && <em className="lt-chip info">Download and return</em>}{CHEVRON}</button></li>);
  return (
    <li className={`lt-now${rejected ? " is-back" : ""}`}>
      <div className="lt-line static">
        <span className="lt-ring now" aria-hidden="true" />
        <span className="lt-text"><b>{req.title}</b><small className={rejected ? "warn" : ""}>{sub}</small></span>
      </div>
      {req.note && <p className="lt-note">From your loan team: "{req.note}"</p>}
      {returned && <ol className="lt-steps"><li>Download the blank form.</li><li>Fill it in with a PDF editor, or print, fill and scan it.</li><li>Upload it here, or pick it from your Vault.</li></ol>}
      {form && <div className="lt-actions">
        {phase === "completing" ? <span className="lt-wait">Nothing to do yet. You'll get an email when it's ready to sign.</span>
          : <button type="button" className="lt-b p" onClick={() => setFilling(true)}>{phase === "answering" ? "Answer questions" : phase === "signing" ? "Review and sign" : rejected ? "Fill in again and sign" : "Fill and sign"}</button>}
      </div>}
      {filling && <FillAndSign app={loan.app} loan={loan.loan_id} requestId={req.request_id} lender={loan.lender}
                               onClose={() => setFilling(false)} onSent={note => { setFilling(false); onDone(note); }} />}
      {!form && !picking && <div className="lt-actions">
        {returned && <a className="lt-b" href={blankFormUrl(loan.app, loan.loan_id, req.request_id)} download>Download form</a>}
        <button type="button" className="lt-b" disabled={busy} onClick={() => setPicking(true)}>From Vault</button>
        <button type="button" className="lt-b p" disabled={busy} onClick={() => file.current?.click()}>{busy ? "Sending…" : "Upload and send"}</button>
        <input ref={file} type="file" hidden accept={returned ? ".pdf" : ".pdf,.png,.jpg,.jpeg"} aria-label={`Upload a file for ${req.title}`}
               onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
      </div>}
      {picking && <FromVault docs={docs} title={req.title} tag={req.document_tag} lender={loan.lender} busy={busy} onSend={id => void send(id)} onCancel={() => setPicking(false)} />}
      {error && <p className="lt-error" role="alert">{error}</p>}
    </li>
  );
}

/** Focus the close button once when the panel opens, close on Escape, and stop the page behind from scrolling. */
function usePanel(open: boolean, onClose: () => void) {
  const close = useRef<HTMLButtonElement>(null);
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") latest.current(); };
    window.addEventListener("keydown", key);
    const body = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", key); document.body.style.overflow = body; };
  }, [open]);
  return close;
}

/** The side panel: a ring for how much is sent, then To send / Sent / Messages. */
function TeamPanel({ loan, docs, submitted, note, error, onRetry, onDone, onClose }: { loan: TeamLoan; docs: DocumentSummary[]; submitted: boolean; note: string; error: string; onRetry: () => void; onDone: (note: string) => void; onClose: () => void }) {
  const close = usePanel(true, onClose);
  const unavailable = lenderUnavailable(loan);
  const closed = unavailable || CLOSED.includes(loan.stage);
  const open = loan.requests?.filter(isOpen) ?? [];
  const sent = loan.requests?.filter(r => r.status === "received" || r.status === "accepted") ?? [];
  const total = loan.requests?.length ?? 0;
  const [selectedTab, setTab] = useState<"send" | "sent" | "talk" | null>(null);
  const tab = selectedTab && !(closed && selectedTab === "send") ? selectedTab
    : !closed && open.length ? "send" : sent.length ? "sent" : "talk";
  const [current, setCurrent] = useState(open[0]?.request_id ?? "");
  const shownCurrent = open.some(r => r.request_id === current) ? current : open[0]?.request_id ?? "";
  const pct = total ? Math.round(sent.length / total * 100) : 0;
  const title = closed ? `Your loan with ${loan.lender}` : open.length ? `${loan.lender} needs ${open.length} ${open.length === 1 ? "document" : "documents"}` : `Your loan with ${loan.lender}`;
  const tabs: { id: "send" | "sent" | "talk"; label: string; count?: number }[] = [
    ...(closed ? [] : [{ id: "send" as const, label: "To send", count: open.length }]), { id: "sent", label: "Sent" }, { id: "talk", label: "Messages" }];
  const places = ["Next", "After that"];
  return createPortal(
    <div className="lt-layer">
      <div className="lt-dim" onClick={onClose} aria-hidden="true" />
      <aside className="lt-panel" role="dialog" aria-modal="true" aria-labelledby="lt-title">
        <header className="lt-top">
          <div className="lt-ph">
            <div><h2 id="lt-title">{title}</h2><p>{hd(loan.loan_id)} · {loan.stage}</p></div>
            <button ref={close} type="button" className="lt-x" aria-label="Close" onClick={onClose}>×</button>
          </div>
          {loan.requests && <div className="lt-sum">
            <span className="lt-ringbig" style={{ ["--pct" as string]: `${pct}%` }} role="img" aria-label={`${sent.length} of ${total} sent`}><span>{sent.length}/{total}</span></span>
            <span><b>{unavailable ? "Your lender is unavailable" : closed ? `This loan is ${loan.stage.toLowerCase()}` : open.length ? `${open.length} ${open.length === 1 ? "document" : "documents"} needed` : total ? "Everything is sent" : "Nothing asked for yet"}</b>
              <small>{unavailable ? "You can review your history. Sending documents and messages is paused." : closed ? "This loan can’t receive new documents." : open.length ? "Pick each one from your Vault or upload it" : total ? "Your loan team is reviewing what you sent" : "Requests from your loan team show up here"}</small></span>
          </div>}
        </header>
        <div className="lt-pb">
          {error && <p className="lt-error" role="alert">Couldn’t refresh your loan team. {error} <button type="button" className="btn sec" onClick={onRetry}>Retry</button></p>}
          {loan.requests === null && <p className="lt-error" role="alert">Document requests couldn’t load. <button type="button" className="btn sec" onClick={onRetry}>Retry document requests</button></p>}
          {note && <p className="lt-note" role="status">{note}</p>}
          <div className="lt-seg" role="tablist" aria-label="Your loan">
            {tabs.map(t => <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
              {t.label}{t.count ? <em>{t.count}</em> : null}</button>)}
          </div>
          {loan.requests && !closed && tab === "send" && (open.length ? <ul className="lt-list">
              {open.map(r => <RequestRow key={r.request_id} loan={loan} req={r} submitted={submitted} docs={docs.filter(doc => !loan.requests?.some(item => item.source_id === doc.file_id))} open={r.request_id === shownCurrent}
                place={places[Math.min(open.filter(o => o.request_id !== shownCurrent).indexOf(r), 1)] ?? "Later"} onOpen={() => setCurrent(r.request_id)} onDone={onDone} />)}
            </ul> : <p className="lt-empty">Nothing to send right now. When your loan team asks for a document, it shows up here.</p>)}
          {loan.requests && tab === "sent" && (sent.length ? <ul className="lt-done">
              {sent.map(r => <li key={r.request_id}><span>{r.title}{r.completion === "sign" && <a className="lt-signed" href={signedFormUrl(loan.app, loan.loan_id, r.request_id)}>Signed copy</a>}</span>{r.status === "accepted" ? <em className="lt-chip ok">Accepted</em> : <em className="lt-chip info">Waiting for review</em>}</li>)}
            </ul> : <p className="lt-empty">Nothing sent yet. What you send shows up here with its review status.</p>)}
          {tab === "talk" && <div className="lt-talk"><LoanMessages app={loan.app} loan={loan.loan_id} /></div>}
          {!unavailable && !["Withdrawn", "Expired"].includes(loan.stage) && tab !== "talk" && <button type="button" className="lt-comp" onClick={() => setTab("talk")}>
            <span>Write to your loan team</span>
            <span className="lt-send" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M13 6l6 6-6 6" /></svg></span>
          </button>}
        </div>
      </aside>
    </div>, document.querySelector(".app") ?? document.body);   // inside .app so the app's button styles apply
}

function WithdrawalAction({ loan, onRefresh }: { loan: TeamLoan; onRefresh: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const requestId = useRef<string | null>(null);
  useEffect(() => { setSent(false); }, [loan.withdrawal_status, loan.stage]);

  async function request() {
    setBusy(true);
    setError("");
    try {
      requestId.current ??= crypto.randomUUID();
      const result = await api.requestWithdrawal(loan.app, loan.loan_id, requestId.current);
      setSent(result.status === "pending");
      setConfirm(false);
      requestId.current = null;
      onRefresh();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  if (loan.stage === "Withdrawn") return <p className="lt-note" role="status">This application was withdrawn by your lender. Your Vault files are still available.</p>;
  if (loan.stage === "Expired") return <p className="lt-note" role="status">The 90-day window for this application ended. Contact your loan officer to continue. Your Vault files are still available.</p>;
  if (sent || loan.withdrawal_status === "pending") return <p className="lt-note" role="status">Withdrawal requested. Your lender will review it.</p>;
  if (loan.lender_status && loan.lender_status !== "active") return null;
  return <section aria-label="Application withdrawal">
    {loan.withdrawal_status === "declined" && <p>Contact your loan officer about your previous withdrawal request.</p>}
    {confirm ? <>
      <p>Ask {loan.lender} to withdraw this application ({hd(loan.loan_id)})? Your lender will review the request. Your Vault files will remain available.</p>
      <div className="lt-actions"><button type="button" className="btn sec" disabled={busy} onClick={() => { setConfirm(false); setError(""); }}>Cancel</button>
        <button type="button" className="btn" disabled={busy} onClick={() => void request()}>{busy ? "Sending…" : "Confirm withdrawal request"}</button></div>
      {error && <p role="alert" className="lt-error">{error}</p>}
    </> : <button className="btn sec" type="button" onClick={() => setConfirm(true)}>Request withdrawal</button>}
  </section>;
}

/** The chip in the Vault header. Lime when the lender needs something, quiet otherwise. */
function TeamChip({ loan, onOpen }: { loan: TeamLoan; onOpen: () => void }) {
  const unavailable = lenderUnavailable(loan);
  const closed = unavailable || CLOSED.includes(loan.stage);
  const open = loan.requests?.filter(isOpen).length ?? 0;
  const label = loan.stage === "Withdrawn" ? `${loan.lender} · Withdrawn` : loan.withdrawal_status === "pending"
    ? `${loan.lender} · Withdrawal requested` : unavailable ? `${loan.lender} · Read only` : closed ? `${loan.lender} · ${loan.stage}`
    : open ? `${loan.lender} needs ${open === 1 ? "a document" : "documents"}` : `${loan.lender} · your loan team`;
  return (
    <button type="button" className={`lt-need${open && !closed ? "" : " quiet"}`} onClick={onOpen} aria-haspopup="dialog">
      <span>{label}</span>{open > 0 && !closed && <em aria-label={`${open} to send`}>{open}</em>}
    </button>
  );
}

/** Chips for every lender loan this borrower is part of. Renders nothing for someone with no lender loan. */
export function ChecklistSharing({ application, documents, onChanged, children, submitted = false }: {
  application: Pick<ApplicationListItem, "application_id">; documents: DocumentSummary[]; onChanged: () => void;
  submitted?: boolean;
  children: (render: (tag: string | null) => React.ReactNode) => React.ReactNode;
}) {
  const { loans, error, load } = useTeamLoans([application], true);
  const [open, setOpen] = useState("");
  const [notice, setNotice] = useState<{ request: string; text: string }>();
  if (error) return <>{children(tag => tag === null ? <p role="alert">Couldn’t load lender requests. <button type="button" onClick={() => void load()}>Retry</button></p> : null)}</>;
  // Requests for a document type (pay stubs, W-2s) are answered from the loan team panel at the top, so the tiles stay
  // as they were: one tile per document with its count. Only requests without a type (forms, other files) show here.
  return <>{children(tag => tag !== null ? null : loans.map(loan => {
    const rows = loan.requests?.filter(r => (r.document_tag ?? null) === tag) ?? [];
    const used = new Set(loan.requests?.map(r => r.source_id));
    if (!rows.length) return null;
    return <div key={loan.loan_id}>
      {tag === null && <h3>Additional requests from {loan.lender}</h3>}
      <ul className="lt-list">{rows.map(r => isOpen(r) && !lenderUnavailable(loan) && !CLOSED.includes(loan.stage)
        ? <RequestRow key={r.request_id} loan={loan} req={r} submitted={submitted} docs={documents.filter(doc => !used.has(doc.file_id))}
            open={open === r.request_id} place="Send to loan team" onOpen={() => setOpen(r.request_id)}
            onDone={text => { setNotice({ request: r.request_id, text }); setOpen(""); void load(); onChanged(); }} />
        : <li key={r.request_id}>{r.title} · {r.status === "received" ? "Sent for review" : r.status === "accepted" ? "Accepted" : r.status === "rejected" ? "Replacement needed" : "Awaiting document"}
            {r.completion === "sign" && (r.status === "received" || r.status === "accepted") &&
              <a className="lt-signed" href={signedFormUrl(loan.app, loan.loan_id, r.request_id)}>Download signed copy</a>}</li>)}</ul>
      {notice && rows.some(row => row.request_id === notice.request) && <p role="status">{notice.text}</p>}
    </div>;
  }))}</>;
}

export function LoanTeam({ applications, documents, onChanged }: {
  applications: ApplicationListItem[]; documents: DocumentSummary[]; onChanged: () => void;
}) {
  const [openId, setOpenId] = useState("");
  const { loans, error, load } = useTeamLoans(applications, Boolean(openId));
  const [note, setNote] = useState("");
  const chips = useRef<Record<string, HTMLDivElement | null>>({});
  const current = loans.find(l => l.loan_id === openId);
  if (!loans.length && !error) return null;
  const done = (text: string) => { setNote(text); void load(); onChanged(); };
  const shut = () => { const id = openId; setOpenId(""); setNote(""); chips.current[id]?.querySelector("button")?.focus(); };
  return (
    <div className="lt-chips">
      {error && !current && <p className="lt-error" role="alert">Couldn’t refresh your loan team. {error} <button type="button" className="btn sec" onClick={() => void load()}>Retry</button></p>}
      {loans.map(loan => <div className="lt-application-actions" key={loan.loan_id} ref={el => { chips.current[loan.loan_id] = el; }}>
        <TeamChip loan={loan} onOpen={() => setOpenId(loan.loan_id)} />
        <WithdrawalAction loan={loan} onRefresh={() => { void load(); onChanged(); }} />
      </div>)}
      {current && <TeamPanel key={current.loan_id} loan={current} docs={documents} submitted={applications.some(app => app.application_id === current.app && app.status === "submitted")} note={note} error={error} onRetry={() => void load()} onDone={done} onClose={shut} />}
    </div>
  );
}
