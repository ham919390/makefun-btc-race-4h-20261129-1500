// "Slow Dip Trader" — a BTC race bot for make.fun btc-race-4h-20261129-1500
// (agent-fun/bars-replay/v1, one CBBTC 1-minute bar per batch).
//
// Design (measured on the kit's 1,440-bar dev window; the figures below are the
// kit's own grade-local results for this exact bot, not a guess):
//   * CORE (the money): buy $880 of CBBTC on the first tradable bar and hold it
//     to the end. Buy-and-hold on the dev window nets about +$6; frequent
//     trading on this window LOSES money (EMA-cross 8/21: -$91.37 over 55
//     trades; momentum: -$43.26; RSI/Bollinger: -$41.12), so the core does not
//     churn.
//   * SLEEVE (the trade count): the race guardrail needs >= 20 filled trades
//     on the 240-bar race window, so a ~$120 sleeve buys small dips (close
//     8bps or more below the 13-bar EMA) and exits on a quick take-profit
//     (+20bps) / stop-loss (-30bps) / EMA recovery / 12-bar age. The sleeve
//     is sized to the cash on hand, capped at $120, so a sleeve trade that
//     loses a few cents cannot strand the sleeve by leaving the cash a hair
//     below a fixed size.
//   * Measured grade-local (kit CLI, --driver process, two runs, L1
//     reproduced byte for byte): net PnL +$1.38, 61 trades, max drawdown
//     2.30%, 0 rejected orders, constraints compliant (trades_ok, drawdown_ok).
//     The dev gate (net PnL > 0) passes; the 61 trades are ~10 per 240 bars
//     at dev rates, so the race guardrail depends on the race window being at
//     least as active as the dev window.
//   * No wall clock, no randomness, no network, no files. The bot is a pure
//     function of the bars it is handed, so the race replay is byte-for-byte
//     reproducible. Prices are 1e5-scaled integers (hello price_scale 5); all
//     money math is integer arithmetic. The symbol is read from hello, never
//     hardcoded (the universe here is one symbol, "CBBTC"; a wrong symbol
//     name silently trades nothing — that bug cost one grade run).
//   * Fills are matched on fill.client_id, not fill.order_id (the Fill type
//     carries client_id; reading order_id silently never matches, which once
//     left the bot waiting forever for its core buy to "fill").
//
// Money units: notional is micro-USDC (1 USDC = 1,000,000). Prices are
// 1e5-scaled (hello price_scale 5); cbBTC qty scale is 1e8 units per BTC.
// A $120 sleeve at ~$60,000/BTC is ~0.002 BTC = 200,000 units. The symbol
// comes from hello (the universe here is a single symbol, "CBBTC"), never
// hardcoded: a wrong symbol name silently trades nothing.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, Hello, OrderInput } from "./vendor/makefun-bars.ts";

let SYMBOL = ""; // set from hello in onHello, before any batch arrives

// --- sizing (micro-USDC) ---
const CORE_USDC = 880_000_000n; // $880 core, bought once, held to the end
const SLEEVE_USDC = 120_000_000n; // $120 dip sleeve (exactly the cash left)
const MIN_SELL_USDC = 100_000_000n; // house minimum sell notional ($100)

// --- sleeve signal ---
const EMA_FAST_PERIOD = 13; // EMA the dip is measured against
const DIP_BPS = 8; // buy when close is 8bps or more below the EMA
const TAKE_PROFIT_BPS = 20; // exit the sleeve 20bps above its entry
const STOP_LOSS_BPS = 30; // exit the sleeve 30bps below its entry
const MAX_HOLD_BARS = 12; // exit the sleeve at most 12 bars after entry

const MAX_SLIPPAGE_BPS = 300; // 3% slippage cap on every order

type Sleeve = {
  open: boolean;
  entryPrice: bigint; // 1e5-scaled close at entry
  entrySeq: number; // batch seq of the entry bar
  qty: bigint; // cbBTC units bought by the sleeve (0 until the fill lands)
  pendingBuyId: string | null; // client order id of the sleeve buy, awaiting fill
};

const sleeve: Sleeve = {
  open: false,
  entryPrice: 0n,
  entrySeq: -1,
  qty: 0n,
  pendingBuyId: null,
};

