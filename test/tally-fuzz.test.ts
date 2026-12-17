// Vote counting under any order of votes, changed votes and repeated votes.
// The model: each eligible voter's last vote counts once; nothing else counts.
// Discord has no way to take a vote back, only to press the other button, so
// a changed vote is the retraction here.

import { describe, expect, it } from "vitest";
import { Engine, type MemberInfo } from "../src/engine/engine.js";
import { meets, type Count, type Requirement } from "../src/engine/tally.js";
import { DEFAULT_POLICY, type Share } from "../src/policy.js";
import { Store } from "../src/store.js";
import type { CaseRecord, NewCase, VoteValue } from "../src/types.js";
import { forSeeds, type Rand } from "./random.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 2, 1, 12);
/** Thousands of SQLite writes per test: room for slow CI machines. */
const SLOW = 60_000;

interface Scenario {
  electorate: string[];
  witnesses: string[];
  requirement: Requirement;
  /** Votes in the order they are pressed, from voters on and off the list. */
  votes: [string, VoteValue][];
}

function scenario(r: Rand): Scenario {
  const people = Array.from({ length: r.int(1, 20) }, (_, i) => `V${i}`);
  const electorate = people.filter(() => r.chance(0.8));
  if (electorate.length === 0) electorate.push(people[0]!);
  const witnesses = people.filter(() => r.chance(0.3));
  const yes = r.int(1, electorate.length);
  const requirement: Requirement = {
    yes,
    share: r.pick<Share>(["majority", "two-thirds", "three-quarters"]),
    witnessYes: r.chance(0.5) ? 0 : r.int(0, Math.min(yes, witnesses.filter((w) => electorate.includes(w)).length)),
    closeOnThreshold: r.chance(0.3),
  };
  const outsiders = ["P", "T", "stranger"];
  const votes = Array.from({ length: r.int(0, 50) }, (): [string, VoteValue] => [
    r.chance(0.1) ? r.pick(outsiders) : r.pick(people),
    r.chance(0.5) ? "yes" : "no",
  ]);
  return { electorate, witnesses, requirement, votes };
}

/** What the count should be: last vote per eligible voter. */
function model(s: Pick<Scenario, "electorate" | "witnesses">, votes: [string, VoteValue][]): Count {
  const last = new Map<string, VoteValue>();
  for (const [v, value] of votes) if (s.electorate.includes(v)) last.set(v, value);
  const yesVoters = [...last].filter(([, value]) => value === "yes").map(([v]) => v);
  const eligibleWitnesses = new Set(s.witnesses.filter((w) => s.electorate.includes(w)));
  return {
    yes: yesVoters.length,
    no: last.size - yesVoters.length,
    witnessYes: yesVoters.filter((v) => eligibleWitnesses.has(v)).length,
    remaining: new Set(s.electorate).size - last.size,
    witnessRemaining: [...eligibleWitnesses].filter((w) => !last.has(w)).length,
  };
}

/**
 * A fresh case on `store`. Opening a database is the slow part, so a test opens
 * one and files every seed's case in it; cases don't see each other's votes.
 */
/**
 * The early-close rule worked out by brute force, independent of decide():
 * with the votes cast so far standing, try every way the people who haven't
 * voted could still vote (or not), and see whether the result can differ.
 */
function certain(req: Requirement, m: Count): "pass" | "fail" | "open" {
  if (req.closeOnThreshold && meets(req, m.yes, m.no, m.witnessYes)) return "pass";
  const others = m.remaining - m.witnessRemaining;
  const seen = new Set<boolean>();
  for (let wy = 0; wy <= m.witnessRemaining; wy++) {
    for (let oy = 0; oy <= others; oy++) {
      for (let no = 0; no <= m.remaining - wy - oy; no++) {
        seen.add(meets(req, m.yes + wy + oy, m.no + no, m.witnessYes + wy));
        if (seen.size === 2) return "open";
      }
    }
  }
  return seen.has(true) ? "pass" : "fail";
}

function setup(s: Pick<Scenario, "electorate" | "witnesses" | "requirement">, store: Store) {
  let now = T0;
  const engine = new Engine(store, DEFAULT_POLICY, false, () => now);
  const draft: NewCase = {
    kind: "sanction",
    track: "member",
    stepId: "warn",
    targetId: "T",
    partyBId: null,
    proposerId: "P",
    rule: null,
    reason: "rude",
    voice: s.witnesses.length > 0,
    evidence: null,
    electorate: s.electorate,
    witnesses: s.witnesses,
    requirement: s.requirement,
    targetLevel: 0,
    filedAt: now,
    closesAt: now + 30 * MIN,
    shadow: false,
    appealOf: null,
  };
  const c = store.insertCase(draft);
  return {
    store,
    engine,
    id: c.id,
    get: (): CaseRecord => store.getCase(c.id)!,
    tick: (ms: number) => (now += ms),
  };
}

const countOf = (t: Count): Count => ({
  yes: t.yes,
  no: t.no,
  witnessYes: t.witnessYes,
  remaining: t.remaining,
  witnessRemaining: t.witnessRemaining,
});

