import { describe, expect, it } from "vitest";
import { Engine, type Effect } from "../src/engine/engine.js";
import { buildCommands } from "../src/discord/commands.js";
import {
  closedCard,
  dmForEffect,
  effectText,
  helpText,
  logLine,
  openCard,
  unbanLogLine,
  unbanRetryLogLine,
} from "../src/discord/render.js";
import { DEFAULT_POLICY as P } from "../src/policy.js";
import { Store } from "../src/store.js";
import type { CaseRecord } from "../src/types.js";

const now = Date.UTC(2026, 2, 1, 12);
const caseOf = (over: Partial<CaseRecord> = {}): CaseRecord => ({
  id: 7,
  kind: "sanction",
  track: "member",
  stepId: "timeout-1h",
  targetId: "T",
  partyBId: null,
  proposerId: "P",
  rule: "No spam",
  reason: "posted the same link nine times",
  voice: false,
  evidence: {
    channelId: "2",
    messageId: "3",
    url: "https://discord.com/channels/1/2/3",
    authorId: "T",
    content: "buy now",
    attachments: [{ name: "a.png", url: "https://cdn/a.png", size: 1 }],
  },
  electorate: ["A", "B", "C", "D", "E", "F"],
  witnesses: [],
  requirement: { yes: 4, share: "two-thirds", witnessYes: 0, closeOnThreshold: false },
  targetLevel: 1,
  filedAt: now,
  closesAt: now + 15 * 60_000,
  status: "open",
  closedAt: null,
  shadow: false,
  appealOf: null,
  channelId: "2",
  messageId: "9",
  ...over,
});

const engineWith = (c: CaseRecord, votes: [string, "yes" | "no"][]) => {
  const store = new Store(":memory:");
  const engine = new Engine(store, P, false, () => now);
  const saved = store.insertCase(c);
  for (const [v, value] of votes) store.castVote(saved.id, v, value, now);
  return { engine, store, saved };
};

describe("openCard", () => {
  it("shows the case, hides the tally and offers Yes, No and Statement", () => {
    const { engine, saved } = engineWith(caseOf(), [
      ["A", "yes"],
      ["B", "no"],
    ]);
    const card = openCard(saved, P, engine.tally(saved), []);
    const embed = card.embeds[0]!.toJSON();
    expect(embed.title).toBe("Case #1: Timeout 1h");
    expect(embed.description).toContain("<@T> (level 1) is accused by <@P>");
    const fields = Object.fromEntries(embed.fields!.map((f) => [f.name, f.value]));
    expect(fields.Turnout).toBe("2 of 6 have voted");
    expect(fields.Needs).toBe("4 yes, at least 2/3 yes");
    expect(fields.Evidence).toContain("> buy now");
    expect(fields.Evidence).toContain("[a.png](https://cdn/a.png)");
    expect(JSON.stringify(embed)).not.toMatch(/1 yes|1 no/);
    const buttons = card.components[0]!.toJSON().components.map((b) => (b as { custom_id: string }).custom_id);
    expect(buttons).toEqual(["vote:1:yes", "vote:1:no", "statement:1"]);
  });

  it("marks trial runs and shows witness requirements and statements", () => {
    const c = caseOf({
      shadow: true,
      voice: true,
      witnesses: ["A", "B"],
      requirement: { yes: 4, share: "two-thirds", witnessYes: 2, closeOnThreshold: false },
    });
    const { engine, saved } = engineWith(c, []);
    const embed = openCard(saved, P, engine.tally(saved), [
      { caseId: 1, userId: "T", text: "it was one link", at: now },
    ]).embeds[0]!.toJSON();
    expect(embed.footer?.text).toContain("Trial run");
    const fields = Object.fromEntries(embed.fields!.map((f) => [f.name, f.value]));
    expect(fields.Needs).toContain("2 yes from people who were in voice");
    expect(fields.Statement).toContain("it was one link");
  });

  it("has no statement button on appeals", () => {
    const { engine, saved } = engineWith(
      caseOf({ kind: "appeal", stepId: null, track: null, appealOf: 3, rule: null, evidence: null }),
      [],
    );
    const card = openCard(saved, P, engine.tally(saved), []);
    expect(card.components[0]!.toJSON().components).toHaveLength(2);
    expect(card.embeds[0]!.toJSON().title).toBe("Case #1: Appeal");
  });
});

