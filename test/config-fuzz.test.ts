import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, type Config } from "../src/config.js";
import { buildCommands } from "../src/discord/commands.js";
import { fileForm } from "../src/discord/forms.js";
import { helpText } from "../src/discord/render.js";
import { DEFAULT_POLICY, type Step } from "../src/policy.js";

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
