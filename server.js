const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { promisify } = require("util");
const { AsyncLocalStorage } = require("node:async_hooks");
const { IncrementalSqliteStore } = require("./incremental-sqlite-store");
const { createPriceAuditService, isAuthorized: isPriceAuditAuthorized } = require("./price-audit-core");

const root = __dirname;
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, "data"));
const dbPath = path.join(dataDir, "sales-analytics.sqlite");
const legacyDbPath = path.join(root, "sales-analytics.sqlite");
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "0.0.0.0";
const maxDbBytes = Number(process.env.MAX_DB_BYTES || 1024 * 1024 * 1024);
const supabaseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL || "");
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const supabaseBucket = process.env.SUPABASE_BUCKET || "sales-analytics";
const supabaseDbObject = process.env.SUPABASE_DB_OBJECT || "sales-analytics.sqlite";
const useSupabase = Boolean(supabaseUrl && supabaseServiceRoleKey);
const postgresPreviewUrl = normalizeSupabaseUrl(process.env.SUPABASE_POSTGRES_URL || "");
const postgresPreviewKey = process.env.SUPABASE_POSTGRES_SERVICE_ROLE_KEY || "";
const usePostgresPreview = Boolean(postgresPreviewUrl && postgresPreviewKey);
const priceAuditApiKey = process.env.PRICE_AUDIT_API_KEY || "";
const customerSessionSecret = process.env.CUSTOMER_SESSION_SECRET || supabaseServiceRoleKey || "local-customer-session-secret";
const orderPushWebhookUrl = process.env.ORDER_PUSH_WEBHOOK_URL || "https://ntfy.sh/hevron-orders-9f3k92x";
const orderPushToken = process.env.ORDER_PUSH_TOKEN || "";
const orderPushFormat = String(process.env.ORDER_PUSH_FORMAT || "").trim().toLowerCase();
const dbCacheTtlMs = Number(process.env.DB_CACHE_TTL_MS || 60 * 60 * 1000);
const trafficHistoryDays = Math.max(1, Number(process.env.TRAFFIC_HISTORY_DAYS || 7));
const trafficHistoryObject = process.env.TRAFFIC_HISTORY_OBJECT || "traffic-usage-history.json";
const trafficHistoryPath = path.join(dataDir, trafficHistoryObject.replace(/[\\/]+/g, "-"));
const trafficHistoryFlushMs = Math.max(30 * 1000, Number(process.env.TRAFFIC_HISTORY_FLUSH_MS || 60 * 1000));
const gzip = promisify(zlib.gzip);
const databaseRequestContext = new AsyncLocalStorage();
const incrementalStore = useSupabase && usePostgresPreview ? new IncrementalSqliteStore({
  key: `${supabaseBucket}/${supabaseDbObject}`,
  maxBytes: maxDbBytes,
  readLegacy: () => readLegacyDatabaseFromSupabase(),
  rpc: async (name, args) => {
    const response = await fetch(`${postgresPreviewUrl}/rest/v1/rpc/${name}`, {
      method: "POST", headers: postgresHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(args), signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const error = new Error(`Incremental database request failed (${response.status})`);
      error.status = response.status === 409 ? 409 : 503;
      throw error;
    }
    return response.json();
  },
}) : null;
let SQLRuntimePromise = null;
let dbMutationQueue = Promise.resolve();
let databaseBufferCache = null;
let databaseBufferCacheLoadedAt = 0;
let activeMutationRequests = 0;
let trafficStartedAt = new Date().toISOString();
let trafficHistoryLoaded = false;
let trafficHistoryDirty = false;
let trafficHistoryFlushTimer = null;
const trafficHistory = {
  startedAt: new Date().toISOString(),
  updatedAt: "",
  retentionDays: trafficHistoryDays,
  buckets: {},
};
const trafficMetrics = {
  requests: 0,
  inboundBytes: 0,
  outboundBytes: 0,
  byPath: new Map(),
  recent: [],
};
const priceAuditService = createPriceAuditService({
  supabaseUrl: postgresPreviewUrl || supabaseUrl,
  serviceKey: postgresPreviewKey || supabaseServiceRoleKey,
});

const CUSTOMER_APP_SETTING_DEFAULTS = {
  customer_login_title: "כניסה למערכת ההזמנות",
  customer_login_subtitle: "מזמינים בקלות, רואים מוצרים מומלצים ומבצעים, ושולחים הזמנה ישירות לחברון שיווק סלטים בע\"מ.",
  customer_terms_text: [
    "השימוש באתר מיועד לביצוע הזמנות מול חברון שיווק סלטים בע\"מ בלבד.",
    "המחירים, הזמינות והאישור הסופי של ההזמנה כפופים לבדיקת החברה ולאישור ההזמנה בפועל.",
    "שליחת הזמנה מהווה בקשה להזמנה. ייתכנו שינויים בכמות, בזמינות, במחיר ובמועד האספקה לפי מלאי ותיאום מול הלקוח.",
    "פרטי הלקוח נשמרים לצורך טיפול בהזמנות, שירות ותיאום אספקה. אין להזין פרטי כרטיס אשראי במסך זה.",
  ].join("\n\n"),
  customer_warranty_text: [
    "האחריות לאיכות המוצרים ניתנת בהתאם לדין, לתנאי הספקים ולנהלי החברה.",
    "יש לבדוק את הסחורה בעת קבלתה ולעדכן את החברה בסמוך לקבלה במקרה של חוסר, פגם או אי התאמה.",
  ].join("\n\n"),
};

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".png": "image/png",
};

fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(dbPath) && fs.existsSync(legacyDbPath)) {
  fs.copyFileSync(legacyDbPath, dbPath);
}

function normalizeSupabaseUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";

  try {
    const parsed = new URL(trimmed);
    const dashboardProject = parsed.pathname.match(/\/dashboard\/project\/([^/]+)/);
    if (dashboardProject) {
      return `https://${dashboardProject[1]}.supabase.co`;
    }
    return `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, "");
  } catch (error) {
    return trimmed.replace(/\/+$/, "");
  }
}

function send(res, status, body = "", headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, body) {
  send(res, status, JSON.stringify(body), { "Content-Type": "application/json; charset=utf-8" });
}

function byteLength(value) {
  if (!value) return 0;
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  return Buffer.byteLength(String(value));
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(2)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KB`;
  return `${value} B`;
}

function trafficPathKey(req) {
  const urlPath = (req.url || "/").split("?")[0] || "/";
  if (urlPath === "/api/db") return "/api/db";
  if (urlPath.startsWith("/api/")) return urlPath;
  if (urlPath === "/" || urlPath === "/management/") return urlPath;
  const ext = path.extname(urlPath).toLowerCase();
  return ext ? `static:${ext}` : urlPath;
}

function summarizeTrafficEntry(entry) {
  return {
    ...entry,
    inbound: formatBytes(entry.inboundBytes),
    outbound: formatBytes(entry.outboundBytes),
  };
}

function trafficSummary() {
  const byPath = [...trafficMetrics.byPath.entries()]
    .map(([key, value]) => ({
      path: key,
      requests: value.requests,
      inboundBytes: value.inboundBytes,
      outboundBytes: value.outboundBytes,
      inbound: formatBytes(value.inboundBytes),
      outbound: formatBytes(value.outboundBytes),
      lastStatus: value.lastStatus,
      lastSeenAt: value.lastSeenAt,
    }))
    .sort((a, b) => b.outboundBytes - a.outboundBytes || b.requests - a.requests);
  return {
    startedAt: trafficStartedAt,
    requests: trafficMetrics.requests,
    inboundBytes: trafficMetrics.inboundBytes,
    outboundBytes: trafficMetrics.outboundBytes,
    inbound: formatBytes(trafficMetrics.inboundBytes),
    outbound: formatBytes(trafficMetrics.outboundBytes),
    byPath,
    recent: trafficMetrics.recent.slice(-100).reverse().map(summarizeTrafficEntry),
  };
}

function trafficHourKey(isoDate) {
  return `${String(isoDate || new Date().toISOString()).slice(0, 13)}:00:00.000Z`;
}

function mergeTrafficHistory(rawHistory) {
  if (!rawHistory || typeof rawHistory !== "object") return;
  if (rawHistory.startedAt && Date.parse(rawHistory.startedAt) < Date.parse(trafficHistory.startedAt)) {
    trafficHistory.startedAt = rawHistory.startedAt;
  }
  const buckets = rawHistory.buckets || {};
  Object.entries(buckets).forEach(([hour, paths]) => {
    if (!trafficHistory.buckets[hour]) trafficHistory.buckets[hour] = {};
    Object.entries(paths || {}).forEach(([pathKey, stats]) => {
      const target = trafficHistory.buckets[hour][pathKey] || { requests: 0, inboundBytes: 0, outboundBytes: 0, errors: 0, maxOutboundBytes: 0, lastStatus: 0, lastSeenAt: "" };
      target.requests += Number(stats.requests || 0);
      target.inboundBytes += Number(stats.inboundBytes || 0);
      target.outboundBytes += Number(stats.outboundBytes || 0);
      target.errors += Number(stats.errors || 0);
      target.maxOutboundBytes = Math.max(Number(target.maxOutboundBytes || 0), Number(stats.maxOutboundBytes || 0));
      target.lastStatus = stats.lastStatus || target.lastStatus || 0;
      target.lastSeenAt = stats.lastSeenAt || target.lastSeenAt || "";
      trafficHistory.buckets[hour][pathKey] = target;
    });
  });
  trafficHistory.updatedAt = rawHistory.updatedAt || trafficHistory.updatedAt || "";
  pruneTrafficHistory();
}

function pruneTrafficHistory(referenceTime = Date.now()) {
  const cutoff = referenceTime - trafficHistoryDays * 24 * 60 * 60 * 1000;
  Object.keys(trafficHistory.buckets).forEach((hour) => {
    const timestamp = Date.parse(hour);
    if (!Number.isFinite(timestamp) || timestamp < cutoff) delete trafficHistory.buckets[hour];
  });
  trafficHistory.retentionDays = trafficHistoryDays;
}

async function loadTrafficHistory() {
  if (trafficHistoryLoaded) return;
  trafficHistoryLoaded = true;
  try {
    if (fs.existsSync(trafficHistoryPath)) {
      mergeTrafficHistory(JSON.parse(await fs.promises.readFile(trafficHistoryPath, "utf8")));
    }
  } catch (error) {
    console.warn("Traffic history local load failed", error.message);
  }
  if (!useSupabase) return;
  try {
    const response = await fetch(supabaseObjectUrl(trafficHistoryObject), {
      headers: supabaseHeaders({ Authorization: `Bearer ${supabaseServiceRoleKey}` }),
    });
    if (response.ok) mergeTrafficHistory(await response.json());
  } catch (error) {
    console.warn("Traffic history supabase load failed", error.message);
  }
}

function recordTrafficHistory(entry) {
  const hour = trafficHourKey(entry.at);
  if (!trafficHistory.buckets[hour]) trafficHistory.buckets[hour] = {};
  const stats = trafficHistory.buckets[hour][entry.path] || { requests: 0, inboundBytes: 0, outboundBytes: 0, errors: 0, maxOutboundBytes: 0, lastStatus: 0, lastSeenAt: "" };
  stats.requests += 1;
  stats.inboundBytes += Number(entry.inboundBytes || 0);
  stats.outboundBytes += Number(entry.outboundBytes || 0);
  stats.errors += Number(entry.status || 0) >= 400 ? 1 : 0;
  stats.maxOutboundBytes = Math.max(Number(stats.maxOutboundBytes || 0), Number(entry.outboundBytes || 0));
  stats.lastStatus = entry.status;
  stats.lastSeenAt = entry.at;
  trafficHistory.buckets[hour][entry.path] = stats;
  trafficHistory.updatedAt = entry.at;
  trafficHistoryDirty = true;
  pruneTrafficHistory(Date.parse(entry.at) || Date.now());
  scheduleTrafficHistoryFlush();
}

function scheduleTrafficHistoryFlush() {
  if (trafficHistoryFlushTimer) return;
  trafficHistoryFlushTimer = setTimeout(() => {
    trafficHistoryFlushTimer = null;
    flushTrafficHistory().catch((error) => console.warn("Traffic history flush failed", error.message));
  }, trafficHistoryFlushMs);
}

async function flushTrafficHistory() {
  if (!trafficHistoryDirty) return;
  trafficHistoryDirty = false;
  pruneTrafficHistory();
  const body = JSON.stringify(trafficHistory);
  await fs.promises.writeFile(trafficHistoryPath, body);
  if (!useSupabase) return;
  const response = await fetch(supabaseObjectUrl(trafficHistoryObject), {
    method: "PUT",
    headers: supabaseHeaders({
      Authorization: `Bearer ${supabaseServiceRoleKey}`,
      "Content-Type": "application/json; charset=utf-8",
      "x-upsert": "true",
    }),
    body,
  });
  if (!response.ok) throw new Error(`traffic history upload failed: ${response.status} ${await response.text()}`);
}

function trafficHistorySummary(days = trafficHistoryDays) {
  const safeDays = Math.max(1, Math.min(trafficHistoryDays, Number(days) || trafficHistoryDays));
  const cutoff = Date.now() - safeDays * 24 * 60 * 60 * 1000;
  const byPath = new Map();
  const byHour = [];
  let requests = 0;
  let inboundBytes = 0;
  let outboundBytes = 0;
  Object.entries(trafficHistory.buckets).sort(([a], [b]) => a.localeCompare(b)).forEach(([hour, paths]) => {
    const timestamp = Date.parse(hour);
    if (!Number.isFinite(timestamp) || timestamp < cutoff) return;
    const hourStats = { hour, requests: 0, inboundBytes: 0, outboundBytes: 0, inbound: "0 B", outbound: "0 B", paths: [] };
    Object.entries(paths || {}).forEach(([pathKey, stats]) => {
      const existing = byPath.get(pathKey) || { path: pathKey, requests: 0, inboundBytes: 0, outboundBytes: 0, errors: 0, maxOutboundBytes: 0, lastStatus: 0, lastSeenAt: "" };
      existing.requests += Number(stats.requests || 0);
      existing.inboundBytes += Number(stats.inboundBytes || 0);
      existing.outboundBytes += Number(stats.outboundBytes || 0);
      existing.errors += Number(stats.errors || 0);
      existing.maxOutboundBytes = Math.max(Number(existing.maxOutboundBytes || 0), Number(stats.maxOutboundBytes || 0));
      existing.lastStatus = stats.lastStatus || existing.lastStatus || 0;
      existing.lastSeenAt = stats.lastSeenAt || existing.lastSeenAt || "";
      byPath.set(pathKey, existing);
      hourStats.requests += Number(stats.requests || 0);
      hourStats.inboundBytes += Number(stats.inboundBytes || 0);
      hourStats.outboundBytes += Number(stats.outboundBytes || 0);
      hourStats.paths.push({ path: pathKey, requests: Number(stats.requests || 0), outboundBytes: Number(stats.outboundBytes || 0), outbound: formatBytes(stats.outboundBytes || 0) });
      requests += Number(stats.requests || 0);
      inboundBytes += Number(stats.inboundBytes || 0);
      outboundBytes += Number(stats.outboundBytes || 0);
    });
    hourStats.inbound = formatBytes(hourStats.inboundBytes);
    hourStats.outbound = formatBytes(hourStats.outboundBytes);
    hourStats.paths.sort((a, b) => b.outboundBytes - a.outboundBytes || b.requests - a.requests);
    byHour.push(hourStats);
  });
  return {
    startedAt: trafficHistory.startedAt,
    updatedAt: trafficHistory.updatedAt,
    retentionDays: trafficHistoryDays,
    days: safeDays,
    requests,
    inboundBytes,
    outboundBytes,
    inbound: formatBytes(inboundBytes),
    outbound: formatBytes(outboundBytes),
    byPath: [...byPath.values()]
      .map((stats) => ({ ...stats, inbound: formatBytes(stats.inboundBytes), outbound: formatBytes(stats.outboundBytes), maxOutbound: formatBytes(stats.maxOutboundBytes) }))
      .sort((a, b) => b.outboundBytes - a.outboundBytes || b.requests - a.requests),
    byHour,
  };
}

function resetTrafficMetrics() {
  trafficStartedAt = new Date().toISOString();
  trafficMetrics.requests = 0;
  trafficMetrics.inboundBytes = 0;
  trafficMetrics.outboundBytes = 0;
  trafficMetrics.byPath.clear();
  trafficMetrics.recent = [];
}

function attachTrafficMeter(req, res) {
  const started = Date.now();
  const key = trafficPathKey(req);
  const inboundBytes = Number(req.headers["content-length"] || 0) || 0;
  let outboundBytes = 0;
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);

  res.write = (chunk, encoding, callback) => {
    outboundBytes += byteLength(chunk);
    return originalWrite(chunk, encoding, callback);
  };
  res.end = (chunk, encoding, callback) => {
    outboundBytes += byteLength(chunk);
    return originalEnd(chunk, encoding, callback);
  };

  res.on("finish", () => {
    const entry = {
      at: new Date().toISOString(),
      method: req.method,
      path: key,
      rawPath: (req.url || "/").split("?")[0] || "/",
      status: res.statusCode,
      inboundBytes,
      outboundBytes,
      durationMs: Date.now() - started,
    };
    trafficMetrics.requests += 1;
    trafficMetrics.inboundBytes += inboundBytes;
    trafficMetrics.outboundBytes += outboundBytes;
    const pathStats = trafficMetrics.byPath.get(key) || { requests: 0, inboundBytes: 0, outboundBytes: 0, lastStatus: 0, lastSeenAt: "" };
    pathStats.requests += 1;
    pathStats.inboundBytes += inboundBytes;
    pathStats.outboundBytes += outboundBytes;
    pathStats.lastStatus = res.statusCode;
    pathStats.lastSeenAt = entry.at;
    trafficMetrics.byPath.set(key, pathStats);
    trafficMetrics.recent.push(entry);
    if (trafficMetrics.recent.length > 500) trafficMetrics.recent.shift();
    recordTrafficHistory(entry);
    console.log(`[traffic] ${entry.method} ${entry.path} ${entry.status} out=${formatBytes(outboundBytes)} in=${formatBytes(inboundBytes)} ${entry.durationMs}ms`);
  });
}

