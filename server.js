const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

app.get("/api/healthz", (_req, res) => {
  res.json({ status: "ok" });
});

// ─── Coinbase fetch helper ────────────────────────────────────────────────────
async function coinbasePrice(pair) {
  const r = await fetch(`https://api.coinbase.com/v2/prices/${pair}/spot`);
  const d = await r.json();
  return parseFloat(d.data.amount);
}

// ─── Yahoo Finance fetch helper (commodities, sin key) ──────────────────────
// Oro GC=F, plata SI=F, WTI CL=F, cobre HG=F (futuros, USD).
// Último precio bueno en memoria: si Yahoo falla, se devuelve el
// precio anterior; si nunca hubo uno, null (la UI muestra "—").
// Nunca se devuelve un valor fijo viejo.
const YAHOO_SYMBOLS = { XAU: "GC=F", XAG: "SI=F", WTI: "CL=F", CU: "HG=F" };
const commodityCache = { XAU: null, XAG: null, WTI: null, CU: null };

async function yahooPrice(symbol) {
  const r = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=1d`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  if (!r.ok) throw new Error(`Yahoo ${symbol}: HTTP ${r.status}`);
  const d = await r.json();
  const price = d?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    throw new Error(`Yahoo ${symbol}: sin precio válido`);
  }
  return price;
}

async function commodityPrices() {
  await Promise.allSettled(
    Object.entries(YAHOO_SYMBOLS).map(async ([id, symbol]) => {
      commodityCache[id] = await yahooPrice(symbol);
    }),
  );
  // Los que fallaron conservan el último precio bueno (o null).
  return { ...commodityCache };
}

// ─── Yahoo Finance: serie OHLC diaria de divisas (server-side, sin CORS) ───
// El navegador NO puede pedir el chart API de Yahoo directo: Yahoo no
// devuelve Access-Control-Allow-Origin, así que el fetch se bloquea por
// CORS. Este endpoint lo jala del lado del servidor y lo sirve con el
// CORS de Express, para que la hoja de velas no dependa de Frankfurter
// (que tarda ~15 s por rango y a veces devuelve 520).
const FX_HISTORY_SYMBOLS = new Set([
  "USDMXN=X", "EURUSD=X", "GBPUSD=X", "USDJPY=X", "USDCAD=X",
  "USDBRL=X", "USDCHF=X", "USDCNY=X", "USDARS=X",
]);

// Serie OHLC diaria cruda de Yahoo, saneada: se tira la vela si algún
// OHLC es nulo, no finito o <= 0. Nunca se inventa un dato. El
// recorte de extremos absurdos lo hace la app después de invertir
// (el máximo invertido es el espejo del mínimo original).
async function yahooChartOHLC(symbol, period1, period2) {
  const r = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?period1=${period1}&period2=${period2}&interval=1d`,
    { headers: { "User-Agent": "Mozilla/5.0" } },
  );
  if (!r.ok) throw new Error(`Yahoo ${symbol}: HTTP ${r.status}`);
  const d = await r.json();
  const res = d?.chart?.result?.[0];
  if (!res) throw new Error(`Yahoo ${symbol}: sin serie`);
  const ts = res.timestamp ?? [];
  const q = res.indicators?.quote?.[0] ?? {};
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

app.get("/api/fx-history", async (req, res) => {
  try {
    const symbol = req.query.symbol;
    if (typeof symbol !== "string" || !FX_HISTORY_SYMBOLS.has(symbol)) {
      return res.status(400).json({ error: "symbol no permitido" });
    }
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days < 1) days = 365;
    if (days > 3650) days = 3650;
    const end = Math.floor(Date.now() / 1000);
    const start = end - (days + 2) * 86400;
    const series = await yahooChartOHLC(symbol, start, end);
    return res.json({ symbol, ...series });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: err.message });
  }
});

// ─── Yahoo Finance: serie OHLC diaria de commodities (server-side, sin CORS) ───
// Espejo de /api/fx-history para oro/plata/petróleo/cobre. La app necesita
// historia REAL de la pierna commodity: antes, sin serie del oro, dividía
// la historia de la otra pierna entre el precio en vivo y el oro quedaba
// plano en toda la historia (CHF-XAU +18% en vez de -63%; BTC-XAU +6000%
// en vez de +1780%). Futuros como los precios en vivo (GC=F etc.).
const COMMODITY_HISTORY_SYMBOLS = new Set(["GC=F", "SI=F", "CL=F", "HG=F"]);

app.get("/api/commodity-history", async (req, res) => {
  try {
    const symbol = req.query.symbol;
    if (typeof symbol !== "string" || !COMMODITY_HISTORY_SYMBOLS.has(symbol)) {
      return res.status(400).json({ error: "symbol no permitido" });
    }
    let days = parseInt(req.query.days, 10);
    if (!Number.isFinite(days) || days < 1) days = 365;
    if (days > 3650) days = 3650;
    const end = Math.floor(Date.now() / 1000);
    const start = end - (days + 2) * 86400;
    const series = await yahooChartOHLC(symbol, start, end);
    return res.json({ symbol, ...series });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: err.message });
  }
});

app.get("/api/prices", async (req, res) => {
  try {
    // ── 1. Forex — un solo fetch trae todo ───────────────────────────────────
    const fxR = await fetch("https://open.er-api.com/v6/latest/USD");
    const fx  = await fxR.json();
    const rates = fx.rates;

    // ── 3. Commodities — Yahoo Finance (chart API, sin key) ─────────────────
    // Precios reales de futuros: oro GC=F, plata SI=F, WTI CL=F, cobre
    // HG=F. Sin valores fijos: si Yahoo falla se usa el último precio
    // bueno en memoria; si nunca hubo uno, el precio es null y la UI
    // muestra "—".
    const commoditiesP = commodityPrices();

    // ── 2. Crypto — Coinbase ─────────────────────────────────────────────────
    const [btc, eth, sol, xrp, ada, doge, avax, dot] = await Promise.all([
      coinbasePrice("BTC-USD"),
      coinbasePrice("ETH-USD"),
      coinbasePrice("SOL-USD"),
      coinbasePrice("XRP-USD"),
      coinbasePrice("ADA-USD"),
      coinbasePrice("DOGE-USD"),
      coinbasePrice("AVAX-USD"),
      coinbasePrice("DOT-USD"),
    ]);
    const { XAU: xauUsd, XAG: xagUsd, WTI: wtiUsd, CU: cuUsd } =
      await commoditiesP;

    return res.json({
      prices: {
        BTC:  { usd: btc  },
        ETH:  { usd: eth  },
        SOL:  { usd: sol  },
        XRP:  { usd: xrp  },
        ADA:  { usd: ada  },
        DOGE: { usd: doge },
        AVAX: { usd: avax },
        DOT:  { usd: dot  },
        XAU:  { usd: xauUsd },
        XAG:  { usd: xagUsd },
        WTI:  { usd: wtiUsd },
        CU:   { usd: cuUsd  },
      },
      exchangeRates: {
        MXN: { usdRate: rates.MXN },
        EUR: { usdRate: rates.EUR },
        GBP: { usdRate: rates.GBP },
        JPY: { usdRate: rates.JPY },
        CAD: { usdRate: rates.CAD },
        BRL: { usdRate: rates.BRL },
        CHF: { usdRate: rates.CHF },
        CNY: { usdRate: rates.CNY },
        ARS: { usdRate: rates.ARS },
      },
      fetchedAt: new Date().toISOString(),
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`lens-api corriendo en puerto ${PORT}`));
