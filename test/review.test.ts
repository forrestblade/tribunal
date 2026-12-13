// Failures between the bot and Discord, and between the bot's own moving parts: a reply that
// cannot be sent, a card that cannot be posted, a vote and a restart settling the same case,
// a crash in the middle of an unban, Discord's limit on fetching the member list.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Court } from "../src/discord/court.js";
import { DAY, START, apiError, time, world, type DiscordState } from "./fake-discord.js";

const MIN = 60_000;
const voters = Array.from({ length: 13 }, (_, i) => `V${i + 1}`);
const T = "4242";
const everyone = ["P", T, ...voters];

type World = ReturnType<typeof world>;
type Fn = ReturnType<typeof vi.fn>;
const replyText = (f: unknown) => {
  const a = (f as Fn).mock.calls[0]?.[0] as string | { content?: string } | undefined;
  return typeof a === "string" ? a : (a?.content ?? "");
};
const flush = async (n = 10) => {
  for (let k = 0; k < n; k++) await new Promise((r) => setTimeout(r, 0));
};

let dir: string;
let worlds: World[];

beforeEach(() => {
  time.now = START;
  dir = mkdtempSync(join(tmpdir(), "tribunal-review-"));
  worlds = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const w of worlds) await w.stop().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function boot(discord?: DiscordState, opts: { boot?: boolean } = {}): World {
  const w = world({ dbPath: join(dir, "tribunal.db"), discord, ...opts });
  worlds.push(w);
  return w;
}

function server(): World {
  const w = boot();
  for (const id of everyone) w.addMember(id);
  return w;
}

const courtOf = (w: World) => (w.bot as unknown as { live: { court: Court } }).live.court;
const courtChannel = async (w: World) => (await w.guild.channels.fetch("200")) as { send: Fn; messages: { fetch: Fn } };
const actedAt = (w: World, id: number) =>
  (w.store.db.prepare("SELECT acted_at FROM cases WHERE id = ?").get(id) as { acted_at: number | null }).acted_at;

/** Hold the next DM in flight until the test lets it go. */
function holdDm(w: World): { release: () => void } {
  let release!: () => void;
  const user = { id: T, username: `user-${T}`, send: vi.fn(async () => w.discord.calls.push("dm")) };
  const held = new Promise<typeof user>((r) => (release = () => r(user)));
  w.guild.client.users.fetch.mockImplementationOnce(() => held);
  return { release };
}

async function fileCase(w: World, stepId: string, by = "P", who = T): Promise<number> {
  const r = await w.slash("case", by, { who, punishment: stepId, reason: "rude", voice: false });
  const id = /Filed case #(\d+)/.exec(replyText(r.editReply))?.[1];
  if (!id) throw new Error(`not filed: ${replyText(r.editReply)}`);
  return Number(id);
}

async function vote(w: World, caseId: number, ids: string[], value: "yes" | "no" = "yes"): Promise<void> {
  for (const id of ids) await w.button(`vote:${caseId}:${value}`, id);
}

async function banFor30Days(w: World): Promise<number> {
  const steps = ["warn", "timeout-1h", "timeout-24h", "timeout-7d"];
  for (const [n, stepId] of steps.entries()) {
    const id = await fileCase(w, stepId);
    await vote(w, id, voters.slice(0, n + 3));
    time.now = w.store.getCase(id)!.closesAt;
    await w.tick();
    time.now += DAY;
  }
  w.discord.calls.length = 0;
  const id = await fileCase(w, "ban-30d");
  await vote(w, id, voters.slice(0, 10));
  expect(w.store.getCase(id)!.status).toBe("passed");
  return id;
}

describe("a vote that decides a case", () => {
  it("still carries the case out when Discord refuses the voter's reply", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 6));
    // The seventh yes of 13 decides it. Discord has already dropped the interaction.
    await w.emit({
      isButton: () => true,
      customId: `vote:${id}:yes`,
      user: { id: "V7" },
      reply: vi.fn(async () => {
        throw apiError(10062, "Unknown interaction");
      }),
    });
    expect(w.store.getCase(id)!.status).toBe("passed");
    expect(w.discord.calls).toEqual(["dm"]);
    expect(actedAt(w, id)).not.toBeNull();
    expect(w.discord.logs).toEqual([`Case #${id}: Warning passed 7-0. Warned <@${T}> by DM.`]);
  });

  it("does not tell the voter something went wrong when only the card edit failed", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    const channel = await courtChannel(w);
    channel.messages.fetch.mockResolvedValueOnce({
      edit: vi.fn(async () => {
        throw apiError(50013, "Missing Permissions", 403);
      }),
    });
    const v1 = await w.button(`vote:${id}:yes`, "V1");
    expect(v1.reply).toHaveBeenCalledTimes(1);
    expect(replyText(v1.reply)).toContain("Recorded **yes**");
    expect(v1.followUp).not.toHaveBeenCalled();
  });

  it("carries a case out once when startup's catch-up runs while a vote is still settling it", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 6));
    // The deciding vote's DM is still on its way to Discord...
    const held = holdDm(w);
    await w.button(`vote:${id}:yes`, "V7");
    expect(w.store.getCase(id)!.status).toBe("passed");
    // ...when the startup catch-up looks for decided cases not yet carried out.
    await courtOf(w).finishUnacted();
    held.release();
    await flush();
    expect(w.discord.calls).toEqual(["dm"]);
    expect(w.discord.logs).toHaveLength(1);
  });

  it("does not carry out a case again from a stale list of cases still to carry out", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 6));
    // The startup catch-up took its list before this vote; it reaches the case after the vote carried it out.
    const r = w.engine.vote(id, "V7", "yes");
    if (!r.ok || !r.value.settled) throw new Error("not settled");
    await courtOf(w).settle(r.value.settled);
    await courtOf(w).settle(r.value.settled);
    expect(w.discord.calls).toEqual(["dm"]);
    expect(w.discord.logs).toHaveLength(1);
  });

  it("still logs the result when the court card cannot be posted or edited", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 3));
    const channel = await courtChannel(w);
    channel.messages.fetch.mockRejectedValue(apiError(10003, "Unknown Channel"));
    channel.send.mockRejectedValue(apiError(10003, "Unknown Channel"));
    time.now = w.store.getCase(id)!.closesAt;
    await w.tick();
    expect(w.discord.calls).toEqual(["dm"]);
    expect(w.discord.logs).toHaveLength(1);
    expect(w.discord.logs[0]).toMatch(new RegExp(`^Case #${id}: Warning passed 3-0\\.`));
    expect(w.discord.logs[0]).toContain("Could not update the card");
  });
});

