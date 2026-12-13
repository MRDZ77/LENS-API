// LENS-API — backend de precios de LENS (uselens.money y app iOS).
//
// Contrato (compatible hacia atrás, NO cambiar claves ni URL):
//   GET /api/healthz                          -> { status: "ok", ... }
//   GET /api/prices                           -> { prices, exchangeRates, fetchedAt, meta }
//   GET /api/fx-history?symbol=USDMXN=X&days=365
//   GET /api/commodity-history?symbol=GC=F&days=365
//
// Fuentes (todas sin key):
//   Crypto      Coinbase spot (BTC-USD, ETH-USD, ...)
//   Commodities Yahoo Finance futuros (GC=F, SI=F, CL=F, HG=F)
//   Divisas     Yahoo Finance spot (USDMXN=X, EURUSD=X, ...);
//               ER-API (snapshot diario) SOLO como respaldo si Yahoo falla.
//
// Reglas de datos:
//   - Nunca se inventa un precio. Si una fuente falla se sirve el
//     último precio bueno en memoria (marcado en meta.degraded) y si
//     nunca hubo uno, null (la UI muestra "—").
//   - Un activo caído NO tumba a los demás: cada fuente tiene su
//     timeout y su fallo aislado. /api/prices responde 200 parcial.
//   - meta.sources / meta.asOf dicen de dónde salió cada dato y de
//     qué hora es, para que el LIVE de la UI sea honesto.

const express = require("express");
const cors = require("cors");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // Render: IP real en X-Forwarded-For
app.use(cors());
app.use(express.json({ limit: "16kb" }));

// Cabeceras básicas de seguridad (API pública de solo lectura).
app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  next();
});

// ─── Rate limit simple por IP (protege las fuentes sin key) ──────────────────
// La app pide /api/prices cada 30 s: 180/min sobra para uso real y
// corta abuso. /api/healthz queda libre para monitores.
const RATE_LIMIT = 180;
const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map(); // ip -> [timestamps]
app.use((req, res, next) => {
  if (req.path === "/api/healthz") return next();
  const now = Date.now();
  const ip = req.ip || "unknown";
  const hits = (rateBuckets.get(ip) || []).filter(
    (t) => now - t < RATE_WINDOW_MS,
  );
  if (hits.length >= RATE_LIMIT) {
    return res.status(429).json({ error: "rate limit" });
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 10_000) rateBuckets.clear(); // techo de memoria
  next();
});

