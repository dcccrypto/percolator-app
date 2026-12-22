/**
 * Pure tests for the Pyth -> oracle_adapter tooling (src/lean/pyth.ts, src/lean/pyth-keeper.ts) on REAL captured data
 * (tests/lean/fixtures/pyth-real.json: a Hermes response and two devnet PriceUpdateV2 accounts). No network.
 *
 *   npx -y tsx --test tests/lean/pyth.test.ts
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import {
  PYTH_FEED_IDS, PYTH_RECEIVER_PROGRAM_ID, PYTH_PUSH_ORACLE_PROGRAM_ID, PYTH_WORMHOLE_PROGRAM_ID, DEFAULT_PYTH_SHARD_ID,
  derivePythPriceFeedAccount, derivePythGuardianSet, derivePythConfig, derivePythTreasury, parsePythAccumulatorUpdate, pythScaleE6, trimVaaSignatures,
  planPythPost, pythUpdatePriceFeed, pythPostUpdateAtomic, parsePriceUpdateV2, adapterCrankStep, adapterPythReject, maskPythSecrets, encodedVaaAddress, classifyPythScratch, ENCODED_VAA_HEADER, type PythScratchState,
} from "../../src/lean/pyth.js";
import { freshExchangePrice, pythCrossCheck, pythCheckedSource, packInOrder, legacyTxSize, pythPostGroups, PythAdapterPusher, PythPreflightError, isMinContextSlotError } from "../../src/lean/pyth-keeper.js";
import { readOracleFeed } from "../../src/lean/parsers.js";
import { adapterCrank, adapterInit, deriveOracleAuth } from "../../src/lean/instructions.js";
import { ADAPTER_CFG_SIZE, FEED_TYPE, MAGIC, MARKET_SIZE, MktOff, AdapterOff } from "../../src/lean/constants.js";
import { QuoteKeeper, maskSecrets } from "../../src/lean/quote-keeper.js";
import type { SpotSource } from "../../src/lean/spot-source.js";

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/pyth-real.json", import.meta.url), "utf8"));
const BIN = Buffer.from(FX.hermesBinary, "base64"), FULL = Buffer.from(FX.full, "base64"), PARTIAL = Buffer.from(FX.partial, "base64");
const BTC = PYTH_FEED_IDS.BTC, ETH = PYTH_FEED_IDS.ETH;
const upd = parsePythAccumulatorUpdate(BIN);
const btcU = upd.updates.find((u) => u.feedId.toString("hex") === BTC)!, ethU = upd.updates.find((u) => u.feedId.toString("hex") === ETH)!;


function fakeMarket(o: { mark: bigint; lastOracleSlot: bigint; oracleAuth: PublicKey; oi?: bigint }): Buffer {
  const b = Buffer.alloc(MARKET_SIZE);
  b.writeUInt32LE(MAGIC.MARKET, 0);
  o.oracleAuth.toBuffer().copy(b, MktOff.oracleAuth);
  b.writeBigUInt64LE(o.mark, MktOff.markPrice); b.writeBigUInt64LE(o.lastOracleSlot, MktOff.lastOracleSlot);
  b.writeBigUInt64LE(9_000n, MktOff.maxStaleness); b.writeBigUInt64LE(100n, MktOff.maxMoveBps);
  b.writeBigUInt64LE(o.oi ?? 3_000n, MktOff.oiLong); b.writeBigUInt64LE(o.oi ?? 3_000n, MktOff.oiShort);
  return b;
}
function fakeCfg(adapter: PublicKey, cfgKey: PublicKey, market: PublicKey, perc: PublicKey, o: { feedId?: string; feed?: PublicKey; feedType?: number } = {}): Buffer {
  // exactly what InitAdapter writes for adapterInit(...) below
  const ix = adapterInit(adapter, { cfg: cfgKey, payer: PublicKey.default, percolator: perc, market, feed: o.feed ?? derivePythPriceFeedAccount(7, BTC), feedType: o.feedType ?? FEED_TYPE.PYTH_V2,
    maxFeedAge: 60n, maxConfBps: 50n, fundingBpsPerStep: 0n, feedId: Buffer.from(o.feedId ?? BTC, "hex") });
  const b = Buffer.alloc(ADAPTER_CFG_SIZE), A = AdapterOff;
  b.writeUInt32LE(MAGIC.ADAPTER, A.magic); b[A.pdaBump] = ix.data[1]; b[A.feedType] = ix.data[2]; b[A.flags] = 2;
  perc.toBuffer().copy(b, A.percProg); market.toBuffer().copy(b, A.market); ix.keys[4].pubkey.toBuffer().copy(b, A.feedAccount);
  b.writeBigUInt64LE(60n, A.maxFeedAge); b.writeBigUInt64LE(50n, A.maxConfBps); PYTH_RECEIVER_PROGRAM_ID.toBuffer().copy(b, A.feedOwner); ix.data.subarray(28, 60).copy(b, A.feedId);
  return b;
}

/** The liveness hold must not need a Hermes update: it posts nothing and cranks the price already on chain. */
test("liveness-hold while Hermes is unreachable: the crank keeps the fresh on-chain price (instead of a send failure)", async () => {
  const adapter = Keypair.generate().publicKey, cfgKey = Keypair.generate().publicKey, market = Keypair.generate().publicKey, perc = Keypair.generate().publicKey;
  const P0 = btcU.priceE6!;
  const w = { now: Number(btcU.publishTime) * 1000 + 2_000, slot: 10_000, mark: P0, lastOracleSlot: 9_990n, hermes: true };
  const onchain = Buffer.from(FULL); onchain.writeBigInt64LE(btcU.price, 73); onchain.writeBigUInt64LE(btcU.conf, 81); onchain.writeBigInt64LE(btcU.publishTime, 93); onchain.writeBigUInt64LE(150n, 125);
  let pda = PublicKey.default;
  const conn = {
    getAccountInfo: async () => ({ owner: adapter, data: fakeCfg(adapter, cfgKey, market, perc) }),
    getMultipleAccountsInfo: async () => [{ data: onchain, owner: PYTH_RECEIVER_PROGRAM_ID }],
    getAccountInfoAndContext: async () => ({ context: { slot: w.slot }, value: { data: fakeMarket({ mark: w.mark, lastOracleSlot: w.lastOracleSlot, oracleAuth: pda }) } }),
  } as unknown as Connection;
  const ex: SpotSource = { name: "coinbase", read: async (t) => ({ price: Number(P0) / 1e6, tsMs: t, fetchedMs: t }) };
  const src = pythCheckedSource({ feedId: BTC, exchanges: [ex], maxConfBps: 50n, minFetchMs: 0,
    fetchLatest: async () => { if (!w.hermes) throw new Error("Hermes 503"); return { binary: BIN, update: upd, fetchedMs: w.now }; } });
  const pusher = new PythAdapterPusher({ conn, payer: null, adapterProgram: adapter, adapterCfg: cfgKey, percolator: perc, market, feedId: BTC, source: src, now: () => w.now });
  pda = pusher.authority;
  const lines: string[] = [];
  const k = new QuoteKeeper({ conn, programId: PublicKey.default, market, oracle: null, funder: null, sources: [src], adapter: pusher, now: () => w.now, log: (l) => lines.push(l),
    config: { live: false, minIntervalMs: 0, guard: { singleSourceMaxGapBps: 1_500 } } });
  assert.equal((await k.tick()).reason, "within-threshold");   // P0 accepted as the last good spot
  w.hermes = false; w.slot = 13_990; w.now += 1_000;            // Hermes goes away; the heartbeat is due; the on-chain feed (written by someone else) is still fresh
  const r = await k.tick();
  assert.equal(r.reason, "liveness-hold", lines.join("\n"));
  assert.equal(r.kind, "push", lines.join("\n"));
  assert.equal(k.stats.sendFailures, 0);
});
