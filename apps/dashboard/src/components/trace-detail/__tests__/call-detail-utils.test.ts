import { describe, expect, it } from "vitest";
import { outputTokPerS } from "../call-detail-utils";

describe("outputTokPerS", () => {
  it("divides by the whole call, however late the first content arrived", () => {
    // 150 tokens whose first content came 10 ms before the end of a 2.6 s call.
    const call = { completion_tokens: 150, latency_ms: 2_603, time_to_first_token_ms: 2_593 };
    expect(outputTokPerS(call)).toBeCloseTo(57.6, 1);
  });

  it("is null without tokens or timing", () => {
    expect(outputTokPerS({ completion_tokens: 0, latency_ms: 1_000 })).toBeNull();
    expect(outputTokPerS({ completion_tokens: 10, latency_ms: null })).toBeNull();
  });
});
