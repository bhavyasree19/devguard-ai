import { startDevguardServer } from "./api/devguard-server";

const port = Number(process.env.DEVGUARD_PORT ?? 4173);

startDevguardServer({ port }).catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
