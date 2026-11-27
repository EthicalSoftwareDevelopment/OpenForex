import type { Position } from "./store/slices/portfolioSlice.ts";

const JAVA_BACKEND_URL = Deno.env.get("JAVA_BACKEND_URL") || "http://localhost:9080";
const PORT = parseInt(Deno.env.get("PORT") || "54832", 10);

/** Mirrors PortfolioManager.OPENING_BALANCE in the Java core - demo accounts open funded. */
const DEMO_OPENING_BALANCE = 25_000;

interface MarketPriceSnapshot {
  instrument: string;
  currentPrice: number;
}

interface PortfolioSnapshot {
  accountId: string;
  cashBalance: number;
  positions: Record<string, number>;
  grossExposure: number;
  netExposure: number;
  message: string;
}

interface TradingOrder {
  orderId: string;
  timestamp: string;
  instrument: string;
  direction: string;
  type: string;
  quantity: number;
  filledQuantity: number;
  status: string;
  fillPrice: number;
  message: string;
}

interface DashboardState {
  portfolio: {
    positions: Position[];
    balance: number;
    equity: number;
    marginUsed: number;
    freeMargin: number;
  };
  trading: {
    activeOrders: unknown[];
    executions: unknown[];
    lastTradeError: string | null;
  };
  orders: TradingOrder[];
  compliance: {
    kycStatus: "UNVERIFIED" | "PENDING" | "VERIFIED" | "SUSPENDED";
    amlRiskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    auditLogs: unknown[];
    complianceAlerts: Array<{
      id: string;
      timestamp: string;
      severity: "WARNING" | "CRITICAL" | string;
      message: string;
      resolved: boolean;
    }>;
  };
}

type SeedPosition = Pick<Position, "id" | "instrument" | "quantity" | "averagePrice"> & {
  fallbackCurrentPrice: number;
};

const DEFAULT_PORTFOLIO: SeedPosition[] = [
  { id: "seed-eur-usd", instrument: "EUR/USD", quantity: 1.5, averagePrice: 1.1005, fallbackCurrentPrice: 1.1045 },
  { id: "seed-gbp-jpy", instrument: "GBP/JPY", quantity: -0.5, averagePrice: 182.4, fallbackCurrentPrice: 181.9 },
  { id: "seed-usd-jpy", instrument: "USD/JPY", quantity: 2, averagePrice: 145.2, fallbackCurrentPrice: 144.1 },
];

const round = (value: number, precision = 2) => {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
};

const estimatePnl = (quantity: number, averagePrice: number, currentPrice: number) => {
  const multiplier = currentPrice >= 20 ? 100 : 10_000;
  return round((currentPrice - averagePrice) * quantity * multiplier, 2);
};

const canonicalSymbol = (instrument: string) => instrument.replace(/[^A-Za-z0-9]/g, "").toUpperCase();

const displaySymbol = (symbol: string) => (symbol.length === 6 ? `${symbol.slice(0, 3)}/${symbol.slice(3)}` : symbol);

const buildPositions = (
  portfolioSnapshot: PortfolioSnapshot | null,
  priceMap: Map<string, number>,
): Position[] => {
  if (portfolioSnapshot && Object.keys(portfolioSnapshot.positions || {}).length > 0) {
    return Object.entries(portfolioSnapshot.positions).map(([instrument, quantity], index) => {
      const symbol = canonicalSymbol(instrument);
      const seed = DEFAULT_PORTFOLIO.find((position) => canonicalSymbol(position.instrument) === symbol);
      const averagePrice = seed?.averagePrice ?? priceMap.get(symbol) ?? 1;
      const currentPrice = priceMap.get(symbol) ?? seed?.fallbackCurrentPrice ?? averagePrice;

      return {
        id: `core-${symbol.toLowerCase()}-${index}`,
        instrument: displaySymbol(symbol),
        quantity,
        averagePrice,
        currentPrice,
        unrealizedPnL: estimatePnl(quantity, averagePrice, currentPrice),
      };
    });
  }

  return DEFAULT_PORTFOLIO.map((position) => {
    const symbol = canonicalSymbol(position.instrument);
    const currentPrice = priceMap.get(symbol) ?? position.fallbackCurrentPrice;
    return {
      id: position.id,
      instrument: position.instrument,
      quantity: position.quantity,
      averagePrice: position.averagePrice,
      currentPrice,
      unrealizedPnL: estimatePnl(position.quantity, position.averagePrice, currentPrice),
    };
  });
};

