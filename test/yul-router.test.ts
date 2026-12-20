import { describe, expect, it } from "bun:test";
import {
  encodeQuoteCalldata as sdk08EncodeQuoteCalldata,
  encodeRoute as sdk08EncodeRoute,
  encodeRoutes as sdk08EncodeRoutes,
} from "@ekubo/yul-router-sdk";
import { decodeFunctionData, erc20Abi, size } from "viem";
import {
  encodePoolBalanceUpdate,
  encodeQuoteCalldata,
  encodeRoute,
  encodeRoutes,
  encodeSignedSwapMeta,
  type EvmQuoterQuote,
  generateCalldata,
  generateQuoteCalldata,
  MAX_HOP_LENGTH,
  MAX_LIMIT_ORDER_LEVEL,
  MAX_MULTIHOP_LENGTH,
  MIN_CALCULATED_AMOUNT_THRESHOLD,
  MIN_LIMIT_ORDER_LEVEL,
  prepareSwapFromQuote,
  quoterNodeToHop,
  YUL_ROUTER_ABI,
  YUL_ROUTER_ADDRESS,
} from "../src/yul-router.js";

const token0 = "0x0000000000000000000000000000000000000000" as const;
const token1 = "0x1111111111111111111111111111111111111111" as const;
const token2 = "0x2222222222222222222222222222222222222222" as const;
const extension = "0x3333333333333333333333333333333333333333" as const;
const adapter = "0x4444444444444444444444444444444444444444" as const;
const limitOrders = "0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A" as const;
const config =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as const;
const extensionConfig =
  "0x3333333333333333333333333333333333333333000000000000000000000000" as const;

describe("YUL_ROUTER_ADDRESS", () => {
  it("exports the live Hop-Type-3 YulRouter deployment address", () => {
    expect(YUL_ROUTER_ADDRESS).toBe(
      "0xaFD6eBC00c04c5162E86AB0A7EF3CA3e7cB08aa6",
    );
  });
});

describe("encodeSignedSwapMeta", () => {
  it("encodes uint64 bigint nonces above the safe integer range exactly", () => {
    const nonce = 9_007_199_254_740_993n;
    const meta = encodeSignedSwapMeta({ deadline: 0, nonce });
    const decodedNonce = (BigInt(meta) >> 128n) & ((1n << 64n) - 1n);

    expect(decodedNonce).toBe(nonce);
  });

  it("rejects numeric nonce inputs at runtime", () => {
    const unsafeNumericNonce = Number(9_007_199_254_740_993n);

    expect(() =>
      encodeSignedSwapMeta({
        deadline: 0,
        nonce: unsafeNumericNonce as unknown as bigint,
      }),
    ).toThrow("nonce must be a bigint");
  });

  it("rejects bigint nonces outside uint64", () => {
    expect(() => encodeSignedSwapMeta({ deadline: 0, nonce: -1n })).toThrow(
      "nonce must fit into uint64",
    );
    expect(() =>
      encodeSignedSwapMeta({ deadline: 0, nonce: 1n << 64n }),
    ).toThrow("nonce must fit into uint64");
  });
});

