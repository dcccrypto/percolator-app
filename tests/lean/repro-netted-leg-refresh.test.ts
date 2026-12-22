/** repro: legs opened earlier in the same list by a NETTED TradeWithMatcher or a mode-1 Liquidate (#140 covers TRADE_MODE.OPEN only). */
import test from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { withdrawCollateral, trade, liquidate, tradeWithMatcher, refreshLeg, depositCollateral } from "../../src/lean/instructions.js";
import { withLegRefresh, appendLegMarkets } from "../../src/lean/refresh.js";
import { IX, MAGIC, PORTFOLIO_SIZE, PflOff, LegOff, SIDE, TRADE_MODE } from "../../src/lean/constants.js";

const pk = () => Keypair.generate().publicKey;
const P = pk(), M = pk(), dex = pk(), mint = pk(), vault = pk(), tok = pk();
const V = { dex, mint, vault };
const b58 = (k: PublicKey) => k.toBase58();

function pflBuf(legs: [PublicKey, number][]): Buffer {
  const b = Buffer.alloc(PORTFOLIO_SIZE);
  b.writeUInt32LE(MAGIC.PORTFOLIO, 0); dex.toBuffer().copy(b, PflOff.dex);
  legs.forEach(([mkt, side], i) => {
    const o = PflOff.headerSize + i * PflOff.legStride;
    b.writeUInt8(1, o + LegOff.active); b.writeUInt8(side, o + LegOff.side); mkt.toBuffer().copy(b, o + LegOff.market);
    b.writeBigUInt64LE(side === SIDE.FLAT ? 0n : 1_000_000n, o + LegOff.rawBasis);
  });
  return b;
}
function mockConn(images: Map<string, Buffer>): Connection {
  return { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map((k) => { const d = images.get(b58(k)); return d ? { data: d, owner: P, lamports: 1, executable: false } : null; }) } as unknown as Connection;
}
const opts = { percolator: P, matcher: M };
const trailing = (ix: TransactionInstruction, fixed: number) => ix.keys.slice(fixed).map((k) => `${b58(k.pubkey)}:${k.isSigner ? "s" : "-"}${k.isWritable ? "w" : "-"}`);
const ro = (k: PublicKey) => `${b58(k)}:--`;
const refreshes = (ixs: TransactionInstruction[]) => ixs.filter((i) => i.data[0] === IX.RefreshLeg).map((i) => `${b58(i.keys[1].pubkey)}:${b58(i.keys[2].pubkey)}`).sort();

const NEW_LEG_MKT = (r: { instructions: TransactionInstruction[] }, i: number, fixed: number) => trailing(r.instructions[i], fixed);

test("withLegRefresh: a NETTED TradeWithMatcher that opens a leg carries its market to a later WithdrawCollateral and a later fill", async () => {
  const mA = pk(), mB = pk(), taker = pk(), tp = pk(), lp = pk(), ctx = pk(), owner = pk();
  const conn = mockConn(new Map([[b58(tp), pflBuf([])], [b58(lp), pflBuf([])]]));
  const fill = (m: PublicKey) => tradeWithMatcher(P, { dex, takerPortfolio: tp, taker, lpPortfolio: lp, matcherProgram: M, matcherCtx: ctx, legs: [{ market: m, mode: TRADE_MODE.NETTED, takerIsLong: true, maxQty: 1n }] });
  const w = withdrawCollateral(P, V, { portfolio: tp, owner, destToken: tok, amount: 1n });
  const a = await withLegRefresh(conn, [fill(mA), w], opts);
  assert.deepEqual(NEW_LEG_MKT(a, a.instructions.length - 1, 7), [ro(mA)], "[NETTED fill, withdraw]: the withdraw carries mA");
  const b = await withLegRefresh(conn, [fill(mA), fill(mB)], opts);
  assert.ok(trailing(b.instructions[b.instructions.length - 1], 7).includes(ro(mA)), "[NETTED fill mA, NETTED fill mB]: the second fill carries mA");
});

test("withLegRefresh: a mode-1 Liquidate that gives the liquidator portfolio a leg carries that market to a later WithdrawCollateral of it", async () => {
  const mA = pk(), victim = pk(), liqPfl = pk(), liqOwner = pk();
  const conn = mockConn(new Map([[b58(victim), pflBuf([[mA, SIDE.LONG]])], [b58(liqPfl), pflBuf([])]]));
  const liq = liquidate(P, V, { market: mA, portfolio: victim, liquidatorToken: tok, mode: 1, reqQty: 0n, liqPortfolio: liqPfl, liqOwner });
  const w = withdrawCollateral(P, V, { portfolio: liqPfl, owner: liqOwner, destToken: tok, amount: 1n });
  const r = await withLegRefresh(conn, [liq, w], opts);
  assert.deepEqual(NEW_LEG_MKT(r, r.instructions.length - 1, 7), [ro(mA)]);
});
