/**
 * The borrower's loan team. A chip in the Vault header says what the lender needs; it opens a side panel with
 * each request as a card (pick a file already in the Vault, or upload a new one) and the messages with the loan team.
 * The Vault itself never moves. The request already knows the loan and the document, so there are no dropdowns.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "./api";
import { LoanMessages } from "./LoanMessages";
import { LOAN_KINDS, vault } from "./vault";
import type { ApplicationListItem, DocumentSummary } from "./types";

type Req = { request_id: string; title: string; status: string; reason: string | null; revision: number | null };
type TeamLoan = { app: string; loan_id: string; lender: string; stage: string; requests: Req[] };

const CLOSED = ["Complete", "Exported", "Withdrawn"];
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

/** Applications whose lender loan is closed. The Vault hides "Delete draft" for them. */
let closedApps: string[] = [];
export function useClosedApps(): string[] {
  const [ids, setIds] = useState(closedApps);
  useEffect(() => {
    const update = () => setIds(closedApps);
    window.addEventListener("homeflow:closed-apps", update);
    return () => window.removeEventListener("homeflow:closed-apps", update);
  }, []);
  return ids;
}

function useTeamLoans(applications: ApplicationListItem[]) {
  const [loans, setLoans] = useState<TeamLoan[] | null>(null);
  const [error, setError] = useState("");
  const apps = applications.map(a => a.application_id).join(",");
  const load = useCallback(async () => {
    const found: TeamLoan[] = [];
    for (const app of apps ? apps.split(",") : []) {
      const targets = await api.lenders(app).catch(() => []);
      for (const t of targets) {
        const requests = await api.documentRequests(app, t.loan_id).catch(() => [] as Req[]);
        found.push({ app, ...t, requests });
      }
    }
    setLoans(found);
    closedApps = found.filter(l => CLOSED.includes(l.stage)).map(l => l.app);
    window.dispatchEvent(new Event("homeflow:closed-apps"));
  }, [apps]);
  useEffect(() => { load().catch(e => { setError(errorText(e)); setLoans([]); }); }, [load]);
  return { loans, error, load };
}

