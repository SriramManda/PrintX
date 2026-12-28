#!/usr/bin/env python3
"""
PrintX QR Drop — Upgraded Local Model (SQLite + DOCX + Live Preview + Two-Way Alerts)
NOT published anywhere — local only inside /Users/sriram/.gemini/antigravity/scratch/PrintX-QR-Model/

Serves:
  /      -> Shop Owner Kiosk (QR code, sound/popup alerts, live preview, SQLite queue)
  /scan  -> Customer Mobile Drop (PDF/DOC/DOCX/Image upload, auto price, live status alerts)
"""

import cgi
import hashlib
import http.cookies
import json
import mimetypes
import os
import platform
import queue
import re
import secrets
import shutil
import socket
import sqlite3
import string
import subprocess
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.expanduser("~/Library/Application Support/PrintX") if platform.system() == "Darwin" else os.path.join(os.path.expanduser("~"), "PrintXData")
UPLOADS_DIR = os.path.join(DATA_DIR, "qr-uploads")
PUBLIC_DIR = os.path.join(ROOT, "public")
QR_BIN = os.path.join(ROOT, "make_qr")
PRINTX_DB = os.path.join(DATA_DIR, "printx.db")
PORT = 8095

os.makedirs(DATA_DIR, exist_ok=True)
os.makedirs(UPLOADS_DIR, exist_ok=True)
os.makedirs(PUBLIC_DIR, exist_ok=True)

DB_LOCK = threading.RLock()
PRINT_QUEUE = queue.Queue()
OWNER_SESSIONS = {}  # session_token -> expiry_epoch
PIN_FAILURES = {}    # ip -> (count, lock_until_epoch)
# In-memory only: resets automatically every time PrintX restarts so owner grants access once per run
PRINTER_SESSION = {"granted": False, "printer": "", "granted_at": ""}
ALLOWED_EXTS = (".pdf", ".doc", ".docx", ".png", ".jpg", ".jpeg", ".webp", ".txt")
FILE_RETENTION_SECONDS = 24 * 60 * 60  # Auto-delete uploaded files after 24 hours

DEFAULT_SETTINGS = {
    "shop_id": "",
    "shop_key": "",
    "shop_name": "PrintX Counter",
    "bw_price": 2.0,
    "color_price": 10.0,
    "duplex_discount_percent": 10,
    "a3_multiplier": 2.0,
    "staple_fee": 5.0,
    "spiral_fee": 40.0,
    "currency": "₹",
    "auto_print": False,
    "selected_printer": "",
    "public_relay_url": "",
    "central_relay_url": "https://printx-relay.mandasriram072.workers.dev",
    "owner_pin_hash": ""
}


def generate_shop_id():
    alphabet = string.ascii_uppercase + string.digits
    code = "".join(secrets.choice(alphabet) for _ in range(6))
    return f"PX-{code}"


def generate_shop_key():
    return secrets.token_urlsafe(24)


