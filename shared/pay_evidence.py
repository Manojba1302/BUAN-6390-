"""Read explicit labelled rate/title only; earnings totals never become contractual rates."""
import re
from datetime import datetime
from decimal import Decimal, InvalidOperation

RATE = re.compile(r"Pay\s+Rate\s*:\s*\$?([\d,]+\.\d{2})\s+(Semi[ -]?monthly|Bi[ -]?weekly|Weekly|Monthly|Annual(?:ly)?|Hourly)\b", re.I)
TITLE = re.compile(r"(?mi)^[ \t]*(?:Job[ \t]+Title|Position)[ \t]*:[ \t]*([^\r\n]+?)(?=[ \t]+(?:Pay[ \t]+Rate|Employee|Employer|Department|Location|Gross[ \t]+Pay)[ \t]*:|\r?$)")


# The date may sit on the line after its label: many PDFs store the label and the value as separate pieces.
ISSUE_DATE = re.compile(
    r"\b(?:pay date|payment date|check date|cheque date|advice date|deposit date|date paid|date issued)[ \t]*:?[ \t]*(?:\r?\n[ \t]*)?"
    r"(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})\b", re.I)
LABELLED_RATE = re.compile(
    r"\b(?:pay rate|hourly rate|base rate|rate of pay)[ \t]*:?[ \t]*"
    r"\$?[ \t]*(\d+(?:,\d{3})*(?:\.\d{1,4})?)(?![\d.,])", re.I)


def printed_terms(pages):
    candidates = {}
    for page in pages:
        text = page.get("text") or ""
        for match in LABELLED_RATE.finditer(text):
            _add(candidates, "pay_rate", match[1].replace(",", ""), match[0], page)
        for match in ISSUE_DATE.finditer(text):
            value = match[1].replace("/", "-")
            try:
                date = datetime.strptime(value, "%Y-%m-%d" if len(value.split("-")[0]) == 4 else "%m-%d-%Y")
            except ValueError:
                continue
            _add(candidates, "pay_date", date.date().isoformat(), match[0], page)
    return {key: next(iter(options.values())) for key, options in candidates.items() if len(options) == 1}


def recover(tag, pages, existing):
    if tag != "paystub":
        return {}
    candidates = {}
    for page in pages:
        text = page.get("text") or ""
        for match in RATE.finditer(text):
            basis = re.sub(r"[ -]", "", match[2].lower()).replace("annually", "annual")
            _add(candidates, "pay_rate", match[1].replace(",", ""), match[0], page)
            _add(candidates, "pay_rate_basis", basis, match[0], page)
        for match in TITLE.finditer(text):
            if valid_title(match[1]):
                _add(candidates, "position", match[1].strip(), match[0], page)
    _recover_amounts(candidates, pages)
    _check_rate_pair(candidates, existing)
    return {key: next(iter(options.values())) for key, options in candidates.items()
            if key not in existing and len(options) == 1}


def _add(candidates, key, value, quote, page):
    candidates.setdefault(key, {})[value] = {"value": value, "normalized": value,
        "quote": quote, "page": page.get("page"), "method": page.get("method")}


def _check_rate_pair(candidates, existing):
    keys = ("pay_rate", "pay_rate_basis")
    compatible = all(len(candidates.get(key, {})) == 1 for key in keys)
    for key in keys:
        if key not in existing or not compatible:
            continue
        old = str(existing[key].get("value") or "").replace(",", "").strip()
        new = next(iter(candidates[key]))
        try:
            compatible = Decimal(old) == Decimal(new) if key == "pay_rate" else old.lower() == new
        except InvalidOperation:
            compatible = False
    if not compatible:
        for key in keys:
            candidates.pop(key, None)


def valid_title(value):
    text = str(value or "").strip()
    return bool(text) and not re.search(r"^(?:pay\s*rate|job\s*title|position|employee(?:\s+name)?|employer|gross\s*pay|department|location)\s*:", text, re.I)


def title_matches_quote(value, quote):
    expected = " ".join(str(value or "").casefold().split())
    return bool(expected) and any(valid_title(match[1]) and " ".join(match[1].casefold().split()) == expected
                                  for match in TITLE.finditer(quote or ""))


