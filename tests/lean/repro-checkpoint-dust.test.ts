import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  INC_CFG_SIZE, INC_POOL_SIZE, INC_TARGET_SIZE, INC_CHECKPOINT_SIZE, INC_IX, INC_RECORD, MAGIC_INC_CFG, MAGIC_INC_TARGET, MAGIC_INC_POOL, MAGIC_INC_CHECKPOINT,
  deriveIncPool, deriveIncPoolFor, deriveIncTarget, deriveIncCheckpoint, deriveIncMintAuthority,
  parseIncentiveConfig, parseIncentiveTarget, parseIncEpochPool, parseIncReceiptCheckpoint,
  incInitIncentives, incAllocPool, incInitEpochPool, incSubmitReceipt, incClaimEpoch, incClaimIxs, incTargetCap, incWeightBound, incWeightReserveAfter, incBaseEpochMint,
  incSubmitFirst, incRewardStatus, incReceiptView, explainLeanError, type IncReader, type IncentiveTarget,
  MODULE_INS_RECEIPT_SIZE, MAGIC_INS_RECEIPT,
} from "../../src/lean/index.js";


// ---------------------------------------------------------------- the planner with per-target pools and zero caps
const K = (i: number) => new PublicKey(Buffer.alloc(32, i + 1));
const I = K(50), C = K(51), OWNER = K(56), RECEIPT = K(58), POOLK = K(60), MNT = K(55);
const TP = deriveIncTarget(I, C, POOLK);
const GEN = 1_000n, LEN = 40n;
const INSM = K(57);
const cfgB = (initMint = 12_000_000n) => { const b = Buffer.alloc(INC_CFG_SIZE); b.writeUInt32LE(MAGIC_INC_CFG, 0); MNT.toBuffer().copy(b, 8); b.writeBigUInt64LE(initMint, 104); b.writeBigUInt64LE(initMint, 120); b.writeBigUInt64LE(LEN, 128); b.writeBigUInt64LE(GEN, 136); b.writeBigUInt64LE(1n, 144); b.writeBigUInt64LE(10_000n, 160); b.writeBigUInt64LE(10_000n, 200); return b; };
const tgtB = (w: bigint, pending = 0n, act = 0n) => { const b = Buffer.alloc(INC_TARGET_SIZE); b.writeUInt32LE(MAGIC_INC_TARGET, 0); C.toBuffer().copy(b, 8); POOLK.toBuffer().copy(b, 40); INSM.toBuffer().copy(b, 72); b.writeBigUInt64LE(w, 104); b.writeBigUInt64LE(pending, 112); b.writeBigUInt64LE(act, 120); return b; };
const poolB = (e: bigint, cap: bigint) => { const b = Buffer.alloc(INC_POOL_SIZE); b.writeUInt32LE(MAGIC_INC_POOL, 0); C.toBuffer().copy(b, 8); b.writeBigUInt64LE(e, 40); b.writeBigUInt64LE(cap, 48); TP.toBuffer().copy(b, 72); return b; };
const rcB = () => { const b = Buffer.alloc(MODULE_INS_RECEIPT_SIZE); b.writeUInt32LE(MAGIC_INS_RECEIPT, 0); b.writeBigUInt64LE(4_000n, 8); POOLK.toBuffer().copy(b, 16); OWNER.toBuffer().copy(b, 48); b.writeBigUInt64LE(900n, 104); return b; };
const chain = (a: [PublicKey, Buffer][], slot: bigint): IncReader => { const m = new Map(a.map(([k, v]) => [k.toBase58(), v])); return { getAccounts: async (ks) => ks.map((k) => m.get(k.toBase58()) ?? null), getSlot: async () => slot, getRent: async (n) => 1_000 + n }; };
const bind = { program: I, cfg: C };

// A checkpoint PDA that someone pre-funded with plain lamports is a 0-byte System account: the reader returns a non-null empty
// buffer for it. The planner must still allocate the checkpoint (AllocRecord works on a pre-funded account).
test("incSubmitFirst: a pre-funded (0-byte) checkpoint PDA is not an existing checkpoint, AllocRecord is still planned", async () => {
  const slot = GEN + 2n * LEN + 30n;
  const base: [PublicKey, Buffer][] = [[C, cfgB()], [TP, tgtB(5_000n)], [RECEIPT, rcB()]];
  const dust = deriveIncCheckpoint(I, C, RECEIPT);
  const none = await incSubmitFirst(chain(base, slot), bind, { receipt: RECEIPT, targetKey: POOLK, owner: OWNER, standalone: true });
  const pre = await incSubmitFirst(chain([...base, [dust, Buffer.alloc(0)]], slot), bind, { receipt: RECEIPT, targetKey: POOLK, owner: OWNER, standalone: true });
  assert.equal(pre.status, "submit");
  assert.equal(pre.ixs.filter((i) => i.data[0] === INC_IX.AllocRecord && i.data[1] === INC_RECORD.Checkpoint).length, 1, "AllocRecord(Checkpoint) planned");
  assert.deepEqual(pre.ixs.map((i) => i.data[0]), none.ixs.map((i) => i.data[0]), "same plan as with no account at all");
});