function databaseVersion(body) {
  return crypto.createHash("sha256").update(body).digest("hex");
}

function requestDatabaseVersion(req) {
  return String(req.headers["if-match"] || req.headers["x-database-version"] || "").replace(/^"|"$/g, "").trim();
}

function supabaseObjectUrl(objectName = supabaseDbObject) {
  const objectPath = objectName.split("/").map(encodeURIComponent).join("/");
  return `${supabaseUrl}/storage/v1/object/${encodeURIComponent(supabaseBucket)}/${objectPath}`;
}

function supabaseHeaders(extra = {}) {
  const headers = {
    apikey: supabaseServiceRoleKey,
    ...extra,
  };

  if (!supabaseServiceRoleKey.startsWith("sb_secret_")) {
    headers.Authorization = `Bearer ${supabaseServiceRoleKey}`;
  }

  return headers;
}

function postgresHeaders(extra = {}) {
  return {
    apikey: postgresPreviewKey,
    Authorization: `Bearer ${postgresPreviewKey}`,
    ...extra,
  };
}

async function postgresRest(pathname, options = {}) {
  const response = await fetch(`${postgresPreviewUrl}/rest/v1/${pathname}`, {
    ...options,
    headers: postgresHeaders(options.headers || {}),
  });
  if (!response.ok) {
    throw new Error(`postgres preview failed: ${response.status} ${await response.text()}`);
  }
  return response;
}

async function postgresCount(table) {
  const response = await postgresRest(`${table}?select=*`, {
    method: "HEAD",
    headers: { Prefer: "count=exact" },
  });
  const range = response.headers.get("content-range") || "*/0";
  return Number(range.split("/").pop()) || 0;
}

async function postgresRows(pathname) {
  const response = await postgresRest(pathname);
  return response.json();
}

function friendlyPostgresError(error) {
  const message = error?.message || "";
  if (/customer_order_items|PGRST205|schema cache|relation|does not exist/i.test(message)) {
    return "חסרה ב-Supabase טבלת customer_order_items. יש להריץ את קובץ ה-SQL supabase/fix-customer-order-items.sql ואז ללחוץ שוב שמירה לשרת.";
  }
  if (/customer_orders/i.test(message)) {
    return "חסרה ב-Supabase טבלת customer_orders. יש להריץ את קובץ ה-SQL supabase/fix-customer-order-items.sql ואז ללחוץ שוב שמירה לשרת.";
  }
  return message || "postgres preview failed";
}

async function handlePostgresPreview(res) {
  if (!usePostgresPreview) {
    sendJson(res, 200, {
      ok: false,
      configured: false,
      message: "SUPABASE_POSTGRES_URL and SUPABASE_POSTGRES_SERVICE_ROLE_KEY are required",
    });
    return;
  }

  const [counts, recentOrders, recentCalls, topProducts] = await Promise.all([
    Promise.all([
      postgresCount("products"),
      postgresCount("sales_raw"),
      postgresCount("customer_orders"),
      postgresCount("customer_order_items"),
      postgresCount("customer_calls"),
      postgresCount("customer_call_profiles"),
      postgresCount("sales_recommendations"),
    ]),
    postgresRows("customer_orders?select=id,order_date,customer_no,customer_name,status,estimated_total&order=id.desc&limit=8"),
    postgresRows("customer_calls?select=id,call_date,customer_no,customer_name,status,call_again_time&order=id.desc&limit=8"),
    postgresRows("products?select=sku,description,category,supplier,sale_price,pick_order&order=description.asc&limit=8"),
  ]);

  sendJson(res, 200, {
    ok: true,
    configured: true,
    projectHost: new URL(postgresPreviewUrl).host,
    counts: {
      products: counts[0],
      sales_raw: counts[1],
      customer_orders: counts[2],
      customer_order_items: counts[3],
      customer_calls: counts[4],
      customer_call_profiles: counts[5],
      sales_recommendations: counts[6],
    },
    recentOrders,
    recentCalls,
    topProducts,
  });
}

function requirePostgres(res) {
  if (usePostgresPreview) return true;
  sendJson(res, 200, {
    ok: false,
    configured: false,
    message: "SUPABASE_POSTGRES_URL and SUPABASE_POSTGRES_SERVICE_ROLE_KEY are required",
  });
  return false;
}