describe("filing", () => {
  it("posts the card later when Discord refuses it at filing, and says the case is filed", async () => {
    const w = server();
    const channel = await courtChannel(w);
    channel.send.mockRejectedValueOnce(apiError(50013, "Missing Permissions", 403));
    const r = await w.slash("case", "P", { who: T, punishment: "warn", reason: "rude", voice: false });
    expect(replyText(r.editReply)).toContain("Filed case #1");
    expect(w.store.getCase(1)!.messageId).toBeNull();

    time.now += MIN;
    await w.tick();
    expect(w.discord.posted).toHaveLength(1);
    expect(w.store.getCase(1)!.messageId).toBe(w.discord.posted[0]!.id);
    await w.tick();
    expect(w.discord.posted).toHaveLength(1);
  });

  it("files from the member cache when Discord rate-limits the full member list", async () => {
    const w = server();
    await fileCase(w, "warn");
    // Discord allows one full member request per guild every 30 seconds.
    w.guild.members.fetch.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Request with opcode 8 was rate limited."), { name: "GatewayRateLimitError" });
    });
    const second = await w.slash("case", "V1", { who: "V2", punishment: "warn", reason: "rude", voice: false });
    expect(replyText(second.editReply)).toContain("Filed case #2");
  });
});

describe("appeal autocomplete", () => {
  it("finds a banned person by name even when more than 25 people are banned", async () => {
    const w = server();
    for (let n = 0; n < 30; n++) {
      w.store.addBan({ userId: `${5000 + n}`, caseId: n + 1, imposedAt: START + n * MIN, until: null, shadow: false });
    }
    const respond = vi.fn(async () => undefined);
    await w.emit({
      isAutocomplete: () => true,
      isRepliable: () => false,
      commandName: "appeal",
      user: { id: "V1" },
      options: { getFocused: () => "user-5000" },
      respond,
    });
    const choices = (respond.mock.calls[0] as unknown as [{ value: string }[]])[0];
    expect(choices.map((c) => c.value)).toEqual(["5000"]);
  });
});

