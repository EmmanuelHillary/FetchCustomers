const express = require("express");
const nodemailer = require("nodemailer");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

// ── Config (Railway environment variables) ────────────────────────────────────
const LOGIN_URL   = "https://api.xcelapp.com/business-api/login";
const API_BASE    = "https://sandbox-api.xcelapp.com/eneo/api/v1/admin/customers-table";
const API_EMAIL   = process.env.API_EMAIL    || "fjfonkwa@yahoo.co.uk";
const API_PASSWORD= process.env.API_PASSWORD || "perace1";
const SMTP_HOST   = process.env.SMTP_HOST;
const SMTP_PORT   = parseInt(process.env.SMTP_PORT || "465");
const SMTP_USER   = process.env.SMTP_USER;
const SMTP_PASS   = process.env.SMTP_PASS;
const TO_EMAIL    = process.env.TO_EMAIL || "emmanuelhillaryugwu@gmail.com";

const LIMIT        = 20;
const CONCURRENCY  = 3;
const RETRY_DELAY  = 3000;
const MAX_RETRIES  = 8;
const CSV_PATH     = path.join("/tmp", "customers.csv");
// ─────────────────────────────────────────────────────────────────────────────

// ── Token management ──────────────────────────────────────────────────────────
let currentToken = process.env.API_TOKEN || null;
let tokenRefreshing = false;
let tokenRefreshPromise = null;

async function refreshToken() {
  // Deduplicate concurrent refresh calls
  if (tokenRefreshing) return tokenRefreshPromise;
  tokenRefreshing = true;
  tokenRefreshPromise = (async () => {
    console.log("\n  🔑 Token expired — refreshing…");
    const res = await axios.post(LOGIN_URL, {
      email: API_EMAIL,
      password: API_PASSWORD,
      type: "merchant",
    }, { timeout: 15000 });

    const token = res.data?.data?.token;
    if (!token) throw new Error("Login response missing token: " + JSON.stringify(res.data));
    currentToken = token;
    state.tokenRefreshCount++;
    state.lastTokenRefresh = new Date().toISOString();
    console.log("  🔑 Token refreshed successfully");
    return token;
  })();

  try {
    const result = await tokenRefreshPromise;
    return result;
  } finally {
    tokenRefreshing = false;
    tokenRefreshPromise = null;
  }
}

function isAuthError(err) {
  const status = err?.response?.status;
  const body = JSON.stringify(err?.response?.data || "");
  return status === 401 || status === 403 ||
    body.includes("token") || body.includes("unauthorized") || body.includes("expired");
}
// ─────────────────────────────────────────────────────────────────────────────

// ── Job state ─────────────────────────────────────────────────────────────────
const state = {
  status: "idle",
  fetched: 0,
  total: 0,
  totalPages: 0,
  currentPage: 0,
  failedPages: [],
  tokenRefreshCount: 0,
  lastTokenRefresh: null,
  startedAt: null,
  finishedAt: null,
  error: null,
};
// ─────────────────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchPage(page, attempt = 0) {
  // Ensure we have a token before first request
  if (!currentToken) await refreshToken();

  try {
    const res = await axios.get(API_BASE, {
      params: { page, limit: LIMIT },
      headers: { Authorization: `Bearer ${currentToken}` },
      timeout: 30000,
    });

    if (res.data.status !== "success") {
      throw new Error(JSON.stringify(res.data));
    }
    return res.data.data;

  } catch (err) {
    // Auth error → refresh token once, then retry immediately (doesn't count as a normal retry)
    if (isAuthError(err) && attempt === 0) {
      await refreshToken();
      return fetchPage(page, 0); // reset attempt counter after fresh token
    }

    if (attempt < MAX_RETRIES) {
      const delay = RETRY_DELAY * (attempt + 1);
      console.log(`\n  ⚠ Page ${page} error (attempt ${attempt + 1}/${MAX_RETRIES}), retrying in ${delay/1000}s…`);
      await sleep(delay);
      return fetchPage(page, attempt + 1);
    }

    throw new Error(`Page ${page} failed after ${MAX_RETRIES} retries: ${err.message}`);
  }
}

