// Prints the invite link. Needs only the ids from config.json, not the token.
import { run } from "./cli.js";
import { loadSettings } from "./config.js";
import { inviteUrl } from "./invite-url.js";

await run(() => {
  const config = loadSettings();
  console.log(inviteUrl(config.applicationId, config.guildId));
});