function requirePriceAudit(req, res) {
  if (!priceAuditService.isConfigured() && !useSupabase && !fs.existsSync(dbPath)) {
    sendJson(res, 503, {
      ok: false,
      error: "Supabase server credentials are not configured",
      required_env: ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"],
    });
    return false;
  }
  if (!isPriceAuditAuthorized(req, priceAuditApiKey)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}

async function handlePriceAuditProduct(req, res) {
  if (!requirePriceAudit(req, res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const barcode = (url.searchParams.get("barcode") || "").trim();
  const itemCode = (url.searchParams.get("itemCode") || "").trim();
  if (!barcode && !itemCode) {
    sendJson(res, 400, { ok: false, error: "barcode or itemCode is required" });
    return;
  }

  const result = await findPriceAuditProduct({ barcode, itemCode });
  if (!result.product) {
    sendJson(res, 404, { ok: false, match_type: "not_found" });
    return;
  }
  sendJson(res, 200, result.product);
}

async function handlePriceAuditProductsBatch(payload, req, res) {
  if (!requirePriceAudit(req, res)) return;
  const items = Array.isArray(payload.items) ? payload.items.slice(0, 100) : [];
  const inputs = items.map((item) => ({
    barcode: String(item?.barcode || "").trim(),
    itemCode: String(item?.itemCode || item?.item_code || "").trim(),
  }));
  const results = inputs.map((input) => ({ input, match_type: "not_found", product: null }));
  const postgresMisses = [];

  try {
    await withCurrentSqliteDatabase((db) => {
      inputs.forEach((input, index) => {
        const result = findPriceAuditProductInSqliteDb(db, input);
        results[index] = { input, match_type: result.match_type, product: result.product };
        if (!result.product) postgresMisses.push(index);
      });
    });
  } catch (error) {
    console.error("price audit sqlite batch lookup failed", error);
    postgresMisses.push(...inputs.map((_, index) => index));
  }

  if (priceAuditService.isConfigured()) {
    for (const index of postgresMisses) {
      const input = inputs[index];
      try {
        const result = await priceAuditService.findProduct(input);
        results[index] = { input, match_type: result.match_type, product: result.product };
      } catch (error) {
        console.error("price audit postgres lookup failed", error);
      }
    }
  }
  sendJson(res, 200, { results });
}

async function handlePriceAuditSupplierRules(req, res) {
  if (!requirePriceAudit(req, res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const supplier = (url.searchParams.get("supplier") || "").trim();
  const rules = await priceAuditService.supplierRules(supplier);
  sendJson(res, 200, { rules });
}

async function findPriceAuditProduct(input) {
  const normalizedInput = {
    barcode: String(input?.barcode || "").trim(),
    itemCode: String(input?.itemCode || input?.item_code || "").trim(),
  };
  try {
    const sqliteResult = await findPriceAuditProductInSqlite(normalizedInput);
    if (sqliteResult.product) return sqliteResult;
  } catch (error) {
    console.error("price audit sqlite lookup failed", error);
  }

  return findPriceAuditProductInPostgres(normalizedInput);
}

async function findPriceAuditProductInPostgres(input) {
  if (priceAuditService.isConfigured()) {
    try {
      const result = await priceAuditService.findProduct(input);
      if (result.product) return result;
    } catch (error) {
      console.error("price audit postgres lookup failed", error);
    }
  }
  return { match_type: "not_found", product: null };
}

async function handlePriceAuditDiagnostics(req, res) {
  if (!requirePriceAudit(req, res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const input = {
    barcode: (url.searchParams.get("barcode") || "").trim(),
    itemCode: (url.searchParams.get("itemCode") || "").trim(),
  };
  const diagnostics = {
    input,
    storage: {
      configured: useSupabase,
      host: supabaseUrl ? new URL(supabaseUrl).host : "",
      bucket: supabaseBucket,
      object: supabaseDbObject,
      ok: false,
      products_count: null,
      product: null,
      error: "",
    },
    postgres: {
      configured: priceAuditService.isConfigured(),
      host: (postgresPreviewUrl || supabaseUrl) ? new URL(postgresPreviewUrl || supabaseUrl).host : "",
      table: "products",
      product: null,
      error: "",
    },
  };

  try {
    await withCurrentSqliteDatabase((db) => {
      diagnostics.storage.ok = true;
      diagnostics.storage.products_count = Number(sqliteSingleRow(db, "SELECT COUNT(*) AS count FROM products", []).count || 0);
      diagnostics.storage.product = findPriceAuditProductInSqliteDb(db, input);
    });
  } catch (error) {
    diagnostics.storage.error = error.message || "sqlite diagnostics failed";
  }

  try {
    diagnostics.postgres.product = await findPriceAuditProductInPostgres(input);
  } catch (error) {
    diagnostics.postgres.error = error.message || "postgres diagnostics failed";
  }

  sendJson(res, 200, diagnostics);
}

async function findPriceAuditProductInSqlite(input = {}) {
  return withCurrentSqliteDatabase((db) => findPriceAuditProductInSqliteDb(db, input));
}

async function withCurrentSqliteDatabase(task) {
  const SQL = await initServerSql();
  const buffer = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(buffer));
  try {
    return await task(db);
  } finally {
    db.close();
  }
}

function customerTermsVersion(values = {}) {
  return crypto.createHash("sha256")
    .update(String(values.customer_terms_text || ""))
    .update("\n---\n")
    .update(String(values.customer_warranty_text || ""))
    .digest("hex")
    .slice(0, 16);
}

async function loadCustomerSettingsValues() {
  const values = { ...CUSTOMER_APP_SETTING_DEFAULTS };
  try {
    await withCurrentSqliteDatabase((db) => {
      db.run(`
        CREATE TABLE IF NOT EXISTS app_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      sqliteRows(db, "SELECT key, value FROM app_metadata WHERE key IN (?, ?, ?, ?)", [
        "customer_login_title",
        "customer_login_subtitle",
        "customer_terms_text",
        "customer_warranty_text",
      ]).forEach((row) => {
        if (row.key && typeof row.value === "string" && row.value.trim()) values[row.key] = row.value;
      });
    });
  } catch (error) {
    console.error("customer settings lookup failed", error);
  }
  return values;
}

async function getCustomerTermsVersion() {
  return customerTermsVersion(await loadCustomerSettingsValues());
}

async function handleCustomerSettings(res) {
  const values = await loadCustomerSettingsValues();
  sendJson(res, 200, {
    ok: true,
    settings: {
      loginTitle: values.customer_login_title,
      loginSubtitle: values.customer_login_subtitle,
      termsText: values.customer_terms_text,
      warrantyText: values.customer_warranty_text,
      termsVersion: customerTermsVersion(values),
    },
  });
}

async function handleCustomerSettingsSave(payload, res) {
  const allowedKeys = [
    "customer_login_title",
    "customer_login_subtitle",
    "customer_terms_text",
    "customer_warranty_text",
  ];
  const values = {};
  allowedKeys.forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(payload || {}, key)) {
      values[key] = String(payload[key] ?? "");
    }
  });
  if (!Object.keys(values).length) {
    sendJson(res, 400, { ok: false, error: "missing settings" });
    return;
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    db.run(`
      CREATE TABLE IF NOT EXISTS app_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    Object.entries(values).forEach(([key, value]) => {
      db.run(`
        INSERT INTO app_metadata (key, value)
        VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `, [key, value]);
    });
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
  } finally {
    db.close();
  }

  const merged = { ...CUSTOMER_APP_SETTING_DEFAULTS, ...values };
  sendJson(res, 200, {
    ok: true,
    settings: {
      loginTitle: merged.customer_login_title,
      loginSubtitle: merged.customer_login_subtitle,
      termsText: merged.customer_terms_text,
      warrantyText: merged.customer_warranty_text,
      termsVersion: customerTermsVersion(merged),
    },
  });
}

function findPriceAuditProductInSqliteDb(db, input = {}) {
  const barcode = String(input.barcode || "").trim();
  const itemCode = String(input.itemCode || input.item_code || "").trim();
  if (!barcode && !itemCode) return { match_type: "not_found", product: null };

  const columns = sqliteColumns(db, "products");
  let row = null;
  if (barcode && columns.has("barcode")) {
    row = sqliteSingleRow(db, "SELECT sku, barcode, description, standard_cost, supplier FROM products WHERE barcode = ? LIMIT 1", [barcode]);
    if (row) return { match_type: "barcode_exact", product: normalizeSqlitePriceAuditProduct(row) };
  }
  if (itemCode && columns.has("sku")) {
    row = sqliteSingleRow(db, "SELECT sku, barcode, description, standard_cost, supplier FROM products WHERE sku = ? LIMIT 1", [itemCode]);
    if (row) return { match_type: "item_code", product: normalizeSqlitePriceAuditProduct(row) };
  }
  return { match_type: "not_found", product: null };
}

function sqliteColumns(db, table) {
  const columns = new Set();
  const stmt = db.prepare(`PRAGMA table_info(${table})`);
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (row.name) columns.add(String(row.name));
    }
  } finally {
    stmt.free();
  }
  return columns;
}

function sqliteSingleRow(db, sql, values) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(values);
    return stmt.step() ? stmt.getAsObject() : null;
  } finally {
    stmt.free();
  }
}

function normalizeSqlitePriceAuditProduct(row) {
  return {
    item_code: String(row.sku || "").trim(),
    barcode: String(row.barcode || "").trim(),
    product_name: String(row.description || "").trim(),
    standard_cost: numberValue(row.standard_cost),
    supplier_name: String(row.supplier || "").trim(),
  };
}

async function handlePostgresProducts(req, res) {
  if (!requirePostgres(res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const query = (url.searchParams.get("q") || "").trim();
  const supplier = (url.searchParams.get("supplier") || "").trim();
  const category = (url.searchParams.get("category") || "").trim();
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 500), 1), 5000);
  const filters = [];
  if (query) filters.push(`or=(sku.ilike.*${encodeURIComponent(query)}*,description.ilike.*${encodeURIComponent(query)}*)`);
  if (supplier) filters.push(`supplier=eq.${encodeURIComponent(supplier)}`);
  if (category) filters.push(`category=eq.${encodeURIComponent(category)}`);
  const filterString = filters.length ? `&${filters.join("&")}` : "";
  let rows;
  try {
    rows = await postgresRows(`products?select=sku,description,category,supplier,standard_cost,purchase_price,sale_price,promo_price,promo_discount_percent,weight&order=description.asc&limit=${limit}${filterString}`);
  } catch (error) {
    if (!/promo_price|promo_discount_percent|schema cache|column/i.test(error.message || "")) throw error;
    rows = await postgresRows(`products?select=sku,description,category,supplier,standard_cost,purchase_price,sale_price,weight&order=description.asc&limit=${limit}${filterString}`);
  }
  sendJson(res, 200, { ok: true, source: "postgres", rows });
}

async function handlePostgresProductFilters(res) {
  if (!requirePostgres(res)) return;
  const [suppliers, categories] = await Promise.all([
    postgresRows("products?select=supplier&supplier=not.is.null&order=supplier.asc"),
    postgresRows("products?select=category&category=not.is.null&order=category.asc"),
  ]);
  sendJson(res, 200, {
    ok: true,
    source: "postgres",
    suppliers: uniqueValues(suppliers.map((row) => row.supplier)),
    categories: uniqueValues(categories.map((row) => row.category)),
  });
}


async function mirrorImportedProductsToSqlite(products, postgresRowsForImport = []) {
  const bySku = new Map(postgresRowsForImport.map((row) => [String(row.sku || ""), row]));
  const unique = [...new Map((Array.isArray(products) ? products : [])
    .map((product) => [String(product?.sku || "").trim(), product])
    .filter(([sku]) => sku)).values()];
  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    ensureServerColumn(db, "products", "barcode", "TEXT");
    ensureServerColumn(db, "products", "image_url", "TEXT");
    ensureServerColumn(db, "products", "sale_price", "REAL DEFAULT 0");
    ensureServerColumn(db, "products", "promo_discount_percent", "REAL DEFAULT 0");
    ensureServerColumn(db, "products", "display_order", "REAL DEFAULT 999999");
    ensureServerColumn(db, "products", "pick_order", "REAL DEFAULT 999999");
    ensureServerColumn(db, "products", "units_per_carton", "REAL DEFAULT 1");
    ensureServerColumn(db, "products", "hidden", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "products", "customer_recommended", "INTEGER NOT NULL DEFAULT 0");
    const existingImages = new Map(sqliteRows(db, "SELECT sku, image_url FROM products WHERE COALESCE(TRIM(image_url), '') <> ''").map((row) => [String(row.sku || ""), String(row.image_url || "")]));
    db.run("BEGIN TRANSACTION");
    db.run("DELETE FROM products");
    for (const product of unique) {
      const sku = String(product.sku || "").trim();
      const pg = bySku.get(sku) || {};
      db.run(
        "INSERT INTO products (sku, barcode, image_url, description, category, standard_cost, base_price, sale_price, promo_discount_percent, weight, supplier, display_order, pick_order, units_per_carton, hidden, customer_recommended, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          sku,
          String(product.barcode || pg.barcode || ""),
          String(product.image_url || pg.image_url || existingImages.get(sku) || ""),
          String(product.description || pg.description || ""),
          String(product.category || pg.category || ""),
          numberValue(product.standard_cost),
          numberValue(product.base_price),
          numberValue(product.sale_price),
          numberValue(product.promo_discount_percent),
          numberValue(product.weight),
          String(product.supplier || pg.supplier || ""),
          numberValue(product.display_order) || 999999,
          numberValue(product.pick_order) || 999999,
          numberValue(product.units_per_carton) || 1,
          numberValue(product.hidden) ? 1 : 0,
          numberValue(product.customer_recommended) ? 1 : 0,
          String(product.updated_at || new Date().toISOString()),
        ],
      );
    }
    db.run("COMMIT");
    await writeCurrentDatabaseBuffer(Buffer.from(db.export()));
    return { ok: true, imported: unique.length };
  } catch (error) {
    try { db.run("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

async function mirrorCallProfilesToSqlite(rows, replaceCalls = false) {
  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    ensureServerCustomerPortalSchema(db);
    ensureServerColumn(db, "customer_call_profiles", "contact", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "phone2", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "city", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "company_id", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_accepted_at", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_version_accepted", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "customer_type", "TEXT DEFAULT 'existing'");
    ensureServerColumn(db, "customer_call_profiles", "days", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "source", "TEXT DEFAULT 'calls'");
    db.run("BEGIN TRANSACTION");
    if (replaceCalls) db.run("DELETE FROM customer_call_profiles WHERE COALESCE(source, 'calls') = 'calls'");
    for (const row of rows) {
      db.run(
        "INSERT INTO customer_call_profiles (customer_no, customer_name, contact, phone, phone2, city, address, company_id, terms_accepted_at, terms_version_accepted, customer_type, days, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(customer_no) DO UPDATE SET customer_name=excluded.customer_name, contact=excluded.contact, phone=excluded.phone, phone2=excluded.phone2, city=excluded.city, address=excluded.address, company_id=excluded.company_id, terms_accepted_at=COALESCE(NULLIF(excluded.terms_accepted_at,''),customer_call_profiles.terms_accepted_at), terms_version_accepted=COALESCE(NULLIF(excluded.terms_version_accepted,''),customer_call_profiles.terms_version_accepted), customer_type=excluded.customer_type, days=excluded.days, source=excluded.source, updated_at=excluded.updated_at",
        [
          String(row.customer_no || ""),
          String(row.customer_name || ""),
          String(row.contact || ""),
          String(row.phone || ""),
          String(row.phone2 || ""),
          String(row.city || ""),
          String(row.address || ""),
          String(row.company_id || ""),
          row.terms_accepted_at || "",
          row.terms_version_accepted || "",
          String(row.customer_type || "existing"),
          String(row.call_days || row.days || ""),
          String(row.source || "calls"),
          String(row.updated_at || new Date().toISOString()),
        ],
      );
    }
    db.run("COMMIT");
    await writeCurrentDatabaseBuffer(Buffer.from(db.export()));
    return { ok: true, imported: rows.length };
  } catch (error) {
    try { db.run("ROLLBACK"); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

async function handlePostgresProductsImport(payload, res) {
  if (!requirePostgres(res)) return;
  await assertProductsImportSchema();
  const products = Array.isArray(payload.products) ? payload.products : [];
  const now = new Date().toISOString();
  const rows = [...new Map(products
    .map((product) => {
      const sku = String(product.sku || "").trim();
      const category = String(product.category || "").trim();
      const standardCost = numberValue(product.standard_cost);
      return {
        sku,
        barcode: String(product.barcode || "").trim(),
        image_url: String(product.image_url || "").trim(),
        description: String(product.description || "").trim(),
        family_description: category,
        category,
        standard_cost: standardCost,
        purchase_price: standardCost,
        sale_price: numberValue(product.base_price) || numberValue(product.sale_price),
        promo_discount_percent: numberValue(product.promo_discount_percent),
        weight: numberValue(product.weight),
        supplier: String(product.supplier || "").trim(),
        display_order: numberValue(product.display_order) || 999999,
        pick_order: numberValue(product.pick_order) || 999999,
        units_per_carton: numberValue(product.units_per_carton) || 1,
        hidden: numberValue(product.hidden) ? 1 : 0,
        customer_recommended: numberValue(product.customer_recommended) ? 1 : 0,
        updated_at: now,
      };
    })
    .filter((row) => row.sku)
    .map((row) => [row.sku, row])).values()];

  if (rows.length) {
    const existingSettings = await existingPostgresProductSettings(rows.map((row) => row.sku));
    const existingImages = await existingPostgresProductImages(rows.map((row) => row.sku));
    rows.forEach((row) => {
      const saved = existingSettings.get(String(row.sku || "")) || {};
      row.image_url = row.image_url || existingImages.get(String(row.sku || "")) || "";
      row.sale_price = numberValue(saved.sale_price) > 0 ? numberValue(saved.sale_price) : row.sale_price;
      row.promo_discount_percent = numberValue(saved.promo_discount_percent) > 0 ? numberValue(saved.promo_discount_percent) : row.promo_discount_percent;
      row.hidden = numberValue(saved.hidden) ? 1 : row.hidden;
      row.customer_recommended = numberValue(saved.customer_recommended) ? 1 : row.customer_recommended;
    });
    await postgresRest("products?sku=not.is.null", {
      method: "DELETE",
      headers: { Prefer: "return=minimal" },
    });
    await upsertProductRowsWithColumnFallback(rows);
    await mirrorImportedProductsToSqlite(products, rows);
  }
  sendJson(res, 200, { ok: true, source: "postgres+sqlite", imported: rows.length });
}

async function upsertProductRowsWithColumnFallback(rows) {
  const optionalColumns = ["image_url", "promo_price", "promo_discount_percent", "customer_recommended", "hidden", "display_order"];
  let currentRows = rows;
  const removedColumns = new Set();
  for (let attempt = 0; attempt <= optionalColumns.length; attempt += 1) {
    try {
      for (let index = 0; index < currentRows.length; index += 500) {
        await postgresUpsert("products", currentRows.slice(index, index + 500), "sku");
      }
      return;
    } catch (error) {
      const message = error.message || "";
      if (!/schema cache|column|does not exist|PGRST/i.test(message)) throw error;
      const missingColumn = optionalColumns.find((column) =>
        !removedColumns.has(column) && new RegExp(`(^|[^a-z0-9_])${column}([^a-z0-9_]|$)`, "i").test(message)
      );
      if (!missingColumn) throw error;
      removedColumns.add(missingColumn);
      console.warn(`products import retrying without missing column: ${missingColumn}`);
      currentRows = currentRows.map((row) => {
        const next = { ...row };
        delete next[missingColumn];
        return next;
      });
    }
  }
}

async function existingPostgresProductImages(skus) {
  const images = new Map();
  for (let index = 0; index < skus.length; index += 150) {
    const chunkSkus = skus.slice(index, index + 150).map((sku) => String(sku || "").trim()).filter(Boolean);
    if (!chunkSkus.length) continue;
    const chunk = chunkSkus.map((sku) => `"${sku.replaceAll('"', '\\"')}"`).join(",");
    try {
      const rows = await postgresRows(`products?select=sku,image_url&sku=in.(${chunk})&limit=1000`);
      rows.forEach((row) => {
        const imageUrl = String(row.image_url || "").trim();
        if (imageUrl) images.set(String(row.sku), imageUrl);
      });
    } catch (error) {
      if (!/image_url|schema cache|column/i.test(error.message || "")) throw error;
    }
  }
  return images;
}

async function handlePostgresProductOrder(payload, res) {
  if (!requirePostgres(res)) return;
  const rows = Array.isArray(payload?.rows) ? payload.rows
    .map((row) => ({
      sku: String(row?.sku || "").trim(),
      display_order: numberValue(row?.display_order) || 999999,
      updated_at: String(row?.updated_at || new Date().toISOString()),
    }))
    .filter((row) => row.sku) : [];
  if (!rows.length) {
    sendJson(res, 400, { ok: false, error: "rows are required" });
    return;
  }
  const results = [];
  for (const row of rows) {
    try {
      await postgresPatch("products", `sku=eq.${encodeURIComponent(row.sku)}`, {
        display_order: row.display_order,
        updated_at: row.updated_at,
      });
      results.push({ sku: row.sku, ok: true });
    } catch (error) {
      results.push({ sku: row.sku, ok: false, error: error.message || "product order update failed" });
    }
  }
  sendJson(res, 200, { ok: results.every((item) => item.ok), updated: results.filter((item) => item.ok).length, results });
}

async function handlePostgresProductSettings(payload, res) {
  if (!requirePostgres(res)) return;
  const skus = Array.isArray(payload.skus) ? payload.skus.map((sku) => String(sku || "").trim()).filter(Boolean) : [];
  const values = payload.values && typeof payload.values === "object" ? payload.values : {};
  const allowed = new Set(["sale_price", "promo_discount_percent", "hidden", "customer_recommended", "updated_at"]);
  const input = {};
  Object.entries(values).forEach(([key, value]) => {
    if (!allowed.has(key)) return;
    if (key === "hidden" || key === "customer_recommended") {
      input[key] = value === true || value === 1 || value === "1" ? 1 : 0;
      return;
    }
    input[key] = value;
  });
  input.updated_at = input.updated_at || new Date().toISOString();
  if (!skus.length || !Object.keys(input).length) {
    sendJson(res, 400, { ok: false, error: "skus and values are required" });
    return;
  }

  const hasInput = (key) => Object.prototype.hasOwnProperty.call(input, key);
  const existing = await existingPostgresProductSettings(skus);
  const settingsRows = skus.map((sku) => {
    const saved = existing.get(String(sku)) || {};
    return {
      sku,
      sale_price: hasInput("sale_price") ? numberValue(input.sale_price) : numberValue(saved.sale_price),
      promo_discount_percent: hasInput("promo_discount_percent") ? numberValue(input.promo_discount_percent) : numberValue(saved.promo_discount_percent),
      hidden: hasInput("hidden") ? input.hidden : (numberValue(saved.hidden) ? 1 : 0),
      customer_recommended: hasInput("customer_recommended") ? input.customer_recommended : (numberValue(saved.customer_recommended) ? 1 : 0),
      updated_at: input.updated_at,
    };
  });

  try {
    for (let index = 0; index < settingsRows.length; index += 500) {
      await postgresUpsert("product_customer_settings", settingsRows.slice(index, index + 500), "sku");
    }
  } catch (error) {
    if (/product_customer_settings|schema cache|relation|does not exist|PGRST/i.test(error.message || "")) {
      sendJson(res, 400, {
        ok: false,
        error: "missing product_customer_settings table",
        message: "חסרה ב-Supabase טבלת product_customer_settings. יש להריץ את קטע ה-SQL המעודכן מתוך supabase/schema.sql ואז לשמור שוב את ההסתרות.",
      });
      return;
    }
    throw error;
  }

  const productPatch = { updated_at: input.updated_at };
  if (hasInput("sale_price")) productPatch.promo_price = numberValue(input.sale_price);
  ["promo_discount_percent", "hidden", "customer_recommended"].forEach((key) => {
    if (hasInput(key)) productPatch[key] = input[key];
  });
  const results = [];
  for (const sku of skus) {
    try {
      await postgresPatch("products", `sku=eq.${encodeURIComponent(sku)}`, productPatch);
      results.push({ sku, ok: true });
    } catch (error) {
      console.warn("product settings saved, products mirror skipped", sku, error.message || error);
      results.push({ sku, ok: true, settings: true, products: false });
    }
  }
  sendJson(res, 200, { ok: true, source: "postgres", updated: results.filter((item) => item.ok).length, results });
}

async function handlePostgresProductSettingsList(res) {
  if (!requirePostgres(res)) return;
  try {
    const rows = await postgresRows("product_customer_settings?select=sku,sale_price,promo_discount_percent,customer_recommended,hidden,updated_at&order=sku.asc&limit=10000");
    sendJson(res, 200, { ok: true, source: "postgres", rows });
  } catch (error) {
    if (/product_customer_settings|schema cache|relation|does not exist|PGRST/i.test(error.message || "")) {
      sendJson(res, 200, { ok: true, source: "postgres", rows: [], missingSchema: true });
      return;
    }
    throw error;
  }
}

async function existingPostgresProductSettings(skus) {
  const settings = new Map();
  const isMissingSettingsTable = (error) => /product_customer_settings|schema cache|relation|does not exist|PGRST/i.test(error.message || "");
  for (let index = 0; index < skus.length; index += 150) {
    const chunkSkus = skus.slice(index, index + 150).map((sku) => String(sku || "").trim()).filter(Boolean);
    const chunk = chunkSkus.map((sku) => `"${sku.replaceAll('"', '\\"')}"`).join(",");
    let missingSkus = chunkSkus;
    try {
      const rows = await postgresRows(`product_customer_settings?select=sku,sale_price,promo_discount_percent,customer_recommended,hidden&sku=in.(${chunk})&limit=1000`);
      rows.forEach((row) => settings.set(String(row.sku), row));
      missingSkus = chunkSkus.filter((sku) => !settings.has(String(sku)));
    } catch (error) {
      if (!isMissingSettingsTable(error)) throw error;
    }
    if (!missingSkus.length) continue;
    const fallbackChunk = missingSkus.map((sku) => `"${sku.replaceAll('"', '\\"')}"`).join(",");
    try {
      const rows = await postgresRows(`products?select=sku,customer_recommended,hidden&sku=in.(${fallbackChunk})&limit=1000`);
      rows.forEach((row) => {
        if (!settings.has(String(row.sku))) settings.set(String(row.sku), {
          sku: row.sku,
          sale_price: 0,
          promo_discount_percent: 0,
          customer_recommended: numberValue(row.customer_recommended) ? 1 : 0,
          hidden: numberValue(row.hidden) ? 1 : 0,
        });
      });
    } catch (error) {
      if (!/customer_recommended|hidden|schema cache|column/i.test(error.message || "")) throw error;
      missingSkus.forEach((sku) => {
        if (!settings.has(String(sku))) settings.set(String(sku), {
          sku,
          sale_price: 0,
          promo_discount_percent: 0,
          customer_recommended: 0,
          hidden: 0,
        });
      });
    }
  }
  return settings;
}

async function assertProductsImportSchema() {
  try {
    await postgresRows("products?select=sku,barcode&limit=1");
  } catch (error) {
    if (/barcode/i.test(error.message || "")) {
      error.status = 400;
      error.message = "בסופאבייס חסרה עמודת barcode בטבלת products. יש להריץ שוב את outputs/sales-analytics/supabase/schema.sql ואז לייבא מחדש את קובץ המוצרים.";
    }
    throw error;
  }
}

async function handlePostgresCalls(req, res) {
  if (!requirePostgres(res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const day = (url.searchParams.get("day") || "").trim();
  const callDate = (url.searchParams.get("call_date") || "").trim();
  if (!day || !callDate) {
    sendJson(res, 400, { ok: false, error: "day and call_date are required" });
    return;
  }

  const [profiles, calls] = await Promise.all([
    postgresCallProfilesForDay(day),
    postgresRows(`customer_calls?select=id,call_date,customer_no,customer_name,status,call_again_time,whatsapp_sent_at,manual_order_id,notes,updated_at&call_date=eq.${encodeURIComponent(callDate)}&limit=2000`),
  ]);
  const callByCustomer = new Map(calls.map((row) => [String(row.customer_no), row]));
  const priority = { pending: 1, call_again: 2, no_answer: 3, no_need: 4, ordered: 5 };
  const rows = profiles.map((profile) => {
    const call = callByCustomer.get(String(profile.customer_no)) || {};
    const status = call.status || "pending";
    return {
      customer_no: profile.customer_no,
      customer_name: profile.customer_name || call.customer_name || "",
      contact: "",
      phone: profile.phone || "",
      phone2: "",
      city: "",
      address: profile.address || "",
      days: profile.call_days || "",
      status,
      call_again_time: call.call_again_time || "",
      whatsapp_sent_at: call.whatsapp_sent_at || "",
      manual_order_id: call.manual_order_id || null,
      notes: call.notes || "",
      updated_at: call.updated_at || "",
    };
  }).sort((a, b) => {
    const statusCompare = (priority[a.status] || 6) - (priority[b.status] || 6);
    if (statusCompare) return statusCompare;
    return String(a.customer_name || "").localeCompare(String(b.customer_name || ""), "he");
  });
  sendJson(res, 200, { ok: true, source: "postgres", rows });
}

async function handlePostgresCallStatus(payload, res) {
  if (!requirePostgres(res)) return;
  const now = new Date().toISOString();
  const row = {
    call_date: String(payload.call_date || ""),
    customer_no: String(payload.customer_no || ""),
    customer_name: String(payload.customer_name || ""),
    status: String(payload.status || "pending"),
    call_again_time: payload.call_again_time || null,
    whatsapp_sent_at: payload.whatsapp_sent_at || null,
    manual_order_id: payload.manual_order_id || null,
    notes: payload.notes || "",
    updated_at: now,
  };
  if (!row.call_date || !row.customer_no) {
    sendJson(res, 400, { ok: false, error: "call_date and customer_no are required" });
    return;
  }
  const response = await postgresRest("customer_calls?on_conflict=call_date,customer_no", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify(row),
  });
  const rows = await response.json();
  sendJson(res, 200, { ok: true, source: "postgres", row: rows[0] || row });
}

async function handlePostgresCallsReset(payload, res) {
  if (!requirePostgres(res)) return;
  const dates = [...new Set((Array.isArray(payload.call_dates) ? payload.call_dates : [])
    .map((date) => String(date || "").trim())
    .filter(Boolean))];
  if (!dates.length) {
    sendJson(res, 400, { ok: false, error: "call_dates are required" });
    return;
  }

  for (const date of dates) {
    await postgresRest(`customer_calls?call_date=eq.${encodeURIComponent(date)}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" },
    });
  }

  sendJson(res, 200, { ok: true, source: "postgres", reset_dates: dates });
}


async function handlePostgresCallProfile(payload, res) {
  if (!requirePostgres(res)) return;
  const customerNo = String(payload.customer_no || "").trim();
  const customerName = String(payload.customer_name || "").trim() || customerNo;
  if (!customerNo) {
    sendJson(res, 400, { ok: false, error: "customer_no is required" });
    return;
  }
  const now = new Date().toISOString();
  const row = {
    customer_no: customerNo,
    customer_name: customerName,
    contact: String(payload.contact || ""),
    phone: String(payload.phone || ""),
    phone2: String(payload.phone2 || ""),
    city: String(payload.city || ""),
    address: String(payload.address || ""),
    company_id: String(payload.company_id || ""),
    terms_accepted_at: payload.terms_accepted_at || null,
    terms_version_accepted: payload.terms_version_accepted || null,
    customer_type: String(payload.customer_type || "existing"),
    call_days: String(payload.call_days || payload.days || ""),
    source: String(payload.source || "customer_portal"),
    updated_at: now,
  };
  await postgresUpsertWithColumnFallback("customer_call_profiles", [row], "customer_no", [
    "contact","phone","phone2","city","address","company_id","terms_accepted_at","terms_version_accepted","customer_type","call_days","source","updated_at"
  ]);
  await mirrorCallProfilesToSqlite([row], false);
  sendJson(res, 200, { ok: true, source: "postgres+sqlite", customer: row });
}

async function handlePostgresCallProfilesImport(payload, res) {
  if (!requirePostgres(res)) return;
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  const now = new Date().toISOString();
  const rows = profiles
    .map((profile) => {
      const customerNo = String(profile.customer_no || "").trim();
      const customerName = String(profile.customer_name || "").trim() || customerNo;
      const phone = String(profile.phone || profile.phone2 || "").trim();
      const addressParts = [
        String(profile.address || "").trim(),
        String(profile.city || "").trim(),
      ].filter(Boolean);
      return {
        customer_no: customerNo,
        customer_name: customerName,
        contact: String(profile.contact || "").trim(),
        phone,
        phone2: String(profile.phone2 || "").trim(),
        city: String(profile.city || "").trim(),
        address: [...new Set(addressParts)].join(", "),
        company_id: String(profile.company_id || "").trim(),
        terms_accepted_at: profile.terms_accepted_at || null,
        terms_version_accepted: profile.terms_version_accepted || null,
        customer_type: String(profile.customer_type || "existing").trim() || "existing",
        call_days: String(profile.call_days || profile.days || "").trim(),
        source: "calls",
        updated_at: now,
      };
    })
    .filter((row) => row.customer_no && row.customer_name);

  if (rows.length) {
    const customerNos = rows.map((row) => row.customer_no).filter(Boolean);
    const existingByCustomer = new Map();
    for (let index = 0; index < customerNos.length; index += 150) {
      const chunk = customerNos.slice(index, index + 150).map((customerNo) => `"${String(customerNo).replaceAll('"', '\\"')}"`).join(",");
      try {
        const existingRows = await postgresRows(`customer_call_profiles?select=customer_no,terms_accepted_at,terms_version_accepted,customer_type&customer_no=in.(${chunk})&limit=1000`);
        existingRows.forEach((row) => existingByCustomer.set(String(row.customer_no), row));
      } catch (error) {
        if (!/terms_accepted_at|terms_version_accepted|customer_type|schema cache|column/i.test(error.message || "")) throw error;
      }
    }
    rows.forEach((row) => {
      const existing = existingByCustomer.get(String(row.customer_no)) || {};
      if (!row.terms_accepted_at && existing.terms_accepted_at) row.terms_accepted_at = existing.terms_accepted_at;
      if (!row.terms_version_accepted && existing.terms_version_accepted) row.terms_version_accepted = existing.terms_version_accepted;
      if ((row.customer_type === "existing" || !row.customer_type) && existing.customer_type) row.customer_type = existing.customer_type;
    });
    for (let index = 0; index < customerNos.length; index += 150) {
      const chunk = customerNos.slice(index, index + 150).map((customerNo) => `"${String(customerNo).replaceAll('"', '\\"')}"`).join(",");
      await postgresRest(`customer_call_profiles?customer_no=in.(${chunk})`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
    }
    try {
      await postgresRest("customer_call_profiles?source=eq.calls", {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
    } catch (error) {
      if (!/source|schema cache|column/i.test(error.message || "")) throw error;
    }
    await postgresUpsertWithColumnFallback("customer_call_profiles", rows, "customer_no", [
      "contact",
      "phone",
      "phone2",
      "city",
      "address",
      "company_id",
      "terms_accepted_at",
      "terms_version_accepted",
      "customer_type",
      "call_days",
      "source",
      "updated_at",
    ]);
    await mirrorCallProfilesToSqlite(rows, true);
  }
  sendJson(res, 200, { ok: true, source: "postgres+sqlite", imported: rows.length });
}

async function handlePostgresOrderHistory(req, res) {
  if (!requirePostgres(res)) return;
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const query = (url.searchParams.get("q") || "").trim().toLowerCase();
  const allOrders = await postgresRows("customer_orders?select=id,order_date,customer_no,customer_name,status,notes,estimated_total,estimated_profit,picked_by,picked_at,invoice_printed,shipped_at,process_hidden,client_order_key,updated_at&order=id.desc&limit=5000");
  const activeStatuses = new Set(["מוכן לאיסוף", "picked", "מוכן למשלוח"]);
  const relevantStatuses = new Set([...activeStatuses, "נשלחה"]);
  const activeOrderIds = allOrders
    .filter((row) => activeStatuses.has(String(row.status || "")))
    .filter((row) => !numberValue(row.process_hidden))
    .map((row) => Number(row.id))
    .filter(Boolean);
  const orders = allOrders
    .filter((row) => relevantStatuses.has(String(row.status || "")))
    .filter((row) => !query
      || String(row.customer_name || "").toLowerCase().includes(query)
      || String(row.customer_no || "").toLowerCase().includes(query)
      || String(row.id || "").includes(query))
    .slice(0, 1000);
  const orderIds = orders.map((row) => Number(row.id)).filter(Boolean);
  const items = orderIds.length
    ? await postgresRows(`customer_order_items?select=id,order_id,sku,product_desc,quantity,picked_quantity,note,item_status,substitute_product_id,action_sequence,entry_sequence,is_carton,units_per_carton,shortage_dismissed,estimated_price,estimated_profit&order_id=in.(${orderIds.join(",")})&order=order_id.desc,id.asc&limit=10000`)
    : [];
  sendJson(res, 200, {
    ok: true,
    source: "postgres",
    counts: { all: allOrders.length, visible: orders.length, active: activeOrderIds.length },
    activeOrderIds,
    orders,
    items,
  });
}

async function handlePostgresOrderPatch(payload, res) {
  const orderId = Number(payload.order_id || payload.id || 0);
  if (!orderId) {
    sendJson(res, 400, { ok: false, error: "order_id is required" });
    return;
  }
  const allowed = new Set(["status", "invoice_printed", "shipped_at", "process_hidden", "picked_by", "picked_at", "updated_at"]);
  const row = {};
  Object.entries(payload.values || {}).forEach(([key, value]) => {
    if (!allowed.has(key)) return;
    if (key === "invoice_printed" || key === "process_hidden") {
      row[key] = value === true || value === 1 || value === "1" ? 1 : 0;
      return;
    }
    row[key] = value;
  });
  row.updated_at = row.updated_at || new Date().toISOString();
  let postgresResult = { ok: true, skipped: true };
  if (usePostgresPreview) {
    try {
      await postgresPatchWithColumnFallback("customer_orders", `id=eq.${encodeURIComponent(orderId)}`, row, [
        "invoice_printed",
        "shipped_at",
        "process_hidden",
        "picked_by",
        "picked_at",
        "updated_at",
      ]);
      postgresResult = { ok: true, skipped: false };
    } catch (error) {
      if (!/customer_orders|schema cache|relation|does not exist|PGRST/i.test(error.message || "")) throw error;
      console.warn("postgres order patch skipped; customer_orders table is unavailable", error.message || error);
      postgresResult = {
        ok: false,
        skipped: true,
        missingSchema: true,
        error: error.message || "customer_orders table is unavailable",
      };
    }
  }
  if (usePostgresPreview) {
    if (postgresResult.ok === false) {
      sendJson(res, 500, { ok: false, source: "postgres", postgres: postgresResult, error: postgresResult.error || "postgres order patch failed" });
      return;
    }
    sendJson(res, 200, { ok: true, source: "postgres", postgres: postgresResult });
    return;
  }
  const sqliteResult = await patchSqliteOrder(orderId, row);
  sendJson(res, 200, { ok: true, source: "sqlite", sqlite: sqliteResult, postgres: postgresResult });
}

async function handleOrdersBatchPatch(payload, res) {
  const orderIds = [...new Set((Array.isArray(payload.order_ids) ? payload.order_ids : []).map(numberValue).filter(Boolean))];
  if (!orderIds.length) {
    sendJson(res, 400, { ok: false, error: "order_ids are required" });
    return;
  }
  const allowed = new Set(["status", "invoice_printed", "shipped_at", "process_hidden", "picked_by", "picked_at", "updated_at"]);
  const row = {};
  Object.entries(payload.values || {}).forEach(([key, value]) => {
    if (!allowed.has(key)) return;
    if (key === "invoice_printed" || key === "process_hidden") {
      row[key] = value === true || value === 1 || value === "1" ? 1 : 0;
      return;
    }
    row[key] = value;
  });
  row.updated_at = row.updated_at || new Date().toISOString();
  const keys = Object.keys(row);
  if (!keys.length) {
    sendJson(res, 400, { ok: false, error: "no allowed values supplied" });
    return;
  }

  if (usePostgresPreview) {
    const postgresResult = await mirrorOrderBatchPatchToPostgres(orderIds, row);
    if (postgresResult.ok === false) {
      sendJson(res, 500, { ok: false, updated: 0, source: "postgres", postgres: postgresResult, error: postgresResult.error || "postgres order batch patch failed" });
      return;
    }
    sendJson(res, 200, { ok: true, updated: orderIds.length, source: "postgres", postgres: postgresResult });
    return;
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    ensureServerColumn(db, "customer_orders", "invoice_printed", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "customer_orders", "shipped_at", "TEXT");
    ensureServerColumn(db, "customer_orders", "process_hidden", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "customer_orders", "picked_by", "TEXT");
    ensureServerColumn(db, "customer_orders", "picked_at", "TEXT");
    ensureServerColumn(db, "customer_orders", "updated_at", "TEXT");
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    db.run("BEGIN TRANSACTION");
    orderIds.forEach((orderId) => {
      db.run(`UPDATE customer_orders SET ${assignments} WHERE id = ?`, [...keys.map((key) => row[key]), orderId]);
    });
    db.run("COMMIT");
    await writeCurrentDatabaseBuffer(Buffer.from(db.export()));
  } catch (error) {
    try {
      db.run("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
  sendJson(res, 200, { ok: true, updated: orderIds.length, source: "sqlite", postgres: { ok: true, skipped: true } });
}

async function patchSqliteOrder(orderId, values) {
  const keys = Object.keys(values || {});
  if (!keys.length) return { ok: true, skipped: true };
  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    ensureServerColumn(db, "customer_orders", "invoice_printed", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "customer_orders", "shipped_at", "TEXT");
    ensureServerColumn(db, "customer_orders", "process_hidden", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "customer_orders", "picked_by", "TEXT");
    ensureServerColumn(db, "customer_orders", "picked_at", "TEXT");
    ensureServerColumn(db, "customer_orders", "updated_at", "TEXT");
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    db.run(`UPDATE customer_orders SET ${assignments} WHERE id = ?`, [...keys.map((key) => values[key]), orderId]);
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
    return { ok: true, updated: db.getRowsModified ? db.getRowsModified() : 1 };
  } finally {
    db.close();
  }
}

function uniqueValues(values) {
  return [...new Set(values.map((value) => String(value || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "he"));
}

async function readDatabaseFromSupabase() {
  if (incrementalStore) {
    const current = await incrementalStore.read();
    if (current) {
      updateDatabaseBufferCache(current);
      return rememberDatabaseSnapshot(current);
    }
  }
  const now = Date.now();
  if (databaseBufferCache && now - databaseBufferCacheLoadedAt < dbCacheTtlMs) {
    return rememberDatabaseSnapshot(databaseBufferCache);
  }
  const buffer = await readLegacyDatabaseFromSupabase();
  updateDatabaseBufferCache(buffer);
  return rememberDatabaseSnapshot(buffer);
}

function rememberDatabaseSnapshot(buffer) {
  const context = databaseRequestContext.getStore();
  if (context) context.snapshot = buffer;
  return buffer;
}

function bindDatabaseContext(callback) {
  const context = databaseRequestContext.getStore() || {};
  return (...args) => databaseRequestContext.run(context, () => callback(...args));
}

async function readLegacyDatabaseFromSupabase() {
  const response = await fetch(supabaseObjectUrl(), {
    headers: supabaseHeaders(),
  });

  if (!response.ok) {
    const error = new Error(`supabase read failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  return buffer;
}

async function writeDatabaseToSupabase(body) {
  const safeBody = await applyProductCustomerSettingsToSqliteBuffer(body);
  if (incrementalStore) {
    const current = await incrementalStore.read();
    if (incrementalStore.mode === "paused") {
      const error = new Error("Database storage maintenance; retry shortly");
      error.status = 503;
      throw error;
    }
    if (current) {
      const before = databaseRequestContext.getStore()?.snapshot;
      await incrementalStore.write(safeBody, before);
      updateDatabaseBufferCache(safeBody);
      rememberDatabaseSnapshot(safeBody);
      return;
    }
  }
  const response = await fetch(supabaseObjectUrl(), {
    method: "POST",
    headers: supabaseHeaders({
      "Content-Type": "application/octet-stream",
      "x-upsert": "true",
    }),
    body: safeBody,
  });

  if (!response.ok) {
    throw new Error(`supabase write failed: ${response.status} ${await response.text()}`);
  }
  updateDatabaseBufferCache(safeBody);
}

async function applyProductCustomerSettingsToSqliteBuffer(body) {
  if (!usePostgresPreview) return body;
  let settingsRows = [];
  try {
    settingsRows = await postgresRows("product_customer_settings?select=sku,sale_price,promo_discount_percent,customer_recommended,hidden&limit=10000");
  } catch (error) {
    if (/product_customer_settings|schema cache|relation|does not exist|PGRST/i.test(error.message || "")) return body;
    console.warn("product settings overlay skipped", error.message || error);
    return body;
  }
  const effectiveRows = settingsRows.filter((row) =>
    String(row.sku || "").trim()
    && (
      numberValue(row.hidden)
      || numberValue(row.customer_recommended)
      || numberValue(row.sale_price) > 0
      || numberValue(row.promo_discount_percent) > 0
    )
  );
  if (!effectiveRows.length) return body;

  const SQL = await initServerSql();
  const db = new SQL.Database(new Uint8Array(body));
  try {
    ensureServerColumn(db, "products", "sale_price", "REAL DEFAULT 0");
    ensureServerColumn(db, "products", "promo_discount_percent", "REAL DEFAULT 0");
    ensureServerColumn(db, "products", "hidden", "INTEGER NOT NULL DEFAULT 0");
    ensureServerColumn(db, "products", "customer_recommended", "INTEGER NOT NULL DEFAULT 0");
    db.run(`
      CREATE TABLE IF NOT EXISTS product_customer_settings (
        sku TEXT PRIMARY KEY,
        sale_price REAL DEFAULT 0,
        promo_discount_percent REAL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        customer_recommended INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `);
    db.run("BEGIN TRANSACTION");
    effectiveRows.forEach((row) => {
      const sku = String(row.sku || "").trim();
      const salePrice = numberValue(row.sale_price);
      const promoDiscount = numberValue(row.promo_discount_percent);
      const hidden = numberValue(row.hidden) ? 1 : 0;
      const recommended = numberValue(row.customer_recommended) ? 1 : 0;
      const now = new Date().toISOString();
      db.run(`
        INSERT INTO product_customer_settings
        (sku, sale_price, promo_discount_percent, hidden, customer_recommended, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(sku) DO UPDATE SET
          sale_price = excluded.sale_price,
          promo_discount_percent = excluded.promo_discount_percent,
          hidden = excluded.hidden,
          customer_recommended = excluded.customer_recommended,
          updated_at = excluded.updated_at
      `, [sku, salePrice, promoDiscount, hidden, recommended, now]);
      db.run(`
        UPDATE products SET
          sale_price = ?,
          promo_discount_percent = ?,
          hidden = ?,
          customer_recommended = ?
        WHERE sku = ?
      `, [salePrice, promoDiscount, hidden, recommended, sku]);
    });
    db.run("COMMIT");
    return Buffer.from(db.export());
  } catch (error) {
    try {
      db.run("ROLLBACK");
    } catch {}
    console.warn("product settings overlay failed", error.message || error);
    return body;
  } finally {
    db.close();
  }
}

function updateDatabaseBufferCache(body) {
  // All callers treat database snapshots as immutable and copy into sql.js.
  databaseBufferCache = body;
  databaseBufferCacheLoadedAt = Date.now();
}

function initServerSql() {
  if (!SQLRuntimePromise) {
    const initSqlJs = require("sql.js");
    SQLRuntimePromise = initSqlJs({
      locateFile: (file) => path.join(root, "node_modules", "sql.js", "dist", file),
    });
  }
  return SQLRuntimePromise;
}

async function readCurrentDatabaseBuffer() {
  if (useSupabase) return readDatabaseFromSupabase();
  if (databaseBufferCache && Date.now() - databaseBufferCacheLoadedAt < dbCacheTtlMs) {
    return Buffer.from(databaseBufferCache);
  }
  const buffer = await fs.promises.readFile(dbPath);
  updateDatabaseBufferCache(buffer);
  return Buffer.from(buffer);
}

async function writeCurrentDatabaseBuffer(body) {
  if (useSupabase) return writeDatabaseToSupabase(body);
  await fs.promises.writeFile(`${dbPath}.tmp`, body);
  await fs.promises.rename(`${dbPath}.tmp`, dbPath);
  updateDatabaseBufferCache(body);
}

function enqueueDbMutation(task) {
  const run = dbMutationQueue.then(task, task);
  dbMutationQueue = run.catch(() => {});
  return run;
}

async function handleDatabaseGet(req, res) {
  try {
    const data = await readCurrentDatabaseBuffer();
    const version = databaseVersion(data);
    const clientVersion = String(req.headers["if-none-match"] || "").replace(/^"|"$/g, "").trim();
    if (clientVersion && clientVersion === version) {
      send(res, 304, "", {
        "Cache-Control": "no-store",
        ETag: `"${version}"`,
        "X-Database-Version": version,
      });
      return;
    }
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
    const body = acceptsGzip ? await gzip(data, { level: 1 }) : data;
    send(res, 200, body, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      ETag: `"${version}"`,
      "X-Database-Version": version,
      ...(acceptsGzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    });
  } catch (error) {
    send(res, error.status === 404 ? 404 : 500, error.status === 404 ? "" : "database read failed");
  }
}

async function handleDatabaseMeta(req, res) {
  try {
    const data = await readCurrentDatabaseBuffer();
    const version = databaseVersion(data);
    sendJson(res, 200, {
      ok: true,
      version,
      bytes: data.length,
      size: formatBytes(data.length),
      cache: {
        loaded: Boolean(databaseBufferCache),
        ageSeconds: databaseBufferCacheLoadedAt ? Math.round((Date.now() - databaseBufferCacheLoadedAt) / 1000) : null,
        ttlSeconds: Math.round(dbCacheTtlMs / 1000),
      },
    });
  } catch (error) {
    sendJson(res, error.status === 404 ? 404 : 500, { ok: false, error: error.status === 404 ? "database not found" : "database metadata failed" });
  }
}

function writeDatabaseToDisk(body, callback) {
  const tempPath = `${dbPath}.tmp`;
  fs.writeFile(tempPath, body, (writeError) => {
    if (writeError) {
      callback(writeError);
      return;
    }
    fs.rename(tempPath, dbPath, callback);
  });
}

function handleDatabasePost(req, res) {
  const chunks = [];
  let size = 0;

  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxDbBytes) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on("end", bindDatabaseContext(() => {
    const body = Buffer.concat(chunks);
    if (!body.subarray(0, 16).toString("utf8").startsWith("SQLite format 3")) {
      send(res, 400, "invalid sqlite database");
      return;
    }

    if (useSupabase) {
      enqueueDbMutation(async () => {
        const current = await readCurrentDatabaseBuffer();
        const currentVersion = databaseVersion(current);
        const expectedVersion = requestDatabaseVersion(req);
        if (!expectedVersion || expectedVersion !== currentVersion) {
          const error = new Error("database version conflict; refresh before saving");
          error.status = 409;
          error.currentVersion = currentVersion;
          throw error;
        }
        await writeDatabaseToSupabase(body);
        return databaseVersion(body);
      })
        .then((newVersion) => send(res, 204, "", { "X-Database-Version": newVersion }))
        .catch((error) => {
          console.error(error);
          send(res, error.status || 500, error.message || "save failed", error.currentVersion ? { "X-Database-Version": error.currentVersion } : {});
        });
      return;
    }

    enqueueDbMutation(async () => {
      const current = await readCurrentDatabaseBuffer();
      const currentVersion = databaseVersion(current);
      const expectedVersion = requestDatabaseVersion(req);
      if (!expectedVersion || expectedVersion !== currentVersion) {
        const error = new Error("database version conflict; refresh before saving");
        error.status = 409;
        error.currentVersion = currentVersion;
        throw error;
      }
      await writeCurrentDatabaseBuffer(body);
      return databaseVersion(body);
    })
      .then((newVersion) => send(res, 204, "", { "X-Database-Version": newVersion }))
      .catch((error) => {
        console.error(error);
        send(res, error.status || 500, error.message || "save failed", error.currentVersion ? { "X-Database-Version": error.currentVersion } : {});
      });
  }));

  req.on("error", () => send(res, 500, "request failed"));
}

function handleJsonPost(req, res, callback) {
  const chunks = [];
  let size = 0;

  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 10 * 1024 * 1024) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on("end", bindDatabaseContext(() => {
    let payload;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid json" });
      return;
    }
    callback(payload).catch((error) => {
      console.error(error);
      sendJson(res, error.status || 500, { ok: false, error: error.message || "save failed" });
    });
  }));

  req.on("error", () => sendJson(res, 500, { ok: false, error: "request failed" }));
}

async function handlePickingChanges(payload, res) {
  const changes = Array.isArray(payload.changes) ? payload.changes : [];
  if (!changes.length) {
    sendJson(res, 200, { ok: true, applied: 0 });
    return;
  }

  let postgresResult = { ok: true, skipped: true };
  if (usePostgresPreview) {
    postgresResult = await mirrorPickingChangesToPostgres(changes);
    if (postgresResult.ok === false) {
      sendJson(res, 500, {
        ok: false,
        error: postgresResult.error || "postgres picking save failed",
        postgres: postgresResult,
        storage: "postgres",
      });
      return;
    }
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  const now = new Date().toISOString();

  try {
    db.run("BEGIN TRANSACTION");
    changes.forEach((change) => {
      const type = String(change.type || "");
      if (type === "itemQuantity") {
        db.run("UPDATE customer_order_items SET picked_quantity = ? WHERE id = ?", [numberValue(change.pickedQuantity), numberValue(change.itemId)]);
      }
      if (type === "itemSubstitute") {
        db.run("UPDATE customer_order_items SET substitute_product_id = ?, picked_quantity = ? WHERE id = ?", [
          String(change.substituteProductId || ""),
          numberValue(change.pickedQuantity),
          numberValue(change.itemId),
        ]);
      }
      if (type === "itemAdd") {
        const item = change.item || {};
        db.run(`
          INSERT OR REPLACE INTO customer_order_items (id, order_id, sku, product_desc, quantity, picked_quantity, note, item_status, substitute_product_id, action_sequence, entry_sequence, is_carton, units_per_carton, shortage_dismissed, estimated_price, estimated_profit)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          numberValue(item.id),
          numberValue(item.order_id),
          String(item.sku || ""),
          String(item.product_desc || ""),
          numberValue(item.quantity),
          numberValue(item.picked_quantity),
          String(item.note || ""),
          String(item.item_status || "pending"),
          item.substitute_product_id || null,
          item.action_sequence === null || item.action_sequence === undefined ? null : numberValue(item.action_sequence),
          item.entry_sequence === null || item.entry_sequence === undefined ? null : numberValue(item.entry_sequence),
          numberValue(item.is_carton) ? 1 : 0,
          numberValue(item.units_per_carton) || 1,
          numberValue(item.shortage_dismissed) ? 1 : 0,
          numberValue(item.estimated_price),
          numberValue(item.estimated_profit),
        ]);
      }
      if (type === "itemStatus") {
        db.run(`
          UPDATE customer_order_items
          SET item_status = ?, picked_quantity = ?, action_sequence = ?
          WHERE id = ?
        `, [String(change.itemStatus || "pending"), numberValue(change.pickedQuantity), numberValue(change.actionSequence), numberValue(change.itemId)]);
      }
      if (type === "itemPending") {
        db.run(`
          UPDATE customer_order_items
          SET item_status = 'pending', picked_quantity = ?, action_sequence = NULL, shortage_dismissed = 0
          WHERE id = ?
        `, [numberValue(change.pickedQuantity), numberValue(change.itemId)]);
      }
      if (type === "itemShortageDismissed") {
        db.run("UPDATE customer_order_items SET shortage_dismissed = ? WHERE id = ?", [
          change.shortageDismissed === false ? 0 : 1,
          numberValue(change.itemId),
        ]);
      }
      if (type === "productUnits") {
        db.run("UPDATE customer_order_items SET units_per_carton = ? WHERE id = ?", [numberValue(change.unitsPerCarton) || 1, numberValue(change.itemId)]);
        if (change.sku) {
          db.run("UPDATE products SET units_per_carton = ?, updated_at = ? WHERE sku = ?", [numberValue(change.unitsPerCarton) || 1, now, String(change.sku)]);
        }
      }
      if (type === "completeOrder") {
        db.run("UPDATE customer_orders SET status = 'picked', picked_by = ?, picked_at = ?, updated_at = ? WHERE id = ?", [
          String(change.pickedBy || "מלקט"),
          String(change.pickedAt || now),
          String(change.updatedAt || now),
          numberValue(change.orderId),
        ]);
      }
    });
    db.run("COMMIT");
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
    if (!usePostgresPreview) postgresResult = await mirrorPickingChangesToPostgres(changes);
    sendJson(res, 200, {
      ok: true,
      applied: changes.length,
      postgres: postgresResult,
      storage: usePostgresPreview ? "postgres+sqlite" : "sqlite",
    });
  } catch (error) {
    try {
      db.run("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

function ensureServerColumn(db, table, column, definition) {
  const result = db.exec(`PRAGMA table_info(${table})`);
  const columns = result[0]?.values?.map((row) => row[1]) || [];
  if (!columns.includes(column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function ensureServerCustomerPortalSchema(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS customer_call_profiles (
      customer_no TEXT PRIMARY KEY,
      customer_name TEXT,
      contact TEXT,
      phone TEXT,
      phone2 TEXT,
      city TEXT,
      address TEXT,
      company_id TEXT,
      terms_accepted_at TEXT,
      terms_version_accepted TEXT,
      customer_type TEXT DEFAULT 'existing',
      days TEXT,
      source TEXT DEFAULT 'calls',
      updated_at TEXT
    );
  `);
}

function sqliteRows(db, sql, params = []) {
  const result = db.exec(sql, params);
  if (!result.length) return [];
  const columns = result[0].columns;
  return result[0].values.map((values) => Object.fromEntries(columns.map((column, index) => [column, values[index]])));
}

async function postgresUpsert(table, rows, conflictKey) {
  if (!usePostgresPreview || !rows.length) return { ok: true, skipped: true };
  const conflict = conflictKey ? conflictKey.split(",").map((key) => encodeURIComponent(key.trim())).join(",") : "";
  await postgresRest(`${table}${conflict ? `?on_conflict=${conflict}` : ""}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  return { ok: true, rows: rows.length };
}

async function postgresPatch(table, filter, row) {
  if (!usePostgresPreview) return { ok: true, skipped: true };
  await postgresRest(`${table}?${filter}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(row),
  });
  return { ok: true };
}

function missingPostgresColumn(error) {
  const message = String(error?.message || "");
  return message.match(/Could not find the '([^']+)' column/i)?.[1]
    || message.match(/column [^.]+\."?([^"\s]+)"? does not exist/i)?.[1]
    || "";
}

function omitColumns(row, columns) {
  const omitted = new Set(columns);
  return Object.fromEntries(Object.entries(row).filter(([key]) => !omitted.has(key)));
}

async function postgresUpsertWithColumnFallback(table, rows, conflictKey, optionalColumns = []) {
  const omitted = new Set();
  for (let attempt = 0; attempt <= optionalColumns.length; attempt += 1) {
    const safeRows = omitted.size ? rows.map((row) => omitColumns(row, omitted)) : rows;
    try {
      return await postgresUpsert(table, safeRows, conflictKey);
    } catch (error) {
      const missing = missingPostgresColumn(error);
      if (!missing || !optionalColumns.includes(missing) || omitted.has(missing)) throw error;
      omitted.add(missing);
      console.warn(`postgres upsert ${table} retrying without missing column ${missing}`);
    }
  }
  throw new Error(`postgres upsert ${table} failed after column fallback`);
}

async function postgresPatchWithColumnFallback(table, filter, row, optionalColumns = []) {
  const omitted = new Set();
  for (let attempt = 0; attempt <= optionalColumns.length; attempt += 1) {
    const safeRow = omitted.size ? omitColumns(row, omitted) : row;
    if (!Object.keys(safeRow).length) return { ok: true, skipped: true, omitted: [...omitted] };
    try {
      return await postgresPatch(table, filter, safeRow);
    } catch (error) {
      const missing = missingPostgresColumn(error);
      if (!missing || !optionalColumns.includes(missing) || omitted.has(missing)) throw error;
      omitted.add(missing);
      console.warn(`postgres patch ${table} retrying without missing column ${missing}`);
    }
  }
  throw new Error(`postgres patch ${table} failed after column fallback`);
}

async function postgresCallProfilesForDay(day) {
  const columns = new Set(["customer_no", "customer_name", "phone", "address", "call_days", "source"]);
  const optionalColumns = [...columns].filter((column) => column !== "customer_no" && column !== "customer_name");
  const encodedDay = encodeURIComponent(day);
  for (let attempt = 0; attempt <= optionalColumns.length; attempt += 1) {
    const select = [...columns].join(",");
    const filters = [];
    if (columns.has("source")) filters.push("source=eq.calls");
    if (columns.has("call_days")) filters.push(`call_days=ilike.*${encodedDay}*`);
    const path = `customer_call_profiles?select=${select}${filters.length ? `&${filters.join("&")}` : ""}&order=customer_name.asc&limit=1000`;
    try {
      const rows = await postgresRows(path);
      return rows.filter((row) => {
        const matchesSource = !columns.has("source") || !row.source || String(row.source) === "calls";
        const matchesDay = !columns.has("call_days") || !row.call_days || String(row.call_days).includes(day);
        return matchesSource && matchesDay;
      });
    } catch (error) {
      const missing = missingPostgresColumn(error);
      if (!missing || !columns.has(missing) || missing === "customer_no" || missing === "customer_name") throw error;
      columns.delete(missing);
      console.warn(`postgres call profiles retrying without missing column ${missing}`);
    }
  }
  throw new Error("postgres call profiles failed after column fallback");
}

function normalizePostgresOrder(row) {
  return {
    id: numberValue(row.id),
    order_date: row.order_date || null,
    customer_no: String(row.customer_no || ""),
    customer_name: String(row.customer_name || ""),
    status: String(row.status || ""),
    notes: row.notes || "",
    estimated_total: numberValue(row.estimated_total),
    estimated_profit: numberValue(row.estimated_profit),
    picked_by: row.picked_by || null,
    picked_at: row.picked_at || null,
    invoice_printed: numberValue(row.invoice_printed) ? 1 : 0,
    shipped_at: row.shipped_at || null,
    process_hidden: numberValue(row.process_hidden) ? 1 : 0,
    client_order_key: row.client_order_key || null,
    updated_at: row.updated_at || new Date().toISOString(),
  };
}

function normalizePostgresOrderItem(row) {
  return {
    id: numberValue(row.id),
    order_id: numberValue(row.order_id),
    sku: String(row.sku || ""),
    product_desc: String(row.product_desc || ""),
    quantity: numberValue(row.quantity),
    picked_quantity: numberValue(row.picked_quantity),
    note: row.note || "",
    item_status: row.item_status || "pending",
    substitute_product_id: row.substitute_product_id || null,
    action_sequence: row.action_sequence === null || row.action_sequence === undefined ? null : numberValue(row.action_sequence),
    entry_sequence: numberValue(row.entry_sequence),
    is_carton: numberValue(row.is_carton) ? 1 : 0,
    units_per_carton: numberValue(row.units_per_carton) || 1,
    shortage_dismissed: numberValue(row.shortage_dismissed) ? 1 : 0,
    estimated_price: numberValue(row.estimated_price),
    estimated_profit: numberValue(row.estimated_profit),
  };
}

async function mirrorOrderToPostgres(orderRow, itemRows, callRows = []) {
  if (!usePostgresPreview || !orderRow?.id) return { ok: true, skipped: true };
  const normalizedCallRows = Array.isArray(callRows) ? callRows.filter(Boolean) : (callRows ? [callRows] : []);
  try {
    await postgresUpsert("customer_orders", [normalizePostgresOrder(orderRow)], "id");
    await postgresUpsert("customer_order_items", itemRows.map(normalizePostgresOrderItem), "id");
    if (normalizedCallRows.length) await postgresUpsert("customer_calls", normalizedCallRows, "call_date,customer_no");
    return { ok: true, orderId: numberValue(orderRow.id), items: itemRows.length, calls: normalizedCallRows.length };
  } catch (error) {
    console.error("postgres order mirror failed", error);
    return { ok: false, error: friendlyPostgresError(error), rawError: error.message || "postgres order mirror failed" };
  }
}

async function mirrorPickingChangesToPostgres(changes) {
  if (!usePostgresPreview) return { ok: true, skipped: true };
  try {
    for (const change of changes) {
      const type = String(change.type || "");
      if (type === "itemQuantity") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          picked_quantity: numberValue(change.pickedQuantity),
        });
      }
      if (type === "itemSubstitute") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          substitute_product_id: String(change.substituteProductId || ""),
          picked_quantity: numberValue(change.pickedQuantity),
        });
      }
      if (type === "itemAdd") {
        const item = change.item || {};
        await postgresUpsert("customer_order_items", [normalizePostgresOrderItem(item)], "id");
      }
      if (type === "itemStatus") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          item_status: String(change.itemStatus || "pending"),
          picked_quantity: numberValue(change.pickedQuantity),
          action_sequence: numberValue(change.actionSequence),
        });
      }
      if (type === "itemPending") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          item_status: "pending",
          picked_quantity: numberValue(change.pickedQuantity),
          action_sequence: null,
          shortage_dismissed: 0,
        });
      }
      if (type === "itemShortageDismissed") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          shortage_dismissed: change.shortageDismissed === false ? 0 : 1,
        });
      }
      if (type === "productUnits") {
        await postgresPatch("customer_order_items", `id=eq.${encodeURIComponent(numberValue(change.itemId))}`, {
          units_per_carton: numberValue(change.unitsPerCarton) || 1,
        });
        if (change.sku) {
          await postgresPatch("products", `sku=eq.${encodeURIComponent(String(change.sku))}`, {
            units_per_carton: numberValue(change.unitsPerCarton) || 1,
            updated_at: new Date().toISOString(),
          });
        }
      }
      if (type === "completeOrder") {
        await postgresPatch("customer_orders", `id=eq.${encodeURIComponent(numberValue(change.orderId))}`, {
          status: "picked",
          picked_by: String(change.pickedBy || "מלקט"),
          picked_at: String(change.pickedAt || new Date().toISOString()),
          updated_at: String(change.updatedAt || new Date().toISOString()),
        });
      }
    }
    return { ok: true, applied: changes.length };
  } catch (error) {
    console.error("postgres picking mirror failed", error);
    return { ok: false, error: friendlyPostgresError(error), rawError: error.message || "postgres picking mirror failed" };
  }
}

