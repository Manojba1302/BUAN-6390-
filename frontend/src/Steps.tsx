/** Every step except documents is rendered straight from the field dictionary.
 *  Adding a field to the JSON adds it to the screen, with no change here. */
import { useEffect, useState, type CSSProperties } from "react";
import "./review.css";
import { Icon } from "./icons";
import { money, money2, num } from "./format";
import { Cards, Field, Segmented, StepHero } from "./ui";
import type {
  Dictionary, FieldSpec, GroupSpec, Progress, RepeatableSpec, StepSpec, NameSuggestion, AddressSuggestion, EmploymentSuggestion,
} from "./types";

export interface Provenance { fileName: string; page: number | null; fileId: string }

export interface StepProps {
  employmentSuggestions: EmploymentSuggestion[];
  addressSuggestions: AddressSuggestion[];
  onChooseAddress: (candidate: AddressSuggestion) => void;
  accountName: string;
  nameSuggestions: NameSuggestion[];
  onChooseName: (candidate: NameSuggestion) => void;
  dictionary: Dictionary;
  step: StepSpec;
  values: Record<string, string>;
  errors: Record<string, string>;
  provenance: Record<string, Provenance>;
  declarations: Record<string, string>;
  rows: Record<string, Record<string, unknown>[]>;
  onChange: (name: string, value: string) => void;
  onBlur: (name: string) => void;
  onDeclaration: (code: string, answer: string) => void;
  onRows: (kind: string, rows: Record<string, unknown>[]) => void;
  onOpenSource: (fileId: string) => void;
  progress: Progress | null;
  onGo: (i: number) => void;
}

export function FormStep(props: StepProps) {
  const { dictionary, step } = props;
  if (step.id === "review") return <ReviewStep {...props} />;
  const focused = dictionary.steps[0]?.id === step.id;
  return (
    <>
      {focused ? (
        <StepHero dictionary={dictionary} step={0}
                  title={props.accountName ? `Welcome, ${props.accountName}.` : step.title}
                  lede="Answer a few questions, or upload your documents first and review any suggested answers."
                  action={<button className="step-hero-action" onClick={() => props.onGo(1)}><Icon name="upload" />Start with documents</button>} />
      ) : (
        <StepHero dictionary={dictionary} step={dictionary.steps.findIndex((s) => s.id === step.id)}
                  title={step.title} lede={step.lede} />
      )}
      {step.groups.some(g => g.fields?.some(n => props.provenance[n])) && <div className="prefill-notice"><Icon name="spark" /><div><b>A head start from your documents</b><p>Review the suggested details below. You can edit any answer or open its source.</p></div></div>}
      {step.groups.map((group, i) => (
        <Group key={`${step.id}-${i}`} group={group} {...props} />
      ))}
      {step.id === "review" && <Summary {...props} />}
    </>
  );
}

function NameSuggestions(props: StepProps) {
  const candidates = props.nameSuggestions;
  if (!candidates.length) return null;
  const normalise = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const different = new Set([...candidates.map(c => normalise(c.label)), normalise(props.accountName)].filter(Boolean)).size > 1;
  return <div className="name-suggestions">
    <details><summary><Icon name="user" /><span className="suggestion-title">{different ? "Review your name" : "Use a name from your documents"}</span><span className="suggestion-count">{candidates.length} sources</span></summary>
      <p>Choose your name or type it below. Documents may belong to different people.</p>
      <div className="name-candidates">{candidates.map(candidate => <div key={candidate.file_id} className="name-candidate">
        <div><b>{candidate.label}</b><small>{candidate.document_type} · {candidate.file_name}{candidate.page ? ` · page ${candidate.page}` : ""}</small>
        {(!candidate.first_name || !candidate.last_name) && <small>First and last names are not both available. Enter them below; we will not split this name.</small>}</div>
        <div className="name-actions"><button type="button" className="btn sec" onClick={() => props.onOpenSource(candidate.file_id)}>View source</button>
        <button type="button" className="btn" disabled={!candidate.first_name || !candidate.last_name} onClick={() => props.onChooseName(candidate)}>Use this name</button></div>
      </div>)}</div>
    </details>
    <small>Your choice is confirmed when you continue.</small>
  </div>;
}