describe("tally against the model", () => {
  it(
    "counts each eligible voter's last vote once, whatever came before",
    () => {
      const store = new Store(":memory:");
      forSeeds(500, (r) => {
        const s = scenario(r);
        const { engine, id, get, tick } = setup(s, store);
        for (const [v, value] of s.votes) {
          store.castVote(id, v, value, T0);
          tick(r.int(0, 2) * 1000);
        }
        expect(countOf(engine.tally(get()))).toEqual(model(s, s.votes));
      });
    },
    SLOW,
  );

  it(
    "gives the same count for any order that ends with the same vote per person",
    () => {
      const store = new Store(":memory:");
      forSeeds(500, (r) => {
        const s = scenario(r);
        const finalVotes = new Map<string, VoteValue>();
        for (const [v, value] of s.votes) finalVotes.set(v, value);
        // Shuffle everything, then replay each person's final vote last, in shuffled order.
        const reordered = [...r.shuffle(s.votes), ...r.shuffle([...finalVotes])];
        const a = setup(s, store);
        const b = setup(s, store);
        for (const [v, value] of s.votes) a.store.castVote(a.id, v, value, T0);
        for (const [v, value] of reordered) b.store.castVote(b.id, v, value, T0);
        expect(countOf(b.engine.tally(b.get()))).toEqual(countOf(a.engine.tally(a.get())));
        expect(b.engine.tally(b.get()).decision).toBe(a.engine.tally(a.get()).decision);
      });
    },
    SLOW,
  );

  it(
    "pressing the same button again changes nothing",
    () => {
      const store = new Store(":memory:");
      forSeeds(300, (r) => {
        const s = scenario(r);
        const once = setup(s, store);
        const twice = setup(s, store);
        for (const [v, value] of s.votes) once.store.castVote(once.id, v, value, T0);
        for (const [v, value] of s.votes.flatMap((x) => (r.chance(0.5) ? [x, x] : [x, x, x]))) {
          twice.store.castVote(twice.id, v, value, T0);
        }
        expect(countOf(twice.engine.tally(twice.get()))).toEqual(countOf(once.engine.tally(once.get())));
      });
    },
    SLOW,
  );
});

describe("voting through the engine", () => {
  it(
    "accepts only listed voters, reports the vote being replaced, and closes exactly when the outcome is certain",
    () => {
      const store = new Store(":memory:");
      forSeeds(300, (r) => {
        const s = scenario(r);
        const { engine, id, get, tick } = setup(s, store);
        const accepted: [string, VoteValue][] = [];
        let closed = false;
        for (const [v, value] of s.votes) {
          tick(r.int(0, 20) * 1000);
          const result = engine.vote(id, v, value);
          if (closed) {
            expect(result.ok).toBe(false);
            continue;
          }
          if (!s.electorate.includes(v)) {
            expect(result.ok).toBe(false);
            continue;
          }
          if (!result.ok) throw new Error(`refused a listed voter: ${result.reason}`);
          const previous = [...accepted].reverse().find(([w]) => w === v)?.[1] ?? null;
          expect(result.value.previous).toBe(previous);
          accepted.push([v, value]);
          const expected = certain(s.requirement, model(s, accepted));
          if (result.value.settled) {
            expect(expected).not.toBe("open");
            expect(result.value.settled.passed).toBe(expected === "pass");
            closed = true;
          } else {
            expect(expected).toBe("open");
            expect(countOf(engine.tally(get()))).toEqual(model(s, accepted));
          }
        }
        if (!closed) {
          tick(31 * MIN);
          const [settled] = engine.closeDue();
          const m = model(s, accepted);
          expect(settled?.passed).toBe(meets(s.requirement, m.yes, m.no, m.witnessYes));
        }
        expect(get().status).not.toBe("open");
      });
    },
    SLOW,
  );
});
describe("a member listed twice", () => {
  const member = (id: string): MemberInfo => ({
    id,
    name: id,
    isBot: false,
    immune: false,
    joinedAt: T0 - 100 * DAY,
    timedOutUntil: null,
    voiceChannelId: null,
  });

  it("is one voter on the frozen list, so the count of who is left stays right", () => {
    const now = T0;
    const store = new Store(":memory:");
    const engine = new Engine(store, DEFAULT_POLICY, false, () => now);
    const members = ["P", "T", "A", "B", "C", "D"].map(member);
    const filed = engine.fileSanction({
      proposer: members[0]!,
      target: members[1]!,
      stepId: "warn",
      rule: null,
      reason: "rude",
      voice: false,
      evidence: null,
      members: [...members, member("A"), member("A")],
    });
    if (!filed.ok) throw new Error(filed.reason);
    expect(filed.value.electorate).toEqual(["A", "B", "C", "D"]);
    engine.vote(filed.value.id, "A", "yes");
    expect(engine.tally(store.getCase(filed.value.id)!).remaining).toBe(3);
  });
});
