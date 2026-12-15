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

  it("checks the Node the service runs, not whichever is first on PATH", () => {
    const unit = readFileSync(new URL("../deploy/tribunal.service", import.meta.url), "utf8");
    const execStart = /^ExecStart=(\S+)/m.exec(unit)![1];
    expect(/^NODE_BIN=(\S+)$/m.exec(text)![1]).toBe(execStart);
    expect(text).not.toMatch(/\$\(node |command -v node/);
  });

  it("prints first-run commands that run the service's Node too", () => {
    const hints = /cat <<EOF\n\nFirst install done[\s\S]*?\nEOF\n/.exec(text)![0];
    expect(hints).toContain("$NODE_BIN dist/invite.js");
    expect(hints).toContain("$NODE_BIN --disable-warning=ExperimentalWarning dist/register.js");
    expect(hints).not.toMatch(/ node /);
  });

  it("node_ok compares major and minor against NODE_MIN", () => {
    const fn = /^node_ok\(\) \{\n[\s\S]*?\n\}$/m.exec(text)![0];
    const ok = (min: string, bin = process.execPath) => {
      try {
        execFileSync("bash", ["-c", `${fn}\nNODE_MIN=${min}\nNODE_BIN='${bin}'\nnode_ok`]);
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
    expect(ok("1.0", "/nonexistent/node")).toBe(false);
  }, 30_000); // six Node starts: past vitest's 5 s on a busy machine

  it("installs rsync when it is missing, since the copy step needs it", () => {
    expect(text.indexOf("apt-get install -y -qq rsync")).toBeGreaterThan(-1);
    expect(text.indexOf("apt-get install -y -qq rsync")).toBeLessThan(text.indexOf("rsync -a"));
  });

  it("tightens the token file and config.json on every run, not only when it creates them", () => {
    const line = /^chmod 600 "\$ENV_FILE" "\$APP_DIR\/config\.json"$/m.exec(text);
    expect(line).not.toBeNull();
    expect(line!.index).toBeGreaterThan(text.indexOf('"$APP_DIR/config.example.json" "$APP_DIR/config.json"'));
    expect(line!.index).toBeGreaterThan(text.indexOf('chown -R tribunal:tribunal "$APP_DIR"'));
  });
});
