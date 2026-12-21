import { describe, expect, it } from "vitest";
import { runFailureSummaryLine } from "./run-failure-cause.js";

describe("runFailureSummaryLine", () => {
  it("prefers the specific provider diagnostic line over the generic ACP terminal failure wrapper", () => {
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.\nAPI Error: Connection dropped (ECONNRESET).",
      }),
    ).toBe("API Error: Connection dropped (ECONNRESET).");
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.\nThe model provider reported an error.\nCompacting failed: aborted",
      }),
    ).toBe("Compacting failed: aborted");
    expect(
      runFailureSummaryLine({
        error: "ACP agent reported a terminal service failure.",
      }),
    ).toBe("ACP agent reported a terminal service failure.");
    expect(
      runFailureSummaryLine({
        error: null,
        stderrExcerpt: "first stderr line\nsecond line",
      }),
    ).toBe("first stderr line");
  });
});
