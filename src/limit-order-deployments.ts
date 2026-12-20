import { getAddress, parseAbi } from "viem";

// Interface mainnet deployments. A router deployment alone does not imply a
// usable book, manager and depth lens (in particular on MegaETH).
export const LIMIT_ORDER_CHAINS = [
  "1", "10", "56", "100", "130", "137", "143", "480", "4663", "8453",
  "42161", "57073", "99901",
] as const;
export const LIMIT_ORDER_BOOK = getAddress("0x4595274Bb18Aaa81FEFCF9e4dbCB018dd0D4b05A");
export const LIMIT_ORDER_MANAGER = getAddress("0xdd44796A7334fac01130DA54eb436F840f40Ec25");
export const LIMIT_ORDER_LENS = getAddress("0xBd22604F2714A24646a583AFf3B2Ffc88d15e6d6");

export const LIMIT_ORDER_MANAGER_ABI = parseAbi([
  "function mintAndSet(address token0,address token1,bytes32 params) payable returns (uint256 id)",
  "function cancel(uint256 id,address token0,address token1,bool isToken1,address recipient) payable returns (uint128 refund,uint128 proceeds)",
  "function collect(uint256 id,address token0,address token1,bool isToken1,address recipient) payable returns (uint128 proceeds)",
  "function getOrderInfo(uint256 id,address token0,address token1,bool isToken1) view returns (int24 level,uint112 unfilled,uint256 proceeds)",
  "function ownerOf(uint256 id) view returns (address owner)",
]);
export const LIMIT_ORDER_LENS_ABI = parseAbi([
  "struct LevelDepth { int24 level; uint112 remaining; uint112 queued; }",
  "function getDepthInRange(address token0,address token1,bool isToken1,int24 startLevel,int24 limitLevel,uint256 maxLevels) view returns (LevelDepth[] levels)",
]);

export const LIMIT_ORDER_DEPLOYMENT_COMMIT = "47a26ec6572faa1336947ced5850e745fd3c6b84";
const bookAbi = parseAbi([
  "function sload() view",
  "function tload() view",
  "function forwarded_2374103877(bytes32 original)",
]);

// The standalone broadcasts on BNB and Robinhood deployed the manager after
// DeployAll had already installed both the book and its lens.
export function limitOrderDeployments(chainId: string) {
  if (!LIMIT_ORDER_CHAINS.some((id) => id === chainId)) return [];
  const managerScript = chainId === "56" || chainId === "4663" ? "DeployLimitOrders" : "DeployManagers";
  return [
    { name: "LimitOrders", address: LIMIT_ORDER_BOOK, abi: bookAbi, source: "src/LimitOrders.sol", script: "DeployAll" },
    { name: "LimitOrdersManager", address: LIMIT_ORDER_MANAGER, abi: LIMIT_ORDER_MANAGER_ABI,
      source: "src/LimitOrdersManager.sol", script: managerScript },
    { name: "LimitOrdersDataFetcher", address: LIMIT_ORDER_LENS, abi: LIMIT_ORDER_LENS_ABI,
      source: "src/lens/LimitOrdersDataFetcher.sol", script: "DeployAll" },
  ];
}
