import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, configPath, loadConfig, loadSettings, parseConfig } from "../src/config.js";
import { DEFAULT_POLICY } from "../src/policy.js";

const base = { applicationId: "1", guildId: "2", courtChannelId: "3", logChannelId: "4" };

describe("parseConfig", () => {
  it("fills defaults and reads the token from the environment", () => {
    const c = parseConfig(base, { DISCORD_TOKEN: "t" });
    expect(c.token).toBe("t");
    expect(c.shadow).toBe(true);
    expect(c.policy).toEqual(DEFAULT_POLICY);
    expect(c.rules.length).toBeGreaterThan(0);
  });

  it("merges policy overrides over the defaults", () => {
    const c = parseConfig({ ...base, policy: { memberMinDays: 30 } }, { DISCORD_TOKEN: "t" });
    expect(c.policy.memberMinDays).toBe(30);
    expect(c.policy.memberSteps).toEqual(DEFAULT_POLICY.memberSteps);
  });

  it("deep-merges nested policy objects and replaces step lists", () => {
    const steps = DEFAULT_POLICY.memberSteps.slice(0, 2);
    const c = parseConfig(
      { ...base, policy: { breaker: { maxCasesPerHour: 3 }, appeal: { yes: 6 }, memberSteps: steps } },
      { DISCORD_TOKEN: "t" },
    );
    expect(c.policy.breaker).toEqual({ ...DEFAULT_POLICY.breaker, maxCasesPerHour: 3 });
    expect(c.policy.appeal).toEqual({ ...DEFAULT_POLICY.appeal, yes: 6 });
    expect(c.policy.memberSteps).toEqual(steps);
    expect(c.policy.newcomerSteps).toEqual(DEFAULT_POLICY.newcomerSteps);
  });

  it("validates the merged policy", () => {
    expect(() => parseConfig({ ...base, policy: { breaker: { pauseMinutes: 0 } } }, { DISCORD_TOKEN: "t" })).toThrow();
    expect(() => parseConfig({ ...base, policy: { memberSteps: [] } }, { DISCORD_TOKEN: "t" })).toThrow();
  });

  it("rejects timeouts over 28 days and missing tokens", () => {
    const steps = [{ ...DEFAULT_POLICY.memberSteps[2]!, punishment: { type: "timeout", minutes: 29 * 24 * 60 } }];
    expect(() => parseConfig({ ...base, policy: { memberSteps: steps } }, { DISCORD_TOKEN: "t" })).toThrow();
    expect(() => parseConfig(base, {})).toThrow("DISCORD_TOKEN");
  });

  it("accepts the example config once the placeholder ids are replaced", async () => {
    const { readFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(new URL("../config.example.json", import.meta.url), "utf8"));
    expect(() => parseConfig(raw, { DISCORD_TOKEN: "t" })).toThrow("still the placeholder");
    const filled = { ...raw, ...base };
    expect(() => parseConfig(filled, { DISCORD_TOKEN: "t" })).not.toThrow();
  });
});

describe("tokens", () => {
  it("prefers DISCORD_TOKEN over the token in config.json", () => {
    expect(parseConfig({ ...base, token: "file" }, { DISCORD_TOKEN: "env" }).token).toBe("env");
  });

  it("falls back to config.json when DISCORD_TOKEN is empty, as in a fresh /etc/tribunal/env", () => {
    expect(parseConfig({ ...base, token: "file" }, { DISCORD_TOKEN: "" }).token).toBe("file");
  });
});