async function mirrorOrderBatchPatchToPostgres(orderIds, row) {
  if (!usePostgresPreview) return { ok: true, skipped: true };
  try {
    const postgresRow = { ...row };
    if ("invoice_printed" in postgresRow) postgresRow.invoice_printed = numberValue(postgresRow.invoice_printed) ? 1 : 0;
    if ("process_hidden" in postgresRow) postgresRow.process_hidden = numberValue(postgresRow.process_hidden) ? 1 : 0;
    for (let index = 0; index < orderIds.length; index += 80) {
      const chunk = orderIds.slice(index, index + 80).join(",");
      await postgresPatchWithColumnFallback("customer_orders", `id=in.(${chunk})`, postgresRow, [
        "invoice_printed",
        "shipped_at",
        "process_hidden",
        "picked_by",
        "picked_at",
        "updated_at",
      ]);
    }
    return { ok: true, updated: orderIds.length };
  } catch (error) {
    console.error("postgres order batch mirror failed", error);
    return { ok: false, error: error.message || "postgres order batch mirror failed" };
  }
}

async function notifyNewOrder(orderRow) {
  if (!orderPushWebhookUrl || !orderRow?.id) return { ok: true, skipped: true };
  const customerName = String(orderRow.customer_name || orderRow.customer_no || "לקוח").trim();
  const message = `${customerName} ביצע הזמנה`;
  const isNtfy = orderPushFormat === "ntfy" || /\/\/[^/]*ntfy\./i.test(orderPushWebhookUrl);
  const headers = isNtfy
    ? {
        "Content-Type": "text/plain; charset=utf-8",
        Title: "New order",
        Tags: "shopping_cart",
      }
    : {
        "Content-Type": "application/json",
        ...(orderPushToken ? { Authorization: `Bearer ${orderPushToken}` } : {}),
      };
  const body = isNtfy
    ? message
    : JSON.stringify({
        title: "הזמנה חדשה",
        message,
        customerName,
        customerNo: String(orderRow.customer_no || ""),
        orderId: numberValue(orderRow.id),
      });
  const response = await fetch(orderPushWebhookUrl, { method: "POST", headers, body });
  if (!response.ok) throw new Error(`order push failed: ${response.status} ${await response.text()}`);
  return { ok: true };
}