describe("encodeRoute & byte-for-byte SDK parity", () => {
  it("encodes a selectorless core multihop route identically to @ekubo/yul-router-sdk", () => {
    const params = {
      specifiedToken: token0,
      calculatedToken: token2,
      specifiedAmount: 1_000_000n,
      calculatedAmountThreshold: 900_000n,
      hops: [
        { type: "core" as const, poolKey: { token0, token1, config } },
        {
          type: "core" as const,
          poolKey: { token0: token1, token1: token2, config },
          skipAhead: 3,
        },
      ],
    };
    const data = encodeRoute(params);

    expect(data.slice(0, 6)).toBe("0x0000");
    expect(data).toBe(sdk08EncodeRoute(params));
  });

  it("encodes forwarded and wrapper hop types identically to @ekubo/yul-router-sdk", () => {
    const params = {
      specifiedToken: token0,
      calculatedToken: token1,
      specifiedAmount: 1n,
      calculatedAmountThreshold: 1n,
      recipient: extension,
      deadline: 1_900_000_000,
      hops: [
        { type: "wrapper" as const, underlying: token0, wrapped: token2 },
        {
          type: "forwarded" as const,
          forwardee: extension,
          poolKey: { token0: token1, token1: token2, config },
        },
      ],
    };
    const data = encodeRoute(params);

    expect(data.slice(0, 4)).toBe("0x03");
    expect(data).toBe(sdk08EncodeRoute(params));
  });

  it("encodes opt-in partial fills in the swap control word", () => {
    const coreParams = {
      specifiedToken: token0,
      calculatedToken: token1,
      specifiedAmount: 1n,
      calculatedAmountThreshold: false as const,
      hops: [
        {
          type: "core" as const,
          poolKey: { token0, token1, config },
          skipAhead: 3,
          allowPartial: true,
        },
      ],
    };
    const forwardedParams = {
      specifiedToken: token0,
      calculatedToken: token1,
      specifiedAmount: 1n,
      calculatedAmountThreshold: false as const,
      hops: [
        {
          type: "forwarded" as const,
          forwardee: extension,
          poolKey: { token0, token1, config },
          allowPartial: true,
        },
      ],
    };
    const coreData = encodeRoute(coreParams);
    const forwardedData = encodeRoute(forwardedParams);

    expect(coreData.endsWith("80000003")).toBe(true);
    expect(forwardedData.endsWith("80000000")).toBe(true);
    expect(coreData).toBe(sdk08EncodeRoute(coreParams));
    expect(forwardedData).toBe(sdk08EncodeRoute(forwardedParams));
  });

  it("defaults forwarded hops to the pool extension and requires a nonzero forward target", () => {
    const parameters = {
      specifiedToken: token0,
      calculatedToken: token1,
      specifiedAmount: 1n,
      calculatedAmountThreshold: false,
      hops: [
        {
          type: "forwarded",
          poolKey: { token0, token1, config: extensionConfig },
        },
      ],
    } as const;
    const inferred = encodeRoute(parameters);
    const explicit = encodeRoute({
      ...parameters,
      hops: [{ ...parameters.hops[0], forwardee: extension }],
    });

    expect(inferred).toBe(explicit);
    expect(() =>
      encodeRoute({
        specifiedToken: token0,
        calculatedToken: token1,
        specifiedAmount: 1n,
        calculatedAmountThreshold: false,
        hops: [{ type: "forwarded", poolKey: { token0, token1, config } }],
      }),
    ).toThrow("forwardee or a nonzero pool extension");
    expect(() =>
      encodeRoute({
        specifiedToken: token0,
        calculatedToken: token1,
        specifiedAmount: 1n,
        calculatedAmountThreshold: false,
        hops: [
          {
            type: "forwarded",
            forwardee: token0,
            poolKey: { token0, token1, config: extensionConfig },
          },
        ],
      }),
    ).toThrow("forwardee or a nonzero pool extension");
  });

  it("encodes signed exclusive swap hops identically to @ekubo/yul-router-sdk", () => {
    const meta = encodeSignedSwapMeta({
      authorizedLocker: extension,
      deadline: 1_800_000_000,
      fee: 123,
      nonce: 456n,
    });
    const minBalanceUpdate = encodePoolBalanceUpdate(
      MIN_CALCULATED_AMOUNT_THRESHOLD,
      MIN_CALCULATED_AMOUNT_THRESHOLD,
    );
    const params = {
      specifiedToken: token0,
      calculatedToken: token1,
      specifiedAmount: 1n,
      calculatedAmountThreshold: 1n,
      hops: [
        {
          type: "signedExclusiveSwap" as const,
          poolKey: { token0, token1, config: extensionConfig },
          meta,
          minBalanceUpdate,
          signature: "0x123456" as const,
        },
      ],
    };
    const data = encodeRoute(params);

    expect(data).toContain(`04${extension.slice(2).toLowerCase()}`);
    expect(data.endsWith("00000003123456")).toBe(true);
    expect(data).toBe(sdk08EncodeRoute(params));
  });

  it("matches @ekubo/yul-router-sdk across multi-split routes and quote(bytes) wrapping", () => {
    const params = {
      specifiedToken: token0,
      calculatedToken: token2,
      calculatedAmountThreshold: 1n,
      recipient: extension,
      deadline: 0x01020304,
      multiHops: [
        {
          specifiedAmount: 1n,
          hops: [
            { type: "core" as const, poolKey: { token0, token1: token2, config } },
          ],
        },
        {
          specifiedAmount: 2n,
          hops: [
            { type: "core" as const, poolKey: { token0, token1, config } },
            {
              type: "core" as const,
              poolKey: { token0: token1, token1: token2, config },
            },
          ],
        },
      ],
    };
    const route = encodeRoutes(params);
    const quoteData = generateQuoteCalldata(params);
    const decoded = decodeFunctionData({
      abi: YUL_ROUTER_ABI,
      data: quoteData,
    });

    expect(route).toBe(sdk08EncodeRoutes(params));
    expect(generateCalldata(params)).toBe(route);
    expect(quoteData).toBe(sdk08EncodeQuoteCalldata(route));
    expect(quoteData).toBe(encodeQuoteCalldata(route));
    expect(decoded.functionName).toBe("quote");
    expect(decoded.args[0]).toBe(route);
  });

  it("enforces route complexity, mixed-exactness, threshold, and deadline invariants", () => {
    const hop = { type: "core" as const, poolKey: { token0, token1, config } };

    expect(() =>
      encodeRoutes({
        specifiedToken: token0,
        calculatedToken: token1,
        calculatedAmountThreshold: 1n,
        multiHops: [
          { specifiedAmount: 1n, hops: [hop] },
          { specifiedAmount: -1n, hops: [hop] },
        ],
      }),
    ).toThrow("mixed exact-out / exact-in");

    expect(() =>
      encodeRoutes({
        specifiedToken: token0,
        calculatedToken: token1,
        calculatedAmountThreshold: -1n,
        multiHops: [{ specifiedAmount: 1n, hops: [hop] }],
      }),
    ).toThrow("calculatedAmountThreshold sign");

    expect(() =>
      encodeRoutes({
        specifiedToken: token0,
        calculatedToken: token1,
        calculatedAmountThreshold: 1n,
        multiHops: Array.from({ length: MAX_MULTIHOP_LENGTH + 1 }, () => ({
          specifiedAmount: 1n,
          hops: [hop],
        })),
      }),
    ).toThrow("multiHops length");

    expect(() =>
      encodeRoutes({
        specifiedToken: token0,
        calculatedToken: token0,
        calculatedAmountThreshold: 1n,
        multiHops: [
          {
            specifiedAmount: 1n,
            hops: Array.from({ length: MAX_HOP_LENGTH + 1 }, () => hop),
          },
        ],
      }),
    ).toThrow("hops");

    expect(() =>
      encodeRoute({
        specifiedToken: token0,
        calculatedToken: token1,
        specifiedAmount: 1n,
        calculatedAmountThreshold: 1n,
        deadline: 0x100000000,
        hops: [hop],
      }),
    ).toThrow("deadline must fit into uint32");
  });
});

