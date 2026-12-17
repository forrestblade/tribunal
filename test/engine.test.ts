import { beforeEach, describe, expect, it } from "vitest";
import { Engine, type MemberInfo, type Settled } from "../src/engine/engine.js";
import { DEFAULT_POLICY } from "../src/policy.js";
import { Store } from "../src/store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 2, 1, 12);

const member = (id: string, over: Partial<MemberInfo> = {}): MemberInfo => ({
  id,
  name: id,
  isBot: false,
  immune: false,
  joinedAt: T0 - 100 * DAY,
  timedOutUntil: null,
  voiceChannelId: null,
  ...over,
});

/** 15 members: P (proposer), T (target), and V1..V13 voters. */
const ids = ["P", "T", ...Array.from({ length: 13 }, (_, i) => `V${i + 1}`)];
let members: MemberInfo[];
let store: Store;
let engine: Engine;
let now: number;

const by = (id: string) => members.find((m) => m.id === id)!;
const file = (stepId: string, over: Record<string, unknown> = {}) =>
  engine.fileSanction({
    proposer: by("P"),
    target: by("T"),
    stepId,
    rule: "Be decent",
    reason: "rude",
    voice: false,
    evidence: null,
    members,
    ...over,
  });
const expectOk = <T>(r: { ok: true; value: T } | { ok: false; reason: string }): T => {
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const expectNo = (r: { ok: boolean; reason?: string }, text: string) => {
  expect(r.ok).toBe(false);
  expect((r as { reason: string }).reason).toContain(text);
};
const voteYes = (caseId: number, voters: string[]) => voters.map((v) => expectOk(engine.vote(caseId, v, "yes")));

beforeEach(() => {
  now = T0;
  members = ids.map((id) => member(id));
  store = new Store(":memory:");
  engine = new Engine(store, DEFAULT_POLICY, false, () => now);
});

describe("filing", () => {
  it("files a warning for a clean member and freezes the voter list", () => {
    const c = expectOk(file("warn"));
    expect(c.stepId).toBe("warn");
    expect(c.electorate).not.toContain("P");
    expect(c.electorate).not.toContain("T");
    expect(c.electorate).toHaveLength(13);
    expect(c.closesAt).toBe(now + 30 * MIN);
    expect(c.requirement).toEqual({ yes: 3, share: "majority", witnessYes: 0, closeOnThreshold: false });
  });

  it("refuses to skip ladder steps", () => {
    expectNo(file("timeout-24h"), "most a case can ask for is Warning");
  });

  it("refuses bots, self, the immune, and newcomers as proposers", () => {
    expectNo(file("warn", { target: by("P") }), "yourself");
    expectNo(file("warn", { target: member("bot", { isBot: true }) }), "Bots");
    expectNo(file("warn", { target: member("owner", { immune: true }) }), "owner");
    expectNo(file("warn", { proposer: member("new", { joinedAt: now - DAY }) }), "14 days");
    expectNo(file("warn", { proposer: member("P", { timedOutUntil: now + HOUR }) }), "timed out");
  });

  it("refuses a blank reason on every kind of case, since Discord will not post an empty field", () => {
    expectNo(file("warn", { reason: "   \n " }), "Give a reason");
    expectNo(
      engine.fileNoContact({ proposer: by("P"), a: by("T"), b: by("V1"), reason: " ", members }),
      "Give a reason",
    );
    expectNo(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "", members }), "Give a reason");
    expect(store.openCases()).toHaveLength(0);
  });

  it("puts newcomers on their own track", () => {
    members.push(member("N", { joinedAt: now - 2 * DAY }));
    expectNo(file("warn", { target: by("N") }), "newcomer");
    const c = expectOk(file("kick", { target: by("N") }));
    expect(c.track).toBe("newcomer");
    expect(c.requirement.yes).toBe(3);
    expect(c.electorate).not.toContain("N");
  });

  it("treats a rejoined member by their first sighting, not the new join date", () => {
    store.seen("T", now - 60 * DAY);
    members = members.map((m) => (m.id === "T" ? member("T", { joinedAt: now - DAY }) : m));
    expect(engine.trackOf(by("T"))).toBe("member");
  });

  it("allows one open case per person per lane, but a cool-off alongside", () => {
    expectOk(file("warn"));
    expectNo(file("warn"), "already an open case");
    expectNo(
      engine.fileSanction({
        proposer: by("V1"),
        target: by("T"),
        stepId: "warn",
        rule: null,
        reason: "x",
        voice: false,
        evidence: null,
        members,
      }),
      "already an open case",
    );
    expectNo(file("warn", { target: by("V2") }), "You already have an open case");
    expectOk(file("cooloff"));
  });

  it("blocks retaliation for 24 hours", () => {
    expectOk(file("warn"));
    const back = engine.fileSanction({
      proposer: by("T"),
      target: by("P"),
      stepId: "warn",
      rule: null,
      reason: "no u",
      voice: false,
      evidence: null,
      members,
    });
    expectNo(back, "can't file against them until");
    now += 24 * HOUR + 1;
    expectOk(
      engine.fileSanction({
        proposer: by("T"),
        target: by("P"),
        stepId: "warn",
        rule: null,
        reason: "no u",
        voice: false,
        evidence: null,
        members,
      }),
    );
  });

  it("keeps involved people off the voter list", () => {
    // V1 filed against T yesterday, and T filed against V2.
    expectOk(
      engine.fileSanction({
        proposer: by("V1"),
        target: by("T"),
        stepId: "warn",
        rule: null,
        reason: "x",
        voice: false,
        evidence: null,
        members,
      }),
    );
    expectOk(
      engine.fileSanction({
        proposer: by("T"),
        target: by("V2"),
        stepId: "warn",
        rule: null,
        reason: "x",
        voice: false,
        evidence: null,
        members,
      }),
    );
    engine.closeDue();
    now += 31 * MIN;
    engine.closeDue();
    const c = expectOk(file("cooloff"));
    expect(c.electorate).not.toContain("V1");
    expect(c.electorate).not.toContain("V2");
    expect(c.electorate).toContain("V3");
  });

  it("waits after a failed vote before the same step can be proposed again", () => {
    const c = expectOk(file("warn"));
    now += 31 * MIN;
    engine.closeDue();
    expect(store.getCase(c.id)?.status).toBe("failed");
    expectNo(file("warn"), "can't be proposed again until");
    now += DAY;
    expectOk(file("warn"));
  });

  it("refuses a case that could never pass", () => {
    members = members.slice(0, 4);
    expectNo(file("warn"), "couldn't pass");
  });

  it("trips the breaker after 5 cases in an hour", () => {
    for (let i = 1; i <= 5; i++) expectOk(file("warn", { target: by(`V${i}`), proposer: by(`V${i + 5}`) }));
    const r = engine.fileSanction({
      proposer: by("P"),
      target: by("T"),
      stepId: "warn",
      rule: null,
      reason: "x",
      voice: false,
      evidence: null,
      members,
    });
    expect(r.ok).toBe(false);
    expect((r as { breakerTripped?: boolean }).breakerTripped).toBe(true);
    expectNo(file("cooloff"), "paused until");
    now += 61 * MIN;
    expectOk(file("cooloff"));
  });
});

