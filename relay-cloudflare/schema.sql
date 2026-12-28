-- PrintX Central Relay schema for Cloudflare D1 (SQLite at the edge, free tier)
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
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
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
    storage_kind TEXT NOT NULL DEFAULT 'd1',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_jobs_shop ON relay_jobs(shop_id, pulled);

-- Temporary base64 chunks (250 KB raw per row) when R2 is not configured.
-- Deleted immediately after the shop acknowledges receipt.
CREATE TABLE IF NOT EXISTS job_chunks (
    job_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    data_b64 TEXT NOT NULL,
    PRIMARY KEY (job_id, chunk_index)
);