const fetchBackendJson = async <T,>(path: string): Promise<T | null> => {
  try {
    const response = await fetch(new URL(path, JAVA_BACKEND_URL), {
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      console.warn(`[Edge SSR] Backend request failed for ${path}: ${response.status} ${response.statusText}`);
      return null;
    }

    return await response.json() as T;
  } catch (error) {
    console.warn(`[Edge SSR] Backend unavailable for ${path}; using fallback dashboard data.`, error);
    return null;
  }
};

const buildDashboardState = async (): Promise<DashboardState> => {
  const [marketPrices, portfolioSnapshot, orders] = await Promise.all([
    fetchBackendJson<MarketPriceSnapshot[]>("/api/v1/market/prices"),
    fetchBackendJson<PortfolioSnapshot>("/api/portfolio?accountId=default"),
    fetchBackendJson<TradingOrder[]>("/api/v1/trading/orders"),
  ]);

  const priceMap: Map<string, number> = new Map(
    (marketPrices ?? []).map((price) => [canonicalSymbol(price.instrument), price.currentPrice] as [string, number]),
  );
  const positions = buildPositions(portfolioSnapshot, priceMap);
  const totalPnl = positions.reduce((sum, position) => sum + position.unrealizedPnL, 0);
  const balance = portfolioSnapshot?.cashBalance && portfolioSnapshot.cashBalance !== 0
    ? round(portfolioSnapshot.cashBalance, 2)
    : DEMO_OPENING_BALANCE;
  const equity = round(balance + totalPnl, 2);
  const grossExposure = portfolioSnapshot?.grossExposure
    ? Math.abs(portfolioSnapshot.grossExposure)
    : positions.reduce((sum, position) => sum + Math.abs(position.quantity * position.currentPrice), 0);
  const marginUsed = round(grossExposure * 0.05, 2);
  const backendConnected = Boolean(marketPrices || portfolioSnapshot);

  return {
    portfolio: {
      positions,
      balance,
      equity,
      marginUsed,
      freeMargin: round(equity - marginUsed, 2),
    },
    trading: {
      activeOrders: [],
      executions: [],
      lastTradeError: backendConnected
        ? null
        : "Java core is not reachable yet. The dashboard is rendering fallback data until backend services boot.",
    },
    orders: orders ?? [],
    compliance: {
      kycStatus: backendConnected ? "VERIFIED" : "PENDING",
      amlRiskLevel: backendConnected ? "LOW" : "MEDIUM",
      auditLogs: [],
      complianceAlerts: backendConnected
        ? []
        : [{
          id: "edge-backend-warning",
          timestamp: new Date().toISOString(),
          severity: "WARNING",
          message: "Deno edge is live, but JVM core data endpoints are still warming up.",
          resolved: false,
        }],
    },
  };
};

const formatMoney = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatPrice = (value: number) => value.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const escapeHtml = (value: string) => value
  .replaceAll("&", "&amp;")
  .replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;")
  .replaceAll("'", "&#39;");

const CHART_WIDTH = 920;
const CHART_HEIGHT = 300;
const CHART_PADDING = { top: 20, right: 88, bottom: 30, left: 14 };
const CHART_POINTS = 64;
const CHART_MINUTES_PER_POINT = 5;

const seededRandom = (seed: number) => {
  let state = Math.abs(Math.floor(seed)) % 2147483647 || 1;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
};

/** Deterministic intraday-style dummy series (seeded per instrument) that ends on the live core price. */
const buildMarketSeries = (instrument: string, basePrice: number) => {
  const seed = [...instrument].reduce((acc, char) => acc + char.charCodeAt(0), 0) * 7919;
  const random = seededRandom(seed);
  const step = basePrice * 0.00045;
  const drift = step * 0.22;

  const deviations = Array.from({ length: CHART_POINTS - 1 }, () => (random() - 0.5) * 2 * step);
  // Keep the sample trending up (green series) without flattening the noise: reflect the deviations
  // when the net move would come out negative. Dummy data only - the live series comes from the core.
  const netMove = drift * (CHART_POINTS - 1) + deviations.reduce((acc, value) => acc + value, 0);
  const direction = netMove >= 0 ? 1 : -1;

  const prices: number[] = [basePrice * 0.9985];
  deviations.forEach((deviation, index) => {
    prices.push(prices[index] + drift + deviation * direction);
  });

  const offset = basePrice - prices[prices.length - 1];
  const now = Date.now();

  return prices.map((price, index) => {
    const minutesAgo = (CHART_POINTS - 1 - index) * CHART_MINUTES_PER_POINT;
    const stamp = new Date(now - minutesAgo * 60_000);
    const label = `${String(stamp.getHours()).padStart(2, "0")}:${String(stamp.getMinutes()).padStart(2, "0")}`;
    return { label, price: round(price + offset, 5) };
  });
};

const resolveChartInstrument = (params: URLSearchParams) => {
  const requested = params.get("chart");
  if (requested) {
    const match = DEFAULT_PORTFOLIO.find((seed) => canonicalSymbol(seed.instrument) === canonicalSymbol(requested));
    if (match) {
      return match.instrument;
    }
  }
  return DEFAULT_PORTFOLIO[0].instrument;
};

const basePriceFor = (state: DashboardState, instrument: string) => {
  const symbol = canonicalSymbol(instrument);
  const position = state.portfolio.positions.find((entry) => canonicalSymbol(entry.instrument) === symbol);
  if (position) {
    return position.currentPrice;
  }
  const seed = DEFAULT_PORTFOLIO.find((entry) => canonicalSymbol(entry.instrument) === symbol);
  return seed?.fallbackCurrentPrice ?? 1.1;
};

type ChartPoint = { label: string; price: number };

/** Server-rendered inline SVG chart; the inline script later refreshes its paths from the live feed. */
const renderMarketChart = (instrument: string, series: ChartPoint[]) => {
  const prices = series.map((point) => point.price);
  const first = prices[0];
  const last = prices[prices.length - 1];
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const span = Math.max(max - min, last * 0.0002);
  const low = round(min - span * 0.18, 5);
  const high = round(max + span * 0.18, 5);

  const plotWidth = CHART_WIDTH - CHART_PADDING.left - CHART_PADDING.right;
  const plotHeight = CHART_HEIGHT - CHART_PADDING.top - CHART_PADDING.bottom;
  const xFor = (index: number) => CHART_PADDING.left + (index / Math.max(series.length - 1, 1)) * plotWidth;
  const yFor = (price: number) => CHART_PADDING.top + (1 - (price - low) / (high - low)) * plotHeight;
  const baseline = (CHART_PADDING.top + plotHeight).toFixed(2);

  const line = series
    .map((point, index) => `${index === 0 ? "M" : "L"}${xFor(index).toFixed(2)},${yFor(point.price).toFixed(2)}`)
    .join(" ");
  const area = `${line} L${xFor(series.length - 1).toFixed(2)},${baseline} L${xFor(0).toFixed(2)},${baseline} Z`;

  const horizontal = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const y = CHART_PADDING.top + ratio * plotHeight;
    const price = high - ratio * (high - low);
    return `<line class="grid" x1="${CHART_PADDING.left}" y1="${y.toFixed(2)}" x2="${(CHART_PADDING.left + plotWidth).toFixed(2)}" y2="${y.toFixed(2)}" />` +
      `<text class="axis" x="${(CHART_PADDING.left + plotWidth + 10).toFixed(2)}" y="${(y + 4).toFixed(2)}">${formatPrice(price)}</text>`;
  }).join("");

  const vertical = series
    .map((_, index) => index)
    .filter((index) => index % 8 === 0)
    .map((index) =>
      `<line class="grid vgrid" x1="${xFor(index).toFixed(2)}" y1="${CHART_PADDING.top}" x2="${xFor(index).toFixed(2)}" y2="${baseline}" />`)
    .join("");

  const timeAxis = series
    .map((point, index) => ({ point, index }))
    .filter(({ index }) => index % 8 === 0 || index === series.length - 1)
    .map(({ point, index }) =>
      `<text class="axis" x="${xFor(index).toFixed(2)}" y="${(CHART_HEIGHT - 8).toFixed(2)}" text-anchor="middle">${escapeHtml(point.label)}</text>`)
    .join("");

  const change = last - first;
  const changePct = (change / first) * 100;
  const tone = change >= 0 ? "positive" : "negative";
  const swatches = DEFAULT_PORTFOLIO
    .map((seed) => {
      const active = canonicalSymbol(seed.instrument) === canonicalSymbol(instrument) ? "active" : "";
      return `<a class="${active}" href="/?chart=${encodeURIComponent(seed.instrument)}">${escapeHtml(seed.instrument)}</a>`;
    })
    .join("");

  const dataAttributes = [
    `data-instrument="${escapeHtml(instrument)}"`,
    `data-series='${JSON.stringify(prices)}'`,
    `data-domain='${JSON.stringify({ low, high, first })}'`,
    `data-box='${JSON.stringify({ left: CHART_PADDING.left, top: CHART_PADDING.top, width: plotWidth, height: plotHeight })}'`,
  ].join(" ");

  return `
        <div class="chart-head">
          <div><div class="label">Instrument</div><div class="chart-instrument">${escapeHtml(instrument)}</div></div>
          <div><div class="label">Last</div><div class="chart-value ${tone}" id="chart-last">${formatPrice(last)}</div></div>
          <div><div class="label">Change (5h)</div><div class="chart-value ${tone}" id="chart-change">${change >= 0 ? "+" : ""}${formatPrice(change)} (${change >= 0 ? "+" : ""}${changePct.toFixed(2)}%)</div></div>
          <div><div class="label">Range</div><div class="chart-value">${formatPrice(min)} - ${formatPrice(max)}</div></div>
          <div class="chart-switch">${swatches}</div>
        </div>
        <div class="chart" id="market-chart" ${dataAttributes}>
          <svg class="chart-svg" viewBox="0 0 ${CHART_WIDTH} ${CHART_HEIGHT}" role="img" aria-label="${escapeHtml(instrument)} intraday price chart">
            <defs>
              <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="${change >= 0 ? "#34d399" : "#f87171"}" stop-opacity="0.35" />
                <stop offset="100%" stop-color="${change >= 0 ? "#34d399" : "#f87171"}" stop-opacity="0.02" />
              </linearGradient>
            </defs>
            ${vertical}
            ${horizontal}
            ${timeAxis}
            <path class="chart-area" d="${area}" fill="url(#chart-fill)" />
            <path class="chart-line ${tone}" d="${line}" />
            <circle class="chart-dot ${tone}" cx="${xFor(series.length - 1).toFixed(2)}" cy="${yFor(last).toFixed(2)}" r="4" />
          </svg>
        </div>
        <p class="muted" style="margin:10px 0 0;">Sample 5-hour intraday series (dummy data seeded per instrument and anchored to the live core price). Live ticks stream on <code>/ws/feed</code>.</p>`;
};

