import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { decodeFunctionData, erc20Abi, getAddress, zeroAddress } from "viem";
import { prepareLimitOrder, prepareLimitOrderFill, quoteLimitOrder } from "../src/limit-order-actions.js";
import { LIMIT_ORDER_CHAINS, LIMIT_ORDER_MANAGER, LIMIT_ORDER_MANAGER_ABI } from "../src/limit-order-common.js";
import { YUL_ROUTER_ADDRESS } from "../src/yul-router.js";

const sender = getAddress("0x00000C771F6176268D5A9846E0956C3eF58597A1");
const usdt = getAddress("0xdac17f958d2ee523a2206206994597c13d831ec7");
const bid = {
  chainId: "1", sellToken: usdt, buyToken: zeroAddress, sender,
  level: -1, sellAmount: "5", bestOpposingLevel: null,
};
const take = {
  chainId: "1", sellToken: usdt, buyToken: zeroAddress, sender,
  level: 0, startLevel: 0, sellAmount: "100001",
  quoteResult: { specified_token: usdt, calculated_token: zeroAddress, specified_amount: "50000", calculated_amount: "50000" },
};
afterEach(() => { (Date.now as unknown as { mockRestore?: () => void }).mockRestore?.(); });

describe("Ekubo limit order transaction encoding", () => {
  it("packs a negative signed level and bid flag, resets USDT and clears the exact manager approval", async () => {
    const result = await prepareLimitOrder(bid);
    const plan = result.execution_plan;
    expect(plan.required_capabilities).toEqual(["atomic_batch"]);
    const steps = plan.ordered_steps;
    expect(steps.map((step) => step.kind)).toEqual(["approval", "approval", "execution", "allowance_cleanup"]);
    for (const i of [0, 1, 3]) {
      const tx = steps[i]!.transaction;
      expect(tx).toMatchObject({ from: sender, to: usdt, value: "0" });
      expect(decodeFunctionData({ abi: erc20Abi, data: tx.data })).toEqual({
        functionName: "approve", args: [LIMIT_ORDER_MANAGER, i === 1 ? 5n : 0n],
      });
    }
    const tx = steps[2]!.transaction;
    expect(tx).toMatchObject({ from: sender, to: LIMIT_ORDER_MANAGER, value: "0" });
    expect(decodeFunctionData({ abi: LIMIT_ORDER_MANAGER_ABI, data: tx.data })).toEqual({
      functionName: "mintAndSet",
      args: [zeroAddress, usdt, "0x000000000000000000000000000001ffffff0000000000000000000000000005"],
    });
  });

  it("targets the same manager and keeps uint112 exact on every supported mainnet", async () => {
    const max = (1n << 112n) - 1n;
    for (const chainId of LIMIT_ORDER_CHAINS) {
      const result = await prepareLimitOrder({
        ...bid, chainId, sellToken: zeroAddress, buyToken: usdt, level: 0, sellAmount: max.toString(),
      });
      const steps = result.execution_plan.ordered_steps;
      expect(steps).toHaveLength(1);
      expect(steps[0]!.transaction).toMatchObject({ to: LIMIT_ORDER_MANAGER, value: max.toString(), chain_id: chainId });
      expect(steps[0]!.transaction.data.slice(-64)).toBe("0".repeat(36) + "f".repeat(28));
    }
  });

  it("rejects a resting size that could never settle, including overflow after rounding", () => {
    expect(() => prepareLimitOrder({ ...bid, level: -887228 })).toThrow(/int128/);
    expect(() => prepareLimitOrder({ ...bid, level: 887228 })).toThrow(/positive/);
    expect(() => prepareLimitOrder({ ...bid, sellAmount: undefined, minBuyAmount: "5", level: 887228 })).toThrow(/sell_amount/);
    expect(() => prepareLimitOrder({ ...bid, bestOpposingLevel: -2 })).toThrow(/quote_limit_order_fill/);
  });

  it("uses ascending asks for a bid, including a best level at zero", async () => {
    expect((await quoteLimitOrder({ ...bid, level: 0, bestOpposingLevel: 0 })).next_tool).toBe("quote_limit_order_fill");
    expect((await quoteLimitOrder({ ...bid, level: 0, bestOpposingLevel: 1 })).next_tool).toBe("prepare_limit_order");
  });

  it("preserves the user minimum across a partial fill and its unplaced remainder", async () => {
    const result = await prepareLimitOrderFill({ ...take, minBuyAmount: "100000" });
    expect(result.details).toMatchObject({
      minimum_buy_amount: "50000", remaining_min_buy_amount: "50000", remaining_sell_amount: "50001",
    });
    const steps = result.execution_plan.ordered_steps;
    expect(steps[2]!.transaction.to).toBe(YUL_ROUTER_ADDRESS);
    expect(decodeFunctionData({ abi: erc20Abi, data: steps[1]!.transaction.data }).args).toEqual([YUL_ROUTER_ADDRESS, 50000n]);
    expect(decodeFunctionData({ abi: erc20Abi, data: steps[3]!.transaction.data }).args).toEqual([YUL_ROUTER_ADDRESS, 0n]);
    expect(() => prepareLimitOrderFill({
      ...take, minBuyAmount: "100000", quoteResult: { ...take.quoteResult, calculated_amount: "49999" },
    })).toThrow(/proportional/);
  });

  it("matches the mined single-hop vector pinned by interface 0f959f8cc, including deadline and threshold", async () => {
    const sellToken = "0x6D8F0CD088f341d7361878fAdC870f0D3ee39D6b";
    const buyToken = "0x5587AF6850b9c11d6694026db0984Fe8F4f44246";
    const sellAmount = "100000000000000000000";
    spyOn(Date, "now").mockReturnValue((0x6b1c47fe - 60) * 1000);
    const built = await prepareLimitOrderFill({
      chainId: "1", sellToken, buyToken, sellAmount, minBuyAmount: "198004989",
      sender, deadlineMinutes: 1, startLevel: 269429, level: 269479,
      quoteResult: {
        specified_token: sellToken, calculated_token: buyToken, specified_amount: sellAmount, calculated_amount: "198999989",
      },
    });
    const mined = "0x03006D8F0CD088f341d7361878fAdC870f0D3ee39D6b5587AF6850b9c11d6694026db0984Fe8F4f442460000000000000000000000000bcd50fd00000C771F6176268D5A9846E0956C3eF58597A16b1c47fe00000000000000056bc75e2d6310000000034595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A5587AF6850b9c11d6694026db0984Fe8F4f442466D8F0CD088f341d7361878fAdC870f0D3ee39D6b041c75041ca700";
    expect(built.execution_plan.ordered_steps[1]!.transaction.data.toLowerCase()).toBe(mined.toLowerCase());
    expect(built.details).toMatchObject({ remaining_sell_amount: "0", deadline: 0x6b1c47fe });
  });

  it("rejects inconsistent, negative or empty results", () => {
    for (const [specified_amount, calculated_amount] of [["1", "0"], ["0", "1"], ["0", "0"], ["-1", "-1"]]) {
      expect(() => prepareLimitOrderFill({
        ...take, quoteResult: { ...take.quoteResult, specified_amount, calculated_amount },
      })).toThrow(/quote_result/);
    }
  });
});