def aligned_labels(page):
    """Recover label/value rows by PDF coordinates, rather than content-stream order."""
    words = page.get_text("words")
    lines = []
    for label in ("Job Title:", "Position:", "Pay Rate:"):
        for rect in page.search_for(label):
            center = (rect.y0 + rect.y1) / 2
            row = sorted((w for w in words if w[0] >= rect.x1 - 1
                          and abs((w[1] + w[3]) / 2 - center) < 2), key=lambda w: w[0])
            values = []
            for word in row:
                if word[0] > rect.x1 + 220 or word[4].endswith(":"):
                    break
                values.append(word[4])
            if values:
                lines.append(label + " " + " ".join(values))
    lines.extend(_aligned_amounts(page, words))
    lines.extend(_summary_amounts(page, words))
    lines.extend(_column_amounts(page, words))
    return "\n".join(lines)


AMOUNT_LABELS = {
    "gross_pay": r"gross (?:pay|earnings)",
    "net_pay": r"net pay",
    "ytd_gross": r"(?:ytd gross(?: (?:pay|earnings))?|gross ytd|year[ -]to[ -]date gross(?: (?:pay|earnings))?)",
    "regular_pay": r"regular (?:pay|earnings)",
    "overtime_pay": r"overtime(?: (?:pay|earnings))?",
    "bonus_pay": r"bonus(?: pay)?",
    "total_deductions": r"total deductions",
    "federal_withholding": r"(?:federal (?:income tax|withholding)|fed withholding)",
}


AMOUNT = r"\$?([\d,]+\.\d{2})"
SEPARATOR = r"\s*(?::|\.{2,}|\s)\s*"          # "Gross Pay: 1.00", "Gross Pay ..... 1.00", "Gross Pay 1.00"
CURRENT_YTD = re.compile(r"\bcurrent\b.*\bytd\b|\bthis period\b.*\byear to date\b", re.I)


def _recover_amounts(candidates, pages):
    """Single-amount labelled rows, and "label current ytd" rows under a Current/YTD header.

    Any other multi-amount row stays unknown, so a year-to-date figure is never read as current.
    """
    for page in pages:
        text = page.get("text") or ""
        two_columns = bool(CURRENT_YTD.search(text))
        for line in text.splitlines():
            for key, label in AMOUNT_LABELS.items():
                _match_amount_row(candidates, key, label, line, page, two_columns)


def _match_amount_row(candidates, key, label, line, page, two_columns):
    start = r"^\s*(?:current(?: period)?\s+)?" + label + SEPARATOR
    single = re.fullmatch(start + AMOUNT + r"\s*$", line, re.I)
    pair = two_columns and re.fullmatch(start + AMOUNT + r"\s+" + AMOUNT + r"\s*$", line, re.I)
    if single:
        _add(candidates, key, single[1].replace(",", ""), line.strip(), page)
    elif pair:
        _add(candidates, key, pair[1].replace(",", ""), line.strip(), page)
        if key == "gross_pay":
            _add(candidates, "ytd_gross", pair[2].replace(",", ""), line.strip(), page)


TABLE_LABELS = {"Regular (T)":"Regular earnings", "Regular Pay":"Regular earnings", "Overtime":"Overtime", "Fed Withholdng":"Federal withholding", "Federal Withholding":"Federal withholding"}


def _aligned_amounts(page, words):
    lines = []
    for printed, canonical in TABLE_LABELS.items():
        for rect in page.search_for(printed):
            value = _current_amount(words, rect)
            if value is not None:
                lines.append(f"{canonical}: {value}")
    return lines


def _current_amount(words, rect):
    center = (rect.y0 + rect.y1) / 2
    headers = [w for w in words if w[4].lower() == "current" and w[0] > rect.x1 and 0 < center - (w[1]+w[3])/2 < 25]
    if not headers:
        return None
    header = min(headers, key=lambda w: w[0])
    ytd = [w for w in words if w[4].lower() == "ytd" and w[0] > header[2] and abs(w[1]-header[1]) < 3]
    if not ytd:
        return None
    right = min(w[0] for w in ytd)
    amounts = [w[4] for w in words if w[0] >= header[0]-5 and w[2] < right and abs((w[1]+w[3])/2-center) < 2 and re.fullmatch(r"[\d,]+\.\d{2}", w[4])]
    if len(amounts) == 1:
        return amounts[0]
    return _earnings_amount(words, header, right, center)


def _earnings_amount(words, header, right, center):
    columns = [w for w in words if w[4].lower() == "earnings" and header[0] < w[0] < right and header[1] < w[1] < center]
    if len(columns) != 1:
        return None
    values = [w[4] for w in words if abs(w[2]-columns[0][2]) < 3 and abs((w[1]+w[3])/2-center) < 2 and re.fullmatch(r"[\d,]+\.\d{2}",w[4])]
    return values[0] if len(values) == 1 else None


