// The main moderation flow end to end, through the fake Discord world and a real SQLite
// database: a member is reported and voted up the ladder to a 30 day ban, which then either
// runs out, is lifted by appeal, or is lifted by hand. Then the same flow across restarts:
// the bot stops mid-vote, stops while a ban is due to lift, or crashes before posting a card.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { DAY, START, apiError, time, world, type DiscordState } from "./fake-discord.js";

const MIN = 60_000;
const voters = Array.from({ length: 13 }, (_, i) => `V${i + 1}`);
/** The accused. A snowflake, because /appeal takes a user id. */
const T = "4242";
const everyone = ["P", T, ...voters];

type World = ReturnType<typeof world>;
type Embedded = { embeds: { toJSON: () => { fields: { name: string; value: string }[] } }[] };
type Fn = ReturnType<typeof vi.fn>;
const replyText = (f: unknown) => {
  const a = (f as Fn).mock.calls[0]?.[0] as string | { content?: string } | undefined;
  return typeof a === "string" ? a : (a?.content ?? "");
};

// Each test here runs the whole bot on a database file through many cases, about 0.2 to 1 s
// alone. In a full parallel run on a loaded machine the ladder took 6 s once, past vitest's
// default 5 s, so the file gets more room (15 s, about twice the worst seen); a test that hangs still fails.
vi.setConfig({ testTimeout: 15_000 });

let dir: string;
let worlds: World[];

beforeEach(() => {
  time.now = START;
  dir = mkdtempSync(join(tmpdir(), "tribunal-flow-"));
  worlds = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const w of worlds) await w.stop().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A bot process on the database file in this test's folder. Pass `discord` to restart against the same server. */
function boot(discord?: DiscordState, opts: { shadow?: boolean; boot?: boolean } = {}): World {
  const w = world({ dbPath: join(dir, "tribunal.db"), discord, ...opts });
  worlds.push(w);
  return w;
}

/** Stop a bot process the way SIGTERM does: the client goes, the database closes. */
async function shutdown(w: World): Promise<void> {
  worlds.splice(worlds.indexOf(w), 1);
  await w.stop();
}

/** A server of 15 members who have all been around for 100 days. */
function server(opts: { shadow?: boolean } = {}): World {
  const w = boot(undefined, opts);
  for (const id of everyone) w.addMember(id);
  return w;
}

/** All rows of a table, for checking what the bot wrote. */
const rows = (w: World, table: string) =>
  w.store.db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];

async function fileCase(w: World, stepId: string, reason = "rude"): Promise<number> {
  const r = await w.slash("case", "P", { who: T, punishment: stepId, reason, voice: false });
  const text = replyText(r.editReply);
  const id = /Filed case #(\d+)/.exec(text)?.[1];
  if (!id) throw new Error(`not filed: ${text}`);
  return Number(id);
}

async function vote(w: World, caseId: number, ids: string[], value: "yes" | "no" = "yes"): Promise<void> {
  for (const id of ids) await w.button(`vote:${caseId}:${value}`, id);
}

/** Take T up the member ladder one passed case at a time, to `level`. Each case waits out its window. */
async function climb(w: World, level: number): Promise<void> {
  const steps = ["warn", "timeout-1h", "timeout-24h", "timeout-7d"].slice(0, level);
  for (const [n, stepId] of steps.entries()) {
    const id = await fileCase(w, stepId);
    await vote(w, id, voters.slice(0, n + 3)); // 3, 4, 5 and 6 yes: each step's bar
    time.now = w.store.getCase(id)!.closesAt;
    await w.tick();
    expect(w.store.getCase(id)!.status).toBe("passed");
    time.now += DAY; // keep the next filing clear of the hourly brake and the voters' memory of the last one
  }
  expect(w.engine.level(T)).toBe(level);
}

/** Climb to level 4, then pass a 30 day ban on T. Returns the ban case's id. */
async function banFor30Days(w: World): Promise<number> {
  await climb(w, 4);
  w.discord.calls.length = 0;
  const id = await fileCase(w, "ban-30d", "kept at it after the 7 day timeout");
  await vote(w, id, voters.slice(0, 10)); // 10 of 13 yes: three quarters whatever the rest vote, so it closes now
  expect(w.store.getCase(id)!.status).toBe("passed");
  return id;
}

/**
 * Give T an older permanent ban that Discord refused, then a newer 30 day ban that Discord
 * applied: two active bans on record. T serves a 30 day ban first, to reach the permanent step.
 */
