import type { ProtocolSlug } from "./protocols.js";

type Outcome = "success" | "tool_error" | "exception";

export function observeToolCallback<Args extends unknown[], Result>(
  dataset: AnalyticsEngineDataset | undefined,
  route: string | undefined,
  protocol: ProtocolSlug,
  name: string,
  run: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  if (dataset === undefined || route === undefined) return run;
  return async (...args) => {
    const start = performance.now();
    let outcome: Outcome = "exception";
    try {
      const result = await run(...args);
      outcome = (result as { isError?: boolean } | null)?.isError === true
        ? "tool_error"
        : "success";
      return result;
    } finally {
      try {
        dataset.writeDataPoint({
          indexes: [`${protocol}:${name}`],
          blobs: [route, protocol, name, outcome],
          doubles: [performance.now() - start],
        });
      } catch {
        // Telemetry must not change the result or mask the original exception.
      }
    }
  };
}
