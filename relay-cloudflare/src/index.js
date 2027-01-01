/**
 * PrintX Central Relay - Cloudflare Workers + D1 Edition (Zero Cold Start, Free Tier)
 * Drop-in API replacement for relay-server/server.py.
 *
 * Storage:
 *   - Uses R2 (env.BUCKET) up to 25 MB when bound.
 *   - Automatically falls back to chunked D1 storage (up to 10 MB) when R2 is not bound,
 *     so it runs 100% free with zero credit card required.
 *   - Temporary uploaded files are deleted immediately after shop acknowledgement.
 */

const ALLOWED_EXTS = new Set([".pdf", ".doc", ".docx", ".png", ".jpg", ".jpeg", ".webp", ".txt"]);
const D1_MAX_BYTES = 10 * 1024 * 1024;
const R2_MAX_BYTES = 25 * 1024 * 1024;
const CHUNK_BYTES = 250 * 1024;

function json(code, payload) {
  return new Response(JSON.stringify(payload), {
    status: code,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes) {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function basename(name) {
  return String(name || "").split(/[/\\]/).pop() || "file";
}

function extOf(name) {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function detectPages(bytes, ext) {
  if (ext === ".pdf") {
    const sample = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.length, 10 * 1024 * 1024)));
    // Prefer /Count inside /Pages dictionary (matches desktop pageCounter.js)
    const counts = [];
    for (const m of sample.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,6000}?\/Count\s+(\d+)/g)) {
      const n = parseInt(m[1], 10);
      if (n > 0 && n < 50000) counts.push(n);
    }
    for (const m of sample.matchAll(/\/Count\s+(\d+)\s*[\s\S]{0,6000}?\/Type\s*\/Pages\b/g)) {
      const n = parseInt(m[1], 10);
      if (n > 0 && n < 50000) counts.push(n);
    }
    if (counts.length > 0) return [Math.max(...counts), true];
    const matches = sample.match(/\/Type\s*\/Page(?!\s*s)\b/g);
    if (matches && matches.length > 0) return [matches.length, true];
    return [1, false];
  }
  if (ext === ".txt") {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const lines = text.split(/\r?\n/).length;
    return [Math.max(1, Math.floor((lines + 49) / 50)), true];
  }
  return [1, false];
}

function applyPageRange(totalPages, rangeStr) {
  const s = String(rangeStr || "").trim().toLowerCase();
  if (!s || s === "all") return totalPages;
  const sel = new Set();
  for (const chunk of s.split(",")) {
    const c = chunk.trim();
    if (c.includes("-")) {
      const [aStr, bStr] = c.split("-", 2);
      const a = Math.max(1, parseInt(aStr, 10));
      const b = Math.max(1, parseInt(bStr, 10));
      if (!Number.isNaN(a) && !Number.isNaN(b) && a <= b) {
        for (let p = a; p <= Math.min(b, totalPages); p++) sel.add(p);
      }
    } else if (/^\d+$/.test(c)) {
      const p = parseInt(c, 10);
      if (p >= 1 && p <= totalPages) sel.add(p);
    }
  }
  return sel.size > 0 ? sel.size : totalPages;
}

function calcCost(pages, copies, mode, sides, paperSize, binding, settings) {
  let rate = mode === "COLOR" ? Number(settings.color_price ?? 10) : Number(settings.bw_price ?? 2);
  if (paperSize === "A3") rate *= Number(settings.a3_multiplier ?? 2);
  let total = pages * copies * rate;
  if (sides === "TWO_SIDED" && pages >= 2) {
    total *= (1 - Number(settings.duplex_discount_percent ?? 10) / 100);
  }
  if (binding === "STAPLE") total += Number(settings.staple_fee ?? 5) * copies;
  if (binding === "SPIRAL") total += Number(settings.spiral_fee ?? 40) * copies;
  return Math.round(total * 100) / 100;
}

function nowStamp() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

async function authShop(env, request, shopId) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const rawKey = auth.slice(7).trim();
  if (!rawKey || !shopId) return null;
  const row = await env.DB.prepare("SELECT shop_key_hash, last_seen FROM shops WHERE shop_id = ?;").bind(shopId).first();
  if (!row) return null;
  return (row.shop_key_hash === await sha256Hex(rawKey)) ? row : null;
}