async function permanentThen30Days(w: World): Promise<{ permanent: number; newer: number; bannedAt: number }> {
  await banFor30Days(w);
  time.now += 30 * DAY;
  await w.tick();
  w.addMember(T);
  time.now += DAY;

  w.guild.members.ban.mockRejectedValueOnce(apiError(50013, "Missing Permissions", 403));
  const permanent = await fileCase(w, "ban", "came back and kept at it");
  await vote(w, permanent, voters.slice(0, 10));
  expect(w.store.getCase(permanent)!.status).toBe("passed");
  expect(w.members.has(T)).toBe(true);
  time.now += DAY;

  const newer = await fileCase(w, "ban-30d", "still at it");
  await vote(w, newer, voters.slice(0, 10));
  expect(w.store.getCase(newer)!.status).toBe("passed");
  expect(w.banned.has(T)).toBe(true);
  expect(
    rows(w, "bans")
      .filter((b) => b.lifted_at === null)
      .map((b) => b.case_id),
  ).toEqual([permanent, newer]);
  w.discord.calls.length = 0;
  return { permanent, newer, bannedAt: time.now };
}

describe("report, vote, punish", () => {
  it("times a member out up the ladder, each step a passed vote, a DM, a strike and a Discord call", async () => {
    const w = server();
    await climb(w, 4);
    expect(w.discord.calls).toEqual([
      "dm",
      "dm",
      `timeout:${T}:${60 * MIN}`,
      "dm",
      `timeout:${T}:${24 * 60 * MIN}`,
      "dm",
      `timeout:${T}:${7 * 24 * 60 * MIN}`,
    ]);
    expect(rows(w, "cases").map((c) => [c.step_id, c.status])).toEqual([
      ["warn", "passed"],
      ["timeout-1h", "passed"],
      ["timeout-24h", "passed"],
      ["timeout-7d", "passed"],
    ]);
    expect(rows(w, "strikes").map((s) => s.level)).toEqual([1, 2, 3, 4]);
    expect(w.discord.logs).toHaveLength(4);
    expect(w.discord.logs[3]).toMatch(/^Case #4: Timeout 7 days passed 6-0\./);
  });

  it("fails a vote that does not reach the bar and punishes nobody", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 2));
    await vote(w, id, voters.slice(2, 5), "no");
    time.now += 30 * MIN;
    await w.tick();
    expect(w.store.getCase(id)!.status).toBe("failed");
    expect(w.discord.calls).toEqual([]);
    expect(rows(w, "strikes")).toEqual([]);
    expect(w.discord.logs).toEqual(["Case #1: Warning failed 2-3."]);
    const again = await w.slash("case", "P", { who: T, punishment: "warn", reason: "rude" });
    expect(replyText(again.editReply)).toContain("can't be proposed again until");
  });

  it("bans for 30 days, writes the ban and its lifting date, and closes the card", async () => {
    const w = server();
    const id = await banFor30Days(w);
    expect(w.discord.calls).toEqual(["dm", "ban"]);
    expect(w.banned.has(T)).toBe(true);
    expect(rows(w, "bans")).toEqual([
      { user_id: T, case_id: id, imposed_at: time.now, until: time.now + 30 * DAY, lifted_at: null, shadow: 0 },
    ]);
    expect(rows(w, "scheduled")).toEqual([
      { id: 1, kind: "unban", user_id: T, case_id: id, due_at: time.now + 30 * DAY, done_at: null },
    ]);
    expect(rows(w, "strikes").at(-1)).toMatchObject({ case_id: id, level: 5, ends_at: time.now + 30 * DAY });
    const card = w.discord.posted.find((p) => p.id === w.store.getCase(id)!.messageId)!;
    expect((card.edits.at(-1) as { components: unknown[] }).components).toEqual([]);
    expect(w.discord.logs.at(-1)).toMatch(/^Case #5: Ban 30 days passed 10-0\./);
  });
});