async function handleOrderDelta(payload, res) {
  const order = payload && typeof payload.order === "object" ? payload.order : null;
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const calls = Array.isArray(payload?.calls) ? payload.calls.filter(Boolean) : (payload?.call ? [payload.call] : []);
  if (!order) {
    sendJson(res, 400, { ok: false, error: "missing order" });
    return;
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  const now = new Date().toISOString();
  const clientOrderKey = String(order.client_order_key || "");

  try {
    ensureServerColumn(db, "customer_orders", "client_order_key", "TEXT");
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_client_key ON customer_orders (client_order_key)");
    db.run("BEGIN TRANSACTION");

    let orderId = 0;
    let createdOrder = false;
    if (clientOrderKey) {
      const existing = db.exec("SELECT id FROM customer_orders WHERE client_order_key = ? LIMIT 1", [clientOrderKey]);
      orderId = Number(existing[0]?.values?.[0]?.[0] || 0);
    }

    if (!orderId) {
      createdOrder = true;
      db.run(`
        INSERT INTO customer_orders (order_date, customer_no, customer_name, status, notes, estimated_total, estimated_profit, updated_at, client_order_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        String(order.order_date || ""),
        String(order.customer_no || ""),
        String(order.customer_name || ""),
        String(order.status || "מוכן לאיסוף"),
        String(order.notes || ""),
        numberValue(order.estimated_total),
        numberValue(order.estimated_profit),
        String(order.updated_at || now),
        clientOrderKey || null,
      ]);
      orderId = Number(db.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0] || 0);

      items.forEach((item) => {
        db.run(`
          INSERT INTO customer_order_items (order_id, sku, product_desc, quantity, picked_quantity, note, item_status, entry_sequence, is_carton, units_per_carton, estimated_price, estimated_profit)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          orderId,
          String(item.sku || ""),
          String(item.product_desc || ""),
          numberValue(item.quantity),
          numberValue(item.picked_quantity),
          String(item.note || ""),
          String(item.item_status || "pending"),
          numberValue(item.entry_sequence),
          numberValue(item.is_carton) ? 1 : 0,
          numberValue(item.units_per_carton) || 1,
          numberValue(item.estimated_price),
          numberValue(item.estimated_profit),
        ]);
      });
    }

    calls.forEach((call) => {
      db.run("DELETE FROM customer_calls WHERE customer_no = ? AND call_date = ?", [String(call.customer_no || order.customer_no || ""), String(call.call_date || "")]);
      db.run(`
        INSERT INTO customer_calls (call_date, customer_no, customer_name, status, call_again_time, whatsapp_sent_at, manual_order_id, notes, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        String(call.call_date || ""),
        String(call.customer_no || order.customer_no || ""),
        String(call.customer_name || order.customer_name || ""),
        String(call.status || "ordered"),
        call.call_again_time || null,
        call.whatsapp_sent_at || null,
        numberValue(call.manual_order_id) || orderId || null,
        String(call.notes || ""),
        String(call.updated_at || now),
      ]);
    });

    db.run("COMMIT");
    const savedOrderRows = sqliteRows(db, "SELECT * FROM customer_orders WHERE id = ?", [orderId]);
    const savedItemRows = sqliteRows(db, "SELECT * FROM customer_order_items WHERE order_id = ? ORDER BY id", [orderId]);
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
    const postgresCalls = calls.map((call) => ({
      call_date: String(call.call_date || ""),
      customer_no: String(call.customer_no || order.customer_no || ""),
      customer_name: String(call.customer_name || order.customer_name || ""),
      status: String(call.status || "ordered"),
      call_again_time: call.call_again_time || null,
      whatsapp_sent_at: call.whatsapp_sent_at || null,
      manual_order_id: numberValue(call.manual_order_id) || orderId || null,
      notes: String(call.notes || ""),
      updated_at: String(call.updated_at || now),
    }));
    const postgresResult = await mirrorOrderToPostgres(savedOrderRows[0], savedItemRows, postgresCalls);
    let push = { ok: true, skipped: true };
    if (createdOrder) {
      try {
        push = await notifyNewOrder(savedOrderRows[0]);
      } catch (error) {
        console.error("new order push failed", error);
        push = { ok: false, error: error.message };
      }
    }
    sendJson(res, 200, {
      ok: true,
      orderId,
      applied: 1,
      order: savedOrderRows[0] || null,
      items: savedItemRows,
      call: postgresCalls[0] || null,
      calls: postgresCalls,
      postgres: postgresResult,
      push,
    });
  } catch (error) {
    try {
      db.run("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

function numberValue(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dbFlag(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === null || value === undefined) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function customerTokenSignature(payload) {
  return crypto.createHmac("sha256", customerSessionSecret).update(payload).digest("base64url");
}

function createCustomerToken(customerNo) {
  const payload = Buffer.from(JSON.stringify({
    customer_no: String(customerNo || ""),
    issued_at: Date.now(),
  })).toString("base64url");
  return `${payload}.${customerTokenSignature(payload)}`;
}

function verifyCustomerToken(req) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const [payload, signature] = token.split(".");
  if (!payload || !signature || customerTokenSignature(payload) !== signature) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed.customer_no) return null;
    if (Date.now() - Number(parsed.issued_at || 0) > 1000 * 60 * 60 * 24 * 14) return null;
    return { customer_no: String(parsed.customer_no) };
  } catch {
    return null;
  }
}

function normalizeLoginValue(value) {
  return String(value || "").replace(/[^\dA-Za-zא-ת]/g, "").trim();
}

function currentDateIso() {
  return new Date().toISOString().slice(0, 10);
}

function monthsAgoDateIso(months) {
  const date = new Date();
  date.setMonth(date.getMonth() - months);
  return date.toISOString().slice(0, 10);
}

function columnsFor(db, table) {
  return new Set(sqliteRows(db, `PRAGMA table_info(${table})`).map((row) => String(row.name || "")));
}

function tableExists(db, table) {
  return sqliteRows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [table]).length > 0;
}

async function withCurrentDatabase(callback) {
  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    return await callback(db);
  } finally {
    db.close();
  }
}

async function findCustomerProfile(customerNo) {
  return withCurrentDatabase((db) => {
    ensureServerCustomerPortalSchema(db);
    ensureServerColumn(db, "customer_call_profiles", "company_id", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_accepted_at", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_version_accepted", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "customer_type", "TEXT DEFAULT 'existing'");
    const rows = sqliteRows(db, `
      SELECT customer_no, customer_name, phone, phone2, address, company_id, terms_accepted_at, terms_version_accepted, customer_type
      FROM customer_call_profiles
      WHERE customer_no = ? AND COALESCE(source, 'calls') IN ('calls', 'customer_portal')
      LIMIT 1
    `, [String(customerNo || "").trim()]);
    return rows[0] || null;
  });
}

function normalizeCustomerProfile(profile) {
  return {
    customer_no: String(profile.customer_no || ""),
    customer_name: String(profile.customer_name || ""),
    address: String(profile.address || ""),
    phone: String(profile.phone || profile.phone2 || ""),
    customer_type: String(profile.customer_type || "existing"),
    terms_accepted_at: profile.terms_accepted_at || "",
    terms_version_accepted: profile.terms_version_accepted || "",
  };
}

function shouldRequireTermsAcceptance(profile, termsVersion = "") {
  const acceptedAt = Date.parse(profile?.terms_accepted_at || "");
  if (!acceptedAt) return true;
  if (Date.now() - acceptedAt > 1000 * 60 * 60 * 24 * 30) return true;
  const acceptedVersion = String(profile?.terms_version_accepted || "").trim();
  return Boolean(termsVersion && acceptedVersion && acceptedVersion !== termsVersion);
}

async function handleCustomerLogin(payload, res) {
  const customerNo = String(payload?.customerNo || payload?.customer_no || "").trim();
  const companyId = String(payload?.companyId || payload?.company_id || "").trim();
  if (!customerNo || !companyId) {
    sendJson(res, 400, { ok: false, error: "missing credentials" });
    return;
  }

  const profile = await findCustomerProfile(customerNo);
  if (!profile || !normalizeLoginValue(profile.company_id) || normalizeLoginValue(profile.company_id) !== normalizeLoginValue(companyId)) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  const termsVersion = await getCustomerTermsVersion();
  sendJson(res, 200, {
    ok: true,
    token: createCustomerToken(profile.customer_no),
    requires_terms: shouldRequireTermsAcceptance(profile, termsVersion),
    customer: normalizeCustomerProfile(profile),
  });
}

async function handleCustomerRegister(payload, res) {
  const customerName = String(payload?.customerName || payload?.customer_name || "").trim();
  const companyId = String(payload?.companyId || payload?.company_id || "").trim();
  const phone = String(payload?.phone || "").trim();
  const address = String(payload?.address || "").trim();
  const termsAccepted = payload?.termsAccepted === true || payload?.terms_accepted === true;
  if (!customerName || !companyId || !phone || !termsAccepted) {
    sendJson(res, 400, { ok: false, error: "missing registration fields" });
    return;
  }

  const now = new Date().toISOString();
  const termsVersion = await getCustomerTermsVersion();
  const customerNo = `NEW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const profile = {
    customer_no: customerNo,
    customer_name: customerName,
    phone,
    phone2: "",
    city: "",
    address,
    company_id: companyId,
    days: "",
    call_days: "",
    source: "customer_portal",
    customer_type: "new",
    terms_accepted_at: now,
    terms_version_accepted: termsVersion,
    updated_at: now,
  };

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  try {
    ensureServerCustomerPortalSchema(db);
    ensureServerColumn(db, "customer_call_profiles", "company_id", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_accepted_at", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_version_accepted", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "customer_type", "TEXT DEFAULT 'existing'");
    ensureServerColumn(db, "customer_call_profiles", "phone2", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "city", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "days", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "source", "TEXT DEFAULT 'calls'");
    db.run(`
      INSERT INTO customer_call_profiles (customer_no, customer_name, phone, phone2, city, address, company_id, days, source, customer_type, terms_accepted_at, terms_version_accepted, updated_at)
      VALUES (?, ?, ?, '', '', ?, ?, '', 'customer_portal', 'new', ?, ?, ?)
    `, [customerNo, customerName, phone, address, companyId, now, termsVersion, now]);
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
  } finally {
    db.close();
  }

  if (usePostgresPreview) {
    try {
      const postgresProfile = {
        customer_no: profile.customer_no,
        customer_name: profile.customer_name,
        phone: profile.phone,
        address: profile.address,
        company_id: profile.company_id,
        call_days: "",
        source: profile.source,
        customer_type: profile.customer_type,
        terms_accepted_at: profile.terms_accepted_at,
        terms_version_accepted: profile.terms_version_accepted,
        updated_at: profile.updated_at,
      };
      try {
        await postgresUpsert("customer_call_profiles", [postgresProfile], "customer_no");
      } catch (error) {
        if (!/terms_version_accepted|schema cache|column/i.test(error.message || "")) throw error;
        const { terms_version_accepted, ...fallbackProfile } = postgresProfile;
        await postgresUpsert("customer_call_profiles", [fallbackProfile], "customer_no");
      }
    } catch (error) {
      console.error("customer registration postgres mirror failed", error);
    }
  }

  sendJson(res, 200, {
    ok: true,
    token: createCustomerToken(customerNo),
    requires_terms: false,
    customer: normalizeCustomerProfile(profile),
  });
}

async function handleCustomerTerms(payload, req, res) {
  const session = verifyCustomerToken(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  const accepted = payload?.accepted === true || payload?.termsAccepted === true;
  if (!accepted) {
    sendJson(res, 400, { ok: false, error: "terms acceptance is required" });
    return;
  }

  const now = new Date().toISOString();
  const termsVersion = await getCustomerTermsVersion();
  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  let profile = null;
  try {
    ensureServerCustomerPortalSchema(db);
    ensureServerColumn(db, "customer_call_profiles", "terms_accepted_at", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "terms_version_accepted", "TEXT");
    ensureServerColumn(db, "customer_call_profiles", "customer_type", "TEXT DEFAULT 'existing'");
    db.run("UPDATE customer_call_profiles SET terms_accepted_at = ?, terms_version_accepted = ?, updated_at = ? WHERE customer_no = ?", [now, termsVersion, now, session.customer_no]);
    profile = sqliteRows(db, `
      SELECT customer_no, customer_name, phone, phone2, address, company_id, terms_accepted_at, terms_version_accepted, customer_type
      FROM customer_call_profiles
      WHERE customer_no = ?
      LIMIT 1
    `, [session.customer_no])[0] || null;
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
  } finally {
    db.close();
  }

  if (usePostgresPreview) {
    try {
      await postgresPatch("customer_call_profiles", `customer_no=eq.${encodeURIComponent(session.customer_no)}`, {
        terms_accepted_at: now,
        terms_version_accepted: termsVersion,
        updated_at: now,
      });
    } catch (error) {
      try {
        if (!/terms_accepted_at|terms_version_accepted|schema cache|column/i.test(error.message || "")) throw error;
        await postgresPatch("customer_call_profiles", `customer_no=eq.${encodeURIComponent(session.customer_no)}`, {
          terms_accepted_at: now,
          updated_at: now,
        });
      } catch (mirrorError) {
        console.error("customer terms postgres mirror failed", mirrorError);
      }
    }
  }

  sendJson(res, 200, { ok: true, customer: profile ? normalizeCustomerProfile(profile) : null });
}

async function handleCustomerProfileDelete(payload, res) {
  const customerNo = String(payload?.customerNo || payload?.customer_no || "").trim();
  if (!customerNo) {
    sendJson(res, 400, { ok: false, error: "customerNo is required" });
    return;
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  let deleted = 0;
  try {
    ensureServerCustomerPortalSchema(db);
    const before = sqliteRows(db, "SELECT COUNT(*) AS count FROM customer_call_profiles WHERE customer_no = ?", [customerNo])[0]?.count || 0;
    db.run("DELETE FROM customer_call_profiles WHERE customer_no = ?", [customerNo]);
    deleted = Number(before) || 0;
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);
  } finally {
    db.close();
  }

  let postgres = { ok: true };
  if (usePostgresPreview) {
    try {
      await postgresRest(`customer_call_profiles?customer_no=eq.${encodeURIComponent(customerNo)}`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
    } catch (error) {
      console.error("customer profile postgres delete failed", error);
      postgres = { ok: false, error: error.message };
    }
  }

  sendJson(res, 200, { ok: true, deleted, postgres });
}

function productListPrice(row) {
  return numberValue(row.base_price) || numberValue(row.purchase_price) || numberValue(row.standard_cost);
}

function productPromoPrice(row) {
  const listPrice = productListPrice(row);
  const explicitSalePrice = numberValue(row.sale_price);
  if (explicitSalePrice > 0 && listPrice > 0 && explicitSalePrice < listPrice) return explicitSalePrice;

  const discountPercent = numberValue(row.promo_discount_percent);
  if (discountPercent > 0 && listPrice > 0) return Math.max(0, listPrice * (1 - discountPercent / 100));

  return 0;
}

function productPrice(row) {
  return productPromoPrice(row) || productListPrice(row);
}

function productPromoNote(row) {
  const listPrice = productListPrice(row);
  const explicitSalePrice = numberValue(row.sale_price);
  if (explicitSalePrice > 0 && listPrice > 0 && explicitSalePrice < listPrice) {
    return `מבצע: מחיר ${explicitSalePrice.toFixed(2)}`;
  }
  const discountPercent = numberValue(row.promo_discount_percent);
  return discountPercent > 0 ? `מבצע: ${discountPercent}% הנחה` : "";
}

async function loadCustomerProductSettingsOverride() {
  if (!usePostgresPreview) return null;
  try {
    const rows = await postgresRows("product_customer_settings?select=sku,sale_price,promo_discount_percent,hidden,customer_recommended,updated_at&limit=10000");
    return new Map(rows.map((row) => [String(row.sku || ""), row]));
  } catch (error) {
    console.warn("customer product settings override unavailable", error.message || error);
    return null;
  }
}

function applyCustomerProductSettingsOverride(row, settings) {
  if (!settings) return row;
  const saved = settings.get(String(row.sku || ""));
  if (!saved) {
    return { ...row, sale_price: 0, promo_discount_percent: 0 };
  }
  return {
    ...row,
    sale_price: numberValue(saved.sale_price),
    promo_discount_percent: numberValue(saved.promo_discount_percent),
    hidden: numberValue(saved.hidden) ? 1 : 0,
    customer_recommended: numberValue(saved.customer_recommended) ? 1 : 0,
  };
}

async function handleCustomerProducts(req, res) {
  const session = verifyCustomerToken(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }
  const profile = await findCustomerProfile(session.customer_no);
  if (!profile) {
    sendJson(res, 404, { ok: false, error: "customer not found" });
    return;
  }
  const termsVersion = await getCustomerTermsVersion();
  if (shouldRequireTermsAcceptance(profile, termsVersion)) {
    sendJson(res, 403, { ok: false, error: "terms_required" });
    return;
  }

  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const query = String(url.searchParams.get("q") || "").trim().toLowerCase();
  const category = String(url.searchParams.get("category") || "").trim();
  const section = String(url.searchParams.get("section") || "recommended").trim();
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 200), 1), 3000);
  const postgresCustomerProductSettings = await loadCustomerProductSettingsOverride();
  const result = await withCurrentDatabase((db) => {
    const columns = columnsFor(db, "products");
    const hasProductSettings = tableExists(db, "product_customer_settings");
    const settingsSelect = (column, fallback) => hasProductSettings
      ? `CASE WHEN pcs.sku IS NOT NULL THEN pcs.${column} ELSE ${fallback} END AS ${column}`
      : `${fallback} AS ${column}`;
    const select = [
      "p.sku",
      "p.description",
      "p.category",
      "p.supplier",
      "p.standard_cost",
      columns.has("base_price") ? "p.base_price" : "0 AS base_price",
      columns.has("purchase_price") ? "p.purchase_price" : "0 AS purchase_price",
      settingsSelect("sale_price", "0"),
      settingsSelect("promo_discount_percent", "0"),
      columns.has("weight") ? "p.weight" : "0 AS weight",
      columns.has("barcode") ? "p.barcode" : "'' AS barcode",
      columns.has("image_url") ? "p.image_url" : "'' AS image_url",
      columns.has("display_order") ? "p.display_order" : (columns.has("pick_order") ? "p.pick_order AS display_order" : "999999 AS display_order"),
      columns.has("pick_order") ? "p.pick_order" : "999999 AS pick_order",
      settingsSelect("hidden", columns.has("hidden") ? "p.hidden" : "0"),
      settingsSelect("customer_recommended", columns.has("customer_recommended") ? "p.customer_recommended" : "0"),
      "COALESCE(cu.customer_quantity, 0) AS customer_quantity",
      "COALESCE(ru.recent_customer_quantity, 0) AS recent_customer_quantity",
      "COALESCE(ru.last_purchase_date, '') AS last_purchase_date",
      "COALESCE(gu.global_quantity, 0) AS global_quantity",
    ].join(", ");
    const hasCustomerSummary = tableExists(db, "customer_product_summary");
    const hasSalesRaw = tableExists(db, "sales_raw");
    const customerUsageStartDate = monthsAgoDateIso(3);
    const returnUsageStartDate = monthsAgoDateIso(12);
    const customerUsage = hasSalesRaw
      ? "SELECT sku, SUM(quantity) AS customer_quantity FROM sales_raw WHERE customer_no = ? AND sale_date >= ? GROUP BY sku"
      : (hasCustomerSummary ? "SELECT sku, SUM(quantity) AS customer_quantity FROM customer_product_summary WHERE customer_no = ? GROUP BY sku" : "SELECT '' AS sku, 0 AS customer_quantity WHERE 0");
    const recentUsage = hasSalesRaw
      ? "SELECT sku, SUM(CASE WHEN quantity > 0 THEN quantity ELSE 0 END) AS recent_customer_quantity, MAX(CASE WHEN quantity > 0 THEN sale_date ELSE NULL END) AS last_purchase_date FROM sales_raw WHERE customer_no = ? AND sale_date >= ? GROUP BY sku"
      : "SELECT '' AS sku, 0 AS recent_customer_quantity, '' AS last_purchase_date WHERE 0";
    const globalUsage = hasCustomerSummary
      ? "SELECT sku, SUM(quantity) AS global_quantity FROM customer_product_summary GROUP BY sku"
      : (hasSalesRaw ? "SELECT sku, SUM(quantity) AS global_quantity FROM sales_raw GROUP BY sku" : "SELECT '' AS sku, 0 AS global_quantity WHERE 0");
    const all = sqliteRows(db, `
      SELECT ${select}
      FROM products p
      ${hasProductSettings ? "LEFT JOIN product_customer_settings pcs ON pcs.sku = p.sku" : ""}
      LEFT JOIN (${customerUsage}) cu ON cu.sku = p.sku
      LEFT JOIN (${recentUsage}) ru ON ru.sku = p.sku
      LEFT JOIN (${globalUsage}) gu ON gu.sku = p.sku
      ORDER BY COALESCE(cu.customer_quantity, 0) DESC, COALESCE(gu.global_quantity, 0) DESC, p.description ASC
      LIMIT 3000
    `, [
      ...(hasSalesRaw ? [session.customer_no, customerUsageStartDate] : (hasCustomerSummary ? [session.customer_no] : [])),
      ...(hasSalesRaw ? [session.customer_no, returnUsageStartDate] : []),
    ]);
    const effectiveProducts = all.map((row) => applyCustomerProductSettingsOverride(row, postgresCustomerProductSettings));
    const visibleProducts = effectiveProducts.filter((row) => numberValue(row.hidden) !== 1);
    const categories = [...new Set(visibleProducts.map((row) => String(row.category || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, "he"));
    const returnCategories = [...new Set(visibleProducts
      .filter((row) => numberValue(row.recent_customer_quantity) > 0)
      .map((row) => String(row.category || "").trim())
      .filter(Boolean))].sort((a, b) => a.localeCompare(b, "he"));
    const rankBySku = new Map(visibleProducts
      .slice()
      .sort((a, b) => numberValue(b.global_quantity) - numberValue(a.global_quantity) || String(a.description || "").localeCompare(String(b.description || ""), "he"))
      .map((row, index) => [String(row.sku || ""), index + 1]));
    const normalizedDisplayOrder = (row) => {
      const value = numberValue(row.display_order);
      return value > 0 ? value : 999999;
    };
    const compareByDisplayOrder = (a, b) =>
      normalizedDisplayOrder(a) - normalizedDisplayOrder(b)
      || String(a.description || "").localeCompare(String(b.description || ""), "he");
    const compareByCustomerSales = (a, b) =>
      numberValue(b.customer_quantity) - numberValue(a.customer_quantity)
      || numberValue(b.global_quantity) - numberValue(a.global_quantity)
      || compareByDisplayOrder(a, b);
    const sortProducts = (rows) => rows.slice().sort(compareByDisplayOrder);
    const baseRows = visibleProducts
      .filter((row) => {
        if (!query) return true;
        return [row.sku, row.description, row.category, row.supplier, row.barcode]
          .some((value) => String(value || "").toLowerCase().includes(query));
      })
      .filter((row) => !category || String(row.category || "") === category);
    let sourceRows = baseRows;
    if (section === "recommended") {
      const manuallyRecommended = baseRows
        .filter((row) => numberValue(row.customer_recommended) > 0)
        .sort(compareByDisplayOrder);
      const manualSkus = new Set(manuallyRecommended.map((row) => String(row.sku || "")));
      const customerTop = baseRows
        .filter((row) => numberValue(row.customer_quantity) > 0 && !manualSkus.has(String(row.sku || "")))
        .sort(compareByCustomerSales)
        .slice(0, 30)
        .sort(compareByDisplayOrder);
      const selectedSkus = new Set([...manualSkus, ...customerTop.map((row) => String(row.sku || ""))]);
      const fallbackNeeded = Math.max(0, 30 - customerTop.length);
      const fallbackTop = baseRows
        .filter((row) => !selectedSkus.has(String(row.sku || "")))
        .sort((a, b) => numberValue(b.global_quantity) - numberValue(a.global_quantity) || compareByDisplayOrder(a, b))
        .slice(0, fallbackNeeded)
        .sort(compareByDisplayOrder);
      sourceRows = [...manuallyRecommended, ...customerTop, ...fallbackTop];
    } else if (section === "deals") {
      sourceRows = sortProducts(baseRows.filter((row) => productPromoPrice(row) > 0));
    } else if (section === "returns") {
      sourceRows = baseRows
        .filter((row) => numberValue(row.recent_customer_quantity) > 0)
        .slice()
        .sort((a, b) =>
          String(b.last_purchase_date || "").localeCompare(String(a.last_purchase_date || ""))
          || numberValue(b.recent_customer_quantity) - numberValue(a.recent_customer_quantity)
          || String(a.description || "").localeCompare(String(b.description || ""), "he")
        );
    } else {
      sourceRows = sortProducts(baseRows);
    }
    const filtered = sourceRows
      .slice(0, limit)
      .map((row) => {
        const listPrice = productListPrice(row);
        const promoPrice = productPromoPrice(row);
        return {
          sku: String(row.sku || ""),
          barcode: String(row.barcode || ""),
          description: String(row.description || ""),
          category: String(row.category || ""),
          supplier: String(row.supplier || ""),
          price: promoPrice || listPrice,
          list_price: listPrice,
          promo_price: promoPrice,
          promo_discount_percent: numberValue(row.promo_discount_percent),
          standard_cost: numberValue(row.standard_cost),
          weight: numberValue(row.weight),
          display_order: normalizedDisplayOrder(row),
          pick_order: numberValue(row.pick_order) || 999999,
          image_url: String(row.image_url || ""),
          customer_recommended: numberValue(row.customer_quantity) > 0 || numberValue(row.customer_recommended) > 0,
          recent_customer_quantity: numberValue(row.recent_customer_quantity),
          last_purchase_date: String(row.last_purchase_date || ""),
          popularity_label: numberValue(row.global_quantity) <= 0
            ? ""
            : (rankBySku.get(String(row.sku || "")) <= 10 ? "Top 10" : (rankBySku.get(String(row.sku || "")) <= 100 ? "Top 100" : "")),
        };
      });
    return {
      rows: filtered,
      categories: section === "returns" ? returnCategories : categories,
      hasCustomerHistory: visibleProducts.some((row) => numberValue(row.customer_quantity) > 0 || numberValue(row.customer_recommended) > 0),
    };
  });

  sendJson(res, 200, { ok: true, ...result });
}

function jerusalemCalendarNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day), Number(values.hour) || 0));
}