describe("unbans", () => {
  it("still lifts a due ban after the bot died in the middle of asking Discord to", async () => {
    const before = server();
    await banFor30Days(before);
    const bannedAt = time.now;
    time.now = bannedAt + 30 * DAY;
    before.guild.members.unban.mockImplementationOnce(() => new Promise(() => undefined));
    void before.tick();
    await flush();
    // The process dies here. Its database file stays as it was.
    worlds.splice(worlds.indexOf(before), 1);
    before.store.close();

    const after = boot(before.discord, { boot: true });
    await after.ready();
    expect(after.banned.has(T)).toBe(false);
    expect(after.store.activeBan(T, false)).toBeNull();
  });

  it("tries an appeal's unban again when Discord refuses it", async () => {
    const w = server();
    await banFor30Days(w);
    time.now += 15 * DAY;
    const filed = await w.slash("appeal", "V1", { who: T, reason: "they apologised" });
    const appeal = Number(/Filed case #(\d+)/.exec(replyText(filed.editReply))![1]);
    w.guild.members.unban.mockRejectedValueOnce(apiError(50013, "Missing Permissions", 403));
    await vote(w, appeal, ["P", "V2", "V3", "V4", "V5", "V6", "V7"]);
    expect(w.store.getCase(appeal)!.status).toBe("passed");
    expect(w.banned.has(T)).toBe(true);
    expect(w.discord.logs.at(-1)).toContain("Could not unban: Missing Permissions");

    time.now += 60 * MIN;
    await w.tick();
    expect(w.banned.has(T)).toBe(false);
    expect(w.discord.logs.at(-1)).toBe(`Case #${appeal}: lifted <@${T}>'s ban, as the appeal decided.`);
    await w.tick();
    time.now += 60 * MIN;
    await w.tick();
    expect(w.discord.calls.filter((c) => c === "unban")).toHaveLength(1);
  });
});

describe("an appeal's unban retried later", () => {
  it("does not lift a ban the bot imposed again after the appeal", async () => {
    const w = server();
    await banFor30Days(w);
    time.now += 15 * DAY;
    const filed = await w.slash("appeal", "V1", { who: T, reason: "they apologised" });
    const appeal = Number(/Filed case #(\d+)/.exec(replyText(filed.editReply))![1]);
    w.guild.members.unban.mockRejectedValueOnce(apiError(50013, "Missing Permissions", 403));
    await vote(w, appeal, ["P", "V2", "V3", "V4", "V5", "V6", "V7"]);
    // A later case bans them again before the retry comes round.
    w.store.addBan({ userId: T, caseId: 99, imposedAt: time.now, until: null, shadow: false });

    time.now += 60 * MIN;
    await w.tick();
    expect(w.banned.has(T)).toBe(true);
    expect(w.store.dueScheduled(time.now + 365 * DAY)).toEqual([]);
  });
});

describe("shutting down", () => {
  it.skip("waits for a case being carried out before it stops", async () => {
    const w = server();
    const id = await fileCase(w, "warn");
    await vote(w, id, voters.slice(0, 3));
    time.now = w.store.getCase(id)!.closesAt;
    const held = holdDm(w);
    const ticking = w.tick();
    await flush();
    let stopped = false;
    const stopping = w.bot.stop().then(() => (stopped = true));
    await flush();
    expect(stopped).toBe(false);
    held.release();
    await stopping;
    await ticking;
    expect(actedAt(w, id)).not.toBeNull();
  });
});