describe("closedCard and logLine", () => {
  it("names every voter and says what was done", () => {
    const { engine, store, saved } = engineWith(caseOf(), [
      ["A", "yes"],
      ["B", "yes"],
      ["C", "yes"],
      ["D", "yes"],
      ["E", "no"],
    ]);
    store.closeCase(saved.id, "passed", now + 1);
    const closed = store.getCase(saved.id)!;
    const tally = engine.tally(closed);
    const card = closedCard(
      closed,
      P,
      tally,
      [],
      [{ type: "timeout", userId: "T", minutes: 60 }],
      ["Could not DM them (DMs closed)."],
    );
    const fields = Object.fromEntries(card.embeds[0]!.toJSON().fields!.map((f) => [f.name, f.value]));
    expect(fields.Result).toBe("Passed");
    expect(fields.Yes).toBe("<@A> <@B> <@C> <@D>");
    expect(fields.No).toBe("<@E>");
    expect(fields.Action).toBe("Timed out <@T> for 1h.\nCould not DM them (DMs closed).");
    expect(card.components).toEqual([]);
    expect(logLine(closed, P, tally, [{ type: "timeout", userId: "T", minutes: 60 }], [])).toBe(
      "Case #1: Timeout 1h passed 4-1. Timed out <@T> for 1h.",
    );
  });

  it("says would in trial runs", () => {
    expect(effectText({ type: "ban", userId: "T", days: null }, true)).toBe("Would ban <@T> permanently.");
    expect(effectText({ type: "ban", userId: "T", days: 30 }, false)).toBe("Banned <@T> for 30 days.");
    expect(effectText({ type: "cooloff", userId: "T", minutes: 10 }, true)).toBe("Would time out <@T> for 10 minutes.");
  });

  it("says who stays banned, and under which case, when an appeal passes but another ban stands", () => {
    const e = { type: "staysBanned", userId: "T", caseId: 4 } as const;
    expect(effectText(e, false)).toBe("<@T> stays banned under case #4.");
    expect(effectText(e, true)).toBe("<@T> would stay banned under case #4.");
  });

  it("names every ban that still stands, newest first, with when each ends", () => {
    const until = 1_800_000_000_000;
    const e: Effect = {
      type: "staysBanned",
      userId: "T",
      caseId: 7,
      bans: [
        { caseId: 7, until },
        { caseId: 5, until: null },
        { caseId: 1, until: null },
      ],
    };
    expect(effectText(e, false)).toBe(
      "<@T> stays banned under cases #7 (until <t:1800000000:f>), #5 (permanent) and #1 (permanent).",
    );
    expect(effectText(e, true)).toBe(
      "<@T> would stay banned under cases #7 (until <t:1800000000:f>), #5 (permanent) and #1 (permanent).",
    );
  });
});

describe("helpText and commands", () => {
  it("explains the ladder from the policy", () => {
    const text = helpText(P, ["Be decent"], true);
    expect(text).toContain("Trial run");
    expect(text).toContain("Timeout 7 days: 6 yes, at least 2/3 yes, 1 day to vote (level 4)");
    expect(text).toContain("Be decent");
  });

  it("builds the slash commands with every step as a choice", () => {
    const cmds = buildCommands(P, ["Be decent"]);
    expect(cmds.map((c) => c.name)).toEqual([
      "case",
      "nocontact",
      "appeal",
      "record",
      "status",
      "help",
      "File a case",
      "File a case about this",
    ]);
    const caseCmd = cmds[0] as { options: { name: string; choices?: { value: string }[] }[] };
    const punishment = caseCmd.options.find((o) => o.name === "punishment")!;
    expect(punishment.choices!.map((c) => c.value)).toEqual([
      "cooloff",
      "warn",
      "timeout-1h",
      "timeout-24h",
      "timeout-7d",
      "ban-30d",
      "ban",
      "kick",
    ]);
  });

  it("offers every configured rule plus Other, within Discord's 25 choices", () => {
    const rules = Array.from({ length: 24 }, (_, i) => `rule ${i}`);
    const caseCmd = buildCommands(P, rules)[0] as { options: { name: string; choices?: { value: string }[] }[] };
    const choices = caseCmd.options.find((o) => o.name === "rule")!.choices!.map((c) => c.value);
    expect(choices).toEqual([...rules, "Other"]);
  });
});

describe("appeal wait in the ban DM and help", () => {
  const ban: Effect = { type: "ban", userId: "T", days: 30 };
  const at = (afterFractionOfBan: number) => ({ ...P, appeal: { ...P.appeal, afterFractionOfBan } });

  it("says half for the default", () => {
    expect(dmForEffect(ban, caseOf(), P, "G")).toContain("/appeal once half the time has passed.");
    expect(helpText(P, [], false)).toContain("once half the ban has passed");
  });

  it("follows a configured share instead of always saying half", () => {
    const dm = dmForEffect(ban, caseOf(), at(0.25), "G");
    expect(dm).toContain("/appeal once 25% of the time has passed.");
    expect(dm).not.toContain("half");
    expect(helpText(at(0.25), [], false)).toContain("once 25% of the ban has passed");
  });

  it("never rounds a tiny or near-whole share to 0% or 100%", () => {
    expect(dmForEffect(ban, caseOf(), at(0.0001), "G")).toContain("/appeal once 0.01% of the time has passed.");
    expect(helpText(at(0.0004), [], false)).toContain("once 0.04% of the ban has passed");
    expect(dmForEffect(ban, caseOf(), at(0.99999), "G")).toContain("/appeal once 99.999% of the time has passed.");
    expect(dmForEffect(ban, caseOf(), at(1 / 3), "G")).toContain("/appeal once 33.3% of the time has passed.");
    expect(dmForEffect(ban, caseOf(), at(1), "G")).toContain("/appeal once 100% of the time has passed.");
  });

  it("says any time when bans can be appealed at once", () => {
    expect(dmForEffect(ban, caseOf(), at(0), "G")).toContain("/appeal at any time.");
    expect(helpText(at(0), [], false)).toContain("by any member at any time (");
  });
});