describe("limit orders hop (Hop Type 0x03)", () => {
  const book = { forwardee: extension, token0: token1, token1: token2 };
  const shared = {
    specifiedToken: token2,
    calculatedToken: token1,
    calculatedAmountThreshold: false,
  } as const;

  it("encodes the forwardee, both tokens, both levels and the flags after hop type 3", () => {
    const data = encodeRoute({
      ...shared,
      specifiedAmount: 5n,
      hops: [
        { type: "limitOrders", ...book, startLevel: -2, limitLevel: 70000 },
      ],
    });

    // header (58 bytes), specified amount (16), hop count (1), then the 68-byte hop
    const hop = data.slice(2 + 75 * 2);
    expect(hop).toBe(
      [
        "03",
        extension.slice(2),
        token1.slice(2),
        token2.slice(2),
        "fffffe",
        "011170",
        "00",
      ].join(""),
    );
    expect(size(`0x${hop}`)).toBe(68);
  });

  it("encodes the extreme levels as two's complement int24", () => {
    const data = encodeRoute({
      ...shared,
      specifiedAmount: 5n,
      hops: [
        {
          type: "limitOrders",
          ...book,
          startLevel: MIN_LIMIT_ORDER_LEVEL,
          limitLevel: MAX_LIMIT_ORDER_LEVEL,
        },
      ],
    });

    expect(MIN_LIMIT_ORDER_LEVEL).toBe(-887228);
    expect(MAX_LIMIT_ORDER_LEVEL).toBe(887228);
    expect(data.endsWith("f276440d89bc00")).toBe(true);
  });

  it("sets flag bit 0 for an opt-in partial fill", () => {
    const data = encodeRoute({
      ...shared,
      specifiedAmount: 5n,
      hops: [
        {
          type: "limitOrders",
          ...book,
          startLevel: 0,
          limitLevel: 1,
          allowPartial: true,
        },
      ],
    });

    expect(data.endsWith("00000000000101")).toBe(true);
  });

  it("restricts partial fills to single-hop paths with nonzero amounts", () => {
    const partial = {
      type: "limitOrders",
      ...book,
      startLevel: 0,
      limitLevel: 1,
      allowPartial: true,
    } as const;

    expect(() =>
      encodeRoute({
        specifiedToken: token2,
        calculatedToken: token0,
        calculatedAmountThreshold: false,
        specifiedAmount: 5n,
        hops: [partial, { type: "core", poolKey: { token0, token1, config } }],
      }),
    ).toThrow("single-hop paths with a nonzero specifiedAmount");

    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: 0n, hops: [partial] }),
    ).toThrow("single-hop paths with a nonzero specifiedAmount");
  });

  it("connects to the hops before and after it", () => {
    const data = encodeRoute({
      specifiedToken: token0,
      calculatedToken: token2,
      calculatedAmountThreshold: 1n,
      specifiedAmount: 5n,
      hops: [
        { type: "core", poolKey: { token0, token1, config } },
        // pays token1, the book's token0, so the take fills bids downwards
        { type: "limitOrders", ...book, startLevel: 3, limitLevel: -3 },
      ],
    });
    expect(size(data)).toBe(58 + 17 + 89 + 68);

    expect(() =>
      encodeRoute({
        specifiedToken: token0,
        calculatedToken: token2,
        calculatedAmountThreshold: 1n,
        specifiedAmount: 5n,
        hops: [{ type: "limitOrders", ...book, startLevel: 3, limitLevel: -3 }],
      }),
    ).toThrow("pool hop is disconnected");
  });

  it("rejects a level window that runs against the direction of the take", () => {
    const hops = (startLevel: number, limitLevel: number) =>
      [{ type: "limitOrders", ...book, startLevel, limitLevel }] as const;

    // exact input of the book's token1 receives its token0: asks, upwards
    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: 5n, hops: hops(1, 0) }),
    ).toThrow("startLevel <= limitLevel");
    // exact output of the book's token1 receives it: bids, downwards
    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: -5n, hops: hops(0, 1) }),
    ).toThrow("startLevel >= limitLevel");
    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: -5n, hops: hops(1, 0) }),
    ).not.toThrow();
    // a single level is a valid window in both directions
    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: 5n, hops: hops(4, 4) }),
    ).not.toThrow();
    expect(() =>
      encodeRoute({ ...shared, specifiedAmount: -5n, hops: hops(4, 4) }),
    ).not.toThrow();
  });

  it("rejects levels outside the book's range and non-integer levels", () => {
    const withLevels = (startLevel: number, limitLevel: number) => () =>
      encodeRoute({
        ...shared,
        specifiedAmount: 5n,
        hops: [{ type: "limitOrders", ...book, startLevel, limitLevel }],
      });

    expect(withLevels(MIN_LIMIT_ORDER_LEVEL - 1, 0)).toThrow(
      "startLevel must be an integer",
    );
    expect(withLevels(0, MAX_LIMIT_ORDER_LEVEL + 1)).toThrow(
      "limitLevel must be an integer",
    );
    expect(withLevels(0.5, 1)).toThrow("startLevel must be an integer");
    expect(withLevels(0, Number.NaN)).toThrow("limitLevel must be an integer");
  });

  it("rejects unsorted tokens and a zero forwardee", () => {
    expect(() =>
      encodeRoute({
        ...shared,
        specifiedAmount: 5n,
        hops: [
          {
            type: "limitOrders",
            forwardee: extension,
            token0: token2,
            token1,
            startLevel: 0,
            limitLevel: 1,
          },
        ],
      }),
    ).toThrow("poolKey tokens must be sorted");

    expect(() =>
      encodeRoute({
        ...shared,
        specifiedAmount: 5n,
        hops: [
          {
            type: "limitOrders",
            forwardee: token0,
            token0: token1,
            token1: token2,
            startLevel: 0,
            limitLevel: 1,
          },
        ],
      }),
    ).toThrow("limit orders hop needs a nonzero forwardee");
  });
});

