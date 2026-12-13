import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig, type Config } from "../src/config.js";
import { buildCommands } from "../src/discord/commands.js";
import { fileForm } from "../src/discord/forms.js";
import { helpText } from "../src/discord/render.js";
import { DEFAULT_POLICY, type Step } from "../src/policy.js";
import { forSeeds, type Rand } from "./random.js";

const base = { applicationId: "1", guildId: "2", courtChannelId: "3", logChannelId: "4" };
const ENV = { DISCORD_TOKEN: "t" };
const cooloff = DEFAULT_POLICY.memberSteps[0]!;
const warn = DEFAULT_POLICY.memberSteps[1]!;
const ladderStep = (i: number): Step => ({ ...warn, id: `step-${i}`, label: `Step ${i}`, level: i + 1 });

/** Everything the bot builds from a config before and while it runs; none of it may throw. */
function useConfig(c: Config): void {
  for (const command of buildCommands(c.policy, c.rules)) JSON.stringify(command);
  for (const steps of [c.policy.memberSteps, c.policy.newcomerSteps]) {
    const form = fileForm({
      targetId: "1",
      targetName: "them",
      targetInVoice: false,
      steps,
      rules: c.rules,
      evidence: null,
      draftReason: "",
    });
    form.toJSON();
  }
  helpText(c.policy, c.rules, c.shadow);
  const now = Date.UTC(2026, 2, 1);
  for (const s of [...c.policy.memberSteps, ...c.policy.newcomerSteps]) {
    // The /appeal menu prints a ban's end date.
    if (s.punishment.type === "ban" && s.punishment.days !== null) {
      new Date(now + s.punishment.days * 86_400_000).toISOString();
    }
  }
  new Date(now + c.policy.noContact.days * 86_400_000).toISOString();
}

/** Either a usable config or a ConfigError that names where the problem is. Never anything else. */
function outcome(raw: unknown): { ok: true } | { ok: false; message: string } {
  let config: Config;
  try {
    config = parseConfig(raw, ENV);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw new Error(`crashed instead of a ConfigError: ${String(e)}`, { cause: e });
    return { ok: false, message: e.message };
  }
  useConfig(config);
  return { ok: true };
}

/** Building Discord commands for every random config is slow on a busy machine. */
const SLOW = 60_000;

const rejects = (raw: unknown, pattern: RegExp) => {
  const r = outcome(raw);
  expect(r.ok, "should have been refused").toBe(false);
  expect((r as { message: string }).message).toMatch(pattern);
};