describe("effect and unban texts", () => {
  const until = now + 30 * 24 * 60 * 60_000;
  const t = `<t:${until / 1000}:f>`;
  const cases: [Effect, string, string][] = [
    [
      { type: "cooloff", userId: "T", minutes: 10 },
      "Timed out <@T> for 10 minutes.",
      "Would time out <@T> for 10 minutes.",
    ],
    [{ type: "warn", userId: "T" }, "Warned <@T> by DM.", "Would warn <@T> by DM."],
    [{ type: "timeout", userId: "T", minutes: 60 }, "Timed out <@T> for 1h.", "Would time out <@T> for 1h."],
    [{ type: "kick", userId: "T" }, "Kicked <@T>.", "Would kick <@T>."],
    [{ type: "ban", userId: "T", days: 30 }, "Banned <@T> for 30 days.", "Would ban <@T> for 30 days."],
    [{ type: "ban", userId: "T", days: null }, "Banned <@T> permanently.", "Would ban <@T> permanently."],
    [{ type: "unban", userId: "T" }, "Unbanned <@T>.", "Would unban <@T>."],
    [
      { type: "staysBanned", userId: "T", caseId: 4, bans: [{ caseId: 4, until: null }] },
      "<@T> stays banned under case #4.",
      "<@T> would stay banned under case #4.",
    ],
    [
      { type: "noContact", aId: "A", bId: "B", until },
      `Put <@A> and <@B> under a no-contact order until ${t}.`,
      `Would put <@A> and <@B> under a no-contact order until ${t}.`,
    ],
  ];
  it.each(cases)("says what was done and what a trial run would do: %o", (e, live, trial) => {
    expect(effectText(e, false)).toBe(live);
    expect(effectText(e, true)).toBe(trial);
  });

  it("logs an unban as time served or as the appeal decided, live or trial run", () => {
    expect(unbanLogLine(7, "T", false, [])).toBe("Case #7: lifted <@T>'s ban, time served.");
    expect(unbanLogLine(7, "T", true, ["Note."], true)).toBe(
      "Case #7: would have lifted <@T>'s ban, as the appeal decided. Note.",
    );
  });

  it("logs a refused unban with the retry time", () => {
    expect(unbanRetryLogLine(7, "T", until, ["Could not unban: x."])).toBe(
      `Case #7: <@T>'s ban is due to lift but Discord refused. Could not unban: x. Trying again <t:${until / 1000}:R>.`,
    );
  });

  it("DMs each punishment with its case, rule and reason, and nothing for the rest", () => {
    const c = caseOf();
    const head = `In **G**, case #7 passed under the rule "No spam". Reason given: posted the same link nine times\n\n`;
    const dm = (e: Effect, over: Partial<CaseRecord> = {}) => dmForEffect(e, { ...c, ...over }, P, "G");
    expect(dm({ type: "warn", userId: "T" })).toBe(
      `${head}This is a warning. It counts as a strike for ${P.strikeWindowDays} days; strikes fade one level every ${P.decayDays} clean days.`,
    );
    expect(dm({ type: "cooloff", userId: "T", minutes: 10 })).toBe(
      `${head}You're timed out for 10 minutes to cool off. This is not a strike.`,
    );
    expect(dm({ type: "timeout", userId: "T", minutes: 60 })).toBe(`${head}You're timed out for 1h.`);
    expect(dm({ type: "kick", userId: "T" })).toBe(
      `${head}You've been removed from the server. You can rejoin with an invite.`,
    );
    expect(dm({ type: "ban", userId: "T", days: 30 })).toBe(
      `${head}You're banned for 30 days. Any member can propose lifting it with /appeal once half the time has passed.`,
    );
    expect(dm({ type: "ban", userId: "T", days: null })).toBe(
      `${head}You're banned permanently. Any member can propose lifting it with /appeal after ${P.appeal.permanentAfterDays} days.`,
    );
    expect(dm({ type: "warn", userId: "T" }, { rule: null })).toContain("case #7 passed. Reason given:");
    expect(dm({ type: "unban", userId: "T" })).toBeNull();
    expect(dm({ type: "staysBanned", userId: "T", caseId: 1 })).toBeNull();
    expect(dm({ type: "noContact", aId: "A", bId: "B", until })).toBeNull();
  });
});
