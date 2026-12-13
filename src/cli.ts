// Runs an entrypoint and turns any failure into one plain log line and exit code 1,
// so a missing config or a bad id reads like a sentence, not a stack trace.
import { ConfigError } from "./config.js";
import { errorMessage, logger } from "./logger.js";

export async function run(main: () => unknown): Promise<void> {
  try {
    await main();
  } catch (e) {
    if (e instanceof ConfigError) logger.error(e.message);
    else logger.error(errorMessage(e), process.env.TRIBUNAL_DEBUG ? e : undefined);
    process.exitCode = 1;
  }
}