function customerCallDayIndexes(raw) {
  const aliases = new Map([
    ["א", 0], ["א׳", 0], ["א'", 0], ["ראשון", 0],
    ["ב", 1], ["ב׳", 1], ["ב'", 1], ["שני", 1],
    ["ג", 2], ["ג׳", 2], ["ג'", 2], ["שלישי", 2],
    ["ד", 3], ["ד׳", 3], ["ד'", 3], ["רביעי", 3],
    ["ה", 4], ["ה׳", 4], ["ה'", 4], ["חמישי", 4],
  ]);
  return [...new Set(String(raw || "").split(/[,;|/\s]+/).map((value) => aliases.get(value.trim())).filter((value) => Number.isInteger(value)))];
}

async function customerPortalCallRows(customerNo, customerName, nowIso) {
  const rawDays = await withCurrentDatabase((db) => {
    if (!tableExists(db, "customer_call_profiles")) return "";
    const columns = columnsFor(db, "customer_call_profiles");
    const dayColumn = columns.has("call_days") ? "call_days" : (columns.has("days") ? "days" : "NULL");
    const rows = sqliteRows(db, `SELECT ${dayColumn} AS call_days FROM customer_call_profiles WHERE customer_no = ? LIMIT 1`, [customerNo]);
    return String(rows[0]?.call_days || "");
  });
  const dayIndexes = customerCallDayIndexes(rawDays);
  if (!dayIndexes.length) {
    return [{ call_date: currentDateIso(), customer_no: customerNo, customer_name: customerName, status: "ordered", manual_order_id: null, notes: "הזמנה מהאפליקציה", updated_at: nowIso }];
  }
  const reference = jerusalemCalendarNow();
  if (reference.getUTCDay() > 4 || (reference.getUTCDay() === 4 && reference.getUTCHours() >= 23)) {
    reference.setUTCDate(reference.getUTCDate() + 7);
  }
  reference.setUTCHours(0, 0, 0, 0);
  const sunday = new Date(reference);
  sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
  return dayIndexes.map((dayIndex) => {
    const date = new Date(sunday);
    date.setUTCDate(date.getUTCDate() + dayIndex);
    return {
      call_date: date.toISOString().slice(0, 10),
      customer_no: customerNo,
      customer_name: customerName,
      status: "ordered",
      manual_order_id: null,
      notes: "הזמנה מהאפליקציה",
      updated_at: nowIso,
    };
  });
}