# "Gross pay   2,522.00   52,460.00" under a "This period | Year to date" header, where the PDF stores
# the label and each amount as separate pieces, so the page text never puts them on one line.
COLUMN_HEADERS = (("This Period", "Year to Date"), ("Current", "YTD"))
COLUMN_ROWS = (("Gross Pay", "Gross pay", "Ytd gross"), ("Gross Earnings", "Gross pay", "Ytd gross"),
               ("Net Pay", "Net pay", None))
MONEY = re.compile(r"\$?[\d,]+\.\d{2}")


def _column_amounts(page, words):
    """Read gross and net pay by position: each amount belongs to the column header above it.

    Only an unambiguous layout is read: one header pair on one row, the current column left of the
    year-to-date column, one matching row label, and at most one amount under each header.
    Anything else returns nothing, so a year-to-date figure is never read as the current one.
    """
    current, ytd = _column_headers(page)
    if current is None:
        return []
    lines = []
    for printed, current_label, ytd_label in COLUMN_ROWS:
        rows = [r for r in page.search_for(printed) if r.y0 > current.y1]
        if len(rows) != 1:
            continue
        row = rows[0]
        center = (row.y0 + row.y1) / 2
        amounts = [w for w in words if w[0] >= row.x1 and abs((w[1] + w[3]) / 2 - center) < 2
                   and MONEY.fullmatch(w[4])]
        under_current = [w[4] for w in amounts if _under(w, current) and not _under(w, ytd)]
        under_ytd = [w[4] for w in amounts if _under(w, ytd) and not _under(w, current)]
        if len(under_current) == 1:
            lines.append(f"{current_label}: {under_current[0]}")
        if ytd_label and len(under_ytd) == 1:
            lines.append(f"{ytd_label}: {under_ytd[0]}")
    return lines


def _column_headers(page):
    for left, right in COLUMN_HEADERS:
        lefts, rights = page.search_for(left), page.search_for(right)
        if len(lefts) == 1 and len(rights) == 1 and abs(lefts[0].y0 - rights[0].y0) < 3 \
                and lefts[0].x1 < rights[0].x0:
            return lefts[0], rights[0]
    return None, None


def _under(word, header, slack=12):
    """The amount's horizontal span overlaps the header's, allowing for right- or left-aligned figures."""
    return word[2] >= header.x0 - slack and word[0] <= header.x1 + slack


SUMMARY_LABELS = ("TOTAL GROSS", "FED TAXABLE GROSS", "TOTAL TAXES", "TOTAL DEDUCTIONS", "NET PAY")


def _summary_amounts(page, words):
    anchor = page.search_for("TOTAL DEDUCTIONS")
    if len(anchor) != 1:
        return []
    headers = [(label,rect) for label in SUMMARY_LABELS for rect in page.search_for(label) if abs(rect.y0-anchor[0].y0)<2]
    headers.sort(key=lambda item:item[1].x0)
    if len(headers)!=5:
        return []
    lines=[]
    pairs=(("current","TOTAL GROSS","Gross pay"),("current","TOTAL DEDUCTIONS","Total deductions"),("current","NET PAY","Net pay"),("ytd","TOTAL GROSS","Ytd gross"))
    for row,label,canonical in pairs:
        candidates=[w for w in words if w[4].lower()==row and 0<(w[1]+w[3])/2-(anchor[0].y0+anchor[0].y1)/2<26]
        if len(candidates)==1:
            value=_summary_value(headers,words,candidates[0],label,page.rect.width)
            if value is not None:
                lines.append(canonical+": "+value)
    return lines


def _summary_value(headers,words,row,label,width):
    i=next(i for i,(name,_) in enumerate(headers) if name==label)
    centers=[(rect.x0+rect.x1)/2 for _,rect in headers]
    left=(centers[i-1]+centers[i])/2 if i else 0
    right=(centers[i]+centers[i+1])/2 if i<len(centers)-1 else width
    center=(row[1]+row[3])/2
    amounts=[w[4] for w in words if left<w[0] and w[2]<right and abs((w[1]+w[3])/2-center)<2 and re.fullmatch(r"[\d,]+\.\d{2}",w[4])]
    return amounts[0] if len(amounts)==1 else None
