import {useCallback,useEffect,useRef,useState} from "react";
import {api,type LoanThread} from "./api";

/** Messages with the loan team on one lender's loan. People writing to people, separate from the AI assistant. */
export function LoanMessages({app,loan}:{app:string;loan:string}) {
  const [thread,setThread]=useState<LoanThread|null>(null);
  const [draft,setDraft]=useState(""), [error,setError]=useState(""), [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const sequence=useRef(0);
  const [refreshError,setRefreshError]=useState("");
  const load=useCallback(async()=>{
    const request=++sequence.current;
    try {
      const next=await api.loanMessages(app,loan);
      if(request===sequence.current){setThread(next);setRefreshError("");}
    } catch(e) {
      if(request===sequence.current)setRefreshError("Messages could not refresh. Retrying automatically.");
      throw e;
    }
  },[app,loan]);
  useEffect(()=>{
    setThread(null);setDraft("");setError("");setNotice("");setRefreshError("");
    let refreshing = false;
    const refresh = () => {
      if (document.hidden || refreshing) return;
      refreshing = true;
      void load().catch(() => {}).finally(() => { refreshing = false; });
    };
    refresh();const timer=window.setInterval(refresh,5000);
    document.addEventListener("visibilitychange",refresh);
    return()=>{sequence.current++;window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[load]);
  async function send() {
    if(!draft.trim()){setError("Write a message first.");return;}
    setBusy(true);setError("");setNotice("");
    try{
      const result=await api.sendLoanMessage(app,loan,draft);setDraft("");
      setNotice(result.emailed?"Message saved and email notification sent.":"Message saved, but an email notification could not be sent to everyone. Your loan team can read it in HomeDeed. Do not resend the message.");
      await load().catch(()=>setError("Your message was saved, but the conversation could not refresh. Reload the page to view it."));
    }
    catch(e){setError(e instanceof Error?e.message:"Message not sent. Please try again.");}
    finally{setBusy(false);}
  }
  if(!thread) return <section className="loan-messages" aria-label="Messages with your loan team"><h3>Messages with your loan team</h3><p className="hint">{refreshError||error||"Loading messages…"}</p></section>;
  const t=thread.team;
  const unavailable=thread.lender_status==="suspended" || thread.lender_status==="closed";
  return <section className="loan-messages" aria-label="Messages with your loan team">
    <h3>Messages with your loan team</h3>
    <p className="hint">Loan officer <strong>{t.loan_officer}</strong>{t.loan_officer_nmls?` (NMLS ${t.loan_officer_nmls})`:""}{t.processor?<> · Processor <strong>{t.processor}</strong></>:null}.
      Questions about rates or loan terms go to your loan officer.</p>
    <ol className="thread">{thread.messages.length?thread.messages.map(m=>m.sender_kind==="system"
      ?<li key={m.id} className="msg note"><p>{m.body}</p><small>{new Date(m.created_at).toLocaleString()}</small></li>
      :<li key={m.id} className={m.sender_kind==="borrower"?"msg mine":"msg"}>
      <small>{m.sender_name} · {m.sender_role} · {new Date(m.created_at).toLocaleString()}</small><p>{m.body}</p></li>)
      :<li className="hint">No messages yet. Your loan team sees what you write here.</li>}</ol>
    {unavailable && <p className="hint">Your lender is {thread.lender_status === "closed" ? "closed" : "temporarily unavailable"}. Past messages are still available.</p>}
    {!unavailable && !["Withdrawn", "Expired"].includes(t.stage)&&<div className="composer">
      <textarea className="ctl" rows={2} maxLength={4000} value={draft} aria-label="Message to your loan team" placeholder="Write to your loan team"
                onChange={e=>{setDraft(e.target.value);setError("");}}/>
      <button className="btn" disabled={busy} onClick={()=>void send()}>{busy?"Sending…":"Send message"}</button></div>}
    {refreshError&&<p role="status" className="hint">{refreshError}</p>}
    {notice&&<p role="status" className="hint">{notice}</p>}
    {error&&<p role="alert" className="error">{error}</p>}
    <p className="hint">Email notifications say that you wrote, not what you wrote. The AI assistant can't read these messages.</p>
  </section>;
}