function AddressSuggestions(props: StepProps) {
  const candidates = props.addressSuggestions;
  if (!candidates.length) return null;
  const different = new Set(candidates.map(c => c.label.toLowerCase().replace(/[^a-z0-9]/g, ""))).size > 1;
  return <div className="name-suggestions">
    <details><summary><Icon name="home" /><span className="suggestion-title">{different ? "Review your address" : "Use an address from your documents"}</span><span className="suggestion-count">{candidates.length} sources</span></summary>
      <p>Choose your current home address or type it below. Document addresses may be outdated.</p>
      <div className="name-candidates">{candidates.map(candidate => <div key={candidate.file_id} className="name-candidate">
        <div><b>{candidate.label}</b><small>{candidate.document_type} · {candidate.file_name}{candidate.page ? ` · page ${candidate.page}` : ""}</small>
        {(!candidate.address || !candidate.city || !candidate.state || !candidate.zip) && <small>Incomplete address. View the source and enter the missing details below.</small>}</div>
        <div className="name-actions"><button type="button" className="btn sec" onClick={() => props.onOpenSource(candidate.file_id)}>View source</button>
        <button type="button" className="btn" disabled={!candidate.address || !candidate.city || !candidate.state || !candidate.zip} onClick={() => props.onChooseAddress(candidate)}>Use this address</button></div>
      </div>)}</div>
    </details>
    <small>Your choice is confirmed when you continue.</small>
  </div>;
}

function visible(spec: FieldSpec, values: Record<string, string>): boolean {
  if (!spec.visible_if) return true;
  return values[spec.visible_if.field] === spec.visible_if.equals;
}

function Group(props: StepProps & { group: GroupSpec }) {
  const { group, dictionary, values, errors, provenance, onChange, onBlur, onOpenSource } = props;

  if (group.visible_if && values[group.visible_if.field] !== group.visible_if.equals) return null;
  if (group.declarations) return <Declarations {...props} />;
  if (group.repeatable) return <Repeatable {...props} kind={group.repeatable} title={group.title} />;

  const names = (group.fields ?? []).filter((n) => {
    const spec = dictionary.fields[n];
    return spec && visible(spec, values);
  });

  const cardFields = names.filter((n) => dictionary.fields[n].widget === "cards");
  const agreeFields = names.filter((n) => dictionary.fields[n].widget === "agree");
  const plain = names.filter((n) => !["cards", "agree"].includes(dictionary.fields[n].widget));

  return (
    <section className="card">
      <h2>{group.title}</h2>
      {group.hint && <p className="hint">{group.hint}</p>}

      {cardFields.map((name) => (
        <Cards key={name} options={dictionary.option_sets[dictionary.fields[name].options ?? ""] ?? []}
               value={values[name] ?? ""} onChange={(v) => onChange(name, v)} />
      ))}

      {names.includes("addr1") && <AddressSuggestions {...props} />}
      {names.includes("firstName") && <NameSuggestions {...props} />}

      {plain.length > 0 && (
        <div className={`grid g2 ${names.includes("addr1") ? "address-grid" : ""}`}>
          {plain.map((name) => (
            <Field key={name} name={name} spec={dictionary.fields[name]}
                   value={values[name] ?? ""} error={errors[name]}
                   provenance={provenance[name] ?? null}
                   options={dictionary.option_sets[dictionary.fields[name].options ?? ""] ?? []}
                   onChange={(v) => onChange(name, v)} onBlur={() => onBlur(name)}
                   onOpenSource={onOpenSource} />
          ))}
        </div>
      )}

      {agreeFields.map((name) => <EConsent key={name} {...props} name={name} />)}

      {(group.computed ?? []).map((c) => c.id === "loanAmount" ? (
        <LoanPlanner key={c.id} label={c.label} values={values} onChange={onChange} onBlur={onBlur} />
      ) : (
        <div className="totrow" key={c.id}>
          <b>{c.label}</b>
          <span className="amt">{computed(c.formula, values)}</span>
        </div>
      ))}
    </section>
  );
}

/* ------------------------------------------- loan planner (property step) */
// Sliders and a percent box that write into the same propertyValue and downPayment
// fields as the $ inputs above, plus a live summary. Nothing new is saved.
const PRICE_MIN = 50000, PRICE_MAX = 2000000, PRICE_STEP = 5000, DOWN_MAX = 100;
const DOWN_MARKS = [0, 20, 50, 100];   // 20% is the usual no-mortgage-insurance line

function LoanSlider({ label, min, max, step, value, bubble, valueText, disabled, onChange, onDone }: {
  label: string; min: number; max: number; step: number; value: number; bubble: string; valueText: string;
  disabled?: boolean; onChange: (v: number) => void; onDone: () => void;
}) {
  const clamped = Math.min(max, Math.max(min, value));
  const pct = ((clamped - min) / (max - min)) * 100;
  return (
    <span className="planner-slider">
      <span className="planner-bubble" aria-hidden="true" style={{ left: `calc(${pct}% + ${15 - pct * 0.3}px)`, transform: `translateX(-${pct}%)`, "--a": `${pct}%` } as CSSProperties}>{bubble}</span>
      <input type="range" className="planner-range" min={min} max={max} step={step} value={clamped}
             aria-label={label} aria-valuetext={valueText} disabled={disabled}
             style={{ "--p": `${pct}%` } as CSSProperties}
             onChange={(e) => onChange(Number(e.target.value))} onBlur={onDone} />
    </span>
  );
}

