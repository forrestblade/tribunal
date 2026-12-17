// Drives the bot through fake Discord objects: a slash command files a case, buttons vote,
// the card updates, the case settles, the punishment is applied and the log is written.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DAY, START, time, world } from "./fake-discord.js";

const ids = ["P", "T", ...Array.from({ length: 13 }, (_, i) => `V${i + 1}`)];
let w: ReturnType<typeof world>;

beforeEach(() => {
  time.now = START;
  w = world();
  for (const id of ids) w.addMember(id);
});

type Embedded = { embeds: { toJSON: () => { title: string; fields: { name: string; value: string }[] } }[] };

describe("Bot", () => {
  it("can ping people but never @everyone, @here or a role", () => {
    expect(w.bot.client.options.allowedMentions).toEqual({ parse: ["users"] });
  });

  it("files a case from /case, takes votes, settles and acts", async () => {
    const filed = await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude", rule: "Be decent" });
    expect(filed.deferReply).toHaveBeenCalled();
    expect(filed.editReply).toHaveBeenCalledWith(expect.stringContaining("Filed case #1"));
    expect(w.posted).toHaveLength(1);
    const card = w.posted[0]!.payload as { content: string } & Embedded;
    expect(card.content).toBe("<@T>");
    expect(card.embeds[0]!.toJSON().title).toBe("Case #1: Warning");

    const self = await w.button("vote:1:yes", "P");
    expect(self.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("filed this case") }),
    );

    const v1 = await w.button("vote:1:yes", "V1");
    expect(v1.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Recorded **yes**. 1 of 13") }),
    );
    expect(w.posted[0]!.edits).toHaveLength(1);

    await w.button("vote:1:yes", "V2");
    await w.button("vote:1:yes", "V3");
    expect(w.store.getCase(1)?.status).toBe("open");

    time.now += 31 * 60_000;
    await w.tick();
    expect(w.store.getCase(1)?.status).toBe("passed");
    expect(w.calls).toEqual(["dm"]);
    expect(w.logs[0]).toBe("Case #1: Warning passed 3-0. Warned <@T> by DM.");
    const last = w.posted[0]!.edits.at(-1) as { components: unknown[] } & Embedded;
    expect(last.components).toEqual([]);
    expect(last.embeds[0]!.toJSON().fields.find((f) => f.name === "Yes")?.value).toBe("<@V1> <@V2> <@V3>");
    expect(w.engine.level("T")).toBe(1);
  });

  it("explains refusals instead of filing", async () => {
    const r = await w.slash("case", "P", { who: "T", punishment: "ban", reason: "rude" });
    expect(r.editReply).toHaveBeenCalledWith(expect.stringContaining("most a case can ask for is Warning"));
    expect(w.posted).toHaveLength(0);
  });

  it("closes a cool-off at 3 yes and times them out", async () => {
    w.members.get("T")!.voice.channelId = "vc";
    await w.slash("case", "P", { who: "T", punishment: "cooloff", reason: "yelling", voice: false });
    await w.button("vote:1:yes", "V1");
    await w.button("vote:1:yes", "V2");
    await w.button("vote:1:yes", "V3");
    expect(w.store.getCase(1)?.status).toBe("passed");
    expect(w.calls).toEqual(["dm", "timeout:T:600000"]);
    expect(w.members.get("T")!.voice.disconnect).toHaveBeenCalled();
  });

  it("lifts a temporary ban when it is due", async () => {
    w.store.insertCase({
      kind: "sanction",
      track: "member",
      stepId: "ban-30d",
      targetId: "T",
      partyBId: null,
      proposerId: "P",
      rule: null,
      reason: "x",
      voice: false,
      evidence: null,
      electorate: [],
      witnesses: [],
      requirement: { yes: 1, share: "majority", witnessYes: 0, closeOnThreshold: false },
      targetLevel: 4,
      filedAt: time.now,
      closesAt: time.now,
      shadow: false,
      appealOf: null,
    });
    w.store.closeCase(1, "passed", time.now);
    w.store.addStrike({ userId: "T", caseId: 1, level: 5, imposedAt: time.now, endsAt: time.now + DAY, shadow: false });
    w.store.addBan({ userId: "T", caseId: 1, imposedAt: time.now, until: time.now + DAY, shadow: false });
    w.store.schedule("unban", "T", 1, time.now + DAY);
    await w.tick();
    expect(w.calls).toEqual([]);
    time.now += DAY;
    await w.tick();
    expect(w.calls).toEqual(["unban"]);
    expect(w.store.activeBan("T", false)).toBeNull();
    expect(w.logs[0]).toBe("Case #1: lifted <@T>'s ban, time served.");
  });

  it("answers /status and /record without touching Discord", async () => {
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    const status = await w.slash("status", "V1", {});
    expect(status.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("Case #1") }));
    const record = await w.slash("record", "V1", { who: "T" });
    const embed = (record.reply as ReturnType<typeof vi.fn>).mock.calls[0]![0].embeds[0].toJSON();
    expect(embed.title).toBe("Record for T");
    expect(embed.description).toContain("Level **0**");
    expect(embed.description).toContain("Member, 100 days here");
  });

  it("only lets the accused post a statement", async () => {
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    const stranger = await w.button("statement:1", "V1");
    expect(stranger.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Only the people the case is about") }),
    );
    const showModal = vi.fn(async () => undefined);
    await w.emit({ isButton: () => true, customId: "statement:1", user: { id: "T" }, showModal });
    expect(showModal).toHaveBeenCalled();
    const submit = await w.emit({
      isModalSubmit: () => true,
      customId: "statement:1",
      user: { id: "T" },
      fields: { getTextInputValue: () => "it was a joke" },
    });
    expect(submit.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Your statement is on the card." }));
    expect(w.store.statements(1)[0]?.text).toBe("it was a joke");
  });

  it("apologises when a handler throws", async () => {
    const i = await w.emit({
      isButton: () => true,
      customId: "vote:1:yes",
      user: { id: "V1" },
      reply: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    expect(i.followUp).not.toHaveBeenCalled();
    expect(i.reply).toHaveBeenCalledTimes(2);
  });
});
