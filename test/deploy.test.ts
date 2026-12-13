// deploy/install.sh runs as root on a server, so it is checked as text here.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const script = new URL("../deploy/install.sh", import.meta.url);
const text = readFileSync(script, "utf8");

describe("deploy/install.sh", () => {
  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n", script.pathname])).not.toThrow();
  });

  it("creates config.json readable by the bot's user alone, since it may hold the token", () => {
    expect(text).toContain(
      'install -m 600 -o tribunal -g tribunal "$APP_DIR/config.example.json" "$APP_DIR/config.json"',
    );
    expect(text).not.toMatch(/cp [^\n]*config\.json/);
  });

  it("keeps the token file root-only", () => {
    expect(text).toContain('chmod 600 "$ENV_FILE"');
  });
});