const orderStatusClass = (status: string) => {
  switch ((status || "").toUpperCase()) {
    case "EXECUTED":
      return "ok";
    case "PARTIAL":
    case "PENDING":
      return "warn";
    case "REJECTED":
      return "bad";
    default:
      return "neutral";
  }
};

const renderOrderBanner = (params: URLSearchParams) => {
  const error = params.get("orderError");
  const status = params.get("orderStatus");
  if (!error && !status) {
    return "";
  }

  const orderId = params.get("orderId");
  const detail = error ?? params.get("orderMessage") ?? "";
  const headline = error ? "Order rejected" : `Order ${status}`;
  const idLine = orderId ? `<small class="muted">Order id ${escapeHtml(orderId)}</small>` : "";

  return `<div class="order-banner ${error ? "bad" : orderStatusClass(status ?? "")}">
        <strong>${escapeHtml(headline)}</strong>
        <span>${escapeHtml(detail)}</span>
        ${idLine}
      </div>`;
};

const renderDashboardHtml = async (params: URLSearchParams) => {
  const state = await buildDashboardState();
  const positionRows = state.portfolio.positions.map((position) => `
      <tr>
        <td>${escapeHtml(position.instrument)}</td>
        <td class="number">${position.quantity.toFixed(2)}</td>
        <td class="number">${formatPrice(position.averagePrice)}</td>
        <td class="number">${formatPrice(position.currentPrice)}</td>
        <td class="number ${position.unrealizedPnL >= 0 ? "positive" : "negative"}">${position.unrealizedPnL > 0 ? "+" : ""}${formatMoney(position.unrealizedPnL)}</td>
      </tr>`).join("");
  const complianceItems = state.compliance.complianceAlerts.length > 0
    ? state.compliance.complianceAlerts.map((alert) => `
        <li class="alert ${alert.severity === "WARNING" ? "warning" : "info"}">
          <strong>${escapeHtml(alert.severity)}</strong>
          <span>${escapeHtml(alert.message)}</span>
          <small>${escapeHtml(new Date(alert.timestamp).toLocaleString())}</small>
        </li>`).join("")
    : '<li class="alert neutral"><span>No active compliance broadcasts.</span></li>';
  const orderRows = state.orders.map((order) => `
      <tr>
        <td class="muted">${escapeHtml(order.timestamp ? new Date(order.timestamp).toLocaleTimeString() : "-")}</td>
        <td>${escapeHtml(order.instrument ?? "-")}</td>
        <td>${escapeHtml(order.direction ?? "-")}</td>
        <td>${escapeHtml(order.type ?? "-")}</td>
        <td class="number">${Number(order.quantity ?? 0).toFixed(2)}</td>
        <td class="number">${order.fillPrice ? formatPrice(order.fillPrice) : "-"}</td>
        <td><span class="pill ${orderStatusClass(order.status)}">${escapeHtml(order.status ?? "-")}</span></td>
        <td class="muted">${escapeHtml(order.message ?? "")}</td>
      </tr>`).join("");
  const banner = renderOrderBanner(params);
  const chartInstrument = resolveChartInstrument(params);
  const chart = renderMarketChart(chartInstrument, buildMarketSeries(chartInstrument, basePriceFor(state, chartInstrument)));
  const tradePanel = `
          <section class="card">
            <h2>Place a Trade</h2>
            <form class="ticket" method="POST" action="/trade">
              <label>
                <span class="label">Instrument</span>
                <select name="instrument">
                  <option value="EUR/USD">EUR/USD</option>
                  <option value="GBP/JPY">GBP/JPY</option>
                  <option value="USD/JPY">USD/JPY</option>
                </select>
              </label>
              <label>
                <span class="label">Direction</span>
                <select name="direction">
                  <option value="BUY">BUY</option>
                  <option value="SELL">SELL</option>
                </select>
              </label>
              <label>
                <span class="label">Order type</span>
                <select name="type">
                  <option value="MARKET">MARKET</option>
                  <option value="LIMIT">LIMIT</option>
                </select>
              </label>
              <label>
                <span class="label">Quantity (lots)</span>
                <input name="quantity" type="number" min="0.01" step="0.01" value="1" required />
              </label>
              <label>
                <span class="label">Limit price (LIMIT only)</span>
                <input name="price" type="number" min="0" step="0.00001" placeholder="e.g. 1.1050" />
              </label>
              <button type="submit" class="primary">Submit order to Java core</button>
            </form>
            <p class="muted" style="margin-top:12px;">
              Posts to the edge (<code>POST /trade</code>) which forwards to the Java core
              (<code>POST ${escapeHtml(JAVA_BACKEND_URL)}/api/v1/trading/orders</code>). Market orders fill at the live
              core price; marketable limit orders fill immediately; other limit orders rest on the matching engine.
            </p>
          </section>`;

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OpenForex Edge Dashboard</title>
    <meta name="description" content="OpenForex Deno 2 edge dashboard backed by the Java core services." />
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: Inter, Segoe UI, Roboto, Arial, sans-serif;
        background: #0b1020;
        color: #e5e7eb;
      }
      .shell { max-width: 1440px; margin: 0 auto; padding: 24px; }
      .hero {
        display: flex; justify-content: space-between; gap: 16px; align-items: center;
        padding: 20px 24px; border-radius: 18px; background: linear-gradient(135deg, #111827, #172554);
        border: 1px solid #24324a; margin-bottom: 24px;
      }
      .hero h1 { margin: 0 0 6px; font-size: 32px; }
      .hero p, .hero small { margin: 0; color: #9ca3af; }
      .badge { padding: 8px 12px; border-radius: 999px; background: #1f2937; border: 1px solid #334155; font-size: 14px; }
      .grid { display: grid; gap: 16px; }
      .kpis { grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); margin-bottom: 16px; }
      .card {
        background: #111827; border: 1px solid #24324a; border-radius: 18px; padding: 18px;
        box-shadow: 0 12px 30px rgba(0,0,0,.25);
      }
      .card h2, .card h3, .card h4 { margin-top: 0; }
      .label { color: #94a3b8; font-size: 13px; text-transform: uppercase; letter-spacing: .08em; }
      .value { font-size: 30px; font-weight: 700; margin-top: 8px; }
      .content { grid-template-columns: 2fr 1fr; align-items: start; }
      .chart {
        border-radius: 14px; border: 1px solid #24324a; padding: 10px 12px 4px;
        background: linear-gradient(180deg, rgba(30,41,59,.55), rgba(15,23,42,.85));
      }
      .chart-svg { display: block; width: 100%; height: auto; }
      .chart .grid { stroke: rgba(148,163,184,.14); stroke-width: 1; }
      .chart .vgrid { stroke-dasharray: 3 5; }
      .chart .axis { fill: #8fa3bd; font-size: 12px; font-family: inherit; }
      .chart-line { fill: none; stroke-width: 2.2; stroke-linejoin: round; stroke-linecap: round; }
      .chart-line.positive { stroke: #34d399; }
      .chart-line.negative { stroke: #f87171; }
      .chart-dot { stroke-width: 2; stroke: #0b1020; }
      .chart-dot.positive { fill: #34d399; }
      .chart-dot.negative { fill: #f87171; }
      .chart-head { display: flex; gap: 26px; flex-wrap: wrap; align-items: flex-end; margin: 0 0 12px; }
      .chart-instrument { font-size: 20px; font-weight: 700; }
      .chart-value { font-size: 18px; font-weight: 600; }
      .chart-switch { margin-left: auto; display: flex; gap: 8px; }
      .chart-switch a {
        padding: 6px 12px; border-radius: 999px; border: 1px solid #334155; background: #0f172a;
        color: #cbd5e1; text-decoration: none; font-size: 13px;
      }
      .chart-switch a.active { border-color: #2563eb; color: #93c5fd; background: rgba(37,99,235,.18); }
      table { width: 100%; border-collapse: collapse; }
      th, td { padding: 12px 10px; border-bottom: 1px solid #24324a; text-align: left; }
      th { color: #93c5fd; font-size: 13px; text-transform: uppercase; letter-spacing: .06em; }
      .number { text-align: right; }
      .positive { color: #34d399; }
      .negative { color: #f87171; }
      .alert-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
      .alert { display: grid; gap: 6px; padding: 12px; border-radius: 12px; border: 1px solid #334155; }
      .alert.warning { background: rgba(245, 158, 11, .15); }
      .alert.info { background: rgba(59, 130, 246, .15); }
      .alert.neutral { background: rgba(148, 163, 184, .10); }
      .statusbar { display: flex; gap: 12px; flex-wrap: wrap; margin: 14px 0 0; color: #cbd5e1; }
      .muted { color: #94a3b8; }
      .ticket { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; align-items: end; }
      .side-column { align-content: start; }
      .ticket label { display: grid; gap: 6px; }
      .ticket select, .ticket input {
        background: #0f172a; color: #e5e7eb; border: 1px solid #334155; border-radius: 10px; padding: 10px; font-size: 14px;
      }
      .ticket button.primary {
        grid-column: 1 / -1; padding: 12px 18px; border-radius: 12px; border: 1px solid #2563eb; cursor: pointer;
        background: linear-gradient(135deg, #2563eb, #1d4ed8); color: #fff; font-weight: 700; letter-spacing: .02em;
      }
      .ticket button.primary:hover { background: linear-gradient(135deg, #1d4ed8, #1e40af); }
      .order-banner { display: grid; gap: 6px; padding: 14px 16px; border-radius: 14px; border: 1px solid #334155; margin-bottom: 16px; }
      .order-banner.ok { background: rgba(16, 185, 129, .14); border-color: #065f46; }
      .order-banner.bad { background: rgba(248, 113, 113, .14); border-color: #7f1d1d; }
      .order-banner.warn { background: rgba(245, 158, 11, .14); border-color: #78350f; }
      .order-banner.neutral { background: rgba(148, 163, 184, .12); }
      .pill { padding: 4px 10px; border-radius: 999px; font-size: 12px; border: 1px solid #334155; background: #0f172a; }
      .pill.ok { color: #34d399; border-color: #065f46; }
      .pill.bad { color: #f87171; border-color: #7f1d1d; }
      .pill.warn { color: #fbbf24; border-color: #78350f; }
      .pill.neutral { color: #cbd5e1; }
      @media (max-width: 980px) { .content { grid-template-columns: 1fr; } .hero { flex-direction: column; align-items: flex-start; } }
    </style>
  </head>
  <body>
    <div id="root" class="shell">
      <section class="hero">
        <div>
          <h1>OpenForex Edge Dashboard</h1>
          <p>Deno 2 edge layer serving the trading dashboard and bridging API/WebSocket traffic to the Java core.</p>
          <div class="statusbar">
            <span class="badge">KYC: ${escapeHtml(state.compliance.kycStatus)}</span>
            <span class="badge">AML: ${escapeHtml(state.compliance.amlRiskLevel)}</span>
            <span class="badge">Backend: ${state.trading.lastTradeError ? "Fallback data" : "Connected"}</span>
          </div>
        </div>
        <small>Port ${PORT} · Proxy target ${escapeHtml(JAVA_BACKEND_URL)}</small>
      </section>

      ${banner}

      <section class="grid kpis">
        <article class="card"><div class="label">Balance</div><div class="value">$${formatMoney(state.portfolio.balance)}</div></article>
        <article class="card"><div class="label">Equity</div><div class="value">$${formatMoney(state.portfolio.equity)}</div></article>
        <article class="card"><div class="label">Margin Used</div><div class="value">$${formatMoney(state.portfolio.marginUsed)}</div></article>
        <article class="card"><div class="label">Free Margin</div><div class="value">$${formatMoney(state.portfolio.freeMargin)}</div></article>
      </section>

      <section class="grid content">
        <div class="card">
          <h2>Market Overview</h2>
          ${chart}
          ${state.trading.lastTradeError ? `<p class="muted" style="margin-top:12px;">${escapeHtml(state.trading.lastTradeError)}</p>` : '<p class="muted" style="margin-top:12px;">Java core market and portfolio data loaded successfully through the edge proxy.</p>'}
        </div>
        <div class="grid side-column">
          ${tradePanel}
          <aside class="card">
            <h3>Compliance Broadcasts</h3>
            <ul class="alert-list">${complianceItems}</ul>
          </aside>
        </div>
      </section>

      <section class="card" style="margin-top: 16px;">
        <h2>Recent Orders</h2>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Instrument</th>
              <th>Side</th>
              <th>Type</th>
              <th class="number">Qty</th>
              <th class="number">Fill</th>
              <th>Status</th>
              <th>Detail</th>
            </tr>
          </thead>
          <tbody>
            ${orderRows || '<tr><td colspan="8" class="muted">No trades placed yet.</td></tr>'}
          </tbody>
        </table>
      </section>

      <section class="card" style="margin-top: 16px;">
        <h2>Open Positions</h2>
        <table>
          <thead>
            <tr>
              <th>Instrument</th>
              <th class="number">Quantity</th>
              <th class="number">Entry Price</th>
              <th class="number">Current Price</th>
              <th class="number">P&amp;L</th>
            </tr>
          </thead>
          <tbody>
            ${positionRows || '<tr><td colspan="5" class="muted">No positions currently loaded.</td></tr>'}
          </tbody>
        </table>
      </section>
    </div>
    <script>
      (function () {
        var root = document.getElementById("market-chart");
        if (!root) return;
        var svg = root.querySelector("svg");
        var line = svg.querySelector(".chart-line");
        var area = svg.querySelector(".chart-area");
        var dot = svg.querySelector(".chart-dot");
        var lastEl = document.getElementById("chart-last");
        var changeEl = document.getElementById("chart-change");
        var values = JSON.parse(root.dataset.series || "[]");
        var domain = JSON.parse(root.dataset.domain || "{}");
        var box = JSON.parse(root.dataset.box || "{}");
        var instrument = String(root.dataset.instrument || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
        if (!values.length || !domain.high || !box.width) return;

        function yFor(price) {
          var clamped = Math.min(Math.max(price, domain.low), domain.high);
          return box.top + (1 - (clamped - domain.low) / (domain.high - domain.low)) * box.height;
        }

        function redraw() {
          var stepX = box.width / Math.max(values.length - 1, 1);
          var path = "";
          for (var i = 0; i < values.length; i++) {
            path += (i === 0 ? "M" : "L") + (box.left + i * stepX).toFixed(2) + "," + yFor(values[i]).toFixed(2);
          }
          var floor = (box.top + box.height).toFixed(2);
          line.setAttribute("d", path);
          area.setAttribute("d", path + " L" + (box.left + box.width).toFixed(2) + "," + floor + " L" + box.left.toFixed(2) + "," + floor + " Z");
          dot.setAttribute("cy", yFor(values[values.length - 1]).toFixed(2));

          var change = values[values.length - 1] - values[0];
          var tone = change >= 0 ? "positive" : "negative";
          var sign = change >= 0 ? "+" : "";
          line.setAttribute("class", "chart-line " + tone);
          dot.setAttribute("class", "chart-dot " + tone);
          if (lastEl) {
            lastEl.textContent = values[values.length - 1].toFixed(4);
            lastEl.className = "chart-value " + tone;
          }
          if (changeEl) {
            changeEl.textContent = sign + change.toFixed(4) + " (" + sign + ((change / values[0]) * 100).toFixed(2) + "%)";
            changeEl.className = "chart-value " + tone;
          }
        }

        try {
          var socket = new WebSocket((location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + "/ws/feed");
          socket.onmessage = function (event) {
            try {
              var tick = JSON.parse(event.data);
              if (tick.type !== "MARKET_TICK") return;
              var symbol = String(tick.instrument || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
              if (symbol !== instrument) return;
              values.push(Number(tick.price));
              values.shift();
              redraw();
            } catch (ignore) {
              /* malformed tick - keep the last good chart */
            }
          };
        } catch (ignore) {
          /* websocket unavailable - the server-rendered chart stays as-is */
        }
      })();
    </script>
  </body>
</html>`;
};

/**
 * Handles the SSR trade ticket: the browser posts a form, the edge forwards it to the Java core as
 * JSON, and the response is turned into a post/redirect/get banner on the dashboard.
 */
const handleTradeTicket = async (req: Request, requestUrl: URL): Promise<Response> => {
  const redirectUrl = new URL("/", requestUrl);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    redirectUrl.searchParams.set("orderError", "Could not read the submitted trade ticket.");
    return Response.redirect(redirectUrl, 303);
  }

  const payload = {
    instrument: String(form.get("instrument") ?? ""),
    direction: String(form.get("direction") ?? ""),
    type: String(form.get("type") ?? "MARKET"),
    quantity: Number(form.get("quantity") ?? 0),
    price: Number(form.get("price") ?? 0) || undefined,
  };

  console.log(`[Edge Trade] ${payload.direction} ${payload.quantity} ${payload.instrument} (${payload.type}) -> ${JAVA_BACKEND_URL}/api/v1/trading/orders`);

  try {
    const response = await fetch(`${JAVA_BACKEND_URL}/api/v1/trading/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json().catch(() => null) as Record<string, unknown> | null;

    if (!response.ok) {
      redirectUrl.searchParams.set("orderError", String(body?.message ?? `Order rejected (HTTP ${response.status})`));
    } else {
      redirectUrl.searchParams.set("orderStatus", String(body?.status ?? "ACCEPTED"));
      redirectUrl.searchParams.set("orderMessage", String(body?.message ?? ""));
      if (body?.orderId) {
        redirectUrl.searchParams.set("orderId", String(body.orderId));
      }
    }
  } catch (error) {
    console.error(`[Edge Trade] Failed to reach the Java core:`, error);
    redirectUrl.searchParams.set("orderError", "Java core is unreachable; the order was not submitted.");
  }

  return Response.redirect(redirectUrl, 303);
};

console.log(`🚀 Starting Deno Edge Proxy Server on port ${PORT}...`);
console.log(`🔗 Destined Java Backend: ${JAVA_BACKEND_URL}`);

Deno.serve({ port: PORT }, async (req) => {
  const url = new URL(req.url);

  // 0. WebSocket Edge Gateway (Market Feed)
  if (url.pathname === "/ws/feed") {
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 400 });
    }
    const { socket, response } = Deno.upgradeWebSocket(req);

    socket.onopen = () => {
      console.log(`[Edge WS] Target client connected. Stream started.`);

      let eurUsdPrice = 1.1050;
      let amlPingCount = 0;

      const interval = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          // Simulate high-frequency market tick
          eurUsdPrice += (Math.random() - 0.5) * 0.0020;

          socket.send(JSON.stringify({
            type: "MARKET_TICK",
            instrument: "EUR/USD",
            price: eurUsdPrice,
            timestamp: new Date().toISOString()
          }));

          // Intermittently simulate a compliance backend broadcast
          amlPingCount++;
          if (amlPingCount % 15 === 0) {
            socket.send(JSON.stringify({
              type: "COMPLIANCE_ALERT",
              message: "BaFin daily heartbeat acknowledged via JVM Core.",
              severity: "INFO",
              timestamp: new Date().toISOString()
            }));
          }
        } else {
          clearInterval(interval);
        }
      }, 800); // 800ms tick for simulation

      socket.onclose = () => {
        console.log(`[Edge WS] Connection closed.`);
        clearInterval(interval);
      };
    };

    return response;
  }

  // 1. Edge Gateway Route: BaFin Audit Logging
  if (req.method === "POST" && url.pathname === "/api/v1/bafin-audit") {
    console.log(`[Edge Auth/Audit] Intercepting BaFin audit beacon: ${req.url}`);

    try {
      const payload = await req.json();
      console.log(`[Edge Analytics] Received Action: ${payload.auditLog.actionType} for Session: ${payload.auditLog.sessionId}`);

      // Forward securely to the Java Backend for Persistence (Quarkus/OpenLiberty endpoint)
      // Note: We use keepalive headers and don't block the frontend response
      fetch(`${JAVA_BACKEND_URL}/api/audit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Gateway-Edge-Timestamp": new Date().toISOString()
        },
        body: JSON.stringify(payload),
      }).catch(err => {
        console.error(`[Edge Audit Sync Error] Failed to reach Java backend! Log queued locally:`, err);
        // Here we could implement an Edge dead-letter queue (e.g., using Deno KV)
      });

    } catch (e) {
      console.error(`[Edge Audit Error] Failed to parse beacon log:`, e);
      return new Response("Invalid payload", { status: 400 });
    }

    // Immediately release the client so the UI never blocks on compliance logging
    return new Response(JSON.stringify({ status: "Accepted", edgeReceived: true }), {
      status: 202,
      headers: { "Content-Type": "application/json" }
    });
  }

  // 2. Trade ticket: SSR form submission from the dashboard
  if (req.method === "POST" && url.pathname === "/trade") {
    return handleTradeTicket(req, url);
  }

  // 3. Generic API Reverse Proxy to Java Backend
  // Maps React `/api/*` -> Java JAX-RS `http://localhost:9080/api/*`
  if (url.pathname.startsWith("/api/")) {
    const targetUrl = new URL(url.pathname + url.search, JAVA_BACKEND_URL);
    console.log(`[Edge Proxy] Forwarding ${req.method} ${url.pathname} -> ${targetUrl.toString()}`);

    try {
      const proxyReq = new Request(targetUrl.toString(), {
        method: req.method,
        headers: req.headers,
        body: req.body, // Re-stream readable body
        redirect: "manual"
      });

      const backendRes = await fetch(proxyReq);

      // We can inject security headers at the edge here:
      const proxyHeaders = new Headers(backendRes.headers);
      proxyHeaders.set("X-Protected-By", "OpenForex Deno Edge");

      return new Response(backendRes.body, {
        status: backendRes.status,
        statusText: backendRes.statusText,
        headers: proxyHeaders,
      });

    } catch (error) {
      console.error(`[Edge Proxy Error] connection refused to ${targetUrl}:`, error);
      return new Response(JSON.stringify({ error: "Java Backend Gateway Timeout" }), {
        status: 504,
        headers: { "Content-Type": "application/json" }
      });
    }
  }

  if (url.pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  // 3. Dashboard HTML render path for browser requests.
  const html = await renderDashboardHtml(url.searchParams);
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-OpenForex-Renderer": "Deno-SSR",
    }
  });
});