describe("quoterNodeToHop & prepareSwapFromQuote with limit_orders and swap flags", () => {
  const tusd = "0x5587AF6850b9c11d6694026db0984Fe8F4f44246" as const;
  const testToken = "0x6D8F0CD088f341d7361878fAdC870f0D3ee39D6b" as const;

  it("parses limit_orders nodes and passes forwardee + allow_partial on swap nodes", () => {
    expect(
      quoterNodeToHop({
        limit_orders: {
          forwardee: limitOrders,
          token0: tusd,
          token1: testToken,
          start_level: 269_429,
          limit_level: 269_479,
          allow_partial: true,
        },
      }),
    ).toEqual({
      type: "limitOrders",
      forwardee: limitOrders,
      token0: tusd,
      token1: testToken,
      startLevel: 269_429,
      limitLevel: 269_479,
      allowPartial: true,
    });

    expect(
      quoterNodeToHop({
        swap: {
          type: "forwarded",
          pool_key: { token0, token1, config },
          sqrt_ratio_limit: "0x000000000000000000000000",
          skip_ahead: 2,
          forwardee: adapter,
          allow_partial: true,
        },
      }),
    ).toEqual({
      type: "forwarded",
      poolKey: { token0, token1, config },
      sqrtRatioLimit: 0n,
      skipAhead: 2,
      forwardee: adapter,
      allowPartial: true,
    });

    expect(() =>
      quoterNodeToHop({
        swap: {
          type: "core",
          pool_key: { token0, token1, config },
          sqrt_ratio_limit: "0x000000000000000000000000",
          skip_ahead: 0,
          forwardee: adapter,
        },
      }),
    ).toThrow("core EVM quoter swap node cannot specify forwardee");
  });

  it("prepares split and multihop routes combining limit_orders, wrapped_token, and swap hops", () => {
    const quote: EvmQuoterQuote = {
      block_number: 12_319_690,
      block_hash:
        "0xc5487c247e76ec6eb12f2fcacef4b773ab93c916b78e57d4f2c6807f5610b1f7",
      total_calculated: "954814932",
      estimated_gas_cost: 68_000,
      price_impact: 0.0004,
      splits: [
        {
          amount_specified: "300000000000000000000",
          amount_calculated: "596814932",
          route: [
            {
              limit_orders: {
                forwardee: limitOrders,
                token0: tusd,
                token1: testToken,
                start_level: 269_429,
                limit_level: 269_454,
              },
            },
          ],
        },
        {
          amount_specified: "180000000000000000000",
          amount_calculated: "358000000",
          route: [
            {
              swap: {
                type: "forwarded",
                pool_key: { token0: tusd, token1: testToken, config },
                sqrt_ratio_limit: "0x000000000000000000000000",
                skip_ahead: 0,
                forwardee: adapter,
              },
            },
          ],
        },
      ],
    };

    const prepared = prepareSwapFromQuote({
      quote,
      tokenIn: testToken,
      tokenOut: tusd,
      quoteType: "exact_input",
      amount: "480000000000000000000",
      slippageBps: 50,
      deadline: 1_800_000_600,
    });

    expect(prepared.transaction.to).toBe(YUL_ROUTER_ADDRESS);
    expect(prepared.approval?.spender).toBe(YUL_ROUTER_ADDRESS);
    expect(prepared.approval?.amount).toBe(480_000_000_000_000_000_000n);
    expect(prepared.amountIn).toBe(480_000_000_000_000_000_000n);
    expect(prepared.amountOut).toBe(954_814_932n);

    // Header (58 + 4 deadline = 62B) + split1 (17 + 68 = 85B) + split2 (17 + 109 = 126B) = 273B
    expect(size(prepared.route)).toBe(62 + 85 + 126);
    expect(prepared.route).toContain(
      `03${limitOrders.slice(2)}${tusd.slice(2)}${testToken.slice(2)}041c75041c8e00`,
    );
    expect(prepared.route).toContain(
      `01${adapter.slice(2)}${tusd.slice(2)}${testToken.slice(2)}`,
    );
  });

  it("sizes input and approval to the consumed amount on single-hop exact-input partial fills", () => {
    const partialQuote: EvmQuoterQuote = {
      block_number: 12_319_690,
      block_hash: "0xbeef",
      total_calculated: "2551000011",
      estimated_gas_cost: 48_930,
      price_impact: null,
      splits: [
        {
          amount_specified: "1286002362594789466156",
          amount_calculated: "2551000011",
          route: [
            {
              limit_orders: {
                forwardee: limitOrders,
                token0: tusd,
                token1: testToken,
                start_level: 269_429,
                limit_level: 269_479,
                allow_partial: true,
              },
            },
          ],
        },
      ],
    };

    const prepared = prepareSwapFromQuote({
      quote: partialQuote,
      tokenIn: testToken,
      tokenOut: tusd,
      quoteType: "exact_input",
      amount: "5000000000000000000000",
      slippageBps: 50,
      deadline: 1_800_000_600,
    });

    expect(prepared.amountIn).toBe(1_286_002_362_594_789_466_156n);
    expect(prepared.amountOut).toBe(2_551_000_011n);
    expect(prepared.approval?.amount).toBe(1_286_002_362_594_789_466_156n);
    const decodedApprove = decodeFunctionData({
      abi: erc20Abi,
      data: prepared.approval!.transaction.data,
    });
    expect(decodedApprove.args).toEqual([
      YUL_ROUTER_ADDRESS,
      1_286_002_362_594_789_466_156n,
    ]);
    expect(prepared.route.endsWith("041c75041ca701")).toBe(true);
  });

  it("rejects partial exact-output quotes even if allow_partial is set", () => {
    const badExactOutPartial: EvmQuoterQuote = {
      block_number: 12_319_690,
      block_hash: "0xbeef",
      total_calculated: "-1000000",
      estimated_gas_cost: 32_200,
      price_impact: null,
      splits: [
        {
          amount_specified: "-1000000",
          amount_calculated: "-1000000",
          route: [
            {
              limit_orders: {
                forwardee: limitOrders,
                token0: tusd,
                token1: testToken,
                start_level: 100,
                limit_level: 100,
                allow_partial: true,
              },
            },
          ],
        },
      ],
    };

    expect(() =>
      prepareSwapFromQuote({
        quote: badExactOutPartial,
        tokenIn: testToken,
        tokenOut: tusd,
        quoteType: "exact_output",
        amount: "5000000",
        slippageBps: 50,
        deadline: 1_800_000_600,
      }),
    ).toThrow("quote split specified total -1000000 does not match -5000000");
  });
});