function escapeCsv(value) {
  if (value == null) return "";
  const s = String(value);
  return s.includes(",") || s.includes('"') || s.includes("\n")
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

async function sendEmail(csvPath, fetched, failed) {
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  const failNote = failed.length > 0
    ? `\n\n⚠️ ${failed.length} page(s) could not be fetched and are missing from the file.`
    : "";

  const duration = state.finishedAt && state.startedAt
    ? Math.round((new Date(state.finishedAt) - new Date(state.startedAt)) / 1000)
    : 0;
  const mins = Math.floor(duration / 60);
  const secs = duration % 60;

  await transporter.sendMail({
    from: `"Customer Fetcher" <${SMTP_USER}>`,
    to: TO_EMAIL,
    subject: `✅ Customer Export Complete — ${fetched.toLocaleString()} records`,
    text: [
      `Hi Hillary,`,
      ``,
      `Your ENEO customer export is ready!`,
      ``,
      `Records exported : ${fetched.toLocaleString()}`,
      `Token refreshes  : ${state.tokenRefreshCount}`,
      `Duration         : ${mins}m ${secs}s`,
      failNote,
      ``,
      `The CSV is attached.`,
      ``,
      `— Customer Fetcher (Railway)`,
    ].join("\n"),
    attachments: [{
      filename: "customers.csv",
      path: csvPath,
      contentType: "text/csv",
    }],
  });
}

async function runJob() {
  if (state.status === "running") return;
  state.status = "running";
  state.startedAt = new Date().toISOString();
  state.fetched = 0;
  state.currentPage = 0;
  state.failedPages = [];
  state.tokenRefreshCount = 0;
  state.lastTokenRefresh = null;
  state.error = null;

  console.log("▶ Job started");

  try {
    // Refresh token upfront so we start with a fresh one
    await refreshToken();

    // Page 1 — discover totals
    const firstData = await fetchPage(1);
    const { totalItems, totalPages } = firstData.pagination;
    state.total = totalItems;
    state.totalPages = totalPages;
    console.log(`  Total customers: ${totalItems.toLocaleString()}, pages: ${totalPages.toLocaleString()}`);

    // Open CSV stream
    const ws = fs.createWriteStream(CSV_PATH, { encoding: "utf8" });
    ws.write("Customer Name\n");
    for (const c of firstData.customers) {
      ws.write(`${escapeCsv(c.customerName)}\n`);
      state.fetched++;
    }
    state.currentPage = 1;

    // Remaining pages
    const pages = [];
    for (let p = 2; p <= totalPages; p++) pages.push(p);

    for (let i = 0; i < pages.length; i += CONCURRENCY) {
      const batch = pages.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(batch.map((p) => fetchPage(p)));

      for (let j = 0; j < results.length; j++) {
        const r = results[j];
        if (r.status === "fulfilled") {
          for (const c of r.value.customers) {
            ws.write(`${escapeCsv(c.customerName)}\n`);
            state.fetched++;
          }
        } else {
          console.error(`\n  ✗ ${r.reason.message}`);
          state.failedPages.push(batch[j]);
        }
      }

      state.currentPage = batch[batch.length - 1];
      const pct = ((state.fetched / totalItems) * 100).toFixed(1);
      process.stdout.write(`\r  Progress: ${state.fetched.toLocaleString()} / ${totalItems.toLocaleString()} (${pct}%)   `);
    }

    // Close stream
    await new Promise((resolve, reject) => ws.end((err) => err ? reject(err) : resolve()));
    state.finishedAt = new Date().toISOString();

    console.log(`\n  ✅ CSV written: ${state.fetched.toLocaleString()} rows`);
    console.log(`  Sending email to ${TO_EMAIL}…`);
    await sendEmail(CSV_PATH, state.fetched, state.failedPages);
    console.log("  ✅ Email sent!");

    state.status = "done";
  } catch (err) {
    state.status = "error";
    state.error = err.message;
    state.finishedAt = new Date().toISOString();
    console.error("\nJob error:", err.message);
  }
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  const pct = state.total > 0 ? ((state.fetched / state.total) * 100).toFixed(1) : 0;
  const elapsed = state.startedAt
    ? Math.round((Date.now() - new Date(state.startedAt).getTime()) / 1000) : 0;
  const mins = Math.floor(elapsed / 60);
  const secs = elapsed % 60;

  // ETA calculation
  let etaStr = "—";
  if (state.status === "running" && state.fetched > 0 && state.total > 0) {
    const rate = state.fetched / elapsed; // records/sec
    const remaining = state.total - state.fetched;
    const etaSecs = Math.round(remaining / rate);
    const etaMins = Math.floor(etaSecs / 60);
    etaStr = etaMins > 0 ? `~${etaMins}m ${etaSecs % 60}s` : `~${etaSecs}s`;
  }

  const color = { idle: "#888", running: "#f0a500", done: "#22c55e", error: "#ef4444" }[state.status] || "#888";

  const isRunning = state.status === "running";

  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Customer Fetcher</title>
  ${isRunning ? '<meta http-equiv="refresh" content="5"/>' : ""}
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:2rem}
    .card{background:#1e293b;border-radius:1rem;padding:2.5rem;max-width:540px;width:100%;box-shadow:0 8px 32px rgba(0,0,0,.4)}
    h1{font-size:1.4rem;margin-bottom:.3rem}
    .sub{color:#94a3b8;font-size:.85rem;margin-bottom:1.8rem}
    .badge{display:inline-block;padding:.2rem .8rem;border-radius:9999px;font-size:.78rem;font-weight:700;background:${color}22;color:${color};border:1px solid ${color}55;margin-bottom:1.5rem;text-transform:uppercase;letter-spacing:.05em}
    .stat{display:flex;justify-content:space-between;padding:.55rem 0;border-bottom:1px solid #334155;font-size:.875rem}
    .stat:last-of-type{border-bottom:none}
    .stat b{color:#f1f5f9}
    .bar-wrap{background:#0f172a;border-radius:9999px;height:12px;margin:1.5rem 0;overflow:hidden}
    .bar{height:100%;border-radius:9999px;background:linear-gradient(90deg,#6366f1,#22c55e);width:${pct}%;transition:width 1s}
    .pct{text-align:center;font-size:1.6rem;font-weight:700;color:#f1f5f9;margin-bottom:1.5rem}
    .btn{display:block;width:100%;margin-top:1.5rem;padding:.8rem;border-radius:.5rem;border:none;cursor:pointer;font-size:.95rem;font-weight:700}
    .go{background:#6366f1;color:#fff}.go:hover{background:#4f46e5}
    .off{background:#334155;color:#64748b;cursor:not-allowed}
    .err{margin-top:1rem;padding:.75rem;background:#ef444422;border:1px solid #ef444455;border-radius:.5rem;font-size:.8rem;color:#fca5a5;word-break:break-all}
    .token-box{margin-top:1rem;padding:.6rem .8rem;background:#0f172a;border-radius:.5rem;font-size:.78rem;color:#94a3b8}
  </style>
</head>
<body>
<div class="card">
  <h1>📊 Customer Fetcher</h1>
  <p class="sub">ENEO export → CSV → hillarygrg@gmail.com</p>

  <div class="badge">${state.status}</div>

  <div class="pct">${pct}%</div>
  <div class="bar-wrap"><div class="bar"></div></div>

  <div class="stat"><span>Records</span><b>${state.fetched.toLocaleString()} / ${state.total.toLocaleString()}</b></div>
  <div class="stat"><span>Pages</span><b>${state.currentPage.toLocaleString()} / ${state.totalPages.toLocaleString()}</b></div>
  <div class="stat"><span>Failed pages</span><b>${state.failedPages.length}</b></div>
  <div class="stat"><span>Elapsed</span><b>${mins}m ${secs}s</b></div>
  <div class="stat"><span>ETA</span><b>${etaStr}</b></div>

  <div class="token-box">
    🔑 Token auto-refreshed <b>${state.tokenRefreshCount}x</b>
    ${state.lastTokenRefresh ? `· Last: ${new Date(state.lastTokenRefresh).toLocaleTimeString()}` : ""}
  </div>

  ${
    isRunning
      ? `<button class="btn off" disabled>⏳ Running… (refreshes every 5s)</button>`
      : `<form method="POST" action="/start"><button class="btn go">▶ ${state.status === "idle" ? "Start Job" : "Re-run Job"}</button></form>`
  }

  ${state.error ? `<div class="err">⚠ ${state.error}</div>` : ""}
</div>
</body>
</html>`);
});

app.post("/start", (req, res) => { runJob(); res.redirect("/"); });
app.get("/status", (req, res) => res.json(state));

// ── Boot ──────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Server on port ${PORT}`);
  if (process.env.AUTO_START === "true") {
    console.log("AUTO_START=true — launching job…");
    runJob();
  }
});