describe("voting and settling", () => {
  it("passes a warning at the deadline with 3 yes and a majority", () => {
    const c = expectOk(file("warn"));
    voteYes(c.id, ["V1", "V2", "V3"]);
    expectOk(engine.vote(c.id, "V4", "no"));
    expect(engine.tally(store.getCase(c.id)!).decision).toBe("open");
    now = c.closesAt;
    const [s] = engine.closeDue();
    expect(s?.passed).toBe(true);
    expect(s?.effects).toEqual([{ type: "warn", userId: "T" }]);
    expect(engine.level("T")).toBe(1);
  });

  it("rejects votes from the proposer, the target and outsiders, and after the deadline", () => {
    const c = expectOk(file("warn"));
    expectNo(engine.vote(c.id, "P", "yes"), "filed this case");
    expectNo(engine.vote(c.id, "T", "no"), "about you");
    expectNo(engine.vote(c.id, "nobody", "yes"), "not on this case's voter list");
    now = c.closesAt;
    expectNo(engine.vote(c.id, "V1", "yes"), "has ended");
  });

  it("lets a voter change their mind", () => {
    const c = expectOk(file("warn"));
    expectOk(engine.vote(c.id, "V1", "yes"));
    const o = expectOk(engine.vote(c.id, "V1", "no"));
    expect(o.previous).toBe("yes");
    expect(engine.tally(store.getCase(c.id)!)).toMatchObject({ yes: 0, no: 1 });
  });

  it("closes a cool-off the moment it hits 3 yes", () => {
    const c = expectOk(file("cooloff"));
    const [, , third] = voteYes(c.id, ["V1", "V2", "V3"]);
    expect(third!.settled?.passed).toBe(true);
    expect(third!.settled?.effects).toEqual([{ type: "cooloff", userId: "T", minutes: 10 }]);
    expect(engine.level("T")).toBe(0);
    expectNo(engine.vote(c.id, "V4", "yes"), "closed");
  });

  it("closes early when the result cannot change", () => {
    const c = expectOk(file("warn"));
    // 13 voters: 7 no makes a majority impossible.
    const outcomes = ["V1", "V2", "V3", "V4", "V5", "V6", "V7"].map((v) => expectOk(engine.vote(c.id, v, "no")));
    expect(outcomes.at(-1)!.settled?.passed).toBe(false);
    expect(store.getCase(c.id)?.status).toBe("failed");
  });

  it("climbs the ladder one step at a time and records bans with an unban job", () => {
    const pass = (stepId: string): Settled => {
      const c = expectOk(file(stepId));
      let settled: Settled | null = null;
      for (const v of c.electorate) {
        settled = expectOk(engine.vote(c.id, v, "yes")).settled;
        if (settled) break;
      }
      if (!settled) {
        now = c.closesAt;
        settled = engine.closeDue()[0] ?? null;
      }
      if (!settled?.passed) throw new Error(`${stepId} did not pass`);
      return settled;
    };
    pass("warn");
    pass("timeout-1h");
    now += HOUR;
    pass("timeout-24h");
    now += DAY;
    pass("timeout-7d");
    now += 7 * DAY;
    expectNo(file("ban"), "most a case can ask for is Ban 30 days");
    const ban = pass("ban-30d");
    expect(ban.effects).toEqual([{ type: "ban", userId: "T", days: 30 }]);
    expect(store.activeBan("T", false)?.until).toBe(now + 30 * DAY);
    expect(store.dueScheduled(now + 30 * DAY)).toMatchObject([{ kind: "unban", userId: "T" }]);
  });

  it("needs witness yes votes on a voice case", () => {
    const from = now - 10 * MIN;
    store.voiceJoin("T", "vc", from);
    store.voiceJoin("P", "vc", from);
    store.voiceJoin("V1", "vc", from);
    store.voiceJoin("V2", "vc", from);
    members = members.map((m) => (["T", "P", "V1", "V2"].includes(m.id) ? { ...m, voiceChannelId: "vc" } : m));
    const c = expectOk(file("warn", { voice: "auto" }));
    expect(c.voice).toBe(true);
    expect(c.witnesses.sort()).toEqual(["P", "V1", "V2"]);
    expect(c.requirement.witnessYes).toBe(2);
    voteYes(c.id, ["V3", "V4", "V5", "V6"]);
    now = c.closesAt;
    expect(engine.closeDue()[0]?.passed).toBe(false);
  });

  it("refuses a voice case from someone who was not there", () => {
    store.voiceJoin("T", "vc", now - 5 * MIN);
    store.voiceJoin("V1", "vc", now - 5 * MIN);
    store.voiceJoin("V2", "vc", now - 5 * MIN);
    expectNo(file("warn", { voice: true }), "need to have been in voice");
  });
});