describe("the card", () => {
  it("does not leave an open card for a case that closed while Discord was still taking it", async () => {
    const w = server();
    type Send = (payload: unknown) => Promise<unknown>;
    const channel = (await w.guild.channels.fetch("200")) as { send: Mock<Send> };
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const send = channel.send.getMockImplementation()!;
    channel.send.mockImplementationOnce(async (payload: unknown) => {
      await held;
      return send(payload);
    });
    await w.slash("case", "P", { who: T, punishment: "warn", reason: "rude", voice: false });
    const id = w.store.openCases()[0]!.id;
    // Discord is slow with the open card; the window runs out and the clock closes the case meanwhile.
    time.now = w.store.getCase(id)!.closesAt;
    await w.tick();
    expect(w.store.getCase(id)!.status).toBe("failed");
    release();
    for (let n = 0; n < 6; n++) await new Promise((r) => setTimeout(r, 0));
    const live = w.discord.posted.filter((p) => !p.deleted);
    expect(live).toHaveLength(1);
    expect((live[0]!.payload as { components: unknown[] }).components).toEqual([]);
  });
});

describe("after the ban", () => {
  it("lifts a 30 day ban by itself when it runs out, and keeps the level for the next step", async () => {
    const w = server();
    const id = await banFor30Days(w);
    const bannedAt = time.now;

    time.now = bannedAt + 30 * DAY - MIN;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm", "ban"]);

    time.now = bannedAt + 30 * DAY;
    await w.tick();
    await w.tick();
    expect(w.discord.calls).toEqual(["dm", "ban", "unban"]);
    expect(w.banned.has(T)).toBe(false);
    expect(rows(w, "bans")[0]).toMatchObject({ case_id: id, lifted_at: time.now });
    expect(rows(w, "scheduled")[0]).toMatchObject({ done_at: time.now });
    expect(w.discord.logs.at(-1)).toBe(`Case #${id}: lifted <@${T}>'s ban, time served.`);
    expect(w.engine.level(T)).toBe(5);

    const appeal = await w.slash("appeal", "V1", { who: T, reason: "served" });
    expect(replyText(appeal.editReply)).toBe("That person doesn't have an active ban from the bot.");
  });

  it("lifts the ban early when an appeal passes, voids its strike, and does not unban twice", async () => {
    const w = server();
    const banCase = await banFor30Days(w);
    const bannedAt = time.now;

    time.now = bannedAt + 14 * DAY;
    const early = await w.slash("appeal", "V1", { who: T, reason: "they apologised" });
    expect(replyText(early.editReply)).toContain("can be appealed from");

    time.now = bannedAt + 15 * DAY;
    const filed = await w.slash("appeal", "V1", { who: T, reason: "they apologised" });
    expect(replyText(filed.editReply)).toContain("Filed case #6");
    expect(w.store.getCase(6)).toMatchObject({ kind: "appeal", targetId: T, appealOf: banCase });
    expect(w.store.getCase(6)!.electorate).not.toContain(T);

    await vote(w, 6, ["P", "V2", "V3", "V4", "V5", "V6", "V7"]);
    expect(w.store.getCase(6)!.status).toBe("passed");
    expect(w.discord.calls).toEqual(["dm", "ban", "unban"]);
    expect(w.banned.has(T)).toBe(false);
    expect(rows(w, "bans")[0]).toMatchObject({ lifted_at: time.now });
    expect(rows(w, "strikes").find((s) => s.case_id === banCase)).toMatchObject({ voided: 1 });
    expect(rows(w, "scheduled")[0]).toMatchObject({ done_at: time.now });
    expect(w.engine.level(T)).toBeLessThan(5);

    time.now = bannedAt + 31 * DAY;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm", "ban", "unban"]);
  });

  it("keeps the ban when an appeal fails, and lifts it on time", async () => {
    const w = server();
    await banFor30Days(w);
    const bannedAt = time.now;
    time.now = bannedAt + 15 * DAY;
    await w.slash("appeal", "V1", { who: T, reason: "please" });
    await vote(w, 6, voters.slice(1, 9), "no");
    expect(w.store.getCase(6)!.status).toBe("failed");
    expect(w.discord.calls).toEqual(["dm", "ban"]);

    time.now = bannedAt + 16 * DAY;
    const retry = await w.slash("appeal", "P", { who: T, reason: "please" });
    expect(replyText(retry.editReply)).toContain("An appeal for this ban failed");

    time.now = bannedAt + 30 * DAY;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm", "ban", "unban"]);
  });

  it("tries the unban again when Discord fails it, instead of leaving the ban on for good", async () => {
    const w = server();
    const id = await banFor30Days(w);
    const bannedAt = time.now;
    w.guild.members.unban.mockRejectedValueOnce(apiError(0, "500 Internal Server Error", 500));

    time.now = bannedAt + 30 * DAY;
    await w.tick();
    expect(w.banned.has(T)).toBe(true);
    expect(w.discord.logs.at(-1)).toContain("Could not unban: 500 Internal Server Error");
    expect(w.discord.logs.at(-1)).toContain(`Trying again <t:${Math.floor((time.now + 60 * MIN) / 1000)}:R>.`);
    expect(w.store.activeBan(T, false)).toMatchObject({ caseId: id });
    const unbanCalls = () => w.guild.members.unban.mock.calls.length;
    const asked = unbanCalls();
    time.now += 59 * MIN;
    await w.tick();
    expect(unbanCalls()).toBe(asked);
    expect(w.store.dueScheduled(time.now + MIN)).toMatchObject([{ kind: "unban", userId: T, caseId: id }]);

    time.now += MIN;
    await w.tick();
    expect(w.banned.has(T)).toBe(false);
    expect(w.store.activeBan(T, false)).toBeNull();
    expect(w.discord.logs.at(-1)).toBe(`Case #${id}: lifted <@${T}>'s ban, time served.`);
    await w.tick();
    expect(w.discord.calls.filter((c) => c === "unban")).toHaveLength(1);
  });

  it("keeps an older permanent ban when a newer 30 day ban is lifted by appeal", async () => {
    const w = server();
    const { permanent, newer, bannedAt } = await permanentThen30Days(w);

    time.now = bannedAt + 15 * DAY;
    const filed = await w.slash("appeal", "V1", { who: T, reason: "they apologised" });
    const appealId = Number(/Filed case #(\d+)/.exec(replyText(filed.editReply))?.[1]);
    expect(w.store.getCase(appealId)).toMatchObject({ kind: "appeal", appealOf: newer });
    await vote(w, appealId, ["P", "V2", "V3", "V4", "V5", "V6", "V7"]);
    expect(w.store.getCase(appealId)!.status).toBe("passed");

    expect(w.discord.calls).not.toContain("unban");
    expect(w.banned.has(T)).toBe(true);
    expect(w.store.activeBan(T, false)).toMatchObject({ caseId: permanent });
    expect(rows(w, "bans").find((b) => b.case_id === newer)).toMatchObject({ lifted_at: time.now });
    const stays = `<@${T}> stays banned under case #${permanent}.`;
    expect(w.discord.logs.at(-1)).toContain(stays);
    const card = w.discord.posted.find((p) => p.id === w.store.getCase(appealId)!.messageId)!;
    const embed = (card.edits.at(-1) as Embedded).embeds[0]!.toJSON();
    expect(embed.fields.find((f) => f.name === "Action")?.value).toBe(stays);

    time.now = bannedAt + 31 * DAY;
    await w.tick();
    await w.tick();
    expect(w.discord.calls).not.toContain("unban");
    expect(w.store.activeBan(T, false)).toMatchObject({ caseId: permanent });
  });

  it("keeps an older permanent ban when a newer 30 day ban runs out", async () => {
    const w = server();
    const { permanent, newer, bannedAt } = await permanentThen30Days(w);

    time.now = bannedAt + 30 * DAY;
    await w.tick();
    await w.tick();
    expect(w.discord.calls).not.toContain("unban");
    expect(w.banned.has(T)).toBe(true);
    expect(w.store.activeBan(T, false)).toMatchObject({ caseId: permanent });
    expect(rows(w, "bans").find((b) => b.case_id === newer)).toMatchObject({ lifted_at: time.now });
    expect(w.discord.logs.at(-1)).toContain(`still banned by case #${permanent}`);
  });

  it("follows a ban lifted by hand in Discord: no unban later, the strike ends then", async () => {
    const w = server();
    const banCase = await banFor30Days(w);
    const bannedAt = time.now;
    time.now = bannedAt + 3 * DAY;
    await w.unbanByHand(T);
    expect(rows(w, "bans")[0]).toMatchObject({ lifted_at: time.now });
    expect(rows(w, "scheduled")[0]).toMatchObject({ done_at: time.now });
    expect(rows(w, "strikes").find((s) => s.case_id === banCase)).toMatchObject({ ends_at: time.now });

    time.now = bannedAt + 30 * DAY;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm", "ban"]);
  });

  it("holds a timeout for someone who left, and applies it once when they come back", async () => {
    const w = server();
    await climb(w, 1);
    const id = await fileCase(w, "timeout-1h");
    await vote(w, id, voters.slice(0, 4));
    w.members.delete(T); // they leave before the vote closes
    w.discord.calls.length = 0;
    time.now = w.store.getCase(id)!.closesAt;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm"]);
    expect(rows(w, "pending")).toMatchObject([{ kind: "timeout", user_id: T, case_id: id, minutes: 60 }]);
    expect(w.discord.logs.at(-1)).toContain("the timeout will be applied if they come back");

    time.now += 2 * DAY;
    await w.join(T);
    expect(w.discord.calls).toEqual(["dm", `timeout:${T}:${60 * MIN}`]);
    expect(rows(w, "pending")).toEqual([]);
    await w.join(T);
    expect(w.discord.calls).toEqual(["dm", `timeout:${T}:${60 * MIN}`]);
  });
});

describe("restarts", () => {
  it("carries a vote across a restart: the votes stay, the card keeps updating, the case closes", async () => {
    const before = server();
    const id = await fileCase(before, "warn");
    await vote(before, id, ["V1", "V2"]);
    await shutdown(before);

    time.now += 5 * MIN;
    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.store.votes(id).map((v) => v.voterId)).toEqual(["V1", "V2"]);
    expect(after.discord.posted).toHaveLength(1); // no second card

    const v3 = await after.button(`vote:${id}:yes`, "V3");
    expect(replyText(v3.reply)).toContain("Recorded **yes**. 3 of 13");
    expect(after.discord.posted[0]!.edits).toHaveLength(3);

    time.now = after.store.getCase(id)!.closesAt;
    await after.tick();
    expect(after.store.getCase(id)!.status).toBe("passed");
    expect(after.discord.calls).toEqual(["dm"]);
    expect(after.discord.logs).toEqual([`Case #${id}: Warning passed 3-0. Warned <@${T}> by DM.`]);
  });

  it("closes a vote whose deadline passed while the bot was down, at startup", async () => {
    const before = server();
    const id = await fileCase(before, "warn");
    await vote(before, id, ["V1", "V2", "V3"]);
    await shutdown(before);

    time.now += 3 * 60 * MIN;
    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.store.getCase(id)).toMatchObject({ status: "passed", closedAt: time.now });
    expect(after.discord.calls).toEqual(["dm"]);
    expect((after.discord.posted[0]!.edits.at(-1) as { components: unknown[] }).components).toEqual([]);
    const late = await after.button(`vote:${id}:no`, "V4");
    expect(replyText(late.reply)).toBe(`Case #${id} is closed.`);
  });

  it("lifts a ban that ran out while the bot was down, at startup, once", async () => {
    const before = server();
    await banFor30Days(before);
    const bannedAt = time.now;
    await shutdown(before);

    time.now = bannedAt + 32 * DAY;
    const after = boot(before.discord, { boot: true });
    await after.ready();
    await after.tick();
    expect(after.discord.calls).toEqual(["dm", "ban", "unban"]);
    expect(after.banned.has(T)).toBe(false);
    expect(after.store.activeBan(T, false)).toBeNull();
  });

  it("does not act on a case again after a restart", async () => {
    const before = server();
    await banFor30Days(before);
    await shutdown(before);
    time.now += 60 * MIN;
    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.discord.calls).toEqual(["dm", "ban"]);
  });

  it("carries out a vote that was decided just before a crash", async () => {
    const before = server();
    await climb(before, 4);
    before.discord.calls.length = 0;
    const id = await fileCase(before, "ban-30d");
    await vote(before, id, voters.slice(0, 9));
    // The deciding vote is saved, then the process dies before it reaches Discord.
    const r = before.engine.vote(id, "V10", "yes");
    expect(r.ok && r.value.settled?.passed).toBe(true);
    await shutdown(before);

    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.discord.calls).toEqual(["dm", "ban"]);
    expect(after.banned.has(T)).toBe(true);
    const card = after.discord.posted.find((p) => p.id === after.store.getCase(id)!.messageId)!;
    expect((card.edits.at(-1) as { components: unknown[] }).components).toEqual([]);
    expect(after.discord.logs.at(-1)).toMatch(new RegExp(`^Case #${id}: Ban 30 days passed 10-0\\.`));

    // And only once.
    await shutdown(after);
    const again = boot(before.discord, { boot: true });
    await again.ready();
    expect(again.discord.calls).toEqual(["dm", "ban"]);
  });

  it("starts even when Discord refuses a card it owes from before a crash, and posts the others", async () => {
    const before = server();
    const members = [...before.members.values()].map(info);
    const by = (id: string) => members.find((m) => m.id === id)!;
    for (const [proposer, target] of [
      ["P", T],
      ["V1", "V2"],
    ] as const) {
      const r = before.engine.fileSanction({
        proposer: by(proposer),
        target: by(target),
        stepId: "warn",
        rule: null,
        reason: "rude",
        voice: false,
        evidence: null,
        members,
      });
      if (!r.ok) throw new Error(r.reason);
    }
    await shutdown(before);

    const after = boot(before.discord, { boot: true });
    const court = (await after.guild.channels.fetch("200")) as { send: Fn };
    court.send.mockRejectedValueOnce(apiError(50035, "Invalid Form Body", 400));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await after.ready();
    expect(after.discord.posted).toHaveLength(1);
    expect(after.store.getCase(2)!.messageId).toBe(after.discord.posted[0]!.id);
    // The clock runs: the startup did not stop at the refused card.
    time.now += 31 * MIN;
    await after.tick();
    expect(after.store.getCase(2)!.status).toBe("failed");
  });

  it("posts the card for a case filed just before a crash, and the vote goes on from there", async () => {
    const before = server();
    // The case is in the database but the bot died before the card went out.
    const members = [...before.members.values()];
    const filed = before.engine.fileSanction({
      proposer: { ...info(members.find((m) => m.id === "P")!) },
      target: { ...info(members.find((m) => m.id === T)!) },
      stepId: "warn",
      rule: null,
      reason: "rude",
      voice: false,
      evidence: null,
      members: members.map(info),
    });
    if (!filed.ok) throw new Error(filed.reason);
    expect(before.discord.posted).toHaveLength(0);
    await shutdown(before);

    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.discord.posted).toHaveLength(1);
    expect(after.store.getCase(filed.value.id)!.messageId).toBe(after.discord.posted[0]!.id);
    await vote(after, filed.value.id, ["V1", "V2", "V3"]);
    time.now = after.store.getCase(filed.value.id)!.closesAt;
    await after.tick();
    expect(after.discord.calls).toEqual(["dm"]);
  });

  it("keeps a timeout owed to someone who left across a restart", async () => {
    const before = server();
    await climb(before, 1);
    const id = await fileCase(before, "timeout-1h");
    await vote(before, id, voters.slice(0, 4));
    before.members.delete(T);
    time.now = before.store.getCase(id)!.closesAt;
    await before.tick();
    await shutdown(before);

    const after = boot(before.discord, { boot: true });
    await after.ready();
    before.discord.calls.length = 0;
    await after.join(T);
    expect(after.discord.calls).toEqual([`timeout:${T}:${60 * MIN}`]);
  });
});

