import { describe, expect, it, mock } from "bun:test";
import { decodeFunctionData, getAddress, maxUint256, parseAbi, toHex, zeroAddress } from "viem";
import { planTransactions } from "./plan-helpers.js";
import { EVM_HISTORY_CHAINS } from "../src/chain-support.js";
import { prepareTwammOrder, prepareTwammOrderCollection, prepareTwammOrderStop } from "../src/orders.js";
import { getTwammOrdersByOwner } from "../src/twamm-history.js";

const env = { EKUBO_API_URL: "https://bound-api.example" };
const owner = "0xcd87828f4f279d3c5fd7af531370298964b5eaab";
const input = { chainId: "1", owner };
const v2 = "0xae1430e3e089794beacba260657fcd0f0967c18a";
const oldV3 = "0xff6cf0ca6d7a30a60539acd4bb20b3df84ea0644";
const recompiledV3 = "0x9bb520b6192f71ec3d015c8a74f914f9c94bf794";
const key = {
  sell_token: "0xabc",
  buy_token: "0x0",
  fee: "0xffffffffffffffff",
  start_time: 1_800_000_000,
  end_time: 1_800_008_192,
};
const part = {
  key,
  sale_rate: ((1n << 112n) - 1n).toString(),
  last_collect_proceeds: null,
  total_amount_sold: "121999999999999999999",
  total_proceeds_withdrawn: "1000000000000000005",
  amount_sold_checkpoint: "9007199254740993",
  amount_sold_checkpoint_time: key.start_time,
};
const nft = {
  chain_id: "0x1",
  nft_address: "0x3325428adb409c239e88ca472f50b0efe00e98b4",
  token_id: toHex(maxUint256),
  orders: [part],
};
const page = {
  orders: [nft],
  pagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
};
const answer = (value: unknown) => (async () => Response.json(value)) as unknown as typeof fetch;
const history = (order: unknown) =>
  getTwammOrdersByOwner(env, input, answer({ ...page, orders: [order] }));
const badResponse = { code: "invalid_upstream_response" };

