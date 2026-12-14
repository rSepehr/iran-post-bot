#!/usr/bin/env python3
"""Iran Post parcel tracker: fetch status and send it to Telegram.

Runs inside GitHub Actions in two modes:
  1. Scheduled (hourly): for every user who has hourly checks enabled.
  2. Manual: when a user taps "check now". TRACKING_CODE and TELEGRAM_CHAT_ID
     are passed as workflow inputs in this mode.

No secrets are stored in this file. All values come from environment variables.
"""

from __future__ import annotations

import base64
import html
import os
import re
import sys
import threading
import time
import unicodedata
from datetime import datetime
from zoneinfo import ZoneInfo

import requests

# --- Settings ----------------------------------------------------------------

TRACKING_CODE = os.getenv("TRACKING_CODE", "").strip()
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()
ARVAN_EDGE_URL = os.getenv("ARVAN_EDGE_URL", "").strip().rstrip("/")
EDGE_SHARED_SECRET = os.getenv("EDGE_SHARED_SECRET", "").strip()
CF_WORKER_URL = os.getenv("CF_WORKER_URL", "").strip().rstrip("/")
INTERNAL_API_SECRET = os.getenv("INTERNAL_API_SECRET", "").strip()

TEHRAN = ZoneInfo("Asia/Tehran")
OFFICIAL_URL = "https://tracking.post.ir/"
TELEGRAM_TIMEOUT = 25
EDGE_TIMEOUT = 40
MAX_ATTEMPTS = 5    # how many times to retry captcha + lookup
HISTORY_LIMIT = 10  # how many events to show in the message
CODE_RE = re.compile(r"\d{10,30}")

# --- Captcha solving ---------------------------------------------------------

# OCR sometimes reads a letter instead of a digit. This table maps those letters back to digits.
LETTER_TO_DIGIT = {
    "o": "0", "O": "0", "D": "0",
    "l": "1", "I": "1", "i": "1", "|": "1", "!": "1",
    "z": "2", "Z": "2",
    "s": "5", "S": "5",
    "b": "6", "G": "6", "б": "6",
    "t": "7", "T": "7",
    "B": "8",
    "g": "9", "q": "9", "Q": "9",
    "A": "4",
}

_ocr_lock = threading.Lock()
_ocr_engines: dict[bool, object] = {}


def normalize_captcha(raw: str, expect_len: int = 4) -> str:
    """Turn raw OCR output into a digit string of the expected length, or return "" on failure."""
    out = []
    for ch in (raw or "").strip():
        if ch.isdecimal():  # Latin, Persian, Arabic-Indic and full-width digits
            out.append(str(unicodedata.decimal(ch)))
        elif ch in LETTER_TO_DIGIT:
            out.append(LETTER_TO_DIGIT[ch])
    digits = "".join(out)
    return digits if len(digits) == expect_len else ""


def _get_ocr_engine(beta: bool):
    if beta not in _ocr_engines:
        import ddddocr  # heavy library; only imported when a captcha must be solved

        _ocr_engines[beta] = ddddocr.DdddOcr(show_ad=False, beta=beta)
    return _ocr_engines[beta]


def solve_captcha(png_bytes: bytes) -> str:
    with _ocr_lock:
        answer = normalize_captcha(_get_ocr_engine(True).classification(png_bytes))
        if not answer:
            answer = normalize_captcha(_get_ocr_engine(False).classification(png_bytes))
    return answer


# --- Dates and numbers -------------------------------------------------------

def persian_digits(value: str) -> str:
    return str(value).translate(str.maketrans("0123456789", "۰۱۲۳۴۵۶۷۸۹"))


def esc(value) -> str:
    """Escape text so it is safe inside a Telegram HTML message."""
    return html.escape(str(value or ""), quote=False)


