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

  it("asks for the same Node minimum as engines in package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      engines: { node: string };
    };
    const engines = /^>=(\d+\.\d+)\.0$/.exec(pkg.engines.node)![1];
    expect(/^NODE_MIN=(\S+)$/m.exec(text)![1]).toBe(engines);
  });

  it("node_ok compares major and minor against NODE_MIN", () => {
    const fn = /^node_ok\(\) \{\n[\s\S]*?\n\}$/m.exec(text)![0];
    const ok = (min: string) => {
      try {
        execFileSync("bash", ["-c", `${fn}\nNODE_MIN=${min}\nnode_ok`]);
        return true;
      } catch {
        return false;
      }
    };
    const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
    expect(ok(`${major}.${minor}`)).toBe(true);
    expect(ok(`${major}.0`)).toBe(true);
    expect(ok(`${major - 1}.99`)).toBe(true);
    expect(ok(`${major}.${minor + 1}`)).toBe(false);
    expect(ok(`${major + 1}.0`)).toBe(false);
  });

  it("installs rsync when it is missing, since the copy step needs it", () => {
    expect(text.indexOf("apt-get install -y -qq rsync")).toBeGreaterThan(-1);
    expect(text.indexOf("apt-get install -y -qq rsync")).toBeLessThan(text.indexOf("rsync -a"));
  });

  it("keeps the token file root-only", () => {
    expect(text).toContain('chmod 600 "$ENV_FILE"');
  });
});
