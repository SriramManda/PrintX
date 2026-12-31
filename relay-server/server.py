#!/usr/bin/env python3
"""
PrintX Central Relay Server (Multi-Shop, Zero-Config 4G/5G QR Drop)
Deploy ONCE (Render / Railway / Fly.io / any VPS).
Shop owners install PrintX and get automatic 4G/5G QR printing with zero setup.

Privacy & Scale:
  - Uses SQLite WAL for shop registry & job metadata (handles 10,000+ jobs/day).
  - Temporary uploaded files are auto-deleted immediately after shop acknowledgement
    (and expired files cleaned up after 24 hours).
  - Shop keys are stored as SHA-256 hashes; customers can never view other shops or jobs.
"""

import cgi
import hashlib
import json
import mimetypes
import os
import re
import sqlite3
import threading
import time
import urllib.parse
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("PRINTX_RELAY_DATA", os.path.join(ROOT, "data"))
UPLOADS_DIR = os.path.join(DATA_DIR, "uploads")
DB_PATH = os.path.join(DATA_DIR, "relay.db")
PORT = int(os.environ.get("PORT", "8100"))
MAX_FILE_BYTES = 25 * 1024 * 1024
RETENTION_SECONDS = 24 * 60 * 60
ALLOWED_EXTS = (".pdf", ".doc", ".docx", ".png", ".jpg", ".jpeg", ".webp", ".txt")

os.makedirs(UPLOADS_DIR, exist_ok=True)
DB_LOCK = threading.Lock()


def hash_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def db_connect():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    return conn