/** Pick a Vault file for one request. The best match is selected for you. */
function FromVault({ docs, title, lender, busy, onSend, onCancel }: {
  docs: DocumentSummary[]; title: string; lender: string; busy: boolean; onSend: (fileId: string) => void; onCancel: () => void;
}) {
  const ranked = rankForRequest(docs, title).slice(0, 5);
  const [chosen, setChosen] = useState(ranked[0]?.file_id ?? "");
  if (!ranked.length) return <div className="lt-pick"><p className="hint">Your Vault has no files yet. Use Upload new instead.</p>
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
function RequestRow({ loan, req, docs, open, place, onOpen, onDone }: {
  loan: TeamLoan; req: Req; docs: DocumentSummary[]; open: boolean; place: string; onOpen: () => void; onDone: (note: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  async function send(fileId: string) {
    setBusy(true); setError("");
    try {
      const doc = docs.find(d => d.file_id === fileId);
      if (doc && doc.application_id !== loan.app) await vault.attach(fileId, loan.app).catch(() => undefined);   // already attached is fine
      const result = await api.sendDocument(loan.app, loan.loan_id, fileId, req.request_id);
      setPicking(false);
      onDone(result.status === "sent_email_failed" ? `${req.title} sent. The email to your loan team could not be delivered.` : `${req.title} sent to ${loan.lender}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function upload(f?: File) {
    if (!f) return;
    setBusy(true); setError("");
    try {
      const tag = guessTag(req.title);
      const folder = LOAN_KINDS.find(k => k.tag === tag)?.folder ?? "";
      const saved = await vault.upload(f, tag ?? "other", folder, null, { auto: !tag, applicationId: loan.app });
      await api.sendDocument(loan.app, loan.loan_id, saved.duplicate_of ?? saved.file_id, req.request_id);
      onDone(`${req.title} uploaded and sent to ${loan.lender}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const rejected = req.status === "rejected";
  const sub = rejected && req.reason ? `Sent back: "${req.reason}"` : open ? "Asked by your loan team" : place;
  if (!open) return (
    <li><button type="button" className="lt-line" onClick={onOpen} aria-label={`${req.title}. ${sub}. Open to send it`}>
      <span className={`lt-ring${rejected ? " back" : ""}`} aria-hidden="true" />
      <span className="lt-text"><b>{req.title}</b><small className={rejected ? "warn" : ""}>{sub}</small></span>{CHEVRON}</button></li>);
  return (
    <li className={`lt-now${rejected ? " is-back" : ""}`}>
      <div className="lt-line static">
        <span className="lt-ring now" aria-hidden="true" />
        <span className="lt-text"><b>{req.title}</b><small className={rejected ? "warn" : ""}>{sub}</small></span>
      </div>
      {!picking && <div className="lt-actions">
        <button type="button" className="lt-b" disabled={busy} onClick={() => setPicking(true)}>From Vault</button>
        <button type="button" className="lt-b p" disabled={busy} onClick={() => file.current?.click()}>{busy ? "Sending…" : "Upload new"}</button>
        <input ref={file} type="file" hidden accept=".pdf,.png,.jpg,.jpeg" aria-label={`Upload a file for ${req.title}`}
               onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
      </div>}
      {picking && <FromVault docs={docs} title={req.title} lender={loan.lender} busy={busy} onSend={id => void send(id)} onCancel={() => setPicking(false)} />}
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
function TeamPanel({ loan, docs, note, onDone, onClose }: { loan: TeamLoan; docs: DocumentSummary[]; note: string; onDone: (note: string) => void; onClose: () => void }) {
  const close = usePanel(true, onClose);
  const closed = CLOSED.includes(loan.stage);
  const open = loan.requests.filter(isOpen);
  const sent = loan.requests.filter(r => r.status === "received" || r.status === "accepted");
  const total = loan.requests.length;
  const [tab, setTab] = useState<"send" | "sent" | "talk">(closed || !open.length ? (sent.length ? "sent" : "talk") : "send");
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
          <div className="lt-sum">
            <span className="lt-ringbig" style={{ ["--pct" as string]: `${pct}%` }} role="img" aria-label={`${sent.length} of ${total} sent`}><span>{sent.length}/{total}</span></span>
            <span><b>{closed ? `This loan is ${loan.stage.toLowerCase()}` : open.length ? `${open.length} ${open.length === 1 ? "document" : "documents"} needed` : total ? "Everything is sent" : "Nothing asked for yet"}</b>
              <small>{closed ? "It can't take new documents. You can still message your loan team." : open.length ? "Pick each one from your Vault or upload it" : total ? "Your loan team is reviewing what you sent" : "Requests from your loan team show up here"}</small></span>
          </div>
        </header>
        <div className="lt-pb">
          {note && <p className="lt-note" role="status">{note}</p>}
          <div className="lt-seg" role="tablist" aria-label="Your loan">
            {tabs.map(t => <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
              {t.label}{t.count ? <em>{t.count}</em> : null}</button>)}
          </div>
          {tab === "send" && (open.length ? <ul className="lt-list">
              {open.map(r => <RequestRow key={r.request_id} loan={loan} req={r} docs={docs} open={r.request_id === shownCurrent}
                place={places[Math.min(open.filter(o => o.request_id !== shownCurrent).indexOf(r), 1)] ?? "Later"} onOpen={() => setCurrent(r.request_id)} onDone={onDone} />)}
            </ul> : <p className="lt-empty">Nothing to send right now. When your loan team asks for a document, it shows up here.</p>)}
          {tab === "sent" && (sent.length ? <ul className="lt-done">
              {sent.map(r => <li key={r.request_id}><span>{r.title}</span>{r.status === "accepted" ? <em className="lt-chip ok">Accepted</em> : <em className="lt-chip info">Waiting for review</em>}</li>)}
            </ul> : <p className="lt-empty">Nothing sent yet. What you send shows up here with its review status.</p>)}
          {tab === "talk" && <div className="lt-talk"><LoanMessages app={loan.app} loan={loan.loan_id} /></div>}
          {tab !== "talk" && <button type="button" className="lt-comp" onClick={() => setTab("talk")}>
            <span>Write to your loan team</span>
            <span className="lt-send" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14M13 6l6 6-6 6" /></svg></span>
          </button>}
        </div>
      </aside>
    </div>, document.querySelector(".app") ?? document.body);   // inside .app so the app's button styles apply
}

/** The chip in the Vault header. Lime when the lender needs something, quiet otherwise. */
function TeamChip({ loan, onOpen }: { loan: TeamLoan; onOpen: () => void }) {
  const closed = CLOSED.includes(loan.stage);
  const open = loan.requests.filter(isOpen).length;
  const label = closed ? `${loan.lender} · ${loan.stage}` : open ? `${loan.lender} needs ${open === 1 ? "a document" : "documents"}` : `${loan.lender} · your loan team`;
  return (
    <button type="button" className={`lt-need${open && !closed ? "" : " quiet"}`} onClick={onOpen} aria-haspopup="dialog">
      <span>{label}</span>{open > 0 && !closed && <em aria-label={`${open} to send`}>{open}</em>}
    </button>
  );
}

/** Chips for every lender loan this borrower is part of. Renders nothing for someone with no lender loan. */
export function LoanTeam({ applications, documents, onChanged }: {
  applications: ApplicationListItem[]; documents: DocumentSummary[]; onChanged: () => void;
}) {
  const { loans, error, load } = useTeamLoans(applications);
  const [openId, setOpenId] = useState("");
  const [note, setNote] = useState("");
  const chips = useRef<Record<string, HTMLDivElement | null>>({});
  if (!loans?.length) return error ? <p className="lt-error" role="alert">{error}</p> : null;
  const current = loans.find(l => l.loan_id === openId);
  const done = (text: string) => { setNote(text); void load(); onChanged(); };
  const shut = () => { const id = openId; setOpenId(""); setNote(""); chips.current[id]?.querySelector("button")?.focus(); };
  return (
    <div className="lt-chips">
      {loans.map(l => <div key={l.loan_id} ref={el => { chips.current[l.loan_id] = el; }}><TeamChip loan={l} onOpen={() => setOpenId(l.loan_id)} /></div>)}
      {current && <TeamPanel loan={current} docs={documents} note={note} onDone={done} onClose={shut} />}
    </div>
  );
}