const SCAN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
  <title>PrintX Drop - Multi-File Print &amp; Photocopy</title>
  <style>
    :root { --bg:#0b0d12; --surface:#141821; --surface2:#1c2230; --border:rgba(255,255,255,0.1); --text:#f6f8fb; --muted:#98a2b3; --primary:#0066ff; --green:#22c55e; --red:#ef4444; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif; min-height:100dvh; }
    .top { display:flex; justify-content:space-between; align-items:center; padding:14px 16px; border-bottom:1px solid var(--border); background:var(--surface); position:sticky; top:0; z-index:10; }
    .top h1 { margin:0; font-size:17px; }
    .pill { font-size:11px; font-weight:700; padding:5px 10px; border-radius:999px; background:rgba(0,102,255,.16); color:#66a3ff; }
    .wrap { max-width:500px; margin:0 auto; padding:14px 14px 115px; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:16px; padding:16px; }
    .actions { display:grid; grid-template-columns:1.35fr 1fr; gap:8px; margin-bottom:12px; }
    .drop { display:flex; flex-direction:column; align-items:center; justify-content:center; border:2px dashed rgba(0,102,255,.5); background:rgba(0,102,255,.07); border-radius:14px; padding:16px 10px; text-align:center; cursor:pointer; }
    .drop input { display:none; }
    .drop strong { font-size:13px; }
    .drop small { font-size:10.5px; color:var(--muted); margin-top:3px; }
    .copy-btn { border:2px dashed rgba(34,197,94,.45); background:rgba(34,197,94,.08); color:#86efac; border-radius:14px; padding:14px 10px; font-size:13px; font-weight:700; cursor:pointer; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:3px; }
    .copy-btn small { font-size:10.5px; font-weight:500; color:var(--muted); }
    .items { display:flex; flex-direction:column; gap:9px; margin-bottom:12px; }
    .item { background:var(--surface2); border:1px solid var(--border); border-radius:13px; padding:11px; }
    .ihead { display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:8px; }
    .ititle { font-size:13px; font-weight:700; word-break:break-word; }
    .ibadge { font-size:10px; font-weight:700; text-transform:uppercase; padding:2px 6px; border-radius:999px; background:rgba(0,102,255,.22); color:#93c5fd; margin-right:5px; }
    .ibadge.c { background:rgba(34,197,94,.2); color:#86efac; }
    .imeta { font-size:10.5px; color:var(--muted); margin-top:2px; }
    .rm { border:none; background:rgba(239,68,68,.2); color:#fca5a5; width:24px; height:24px; border-radius:7px; font-weight:800; cursor:pointer; flex-shrink:0; }
    .g3 { display:grid; grid-template-columns:repeat(3,1fr); gap:6px; margin-bottom:6px; }
    .g2 { display:grid; grid-template-columns:1fr 1fr; gap:6px; }
    .field { margin-bottom:9px; }
    label { display:block; font-size:10px; font-weight:700; color:var(--muted); margin-bottom:3px; text-transform:uppercase; }
    input, select { width:100%; padding:8px 9px; border-radius:8px; border:1px solid var(--border); background:var(--bg); color:var(--text); font-size:13px; }
    .ifoot { display:flex; justify-content:space-between; align-items:center; margin-top:7px; padding-top:7px; border-top:1px solid var(--border); font-size:11.5px; color:var(--muted); }
    .ifoot strong { color:#66a3ff; font-size:14px; font-family:ui-monospace,Menlo,monospace; }
    .err { display:none; background:rgba(239,68,68,.15); color:#fca5a5; padding:10px; border-radius:10px; font-size:12px; margin-bottom:10px; }
    .bar { position:fixed; left:0; right:0; bottom:0; background:rgba(20,24,33,.97); backdrop-filter:blur(10px); border-top:1px solid var(--border); padding:10px 14px 14px; z-index:20; }
    .bar-in { max-width:500px; margin:0 auto; display:flex; justify-content:space-between; align-items:center; gap:10px; }
    .fr span { display:block; font-size:10px; font-weight:700; color:var(--muted); text-transform:uppercase; }
    .fr strong { font-size:21px; font-family:ui-monospace,Menlo,monospace; color:#66a3ff; }
    .fr small { display:block; font-size:10.5px; color:var(--muted); }
    .btn { border:none; background:var(--primary); color:#fff; padding:12px 16px; border-radius:11px; font-size:14px; font-weight:700; cursor:pointer; min-width:155px; }
    .btn:disabled { opacity:.55; }
    .tlist { display:flex; flex-direction:column; gap:8px; margin:12px 0; text-align:left; }
    .trow { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:10px; border-radius:11px; background:var(--surface2); border:1px solid var(--border); }
    .trow strong { font-family:ui-monospace,Menlo,monospace; font-size:15px; color:#66a3ff; }
    .trow small { display:block; font-size:11px; color:var(--muted); }
  </style>
</head>
<body>
  <div class="top"><h1 id="shop-name">PrintX Drop</h1><span class="pill" id="shop-pill">Loading</span></div>
  <div class="wrap">
    <div class="card" id="form-card">
      <div style="font-size:12px;color:var(--muted);margin-bottom:10px;" id="hint">Select multiple files or add photocopy items. Combined final rate is shown at the bottom.</div>
      <div class="err" id="err"></div>
      <div class="actions">
        <label class="drop"><input type="file" id="file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp,.txt" multiple><strong>+ Add Print File(s)</strong><small>Multi-select PDF, DOC, IMG</small></label>
        <button type="button" class="copy-btn" id="copy-btn">+ Add Photocopy<small>No file needed</small></button>
      </div>
      <div class="items" id="items"></div>
      <div class="g2">
        <div class="field"><label>Your Name</label><input type="text" id="cname" placeholder="Optional"></div>
        <div class="field"><label>Phone</label><input type="tel" id="cphone" placeholder="Optional"></div>
      </div>
      <div class="field" style="margin-bottom:0;"><label>Order Notes</label><input type="text" id="cnotes" placeholder="Optional instructions"></div>
    </div>
    <div class="card" id="ok-card" style="display:none;text-align:center;">
      <div class="pill">SENT TO SHOP</div>
      <h2 style="margin:10px 0 4px;font-size:18px;">Your Pickup Token(s)</h2>
      <div class="tlist" id="tlist"></div>
      <div class="ifoot" style="border-top:none;padding-top:4px;font-size:13px;"><span>Final Total</span><strong id="st-cost">₹0.00</strong></div>
      <button class="btn" style="width:100%;margin-top:12px;" type="button" onclick="location.reload()">Start New Order</button>
    </div>
  </div>
  <div class="bar" id="bar">
    <div class="bar-in">
      <div class="fr"><span>Final Rate</span><strong id="tprice">₹0.00</strong><small id="smeta">Add a file or photocopy</small></div>
      <button class="btn" type="button" id="sbtn" disabled>Send Order</button>
    </div>
  </div>
  <script>
    const shopId = new URLSearchParams(location.search).get("shop") || "";
    let cfg = { bw_price:2, color_price:10, duplex_discount_percent:10, a3_multiplier:2, staple_fee:5, spiral_fee:40 };
    let items = [], uidSeq = 1, activeTokens = [], pollT = null;
    const $ = id => document.getElementById(id);
    const esc = s => String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    $("shop-pill").textContent = shopId || "No Shop";
    fetch("/api/shop/public?shop=" + encodeURIComponent(shopId)).then(r=>r.json()).then(d=>{
      if(d.error){ const e=$("err"); e.textContent=d.error; e.style.display="block"; $("sbtn").disabled=true; return; }
      $("shop-name").textContent = d.shop_name; cfg = d.settings || cfg;
      $("hint").textContent = "B&W ₹"+cfg.bw_price+"/pg · Color ₹"+cfg.color_price+"/pg · Duplex "+cfg.duplex_discount_percent+"% off (2+ pg)";
      totals();
    });
    function rPages(tp, str){
      const s=String(str||"").trim().toLowerCase(); if(!s||s==="all") return tp;
      const set=new Set(); for(const ch of s.split(",")){ const c=ch.trim();
        if(c.includes("-")){ const parts=c.split("-").map(x=>parseInt(x,10)); let a=parts[0],b=parts[1]; if(a&&b){ if(a>b){const t=a;a=b;b=t;} for(let i=Math.max(1,a);i<=Math.min(b,tp);i++) set.add(i); } }
        else if(/^\d+$/.test(c)){ const p=parseInt(c,10); if(p>=1&&p<=tp) set.add(p); }
      } return set.size?set.size:tp;
    }
    function costOf(it){
      const c=Math.max(1,Math.min(200,parseInt(it.copies,10)||1)), tp=Math.max(1,parseInt(it.pages,10)||1);
      const p=it.kind==="copy"?tp:rPages(tp,it.range);
      let r=it.mode==="COLOR"?Number(cfg.color_price):Number(cfg.bw_price); if(it.paper==="A3") r*=Number(cfg.a3_multiplier||2);
      let t=p*c*r; if(it.sides==="TWO_SIDED"&&p>=2) t*=(1-Number(cfg.duplex_discount_percent||0)/100);
      if(it.binding==="STAPLE") t+=Number(cfg.staple_fee||0)*c; if(it.binding==="SPIRAL") t+=Number(cfg.spiral_fee||0)*c;
      return {p,c,t:Math.round(t*100)/100};
    }
    function totals(){
      let g=0, pgs=0;
      items.forEach(it=>{ const k=costOf(it); g+=k.t; pgs+=k.p*k.c; const el=document.querySelector("[data-it='"+it.id+"']"); if(el) el.textContent="₹"+k.t.toFixed(2); });
      $("tprice").textContent="₹"+g.toFixed(2);
      $("smeta").textContent=items.length?(items.length+" "+(items.length===1?"item":"items")+" · "+pgs+" pg total"):"Add a file or photocopy";
      $("sbtn").disabled=items.length===0; $("sbtn").textContent=items.length>1?("Send "+items.length+" Items"):"Send Order";
    }
    function draw(){
      $("items").innerHTML = items.map(it=>{
        const k=costOf(it), cp=it.kind==="copy";
        return "<div class='item'><div class='ihead'><div><div class='ititle'><span class='ibadge "+(cp?"c":"")+"'>"+(cp?"Photocopy":"File")+"</span>"+esc(it.label)+"</div><div class='imeta'>"+(cp?"Hand original at counter":((it.file.size/1024).toFixed(0)+" KB · PDF/TXT auto-counted"))+"</div></div><button type='button' class='rm' data-rm='"+it.id+"'>×</button></div>"
          +"<div class='g3'><div><label>Pages</label><input type='number' min='1' max='9999' value='"+it.pages+"' data-f='pages' data-id='"+it.id+"'></div><div><label>Copies</label><input type='number' min='1' max='200' value='"+it.copies+"' data-f='copies' data-id='"+it.id+"'></div><div><label>Color</label><select data-f='mode' data-id='"+it.id+"'><option value='BW' "+(it.mode==="BW"?"selected":"")+">B&amp;W</option><option value='COLOR' "+(it.mode==="COLOR"?"selected":"")+">Color</option></select></div></div>"
          +"<div class='g3'><div><label>Sides</label><select data-f='sides' data-id='"+it.id+"'><option value='ONE_SIDED' "+(it.sides==="ONE_SIDED"?"selected":"")+">Single</option><option value='TWO_SIDED' "+(it.sides==="TWO_SIDED"?"selected":"")+">Duplex</option></select></div><div><label>Paper</label><select data-f='paper' data-id='"+it.id+"'><option value='A4' "+(it.paper==="A4"?"selected":"")+">A4</option><option value='A3' "+(it.paper==="A3"?"selected":"")+">A3</option><option value='Letter' "+(it.paper==="Letter"?"selected":"")+">Letter</option><option value='Legal' "+(it.paper==="Legal"?"selected":"")+">Legal</option></select></div><div><label>Finish</label><select data-f='binding' data-id='"+it.id+"'><option value='NONE' "+(it.binding==="NONE"?"selected":"")+">None</option><option value='STAPLE' "+(it.binding==="STAPLE"?"selected":"")+">Staple</option><option value='SPIRAL' "+(it.binding==="SPIRAL"?"selected":"")+">Spiral</option></select></div></div>"
          +(cp?"":"<div class='g2'><div><label>Range</label><input type='text' value='"+esc(it.range)+"' data-f='range' data-id='"+it.id+"'></div><div><label>Orient</label><select data-f='orient' data-id='"+it.id+"'><option value='PORTRAIT' "+(it.orient==="PORTRAIT"?"selected":"")+">Portrait</option><option value='LANDSCAPE' "+(it.orient==="LANDSCAPE"?"selected":"")+">Landscape</option></select></div></div>")
          +"<div class='ifoot'><span>"+it.mode+" · "+(it.sides==="TWO_SIDED"?"Duplex":"Single")+" · "+it.paper+"</span><strong data-it='"+it.id+"'>₹"+k.t.toFixed(2)+"</strong></div></div>";
      }).join("");
      document.querySelectorAll("[data-rm]").forEach(b=>b.onclick=()=>{items=items.filter(x=>x.id!==Number(b.dataset.rm));draw();});
      document.querySelectorAll("[data-f]").forEach(el=>{const up=()=>{const it=items.find(x=>x.id===Number(el.dataset.id));if(it){it[el.dataset.f]=el.value;totals();}};el.oninput=up;el.onchange=up;});
      totals();
    }
    $("file").onchange=()=>{Array.from($("file").files||[]).forEach(f=>items.push({id:uidSeq++,kind:"file",file:f,label:f.name,pages:1,copies:1,mode:"BW",sides:"ONE_SIDED",paper:"A4",orient:"PORTRAIT",range:"all",binding:"NONE"}));$("file").value="";$("err").style.display="none";draw();};
    $("copy-btn").onclick=()=>{items.push({id:uidSeq++,kind:"copy",file:null,label:"Photocopy Order",pages:1,copies:1,mode:"BW",sides:"ONE_SIDED",paper:"A4",orient:"PORTRAIT",range:"all",binding:"NONE"});$("err").style.display="none";draw();};
    $("sbtn").onclick=async()=>{
      if(!items.length) return; const errEl=$("err"); errEl.style.display="none"; $("sbtn").disabled=true;
      const cname=$("cname").value.trim(), cphone=$("cphone").value.trim(), cnotes=$("cnotes").value.trim();
      const sent=[]; let grand=0;
      try{
        for(let i=0;i<items.length;i++){
          const it=items[i], cp=it.kind==="copy";
          $("sbtn").textContent="Sending "+(i+1)+"/"+items.length+"…";
          const fd=new FormData();
          const fObj=cp?new File(["PRINTX PHOTOCOPY\nCustomer: "+(cname||"Walk-in")+"\nPages: "+it.pages+"\nCopies: "+it.copies+"\nMode: "+it.mode+"\nSides: "+it.sides+"\nPaper: "+it.paper+"\nFinish: "+it.binding+"\n"+cnotes],"Photocopy-"+it.pages+"pg-x"+it.copies+".txt",{type:"text/plain"}):it.file;
          fd.append("file",fObj); fd.append("shop_id",shopId); fd.append("copies",Math.max(1,Math.min(200,parseInt(it.copies,10)||1)));
          fd.append("manual_pages",Math.max(1,parseInt(it.pages,10)||1)); fd.append("mode",it.mode); fd.append("sides",it.sides);
          fd.append("paper_size",it.paper); fd.append("orientation",it.orient); fd.append("page_range",cp?"all":it.range);
          fd.append("binding",it.binding); fd.append("customer_name",cname); fd.append("customer_phone",cphone);
          fd.append("notes",((cp?"[PHOTOCOPY] ":"")+cnotes).trim());
          const res=await fetch("/api/upload",{method:"POST",body:fd}); const d=await res.json();
          if(!res.ok) throw new Error(d.error||"Upload failed");
          sent.push(d.job); grand+=Number(d.job.cost||0);
        }
        activeTokens=sent.map(j=>({tok:j.token,st:j.status}));
        $("tlist").innerHTML=sent.map(j=>"<div class='trow'><div><strong>#"+esc(j.token)+"</strong><small>"+esc(j.filename)+" · "+j.pages+" pg × "+j.copies+" · "+j.mode+" · ₹"+Number(j.cost).toFixed(2)+"</small></div><span class='pill' data-ts='"+esc(j.token)+"'>"+esc(j.status.toUpperCase())+"</span></div>").join("");
        $("st-cost").textContent="₹"+grand.toFixed(2);
        $("form-card").style.display="none"; $("bar").style.display="none"; $("ok-card").style.display="block";
        pollT=setInterval(async()=>{
          let rem=0;
          for(const a of activeTokens){
            if(["printed","ready_manual","cancelled","error","ready","paid"].includes(a.st)) continue;
            const sr=await fetch("/api/status?shop="+encodeURIComponent(shopId)+"&token="+encodeURIComponent(a.tok));
            if(!sr.ok){rem++;continue;} const sj=await sr.json(); a.st=String(sj.status||"").toLowerCase();
            const el=document.querySelector("[data-ts='"+a.tok+"']"); if(el) el.textContent=a.st.replace(/_/g," ").toUpperCase();
            if(!["printed","ready_manual","cancelled","error","ready","paid"].includes(a.st)) rem++;
          }
          if(rem===0&&pollT){clearInterval(pollT);pollT=null;}
        },5000);
      }catch(ex){errEl.textContent=ex.message;errEl.style.display="block";}
      finally{totals();}
    };
  </script>
</body>
</html>`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "GET" && (path === "/" || path === "/health")) {
      return json(200, { ok: true, service: "PrintX Central Relay (Cloudflare Workers)" });
    }

    if (method === "GET" && (path === "/scan" || path === "/scan/")) {
      return new Response(SCAN_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      });
    }

    if (method === "GET" && path === "/api/shop/public") {
      const shopId = (url.searchParams.get("shop") || "").trim();
      const row = await env.DB.prepare(
        "SELECT shop_id, shop_name, settings_json FROM shops WHERE shop_id = ?;"
      ).bind(shopId).first();
      if (!row) return json(404, { error: "Shop QR not found or shop has not connected yet." });
      return json(200, {
        shop_id: row.shop_id,
        shop_name: row.shop_name,
        settings: JSON.parse(row.settings_json)
      });
    }

    if (method === "GET" && path === "/api/status") {
      const shopId = (url.searchParams.get("shop") || "").trim();
      const token = (url.searchParams.get("token") || "").trim();
      const row = await env.DB.prepare(
        "SELECT token, status, payment_status, dispatch_note, cost FROM relay_jobs WHERE shop_id = ? AND token = ?;"
      ).bind(shopId, token).first();
      if (!row) return json(404, { error: "Token not found" });
      return json(200, row);
    }

    if (method === "POST" && path === "/api/shop/register") {
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || "").trim();
      const rawKey = String(body.shop_key || "").trim();
      const shopName = String(body.shop_name || "PrintX Shop").trim().slice(0, 60);
      const settings = body.settings || {};
      if (!shopId || rawKey.length < 12) {
        return json(400, { error: "shop_id and shop_key (min 12 chars) required" });
      }
      const khash = await sha256Hex(rawKey);
      const existing = await env.DB.prepare("SELECT shop_key_hash FROM shops WHERE shop_id = ?;").bind(shopId).first();
      if (existing && existing.shop_key_hash !== khash) {
        return json(403, { error: "shop_id already registered with another key" });
      }
      await env.DB.prepare(
        `INSERT INTO shops (shop_id, shop_key_hash, shop_name, settings_json, last_seen)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(shop_id) DO UPDATE SET
           shop_name = excluded.shop_name,
           settings_json = excluded.settings_json,
           last_seen = excluded.last_seen;`
      ).bind(shopId, khash, shopName, JSON.stringify(settings), nowStamp()).run();
      // Periodic lightweight retention cleanup (runs at most every ~5 min per shop on register):
      // 1) Remove unpulled file chunks older than 24h so abandoned uploads never bloat D1.
      // 2) Remove pulled relay job metadata older than 7 days for 10-year 24/7 operation.
      const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM job_chunks WHERE job_id IN (SELECT id FROM relay_jobs WHERE shop_id = ? AND created_at < ?);").bind(shopId, dayAgo),
        env.DB.prepare("DELETE FROM relay_jobs WHERE shop_id = ? AND pulled = 1 AND created_at < ?;").bind(shopId, weekAgo),
      ]).catch(() => {});
      return json(200, { ok: true, shop_id: shopId });
    }

    if (method === "GET" && path === "/api/shop/pull") {
      const shopId = (url.searchParams.get("shop") || "").trim();
      const shopRow = await authShop(env, request, shopId);
      if (!shopRow) return json(401, { error: "Invalid shop key" });
      const res = await env.DB.prepare(
        "SELECT * FROM relay_jobs WHERE shop_id = ? AND pulled = 0 ORDER BY created_at ASC LIMIT 25;"
      ).bind(shopId).all();
      // Throttle last_seen writes to once every 5 minutes (~99% fewer D1 writes for 13+ shops)
      const prevTs = shopRow.last_seen ? Date.parse(shopRow.last_seen.replace(" ", "T") + "Z") : 0;
      if (!prevTs || Number.isNaN(prevTs) || (Date.now() - prevTs) > 5 * 60 * 1000) {
        await env.DB.prepare("UPDATE shops SET last_seen = ? WHERE shop_id = ?;").bind(nowStamp(), shopId).run();
      }
      return json(200, { jobs: res.results || [] });
    }

    const fileMatch = method === "GET" && path.match(/^\/api\/shop\/jobs\/([^/]+)\/file$/);
    if (fileMatch) {
      const jobId = fileMatch[1];
      const shopId = (url.searchParams.get("shop") || "").trim();
      if (!(await authShop(env, request, shopId))) return json(401, { error: "Invalid shop key" });
      const row = await env.DB.prepare(
        "SELECT stored_name, content_type, storage_kind FROM relay_jobs WHERE id = ? AND shop_id = ?;"
      ).bind(jobId, shopId).first();
      if (!row) return json(404, { error: "Job not found" });

      if (row.storage_kind === "r2" && env.BUCKET) {
        const obj = await env.BUCKET.get(row.stored_name);
        if (!obj) return json(404, { error: "File already removed" });
        return new Response(obj.body, {
          status: 200,
          headers: { "Content-Type": row.content_type || "application/octet-stream" }
        });
      }

      const chunks = await env.DB.prepare(
        "SELECT data_b64 FROM job_chunks WHERE job_id = ? ORDER BY chunk_index ASC;"
      ).bind(jobId).all();
      if (!chunks.results || chunks.results.length === 0) {
        return json(404, { error: "File already removed" });
      }
      const arrays = chunks.results.map(r => base64ToBytes(r.data_b64));
      const totalLen = arrays.reduce((acc, a) => acc + a.length, 0);
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const a of arrays) { merged.set(a, off); off += a.length; }
      return new Response(merged, {
        status: 200,
        headers: { "Content-Type": row.content_type || "application/octet-stream" }
      });
    }

    if (method === "POST" && path === "/api/upload") {
      const form = await request.formData().catch(() => null);
      if (!form) return json(400, { error: "Expected multipart/form-data" });
      const shopId = String(form.get("shop_id") || "").trim();
      const file = form.get("file");
      if (!shopId) return json(400, { error: "Missing shop ID from QR code." });
      if (!file || typeof file === "string") return json(400, { error: "Please choose a file." });

      const origName = basename(file.name);
      const ext = extOf(origName);
      if (!ALLOWED_EXTS.has(ext)) {
        return json(400, { error: "Supported: PDF, DOC, DOCX, JPG, PNG, WEBP, TXT" });
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      const maxBytes = env.BUCKET ? R2_MAX_BYTES : D1_MAX_BYTES;
      if (bytes.length > maxBytes) {
        return json(400, { error: `Max file size is ${env.BUCKET ? 25 : 10} MB.` });
      }

      const srow = await env.DB.prepare(
        "SELECT settings_json FROM shops WHERE shop_id = ?;"
      ).bind(shopId).first();
      if (!srow) return json(404, { error: "Shop QR not found." });

      const settings = JSON.parse(srow.settings_json);
      // Atomic token increment avoids collisions under concurrent burst uploads (20+ at once)
      const tokRow = await env.DB.prepare(
        "UPDATE shops SET next_token = next_token + 1 WHERE shop_id = ? RETURNING next_token;"
      ).bind(shopId).first();
      const tokenNum = tokRow && Number(tokRow.next_token) > 1 ? Number(tokRow.next_token) - 1 : 101;

      const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
      const jobId = `${Date.now()}_${rand}`;
      const storedName = `${jobId}${ext}`;
      const storageKind = env.BUCKET ? "r2" : "d1";

      if (env.BUCKET) {
        await env.BUCKET.put(storedName, bytes, { httpMetadata: { contentType: file.type || "application/octet-stream" } });
      } else {
        const stmts = [];
        let idx = 0;
        for (let off = 0; off < bytes.length; off += CHUNK_BYTES) {
          const b64 = bytesToBase64(bytes.subarray(off, off + CHUNK_BYTES));
          stmts.push(
            env.DB.prepare("INSERT INTO job_chunks (job_id, chunk_index, data_b64) VALUES (?, ?, ?);")
              .bind(jobId, idx++, b64)
          );
        }
        await env.DB.batch(stmts);
      }

      const [detTotal, wasAuto] = detectPages(bytes, ext);
      const manualVal = String(form.get("manual_pages") || "").trim();
      const totalPages = (!wasAuto && /^\d+$/.test(manualVal)) ? Math.max(1, parseInt(manualVal, 10)) : detTotal;
      const pageRange = String(form.get("page_range") || "all").trim().slice(0, 40);
      const pages = applyPageRange(totalPages, pageRange);
      const copies = Math.max(1, Math.min(200, parseInt(String(form.get("copies") || "1"), 10) || 1));
      const mode = form.get("mode") === "COLOR" ? "COLOR" : "BW";
      const sides = form.get("sides") === "TWO_SIDED" ? "TWO_SIDED" : "ONE_SIDED";
      let paperSize = String(form.get("paper_size") || "A4");
      if (!["A4", "A3", "Letter", "Legal"].includes(paperSize)) paperSize = "A4";
      const orientation = form.get("orientation") === "LANDSCAPE" ? "LANDSCAPE" : "PORTRAIT";
      let binding = String(form.get("binding") || "NONE");
      if (!["NONE", "STAPLE", "SPIRAL"].includes(binding)) binding = "NONE";
      const cost = calcCost(pages, copies, mode, sides, paperSize, binding, settings);
      const token = `PX-C${tokenNum}`;

      const job = {
        id: jobId,
        shop_id: shopId,
        token,
        filename: origName,
        stored_name: storedName,
        ext,
        content_type: file.type || "application/octet-stream",
        size_bytes: bytes.length,
        total_pages: totalPages,
        pages,
        page_range: pageRange,
        copies,
        mode,
        sides,
        paper_size: paperSize,
        orientation,
        binding,
        customer_name: String(form.get("customer_name") || "Walk-in Customer").trim().slice(0, 60),
        customer_phone: String(form.get("customer_phone") || "").trim().slice(0, 24),
        notes: String(form.get("notes") || "").trim().slice(0, 200),
        cost,
        status: "queued",
        payment_status: "pending",
        dispatch_note: "Waiting for shop to receive",
        pulled: 0,
        storage_kind: storageKind,
        created_at: nowStamp()
      };

      await env.DB.prepare(
        `INSERT INTO relay_jobs
         (id, shop_id, token, filename, stored_name, ext, content_type, size_bytes, total_pages, pages,
          page_range, copies, mode, sides, paper_size, orientation, binding,
          customer_name, customer_phone, notes, cost, status, payment_status, dispatch_note, pulled, storage_kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
      ).bind(
        job.id, job.shop_id, job.token, job.filename, job.stored_name, job.ext, job.content_type,
        job.size_bytes, job.total_pages, job.pages, job.page_range, job.copies, job.mode, job.sides,
        job.paper_size, job.orientation, job.binding, job.customer_name, job.customer_phone, job.notes,
        job.cost, job.status, job.payment_status, job.dispatch_note, job.pulled, job.storage_kind, job.created_at
      ).run();

      return json(201, { job });
    }

    const ackMatch = method === "POST" && path.match(/^\/api\/shop\/jobs\/([^/]+)\/ack$/);
    if (ackMatch) {
      const jobId = ackMatch[1];
      const body = await request.json().catch(() => ({}));
      const shopId = String(body.shop_id || "").trim();
      if (!(await authShop(env, request, shopId))) return json(401, { error: "Invalid shop key" });
      const row = await env.DB.prepare(
        "SELECT stored_name, storage_kind FROM relay_jobs WHERE id = ? AND shop_id = ?;"
      ).bind(jobId, shopId).first();
      if (!row) return json(404, { error: "Job not found" });

      await env.DB.prepare(
        `UPDATE relay_jobs
         SET pulled = 1,
             status = COALESCE(?, status),
             payment_status = COALESCE(?, payment_status),
             dispatch_note = COALESCE(?, dispatch_note)
         WHERE id = ? AND shop_id = ?;`
      ).bind(body.status ?? null, body.payment_status ?? null, body.dispatch_note ?? null, jobId, shopId).run();

      if (body.delete_file !== false) {
        if (row.storage_kind === "r2" && env.BUCKET) {
          await env.BUCKET.delete(row.stored_name).catch(() => {});
        } else {
          await env.DB.prepare("DELETE FROM job_chunks WHERE job_id = ?;").bind(jobId).run();
        }
      }
      return json(200, { ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }
};
