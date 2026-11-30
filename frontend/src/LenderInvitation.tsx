import { useEffect, useState } from "react";
import { api } from "./api";

const invitationToken = () => new URLSearchParams(window.location.hash.slice(1)).get("lender-invite");

export function LenderInvitation({onAccepted}: {onAccepted:(id:string)=>void}) {
  const [token, setToken] = useState(invitationToken);
  const [info,setInfo] = useState<{lender:string; officer:string} | null>(null);
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    const onHashChange = () => setToken(invitationToken());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  useEffect(() => {
    if (!token) return;
    let active = true;
    setInfo(null);
    setMessage("");
    api.lenderInvitation(token).then(value => {if (active) setInfo(value);})
      .catch(error => {if (active) setMessage(error.message);});
    return () => {active=false;};
  },[token]);
  if (!token) return null;
  async function confirm() {
    if (!token) return;
    setBusy(true);
    try {
      const result=await api.lenderInvitation(token,true);
      setToken(null);
      window.history.replaceState(null,"",window.location.pathname+window.location.search);
      if(result.application_id) onAccepted(result.application_id);
    } catch(error) { setMessage(error instanceof Error ? error.message : "Try again."); }
    finally {setBusy(false);}
  }
  return <section className="card"><h2>Start your lender application</h2>
    {info && <><p>{info.officer} at {info.lender} invited you to start a new application. You choose which documents to send.</p>
    <button type="button" className="btn" disabled={busy} onClick={()=>void confirm()}>{busy ? "Starting…" : "Accept and start application"}</button></>}
    <p role="status">{message || (!info ? "Checking invitation…" : "")}</p></section>;
}
