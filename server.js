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