async function handleCustomerOrder(payload, req, res) {
  const session = verifyCustomerToken(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  const inputItems = Array.isArray(payload?.items) ? payload.items.slice(0, 200) : [];
  const normalizedItems = inputItems
    .map((item, index) => ({
      sku: String(item?.sku || "").trim(),
      quantity: numberValue(item?.quantity),
      note: String(item?.note || "").trim(),
      isReturn: Boolean(item?.isReturn),
      isCarton: Boolean(item?.isCarton),
      inputIndex: index,
    }))
    .filter((item) => item.sku && item.quantity > 0);
  const quantities = new Map(normalizedItems.map((item) => [item.sku, item.quantity]));
  if (!normalizedItems.length) {
    sendJson(res, 400, { ok: false, error: "empty order" });
    return;
  }

  const profile = await findCustomerProfile(session.customer_no);
  if (!profile) {
    sendJson(res, 404, { ok: false, error: "customer not found" });
    return;
  }
  const termsVersion = await getCustomerTermsVersion();
  if (shouldRequireTermsAcceptance(profile, termsVersion)) {
    sendJson(res, 403, { ok: false, error: "terms_required" });
    return;
  }

  const postgresOrderProductSettings = await loadCustomerProductSettingsOverride();
  const products = await withCurrentDatabase((db) => {
    const columns = columnsFor(db, "products");
    const hasProductSettings = tableExists(db, "product_customer_settings");
    const select = [
      "p.sku",
      "p.description",
      "p.standard_cost",
      columns.has("base_price") ? "p.base_price" : "0 AS base_price",
      columns.has("purchase_price") ? "p.purchase_price" : "0 AS purchase_price",
      hasProductSettings ? "COALESCE(pcs.sale_price, 0) AS sale_price" : "0 AS sale_price",
      hasProductSettings ? "COALESCE(pcs.promo_discount_percent, 0) AS promo_discount_percent" : "0 AS promo_discount_percent",
      columns.has("units_per_carton") ? "p.units_per_carton" : "1 AS units_per_carton",
    ].join(", ");
    const skus = [...new Set(normalizedItems.map((item) => item.sku))];
    const placeholders = skus.map(() => "?").join(",");
    return sqliteRows(db, `
      SELECT ${select}
      FROM products p
      ${hasProductSettings ? "LEFT JOIN product_customer_settings pcs ON pcs.sku = p.sku" : ""}
      WHERE p.sku IN (${placeholders})
    `, skus);
  });
  const effectiveOrderProducts = products.map((product) => applyCustomerProductSettingsOverride(product, postgresOrderProductSettings));
  const bySku = new Map(effectiveOrderProducts.map((product) => [String(product.sku || ""), product]));
  const orderItems = normalizedItems.map((item, index) => {
    const product = bySku.get(item.sku) || { sku: item.sku, description: item.sku };
    const price = productPrice(product);
    const unitCost = numberValue(product.standard_cost);
    const notes = [item.note, item.isReturn ? "החזרה מאזור לקוח" : "", productPromoNote(product)].filter(Boolean).join(" | ");
    const signedQuantity = item.isReturn ? -item.quantity : item.quantity;
    return {
      sku: item.sku,
      product_desc: String(product.description || item.sku),
      quantity: item.quantity,
      picked_quantity: item.isReturn ? item.quantity : 0,
      note: notes,
      item_status: item.isReturn ? "return" : "pending",
      entry_sequence: index + 1,
      is_carton: item.isCarton ? 1 : 0,
      units_per_carton: numberValue(product.units_per_carton) || 1,
      estimated_price: price * signedQuantity,
      estimated_profit: (price - unitCost) * signedQuantity,
    };
  });
  const subtotal = orderItems.reduce((sum, item) => sum + numberValue(item.estimated_price), 0);
  const profit = orderItems.reduce((sum, item) => sum + numberValue(item.estimated_profit), 0);
  const now = new Date().toISOString();
  const customerName = String(profile.customer_name || session.customer_no);
  const note = String(payload?.note || "").trim();

  const callRows = await customerPortalCallRows(session.customer_no, customerName, now);
  return handleOrderDelta({
    order: {
      client_order_key: `customer-${session.customer_no}-${Date.now()}`,
      order_date: currentDateIso(),
      customer_no: session.customer_no,
      customer_name: customerName,
      status: "מוכן לאיסוף",
      notes: note ? `הזמנה מהאפליקציה. ${note}` : "הזמנה מהאפליקציה",
      estimated_total: subtotal,
      estimated_profit: profit,
      updated_at: now,
    },
    items: orderItems,
    calls: callRows,
  }, res);
}

async function handleOrdersMerge(payload, res) {
  const targetId = numberValue(payload?.targetOrderId);
  const sourceId = numberValue(payload?.sourceOrderId);
  if (!targetId || !sourceId || targetId === sourceId) {
    sendJson(res, 400, { ok: false, error: "יש לבחור שתי הזמנות שונות" });
    return;
  }

  const SQL = await initServerSql();
  const data = await readCurrentDatabaseBuffer();
  const db = new SQL.Database(new Uint8Array(data));
  const now = new Date().toISOString();
  try {
    ensureServerColumn(db, "customer_orders", "process_hidden", "INTEGER NOT NULL DEFAULT 0");
    const orders = sqliteRows(db, "SELECT * FROM customer_orders WHERE id IN (?, ?)", [targetId, sourceId]);
    const target = orders.find((row) => numberValue(row.id) === targetId);
    const source = orders.find((row) => numberValue(row.id) === sourceId);
    if (!target || !source) {
      sendJson(res, 404, { ok: false, error: "אחת ההזמנות לא נמצאה" });
      return;
    }
    if (String(target.customer_no || "") !== String(source.customer_no || "")) {
      sendJson(res, 409, { ok: false, error: "אפשר לאחד רק הזמנות של אותו לקוח" });
      return;
    }
    if (String(target.status || "") !== "מוכן לאיסוף" || String(source.status || "") !== "מוכן לאיסוף" || target.shipped_at || source.shipped_at || numberValue(target.process_hidden) || numberValue(source.process_hidden)) {
      sendJson(res, 409, { ok: false, error: "אפשר לאחד רק הזמנות פתוחות שעדיין בליקוט" });
      return;
    }
    const sourceStarted = numberValue(sqliteRows(db, `
      SELECT COUNT(*) AS count
      FROM customer_order_items
      WHERE order_id = ?
        AND COALESCE(item_status, 'pending') NOT IN ('pending', 'return')
    `, [sourceId])[0]?.count)
      + numberValue(sqliteRows(db, "SELECT COUNT(*) AS count FROM customer_order_items WHERE order_id = ? AND COALESCE(picked_quantity, 0) > 0 AND COALESCE(item_status, 'pending') <> 'return'", [sourceId])[0]?.count);
    if (sourceStarted > 0) {
      sendJson(res, 409, { ok: false, error: "אי אפשר לאחד את ההזמנה הנוספת אחרי שהתחילו ללקט אותה" });
      return;
    }

    db.run("BEGIN TRANSACTION");
    const targetItems = sqliteRows(db, "SELECT * FROM customer_order_items WHERE order_id = ? ORDER BY id", [targetId]);
    const sourceItems = sqliteRows(db, "SELECT * FROM customer_order_items WHERE order_id = ? ORDER BY id", [sourceId]);
    const deletedSourceItemIds = [];
    sourceItems.forEach((item) => {
      const sourceIsReturn = String(item.item_status || "pending") === "return";
      const match = targetItems.find((candidate) => {
        const candidateStatus = String(candidate.item_status || "pending");
        const candidateIsReturn = candidateStatus === "return";
        const statusCompatible = sourceIsReturn ? candidateIsReturn : ["pending", "picked"].includes(candidateStatus);
        return String(candidate.sku || "") === String(item.sku || "")
          && sourceIsReturn === candidateIsReturn
          && statusCompatible
          && numberValue(candidate.is_carton) === numberValue(item.is_carton)
          && numberValue(candidate.units_per_carton || 1) === numberValue(item.units_per_carton || 1)
          && !String(candidate.substitute_product_id || "")
          && !String(item.substitute_product_id || "");
      });
      if (match) {
        const mergedNote = [String(match.note || "").trim(), String(item.note || "").trim(), `תוספת מהזמנה #${sourceId}`].filter(Boolean).join(" | ");
        const mergedQuantity = numberValue(match.quantity) + numberValue(item.quantity);
        const keepPending = !sourceIsReturn && numberValue(match.picked_quantity) < mergedQuantity;
        db.run(`
          UPDATE customer_order_items
          SET quantity = ?, estimated_price = ?, estimated_profit = ?, note = ?, item_status = ?, action_sequence = ?
          WHERE id = ?
        `, [
          mergedQuantity,
          numberValue(match.estimated_price) + numberValue(item.estimated_price),
          numberValue(match.estimated_profit) + numberValue(item.estimated_profit),
          mergedNote,
          keepPending ? "pending" : String(match.item_status || "pending"),
          keepPending ? null : match.action_sequence,
          numberValue(match.id),
        ]);
        match.quantity = mergedQuantity;
        match.estimated_price = numberValue(match.estimated_price) + numberValue(item.estimated_price);
        match.estimated_profit = numberValue(match.estimated_profit) + numberValue(item.estimated_profit);
        match.note = mergedNote;
        match.item_status = keepPending ? "pending" : String(match.item_status || "pending");
        match.action_sequence = keepPending ? null : match.action_sequence;
        db.run("DELETE FROM customer_order_items WHERE id = ?", [numberValue(item.id)]);
        deletedSourceItemIds.push(numberValue(item.id));
      } else {
        db.run("UPDATE customer_order_items SET order_id = ? WHERE id = ?", [targetId, numberValue(item.id)]);
        targetItems.push({ ...item, order_id: targetId });
      }
    });

    const totals = sqliteRows(db, `
      SELECT COALESCE(SUM(estimated_price), 0) AS total, COALESCE(SUM(estimated_profit), 0) AS profit
      FROM customer_order_items WHERE order_id = ?
    `, [targetId])[0] || {};
    const targetNotes = [String(target.notes || "").trim(), `אוחדה עם הזמנה #${sourceId}`].filter(Boolean).join(" | ");
    const sourceNotes = [String(source.notes || "").trim(), `אוחדה להזמנה #${targetId}`].filter(Boolean).join(" | ");
    db.run("UPDATE customer_orders SET notes = ?, estimated_total = ?, estimated_profit = ?, updated_at = ? WHERE id = ?", [targetNotes, numberValue(totals.total), numberValue(totals.profit), now, targetId]);
    db.run("UPDATE customer_orders SET process_hidden = 1, notes = ?, updated_at = ? WHERE id = ?", [sourceNotes, now, sourceId]);
    db.run("COMMIT");

    const targetOrderRows = sqliteRows(db, "SELECT * FROM customer_orders WHERE id = ?", [targetId]);
    const targetItemRows = sqliteRows(db, "SELECT * FROM customer_order_items WHERE order_id = ? ORDER BY id", [targetId]);
    const exported = Buffer.from(db.export());
    await writeCurrentDatabaseBuffer(exported);

    if (usePostgresPreview) {
      await postgresUpsert("customer_orders", [normalizePostgresOrder(targetOrderRows[0])], "id");
      await postgresUpsert("customer_order_items", targetItemRows.map(normalizePostgresOrderItem), "id");
      await postgresPatchWithColumnFallback("customer_orders", `id=eq.${encodeURIComponent(sourceId)}`, { process_hidden: 1, notes: sourceNotes, updated_at: now }, ["process_hidden", "updated_at"]);
      if (deletedSourceItemIds.length) {
        await postgresRest(`customer_order_items?id=in.(${deletedSourceItemIds.join(",")})`, { method: "DELETE" });
      }
    }

    sendJson(res, 200, { ok: true, targetOrderId: targetId, sourceOrderId: sourceId, mergedItems: sourceItems.length });
  } catch (error) {
    try { db.run("ROLLBACK"); } catch {}
    console.error("merge orders failed", error);
    sendJson(res, 500, { ok: false, error: error.message || "איחוד ההזמנות נכשל" });
  } finally {
    db.close();
  }
}

function handleStatic(req, res) {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const cleanPath = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  let filePath = path.resolve(root, cleanPath);

  if (!filePath.startsWith(root) || filePath.startsWith(dataDir) || path.extname(filePath) === ".sqlite") {
    send(res, 403, "forbidden");
    return;
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, "index.html");
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      send(res, 404, "not found");
      return;
    }
    const ext = path.extname(filePath);
    send(res, 200, data, {
      "Content-Type": types[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
  });
}

const server = http.createServer((req, res) => databaseRequestContext.run({}, async () => {
  attachTrafficMeter(req, res);
  const requestPath = (req.url || "/").split("?")[0];

  // A short, explicit cutover gate blocks new mutations before either database
  // is touched. Requests are buffered by Node until their body handlers attach.
  if (incrementalStore && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    try {
      const rows = await postgresRows(`sales_sqlite_store?select=mode&key=eq.${encodeURIComponent(incrementalStore.key)}`);
      if (rows[0]?.mode === "paused") {
        sendJson(res, 503, { ok: false, error: "Database storage maintenance; retry shortly" });
        return;
      }
    } catch {
      sendJson(res, 503, { ok: false, error: "Database storage status unavailable; retry shortly" });
      return;
    }
    activeMutationRequests++;
    let counted = true;
    const finished = () => { if (counted) { counted = false; activeMutationRequests--; } };
    res.once("finish", finished);
    res.once("close", finished);
  }

  if (requestPath === "/healthz") {
    sendJson(res, 200, {
      ok: true,
      storage: useSupabase ? "supabase" : "disk",
      pickingChangesApi: true,
      storageRevision: "incremental-sqlite-v1-20261202",
      activeMutationRequests,
      incrementalStorage: incrementalStore ? { mode: incrementalStore.mode, ...incrementalStore.stats } : { mode: "unavailable" },
      pickingChangesStorage: usePostgresPreview ? "postgres" : (useSupabase ? "sqlite-supabase" : "sqlite-disk"),
      postgresPreview: {
        configured: usePostgresPreview,
        host: postgresPreviewUrl ? new URL(postgresPreviewUrl).host : "",
      },
      supabase: {
        configured: useSupabase,
        host: supabaseUrl ? new URL(supabaseUrl).host : "",
        bucket: supabaseBucket,
        object: supabaseDbObject,
      },
      orderPush: {
        configured: Boolean(orderPushWebhookUrl),
        provider: /\/\/[^/]*ntfy\./i.test(orderPushWebhookUrl) ? "ntfy" : (orderPushWebhookUrl ? "webhook" : ""),
      },
      databaseCache: {
        loaded: Boolean(databaseBufferCache),
        bytes: databaseBufferCache ? databaseBufferCache.length : 0,
        ageSeconds: databaseBufferCacheLoadedAt ? Math.round((Date.now() - databaseBufferCacheLoadedAt) / 1000) : null,
        ttlSeconds: Math.round(dbCacheTtlMs / 1000),
      },
      traffic: {
        startedAt: trafficStartedAt,
        requests: trafficMetrics.requests,
        inbound: formatBytes(trafficMetrics.inboundBytes),
        outbound: formatBytes(trafficMetrics.outboundBytes),
      },
    });
    return;
  }

  if (requestPath === "/api/traffic-usage" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...trafficSummary() });
    return;
  }

  if (requestPath === "/api/traffic-usage/history" && req.method === "GET") {
    const requestUrl = new URL(req.url || "/", "http://localhost");
    const days = Number(requestUrl.searchParams.get("days") || trafficHistoryDays);
    loadTrafficHistory()
      .then(() => sendJson(res, 200, { ok: true, ...trafficHistorySummary(days) }))
      .catch((error) => {
        console.error(error);
        sendJson(res, 500, { ok: false, error: error.message || "traffic history failed" });
      });
    return;
  }

  if (requestPath === "/api/traffic-usage/reset" && req.method === "POST") {
    resetTrafficMetrics();
    sendJson(res, 200, { ok: true, ...trafficSummary() });
    return;
  }

  if (requestPath === "/api/db" && req.method === "GET") {
    handleDatabaseGet(req, res).catch((error) => {
      console.error(error);
      send(res, 500, "database read failed");
    });
    return;
  }

  if (requestPath === "/api/db-meta" && req.method === "GET") {
    handleDatabaseMeta(req, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "database metadata failed" });
    });
    return;
  }

  if (requestPath === "/api/db" && req.method === "POST") {
    handleDatabasePost(req, res);
    return;
  }

  if (requestPath === "/api/picking-changes" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handlePickingChanges(payload, res)));
    return;
  }

  if (requestPath === "/api/order-delta" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleOrderDelta(payload, res)));
    return;
  }

  if (requestPath === "/api/orders-merge" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleOrdersMerge(payload, res)));
    return;
  }

  if (requestPath === "/api/orders-batch-patch" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handleOrdersBatchPatch(payload, res));
    return;
  }

  if (requestPath === "/api/customer/login" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handleCustomerLogin(payload, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "customer login failed" });
    }));
    return;
  }

  if (requestPath === "/api/customer/register" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleCustomerRegister(payload, res)));
    return;
  }

  if (requestPath === "/api/customer/settings" && req.method === "GET") {
    handleCustomerSettings(res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "customer settings failed" });
    });
    return;
  }

  if (requestPath === "/api/customer/settings" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleCustomerSettingsSave(payload, res)));
    return;
  }

  if (requestPath === "/api/customer/terms" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleCustomerTerms(payload, req, res)));
    return;
  }

  if (requestPath === "/api/customer-profile/delete" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleCustomerProfileDelete(payload, res)));
    return;
  }

  if (requestPath === "/api/customer/products" && req.method === "GET") {
    handleCustomerProducts(req, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "customer products failed" });
    });
    return;
  }

  if (requestPath === "/api/customer/order" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => enqueueDbMutation(() => handleCustomerOrder(payload, req, res)));
    return;
  }

  if (requestPath === "/api/postgres-preview" && req.method === "GET") {
    handlePostgresPreview(res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres preview failed" });
    });
    return;
  }

  if (requestPath === "/api/price-audit/product" && req.method === "GET") {
    handlePriceAuditProduct(req, res).catch((error) => {
      console.error(error);
      sendJson(res, error.status || 500, { ok: false, error: error.message || "price audit lookup failed" });
    });
    return;
  }

  if (requestPath === "/api/price-audit/products/batch" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePriceAuditProductsBatch(payload, req, res));
    return;
  }

  if (requestPath === "/api/price-audit/supplier-rules" && req.method === "GET") {
    handlePriceAuditSupplierRules(req, res).catch((error) => {
      console.error(error);
      sendJson(res, error.status || 500, { ok: false, error: error.message || "supplier rules lookup failed" });
    });
    return;
  }

  if (requestPath === "/api/price-audit/diagnostics/product" && req.method === "GET") {
    handlePriceAuditDiagnostics(req, res).catch((error) => {
      console.error(error);
      sendJson(res, error.status || 500, { ok: false, error: error.message || "price audit diagnostics failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/products" && req.method === "GET") {
    handlePostgresProducts(req, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres products failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/product-filters" && req.method === "GET") {
    handlePostgresProductFilters(res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres product filters failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/products-order" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresProductOrder(payload, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres product order failed" });
    }));
    return;
  }

  if (requestPath === "/api/postgres/product-settings" && req.method === "GET") {
    handlePostgresProductSettingsList(res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres product settings failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/products-import" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresProductsImport(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/product-settings" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresProductSettings(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/calls" && req.method === "GET") {
    handlePostgresCalls(req, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres calls failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/call-status" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresCallStatus(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/calls-reset" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresCallsReset(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/call-profile" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresCallProfile(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/call-profiles-import" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresCallProfilesImport(payload, res));
    return;
  }

  if (requestPath === "/api/postgres/order-history" && req.method === "GET") {
    handlePostgresOrderHistory(req, res).catch((error) => {
      console.error(error);
      sendJson(res, 500, { ok: false, error: error.message || "postgres order history failed" });
    });
    return;
  }

  if (requestPath === "/api/postgres/order-patch" && req.method === "POST") {
    handleJsonPost(req, res, (payload) => handlePostgresOrderPatch(payload, res));
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "method not allowed");
    return;
  }

  handleStatic(req, res);
}));

server.listen(port, host, () => {
  console.log(`Sales Analytics is running on http://${host === "0.0.0.0" ? "localhost" : host}:${port}`);
  console.log(useSupabase ? `Database storage: Supabase ${supabaseBucket}/${supabaseDbObject}` : `Database path: ${dbPath}`);
});

loadTrafficHistory().catch((error) => console.warn("Traffic history startup load failed", error.message));

["SIGINT", "SIGTERM"].forEach((signal) => {
  process.on(signal, () => {
    flushTrafficHistory()
      .catch((error) => console.warn("Traffic history final flush failed", error.message))
      .finally(() => process.exit(0));
  });
});