describe("configs that used to load and then break the bot", () => {
  it("refuses more steps than Discord's 25-entry punishment menu, instead of failing at register", () => {
    const memberSteps = [cooloff, ...Array.from({ length: 25 }, (_, i) => ladderStep(i))];
    rejects({ ...base, policy: { memberSteps } }, /policy: .*25/);
    // Exactly 25 across both tracks fits.
    const fits = [cooloff, ...Array.from({ length: 24 - 2 }, (_, i) => ladderStep(i))];
    const newcomerSteps = DEFAULT_POLICY.newcomerSteps; // cooloff, kick, ban-newcomer: two new ids
    expect(outcome({ ...base, policy: { memberSteps: fits, newcomerSteps } })).toEqual({ ok: true });
  });

  it("refuses two steps with the same id on one track, since only the first could ever be filed", () => {
    rejects(
      { ...base, policy: { memberSteps: [cooloff, warn, { ...warn, label: "Other warning" }] } },
      /"warn".*twice/,
    );
  });

  it("refuses rules that repeat, or that are blank, or that are the built-in Other", () => {
    rejects({ ...base, rules: ["No spam", "No spam"] }, /rules: .*"No spam".*twice/);
    rejects({ ...base, rules: ["No spam", "   "] }, /rules\.1: /);
    rejects({ ...base, rules: ["Other"] }, /rules: .*"Other"/);
  });

  it("refuses blank step labels", () => {
    rejects({ ...base, policy: { memberSteps: [{ ...cooloff, label: "  " }] } }, /policy\.memberSteps\.0\.label: /);
  });

  it("refuses __proto__, constructor and prototype as unknown policy keys instead of dropping them", () => {
    const raw = JSON.parse(`{"policy": {"__proto__": {"memberMinDays": 0}}}`) as object;
    rejects({ ...base, ...raw }, /policy: Unrecognized key: "__proto__"/);
    rejects({ ...base, policy: { constructor: 1 } }, /policy: Unrecognized key: "constructor"/);
    rejects({ ...base, policy: { breaker: { prototype: 1 } } }, /policy\.breaker: Unrecognized key: "prototype"/);
  });

  it("refuses ban and no-contact lengths past ten years, which overflow a date", () => {
    const ban = { ...warn, id: "long-ban", level: 2, punishment: { type: "ban", days: 1e9 } };
    rejects({ ...base, policy: { memberSteps: [cooloff, warn, ban] } }, /policy\.memberSteps\.2\.punishment\.days: /);
    rejects({ ...base, policy: { noContact: { days: 1e300 } } }, /policy\.noContact\.days: /);
    const tenYears = { ...ban, punishment: { type: "ban", days: 3650 } };
    expect(outcome({ ...base, policy: { memberSteps: [cooloff, warn, tenYears] } })).toEqual({ ok: true });
  });
});

// Random configs ------------------------------------------------------------

const ODD_VALUES: unknown[] = [
  null,
  "",
  "   ",
  "x",
  "123",
  "0",
  0,
  -1,
  1.5,
  1e300,
  -1e300,
  Number.MAX_SAFE_INTEGER + 2,
  true,
  false,
  [],
  [1, "a"],
  {},
  { type: "ban" },
  "majority",
  "x".repeat(101),
];

const KEY_NAMES = [
  "shadw",
  "memberMinDay",
  "rule",
  "polcy",
  "type",
  "days",
  "level",
  "",
  " ",
  "__proto__",
  "constructor",
];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Every path to a value inside `v`, objects and arrays included. */
function paths(v: unknown, at: (string | number)[] = []): (string | number)[][] {
  const out = [at];
  if (Array.isArray(v)) v.forEach((x, i) => out.push(...paths(x, [...at, i])));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) out.push(...paths(x, [...at, k]));
  return out;
}

function getAt(v: unknown, path: (string | number)[]): unknown {
  return path.reduce<unknown>((o, k) => (o as Record<string | number, unknown>)[k], v);
}

function randomStep(r: Rand, i: number): Step {
  const s = structuredClone(r.pick([...DEFAULT_POLICY.memberSteps, ...DEFAULT_POLICY.newcomerSteps]));
  if (r.chance(0.7)) s.id = r.chance(0.2) ? s.id : `s-${r.int(0, 40)}`;
  if (r.chance(0.5)) s.level = r.chance(0.2) ? null : i + 1;
  return s;
}