function LoanPlanner({ label, values, onChange, onBlur }: {
  label: string; values: Record<string, string>;
  onChange: (name: string, value: string) => void; onBlur: (name: string) => void;
}) {
  const price = num(values.propertyValue);
  const down = Math.min(num(values.downPayment), price || Infinity);
  const downPct = price > 0 ? (down / price) * 100 : 0;
  const loan = Math.max(0, price - down);
  const ltv = price > 0 ? Math.round((loan / price) * 100) : 0;
  const [pctDraft, setPctDraft] = useState<string | null>(null);
  const pctShown = pctDraft ?? (price > 0 ? String(Math.round(downPct * 10) / 10) : "");
  const setDownPct = (p: number) => onChange("downPayment", String(Math.round((price * Math.min(100, Math.max(0, p))) / 100)));

  return (
    <div className="planner">
      <div className="planner-controls">
        <div className="planner-row">
          <div className="planner-head"><b>Estimated property value</b><span>Drag, or type the amount in the box above</span></div>
          <LoanSlider label="Estimated property value" min={PRICE_MIN} max={PRICE_MAX} step={PRICE_STEP} value={price}
                      bubble={price > 0 ? money(price) : "Drag to set"} valueText={money(price)}
                      onChange={(v) => onChange("propertyValue", String(v))} onDone={() => onBlur("propertyValue")} />
          <span className="planner-scale"><span>{money(PRICE_MIN)}</span><span>{money(PRICE_MAX)}+</span></span>
        </div>

        <div className="planner-row">
          <div className="planner-head">
            <span><b id="planner-down">Down payment</b><span>{price > 0 ? `${money(down)} of ${money(price)}` : "Set the property value first"}</span></span>
            <label className="planner-pct">
              <input type="text" inputMode="decimal" aria-labelledby="planner-down" aria-describedby="planner-pct-sign"
                     value={pctShown} disabled={price <= 0} placeholder="0"
                     onChange={(e) => { const t = e.target.value.replace(/[^0-9.]/g, ""); setPctDraft(t); if (t !== "" && !Number.isNaN(Number(t))) setDownPct(Number(t)); }}
                     onBlur={() => { setPctDraft(null); onBlur("downPayment"); }} />
              <span id="planner-pct-sign">%</span>
            </label>
          </div>
          <LoanSlider label="Down payment percent" min={0} max={DOWN_MAX} step={1} value={downPct} disabled={price <= 0}
                      bubble={`${Math.round(downPct * 10) / 10}%`} valueText={`${Math.round(downPct)} percent, ${money(down)}`}
                      onChange={setDownPct} onDone={() => onBlur("downPayment")} />
          <span className="planner-scale marks" aria-hidden="true">
            {DOWN_MARKS.map((m) => <span key={m} style={{ left: `${(m / DOWN_MAX) * 100}%`, transform: `translateX(-${(m / DOWN_MAX) * 100}%)` }}>{m}%</span>)}
          </span>
        </div>
      </div>

      <aside className="planner-summary" aria-live="polite">
        <span className="planner-label">{label}</span>
        <span className="planner-amount">{money(loan)}</span>
        <span className="planner-ltv">
          <span className="planner-ring" style={{ "--v": ltv } as CSSProperties}><span>{ltv}%</span></span>
          <span><span className="planner-muted">Loan-to-value</span>{price > 0 && <span>You put down <b>{Math.round(downPct * 10) / 10}%</b></span>}</span>
        </span>
        {price > 0 && (
          <span className={`planner-tip ${downPct < 20 || downPct >= 100 ? "warn" : ""}`}>
            {downPct >= 100 ? "With 100% down there is nothing to borrow. Lower the down payment if you need a mortgage."
              : downPct < 20 ? "Under 20% down, conventional loans usually add mortgage insurance."
              : "20% or more down: conventional loans usually skip mortgage insurance."}
          </span>
        )}
      </aside>
    </div>
  );
}

function computed(formula: string, values: Record<string, string>): string {
  if (formula.startsWith("sum(")) {
    const prefix = formula.slice(4, -1).replace("*", "");
    const total = Object.entries(values)
      .filter(([k]) => k.startsWith(prefix))
      .reduce((a, [, v]) => a + num(v), 0);
    return money2(total);
  }
  const [left, right] = formula.split("-").map((s) => s.trim());
  return money(Math.max(0, num(values[left]) - num(values[right])));
}

