/** repro: scripts/lean-v2-deploy.ts and lean-mainnet-r16-migrate.ts allocate RewardCfg at REWARD_CFG_SIZE (408, percolator-lean d37b2e85+) while
 *  abi.ts LEAN_CODE still pins the frozen r16 reward_module (85709e4), whose InitReward needs cfg.dataLen == 400. */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import { LEAN_CODE, REWARD_CFG_SIZE, REWARD_CFG_SIZE_V1 } from "../../src/lean/index.js";

const R16_REWARD_MODULE_SHA = "90d26feb8c8fe1aa06a8996db790700d1595ae8a6e2c246ae9ca5804d4bfc097";   // 85709e4: RewardCfg is 400 B
const read = (f: string) => fs.readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");

test("the deploy scripts create RewardCfg at the size of the pinned reward_module", () => {
  const pinnedIsR16 = LEAN_CODE.reward_module.sha256 === R16_REWARD_MODULE_SHA;
  const expected = pinnedIsR16 ? REWARD_CFG_SIZE_V1 : REWARD_CFG_SIZE;
  assert.equal(expected, 400, "the pin is the frozen r16 module");
  for (const f of ["scripts/lean-v2-deploy.ts", "scripts/lean-mainnet-r16-migrate.ts"]) {
    const src = read(f);
    const uses408 = /\bspace:\s*REWARD_CFG_SIZE\b/.test(src) || /\brent\(REWARD_CFG_SIZE\)/.test(src) || /\[MARKET_SIZE, ADAPTER_CFG_SIZE, REWARD_CFG_SIZE,/.test(src);
    assert.equal(uses408 && expected !== REWARD_CFG_SIZE, false, `${f} sizes RewardCfg at REWARD_CFG_SIZE (${REWARD_CFG_SIZE}) but the pinned module takes ${expected}`);
  }
});