/** A config near the valid ones, then bent: values swapped for odd ones, keys added and removed, lists grown. */
function randomConfig(r: Rand): unknown {
  const c: Record<string, Json> = structuredClone(base);
  if (r.chance(0.3)) c.shadow = r.chance(0.5);
  if (r.chance(0.5)) {
    c.rules = Array.from({ length: r.int(0, 30) }, () =>
      r.pick(["No spam", "Be kind", "", " ", `rule ${r.int(0, 50)}`]),
    );
  }
  const policy: Record<string, Json> = {};
  if (r.chance(0.5)) {
    policy.memberSteps = Array.from({ length: r.int(0, 30) }, (_, i) => randomStep(r, i)) as unknown as Json;
  }
  if (r.chance(0.3)) {
    policy.newcomerSteps = Array.from({ length: r.int(0, 6) }, (_, i) => randomStep(r, i)) as unknown as Json;
  }
  if (r.chance(0.3)) policy.breaker = { maxCasesPerHour: r.int(-2, 10) };
  if (r.chance(0.3)) policy.noContact = { days: r.pick([1, 7, 3650, 3651, 0.5]) };
  if (r.chance(0.3)) policy.memberMinDays = r.int(0, 30);
  if (Object.keys(policy).length) c.policy = policy;

  for (let n = r.int(0, 3); n > 0; n--) {
    const all = paths(c).filter((p) => p.length > 0);
    const path = r.pick(all);
    const parent = getAt(c, path.slice(0, -1)) as Record<string | number, unknown>;
    const key = path[path.length - 1]!;
    switch (r.int(0, 3)) {
      case 0:
        parent[key] = structuredClone(r.pick(ODD_VALUES));
        break;
      case 1:
        if (Array.isArray(parent)) parent.splice(Number(key), 1);
        else delete parent[key];
        break;
      default: {
        const target = getAt(c, path);
        const obj = target && typeof target === "object" && !Array.isArray(target) ? target : parent;
        if (!Array.isArray(obj)) {
          (obj as Record<string, unknown>)[r.pick(KEY_NAMES)] = structuredClone(r.pick(ODD_VALUES));
        }
      }
    }
  }
  return r.chance(0.02) ? r.pick(ODD_VALUES) : c;
}

describe("random configs", () => {
  it(
    "load into a working bot or fail with a ConfigError that says where, never anything else",
    () => {
      let loaded = 0;
      let refused = 0;
      forSeeds(1000, (r) => {
        const raw = randomConfig(r);
        // JSON round trip: the bot only ever sees what JSON.parse makes.
        const r1 = outcome(JSON.parse(JSON.stringify(raw)));
        if (r1.ok) {
          loaded++;
          return;
        }
        refused++;
        const [head, ...lines] = r1.message.split("\n");
        expect(head).toMatch(/^(invalid config:|invalid policy:|policy needs a step with id "cooloff")/);
        if (head!.startsWith("invalid")) {
          expect(lines.length).toBeGreaterThan(0);
          for (const line of lines) expect(line).toMatch(/^ {2}[^:]+: \S/);
        }
        expect(r1.message).not.toMatch(/\bat \S+:\d+:\d+/); // no stack trace
      });
      // Both sides of the property got exercised.
      expect(loaded).toBeGreaterThan(50);
      expect(refused).toBeGreaterThan(500);
    },
    SLOW,
  );

  it(
    "a config that fails stays failing for the same reason after a JSON round trip",
    () => {
      forSeeds(300, (r) => {
        const raw = JSON.parse(JSON.stringify(randomConfig(r)));
        expect(outcome(raw)).toEqual(outcome(JSON.parse(JSON.stringify(raw))));
      });
    },
    SLOW,
  );
});

describe("random config files", () => {
  const dir = mkdtempSync(join(tmpdir(), "tribunal-fuzz-"));
  it(
    "turn any bytes into a config or a ConfigError naming the file",
    () => {
      forSeeds(500, (r, seed) => {
        const valid = JSON.stringify(randomConfig(r));
        let text: string;
        switch (r.int(0, 2)) {
          case 0: {
            const cut = r.int(0, valid.length);
            text = valid.slice(0, cut) + valid.slice(cut + r.int(1, 5));
            break;
          }
          case 1:
            text = Array.from({ length: r.int(0, 60) }, () => String.fromCharCode(r.int(0, 0x2fff))).join("");
            break;
          default:
            text = valid;
        }
        const path = join(dir, `c${seed}.json`);
        writeFileSync(path, text);
        try {
          useConfig(loadConfig(path));
        } catch (e) {
          if (!(e instanceof ConfigError)) throw e;
          // The token can come from the environment, so that message names both places instead of the file.
          if (!e.message.startsWith("set DISCORD_TOKEN")) expect(e.message).toContain(path);
        }
      });
    },
    SLOW,
  );
});
