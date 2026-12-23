import { describe, expect, it } from "vitest";
import { parseStage41142Arguments } from "../../../scripts/stage-4-11-4-2-arguments";

describe("parseStage41142Arguments", () => {
  it.each([
    ["--approve-one-time"],
    ["--approver-actor-ref", "actor:123"],
    ["--approve-one-time", "--approver-actor-ref", "actor:123"],
  ])("rejects the retired arbitrary-actor continuation path (%j)", (...args) => {
    expect(() => parseStage41142Arguments(args))
      .toThrow("arbitrary actor references are not accepted");
  });

  it("supports a read-only preflight without approval or actor identity", () => {
    expect(parseStage41142Arguments(["--preflight-only"]))
      .toEqual({ mode: "preflight-only" });
    expect(() => parseStage41142Arguments([
      "--preflight-only",
      "--approve-one-time",
    ])).toThrow("This continuation script is read-only");
  });
});