def db_connect():
    conn = sqlite3.connect(PRINTX_DB, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    return conn


def init_db():
    with DB_LOCK:
        conn = db_connect()
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS print_jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                operator_id TEXT NOT NULL DEFAULT 'ADMIN',
                computer_name TEXT NOT NULL,
                printer_name TEXT NOT NULL,
                document_name TEXT NOT NULL DEFAULT '',
                source_job_key TEXT NOT NULL DEFAULT '' UNIQUE,
                pages INTEGER NOT NULL DEFAULT 1,
                print_type TEXT NOT NULL DEFAULT 'BW',
                paper_size TEXT NOT NULL DEFAULT 'A4',
                price_per_page REAL NOT NULL DEFAULT 2.0,
                total_cost REAL NOT NULL DEFAULT 2.0,
                needs_review INTEGER NOT NULL DEFAULT 0,
                is_duplex INTEGER NOT NULL DEFAULT 0,
                timestamp TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS qr_jobs (
                id TEXT PRIMARY KEY,
                token_num INTEGER NOT NULL UNIQUE,
                token TEXT NOT NULL UNIQUE,
                filename TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                ext TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                total_pages INTEGER NOT NULL DEFAULT 1,
                pages INTEGER NOT NULL DEFAULT 1,
                page_range TEXT NOT NULL DEFAULT 'all',
                copies INTEGER NOT NULL DEFAULT 1,
                mode TEXT NOT NULL DEFAULT 'BW',
                sides TEXT NOT NULL DEFAULT 'ONE_SIDED',
                paper_size TEXT NOT NULL DEFAULT 'A4',
                orientation TEXT NOT NULL DEFAULT 'PORTRAIT',
                binding TEXT NOT NULL DEFAULT 'NONE',
                customer_name TEXT NOT NULL DEFAULT 'Walk-in Customer',
                customer_phone TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                shop_id TEXT NOT NULL DEFAULT '',
                cost REAL NOT NULL DEFAULT 0.0,
                amount_paid REAL NOT NULL DEFAULT 0.0,
                payment_status TEXT NOT NULL DEFAULT 'pending',
                payment_method TEXT NOT NULL DEFAULT 'NONE',
                approved_at TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'queued',
                dispatch_note TEXT NOT NULL DEFAULT 'Waiting in queue',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS qr_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS cups_qr_map (
                cups_job_key TEXT PRIMARY KEY,
                qr_token TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
        """)
        # Migrate older qr_jobs tables safely
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(qr_jobs);").fetchall()]
        migrations = {
            "shop_id": "TEXT NOT NULL DEFAULT ''",
            "amount_paid": "REAL NOT NULL DEFAULT 0.0",
            "payment_status": "TEXT NOT NULL DEFAULT 'pending'",
            "payment_method": "TEXT NOT NULL DEFAULT 'NONE'",
            "approved_at": "TEXT NOT NULL DEFAULT ''"
        }
        for col, ddl in migrations.items():
            if col not in cols:
                conn.execute(f"ALTER TABLE qr_jobs ADD COLUMN {col} {ddl};")

        for k, v in DEFAULT_SETTINGS.items():
            if k == "shop_id":
                val = generate_shop_id()
            elif k == "shop_key":
                val = generate_shop_key()
            else:
                val = v
            conn.execute(
                "INSERT OR IGNORE INTO qr_settings (key, value) VALUES (?, ?);",
                (k, json.dumps(val))
            )
        # Upgrade empty or legacy Render free-tier default to zero-cold-start Cloudflare Workers relay
        row_rl = conn.execute("SELECT value FROM qr_settings WHERE key = 'central_relay_url';").fetchone()
        existing_rl = json.loads(row_rl["value"]) if row_rl else ""
        if not existing_rl or existing_rl == "https://printx-relay.onrender.com":
            conn.execute(
                "INSERT INTO qr_settings (key, value) VALUES ('central_relay_url', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
                (json.dumps(DEFAULT_SETTINGS["central_relay_url"]),)
            )
        # Ensure existing empty shop_id and shop_key get populated automatically
        for key_name, gen_fn in (
            ("shop_id", generate_shop_id),
            ("shop_key", generate_shop_key),
        ):
            row = conn.execute("SELECT value FROM qr_settings WHERE key = ?;", (key_name,)).fetchone()
            existing = json.loads(row["value"]) if row else ""
            if not existing:
                conn.execute(
                    "INSERT INTO qr_settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
                    (key_name, json.dumps(gen_fn()))
                )
        conn.commit()
        conn.close()


def safe_settings_for_api(s):
    """Never expose secret shop_key or owner_pin_hash over HTTP APIs."""
    out = {k: v for k, v in s.items() if k not in ("shop_key", "owner_pin_hash")}
    out["remote_owner_enabled"] = bool(s.get("owner_pin_hash"))
    return out


def hash_pin(raw_pin: str) -> str:
    return hashlib.sha256(f"printx-owner::{raw_pin}".encode("utf-8")).hexdigest()


OWNER_LOGIN_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PrintX Owner Login</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body style="display:flex;align-items:center;justify-content:center;min-height:100dvh;padding:20px;">
  <div class="card" style="width:min(380px,100%);">
    <h2>PrintX Owner Access</h2>
    <p class="sub">Enter your shop owner PIN to access the kiosk remotely.</p>
    <div id="err" class="error-msg"></div>
    <form id="f">
      <div class="field">
        <label for="pin">Owner PIN</label>
        <input type="password" id="pin" placeholder="Enter PIN" autocomplete="current-password" required>
      </div>
      <button class="btn primary full" type="submit">Unlock Dashboard</button>
    </form>
  </div>
  <script>
    f.onsubmit = async (e) => {
      e.preventDefault();
      err.style.display = "none";
      const res = await fetch("/api/owner/login", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ pin: pin.value })
      });
      const d = await res.json();
      if (!res.ok) {
        err.textContent = d.error || "Invalid PIN";
        err.style.display = "block";
        return;
      }
      location.href = "/";
    };
  </script>
</body>
</html>"""


def get_settings():
    with DB_LOCK:
        conn = db_connect()
        rows = conn.execute("SELECT key, value FROM qr_settings;").fetchall()
        conn.close()
    s = dict(DEFAULT_SETTINGS)
    for r in rows:
        try:
            s[r["key"]] = json.loads(r["value"])
        except Exception:
            s[r["key"]] = r["value"]
    return s


def update_settings(patch):
    def clamp_float(val, fallback, lo, hi):
        try:
            num = float(val)
            if num != num:  # NaN check
                return fallback
            return round(max(lo, min(hi, num)), 2)
        except Exception:
            return fallback

    cur = get_settings()
    with DB_LOCK:
        conn = db_connect()
        numeric_rules = {
            "bw_price": (0.0, 1000.0),
            "color_price": (0.0, 5000.0),
            "duplex_discount_percent": (0.0, 90.0),
            "a3_multiplier": (1.0, 10.0),
            "staple_fee": (0.0, 500.0),
            "spiral_fee": (0.0, 2000.0),
        }
        updated_shared = {}
        for k in ("shop_name", "bw_price", "color_price", "duplex_discount_percent",
                  "a3_multiplier", "staple_fee", "spiral_fee", "auto_print",
                  "selected_printer", "public_relay_url", "central_relay_url"):
            if k in patch:
                val = patch[k]
                if k == "shop_name":
                    val = str(val or "").strip()[:60] or "PrintX Counter"
                    updated_shared["shop_name"] = val
                elif k in numeric_rules:
                    lo, hi = numeric_rules[k]
                    val = clamp_float(val, float(cur.get(k, DEFAULT_SETTINGS[k])), lo, hi)
                    if k == "duplex_discount_percent":
                        val = int(round(val))
                    if k in ("bw_price", "color_price"):
                        updated_shared[k] = val
                elif k == "auto_print":
                    val = bool(val)
                elif k == "selected_printer":
                    val = str(val or "").strip()[:120]
                elif k in ("public_relay_url", "central_relay_url"):
                    val = str(val or "").strip().rstrip("/")
                    if val and not (val.startswith("https://") or val.startswith("http://")):
                        val = "https://" + val
                conn.execute(
                    "INSERT INTO qr_settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
                    (k, json.dumps(val))
                )
        # Keep macOS PrintX app settings table synced with QR Drop shared rates
        if updated_shared:
            has_settings = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings';"
            ).fetchone()
            if has_settings:
                row = conn.execute(
                    "SELECT bw_price_per_page, color_price_per_page, currency, shop_name FROM settings WHERE id = 1;"
                ).fetchone()
                if row:
                    bw_v = updated_shared.get("bw_price", row["bw_price_per_page"])
                    col_v = updated_shared.get("color_price", row["color_price_per_page"])
                    name_v = updated_shared.get("shop_name", row["shop_name"])
                    conn.execute(
                        "UPDATE settings SET bw_price_per_page = ?, color_price_per_page = ?, shop_name = ? WHERE id = 1;",
                        (bw_v, col_v, name_v)
                    )
        conn.commit()
        conn.close()
    return get_settings()


def next_token_num(conn):
    row = conn.execute("SELECT COALESCE(MAX(token_num), 100) + 1 AS nxt FROM qr_jobs;").fetchone()
    nxt = int(row["nxt"])
    # Also scan numeric suffixes of token strings (e.g. PX-102) so token_num and token never collide
    tok_rows = conn.execute("SELECT token FROM qr_jobs;").fetchall()
    used_tokens = set()
    for tr in tok_rows:
        t = tr["token"] or ""
        used_tokens.add(t)
        m = re.match(r"^PX-(\d+)$", t)
        if m:
            nxt = max(nxt, int(m.group(1)) + 1)
    while f"PX-{nxt}" in used_tokens:
        nxt += 1
    return nxt


def upsert_print_ledger(conn, job, settings):
    total_pages = max(1, int(job["pages"]) * int(job["copies"]))
    paid_val = float(job.get("amount_paid", 0.0) or 0.0)
    recorded_cost = paid_val if job.get("payment_status") == "paid" and paid_val > 0 else float(job["cost"])
    rate = round(recorded_cost / total_pages, 2)
    printer_name = settings.get("selected_printer") or "QR Drop Queue"
    pay_tag = f"{job.get('payment_method', 'NONE')}" if job.get("payment_status") == "paid" else "PENDING"
    doc_label = f"[QR #{job['token']} {pay_tag}] {job['filename']}"
    key = f"QR:{job['token']}"
    conn.execute("""
        INSERT INTO print_jobs
        (operator_id, computer_name, printer_name, document_name, source_job_key,
         pages, print_type, paper_size, price_per_page, total_cost, needs_review, is_duplex, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_job_key) DO UPDATE SET
          document_name = excluded.document_name,
          printer_name = excluded.printer_name,
          pages = excluded.pages,
          print_type = excluded.print_type,
          paper_size = excluded.paper_size,
          price_per_page = excluded.price_per_page,
          total_cost = excluded.total_cost,
          is_duplex = excluded.is_duplex,
          needs_review = excluded.needs_review;
    """, (
        job.get("customer_name") or "QR-CUSTOMER",
        "QR Drop (Phone)",
        printer_name,
        doc_label,
        key,
        total_pages,
        job["mode"],
        job["paper_size"],
        rate,
        recorded_cost,
        0 if job["status"] in ("printing", "ready", "paid") else 1,
        1 if job["sides"] == "TWO_SIDED" else 0,
        job["created_at"]
    ))


def cleanup_old_files():
    """Remove uploaded files older than 24 hours to bound disk usage and protect privacy."""
    cutoff = time.time() - FILE_RETENTION_SECONDS
    for name in os.listdir(UPLOADS_DIR):
        fpath = os.path.join(UPLOADS_DIR, name)
        if os.path.isfile(fpath) and os.path.getmtime(fpath) < cutoff:
            try:
                os.remove(fpath)
            except OSError:
                pass


def fifo_print_worker():
    """Single consumer FIFO queue so simultaneous uploads never collide on the printer."""
    while True:
        job_id = PRINT_QUEUE.get()
        try:
            settings = get_settings()
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT * FROM qr_jobs WHERE id = ?;", (job_id,)).fetchone()
                conn.close()
            if row:
                job = dict(row)
                ok, msg, cups_key = dispatch_to_printer(job, settings)
                with DB_LOCK:
                    conn = db_connect()
                    if cups_key:
                        conn.execute(
                            "INSERT OR REPLACE INTO cups_qr_map (cups_job_key, qr_token, created_at) VALUES (?, ?, ?);",
                            (cups_key, job["token"], datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
                        )
                    # Revert to queued on real printer error so the owner sees it needs action
                    new_status = job["status"] if ok else "queued"
                    job["status"] = new_status
                    conn.execute(
                        "UPDATE qr_jobs SET status = ?, dispatch_note = ? WHERE id = ?;",
                        (new_status, msg, job_id)
                    )
                    upsert_print_ledger(conn, job, settings)
                    conn.commit()
                    conn.close()
        except Exception:
            pass
        finally:
            PRINT_QUEUE.task_done()


def relay_post_json(url, payload, shop_key=None, timeout=25):
    data = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json", "User-Agent": "PrintX-Shop/1.0"}
    if shop_key:
        headers["Authorization"] = f"Bearer {shop_key}"
    for attempt in range(2):
        try:
            req = urllib.request.Request(url, data=data, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception:
            if attempt == 1:
                raise
            time.sleep(0.5)


def push_status_async(job):
    threading.Thread(target=push_status_to_central_relay, args=(dict(job),), daemon=True).start()


def push_status_to_central_relay(job):
    settings = get_settings()
    relay_base = (settings.get("central_relay_url") or "").strip().rstrip("/")
    if not relay_base:
        return
    try:
        relay_post_json(
            f"{relay_base}/api/shop/jobs/{job['id']}/ack",
            {
                "shop_id": settings.get("shop_id", ""),
                "status": job.get("status"),
                "payment_status": job.get("payment_status"),
                "dispatch_note": job.get("dispatch_note"),
                "delete_file": True
            },
            shop_key=settings.get("shop_key", ""),
            timeout=25
        )
    except Exception:
        pass


def central_relay_worker():
    """Outbound poller: connects to central PrintX Relay with zero router/Cloudflare setup."""
    last_reg_key = ""
    while True:
        try:
            settings = get_settings()
            relay_base = (settings.get("central_relay_url") or "").strip().rstrip("/")
            shop_id = settings.get("shop_id") or ""
            shop_key = settings.get("shop_key") or ""
            if not relay_base or not shop_id or not shop_key:
                time.sleep(10)
                continue

            reg_payload = {
                "shop_id": shop_id,
                "shop_key": shop_key,
                "shop_name": settings.get("shop_name", "PrintX Shop"),
                "settings": {
                    "bw_price": settings["bw_price"],
                    "color_price": settings["color_price"],
                    "duplex_discount_percent": settings["duplex_discount_percent"],
                    "a3_multiplier": settings["a3_multiplier"],
                    "staple_fee": settings["staple_fee"],
                    "spiral_fee": settings["spiral_fee"]
                }
            }
            reg_sig = json.dumps([relay_base, reg_payload], sort_keys=True)
            if reg_sig != last_reg_key:
                relay_post_json(f"{relay_base}/api/shop/register", reg_payload)
                last_reg_key = reg_sig

            req = urllib.request.Request(
                f"{relay_base}/api/shop/pull?shop={urllib.parse.quote(shop_id)}",
                headers={"Authorization": f"Bearer {shop_key}", "User-Agent": "PrintX-Shop/1.0"}
            )
            with urllib.request.urlopen(req, timeout=25) as resp:
                pulled = json.loads(resp.read().decode("utf-8")).get("jobs", [])

            for rj in pulled:
                dl_req = urllib.request.Request(
                    f"{relay_base}/api/shop/jobs/{rj['id']}/file?shop={urllib.parse.quote(shop_id)}",
                    headers={"Authorization": f"Bearer {shop_key}", "User-Agent": "PrintX-Shop/1.0"}
                )
                with urllib.request.urlopen(dl_req, timeout=30) as dl_resp:
                    raw = dl_resp.read()
                stored_path = os.path.join(UPLOADS_DIR, rj["stored_name"])
                with open(stored_path, "wb") as f:
                    f.write(raw)

                with DB_LOCK:
                    conn = db_connect()
                    already_id = conn.execute("SELECT id FROM qr_jobs WHERE id = ?;", (rj["id"],)).fetchone()
                    if already_id:
                        conn.close()
                        job = {"id": rj["id"], "status": "queued", "payment_status": "pending",
                               "dispatch_note": "Received via PrintX Relay"}
                    else:
                        token_num = next_token_num(conn)
                        req_token = (rj.get("token") or "").strip()
                        token_taken = conn.execute(
                            "SELECT 1 FROM qr_jobs WHERE token = ?;", (req_token,)
                        ).fetchone() if req_token else True
                        if req_token and not token_taken:
                            token = req_token
                            m_tok = re.match(r"^PX-(\d+)$", req_token)
                            if m_tok:
                                cand_num = int(m_tok.group(1))
                                num_taken = conn.execute(
                                    "SELECT 1 FROM qr_jobs WHERE token_num = ?;", (cand_num,)
                                ).fetchone()
                                if not num_taken:
                                    token_num = cand_num
                        else:
                            token = f"PX-{token_num}"
                        auto_go = bool(settings.get("auto_print") and PRINTER_SESSION.get("granted"))
                        job = {
                            "id": rj["id"], "token_num": token_num, "token": token,
                            "filename": rj["filename"], "stored_name": rj["stored_name"],
                            "ext": rj["ext"], "size_bytes": len(raw),
                            "total_pages": rj["total_pages"], "pages": rj["pages"],
                            "page_range": rj["page_range"], "copies": rj["copies"],
                            "mode": rj["mode"], "sides": rj["sides"],
                            "paper_size": rj["paper_size"], "orientation": rj["orientation"],
                            "binding": rj["binding"], "customer_name": rj["customer_name"],
                            "customer_phone": rj["customer_phone"], "notes": rj["notes"],
                            "shop_id": shop_id, "cost": rj["cost"], "amount_paid": 0.0,
                            "payment_status": "pending", "payment_method": "NONE",
                            "approved_at": "",
                            "status": "printing" if auto_go else "queued",
                            "dispatch_note": (
                                "Auto-print (session access granted) — queued for FIFO printer dispatch"
                                if auto_go else "Received via PrintX Relay — waiting for approval"
                            ),
                            "created_at": rj["created_at"]
                        }
                        conn.execute("""
                            INSERT OR IGNORE INTO qr_jobs
                            (id, token_num, token, filename, stored_name, ext, size_bytes, total_pages, pages,
                             page_range, copies, mode, sides, paper_size, orientation, binding,
                             customer_name, customer_phone, notes, shop_id, cost, amount_paid,
                             payment_status, payment_method, approved_at, status, dispatch_note, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                        """, (
                            job["id"], job["token_num"], job["token"], job["filename"], job["stored_name"],
                            job["ext"], job["size_bytes"], job["total_pages"], job["pages"], job["page_range"],
                            job["copies"], job["mode"], job["sides"], job["paper_size"], job["orientation"],
                            job["binding"], job["customer_name"], job["customer_phone"], job["notes"],
                            job["shop_id"], job["cost"], job["amount_paid"], job["payment_status"],
                            job["payment_method"], job["approved_at"], job["status"], job["dispatch_note"],
                            job["created_at"]
                        ))
                        upsert_print_ledger(conn, job, settings)
                        conn.commit()
                        conn.close()
                        if auto_go:
                            PRINT_QUEUE.put(job["id"])

                push_status_to_central_relay(job)
        except Exception:
            pass
        time.sleep(10)


def get_lan_ip():
    try:
        out = subprocess.check_output(["ipconfig", "getifaddr", "en0"], stderr=subprocess.DEVNULL, timeout=2)
        ip = out.decode().strip()
        if ip:
            return ip
    except Exception:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def list_printers():
    if platform.system() == "Windows":
        try:
            out = subprocess.check_output(
                ["powershell", "-NoProfile", "-Command", "Get-Printer | Select-Object -ExpandProperty Name"],
                stderr=subprocess.DEVNULL, timeout=5
            ).decode("utf-8", "ignore")
            printers = [line.strip() for line in out.splitlines() if line.strip()]
            if printers:
                return printers
        except Exception:
            pass
        try:
            out = subprocess.check_output(
                ["wmic", "printer", "get", "name"],
                stderr=subprocess.DEVNULL, timeout=5
            ).decode("utf-8", "ignore")
            return [line.strip() for line in out.splitlines() if line.strip() and line.strip().lower() != "name"]
        except Exception:
            return []
    try:
        out = subprocess.check_output(["lpstat", "-p"], stderr=subprocess.DEVNULL, timeout=3).decode("utf-8", "ignore")
        printers = []
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[0] == "printer":
                printers.append(parts[1])
        return printers
    except Exception:
        return []


def detect_total_pages(filepath, ext):
    """Auto-count pages for PDF and DOCX without external packages."""
    if ext == ".pdf":
        try:
            with open(filepath, "rb") as f:
                raw = f.read(10 * 1024 * 1024)
            # Filter out /Type /Pages (plural)
            pages = re.findall(rb"/Type\s*/Page(?!\s*s)\b", raw)
            if pages:
                return max(1, len(pages)), True
            # Fallback: /Count N inside root Pages dictionary
            counts = [int(m) for m in re.findall(rb"/Count\s+(\d+)", raw)]
            if counts:
                return max(1, max(counts)), True
        except Exception:
            pass
        return 1, False

    if ext == ".docx":
        try:
            with zipfile.ZipFile(filepath, "r") as zf:
                if "docProps/app.xml" in zf.namelist():
                    root = ET.fromstring(zf.read("docProps/app.xml"))
                    for elem in root.iter():
                        if elem.tag.endswith("Pages") and elem.text and elem.text.strip().isdigit():
                            return max(1, int(elem.text.strip())), True
        except Exception:
            pass
        return 1, False

    if ext == ".txt":
        try:
            with open(filepath, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()
            return max(1, (len(lines) + 49) // 50), True
        except Exception:
            return 1, False

    return 1, False


def apply_page_range(total_pages, page_range):
    if not page_range or page_range.strip().lower() in ("", "all"):
        return total_pages
    try:
        selected = set()
        for chunk in page_range.split(","):
            chunk = chunk.strip()
            if "-" in chunk:
                a, b = chunk.split("-", 1)
                ai, bi = max(1, int(a)), max(1, int(b))
                if ai <= bi:
                    selected.update(range(ai, min(bi, total_pages) + 1))
            elif chunk.isdigit():
                p = int(chunk)
                if 1 <= p <= total_pages:
                    selected.add(p)
        if selected:
            return len(selected)
    except Exception:
        pass
    return total_pages


def calc_cost(pages, copies, mode, sides, paper_size, binding, settings):
    rate = float(settings["color_price"]) if mode == "COLOR" else float(settings["bw_price"])
    if paper_size == "A3":
        rate *= float(settings.get("a3_multiplier", 2.0))
    total = pages * copies * rate
    # Duplex discount only applies when printing 2+ pages
    if sides == "TWO_SIDED" and pages >= 2:
        disc = float(settings.get("duplex_discount_percent", 10)) / 100.0
        total *= (1.0 - disc)
    # Finishing fee applies per copy (e.g. 3 spiral-bound copies = 3 bindings)
    if binding == "STAPLE":
        total += float(settings.get("staple_fee", 5.0)) * copies
    elif binding == "SPIRAL":
        total += float(settings.get("spiral_fee", 40.0)) * copies
    return round(total, 2)


def dispatch_to_printer(job, settings):
    printers = list_printers()
    target = settings.get("selected_printer") or (printers[0] if printers else "")
    if not target:
        return True, "No physical printer connected (simulated print ready)", None
    if job["ext"] in (".doc", ".docx"):
        return False, f"Word doc requires manual print: download {job['filename']} and print from Word or Pages", None
    fpath = os.path.join(UPLOADS_DIR, job["stored_name"])
    if not os.path.exists(fpath):
        return False, "Uploaded file missing", None
    if platform.system() == "Windows":
        # Safe PowerShell PrintTo dispatch (uses env vars to avoid shell/quote injection)
        env = os.environ.copy()
        env["PX_FILE"] = os.path.abspath(fpath)
        env["PX_PRINTER"] = target
        try:
            subprocess.check_output(
                [
                    "powershell", "-NoProfile", "-Command",
                    "Start-Process -FilePath $env:PX_FILE -Verb PrintTo -ArgumentList $env:PX_PRINTER -WindowStyle Hidden -ErrorAction Stop"
                ],
                stderr=subprocess.STDOUT, timeout=15, env=env
            )
            notes = []
            if int(job.get("copies", 1) or 1) > 1:
                notes.append(f"verify {job['copies']} copies")
            if job.get("sides") == "TWO_SIDED":
                notes.append("duplex")
            if job.get("mode") == "BW":
                notes.append("grayscale")
            if job.get("page_range") and job["page_range"].strip().lower() not in ("", "all"):
                notes.append(f"pages {job['page_range']}")
            suffix = f" ({', '.join(notes)}: check driver settings)" if notes else ""
            return True, f"Sent to {target}{suffix}", None
        except Exception:
            return False, f"Use Preview or Download and press Ctrl+P to print on {target}", None
    cmd = ["lp", "-d", target, "-n", str(job["copies"]), "-t", f"PrintX_{job['token']}"]
    cmd += ["-o", "sides=two-sided-long-edge" if job["sides"] == "TWO_SIDED" else "sides=one-sided"]
    if job["paper_size"] in ("A4", "A3", "Letter", "Legal"):
        cmd += ["-o", f"media={job['paper_size']}"]
    if job["mode"] == "BW":
        cmd += ["-o", "ColorModel=Gray"]
    if job.get("orientation") == "LANDSCAPE":
        cmd += ["-o", "orientation-requested=4"]
    if job.get("page_range") and job["page_range"].strip().lower() not in ("", "all"):
        cmd += ["-o", f"page-ranges={job['page_range'].strip()}"]
    cmd.append(fpath)
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, timeout=12).decode("utf-8", "ignore")
        # Extract CUPS job id (e.g. "request id is HP_LaserJet-42 (1 file(s))") to prevent double billing
        m = re.search(r"request id is\s+(\S+)", out)
        cups_key = f"CUPS:{m.group(1)}" if m else None
        return True, f"Sent to {target}" + (f" ({m.group(1)})" if m else ""), cups_key
    except Exception as exc:
        return False, f"Printer error (requeued): {exc}", None


def row_to_dict(row):
    return dict(row) if row is not None else None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_file_bytes(self, path, content_type=None, as_attachment=False, download_name=None):
        if not os.path.isfile(path):
            self.send_response(404)
            self.end_headers()
            return
        with open(path, "rb") as f:
            data = f.read()
        ctype = content_type or mimetypes.guess_type(path)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if download_name:
            safe = re.sub(r'[^a-zA-Z0-9._ -]', "_", download_name)
            disp = "attachment" if as_attachment else "inline"
            self.send_header("Content-Disposition", f'{disp}; filename="{safe}"')
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def is_local_owner(self):
        """Allow admin actions only from the owner laptop directly (never via Cloudflare/proxy or LAN)."""
        client_ip = self.client_address[0]
        if client_ip not in ("127.0.0.1", "::1"):
            return False
        for hdr in ("CF-Connecting-IP", "CF-Ray", "X-Forwarded-For", "True-Client-IP"):
            if self.headers.get(hdr):
                return False
        host = (self.headers.get("Host") or "").lower()
        return host.startswith("localhost") or host.startswith("127.0.0.1")

    def has_valid_owner_session(self):
        if not get_settings().get("owner_pin_hash"):
            return False
        cookie_hdr = self.headers.get("Cookie", "")
        if not cookie_hdr:
            return False
        c = http.cookies.SimpleCookie()
        try:
            c.load(cookie_hdr)
        except Exception:
            return False
        if "px_owner" not in c:
            return False
        tok = c["px_owner"].value
        exp = OWNER_SESSIONS.get(tok, 0)
        if exp > time.time():
            return True
        OWNER_SESSIONS.pop(tok, None)
        return False

    def is_authorized_owner(self):
        return self.is_local_owner() or self.has_valid_owner_session()

    def require_owner(self):
        if self.is_authorized_owner():
            return True
        self.send_json(403, {"error": "Admin access is restricted to the shop owner (localhost or valid owner PIN session)."})
        return False

    def do_HEAD(self):
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/owner":
            if self.is_authorized_owner():
                self.send_response(302)
                self.send_header("Location", "/")
                self.end_headers()
                return
            if not get_settings().get("owner_pin_hash"):
                return self.send_json(403, {"error": "Remote owner access is disabled. Enable it by setting an Owner PIN on the shop laptop."})
            body = OWNER_LOGIN_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if path in ("/", "/kiosk", "/kiosk.html"):
            if not self.is_authorized_owner():
                if get_settings().get("owner_pin_hash"):
                    body = OWNER_LOGIN_HTML.encode("utf-8")
                    self.send_response(401)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                return self.send_json(403, {"error": "Shop kiosk dashboard is restricted to the owner laptop. Customers please scan the QR code to open /scan."})
            return self.send_file_bytes(os.path.join(PUBLIC_DIR, "kiosk.html"), "text/html; charset=utf-8")
        if path in ("/scan", "/scan/", "/scan.html"):
            return self.send_file_bytes(os.path.join(PUBLIC_DIR, "scan.html"), "text/html; charset=utf-8")
        if path == "/styles.css":
            return self.send_file_bytes(os.path.join(PUBLIC_DIR, "styles.css"), "text/css; charset=utf-8")
        if path == "/icon.png":
            return self.send_file_bytes(os.path.join(PUBLIC_DIR, "icon.png"), "image/png")

        if path == "/api/health":
            return self.send_json(200, {
                "ok": True,
                "shop_id": get_settings().get("shop_id", ""),
                "queue_depth": PRINT_QUEUE.qsize(),
                "printers_count": len(list_printers())
            })

        if path == "/api/info":
            s = get_settings()
            sid = s.get("shop_id") or ""
            if not self.is_authorized_owner():
                # Public-safe subset for customer phones (no db_path, printers, LAN IP, or relay config)
                return self.send_json(200, {
                    "shop_id": sid,
                    "shop_name": s["shop_name"],
                    "settings": {
                        "bw_price": s["bw_price"],
                        "color_price": s["color_price"],
                        "duplex_discount_percent": s["duplex_discount_percent"],
                        "a3_multiplier": s["a3_multiplier"],
                        "staple_fee": s["staple_fee"],
                        "spiral_fee": s["spiral_fee"],
                        "currency": s["currency"]
                    }
                })
            lan_ip = get_lan_ip()
            relay_base = (s.get("central_relay_url") or s.get("public_relay_url") or "").strip().rstrip("/")
            relay_scan = f"{relay_base}/scan?shop={urllib.parse.quote(sid)}" if relay_base else ""
            return self.send_json(200, {
                "shop_id": sid,
                "shop_name": s["shop_name"],
                "lan_ip": lan_ip,
                "port": PORT,
                "scan_url": f"http://{lan_ip}:{PORT}/scan?shop={urllib.parse.quote(sid)}",
                "local_scan_url": f"http://localhost:{PORT}/scan?shop={urllib.parse.quote(sid)}",
                "relay_scan_url": relay_scan,
                "cloudflared_available": bool(shutil.which("cloudflared")),
                "settings": safe_settings_for_api(s),
                "printer_session": dict(PRINTER_SESSION),
                "printers": list_printers(),
                "storage": "SQLite",
                "db_path": PRINTX_DB
            })

        if path in ("/api/qr", "/api/qr/download"):
            if not self.require_owner():
                return
            s = get_settings()
            sid = s.get("shop_id") or ""
            default_url = f"http://{get_lan_ip()}:{PORT}/scan?shop={urllib.parse.quote(sid)}"
            target = qs.get("url", [default_url])[0][:512]
            is_dl = (path == "/api/qr/download")
            with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as tf:
                tmp_png = tf.name
            try:
                if os.path.exists(QR_BIN) and platform.system() == "Darwin":
                    subprocess.check_call([QR_BIN, target, tmp_png], timeout=5)
                else:
                    # Cross-platform fallback (Windows / Linux) using Python qrcode if installed
                    try:
                        import qrcode
                        img = qrcode.make(target)
                        img.save(tmp_png)
                    except ImportError:
                        return self.send_json(500, {"error": "QR generator not installed. Run: pip install qrcode[pil]"})
                return self.send_file_bytes(
                    tmp_png,
                    "image/png",
                    as_attachment=is_dl,
                    download_name=f"PrintX-QR-{sid}.png" if is_dl else None
                )
            except Exception as exc:
                return self.send_json(500, {"error": str(exc)})
            finally:
                try:
                    os.remove(tmp_png)
                except OSError:
                    pass

        if path == "/api/jobs":
            token = qs.get("token", [None])[0]
            if token:
                with DB_LOCK:
                    conn = db_connect()
                    row = conn.execute("SELECT * FROM qr_jobs WHERE token = ?;", (token,)).fetchone()
                    conn.close()
                if not row:
                    return self.send_json(404, {"error": "Job not found"})
                d = row_to_dict(row)
                if not self.is_authorized_owner():
                    # Strip personal contact info / internal storage names for public token lookup
                    return self.send_json(200, {
                        "token": d["token"],
                        "status": d["status"],
                        "dispatch_note": d["dispatch_note"],
                        "cost": d["cost"],
                        "payment_status": d["payment_status"]
                    })
                return self.send_json(200, d)
            if not self.require_owner():
                return
            with DB_LOCK:
                conn = db_connect()
                rows = conn.execute("SELECT * FROM qr_jobs ORDER BY token_num DESC;").fetchall()
                conn.close()
            return self.send_json(200, {"jobs": [row_to_dict(r) for r in rows], "settings": safe_settings_for_api(get_settings())})

        m = re.match(r"^/api/jobs/([^/]+)/(file|preview)$", path)
        if m:
            if not self.require_owner():
                return
            job_id, kind = m.group(1), m.group(2)
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT * FROM qr_jobs WHERE id = ?;", (job_id,)).fetchone()
                conn.close()
            if not row:
                return self.send_json(404, {"error": "Job not found"})
            return self.send_file_bytes(
                os.path.join(UPLOADS_DIR, row["stored_name"]),
                as_attachment=(kind == "file"),
                download_name=row["filename"]
            )

        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/owner/login":
            ip = self.headers.get("CF-Connecting-IP") or self.client_address[0]
            fails, lock_until = PIN_FAILURES.get(ip, (0, 0))
            if lock_until > time.time():
                return self.send_json(429, {"error": "Too many wrong PIN attempts. Wait 60 seconds and try again."})
            saved_hash = get_settings().get("owner_pin_hash") or ""
            if not saved_hash:
                return self.send_json(403, {"error": "Remote owner PIN is not configured yet."})
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            raw_pin = str(body.get("pin", "")).strip()
            if hash_pin(raw_pin) != saved_hash:
                fails += 1
                if fails >= 5:
                    PIN_FAILURES[ip] = (0, time.time() + 60)
                else:
                    PIN_FAILURES[ip] = (fails, 0)
                return self.send_json(401, {"error": "Incorrect PIN."})
            PIN_FAILURES.pop(ip, None)
            tok = secrets.token_urlsafe(32)
            OWNER_SESSIONS[tok] = time.time() + 24 * 3600
            payload = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Set-Cookie", f"px_owner={tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400")
            self.end_headers()
            self.wfile.write(payload)
            return

        if path == "/api/owner/logout":
            cookie_hdr = self.headers.get("Cookie", "")
            if cookie_hdr:
                c = http.cookies.SimpleCookie()
                try:
                    c.load(cookie_hdr)
                    if "px_owner" in c:
                        OWNER_SESSIONS.pop(c["px_owner"].value, None)
                except Exception:
                    pass
            payload = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Set-Cookie", "px_owner=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0")
            self.end_headers()
            self.wfile.write(payload)
            return

        if path == "/api/owner/pin":
            # Only the physical shop laptop (localhost) can set, rotate, or disable the Remote Owner PIN
            if not self.is_local_owner():
                return self.send_json(403, {"error": "Only the shop laptop (localhost) can change the Owner PIN."})
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            new_pin = str(body.get("pin", "")).strip()
            with DB_LOCK:
                conn = db_connect()
                if not new_pin:
                    conn.execute(
                        "INSERT INTO qr_settings (key, value) VALUES ('owner_pin_hash', '\"\"') "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value;"
                    )
                    OWNER_SESSIONS.clear()
                    msg = "Remote owner access disabled"
                elif len(new_pin) < 4 or len(new_pin) > 24:
                    conn.close()
                    return self.send_json(400, {"error": "PIN must be 4 to 24 characters."})
                else:
                    conn.execute(
                        "INSERT INTO qr_settings (key, value) VALUES ('owner_pin_hash', ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
                        (json.dumps(hash_pin(new_pin)),)
                    )
                    OWNER_SESSIONS.clear()
                    msg = "Remote owner PIN saved (open /owner via your HTTPS URL)"
                conn.commit()
                conn.close()
            return self.send_json(200, {"ok": True, "message": msg, "remote_owner_enabled": bool(new_pin)})

        if path == "/api/upload":
            ctype = self.headers.get("Content-Type", "")
            if "multipart/form-data" not in ctype:
                return self.send_json(400, {"error": "Expected multipart/form-data"})
            form = cgi.FieldStorage(
                fp=self.rfile,
                headers=self.headers,
                environ={"REQUEST_METHOD": "POST", "CONTENT_TYPE": ctype}
            )
            if "file" not in form or not getattr(form["file"], "filename", ""):
                return self.send_json(400, {"error": "Please select a PDF, DOC, DOCX, image, or TXT file."})

            file_item = form["file"]
            orig_name = os.path.basename(file_item.filename)
            ext = os.path.splitext(orig_name.lower())[1]
            if ext not in ALLOWED_EXTS:
                return self.send_json(400, {"error": "Supported files: PDF, DOC, DOCX, JPG, PNG, WEBP, TXT"})

            copies = max(1, min(200, int(form.getvalue("copies", "1") or "1")))
            mode = "COLOR" if form.getvalue("mode", "BW") == "COLOR" else "BW"
            sides = "TWO_SIDED" if form.getvalue("sides", "ONE_SIDED") == "TWO_SIDED" else "ONE_SIDED"
            paper_size = form.getvalue("paper_size", "A4")
            if paper_size not in ("A4", "A3", "Letter", "Legal"):
                paper_size = "A4"
            orientation = "LANDSCAPE" if form.getvalue("orientation", "PORTRAIT") == "LANDSCAPE" else "PORTRAIT"
            page_range = (form.getvalue("page_range", "all") or "all").strip()[:40]
            customer_name = (form.getvalue("customer_name", "Walk-in Customer") or "Walk-in Customer").strip()[:60]
            customer_phone = (form.getvalue("customer_phone", "") or "").strip()[:24]
            notes = (form.getvalue("notes", "") or "").strip()[:200]
            binding = form.getvalue("binding", "NONE")
            if binding not in ("NONE", "STAPLE", "SPIRAL"):
                binding = "NONE"

            job_id = str(int(time.time() * 1000))
            stored_name = f"{job_id}{ext}"
            stored_path = os.path.join(UPLOADS_DIR, stored_name)

            raw_bytes = file_item.file.read()
            if len(raw_bytes) > 25 * 1024 * 1024:
                return self.send_json(400, {"error": "File too large (max 25 MB)."})
            with open(stored_path, "wb") as f:
                f.write(raw_bytes)

            detected_total, was_auto = detect_total_pages(stored_path, ext)
            manual_val = (form.getvalue("manual_pages", "") or "").strip()
            if not was_auto and manual_val.isdigit():
                detected_total = max(1, int(manual_val))
            billable_pages = apply_page_range(detected_total, page_range)

            settings = get_settings()
            owner_shop_id = settings.get("shop_id") or ""
            submitted_shop_id = (form.getvalue("shop_id", "") or "").strip()
            if owner_shop_id and submitted_shop_id and submitted_shop_id != owner_shop_id:
                try:
                    os.remove(stored_path)
                except OSError:
                    pass
                return self.send_json(403, {"error": "This QR code does not match this shop (it may have been regenerated). Please scan the latest QR at the counter."})
            cost = calc_cost(billable_pages, copies, mode, sides, paper_size, binding, settings)

            with DB_LOCK:
                conn = db_connect()
                token_num = next_token_num(conn)
                token = f"PX-{token_num}"
                job = {
                    "id": job_id,
                    "token_num": token_num,
                    "token": token,
                    "filename": orig_name,
                    "stored_name": stored_name,
                    "ext": ext,
                    "size_bytes": len(raw_bytes),
                    "total_pages": detected_total,
                    "pages": billable_pages,
                    "page_range": page_range,
                    "copies": copies,
                    "mode": mode,
                    "sides": sides,
                    "paper_size": paper_size,
                    "orientation": orientation,
                    "binding": binding,
                    "customer_name": customer_name,
                    "customer_phone": customer_phone,
                    "notes": notes,
                    "shop_id": owner_shop_id,
                    "cost": cost,
                    "amount_paid": 0.0,
                    "payment_status": "pending",
                    "payment_method": "NONE",
                    "approved_at": "",
                    "status": "queued",
                    "dispatch_note": "Waiting for owner approval",
                    "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
                }

                # Auto-print runs only after the owner grants printer access once for this running session
                auto_go = bool(settings.get("auto_print") and PRINTER_SESSION.get("granted"))
                if auto_go:
                    job["status"] = "printing"
                    job["dispatch_note"] = "Auto-print (session access granted) — queued for FIFO printer dispatch"

                conn.execute("""
                    INSERT INTO qr_jobs
                    (id, token_num, token, filename, stored_name, ext, size_bytes, total_pages, pages,
                     page_range, copies, mode, sides, paper_size, orientation, binding,
                     customer_name, customer_phone, notes, shop_id, cost, amount_paid,
                     payment_status, payment_method, approved_at, status, dispatch_note, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """, (
                    job["id"], job["token_num"], job["token"], job["filename"], job["stored_name"],
                    job["ext"], job["size_bytes"], job["total_pages"], job["pages"], job["page_range"],
                    job["copies"], job["mode"], job["sides"], job["paper_size"], job["orientation"],
                    job["binding"], job["customer_name"], job["customer_phone"], job["notes"],
                    job["shop_id"], job["cost"], job["amount_paid"], job["payment_status"],
                    job["payment_method"], job["approved_at"], job["status"], job["dispatch_note"],
                    job["created_at"]
                ))
                upsert_print_ledger(conn, job, settings)
                conn.commit()
                conn.close()

            if auto_go:
                PRINT_QUEUE.put(job_id)

            job["auto_detected_pages"] = was_auto
            job["synced_to_printx"] = True
            return self.send_json(201, {"job": job})

        m = re.match(r"^/api/jobs/([^/]+)/approve$", path)
        if m:
            if not self.require_owner():
                return
            job_id = m.group(1)
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            payment_method = str(body.get("payment_method", "UPI")).upper()
            if payment_method not in ("UPI", "CASH", "PENDING"):
                payment_method = "PENDING"
            payment_status = "pending" if payment_method == "PENDING" else "paid"
            settings = get_settings()
            if body.get("grant_session"):
                PRINTER_SESSION["granted"] = True
                PRINTER_SESSION["printer"] = settings.get("selected_printer") or ""
                PRINTER_SESSION["granted_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT * FROM qr_jobs WHERE id = ?;", (job_id,)).fetchone()
                if not row:
                    conn.close()
                    return self.send_json(404, {"error": "Job not found"})
                job = dict(row)
                try:
                    amount_paid = round(max(0.0, float(body.get("amount_paid", job["cost"]))), 2)
                except Exception:
                    amount_paid = float(job["cost"])
                if payment_status == "pending":
                    amount_paid = 0.0
                job["payment_method"] = "NONE" if payment_method == "PENDING" else payment_method
                job["payment_status"] = payment_status
                job["amount_paid"] = amount_paid
                job["approved_at"] = now_str
                job["status"] = "printing"
                job["dispatch_note"] = "Approved — queued for FIFO printer dispatch"
                conn.execute("""
                    UPDATE qr_jobs
                    SET status = ?, dispatch_note = ?, payment_status = ?, payment_method = ?,
                        amount_paid = ?, approved_at = ?
                    WHERE id = ?;
                """, (
                    job["status"], job["dispatch_note"], job["payment_status"],
                    job["payment_method"], job["amount_paid"], job["approved_at"], job_id
                ))
                upsert_print_ledger(conn, job, settings)
                conn.commit()
                conn.close()
            PRINT_QUEUE.put(job_id)
            push_status_async(job)
            return self.send_json(200, {"job": job, "queued_fifo": True})

        m = re.match(r"^/api/jobs/([^/]+)/status$", path)
        if m:
            if not self.require_owner():
                return
            job_id = m.group(1)
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            new_status = body.get("status", "")
            if new_status not in ("queued", "printing", "ready", "paid"):
                return self.send_json(400, {"error": "Invalid status"})
            settings = get_settings()
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT * FROM qr_jobs WHERE id = ?;", (job_id,)).fetchone()
                if not row:
                    conn.close()
                    return self.send_json(404, {"error": "Job not found"})
                job = dict(row)
                job["status"] = new_status
                if new_status == "printing":
                    ok, msg, cups_key = dispatch_to_printer(job, settings)
                    job["dispatch_note"] = msg
                    if cups_key:
                        conn.execute(
                            "INSERT OR REPLACE INTO cups_qr_map (cups_job_key, qr_token, created_at) VALUES (?, ?, ?);",
                            (cups_key, job["token"], datetime.now().strftime("%Y-%m-%d %H:%M:%S"))
                        )
                    if not ok:
                        job["status"] = "queued"
                elif new_status == "ready":
                    job["dispatch_note"] = "Ready for pickup at counter"
                elif new_status == "paid":
                    job["dispatch_note"] = "Paid & handed over"
                conn.execute(
                    "UPDATE qr_jobs SET status = ?, dispatch_note = ? WHERE id = ?;",
                    (job["status"], job["dispatch_note"], job_id)
                )
                upsert_print_ledger(conn, job, settings)
                conn.commit()
                conn.close()
            push_status_async(job)
            return self.send_json(200, {"job": job})

        if path == "/api/qr/regenerate":
            if not self.require_owner():
                return
            new_id = generate_shop_id()
            with DB_LOCK:
                conn = db_connect()
                conn.execute(
                    "INSERT INTO qr_settings (key, value) VALUES ('shop_id', ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value;",
                    (json.dumps(new_id),)
                )
                conn.commit()
                conn.close()
            lan_ip = get_lan_ip()
            return self.send_json(200, {
                "shop_id": new_id,
                "scan_url": f"http://{lan_ip}:{PORT}/scan?shop={urllib.parse.quote(new_id)}",
                "local_scan_url": f"http://localhost:{PORT}/scan?shop={urllib.parse.quote(new_id)}"
            })

        if path == "/api/printer/session":
            if not self.require_owner():
                return
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            granted = bool(body.get("granted", False))
            if "printer" in body:
                update_settings({"selected_printer": body["printer"]})
            s_now = get_settings()
            PRINTER_SESSION["granted"] = granted
            PRINTER_SESSION["printer"] = (s_now.get("selected_printer") or "") if granted else ""
            PRINTER_SESSION["granted_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S") if granted else ""
            if "auto_print" in body:
                update_settings({"auto_print": bool(body["auto_print"]) and granted})
            elif not granted:
                update_settings({"auto_print": False})
            return self.send_json(200, {
                "printer_session": dict(PRINTER_SESSION),
                "settings": safe_settings_for_api(get_settings())
            })

        if path == "/api/settings":
            if not self.require_owner():
                return
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            return self.send_json(200, {"settings": safe_settings_for_api(update_settings(body))})

        self.send_response(404)
        self.end_headers()

    def do_DELETE(self):
        if not self.require_owner():
            return
        parsed = urllib.parse.urlparse(self.path)
        m = re.match(r"^/api/jobs/([^/]+)$", parsed.path)
        if m:
            job_id = m.group(1)
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT * FROM qr_jobs WHERE id = ?;", (job_id,)).fetchone()
                if not row:
                    conn.close()
                    return self.send_json(404, {"error": "Job not found"})
                fpath = os.path.join(UPLOADS_DIR, row["stored_name"])
                if os.path.exists(fpath):
                    try:
                        os.remove(fpath)
                    except OSError:
                        pass
                conn.execute("DELETE FROM qr_jobs WHERE id = ?;", (job_id,))
                conn.execute("DELETE FROM print_jobs WHERE source_job_key = ?;", (f"QR:{row['token']}",))
                conn.commit()
                conn.close()
            return self.send_json(200, {"deleted": job_id})
        self.send_response(404)
        self.end_headers()


if __name__ == "__main__":
    init_db()
    cleanup_old_files()
    threading.Thread(target=fifo_print_worker, daemon=True).start()
    threading.Thread(target=central_relay_worker, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    lan = get_lan_ip()
    s = get_settings()
    sid = s.get("shop_id", "")
    print(f"PrintX QR Drop (SQLite WAL + FIFO Queue + Wi-Fi & 4G/5G Relay)")
    print(f"  Database             : {PRINTX_DB}")
    print(f"  Shop ID              : {sid}")
    print(f"  Shop Kiosk Dashboard : http://localhost:{PORT}/")
    print(f"  Customer Scan (Wi-Fi): http://{lan}:{PORT}/scan?shop={sid}")
    relay_display = s.get("central_relay_url") or s.get("public_relay_url") or ""
    if relay_display:
        print(f"  Customer Scan (4G/5G): {relay_display}/scan?shop={sid}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
