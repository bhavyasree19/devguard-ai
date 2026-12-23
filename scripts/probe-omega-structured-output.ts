/** Throwaway verification probe for Stage 4.6.3 Part 1 — not a permanent artifact. */
import { agent, runAgent } from "@future-agi/omega-sdk";
import { createOllamaChatProvider } from "@future-agi/omega-core";

async function main(): Promise<void> {
  const provider = createOllamaChatProvider({ model: "qwen2.5-coder:7b", id: "ollama:qwen2.5-coder:7b" });

  const schema = {
    type: "object",
    properties: {
      taskId: { type: "string" },
      filesChanged: { type: "array", items: { type: "string" } },
      diff: { type: "string" },
      explanation: { type: "string" },
    },
    required: ["taskId", "filesChanged", "diff", "explanation"],
    additionalProperties: false,
  };

  const testAgent = agent({
    id: "patch-probe",
    name: "patch-probe",
    instructions: "You propose code changes as a structured JSON object. Never write prose outside the JSON.",
    model: "ollama:qwen2.5-coder:7b",
    output: schema,
  });

  const result = await runAgent(
    testAgent,
    "Task id is TASK-1. Propose adding a one-line comment '// hello' at the top of a file named notes.txt. " +
    "Respond with the required JSON object: taskId, filesChanged (array), diff (a unified diff string), explanation.",
    { providers: [provider], providerFromModel: () => provider },
  );

  console.log("RAW content:\n", result.content);
  console.log("\nAttempting JSON.parse...");
  try {
    const parsed = JSON.parse(result.content);
    console.log("PARSED OK:", JSON.stringify(parsed, null, 2));
    const hasAllFields = ["taskId", "filesChanged", "diff", "explanation"].every((k) => k in parsed);
    console.log("Has all required fields:", hasAllFields);
  } catch (error) {
    console.log("JSON.parse FAILED:", error instanceof Error ? error.message : error);
  }
}

main().catch((error: unknown) => {
  console.error("PROBE FAILED:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