describe("switching between trial run and live", () => {
  it("does not carry out a trial-run vote that was still open when the server went live", async () => {
    const trial = server({ shadow: true });
    await climb(trial, 4);
    const id = await fileCase(trial, "ban-30d");
    await vote(trial, id, voters.slice(0, 5));
    await shutdown(trial);

    // The owner sets "shadow": false and restarts, as the README says.
    const live = boot(trial.discord, { boot: true, shadow: false });
    await live.ready();
    trial.discord.calls.length = 0;
    await vote(live, id, voters.slice(5, 10));
    expect(live.store.getCase(id)).toMatchObject({ status: "passed", shadow: true });
    expect(live.discord.calls).toEqual(["dm"]);
    expect(live.banned.has(T)).toBe(false);
    expect(live.discord.logs.at(-1)).toContain(`Would ban <@${T}> for 30 days.`);
  });

  it("still lifts a live ban on time after the server goes back to a trial run", async () => {
    const live = server();
    await banFor30Days(live);
    const bannedAt = time.now;
    await shutdown(live);

    const trial = boot(live.discord, { boot: true, shadow: true });
    await trial.ready();
    time.now = bannedAt + 30 * DAY;
    await trial.tick();
    expect(trial.discord.calls).toEqual(["dm", "ban", "unban"]);
    expect(trial.banned.has(T)).toBe(false);
    expect(trial.store.activeBan(T, false)).toBeNull();
    expect(trial.discord.logs.at(-1)).toContain("lifted <@4242>'s ban");
  });
});

/** MemberInfo for a fake member, the way members.ts builds it. */
function info(m: { id: string; displayName: string; joinedTimestamp: number }) {
  return {
    id: m.id,
    name: m.displayName,
    isBot: false,
    immune: false,
    joinedAt: m.joinedTimestamp,
    timedOutUntil: null,
    voiceChannelId: null,
  };
}
