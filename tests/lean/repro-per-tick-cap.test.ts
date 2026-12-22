/** repro: planTick keeps the top maxLiquidationsPerTick candidates BEFORE the keeper knows which of them it can serve (takeover slice, backoff), so unservable ones can hold every slot. */
import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ADL_ONE, K_ZERO, K_SCALE, SIDE, STATUS, MAGIC, PORTFOLIO_SIZE, PflOff, LegOff } from "../../src/lean/constants.js";
import { marginWithAdlFloor, deriveAdl } from "../../src/lean/core-math.js";
import {
  unsettledPnl, legNotional, simSettleLeg, simLiquidate, simLiquidationBundle,
  evaluateLeg, evaluatePortfolio, decideLiquidation, planTick, portfolioLegFilters, portfolioDexFilters,
  cloneMkt, clonePfl, DEFAULT_LIQUIDATOR_POLICY, simTakeoverCredit, planTakeoverSlice, planUnload, sliceReachBps,
  type MktState, type PflState, type LegState, type LiquidatorPolicy, type LegEval,
} from "../../src/lean/liquidator.js";

const E6 = 1_000_000n;
const $ = (n: number) => BigInt(Math.round(n * 1e6));
const key = () => Keypair.generate().publicKey.toBase58();
const SLOT = 1_000_000n;
const K5 = K_SCALE;
const R5_QTY = 13_884_000n;   // 13.884 units at $100 = $1,388.40 notional = 2 x $694.20

/** $100 market, im 10% / mm 6% / liqFee 0.5% / maxMove 1%, K at K_ZERO, 1.0 vs 1.0 open, insurance $50, no buffer. */
function mkt(o: Partial<MktState> = {}): MktState {
  return {
    key: key(), marketId: 1n, status: STATUS.ACTIVE, markPrice: 100n * E6, lastOracleSlot: SLOT - 10n, maxStaleness: 9000n,
    imBps: 1000n, mmBps: 600n, liqFeeBps: 50n, maxMoveBps: 100n, minMm: 0n, maxFrontBps: 2500n,
    realizedPool: 0n, insurance: $(50), insFronted: 0n, totalPosPnl: 0n,
    oiLong: E6, oiShort: E6, rawBasisLong: E6, rawBasisShort: E6, adlLong: ADL_ONE, adlShort: ADL_ONE, kLong: K_ZERO, kShort: K_ZERO,
    activeLegs: 2n, buffer: 0n, cumFronted: 0n, cumRepaid: 0n, cumBadDebtPaid: 0n, ...o,
  };
}
/** Move the mark by `d` quote atoms per 1.0 (positive = up), like UpdateOracle on a market with adl = ONE. */
function move(m: MktState, d: bigint): MktState { m.markPrice += d; m.kLong += d * K5; m.kShort -= d * K5; return m; }
/** The live layout: IM 2000 / MM 1000 / liqFee 50 / maxMove 5, minMm $1, insurance and buffer $694.20; a 2x short of a
 *  $694.20 portfolio opened at $100. */
function r5mkt(o: Partial<MktState> = {}): MktState {
  return mkt({ imBps: 2000n, mmBps: 1000n, liqFeeBps: 50n, maxMoveBps: 5n, minMm: E6, maxFrontBps: 5000n, insurance: $(694.2), buffer: $(694.2),
    oiLong: R5_QTY, oiShort: R5_QTY, rawBasisLong: R5_QTY, rawBasisShort: R5_QTY, ...o });
}
const marginWithFloor = (eff: bigint, mark: bigint, bps: bigint, floor: bigint) => marginWithAdlFloor(eff, 1n, 1n, mark, bps, floor);   // an unreduced side
function leg(m: MktState, side: number, raw = E6, o: Partial<LegState> = {}): LegState {
  const mm = marginWithFloor(raw, m.markPrice, m.mmBps, m.minMm), im = marginWithFloor(raw, m.markPrice, m.imBps, m.minMm);
  return { index: 0, side, market: m.key, marketId: m.marketId, rawBasis: raw, entryK: side === SIDE.LONG ? m.kLong : m.kShort, posPnl: 0n, cachedMm: mm, cachedIm: im, lastRefreshSlot: SLOT - 100n, lockedMm: mm, bankruptMark: 0, ...o };
}
/** A portfolio that deposited `deposit`: the legs' lockedMm comes out of it, the rest is free capital. */
function pfl(deposit: bigint, legs: LegState[]): PflState {
  legs.forEach((l, i) => { l.index = i; });
  const locked = legs.reduce((a, l) => a + l.lockedMm, 0n);
  return { key: key(), owner: key(), dex: "dex", capital: deposit - locked, totalLockedMm: locked, totalMm: legs.reduce((a, l) => a + l.cachedMm, 0n), totalIm: legs.reduce((a, l) => a + l.cachedIm, 0n), legs };
}
const mapOf = (...ms: MktState[]) => new Map(ms.map((m) => [m.key, m]));
const POL: LiquidatorPolicy = { ...DEFAULT_LIQUIDATOR_POLICY, exclude: new Set() };
/** mark += bps of the CURRENT mark (K moves by the price delta x K_SCALE) */
function r5move(m: MktState, bps: number): MktState { const d = (m.markPrice * BigInt(Math.round(bps * 100))) / 1_000_000n; m.markPrice += d; m.kLong += d * K5; m.kShort -= d * K5; return m; }
const r5victim = (m: MktState) => pfl($(694.2), [leg(m, SIDE.SHORT, R5_QTY)]);
const liqPf = (usd: number) => pfl($(usd), []);
const SL = { slice: true, safetyBps: 100n };

test("planTick: four at-risk legs the takeover capital cannot serve must not hold every slot against a servable fifth", () => {
  const big = r5mkt(), small = r5mkt({ marketId: 2n });
  const unservable = [1, 2, 3, 4].map(() => r5victim(big));           // 2x shorts of $694: a $30 takeover portfolio cannot take them
  const servable = pfl($(30), [leg(small, SIDE.SHORT, R5_QTY / 20n)]);   // a small short on another market
  r5move(big, 4200); r5move(small, 3650);
  const markets = mapOf(big, small), cap = liqPf(12);
  const evals = [...unservable, servable].flatMap((p) => evaluatePortfolio(p, markets, SLOT));
  const POL = { ...DEFAULT_LIQUIDATOR_POLICY, exclude: new Set<string>(), takeover: true, maxLiquidationsPerTick: 4 };
  const plan = planTick(evals, markets, POL);
  const pflOf = new Map([...unservable, servable].map((p) => [p.key, p]));
  const feasible = (x: typeof plan.liquidations[number]) => planTakeoverSlice(pflOf.get(x.eval.portfolio)!, x.eval.legIndex, markets, cap, SLOT, SL).feasible;
  const fifth = evals.find((e) => e.portfolio === servable.key)!;
  assert.equal(feasible({ eval: fifth } as never), true, "the fifth is servable on its own");
  for (const p of unservable) assert.equal(feasible({ eval: evals.find((e) => e.portfolio === p.key)! } as never), false, "the four are not (deficit-too-large)");
  assert.equal(plan.liquidations.length, 4);
  assert.ok(plan.liquidations.some((x) => x.eval.portfolio === servable.key), "the servable leg is among the planned liquidations (it is skipped: " + plan.skipped.map((x) => x.decision.reason).join(",") + ")");
});