describe("getTwammOrdersByOwner", () => {
  it("queries only the configured API, preserves ids and rates, and provides wallet reads and V3 keys", async () => {
    const reverse = { ...part, key: { ...key, sell_token: "0x0", buy_token: "0xabc" } };
    const fetcher = mock(async (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe(env.EKUBO_API_URL);
      expect(new URL(url).pathname).toBe(`/twap/orders/${getAddress(owner)}`);
      expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
        chainId: "1", state: "opened", page: "2", pageSize: "1",
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.redirect).toBe("manual");
      return Response.json({
        orders: [{ ...nft, orders: [part, reverse] }],
        pagination: { page: 2, pageSize: 1, totalItems: 3, totalPages: 3 },
      });
    });
    const result = await getTwammOrdersByOwner(env, {
      ...input, state: "opened", page: 2, pageSize: 1,
    }, fetcher as unknown as typeof fetch);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.pagination.next_page).toBe(3);
    expect(result.owner).toBe(getAddress(owner));
    const [order] = result.orders;
    expect(order).toMatchObject({
      manager_version: "v3", orders_address: getAddress(nft.nft_address),
      token_id: maxUint256.toString(), state: "opened",
    });
    const [a, b] = order.orders;
    const packed = (BigInt(key.fee) << 192n) | (BigInt(key.start_time) << 64n) | BigInt(key.end_time);
    expect(a).toMatchObject({
      sell_token: getAddress(toHex(0xabcn, { size: 20 })),
      buy_token: zeroAddress,
      fee: BigInt(key.fee).toString(),
      indexed_sale_rate: part.sale_rate,
      total_amount_sold: part.total_amount_sold,
      total_proceeds_withdrawn: part.total_proceeds_withdrawn,
      amount_sold_checkpoint: part.amount_sold_checkpoint,
      amount_sold_checkpoint_time: String(key.start_time),
      order_key: { token0: zeroAddress, config: toHex(packed | (1n << 184n), { size: 32 }) },
    });
    expect(b.order_key.config).toBe(toHex(packed, { size: 32 }));
    const [bundle] = result.current_state_reads;
    expect(bundle.read_calls).toMatchObject({ chain_id: "1", block_parameter: "pending" });
    const calls = bundle.read_calls.calls;
    expect(calls.map((call) => call.id)).toEqual([order.owner_call_id, a.state_call_id, b.state_call_id]);
    expect(calls.every((call) => call.to === order.orders_address && call.include_raw)).toBe(true);
    expect(calls[0].data).toBe(`0x6352211e${nft.token_id.slice(2)}`);
    expect(calls[1].decode).toMatchObject({ function_name: "executeVirtualOrdersAndGetCurrentOrderInfo" });
    expect(calls[1].data.endsWith(a.order_key.config.slice(2))).toBe(true);
    const collection = prepareTwammOrderCollection({
      sender: owner, chainId: result.chain_id, tokenId: order.token_id,
      ordersAddress: order.orders_address, orderKeys: [a.order_key, b.order_key],
    });
    expect(collection.execution_plan.ordered_steps).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("creates orders on the same deployed V3 manager as the interface and recovers the same key", async () => {
    const original = new Set(["1", "143", "4663", "8453", "42161"]);
    for (const chainId of EVM_HISTORY_CHAINS) {
      const ordersAddress = getAddress(original.has(chainId) ? nft.nft_address : recompiledV3);
      const creation = prepareTwammOrder({
        chainId, sender: owner, sellToken: zeroAddress, buyToken: getAddress(owner), pendingTimestamp: "1000",
        orders: [{ fee: "1", startTime: "1024", endTime: "2048", amount: "10000" }],
      });
      const [mint, increase] = planTransactions(creation);
      expect(mint.to).toBe(ordersAddress);
      expect(increase.to).toBe(ordersAddress);
      const result = await getTwammOrdersByOwner(env, { owner, chainId }, answer({
        ...page, orders: [{
          chain_id: toHex(BigInt(chainId)), nft_address: ordersAddress, token_id: creation.details!.token_id,
          orders: [{
            ...part, amount_sold_checkpoint_time: 1024,
            key: { sell_token: zeroAddress, buy_token: owner, start_time: 1024, end_time: 2048, fee: "0x1" },
          }],
        }],
      }));
      const { orders_address, token_id, orders } = result.orders[0];
      const [tx] = planTransactions(prepareTwammOrderCollection({
        sender: owner, chainId, ordersAddress: orders_address, tokenId: token_id, orderKeys: [orders[0].order_key],
      }));
      expect(tx.to).toBe(ordersAddress);
      expect(increase.data.slice(10, -128)).toEqual(tx.data.slice(10));
    }
  });

  it("recognizes deployed V3 generations without substituting the preferred manager", async () => {
    for (const manager of [oldV3, recompiledV3]) {
      const result = await history({ ...nft, nft_address: manager });
      expect(result.orders[0].orders_address).toBe(getAddress(manager));
      expect(result.current_state_reads[0].read_calls.calls[1].to).toBe(getAddress(manager));
    }
  });

  it("round trips both sell directions through legacy Ethereum reads, collection and stop", async () => {
    const abi = parseAbi([
      "function executeVirtualOrdersAndGetCurrentOrderInfo(uint256,(address,address,uint64,uint256,uint256)) view returns (uint112,uint256,uint256,uint128)",
      "function collectProceeds(uint256,(address,address,uint64,uint256,uint256))",
      "function decreaseSaleRate(uint256,(address,address,uint64,uint256,uint256),uint112)",
    ]);
    const reverse = { ...part, key: { ...key, sell_token: key.buy_token, buy_token: key.sell_token } };
    const result = await history({ ...nft, nft_address: v2, orders: [part, reverse] });
    const [order] = result.orders;
    expect(order.manager_version).toBe("v2");
    const base = { sender: owner, chainId: "1", tokenId: order.token_id, ordersAddress: order.orders_address };
    const collect = planTransactions(prepareTwammOrderCollection({
      ...base, orderKeys: order.orders.map((p) => p.order_key),
    }));
    const stop = planTransactions(prepareTwammOrderStop({
      ...base, pendingTimestamp: String(key.start_time),
      orders: order.orders.map((p) => ({ orderKey: p.order_key, endTime: p.end_time, saleRate: part.sale_rate })),
    }));
    expect(stop.slice(0, 2)).toEqual(collect);
    expect(stop).toHaveLength(4);
    const token = getAddress(toHex(0xabcn, { size: 20 }));
    for (const i of [0, 1]) {
      const args = [maxUint256, [
        i === 0 ? token : zeroAddress, i === 0 ? zeroAddress : token,
        BigInt(key.fee), BigInt(key.start_time), BigInt(key.end_time),
      ]] as const;
      const read = result.current_state_reads[0].read_calls.calls[1 + i];
      for (const target of [read, collect[i], stop[i + 2]]) expect(target.to).toBe(getAddress(v2));
      expect(decodeFunctionData({ abi, data: read.data as `0x${string}` })).toEqual({
        functionName: "executeVirtualOrdersAndGetCurrentOrderInfo", args,
      });
      expect(decodeFunctionData({ abi, data: collect[i].data as `0x${string}` })).toEqual({
        functionName: "collectProceeds", args,
      });
      expect(decodeFunctionData({ abi, data: stop[i + 2].data as `0x${string}` })).toEqual({
        functionName: "decreaseSaleRate", args: [...args, BigInt(part.sale_rate)],
      });
    }
  });

  it("rejects a shared constant without a deployment, including V2 on Base and Arbitrum", async () => {
    const [split] = (await history(nft)).orders[0].orders;
    for (const [chainId, manager] of [["8453", v2], ["42161", v2], ["8453", oldV3], ["10", nft.nft_address]]) {
      await expect(getTwammOrdersByOwner(env, { owner, chainId }, answer({
        ...page, orders: [{ ...nft, chain_id: toHex(BigInt(chainId)), nft_address: manager }],
      }))).rejects.toMatchObject(badResponse);
      const args = { sender: owner, chainId, tokenId: "5", ordersAddress: manager };
      expect(() => prepareTwammOrderCollection({ ...args, orderKeys: [split.order_key] })).toThrow("orders_address");
      expect(() => prepareTwammOrderStop({
        ...args, pendingTimestamp: "0", orders: [{ orderKey: split.order_key, endTime: split.end_time, saleRate: "1" }],
      })).toThrow("orders_address");
    }
  });

  it("collects all selected splits before decreasing only active nonzero rates", async () => {
    const expired = { ...part, key: { ...key, end_time: key.end_time - 256 } };
    const stopped = { ...part, key: { ...key, fee: "1" } };
    for (const manager of [v2, oldV3, nft.nft_address, recompiledV3]) {
      const result = await history({ ...nft, nft_address: manager, orders: [expired, part, stopped] });
      const [order] = result.orders;
      const args = { sender: owner, chainId: "1", tokenId: order.token_id, ordersAddress: order.orders_address };
      const orders = order.orders.map((p) => ({
        orderKey: p.order_key, endTime: p.end_time, saleRate: p.fee === "1" ? "0" : "7",
      }));
      const pendingTimestamp = String(expired.key.end_time);
      const stop = planTransactions(prepareTwammOrderStop({ ...args, pendingTimestamp, orders }));
      expect(stop).toHaveLength(4);
      expect(stop.slice(0, 3)).toEqual(planTransactions(prepareTwammOrderCollection({
        ...args, orderKeys: orders.map((p) => p.orderKey),
      })));
      expect(stop[3].data.endsWith(stop[0].data.slice(10) + toHex(7n, { size: 32 }).slice(2))).toBe(true);
      expect(stop.every((s: { to: string }) => s.to === getAddress(manager))).toBe(true);
      expect(() => prepareTwammOrderStop({
        ...args, pendingTimestamp, orders: [{ ...orders[1], endTime: pendingTimestamp }],
      })).toThrow("end_time");
      const orderKey = orders[1].orderKey;
      expect(() => prepareTwammOrderCollection({ ...args, orderKeys: [orderKey, orderKey] })).toThrow("only once");
      for (const config of [toHex(0n, { size: 32 }), toHex(BigInt(orderKey.config) | (1n << 160n), { size: 32 })]) {
        expect(() => prepareTwammOrderCollection({ ...args, orderKeys: [{ ...orderKey, config }] })).toThrow("canonical");
      }
    }
  });

  it("groups mixed splits as opened and completed or stopped collections as closed", async () => {
    const stopped = { ...part, sale_rate: "0", last_collect_proceeds: key.start_time + 1 };
    const ended = { ...part, key: { ...key, fee: "0x1" }, last_collect_proceeds: key.end_time };
    const mixed = await history({ ...nft, orders: [part, ended] });
    expect(mixed.orders[0].state).toBe("opened");
    const value = answer({ ...page, orders: [{ ...nft, orders: [stopped, ended] }] });
    const closed = await getTwammOrdersByOwner(env, { ...input, state: "closed" }, value);
    expect(closed.orders[0].state).toBe("closed");
    await expect(getTwammOrdersByOwner(env, { ...input, state: "opened" }, value)).rejects.toMatchObject(badResponse);
  });

  it("allows an empty later page with zero upstream totals and omits empty read bundles", async () => {
    const pagination = { page: 9, pageSize: 50, totalItems: 0, totalPages: 0 };
    const result = await getTwammOrdersByOwner(env, { ...input, page: 9, pageSize: 50 },
      answer({ orders: [], pagination }));
    expect(result).toMatchObject({
      orders: [], state: "all", current_state_reads: [], pagination: { ...pagination, next_page: null },
    });
  });

  it("pages long histories across NFTs, keeping tied splits stable and state at NFT scope", async () => {
    const parts = Array.from({ length: 124 }, (_, i) => ({
      ...part, key: { ...key, fee: String(i) },
      last_collect_proceeds: i === 123 ? null : key.end_time,
    }));
    const response = (orders: typeof parts) => answer({
      orders: [{ ...nft, orders }, { ...nft, token_id: "1" }],
      pagination: { page: 1, pageSize: 2, totalItems: 3, totalPages: 2 },
    });
    const query = { ...input, pageSize: 2 };
    const first = await getTwammOrdersByOwner(env, query, response(parts));
    expect(first.pagination).toMatchObject({ next_split_offset: 100, splits_in_page: 125, next_page: null });
    expect(first.orders).toHaveLength(1);
    expect(first.orders[0]).toMatchObject({ split_count: 124, split_offset: 0, state: "opened" });
    expect(first.current_state_reads[0].read_calls.calls).toHaveLength(101);
    const later = await getTwammOrdersByOwner(env, { ...query, splitOffset: first.pagination.next_split_offset! },
      response([...parts].reverse()));
    expect(later.pagination).toMatchObject({ next_split_offset: null, next_page: 2 });
    expect(later.orders[0]).toMatchObject({ split_count: 124, split_offset: 100, state: "opened" });
    expect(later.orders[1]).toMatchObject({ split_count: 1, split_offset: 0, token_id: "1" });
    expect(later.current_state_reads[0].read_calls.calls).toHaveLength(27);
    const all = [...first.orders[0].orders, ...later.orders[0].orders];
    expect(all.map((part) => part.fee)).toEqual(parts.map((part) => part.key.fee).reverse());
    expect(new Set(all.map((part) => part.state_call_id)).size).toBe(124);
  });

  it("rejects invalid requests before fetching", async () => {
    const never = mock(() => { throw new Error("unexpected fetch"); });
    for (const invalid of [
      { owner: zeroAddress }, { owner: "0x1" }, { owner: owner.replace("cd", "Cd") },
      { chainId: "11155111" }, { chainId: "0" }, { state: "wrong" as "closed" },
      { splitOffset: -1 }, { splitOffset: 0.5 }, { page: 0 }, { page: Number.MAX_SAFE_INTEGER }, { pageSize: 51 }, { pageSize: 1.5 },
    ]) {
      await expect(getTwammOrdersByOwner(env, { ...input, ...invalid }, never as unknown as typeof fetch))
        .rejects.toMatchObject({ code: "chainId" in invalid ? "unsupported_chain" : "invalid_input" });
    }
    expect(never).not.toHaveBeenCalled();
  });

  it("rejects invalid deployments, cross-chain results, duplicate keys and unsafe quantities", async () => {
    for (const bad of [
      { chain_id: "0xa" }, { nft_address: owner }, { token_id: toHex(1n << 256n) },
      { orders: [] }, { orders: [part, part] }, { orders: Array(101).fill(part) },
    ]) {
      await expect(history({ ...nft, ...bad })).rejects.toMatchObject(badResponse);
    }
    for (const bad of [
      { sale_rate: (1n << 112n).toString() }, { sale_rate: 1 }, { total_amount_sold: "-1" },
      { key: { ...key, fee: toHex(1n << 64n) } }, { key: { ...key, buy_token: key.sell_token } },
      { key: { ...key, sell_token: toHex(1n << 160n) } }, { key: { ...key, end_time: key.start_time } },
      { amount_sold_checkpoint_time: key.end_time + 1 }, { amount_sold_checkpoint: undefined },
    ]) {
      await expect(history({ ...nft, orders: [{ ...part, ...bad }] })).rejects.toMatchObject(badResponse);
    }
    for (const manager of [nft.nft_address, oldV3, v2]) {
      await expect(getTwammOrdersByOwner(env, { owner, chainId: "10" }, answer({
        ...page, orders: [{ ...nft, chain_id: "0xa", nft_address: manager }],
      }))).rejects.toMatchObject(badResponse);
    }
  });

  it("rejects mismatched or incomplete pages", async () => {
    for (const bad of [
      {}, { ...page, orders: [] }, { ...page, pagination: { ...page.pagination, page: 2 } },
      { ...page, pagination: { ...page.pagination, pageSize: 11 } },
      { ...page, pagination: { ...page.pagination, totalPages: 3 } },
      { orders: [nft, nft], pagination: { ...page.pagination, totalItems: 2 } },
    ]) {
      await expect(getTwammOrdersByOwner(env, input, answer(bad))).rejects.toMatchObject(badResponse);
    }
  });

  it("returns typed, sanitized timeout, HTTP, network and malformed response errors", async () => {
    const secret = "do-not-echo-this";
    const cases = [
      ["upstream_error", async () => new Response(secret, { status: 500, statusText: secret })],
      ["upstream_error", async () => { throw new TypeError(secret); }],
      ["upstream_timeout", async () => { throw new DOMException(secret, "TimeoutError"); }],
      ["upstream_timeout", async () => { throw new DOMException(secret, "AbortError"); }],
      ["invalid_upstream_response", async () => new Response(secret)],
    ] as const;
    for (const [code, fetcher] of cases) {
      const error = await getTwammOrdersByOwner(env, input, fetcher as unknown as typeof fetch).catch((e) => e);
      expect(error).toMatchObject({ code });
      expect(error.message).not.toContain(secret);
      expect(error.details).toEqual(code === "upstream_timeout" ? { retryable: true } : undefined);
    }
  });
});