describe("config errors", () => {
  it("names the bad field in plain words", () => {
    expect(() => parseConfig({ ...base, applicationId: "abc" }, { DISCORD_TOKEN: "t" })).toThrow(ConfigError);
    expect(() => parseConfig({ ...base, applicationId: "abc" }, { DISCORD_TOKEN: "t" })).toThrow(/applicationId:/);
    expect(() => parseConfig({ ...base, policy: { breaker: { pauseMinutes: 0 } } }, { DISCORD_TOKEN: "t" })).toThrow(
      /policy\.breaker\.pauseMinutes:/,
    );
  });

  it("rejects unknown keys, so a typo is not silently ignored", () => {
    expect(() => parseConfig({ ...base, shadw: false }, { DISCORD_TOKEN: "t" })).toThrow(/shadw/);
    expect(() => parseConfig({ ...base, policy: { memberMinDay: 3 } }, { DISCORD_TOKEN: "t" })).toThrow(
      /policy: Unrecognized key: "memberMinDay"/,
    );
    expect(() => parseConfig({ ...base, policy: { breaker: { maxCasesPerHr: 3 } } }, { DISCORD_TOKEN: "t" })).toThrow(
      /policy\.breaker: Unrecognized key: "maxCasesPerHr"/,
    );
    const steps = [{ ...DEFAULT_POLICY.memberSteps[0]!, windowMinute: 5 }];
    expect(() => parseConfig({ ...base, policy: { memberSteps: steps } }, { DISCORD_TOKEN: "t" })).toThrow(
      /windowMinute/,
    );
  });

  it("allows at most 24 rules, since the menus hold 25 and one is Other", () => {
    const rules = (n: number) => Array.from({ length: n }, (_, i) => `rule ${i}`);
    expect(parseConfig({ ...base, rules: rules(24) }, { DISCORD_TOKEN: "t" }).rules).toHaveLength(24);
    expect(() => parseConfig({ ...base, rules: rules(25) }, { DISCORD_TOKEN: "t" })).toThrow(/rules:/);
  });

  it("needs a cool-off step", () => {
    const steps = DEFAULT_POLICY.memberSteps.slice(1);
    const newcomer = DEFAULT_POLICY.newcomerSteps.slice(1);
    expect(() =>
      parseConfig({ ...base, policy: { memberSteps: steps, newcomerSteps: newcomer } }, { DISCORD_TOKEN: "t" }),
    ).toThrow('"cooloff"');
  });
});

describe("loading the file", () => {
  const dir = mkdtempSync(join(tmpdir(), "tribunal-config-"));
  const file = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it("reads ./config.json unless TRIBUNAL_CONFIG says otherwise", () => {
    expect(configPath({})).toBe("config.json");
    expect(configPath({ TRIBUNAL_CONFIG: "/etc/x.json" })).toBe("/etc/x.json");
  });

  it("says how to fix a missing file", () => {
    expect(() => loadConfig(join(dir, "nope.json"))).toThrow("Copy config.example.json to config.json");
  });

  it("names the file when the JSON is broken or a value is wrong", () => {
    const broken = file("broken.json", "{ nope");
    expect(() => loadConfig(broken)).toThrow(`${broken} is not valid JSON`);
    const bad = file("bad.json", JSON.stringify({ ...base, shadow: "yes" }));
    expect(() => loadSettings(bad)).toThrow(`${bad}: invalid config`);
  });

  it("does not echo any of the file, which may hold the token, when the JSON is broken", () => {
    const secret = "MTIzNDU2Nzg5.GabcDE.hmacHMAChmacHMAC";
    for (const [name, text] of [
      ["unquoted.json", `{"token": ${secret}}`],
      ["after.json", `{"token": "${secret}", "shadow": tru}`],
      ["trailing.json", `{"token": "${secret}"} x`],
    ] as const) {
      const path = file(name, text);
      let message = "";
      try {
        loadConfig(path);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(`${path} is not valid JSON`);
      const detail = message.slice(path.length);
      for (let i = 0; i + 4 <= secret.length; i++) expect(detail).not.toContain(secret.slice(i, i + 4));
    }
  });

  it("loads the settings without a token, for the invite link", () => {
    const ok = file("ok.json", JSON.stringify(base));
    expect(loadSettings(ok).guildId).toBe("2");
  });
});
