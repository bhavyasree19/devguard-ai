export interface Stage41142Arguments {
  readonly mode: "preflight-only";
}

export function parseStage41142Arguments(args: readonly string[]): Stage41142Arguments {
  if (args.length === 1 && args[0] === "--preflight-only") {
    return { mode: "preflight-only" };
  }
  throw new Error(
    "This continuation script is read-only. Use the separate cryptographic retry-approval workflow; arbitrary actor references are not accepted.",
  );
}