/* ----------------------------------------------------------- repeatables */
function Repeatable(props: StepProps & { kind: string; title: string }) {
  const { dictionary, kind, rows, onRows, title } = props;
  const spec: RepeatableSpec | undefined = dictionary.repeatables[kind];
  if (!spec) return null;
  const list = rows[kind] ?? [];

  const update = (index: number, key: string, value: string) => {
    const next = list.map((row, i) => (i === index ? { ...row, [key]: value } : row));
    onRows(kind, next);
  };

  const invalidIncome = kind === "employment" && list.filter(row => row.is_current !== false).some(row => ["base", "overtime", "bonuses", "commissions"].some(key => row[key] != null && String(row[key]).trim() !== "" && !/^(?:\$)?[\d,]+(?:\.\d{1,2})?$/.test(String(row[key]).trim())));
  const total = list.filter(row => row.is_current !== false).reduce((a, row) =>
    a + num(row.base) + num(row.overtime) + num(row.bonuses) + num(row.commissions), 0);

  return (
    <section className="card">
      <h2>{title}</h2>
      {spec.hint && <p className="hint">{spec.hint}</p>}

      {kind === "employment" && <DocumentEmployers {...props} list={list} />}
      {kind === "employment" && <EmploymentReview {...props} list={list} />}

      {list.map((row, index) => (
        <div className="rep" key={index}>
          <div className="rep-head">
            <b>{String(row[spec.fields[0].id] ?? "") || `${spec.label} ${index + 1}`}</b>
            {row.source_file_id ? <span className="chip a"><Icon name="spark" />From your document</span> : null}
            <button className="xbtn" aria-label="Remove"
                    onClick={() => onRows(kind, list.filter((_, i) => i !== index))}>
              <Icon name="trash" />
            </button>
          </div>
          {kind === "employment" && <div className="employment-status">
            <label className="cap" htmlFor={`job-status-${index}`}>Employment status</label>
            <select className="ctl" id={`job-status-${index}`} value={row.is_current === false ? "previous" : "current"}
              onChange={e => onRows(kind, list.map((item, i) => i === index ? {...item, is_current: e.target.value === "current", ...(e.target.value === "current" ? {end_date: null} : {})} : item))}>
              <option value="current">Current job — include in monthly income</option><option value="previous">Previous job — employment history only</option>
            </select>
            {row.is_current === false && <div className="f"><label className="cap" htmlFor={`job-end-${index}`}>End date</label>
              <input type="date" className="ctl" id={`job-end-${index}`} value={String(row.end_date ?? "")} onChange={e => update(index, "end_date", e.target.value)} />
              <small>This job's income is excluded from the current monthly total.</small></div>}
          </div>}
          {kind === "employment" && row.is_current !== false && <IncomeSuggestions {...props} row={row} index={index} list={list} />}
          <div className="grid g2">
            {spec.fields.map((f) => (
              <div className="f" key={f.id}>
                <label className="cap" htmlFor={`${kind}${index}_${f.id}`}>{f.label}</label>
                {f.widget === "select" ? (
                  <select id={`${kind}${index}_${f.id}`} className="ctl"
                          value={String(row[f.id] ?? "")}
                          onChange={(e) => update(index, f.id, e.target.value)}>
                    <option value="">Select one</option>
                    {(dictionary.option_sets[f.options ?? ""] ?? []).map((o) => {
                      const v = typeof o === "string" ? o : o.value;
                      return <option key={v} value={v}>{typeof o === "string" ? o : o.label}</option>;
                    })}
                  </select>
                ) : f.widget === "currency" ? (
                  <div className="money">
                    <span className="sym">$</span>
                    <input id={`${kind}${index}_${f.id}`} className="ctl" inputMode="decimal"
                           value={String(row[f.id] ?? "")}
                           onChange={(e) => update(index, f.id, e.target.value)} />
                    {row[f.id] !== undefined && String(row[f.id]).trim() !== "" && !/^(?:\$)?[\d,]+(?:\.\d{1,2})?$/.test(String(row[f.id]).trim()) && <small role="alert" style={{color:"#b42318"}}>Enter a nonnegative monthly amount.</small>}
                    {kind === "employment" && f.id === "base" && row.is_current !== false && num(row[f.id]) <= 0 && <small style={{color:"#b42318"}}>Enter or review a positive monthly base income for this current job.</small>}
                  </div>
                ) : (
                  <input id={`${kind}${index}_${f.id}`} className="ctl"
                         type={f.widget === "date" ? "date" : "text"}
                         placeholder={f.placeholder ?? ""}
                         value={String(row[f.id] ?? "")}
                         onChange={(e) => update(index, f.id, e.target.value)} />
                )}
                {f.id === "base" && row.pay_frequency ? (
                  <p className="help">
                    Monthly base amount from a {String(row.pay_frequency)} printed pay rate. Review it; period gross may contain additional earnings.
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ))}

      <button className="addbtn" onClick={() => onRows(kind, [...list, {}])}>
        <Icon name="plus" />{list.length ? spec.add_another_label : spec.add_label}
      </button>

      {kind === "employment" && list.length > 0 && (
        <div className="totrow">
          <b>Total current monthly employment income</b><span className="amt">{invalidIncome ? "Review invalid amounts" : money2(total)}</span>
        </div>
      )}
    </section>
  );
}

const employerKey = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

function DocumentEmployers(props: StepProps & { list: Record<string, unknown>[] }) {
  const groups = [...new Set(props.employmentSuggestions.map(c => employerKey(c.employer_name)))];
  if (!groups.length) return null;
  return <details className="name-suggestions employer-suggestions"><summary><Icon name="folder" /><span className="suggestion-title">Employers from your documents</span><span className="suggestion-count">{groups.length} found</span></summary><p>Add a missing job here. Multiple documents can support the same job.</p>
    {groups.map(key => {
      const sources = props.employmentSuggestions.filter(c => employerKey(c.employer_name) === key);
      const candidate = sources[0];
      const exists = props.list.some(row => row.is_current !== false && employerKey(row.employer_name) === key);
      return <div className="name-candidate" key={key}><b>{candidate.employer_name}</b><small>{sources.length} supporting {sources.length === 1 ? "document" : "documents"}</small>
        {exists ? <span className="employer-added"><Icon name="check" />Added to your jobs</span> : <button className="btn sec" type="button" onClick={() => props.onRows("employment", [...props.list, {employer_name: candidate.employer_name, is_current: true, base: "", position: ""}])}><Icon name="plus" />Add job</button>}
      </div>;
    })}</details>;
}

function IncomeSuggestions(props: StepProps & { row: Record<string, unknown>; index: number; list: Record<string, unknown>[] }) {
  const candidates = props.employmentSuggestions.filter(c => c.document_type === "paystub" && employerKey(c.employer_name) === employerKey(props.row.employer_name));
  if (!candidates.length) return null;
  return <details className="name-suggestions"><summary>Review document income suggestions</summary>
    <p>Apply only the income for this job and person. Your position and start date will stay unchanged.</p>
    {candidates.map(c => <div className="name-candidate" key={c.file_id}><b>{c.base !== null ? `${money2(num(c.base))} base income per month` : "Base income needs review"}</b>
      <small>{c.employee_name || "Employee name unavailable"} · {c.file_name}{c.page ? ` · page ${c.page}` : ""}</small><small>{c.calculation}</small>{c.gross_pay && <small>Total gross for this period: {money2(num(c.gross_pay))} — may include additional earnings.</small>}
      <div className="name-actions"><button className="btn sec" type="button" onClick={() => props.onOpenSource(c.file_id)}>View source</button>
      <button className="btn" type="button" disabled={c.base === null} onClick={() => props.onRows("employment", props.list.map((row, i) => i === props.index ? {...row, base: c.base, pay_frequency: c.pay_frequency} : row))}>Use this base income</button>
      {c.position && <button className="btn sec" type="button" onClick={() => props.onRows("employment", props.list.map((row, i) => i === props.index ? {...row, position: c.position} : row))}>Use job title: {c.position}</button>}</div>
    </div>)}<small>Save and continue to confirm your choice. Income proposals are alternatives, not amounts to add together.</small>
  </details>;
}

function EmploymentReview(props: StepProps & { list: Record<string, unknown>[] }) {
  const [preview, setPreview] = useState<{ first: number; second: number; merged: Record<string, unknown> } | null>(null);
  useEffect(() => { setPreview(null); }, [props.list]);
  const pairs = props.list.flatMap((row, first) => props.list.flatMap((other, second) =>
    second > first && (row.is_current !== false) === (other.is_current !== false) && employerKey(row.employer_name) && employerKey(row.employer_name) === employerKey(other.employer_name) ? [{first, second}] : []));
  if (!pairs.length) return null;
  const start = (first: number, second: number) => {
    const merged = {...props.list[first]};
    for (const [key, value] of Object.entries(props.list[second])) if (merged[key] === null || merged[key] === undefined || merged[key] === "") merged[key] = value;
    setPreview({first, second, merged});
  };
  return <div className="name-suggestions duplicate-review"><div className="suggestion-warning"><Icon name="alert" /><div><b>Possible duplicate jobs</b><p>Check these entries before continuing. Current jobs both count toward income.</p></div></div>
    {pairs.map(pair => <button type="button" className="btn sec" key={`${pair.first}-${pair.second}`} onClick={() => start(pair.first, pair.second)}>Compare jobs {pair.first + 1} & {pair.second + 1}</button>)}
    {preview && <div className="name-candidate"><h3>Preview combined job</h3><p>Existing values are kept by default. Choose which conflicting details to keep. Amounts will not be added together.</p>
      {props.dictionary.repeatables.employment.fields.map(field => {
        const a = String(props.list[preview.first]?.[field.id] ?? ""), b = String(props.list[preview.second]?.[field.id] ?? "");
        return <div className="f" key={field.id}><label className="cap">{field.label}</label>{a && b && a !== b ?
          <select className="ctl" aria-label={`Keep ${field.label}`} value={String(preview.merged[field.id] ?? "")} onChange={e => setPreview({...preview, merged: {...preview.merged, [field.id]: e.target.value, ...(field.id === "base" ? {pay_frequency: props.list[e.target.value === b ? preview.second : preview.first].pay_frequency} : {})}})}>
            <option value={a}>Entry {preview.first + 1}: {a}</option><option value={b}>Entry {preview.second + 1}: {b}</option>
          </select> : <p>{String(preview.merged[field.id] ?? "") || "Not entered"}</p>}</div>;
      })}
      <div className="name-actions"><button type="button" className="btn" onClick={() => {props.onRows("employment", props.list.flatMap((row, i) => i === preview.second ? [] : [i === preview.first ? {...preview.merged, source_file_id: null} : row])); setPreview(null);}}>Combine these entries</button>
      <button type="button" className="btn sec" onClick={() => setPreview(null)}>Keep separate jobs</button></div><small>Save and continue to persist the combined entry. Documents remain in your vault.</small>
    </div>}
  </div>;
}

/* ---------------------------------------------------------- declarations */
function Declarations(props: StepProps) {
  const { dictionary, declarations, onDeclaration } = props;
  const unanswered = dictionary.declarations.filter((d) => !declarations[d.code]).length;

  return (
    <section className="card">
      <h2>Declarations</h2>
      <p className="hint">
        Fourteen questions every lender has to ask. Answer them yourself: we never fill these
        in for you, and nothing in your documents can answer them.
      </p>
      <div style={{ marginTop: 8 }}>
        {dictionary.declarations.map((d) => (
          <div className="decl" key={d.code}>
            <span className="q"><em>{d.code}.</em>{d.text}</span>
            <Segmented value={declarations[d.code]} onChange={(v) => onDeclaration(d.code, v)} />
          </div>
        ))}
      </div>
      {unanswered > 0 && (
        <p className="err"><Icon name="alert" />
          <span>{unanswered} declaration{unanswered > 1 ? "s" : ""} still need an answer</span>
        </p>
      )}
    </section>
  );
}

/* -------------------------------------------------------------- eConsent */
function EConsent(props: StepProps & { name: string }) {
  const { name, values, onChange } = props;
  return (
    <>
      <p className="hint">Three things this means, in plain words.</p>
      <ul style={{ fontSize: 14, paddingLeft: 20, marginTop: 10 }}>
        <li>We send your disclosures by email instead of post.</li>
        <li>You can sign them on screen, and that signature is legally binding.</li>
        <li>You can ask for paper at any time, free, and change your mind later.</li>
      </ul>
      <details style={{ marginTop: 12 }}>
        <summary style={{ cursor: "pointer", fontSize: 14, fontWeight: 600, color: "var(--accent)" }}>
          Read the full agreement
        </summary>
        <div className="legal">
          <p>You have indicated that you wish to receive and sign the documents relating to your
            mortgage loan application, closing disclosures and other mortgage-related
            communications electronically.</p>
          <p>You are not required to receive or sign documents electronically, and you acknowledge
            that electronic signatures are equivalent and equally binding as traditional
            signatures. If you do not consent, contact us to arrange paper documents.</p>
          <p>You may withdraw your consent at any time. Withdrawing consent may delay your
            transaction. All actions taken before withdrawing consent remain valid.</p>
        </div>
      </details>
      <div style={{ marginTop: 16 }}>
        <Segmented value={values[name]} labels={["I agree", "I do not agree"]}
                   values={["agree", "decline"]} onChange={(v) => onChange(name, v)} />
      </div>
      {values[name] === "decline" && (
        <div className="banner w" style={{ marginTop: 14 }}>
          <Icon name="alert" />
          <div>
            <b>We cannot continue online without this</b>
            Contact your loan officer to discuss receiving paper documents.
          </div>
        </div>
      )}
    </>
  );
}

/* --------------------------------------------------------------- summary */
/** Missing items as rows; unanswered declarations collapse into one row instead of fourteen. */
function missingRows(missing: string[], dictionary: Dictionary): [string, string, string][] {
  const declarations = missing.filter((m) => !dictionary.fields[m] && m.startsWith("Declaration "));
  const rows = missing.filter((m) => !declarations.includes(m))
    .map((m): [string, string, string] => [m, dictionary.fields[m]?.label ?? m, "Still needed"]);
  if (declarations.length === 1) rows.push([declarations[0], declarations[0], "Still needed"]);
  if (declarations.length > 1) rows.push(["declarations", "Declarations", `${declarations.length} still need an answer`]);
  return rows;
}

function Summary(props: StepProps) {
  const { progress, onGo, dictionary, values } = props;
  if (!progress) return null;
  return (
    <section className="summary">
      <h2 className="summary-title">Your application</h2>
      <p className="summary-lede">Everything you have entered, section by section. Anything still needed is marked.</p>
      {progress.steps.map((s, i) => (
        <div className="sumsec" key={s.id}>
          <div className="sumsec-h" style={{ cursor: "default" }}>
            <b>{s.label}</b>
            {s.complete
              ? <span className="chip g"><Icon name="check" />Complete</span>
              : <span className="chip w">{s.missing.length} missing</span>}
            {!s.complete && (
              <button className="summary-fix" onClick={() => onGo(i)}>Fix it<Icon name="chevron" /></button>
            )}
          </div>
          <div className="sumsec-b">
              {Object.entries(dictionary.fields).filter(([name, spec]) => spec.step === s.id && visible(spec, values) && values[name] && !spec.sensitive).map(([name, spec]) => <div className="kv" key={name}><span className="k">{spec.label}</span><span className="v">{spec.widget === "currency" ? money2(num(values[name])) : values[name]}</span></div>)}
              {missingRows(s.missing, dictionary).map(([key, label, note]) => (
                <div className="kv" key={key}>
                  <span className="k">{label}</span>
                  <span className="v missing">{note}</span>
                </div>
              ))}
            </div>
        </div>
      ))}
    </section>
  );
}


/* ------------------------------------------------------------- review step */
/** Plain words under each official question. The official text stays word for word; this only explains it. */
const PLAIN: Record<string, string> = {
  A: "Will you live in this home for most of the year?",
  B: "Are you related to the seller, or do you do business with them?",
  C: "Is anyone lending you money for this home that is not listed, like a family loan for the down payment?",
  D1: "Are you applying for another mortgage somewhere else before this one closes?",
  D2: "Are you opening new credit, like a car loan or a credit card, before closing?",
  E: "Will another loan or claim on this home come first, like a solar or PACE loan?",
  F: "Have you co-signed someone else's debt that is not listed here?",
  G: "Has a court ordered you to pay money that you still owe?",
  H: "Are you behind on a federal debt, like a student loan or back taxes?",
  I: "Are you in a lawsuit where you might have to pay?",
  J: "In the last 7 years, did you hand a home back to a lender to avoid foreclosure?",
  K: "In the last 7 years, did you sell a home for less than you owed on it?",
  L: "In the last 7 years, did a lender take back a home from you?",
  M: "Have you filed for bankruptcy in the last 7 years?",
};

/** Step 6: the application at a glance, electronic documents, and the declarations as a quick answer grid. */
function ReviewStep(props: StepProps) {
  const { dictionary, progress, onGo, declarations, onDeclaration, values, onChange } = props;
  const total = dictionary.declarations.length;
  const answered = dictionary.declarations.filter((d) => declarations[d.code]).length;
  const open = progress ? progress.steps.filter((s) => !s.complete) : [];
  const left = progress ? progress.steps.reduce((n, s) => n + missingRows(s.missing, dictionary).reduce((m, [key]) =>
    m + (key === "declarations" ? s.missing.filter((x) => x.startsWith("Declaration ")).length : 1), 0), 0) : 0;
  const consent = values.econsent;
  const [showConsent, setShowConsent] = useState(!consent);
  useEffect(() => { if (!consent) setShowConsent(true); }, [consent]);

  return (
    <div className="rv">
      <header className="rv-head">
        <div><p className="rv-eyebrow">Step {dictionary.steps.length} of {dictionary.steps.length}</p>
          <h1>Your application at a glance</h1></div>
        <p className="rv-lede">{!progress ? "Checking your answers…" : open.length === 0 ? "Everything is answered. Check it once more, then send it."
          : open.length === progress.steps.length ? "Every section still needs some answers. Use Fix it to jump straight to each one."
          : `${open.length === 1 ? "One section still needs" : `${open.length} sections still need`} answers. Everything else is ready to send.`}</p>
      </header>

      {progress && <div className="rv-tiles">
        {progress.steps.map((s, i) => {
          const n = s.id === "review" ? s.missing.length : missingRows(s.missing, dictionary).length;
          const label = s.label;
          return <div className={"rv-tile" + (s.complete ? "" : " todo")} key={s.id}>
            <div className="rv-tile-top"><b>{label}</b>
              <span className={"rv-chip " + (s.complete ? "ok" : "warn")}>{s.complete ? <><Icon name="check" />Done</> : `${n} left`}</span></div>
            <p>{s.complete ? "Everything answered" : n === 1 ? "One answer still needed" : `${n} answers still needed`}</p>
            {!s.complete && s.id !== "review" && <button type="button" className="rv-fix" onClick={() => onGo(i)}>Fix it<Icon name="chevron" /></button>}
          </div>;
        })}
      </div>}

      <section className="rv-card rv-consent" aria-labelledby="rv-consent-title">
        <span className="rv-consent-ico"><Icon name="pencil" /></span>
        <div className="rv-consent-text">
          <h2 id="rv-consent-title">Electronic documents</h2>
          <p>Your disclosures come by email, you sign them on screen, and you can ask for paper at any time, free.</p>
          {showConsent && <details className="rv-legal"><summary>Read the full agreement</summary>
            <p>You have indicated that you wish to receive and sign the documents relating to your mortgage loan application,
              closing disclosures and other mortgage-related communications electronically.</p>
            <p>You are not required to receive or sign documents electronically, and you acknowledge that electronic signatures
              are equivalent and equally binding as traditional signatures. If you do not consent, contact us to arrange paper documents.</p>
            <p>You may withdraw your consent at any time. Withdrawing consent may delay your transaction. All actions taken before
              withdrawing consent remain valid.</p></details>}
        </div>
        {consent && !showConsent
          ? <div className="rv-consent-done"><span className={"rv-chip " + (consent === "agree" ? "ok" : "warn")}>{consent === "agree" ? <><Icon name="check" />You agreed</> : "You did not agree"}</span>
              <button type="button" className="rv-ghost" onClick={() => setShowConsent(true)}>Change</button></div>
          : <Segmented value={consent} labels={["I agree", "I do not agree"]} values={["agree", "decline"]}
                       onChange={(v) => { onChange("econsent", v); if (v === "agree") setShowConsent(false); }} />}
        {consent === "decline" && <div className="banner w rv-decline"><Icon name="alert" />
          <div><b>We cannot continue online without this</b> Contact your loan officer to discuss receiving paper documents.</div></div>}
      </section>

      <section className="rv-card" aria-labelledby="rv-decl-title">
        <div className="rv-decl-head">
          <div><h2 id="rv-decl-title">Declarations</h2>
            <p>Fourteen questions every lender asks. Answer them yourself: we never fill these in, and nothing in your documents can answer them.
              Use Tab and the arrow keys to move quickly.</p></div>
          <span className={"rv-chip " + (answered === total ? "ok" : "neu")}>{answered} of {total} answered</span>
        </div>
        <table className="rv-grid">
          <thead><tr><th><span className="sr-only">Code</span></th><th>Question</th><th>Yes</th><th>No</th></tr></thead>
          <tbody>{dictionary.declarations.map((d) => {
            const a = declarations[d.code];
            return <tr key={d.code} className={a ? "done" : ""}>
              <td className="rv-code">{d.code}</td>
              <td><span className="rv-q" id={`decl-${d.code}`}>{d.text}</span>{PLAIN[d.code] && <span className="rv-plain">In plain words: {PLAIN[d.code]}</span>}</td>
              {(["yes", "no"] as const).map((v) => <td key={v} className="rv-pick">
                <label className="rv-radio"><input type="radio" name={`decl-${d.code}`} value={v} checked={a === v}
                  aria-label={`${v === "yes" ? "Yes" : "No"}: ${d.text}`} onChange={() => onDeclaration(d.code, v)} /><span aria-hidden="true" /></label></td>)}
            </tr>;
          })}</tbody>
        </table>
        {answered < total && <p className="err"><Icon name="alert" /><span>{total - answered} declaration{total - answered > 1 ? "s" : ""} still need an answer</span></p>}
      </section>

      <details className="rv-every">
        <summary><span>See every answer, section by section</span><small>{left ? `${left} still needed across all sections` : "All answered"}</small></summary>
        <Summary {...props} />
      </details>
    </div>
  );
}