// ─── Fetch con timeout: ninguna fuente cuelga la respuesta ───────────────────
async function fetchTimeout(url, options = {}, ms = 6_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

const isValidPrice = (v) =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

// Último precio bueno por activo: { value, at (ISO), source }.
const lastGood = new Map();
function remember(id, value, source, at) {
  const entry = { value, source, at: at || new Date().toISOString() };
  lastGood.set(id, entry);
  return entry;
}
function recall(id) {
  return lastGood.get(id) || { value: null, source: null, at: null };
}

// ─── Coinbase spot (crypto) ───────────────────────────────────────────────────
async function coinbasePrice(pair) {
  const r = await fetchTimeout(
    `https://api.coinbase.com/v2/prices/${pair}/spot`,
  );
  if (!r.ok) throw new Error(`Coinbase ${pair}: HTTP ${r.status}`);
  const d = await r.json();
  const price = parseFloat(d?.data?.amount);
  if (!isValidPrice(price)) throw new Error(`Coinbase ${pair}: sin precio`);
  return price;
}

// ─── Yahoo Finance chart API (commodities y divisas spot) ────────────────────
// Devuelve precio y hora real de mercado (meta.regularMarketTime):
// en fin de semana es el cierre del viernes, y así se reporta.
async function yahooQuote(symbol) {
  const r = await fetchTimeout(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  if (!r.ok) throw new Error(`Yahoo ${symbol}: HTTP ${r.status}`);
  const d = await r.json();
  const meta = d?.chart?.result?.[0]?.meta;
  const price = meta?.regularMarketPrice;
  if (!isValidPrice(price)) throw new Error(`Yahoo ${symbol}: sin precio`);
  const at =
    typeof meta.regularMarketTime === "number"
      ? new Date(meta.regularMarketTime * 1000).toISOString()
      : null;
  return { price, at };
}

// ─── Catálogo ─────────────────────────────────────────────────────────────────
const CRYPTO = ["BTC", "ETH", "SOL", "XRP", "ADA", "DOGE", "AVAX", "DOT"];
const COMMODITIES = { XAU: "GC=F", XAG: "SI=F", WTI: "CL=F", CU: "HG=F" };
// Divisas: usdRate = unidades por dólar (lo que espera la UI).
// EURUSD=X y GBPUSD=X cotizan USD por unidad -> se invierten.
const FX = {
  MXN: { symbol: "USDMXN=X", invert: false },
  EUR: { symbol: "EURUSD=X", invert: true },
  GBP: { symbol: "GBPUSD=X", invert: true },
  JPY: { symbol: "USDJPY=X", invert: false },
  CAD: { symbol: "USDCAD=X", invert: false },
  BRL: { symbol: "USDBRL=X", invert: false },
  CHF: { symbol: "USDCHF=X", invert: false },
  CNY: { symbol: "USDCNY=X", invert: false },
  ARS: { symbol: "USDARS=X", invert: false },
};

// Respaldo de divisas: ER-API snapshot diario. Solo se pide si alguna
// divisa falló en Yahoo, y queda marcado en meta como respaldo.
async function erApiRates() {
  const r = await fetchTimeout("https://open.er-api.com/v6/latest/USD");
  if (!r.ok) throw new Error(`ER-API: HTTP ${r.status}`);
  const d = await r.json();
  if (!d || typeof d.rates !== "object") throw new Error("ER-API: sin rates");
  const at =
    typeof d.time_last_update_unix === "number"
      ? new Date(d.time_last_update_unix * 1000).toISOString()
      : null;
  return { rates: d.rates, at };
}

// ─── /api/prices ──────────────────────────────────────────────────────────────
// Caché corta + single-flight: mil clientes en el mismo segundo hacen
// UNA ronda de peticiones a las fuentes, no mil. 15 s de caché con
// poll de 30 s en la UI = dato siempre fresco, fuentes protegidas.
const PRICES_TTL_MS = Number(process.env.LENS_PRICES_TTL_MS) || 15_000;
let pricesCache = null; // { at: ms, payload }
let pricesInFlight = null;

async function buildPrices() {
  const sources = {};
  const asOf = {};
  const degraded = [];
  const prices = {};
  const exchangeRates = {};

  const settle = (id, entry, fresh) => {
    sources[id] = entry.source;
    asOf[id] = entry.at;
    if (!fresh) degraded.push(id);
    return entry.value;
  };

  // Crypto + commodities + divisas en paralelo, fallo aislado por activo.
  const jobs = [];

  for (const id of CRYPTO) {
    jobs.push(
      coinbasePrice(`${id}-USD`)
        .then((v) => {
          prices[id] = { usd: settle(id, remember(id, v, "coinbase"), true) };
        })
        .catch((err) => {
          console.error(err.message);
          prices[id] = { usd: settle(id, recall(id), false) };
        }),
    );
  }

  for (const [id, symbol] of Object.entries(COMMODITIES)) {
    jobs.push(
      yahooQuote(symbol)
        .then(({ price, at }) => {
          prices[id] = {
            usd: settle(id, remember(id, price, "yahoo", at), true),
          };
        })
        .catch((err) => {
          console.error(err.message);
          prices[id] = { usd: settle(id, recall(id), false) };
        }),
    );
  }

  const fxFailed = [];
  for (const [id, { symbol, invert }] of Object.entries(FX)) {
    jobs.push(
      yahooQuote(symbol)
        .then(({ price, at }) => {
          const usdRate = invert ? 1 / price : price;
          if (!isValidPrice(usdRate)) throw new Error(`FX ${id}: inválido`);
          exchangeRates[id] = {
            usdRate: settle(id, remember(id, usdRate, "yahoo", at), true),
          };
        })
        .catch((err) => {
          console.error(err.message);
          fxFailed.push(id);
        }),
    );
  }

  await Promise.all(jobs);

  // Respaldo ER-API solo para las divisas que Yahoo no dio.
  if (fxFailed.length > 0) {
    let backup = null;
    try {
      backup = await erApiRates();
    } catch (err) {
      console.error(err.message);
    }
    for (const id of fxFailed) {
      const v = backup?.rates?.[id];
      if (isValidPrice(v)) {
        exchangeRates[id] = {
          usdRate: settle(
            id,
            remember(id, v, "er-api-snapshot", backup.at),
            false,
          ),
        };
      } else {
        exchangeRates[id] = { usdRate: settle(id, recall(id), false) };
      }
    }
  }

  // Orden estable de claves, igual que siempre.
  const orderedPrices = {};
  for (const id of [...CRYPTO, ...Object.keys(COMMODITIES)]) {
    orderedPrices[id] = prices[id] ?? { usd: null };
  }
  const orderedFx = {};
  for (const id of Object.keys(FX)) {
    orderedFx[id] = exchangeRates[id] ?? { usdRate: null };
  }

  return {
    prices: orderedPrices,
    exchangeRates: orderedFx,
    fetchedAt: new Date().toISOString(),
    meta: { version: 2, sources, asOf, degraded },
  };
}

app.get("/api/prices", async (_req, res) => {
  try {
    if (pricesCache && Date.now() - pricesCache.at < PRICES_TTL_MS) {
      return res.json(pricesCache.payload);
    }
    if (!pricesInFlight) {
      pricesInFlight = buildPrices()
        .then((payload) => {
          pricesCache = { at: Date.now(), payload };
          return payload;
        })
        .finally(() => {
          pricesInFlight = null;
        });
    }
    return res.json(await pricesInFlight);
  } catch (err) {
    // buildPrices no debería lanzar (fallo aislado por activo); si algo
    // inesperado pasa, se sirve la última respuesta buena si existe.
    console.error(err);
    if (pricesCache) return res.json(pricesCache.payload);
    return res.status(502).json({ error: "precios no disponibles" });
  }
});

// ─── Historiales OHLC diarios (Yahoo server-side, sin CORS) ──────────────────
// El navegador no puede pedir el chart API de Yahoo directo (sin
// Access-Control-Allow-Origin); estos endpoints lo jalan del servidor.
const FX_HISTORY_SYMBOLS = new Set(Object.values(FX).map((f) => f.symbol));
const COMMODITY_HISTORY_SYMBOLS = new Set(Object.values(COMMODITIES));

// Serie OHLC diaria saneada: se tira la vela si algún OHLC es nulo,
// no finito o <= 0. Nunca se inventa un dato.
async function yahooChartOHLC(symbol, period1, period2) {
  const r = await fetchTimeout(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
    10_000,
  );
  if (!r.ok) throw new Error(`Yahoo ${symbol}: HTTP ${r.status}`);
  const d = await r.json();
  const result = d?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${symbol}: sin serie`);
  const ts = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0] ?? {};
  const out = { timestamps: [], open: [], high: [], low: [], close: [] };
  for (let i = 0; i < ts.length; i++) {
    const o = q.open?.[i];
    const h = q.high?.[i];
    const l = q.low?.[i];
    const c = q.close?.[i];
    if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;
    out.timestamps.push(ts[i]);
    out.open.push(o);
    out.high.push(h);
    out.low.push(l);
    out.close.push(c);
  }
  if (out.timestamps.length === 0) {
    throw new Error(`Yahoo ${symbol}: serie vacía`);
  }
  return out;
}

// Caché de historiales: la vela de hoy se mueve intradía, 5 min de
// caché es fresco de sobra para velas diarias y protege a Yahoo.
const HISTORY_TTL_MS = 5 * 60_000;
const historyCache = new Map(); // key -> { at, payload }
const historyInFlight = new Map();

function historyHandler(allowed) {
  return async (req, res) => {
    const symbol = req.query.symbol;
    if (typeof symbol !== "string" || !allowed.has(symbol)) {
      return res.status(400).json({ error: "symbol no permitido" });
    }
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days < 1) days = 365;
    if (days > 3650) days = 3650;

    const key = `${symbol}|${days}`;
    const cached = historyCache.get(key);
    if (cached && Date.now() - cached.at < HISTORY_TTL_MS) {
      return res.json(cached.payload);
    }
    try {
      if (!historyInFlight.has(key)) {
        const end = Math.floor(Date.now() / 1000);
        const start = end - (days + 2) * 86400;
        historyInFlight.set(
          key,
          yahooChartOHLC(symbol, start, end)
            .then((series) => {
              const payload = { symbol, ...series };
              historyCache.set(key, { at: Date.now(), payload });
              if (historyCache.size > 128) {
                historyCache.delete(historyCache.keys().next().value);
              }
              return payload;
            })
            .finally(() => historyInFlight.delete(key)),
        );
      }
      return res.json(await historyInFlight.get(key));
    } catch (err) {
      console.error(err.message);
      // Si Yahoo falla pero hay una serie anterior, se sirve esa
      // (historial diario: minutos de edad no cambian la historia).
      if (cached) return res.json(cached.payload);
      return res.status(502).json({ error: "historial no disponible" });
    }
  };
}

app.get("/api/fx-history", historyHandler(FX_HISTORY_SYMBOLS));
app.get("/api/commodity-history", historyHandler(COMMODITY_HISTORY_SYMBOLS));

// ─── Salud y 404 ──────────────────────────────────────────────────────────────
app.get("/api/healthz", (_req, res) => {
  res.json({
    status: "ok",
    version: 2,
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.use((_req, res) => res.status(404).json({ error: "no encontrado" }));

// ─── Arranque ─────────────────────────────────────────────────────────────────
if (require.main === module) {
  const PORT = process.env.PORT || 8080;
  const server = app.listen(PORT, () =>
    console.log(`lens-api v2 corriendo en puerto ${PORT}`),
  );
  // Apagado limpio: Render manda SIGTERM al desplegar; se terminan las
  // peticiones en curso en vez de cortarlas a la mitad.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 10_000).unref();
    });
  }
}

module.exports = app;