def jalali_date(year: int, month: int, day: int) -> tuple[int, int, int]:
    """Convert a Gregorian date to a Jalali (Persian solar) date."""
    month_days = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334]
    if year > 1600:
        jy, gy = 979, year - 1600
    else:
        jy, gy = 0, year - 621
    gy2 = gy + 1 if month > 2 else gy
    days = (
        365 * gy
        + (gy2 + 3) // 4
        - (gy2 + 99) // 100
        + (gy2 + 399) // 400
        - 80
        + day
        + month_days[month - 1]
    )
    jy += 33 * (days // 12053)
    days %= 12053
    jy += 4 * (days // 1461)
    days %= 1461
    if days > 365:
        jy += (days - 1) // 365
        days = (days - 1) % 365
    if days < 186:
        return jy, 1 + days // 31, 1 + days % 31
    return jy, 7 + (days - 186) // 30, 1 + (days - 186) % 30


def now_tehran() -> str:
    now = datetime.now(TEHRAN)
    jy, jm, jd = jalali_date(now.year, now.month, now.day)
    return persian_digits(f"{jy:04d}/{jm:02d}/{jd:02d} - {now:%H:%M}")


# --- Relay (Arvan Edge) ------------------------------------------------------

def edge_post(path: str, payload: dict) -> dict:
    if not ARVAN_EDGE_URL or not EDGE_SHARED_SECRET:
        raise RuntimeError("ARVAN_EDGE_URL / EDGE_SHARED_SECRET missing")
    r = requests.post(
        f"{ARVAN_EDGE_URL}{path}",
        json=payload,
        headers={"Authorization": f"Bearer {EDGE_SHARED_SECRET}"},
        timeout=EDGE_TIMEOUT,
    )
    try:
        data = r.json()
    except ValueError as exc:
        raise RuntimeError(f"relay returned non-JSON (HTTP {r.status_code})") from exc
    if not r.ok or data.get("ok") is False:
        raise RuntimeError(str(data.get("error") or f"HTTP {r.status_code}")[:300])
    return data


# --- Parsing the tracking page -----------------------------------------------

def _clean(fragment: str) -> str:
    text = re.sub(r"<[^>]+>", " ", fragment)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def parse_tracking_page(page: str, code: str) -> dict:
    idx = page.find('id="pnlResult"')
    if idx < 0:
        return {"code": code, "events": [], "raw_found": False}

    seg = page[idx:]
    # Cut off everything after the result block (votes, phone prompt, etc.)
    for marker in ("لطفا شماره موبایل خود را وارد نمایید", 'id="pnlVote"', "نظر سنجی"):
        cut = seg.find(marker)
        if cut > 0:
            seg = seg[:cut]

    date_re = re.compile(
        r"<div class=['\"]newtdheader col-lg-6[^'\"]*['\"][^>]*>(.*?)</div>", re.S
    )
    row_start_re = re.compile(r"<div class=['\"]row newrowdata['\"][^>]*>")

    # Collect date headers and row starts, then sort them by position in the page
    marks: list[tuple[int, str, str]] = []
    for m in date_re.finditer(seg):
        marks.append((m.start(), "date", _clean(m.group(1))))
    for m in row_start_re.finditer(seg):
        marks.append((m.start(), "row", ""))
    marks.sort(key=lambda x: x[0])

    events = []
    current_date = ""
    for i, (pos, kind, val) in enumerate(marks):
        if kind == "date":
            current_date = val
            continue
        # A row runs until the next mark
        end = len(seg)
        for npos, _, _ in marks[i + 1 :]:
            if npos > pos:
                end = npos
                break
        chunk = seg[pos:end]
        cells = [
            _clean(c)
            for c in re.findall(
                r"<div class=['\"]newtddata[^'\"]*['\"][^>]*>(.*?)</div>", chunk, re.S
            )
        ]
        if len(cells) < 4:
            continue
        idx_no, status, location, clock = cells[0], cells[1], cells[2], cells[3]
        if not re.fullmatch(r"\d{1,3}", idx_no or ""):
            continue
        events.append(
            {
                "date": current_date,
                "index": int(idx_no),
                "status": status,
                "location": location,
                "time": clock,
            }
        )
    return {"code": code, "events": events, "raw_found": True}


def parse_error(page: str) -> str:
    for pat in (
        r"کلاس='alert alert-danger'>(.*?)</div>",
        r'class="alert alert-danger">(.*?)</div>',
        r"alert-warning'>(.*?)</div>",
    ):
        m = re.search(pat, page, re.S)
        if m:
            txt = _clean(m.group(1))
            if "رهگیری مرسوله به شماره" in txt:  # generic banner, not a real error
                continue
            return txt
    return ""


# --- Fetching a parcel's status ----------------------------------------------

def track_code(code: str) -> dict:
    started = time.time()
    errors: list[str] = []
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            # Step 1: open the search page to get the form fields and session cookie
            sess = edge_post("/post/session", {"tracking_code": code})
            cookie = sess.get("cookie") or ""
            fields = sess.get("fields") or {}
            if not fields.get("__VIEWSTATE"):
                raise RuntimeError("VIEWSTATE missing")

            # Step 2: download the captcha image and solve it locally
            cap = edge_post("/post/captcha", {"tracking_code": code, "cookie": cookie})
            cookie = cap.get("cookie") or cookie
            b64 = cap.get("image_base64") or ""
            if not b64:
                raise RuntimeError("captcha image missing")

            answer = solve_captcha(base64.b64decode(b64))
            if not answer:
                raise RuntimeError("OCR failed")

            # Step 3: submit the form with the captcha answer
            result = edge_post(
                "/post/submit",
                {
                    "tracking_code": code,
                    "captcha": answer,
                    "cookie": cookie,
                    "fields": fields,
                },
            )
            page = result.get("html") or ""
            parsed = parse_tracking_page(page, code)
            if parsed["events"]:
                return {
                    "ok": True,
                    "code": code,
                    "events": parsed["events"],
                    "attempts": attempt,
                    "elapsed_s": round(time.time() - started, 2),
                }
            err = parse_error(page)
            if err:
                raise RuntimeError(err)
            raise RuntimeError("empty result or captcha rejected")
        except Exception as exc:
            errors.append(f"تلاش {attempt}: {exc}")
            time.sleep(0.35)

    return {
        "ok": False,
        "code": code,
        "error": "؛ ".join(errors[-3:]),
        "elapsed_s": round(time.time() - started, 2),
    }


# --- Building the Telegram message -------------------------------------------

def history_block(events: list[dict]) -> str:
    rows = []
    for ev in events[:HISTORY_LIMIT]:
        when = " ".join(x for x in (ev.get("date"), ev.get("time")) if x)
        row = f"▫️ {esc(persian_digits(when))}\n{esc(ev.get('status'))}"
        if ev.get("location"):
            row += f"\n{esc(ev['location'])}"
        rows.append(row)
    more = len(events) - HISTORY_LIMIT
    if more > 0:
        rows.append(f"و {persian_digits(str(more))} رویداد قدیمی‌تر")
    return "\n\n".join(rows)


def build_message(result: dict) -> str:
    """Build the HTML message that the user receives."""
    code = persian_digits(result.get("code") or "")
    events = sorted(
        result.get("events") or [], key=lambda e: e.get("index", 0), reverse=True
    )

    lines = [
        "📦 <b>کد رهگیری:</b>",
        code,
        "",
        "🕒 <b>زمان رهگیری:</b>",
        now_tehran(),
        "",
    ]

    if not result.get("ok"):
        lines += [
            "📍 <b>آخرین وضعیت:</b>",
            "نتوانستم وضعیت را از سامانه بگیرم. بعداً دوباره امتحان کن.",
            "",
            f"<blockquote expandable>جزئیات خطا:\n{esc(str(result.get('error') or '')[:300])}</blockquote>",
        ]
    elif not events:
        lines += [
            "📍 <b>آخرین وضعیت:</b>",
            "هنوز رویدادی برای این مرسوله ثبت نشده.",
        ]
    else:
        latest = events[0]
        lines += [
            "📍 <b>آخرین وضعیت:</b>",
            esc(latest.get("status") or "نامشخص"),
            "",
            "<blockquote expandable>"
            + "\n".join(
                [
                    "<b>مشاهده جزئیات کامل رهگیری</b>",
                    "",
                    "📍 <b>موقعیت فعلی:</b>",
                    esc(latest.get("location") or "ثبت نشده"),
                    "",
                    "🛣 <b>تاریخچه جابه‌جایی:</b>",
                    history_block(events),
                    "",
                    "🌐 <b>منبع:</b>",
                    f'<a href="{OFFICIAL_URL}">tracking.post.ir</a>',
                ]
            )
            + "</blockquote>",
        ]

    lines += ["", "بابا این بسته ما چرا نمیااااااد 😾"]
    return "\n".join(lines)


# --- Sending to Telegram -----------------------------------------------------

def send_telegram(chat_id: str, text: str) -> None:
    if not TELEGRAM_BOT_TOKEN:
        raise RuntimeError("TELEGRAM_BOT_TOKEN missing")
    r = requests.post(
        f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage",
        json={
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML",
            "link_preview_options": {"is_disabled": True},
        },
        timeout=TELEGRAM_TIMEOUT,
    )
    try:
        data = r.json()
    except ValueError:
        data = {}
    if not r.ok or data.get("ok") is not True:
        raise RuntimeError(data.get("description") or f"Telegram HTTP {r.status_code}")


# --- Job list ----------------------------------------------------------------

def fetch_subscriptions() -> list[tuple[str, str]]:
    """Get the list of hourly subscribers and their codes from the Cloudflare Worker."""
    r = requests.get(
        f"{CF_WORKER_URL}/api/subscriptions",
        headers={"Authorization": f"Bearer {INTERNAL_API_SECRET}"},
        timeout=30,
    )
    data = r.json()
    if not r.ok or not data.get("ok"):
        raise RuntimeError(f"subscriptions API failed (HTTP {r.status_code})")

    jobs: list[tuple[str, str]] = []
    for user in data.get("users") or []:
        chat_id = str(user.get("chat_id") or "")
        for code in user.get("codes") or []:
            if chat_id and CODE_RE.fullmatch(str(code)):
                jobs.append((chat_id, str(code)))
    return jobs


def load_jobs() -> list[tuple[str, str]]:
    """Return the list of (chat_id, tracking_code) pairs to check."""
    if TRACKING_CODE and TELEGRAM_CHAT_ID:  # manual check requested from the bot
        return [(TELEGRAM_CHAT_ID, TRACKING_CODE)]
    if CF_WORKER_URL and INTERNAL_API_SECRET:  # scheduled hourly run
        return fetch_subscriptions()
    return []


def main() -> int:
    if not ARVAN_EDGE_URL or not EDGE_SHARED_SECRET:
        print("ARVAN_EDGE_URL and EDGE_SHARED_SECRET are required", file=sys.stderr)
        return 2
    if not TELEGRAM_BOT_TOKEN:
        print("TELEGRAM_BOT_TOKEN is required", file=sys.stderr)
        return 2

    try:
        jobs = load_jobs()
    except Exception as exc:
        print(f"Could not load jobs: {exc}", file=sys.stderr)
        return 1

    if not jobs:
        print("No tracking jobs.")
        return 0

    print(f"Running {len(jobs)} job(s).")
    failed = 0
    for chat_id, code in jobs:
        # GitHub Actions logs are public for public repos, so we never print the
        # tracking code or the chat ID here.
        result = track_code(code)
        try:
            send_telegram(chat_id, build_message(result))
        except Exception as exc:
            print(f"Telegram send failed: {exc}", file=sys.stderr)
            failed += 1
            continue
        if result["ok"]:
            print(f"OK (attempts: {result['attempts']}, {result['elapsed_s']}s)")
        else:
            failed += 1
            print(f"Tracking failed: {result.get('error', '')}")

    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
