import { timingSafeEqual } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createMcpAuthorization } from "../src/adapters/mcp/auth.js";

vi.mock("node:crypto", { spy: true });

it("compares fixed-size digests with timingSafeEqual for valid and wrong-length credentials", () => {
  const token = "synthetic-mcp-test-token-for-local-tests";
  const authorize = createMcpAuthorization({ bearerToken: token });
  const compare = vi.mocked(timingSafeEqual);
  compare.mockClear();

  for (const [authorization, status] of [[token, undefined], [`Bearer ${token}`, undefined], ["wrong", 401]] as const) {
    expect(authorize(new Request("http://localhost/mcp", { headers: { authorization } }))).toBe(status);
  }

  expect(compare).toHaveBeenCalledTimes(3);
  for (const [expected, supplied] of compare.mock.calls) {
    expect(expected.byteLength).toBe(32);
    expect(supplied.byteLength).toBe(32);
  }
});