describe("no-contact and appeals", () => {
  it("files and enforces a no-contact order between two people", () => {
    const c = expectOk(engine.fileNoContact({ proposer: by("V1"), a: by("P"), b: by("T"), reason: "feud", members }));
    expect(c.electorate).not.toContain("P");
    expect(c.electorate).not.toContain("T");
    expect(c.electorate).not.toContain("V1");
    voteYes(c.id, ["V2", "V3", "V4", "V5"]);
    now = c.closesAt;
    const [s] = engine.closeDue();
    expect(s?.effects[0]).toMatchObject({ type: "noContact", aId: "P", bId: "T" });
    expect(store.activeNoContacts(now, false)).toHaveLength(1);
    expectNo(
      engine.fileNoContact({ proposer: by("V1"), a: by("T"), b: by("P"), reason: "again", members }),
      "already have a no-contact order",
    );
  });

  it("must be proposed from outside the feud", () => {
    expectNo(
      engine.fileNoContact({ proposer: by("P"), a: by("P"), b: by("T"), reason: "x", members }),
      "outside the feud",
    );
  });

  it("appeals a ban after half of it has passed and voids the strike", () => {
    store.addStrike({ userId: "T", caseId: 1, level: 5, imposedAt: now, endsAt: now + 30 * DAY, shadow: false });
    store.addBan({ userId: "T", caseId: 1, imposedAt: now, until: now + 30 * DAY, shadow: false });
    store.schedule("unban", "T", 1, now + 30 * DAY);
    expectNo(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }), "can be appealed from");
    now += 15 * DAY;
    const c = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    voteYes(c.id, ["V1", "V2", "V3", "V4", "V5"]);
    now = c.closesAt;
    const [s] = engine.closeDue();
    expect(s?.effects).toEqual([{ type: "unban", userId: "T" }]);
    expect(store.activeBan("T", false)).toBeNull();
    expect(store.dueScheduled(now + 100 * DAY)).toHaveLength(0);
    expect(engine.level("T")).toBe(0);
  });

  it("waits 30 days after a failed appeal", () => {
    store.addBan({ userId: "T", caseId: 1, imposedAt: now - 40 * DAY, until: null, shadow: false });
    const c = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    now = c.closesAt;
    engine.closeDue();
    expectNo(
      engine.fileAppeal({ proposer: by("V1"), userId: "T", reason: "sorry", members }),
      "can't be proposed again until",
    );
  });
});