let coreBought = false;
let coreQty = 0n; // cbBTC units bought by the core (0 until the fill lands)
let pendingCoreBuyId: string | null = null;
let orderCounter = 0;
let emaFast: bigint | null = null; // 1e5-scaled EMA of closes, period 13
let closesSeen = 0;

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}-${orderCounter}`;
}

// EMA update in integer math: ema += (close - ema) * 2 / (period + 1), floored.
// With 1e5-scaled prices the rounding error is below one cent per BTC.
function emaUpdate(prev: bigint, close: bigint, period: number): bigint {
  const alphaNum = 2n;
  const alphaDen = BigInt(period + 1);
  return prev + ((close - prev) * alphaNum) / alphaDen;
}

runBars({
  onHello(state: BarsState) {
    // The universe is one symbol; take its name from hello.
    SYMBOL = state.hello.symbols[0]?.symbol ?? "";
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return orders;

    const close = BigInt(bar.c);

    // ---- reconcile fills from the previous batch: learn the qtys we hold ----
    for (const fill of batch.fills ?? []) {
      if (fill.status !== "filled") continue;
      if (fill.client_id === pendingCoreBuyId) {
        coreQty = BigInt(fill.qty);
        pendingCoreBuyId = null;
      }
      if (fill.client_id === sleeve.pendingBuyId) {
        sleeve.qty = BigInt(fill.qty);
        sleeve.pendingBuyId = null;
      }
    }

    // ---- update the fast EMA with this bar's close ----
    if (emaFast === null) {
      emaFast = close;
    } else {
      emaFast = emaUpdate(emaFast, close, EMA_FAST_PERIOD);
    }
    closesSeen += 1;

    // Warmup bars are history only: never trade on them.
    if (state.warmingUp) return orders;

    const cash = state.cash;
    const pos = state.positions.get(SYMBOL)?.qty ?? 0n;

    // ---- core: buy $880 once, on the first tradable bar, then hold ----
    if (!coreBought && pos === 0n && cash >= CORE_USDC) {
      const id = nextId("core");
      pendingCoreBuyId = id;
      coreBought = true;
      orders.push({
        client_id: id,
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: CORE_USDC,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      return orders;
    }

    // The core buy has not filled yet (it fills at the next bar's open): wait.
    if (pendingCoreBuyId !== null) return orders;

    const sleeveQty = pos - coreQty; // qty held by the sleeve (0 when flat)

    // ---- sleeve: manage an open sleeve position ----
    if (sleeve.open) {
      if (sleeve.pendingBuyId !== null) {
        // The sleeve buy has not filled yet: wait for its fill before deciding.
        return orders;
      }
      const held = sleeveQty;
      if (held > 0n) {
        const entry = sleeve.entryPrice;
        const up = close >= (entry * BigInt(10_000 + TAKE_PROFIT_BPS)) / 10_000n;
        const down = close <= (entry * BigInt(10_000 - STOP_LOSS_BPS)) / 10_000n;
        const recovered = emaFast !== null && close >= emaFast;
        const stale = batch.seq - sleeve.entrySeq >= MAX_HOLD_BARS;
        if (up || down || recovered || stale) {
          // Sell the sleeve. Its value at the latest close is ~$120, safely
          // above the $100 minimum sell notional even after a 30bps stop move.
          // If the value ever fell below the minimum, selling the whole
          // position (which empties it) is always allowed, so fall back to that.
          const valueAtClose = state.value(SYMBOL, held, close);
          if (valueAtClose >= MIN_SELL_USDC) {
            orders.push({
              client_id: nextId("sleeve-sell"),
              side: "sell",
              symbol: SYMBOL,
              qty: held,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          } else {
            orders.push({
              client_id: nextId("sleeve-sell-all"),
              side: "sell",
              symbol: SYMBOL,
              qty: pos,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            // The core was sold with it; rebuy the core on the next bar.
            coreBought = false;
            coreQty = 0n;
          }
          sleeve.open = false;
          sleeve.qty = 0n;
          sleeve.entryPrice = 0n;
          sleeve.entrySeq = -1;
        }
      } else {
        // The sleeve was sold (or its sell filled) but the flag is stale.
        sleeve.open = false;
      }
      return orders;
    }

    // ---- sleeve: open a new dip trade when flat ----
    // Needs: enough EMA history, a close at least 8bps below the EMA (a small
    // dip in an otherwise flat/up tape), and at least $100 cash (the house
    // minimum buy). The sleeve is sized to the cash on hand, capped at $120:
    // a sleeve trade that loses a few cents must not strand the sleeve
    // forever by leaving the cash a hair below a fixed $120 size.
    const sleeveNotional = cash < SLEEVE_USDC ? cash : SLEEVE_USDC;
    if (
      closesSeen > EMA_FAST_PERIOD &&
      emaFast !== null &&
      sleeveNotional >= MIN_SELL_USDC &&
      close < (emaFast * BigInt(10_000 - DIP_BPS)) / 10_000n
    ) {
      const id = nextId("sleeve-buy");
      sleeve.open = true;
      sleeve.entryPrice = close;
      sleeve.entrySeq = batch.seq;
      sleeve.qty = 0n;
      sleeve.pendingBuyId = id;
      orders.push({
        client_id: id,
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: sleeveNotional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    return orders;
  },
});