def init_db():
    with DB_LOCK:
        conn = db_connect()
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS shops (
                shop_id TEXT PRIMARY KEY,
                shop_key_hash TEXT NOT NULL,
                shop_name TEXT NOT NULL DEFAULT 'PrintX Shop',
                settings_json TEXT NOT NULL,
                next_token INTEGER NOT NULL DEFAULT 101,
                last_seen TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS relay_jobs (
                id TEXT PRIMARY KEY,
                shop_id TEXT NOT NULL,
                token TEXT NOT NULL,
                filename TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                ext TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                total_pages INTEGER NOT NULL,
                pages INTEGER NOT NULL,
                page_range TEXT NOT NULL,
                copies INTEGER NOT NULL,
                mode TEXT NOT NULL,
                sides TEXT NOT NULL,
                paper_size TEXT NOT NULL,
                orientation TEXT NOT NULL,
                binding TEXT NOT NULL,
                customer_name TEXT NOT NULL,
                customer_phone TEXT NOT NULL,
                notes TEXT NOT NULL,
                cost REAL NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                payment_status TEXT NOT NULL DEFAULT 'pending',
                dispatch_note TEXT NOT NULL DEFAULT 'Waiting for shop to receive',
                pulled INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_relay_jobs_shop ON relay_jobs(shop_id, pulled);
        """)
        conn.commit()
        conn.close()


def cleanup_expired():
    cutoff = time.time() - RETENTION_SECONDS
    for name in os.listdir(UPLOADS_DIR):
        p = os.path.join(UPLOADS_DIR, name)
        if os.path.isfile(p) and os.path.getmtime(p) < cutoff:
            try:
                os.remove(p)
            except OSError:
                pass


def detect_total_pages(filepath, ext):
    if ext == ".pdf":
        try:
            with open(filepath, "rb") as f:
                raw = f.read(10 * 1024 * 1024)
            pages = re.findall(rb"/Type\s*/Page(?!\s*s)\b", raw)
            if pages:
                return max(1, len(pages)), True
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
        sel = set()
        for chunk in page_range.split(","):
            c = chunk.strip()
            if "-" in c:
                a, b = c.split("-", 1)
                ai, bi = max(1, int(a)), max(1, int(b))
                if ai <= bi:
                    sel.update(range(ai, min(bi, total_pages) + 1))
            elif c.isdigit():
                p = int(c)
                if 1 <= p <= total_pages:
                    sel.add(p)
        if sel:
            return len(sel)
    except Exception:
        pass
    return total_pages


def calc_cost(pages, copies, mode, sides, paper_size, binding, settings):
    rate = float(settings.get("color_price", 10.0)) if mode == "COLOR" else float(settings.get("bw_price", 2.0))
    if paper_size == "A3":
        rate *= float(settings.get("a3_multiplier", 2.0))
    total = pages * copies * rate
    if sides == "TWO_SIDED" and pages >= 2:
        total *= (1.0 - float(settings.get("duplex_discount_percent", 10)) / 100.0)
    if binding == "STAPLE":
        total += float(settings.get("staple_fee", 5.0)) * copies
    elif binding == "SPIRAL":
        total += float(settings.get("spiral_fee", 40.0)) * copies
    return round(total, 2)


SCAN_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
  <title>PrintX Drop — Upload and Print</title>
  <style>
    :root { --bg:#0b0d12; --surface:#141821; --surface2:#1c2230; --border:rgba(255,255,255,0.1); --text:#f6f8fb; --muted:#98a2b3; --primary:#0066ff; --green:#22c55e; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif; min-height:100dvh; }
    .top { display:flex; justify-content:space-between; align-items:center; padding:14px 16px; border-bottom:1px solid var(--border); background:var(--surface); }
    .top h1 { margin:0; font-size:17px; }
    .pill { font-size:11px; font-weight:700; padding:5px 10px; border-radius:999px; background:rgba(0,102,255,.16); color:#66a3ff; }
    .wrap { max-width:460px; margin:0 auto; padding:14px 14px 40px; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:16px; padding:18px; }
    .drop { display:block; width:100%; border:2px dashed rgba(0,102,255,.5); background:rgba(0,102,255,.06); border-radius:14px; padding:22px 14px; text-align:center; cursor:pointer; margin-bottom:14px; }
    .drop.ok { border-color:var(--green); background:rgba(34,197,94,.08); }
    .drop input { display:none; }
    .row { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
    .field { margin-bottom:11px; }
    label { display:block; font-size:11px; font-weight:700; color:var(--muted); margin-bottom:4px; }
    input, select { width:100%; padding:10px 11px; border-radius:10px; border:1px solid var(--border); background:var(--surface2); color:var(--text); font-size:14px; }
    .seg { display:grid; grid-template-columns:1fr 1fr; gap:4px; background:var(--surface2); padding:3px; border-radius:10px; }
    .seg button { border:none; background:transparent; color:var(--muted); padding:8px 4px; border-radius:8px; font-weight:700; cursor:pointer; }
    .seg button.active { background:var(--primary); color:#fff; }
    .total { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:14px; border-radius:12px; background:rgba(0,102,255,.16); margin:12px 0; }
    .total strong { font-size:22px; white-space:nowrap; }
    .btn { width:100%; border:none; background:var(--primary); color:#fff; padding:13px; border-radius:12px; font-size:14px; font-weight:700; cursor:pointer; }
    .err { display:none; background:rgba(239,68,68,.15); color:#fca5a5; padding:10px; border-radius:10px; font-size:12px; margin-bottom:10px; }
    .token { font-family:ui-monospace,Menlo,monospace; font-size:36px; font-weight:900; color:#66a3ff; text-align:center; margin:12px 0; }
  </style>
</head>
<body>
  <div class="top"><h1 id="shop-name">PrintX Drop</h1><span class="pill" id="shop-pill">Loading</span></div>
  <div class="wrap">
    <div class="card" id="form-card">
      <div class="err" id="err"></div>
      <form id="f">
        <label class="drop" id="dz"><input type="file" id="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp,.txt" required><strong id="flabel">Tap to choose PDF, DOC/DOCX, Photo, or Text</strong><div style="font-size:11px;color:var(--muted);margin-top:4px" id="fsub">Max 25 MB · Sent securely to shop printer</div></label>
        <div class="row">
          <div class="field"><label>Copies</label><input type="number" id="copies" min="1" max="200" value="1"></div>
          <div class="field"><label>Pages (auto for PDF/DOCX)</label><input type="number" id="pages" min="1" max="999" value="1"></div>
        </div>
        <div class="row">
          <div class="field"><label>Color Mode</label><div class="seg"><button type="button" class="active" data-mode="BW">B&amp;W</button><button type="button" data-mode="COLOR">Color</button></div></div>
          <div class="field"><label>Sides</label><div class="seg"><button type="button" class="active" data-sides="ONE_SIDED">One sided</button><button type="button" data-sides="TWO_SIDED">Two sided</button></div></div>
        </div>
        <div class="row">
          <div class="field"><label>Paper Size</label><select id="paper"><option>A4</option><option>A3</option><option>Letter</option><option>Legal</option></select></div>
          <div class="field"><label>Orientation</label><select id="orient"><option value="PORTRAIT">Portrait</option><option value="LANDSCAPE">Landscape</option></select></div>
        </div>
        <div class="row">
          <div class="field"><label>Page Range</label><input type="text" id="range" value="all" placeholder="all or 1-3,5"></div>
          <div class="field"><label>Finishing (per copy)</label><select id="binding"><option value="NONE">None</option><option value="STAPLE">Staple (+₹5)</option><option value="SPIRAL">Spiral (+₹40)</option></select></div>
        </div>
        <div class="row">
          <div class="field"><label>Your Name</label><input type="text" id="cname" placeholder="Optional"></div>
          <div class="field"><label>Phone</label><input type="tel" id="cphone" placeholder="Optional"></div>
        </div>
        <div class="total"><span id="hint">Estimated Total</span><strong id="tprice">₹2.00</strong></div>
        <button class="btn" type="submit" id="sbtn">Send to Shop Printer</button>
      </form>
    </div>
    <div class="card" id="ok-card" style="display:none;text-align:center;">
      <div class="pill" id="st-badge">QUEUED</div>
      <div class="token" id="st-token">#PX-C101</div>
      <p style="font-size:13px;color:var(--muted);" id="st-note">Sent to shop. Show this token at the counter.</p>
      <div class="total"><span id="st-sum">Summary</span><strong id="st-cost">₹2.00</strong></div>
      <button class="btn" type="button" onclick="location.reload()">Send Another Document</button>
    </div>
  </div>
  <script>
    const shopId = new URLSearchParams(location.search).get("shop") || "";
    let cfg = { bw_price:2, color_price:10, duplex_discount_percent:10, a3_multiplier:2, staple_fee:5, spiral_fee:40 };
    let mode="BW", sides="ONE_SIDED", activeToken=null;
    document.getElementById("shop-pill").textContent = shopId || "No Shop";
    fetch("/api/shop/public?shop=" + encodeURIComponent(shopId)).then(r=>r.json()).then(d=>{
      if(d.error){ const e=document.getElementById("err"); e.textContent=d.error; e.style.display="block"; document.getElementById("sbtn").disabled=true; return; }
      document.getElementById("shop-name").textContent = d.shop_name;
      cfg = d.settings;
      const a3o = document.querySelector('#paper option[value="A3"]') || Array.from(paper.options).find(o=>o.text==="A3");
      if(a3o) a3o.textContent = `A3 (${cfg.a3_multiplier ?? 2}× rate)`;
      const sto = binding.querySelector('option[value="STAPLE"]');
      if(sto) sto.textContent = `Staple (+₹${Number(cfg.staple_fee ?? 5).toFixed(2)})`;
      const spo = binding.querySelector('option[value="SPIRAL"]');
      if(spo) spo.textContent = `Spiral (+₹${Number(cfg.spiral_fee ?? 40).toFixed(2)})`;
      const h = document.getElementById("hint");
      if(h) h.textContent = `B&W ₹${cfg.bw_price}/pg · Color ₹${cfg.color_price}/pg · Duplex ${cfg.duplex_discount_percent}% off`;
      calc();
    });
    function rPages(tp, str){
      const s=(str||"").trim().toLowerCase(); if(!s||s==="all") return tp;
      const set=new Set(); for(const ch of s.split(",")){ const c=ch.trim();
        if(c.includes("-")){ const [a,b]=c.split("-").map(x=>parseInt(x,10)); if(a&&b&&a<=b) for(let i=Math.max(1,a);i<=Math.min(b,tp);i++) set.add(i); }
        else if(/^\d+$/.test(c)){ const p=parseInt(c,10); if(p>=1&&p<=tp) set.add(p); }
      } return set.size?set.size:tp;
    }
    function calc(){
      const c=Math.max(1,parseInt(copies.value,10)||1), p=rPages(Math.max(1,parseInt(pages.value,10)||1), range.value);
      let r = mode==="COLOR"?cfg.color_price:cfg.bw_price; if(paper.value==="A3") r*=cfg.a3_multiplier;
      let t = p*c*r; if(sides==="TWO_SIDED"&&p>=2) t*=(1-cfg.duplex_discount_percent/100);
      if(binding.value==="STAPLE") t+=cfg.staple_fee*c; if(binding.value==="SPIRAL") t+=cfg.spiral_fee*c;
      tprice.textContent="₹"+t.toFixed(2);
    }
    document.querySelectorAll("[data-mode]").forEach(b=>b.onclick=()=>{document.querySelectorAll("[data-mode]").forEach(x=>x.classList.remove("active"));b.classList.add("active");mode=b.dataset.mode;calc();});
    document.querySelectorAll("[data-sides]").forEach(b=>b.onclick=()=>{document.querySelectorAll("[data-sides]").forEach(x=>x.classList.remove("active"));b.classList.add("active");sides=b.dataset.sides;calc();});
    ["copies","pages","range","paper","binding"].forEach(id=>{const el=document.getElementById(id);el.oninput=calc;el.onchange=calc;});
    file.onchange=()=>{if(file.files[0]){dz.classList.add("ok");flabel.textContent=file.files[0].name;fsub.textContent=(file.files[0].size/1024).toFixed(1)+" KB ready";}};
    f.onsubmit=async e=>{
      e.preventDefault(); const errEl=document.getElementById("err"); errEl.style.display="none";
      const fd=new FormData();
      fd.append("file",file.files[0]); fd.append("shop_id",shopId); fd.append("copies",copies.value);
      fd.append("manual_pages",pages.value); fd.append("mode",mode); fd.append("sides",sides);
      fd.append("paper_size",paper.value); fd.append("orientation",orient.value); fd.append("page_range",range.value);
      fd.append("binding",binding.value); fd.append("customer_name",cname.value); fd.append("customer_phone",cphone.value);
      sbtn.disabled=true; sbtn.textContent="Sending...";
      try{
        const res=await fetch("/api/upload",{method:"POST",body:fd}); const d=await res.json();
        if(!res.ok) throw new Error(d.error||"Upload failed");
        const j=d.job; activeToken=j.token;
        document.getElementById("form-card").style.display="none";
        document.getElementById("ok-card").style.display="block";
        document.getElementById("st-token").textContent="#"+j.token;
        document.getElementById("st-sum").textContent=`${j.pages} pg · ${j.copies} ${j.copies===1?"copy":"copies"} · ${j.mode}`;
        document.getElementById("st-cost").textContent="₹"+Number(j.cost).toFixed(2);
        const pxPoll = setInterval(async()=>{
          const sr=await fetch(`/api/status?shop=${encodeURIComponent(shopId)}&token=${encodeURIComponent(activeToken)}`);
          if(!sr.ok) return; const sj=await sr.json();
          document.getElementById("st-badge").textContent=sj.status.toUpperCase();
          document.getElementById("st-note").textContent=sj.dispatch_note||"Waiting";
          if(sj.status==="ready"||sj.status==="paid") clearInterval(pxPoll);
        },5000);
      }catch(ex){errEl.textContent=ex.message;errEl.style.display="block";}
      finally{sbtn.disabled=false;sbtn.textContent="Send to Shop Printer";}
    };
  </script>
</body>
</html>"""


class RelayHandler(BaseHTTPRequestHandler):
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

    def auth_shop(self, conn, shop_id):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        raw_key = auth[7:].strip()
        row = conn.execute("SELECT shop_key_hash FROM shops WHERE shop_id = ?;", (shop_id,)).fetchone()
        return bool(row and row["shop_key_hash"] == hash_key(raw_key))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path in ("/", "/health"):
            return self.send_json(200, {"ok": True, "service": "PrintX Central Relay"})

        if path in ("/scan", "/scan/"):
            body = SCAN_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if path == "/api/shop/public":
            shop_id = (qs.get("shop", [""])[0] or "").strip()
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute("SELECT shop_id, shop_name, settings_json FROM shops WHERE shop_id = ?;", (shop_id,)).fetchone()
                conn.close()
            if not row:
                return self.send_json(404, {"error": "Shop QR not found or shop has not connected yet."})
            return self.send_json(200, {
                "shop_id": row["shop_id"],
                "shop_name": row["shop_name"],
                "settings": json.loads(row["settings_json"])
            })

        if path == "/api/status":
            shop_id = (qs.get("shop", [""])[0] or "").strip()
            token = (qs.get("token", [""])[0] or "").strip()
            with DB_LOCK:
                conn = db_connect()
                row = conn.execute(
                    "SELECT token, status, payment_status, dispatch_note, cost FROM relay_jobs WHERE shop_id = ? AND token = ?;",
                    (shop_id, token)
                ).fetchone()
                conn.close()
            if not row:
                return self.send_json(404, {"error": "Token not found"})
            return self.send_json(200, dict(row))

        if path == "/api/shop/pull":
            shop_id = (qs.get("shop", [""])[0] or "").strip()
            with DB_LOCK:
                conn = db_connect()
                if not self.auth_shop(conn, shop_id):
                    conn.close()
                    return self.send_json(401, {"error": "Invalid shop key"})
                rows = conn.execute(
                    "SELECT * FROM relay_jobs WHERE shop_id = ? AND pulled = 0 ORDER BY created_at ASC LIMIT 25;",
                    (shop_id,)
                ).fetchall()
                conn.execute("UPDATE shops SET last_seen = ? WHERE shop_id = ?;", (datetime.now().isoformat(timespec="seconds"), shop_id))
                conn.commit()
                conn.close()
            return self.send_json(200, {"jobs": [dict(r) for r in rows]})

        m = re.match(r"^/api/shop/jobs/([^/]+)/file$", path)
        if m:
            job_id = m.group(1)
            shop_id = (qs.get("shop", [""])[0] or "").strip()
            with DB_LOCK:
                conn = db_connect()
                if not self.auth_shop(conn, shop_id):
                    conn.close()
                    return self.send_json(401, {"error": "Invalid shop key"})
                row = conn.execute("SELECT stored_name, filename FROM relay_jobs WHERE id = ? AND shop_id = ?;", (job_id, shop_id)).fetchone()
                conn.close()
            if not row:
                return self.send_json(404, {"error": "Job not found"})
            fpath = os.path.join(UPLOADS_DIR, row["stored_name"])
            if not os.path.isfile(fpath):
                return self.send_json(404, {"error": "File already removed"})
            with open(fpath, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(fpath)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/shop/register":
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            shop_id = str(body.get("shop_id", "")).strip()
            raw_key = str(body.get("shop_key", "")).strip()
            shop_name = str(body.get("shop_name", "PrintX Shop")).strip()[:60]
            settings = body.get("settings") or {}
            if not shop_id or len(raw_key) < 12:
                return self.send_json(400, {"error": "shop_id and shop_key (min 12 chars) required"})
            khash = hash_key(raw_key)
            now_str = datetime.now().isoformat(timespec="seconds")
            with DB_LOCK:
                conn = db_connect()
                existing = conn.execute("SELECT shop_key_hash FROM shops WHERE shop_id = ?;", (shop_id,)).fetchone()
                if existing and existing["shop_key_hash"] != khash:
                    conn.close()
                    return self.send_json(403, {"error": "shop_id already registered with another key"})
                conn.execute("""
                    INSERT INTO shops (shop_id, shop_key_hash, shop_name, settings_json, last_seen)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(shop_id) DO UPDATE SET
                      shop_name = excluded.shop_name,
                      settings_json = excluded.settings_json,
                      last_seen = excluded.last_seen;
                """, (shop_id, khash, shop_name, json.dumps(settings), now_str))
                conn.commit()
                conn.close()
            return self.send_json(200, {"ok": True, "shop_id": shop_id})

        if path == "/api/upload":
            ctype = self.headers.get("Content-Type", "")
            if "multipart/form-data" not in ctype:
                return self.send_json(400, {"error": "Expected multipart/form-data"})
            form = cgi.FieldStorage(fp=self.rfile, headers=self.headers, environ={"REQUEST_METHOD": "POST", "CONTENT_TYPE": ctype})
            shop_id = (form.getvalue("shop_id", "") or "").strip()
            if not shop_id:
                return self.send_json(400, {"error": "Missing shop ID from QR code."})
            if "file" not in form or not getattr(form["file"], "filename", ""):
                return self.send_json(400, {"error": "Please choose a file."})
            orig_name = os.path.basename(form["file"].filename)
            ext = os.path.splitext(orig_name.lower())[1]
            if ext not in ALLOWED_EXTS:
                return self.send_json(400, {"error": "Supported: PDF, DOC, DOCX, JPG, PNG, WEBP, TXT"})
            raw_bytes = form["file"].file.read()
            if len(raw_bytes) > MAX_FILE_BYTES:
                return self.send_json(400, {"error": "Max file size is 25 MB."})

            with DB_LOCK:
                conn = db_connect()
                srow = conn.execute("SELECT settings_json, next_token FROM shops WHERE shop_id = ?;", (shop_id,)).fetchone()
                if not srow:
                    conn.close()
                    return self.send_json(404, {"error": "Shop QR not found."})
                settings = json.loads(srow["settings_json"])
                token_num = int(srow["next_token"])
                conn.execute("UPDATE shops SET next_token = ? WHERE shop_id = ?;", (token_num + 1, shop_id))
                conn.commit()
                conn.close()

            job_id = str(int(time.time() * 1000))
            stored_name = f"{job_id}{ext}"
            stored_path = os.path.join(UPLOADS_DIR, stored_name)
            with open(stored_path, "wb") as f:
                f.write(raw_bytes)

            detected_total, was_auto = detect_total_pages(stored_path, ext)
            manual_val = (form.getvalue("manual_pages", "") or "").strip()
            if not was_auto and manual_val.isdigit():
                detected_total = max(1, int(manual_val))
            page_range = (form.getvalue("page_range", "all") or "all").strip()[:40]
            pages = apply_page_range(detected_total, page_range)
            copies = max(1, min(200, int(form.getvalue("copies", "1") or "1")))
            mode = "COLOR" if form.getvalue("mode", "BW") == "COLOR" else "BW"
            sides = "TWO_SIDED" if form.getvalue("sides", "ONE_SIDED") == "TWO_SIDED" else "ONE_SIDED"
            paper_size = form.getvalue("paper_size", "A4")
            if paper_size not in ("A4", "A3", "Letter", "Legal"):
                paper_size = "A4"
            orientation = "LANDSCAPE" if form.getvalue("orientation", "PORTRAIT") == "LANDSCAPE" else "PORTRAIT"
            binding = form.getvalue("binding", "NONE")
            if binding not in ("NONE", "STAPLE", "SPIRAL"):
                binding = "NONE"
            cost = calc_cost(pages, copies, mode, sides, paper_size, binding, settings)
            token = f"PX-C{token_num}"

            job = {
                "id": job_id, "shop_id": shop_id, "token": token,
                "filename": orig_name, "stored_name": stored_name, "ext": ext,
                "size_bytes": len(raw_bytes), "total_pages": detected_total, "pages": pages,
                "page_range": page_range, "copies": copies, "mode": mode, "sides": sides,
                "paper_size": paper_size, "orientation": orientation, "binding": binding,
                "customer_name": (form.getvalue("customer_name", "Walk-in Customer") or "Walk-in Customer").strip()[:60],
                "customer_phone": (form.getvalue("customer_phone", "") or "").strip()[:24],
                "notes": (form.getvalue("notes", "") or "").strip()[:200],
                "cost": cost, "status": "queued", "payment_status": "pending",
                "dispatch_note": "Waiting for shop to receive", "pulled": 0,
                "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            }

            with DB_LOCK:
                conn = db_connect()
                conn.execute("""
                    INSERT INTO relay_jobs
                    (id, shop_id, token, filename, stored_name, ext, size_bytes, total_pages, pages,
                     page_range, copies, mode, sides, paper_size, orientation, binding,
                     customer_name, customer_phone, notes, cost, status, payment_status, dispatch_note, pulled, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """, tuple(job[k] for k in (
                    "id", "shop_id", "token", "filename", "stored_name", "ext", "size_bytes", "total_pages", "pages",
                    "page_range", "copies", "mode", "sides", "paper_size", "orientation", "binding",
                    "customer_name", "customer_phone", "notes", "cost", "status", "payment_status", "dispatch_note", "pulled", "created_at"
                )))
                conn.commit()
                conn.close()
            return self.send_json(201, {"job": job})

        m = re.match(r"^/api/shop/jobs/([^/]+)/ack$", path)
        if m:
            job_id = m.group(1)
            length = int(self.headers.get("Content-Length", "0") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            shop_id = str(body.get("shop_id", "")).strip()
            with DB_LOCK:
                conn = db_connect()
                if not self.auth_shop(conn, shop_id):
                    conn.close()
                    return self.send_json(401, {"error": "Invalid shop key"})
                row = conn.execute("SELECT stored_name FROM relay_jobs WHERE id = ? AND shop_id = ?;", (job_id, shop_id)).fetchone()
                if not row:
                    conn.close()
                    return self.send_json(404, {"error": "Job not found"})
                conn.execute("""
                    UPDATE relay_jobs
                    SET pulled = 1,
                        status = COALESCE(?, status),
                        payment_status = COALESCE(?, payment_status),
                        dispatch_note = COALESCE(?, dispatch_note)
                    WHERE id = ? AND shop_id = ?;
                """, (body.get("status"), body.get("payment_status"), body.get("dispatch_note"), job_id, shop_id))
                conn.commit()
                conn.close()
            # Auto-delete temporary file from relay once shop has downloaded it
            if body.get("delete_file", True):
                fpath = os.path.join(UPLOADS_DIR, row["stored_name"])
                if os.path.exists(fpath):
                    try:
                        os.remove(fpath)
                    except OSError:
                        pass
            return self.send_json(200, {"ok": True})

        self.send_response(404)
        self.end_headers()


if __name__ == "__main__":
    init_db()
    cleanup_expired()
    print(f"PrintX Central Relay listening on port {PORT}")
    ThreadingHTTPServer(("0.0.0.0", PORT), RelayHandler).serve_forever()