describe("shadow mode", () => {
  it("keeps shadow strikes apart from real ones", () => {
    const shadow = new Engine(store, DEFAULT_POLICY, true, () => now);
    const c = expectOk(
      shadow.fileSanction({
        proposer: by("P"),
        target: by("T"),
        stepId: "warn",
        rule: null,
        reason: "x",
        voice: false,
        evidence: null,
        members,
      }),
    );
    ["V1", "V2", "V3"].forEach((v) => expectOk(shadow.vote(c.id, v, "yes")));
    now = c.closesAt;
    shadow.closeDue();
    expect(shadow.level("T")).toBe(1);
    expect(engine.level("T")).toBe(0);
  });
});

describe("housekeeping", () => {
  const banT = (shadow = false) => {
    const c = expectOk(file("warn"));
    store.addStrike({ userId: "T", caseId: c.id, level: 5, imposedAt: now, endsAt: now + 30 * DAY, shadow });
    store.addBan({ userId: "T", caseId: c.id, imposedAt: now, until: now + 30 * DAY, shadow });
    store.schedule("unban", "T", c.id, now + 30 * DAY);
    return c;
  };

  it("lifts a due ban only if it is still the ban that was scheduled", () => {
    const c = banT();
    now += 30 * DAY;
    expect(engine.liftDueBan("T", c.id + 99)).toBeNull();
    expect(store.activeBan("T", false)).not.toBeNull();
    expect(engine.liftDueBan("T", c.id)?.id).toBe(c.id);
    expect(store.activeBan("T", false)).toBeNull();
    expect(engine.liftDueBan("T", c.id)).toBeNull();
  });

  it("handles a ban lifted by hand: ends the strike and cancels the unban", () => {
    banT();
    now += 2 * DAY;
    engine.banLiftedElsewhere("T");
    expect(store.activeBan("T", false)).toBeNull();
    expect(store.dueScheduled(now + 100 * DAY)).toHaveLength(0);
    expect(store.strikes("T", false)[0]?.endsAt).toBe(now);
    expect(engine.appealable()).toEqual([]);
  });

  it("ends the strike of every ban it lifts when bans are lifted by hand, older permanent ones too", () => {
    const old = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addStrike({ userId: "T", caseId: old.id, level: 6, imposedAt: now, endsAt: null, shadow: false });
    store.addBan({ userId: "T", caseId: old.id, imposedAt: now, until: null, shadow: false });
    now += DAY;
    const newer = banT();
    now += DAY;
    engine.banLiftedElsewhere("T");
    expect(store.activeBans(false)).toEqual([]);
    const ends = store.strikes("T", false).map((s) => [s.caseId, s.endsAt]);
    expect(ends).toEqual(
      expect.arrayContaining([
        [old.id, now],
        [newer.id, now],
      ]),
    );
    now += 400 * DAY;
    expect(engine.level("T")).toBe(0);
  });

  it("leaves trial-run bans alone when a live ban is lifted", () => {
    banT(true);
    const live = new Engine(store, DEFAULT_POLICY, false, () => now);
    store.addBan({ userId: "T", caseId: 999, imposedAt: now, until: null, shadow: false });
    live.banLiftedElsewhere("T");
    expect(store.activeBan("T", false)).toBeNull();
    expect(store.activeBan("T", true)).not.toBeNull();
  });

  /**
   * A trial-run ban on T with its scheduled unban. The case is filed about someone else, because
   * T may already have an open live case; only the case's mode matters here.
   */
  const trialBanT = () => {
    const trial = new Engine(store, DEFAULT_POLICY, true, () => now);
    const c = expectOk(
      trial.fileSanction({
        proposer: by("V6"),
        target: by("V7"),
        stepId: "warn",
        rule: null,
        reason: "x",
        voice: false,
        evidence: null,
        members,
      }),
    );
    store.addBan({ userId: "T", caseId: c.id, imposedAt: now, until: now + 30 * DAY, shadow: true });
    store.schedule("unban", "T", c.id, now + 30 * DAY);
    return { trial, c };
  };

  it("keeps a trial-run ban's scheduled unban when a live ban is lifted by hand", () => {
    const { c } = trialBanT();
    banT();
    engine.banLiftedElsewhere("T");
    expect(store.dueScheduled(now + 100 * DAY).map((s) => s.caseId)).toEqual([c.id]);
  });

  it("keeps a live ban's scheduled unban when a trial-run appeal passes", () => {
    const live = banT();
    const { trial } = trialBanT();
    now += 15 * DAY;
    const a = expectOk(trial.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    ["V1", "V2", "V3", "V4", "V5"].forEach((v) => expectOk(trial.vote(a.id, v, "yes")));
    now = a.closesAt;
    trial.closeDue();
    expect(store.activeBan("T", true)).toBeNull();
    expect(store.dueScheduled(now + 100 * DAY).map((s) => s.caseId)).toEqual([live.id]);
  });

  it("leaves a newer ban alone when an appeal of an older one passes, and says it stands", () => {
    const old = banT();
    now += 30 * DAY - 2 * HOUR;
    const a = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    now += 2 * HOUR;
    expect(engine.liftDueBan("T", old.id)?.id).toBe(old.id);
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: null, shadow: false });
    now = a.closesAt;
    const [s] = engine.closeDue().filter((x) => x.case.id === a.id);
    expect(s?.effects).toEqual([{ type: "staysBanned", userId: "T", caseId: newer.id }]);
    expect(store.activeBan("T", false)?.caseId).toBe(newer.id);
    expect(store.strikes("T", false).find((x) => x.caseId === old.id)).toBeUndefined();
  });

  it("keeps a newer ban's scheduled unban when an appeal of an older one passes", () => {
    const old = banT();
    now += 30 * DAY - 2 * HOUR;
    const a = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    now += 2 * HOUR;
    for (const job of store.dueScheduled(now)) store.finishScheduled(job.id, now);
    engine.liftDueBan("T", old.id);
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: now + 60 * DAY, shadow: false });
    store.schedule("unban", "T", newer.id, now + 60 * DAY);
    now = a.closesAt;
    engine.closeDue();
    expect(store.dueScheduled(now + 100 * DAY).map((x) => x.caseId)).toEqual([newer.id]);
  });

  it("lifts an appealed ban that is still on, and says which ban keeps them out instead of unbanning", () => {
    const old = banT();
    now += 15 * DAY;
    const a = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    const until = now + 60 * DAY;
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until, shadow: false });
    store.schedule("unban", "T", newer.id, until);
    now = a.closesAt;
    const [s] = engine.closeDue().filter((x) => x.case.id === a.id);
    expect(s?.effects).toEqual([{ type: "staysBanned", userId: "T", caseId: newer.id }]);
    expect(store.activeBans(false).map((b) => b.caseId)).toEqual([newer.id]);
    expect(store.dueScheduled(now + 100 * DAY).map((x) => x.caseId)).toEqual([newer.id]);
    expect(store.strikes("T", false).find((x) => x.caseId === old.id)).toBeUndefined();
    expect(engine.appealable()).toEqual([{ userId: "T", caseId: newer.id, until, others: 0 }]);
  });

  it("names every ban that still stands after an appeal passes, newest first, permanent ones too", () => {
    const perm = expectOk(file("warn", { proposer: by("V8"), target: by("V9") }));
    store.addBan({ userId: "T", caseId: perm.id, imposedAt: now, until: null, shadow: false });
    now += DAY;
    const appealed = banT();
    now += 15 * DAY;
    const a = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    expect(a.appealOf).toBe(appealed.id);
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    const until = now + 40 * DAY;
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until, shadow: false });
    now = a.closesAt;
    const [s] = engine.closeDue().filter((x) => x.case.id === a.id);
    expect(s?.effects).toEqual([
      {
        type: "staysBanned",
        userId: "T",
        caseId: newer.id,
        bans: [
          { caseId: newer.id, until },
          { caseId: perm.id, until: null },
        ],
      },
    ]);
  });

  it("lists banned members for appeals", () => {
    const c = banT();
    expect(engine.appealable()).toEqual([{ userId: "T", caseId: c.id, until: now + 30 * DAY, others: 0 }]);
  });

  it("lists a person with two bans once, with the newest ban, the one an appeal is filed against", () => {
    const old = banT();
    now += DAY;
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: now + 30 * DAY, shadow: false });
    expect(engine.appealable()).toEqual([{ userId: "T", caseId: newer.id, until: now + 30 * DAY, others: 1 }]);
    now += 15 * DAY;
    const a = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    expect(a.appealOf).toBe(newer.id);
    expect(a.appealOf).not.toBe(old.id);
  });

  it("names the case when a ban can't be appealed yet", () => {
    const c = banT();
    const r = engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain(`case #${c.id}`);
  });

  it("says when an older ban could be appealed already but the newest one can't yet", () => {
    const old = banT();
    now += 20 * DAY;
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: now + 30 * DAY, shadow: false });
    const r = engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members });
    expect(r.ok).toBe(false);
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain(`The ban from case #${newer.id} can be appealed from`);
    expect(reason).toContain(`The older ban from case #${old.id} could be appealed already`);
    expect(reason).toContain("an appeal is always about the newest ban");
  });

  it("does not call an older ban appealable while its own failed appeal is still cooling off", () => {
    const old = banT();
    now += 15 * DAY;
    const failed = expectOk(engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members }));
    expect(failed.appealOf).toBe(old.id);
    now = failed.closesAt;
    engine.closeDue();
    expect(store.getCase(failed.id)?.status).toBe("failed");
    now += DAY;
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: now + 30 * DAY, shadow: false });
    const r = engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members });
    expect(r.ok).toBe(false);
    const reason = r.ok ? "" : r.reason;
    expect(reason).toContain(`The ban from case #${newer.id} can be appealed from`);
    expect(reason).not.toContain("could be appealed already");
  });

  it("does not mention older bans that can't be appealed yet either", () => {
    banT();
    now += DAY;
    const newer = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addBan({ userId: "T", caseId: newer.id, imposedAt: now, until: now + 30 * DAY, shadow: false });
    const r = engine.fileAppeal({ proposer: by("P"), userId: "T", reason: "sorry", members });
    expect(r.ok ? "" : r.reason).not.toContain("older ban");
  });

  // Tests from the mutation pass (agent/trib-mutants): each one fails on a code change the
  // older tests let through.

  /** A ban on `who` from a case filed about someone else, so the lanes stay free. */
  const banOf = (who: string, until: number | null, filer = "V6", about = "V7") => {
    const c = expectOk(file("warn", { proposer: by(filer), target: by(about) }));
    store.addBan({ userId: who, caseId: c.id, imposedAt: now, until, shadow: false });
    return c;
  };
  const appeal = (userId = "T", proposer = "P") =>
    engine.fileAppeal({ proposer: by(proposer), userId, reason: "sorry", members });

  it("waits the set number of days before a permanent ban can be appealed", () => {
    const c = banOf("T", null);
    const opens = now + DEFAULT_POLICY.appeal.permanentAfterDays * DAY;
    now = opens - 1;
    expect(appeal().ok ? "" : (appeal() as { reason: string }).reason).toBe(
      `The ban from case #${c.id} can be appealed from <t:${opens / 1000}:f>.`,
    );
    now = opens;
    expect(expectOk(appeal()).appealOf).toBe(c.id);
  });

  it("is not held up by failed cases about other things or other bans", () => {
    const other = banOf("V8", null, "V9", "V10");
    now += 30 * DAY;
    const failedAppeal = expectOk(appeal("V8", "V9"));
    const failedSanction = expectOk(file("warn", { proposer: by("V11"), target: by("V12") }));
    now = failedAppeal.closesAt;
    engine.closeDue();
    expect(store.getCase(failedAppeal.id)).toMatchObject({ status: "failed", appealOf: other.id });
    expect(store.getCase(failedSanction.id)?.status).toBe("failed");
    const ban = banOf("T", now + 2 * DAY);
    now += DAY;
    expect(expectOk(appeal()).appealOf).toBe(ban.id);
  });

  it("refuses a second appeal for someone while one is open", () => {
    banOf("T", null);
    now += 30 * DAY;
    const first = expectOk(appeal());
    expectNo(appeal("T", "V1"), `There's already an open case about them (case #${first.id})`);
  });

  it("says nothing more than the date when no older ban is ready", () => {
    const c = banOf("T", now + 30 * DAY);
    const r = appeal();
    expect(r.ok ? "" : r.reason).toBe(
      `The ban from case #${c.id} can be appealed from <t:${(now + 15 * DAY) / 1000}:f>.`,
    );
  });

  it("names two older bans that are ready, and only the person's own", () => {
    const a = banOf("T", null);
    now += DAY;
    const b = banOf("T", null, "V8", "V9");
    banOf("V1", null, "V10", "V11");
    now += 30 * DAY;
    const newer = banOf("T", now + 30 * DAY, "V12", "V13");
    const r = appeal();
    expect(r.ok ? "" : r.reason).toBe(
      `The ban from case #${newer.id} can be appealed from <t:${(now + 15 * DAY) / 1000}:f>.` +
        ` The older bans from cases #${b.id}, #${a.id} could be appealed already, but an appeal is always about the newest ban, so they come after that one.`,
    );
  });

  it("calls an older ban ready again once its failed appeal's wait is over", () => {
    const old = banOf("T", null);
    now += 30 * DAY;
    const failed = expectOk(appeal());
    now = failed.closesAt;
    engine.closeDue();
    const closedAt = store.getCase(failed.id)!.closedAt!;
    now += DAY;
    const unrelated = expectOk(file("warn", { proposer: by("V11"), target: by("V12") }));
    banOf("V1", null, "V2", "V3");
    now += 30 * DAY;
    const othersAppeal = expectOk(appeal("V1", "V4"));
    now = Math.max(unrelated.closesAt, othersAppeal.closesAt);
    engine.closeDue();
    expect(store.getCase(othersAppeal.id)?.status).toBe("failed");
    now = closedAt + 30 * DAY - 1;
    banOf("T", now + 30 * DAY, "V8", "V9");
    const early = appeal();
    expect(early.ok ? "" : early.reason).not.toContain("could be appealed already");
    now = closedAt + 30 * DAY;
    const late = appeal();
    expect(late.ok ? "" : late.reason).toContain(`The older ban from case #${old.id} could be appealed already`);
    expect(late.ok ? "" : late.reason).toContain("so it comes after that one.");
  });

  it("unbans after a passed appeal when only someone else has a ban", () => {
    const c = banOf("T", null);
    banOf("V1", null, "V8", "V9");
    now += 30 * DAY;
    const a = expectOk(appeal());
    voteYes(a.id, ["V2", "V3", "V4", "V5", "V10"]);
    now = a.closesAt;
    const s = engine.closeDue().find((x) => x.case.id === a.id);
    expect(s?.effects).toEqual([{ type: "unban", userId: "T" }]);
    expect(store.activeBanOf(c.id)).toBeNull();
  });

  it("knows which ban a scheduled unban may lift, and only for that person", () => {
    const c = banOf("T", now + 30 * DAY);
    expect(engine.banToLift("T", c.id)?.id).toBe(c.id);
    expect(engine.banToLift("X", c.id)).toBeNull();
    expect(engine.liftDueBan("X", c.id)).toBeNull();
    expect(store.activeBanOf(c.id)).not.toBeNull();
    now += 15 * DAY;
    const a = expectOk(appeal());
    expect(engine.banToLift("T", a.id)).toBeNull();
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    now = a.closesAt;
    engine.closeDue();
    expect(engine.banToLift("T", a.id)?.id).toBe(a.id);
    expect(engine.banToLift("X", a.id)).toBeNull();
    banOf("T", null, "V8", "V9");
    expect(engine.banToLift("T", a.id)).toBeNull();
  });

  it("does not retry a failed appeal's unban", () => {
    banOf("T", null);
    now += 30 * DAY;
    const a = expectOk(appeal());
    now = a.closesAt;
    engine.closeDue();
    store.liftBans("T", false, now);
    expect(engine.banToLift("T", a.id)).toBeNull();
  });

  it("does not count someone else's ban as another ban on the person", () => {
    const c = banOf("T", now + 30 * DAY);
    banOf("V1", null, "V8", "V9");
    expect(engine.otherBan("T", store.getCase(c.id)!)).toBeNull();
    const second = banOf("T", null, "V10", "V11");
    expect(engine.otherBan("T", store.getCase(c.id)!)?.caseId).toBe(second.id);
  });

  it("refuses a no-contact case about someone who is the other party of an open one", () => {
    const first = expectOk(
      engine.fileNoContact({ proposer: by("V1"), a: by("P"), b: by("T"), reason: "feud", members }),
    );
    expectNo(
      engine.fileNoContact({ proposer: by("V2"), a: by("T"), b: by("V5"), reason: "another", members }),
      `There's already an open case about them (case #${first.id})`,
    );
  });

  it("leaves other people's bans and strikes alone when a ban is lifted by hand", () => {
    banT();
    const other = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    store.addStrike({ userId: "V1", caseId: other.id, level: 6, imposedAt: now, endsAt: null, shadow: false });
    store.addBan({ userId: "V1", caseId: other.id, imposedAt: now, until: null, shadow: false });
    now += DAY;
    engine.banLiftedElsewhere("T");
    expect(store.activeBans(false).map((b) => b.userId)).toEqual(["V1"]);
    expect(store.strikes("V1", false)[0]?.endsAt).toBeNull();
  });

  it("does nothing in Discord when the appealed ban ran out during the vote", () => {
    const c = banOf("T", now + 2 * DAY);
    now += DAY;
    const a = expectOk(appeal());
    voteYes(a.id, ["V1", "V2", "V3", "V4", "V5"]);
    now += DAY;
    expect(engine.liftDueBan("T", c.id)?.id).toBe(c.id);
    now = a.closesAt;
    const s = engine.closeDue().find((x) => x.case.id === a.id);
    expect(s).toMatchObject({ passed: true, effects: [] });
  });

  it("says whether an unacted case passed", () => {
    const yes = expectOk(file("warn"));
    voteYes(yes.id, ["V1", "V2", "V3"]);
    const no = expectOk(file("warn", { proposer: by("V6"), target: by("V7") }));
    now = Math.max(yes.closesAt, no.closesAt);
    engine.closeDue();
    const passed = Object.fromEntries(engine.unacted().map((s) => [s.case.id, s.passed]));
    expect(passed).toEqual({ [yes.id]: true, [no.id]: false });
  });

  it("reports the breaker pause and its end", () => {
    expect(engine.breakerPausedUntil()).toBeNull();
    for (let i = 1; i <= 6; i++) file("warn", { target: by(`V${i}`), proposer: by(`V${i + 6}`) });
    expect(engine.breakerPausedUntil()).toBe(now + 60 * MIN);
    now += 60 * MIN;
    expect(engine.breakerPausedUntil()).toBeNull();
  });

  it("lets only the accused make a statement, and only while open", () => {
    const c = expectOk(file("warn"));
    expect(engine.canMakeStatement(c, "T")).toBe(true);
    expect(engine.canMakeStatement(c, "P")).toBe(false);
    expect(engine.canMakeStatement(c, "V1")).toBe(false);
    expect(engine.canMakeStatement({ ...c, status: "passed" }, "T")).toBe(false);
  });

  it("offers newcomers their track and members the cool-off plus the next level", () => {
    members.push(member("N", { joinedAt: now - 2 * DAY }));
    expect(engine.allowedSteps(by("N")).map((s) => s.id)).toEqual(DEFAULT_POLICY.newcomerSteps.map((s) => s.id));
    expect(engine.allowedSteps(by("T")).map((s) => s.id)).toEqual(["cooloff", "warn"]);
  });
});
