// The Discord entry points the README documents, driven through the fake Discord world:
// /nocontact, /appeal and its autocomplete, /help, both right-click menus, the
// "@tribunal @them ..." mention, the filing form, and the guardrails as a member sees them.
import { Collection } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_ID, DAY, START, time, world } from "./fake-discord.js";

const ids = ["P", "T", ...Array.from({ length: 13 }, (_, i) => `V${i + 1}`)];
let w: ReturnType<typeof world>;

beforeEach(() => {
  time.now = START;
  w = world();
  for (const id of ids) w.addMember(id);
});

type Fn = ReturnType<typeof vi.fn>;
const firstArg = (f: unknown) => (f as Fn).mock.calls[0]?.[0] as Record<string, unknown> | string | undefined;
const replyText = (f: unknown) => {
  const a = firstArg(f);
  return typeof a === "string" ? a : ((a?.content as string | undefined) ?? "");
};

/** The JSON of a modal passed to showModal. */
const modalJson = (showModal: Fn) =>
  (showModal.mock.calls[0]![0] as { toJSON: () => Record<string, unknown> }).toJSON() as {
    custom_id: string;
    title: string;
    components: { component: { custom_id: string; options?: { value: string }[]; value?: string } }[];
  };
const component = (modal: ReturnType<typeof modalJson>, id: string) =>
  modal.components.map((c) => c.component).find((c) => c.custom_id === id)!;

/** A filled-in filing form, as Discord would hand it back. */
const fileSubmit = (customId: string, user: string, values: { punishment: string; where?: string; reason: string }) =>
  w.emit({
    isModalSubmit: () => true,
    customId,
    user: { id: user },
    fields: {
      getStringSelectValues: (id: string) => {
        if (id === "punishment") return [values.punishment];
        if (id === "where") return [values.where ?? "text"];
        throw new Error("not in the form");
      },
      getTextInputValue: () => values.reason,
    },
  });

/** A passed 30 day ban on someone no longer in the server, imposed `daysAgo` days ago. */
function bannedUser(userId: string, daysAgo: number) {
  const imposedAt = time.now - daysAgo * DAY;
  w.store.insertCase({
    kind: "sanction",
    track: "member",
    stepId: "ban-30d",
    targetId: userId,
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
    filedAt: imposedAt,
    closesAt: imposedAt,
    shadow: false,
    appealOf: null,
  });
  w.store.closeCase(1, "passed", imposedAt);
  w.store.addStrike({ userId, caseId: 1, level: 5, imposedAt, endsAt: imposedAt + 30 * DAY, shadow: false });
  w.store.addBan({ userId, caseId: 1, imposedAt, until: imposedAt + 30 * DAY, shadow: false });
}

describe("slash commands", () => {
  it("/nocontact files an order from outside the feud, and refuses one from inside it", async () => {
    const inside = await w.slash("nocontact", "P", { first: "P", second: "T", reason: "they keep at it" });
    expect(replyText(inside.editReply)).toContain("outside the feud");
    expect(w.posted).toHaveLength(0);

    const outside = await w.slash("nocontact", "V1", { first: "P", second: "T", reason: "they keep at it" });
    expect(replyText(outside.editReply)).toContain("Filed case #1");
    expect(w.store.getCase(1)).toMatchObject({ kind: "nocontact", targetId: "P", partyBId: "T" });
    expect(w.store.getCase(1)!.electorate).not.toContain("P");
    expect(w.store.getCase(1)!.electorate).not.toContain("T");
  });

  it("/appeal waits for half the ban, then files; autocomplete lists the banned", async () => {
    bannedUser("777", 10);
    const early = await w.slash("appeal", "V1", { who: "777", reason: "served enough" });
    expect(replyText(early.editReply)).toContain("can be appealed from");

    time.now += 6 * DAY; // 16 of 30 days served
    const respond = vi.fn(async () => undefined);
    await w.emit({
      isAutocomplete: () => true,
      commandName: "appeal",
      options: { getFocused: () => "user-7" },
      respond,
    });
    expect(firstArg(respond)).toEqual([
      { name: `user-777 (case #1, until ${new Date(START + 20 * DAY).toISOString().slice(0, 10)})`, value: "777" },
    ]);

    const filed = await w.slash("appeal", "V1", { who: "777", reason: "served enough" });
    expect(replyText(filed.editReply)).toContain("Filed case #2");
    expect(w.store.getCase(2)).toMatchObject({ kind: "appeal", targetId: "777", appealOf: 1 });
  });

  it("/appeal autocomplete lists a person with two bans once, naming the ban an appeal would lift", async () => {
    bannedUser("777", 20);
    w.store.insertCase({ ...w.store.getCase(1)!, filedAt: time.now - 2 * DAY, closesAt: time.now - 2 * DAY });
    w.store.closeCase(2, "passed", time.now - 2 * DAY);
    w.store.addBan({ userId: "777", caseId: 2, imposedAt: time.now - 2 * DAY, until: null, shadow: false });
    const respond = vi.fn(async () => undefined);
    await w.emit({
      isAutocomplete: () => true,
      commandName: "appeal",
      options: { getFocused: () => "" },
      respond,
    });
    expect(firstArg(respond)).toEqual([{ name: "user-777 (case #2, permanent; 1 more ban stays)", value: "777" }]);
  });

  it("/appeal autocomplete answers within Discord's 3 s, with the id where a name is slow", async () => {
    bannedUser("777", 16);
    w.guild.client.users.fetch.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const respond = vi.fn(async () => undefined);
      const done = w.emit({
        isAutocomplete: () => true,
        commandName: "appeal",
        options: { getFocused: () => "" },
        respond,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
      expect(firstArg(respond)).toEqual([
        { name: `777 (case #1, until ${new Date(START + 14 * DAY).toISOString().slice(0, 10)})`, value: "777" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("/appeal refuses someone with no ban from the bot", async () => {
    const r = await w.slash("appeal", "V1", { who: "123", reason: "?" });
    expect(replyText(r.editReply)).toBe("That person doesn't have an active ban from the bot.");
  });

  it("/help explains the live policy privately", async () => {
    const r = await w.slash("help", "V1", {});
    const arg = firstArg(r.reply) as { content: string; flags: number };
    expect(arg.content).toContain("Warning");
    expect(arg.content).toContain("Be decent to each other");
    expect(arg.flags).toBeTruthy();
  });

  it("/record without a name shows your own record", async () => {
    const r = await w.slash("record", "V1", {});
    const embed = (firstArg(r.reply) as { embeds: { toJSON: () => { title: string } }[] }).embeds[0]!.toJSON();
    expect(embed.title).toBe("Record for V1");
  });
});

describe("right-click menus and the filing form", () => {
  it("right-clicking a person opens a form with only the steps allowed for them", async () => {
    const showModal = vi.fn(async () => undefined);
    await w.emit({ isUserContextMenuCommand: () => true, targetId: "T", user: { id: "P" }, showModal });
    const modal = modalJson(showModal);
    expect(modal.title).toBe("Case against T");
    expect(modal.custom_id).toBe("file:T:-:-");
    expect(component(modal, "punishment").options!.map((o) => o.value)).toEqual(["cooloff", "warn"]);
  });

  it("refuses bots and people who left", async () => {
    w.addMember("B", { user: { id: "B", bot: true, username: "B" } });
    const bot = await w.emit({ isUserContextMenuCommand: () => true, targetId: "B", user: { id: "P" } });
    expect(replyText(bot.reply)).toBe("Bots can't be put on trial.");
    const gone = await w.emit({ isUserContextMenuCommand: () => true, targetId: "nobody", user: { id: "P" } });
    expect(replyText(gone.reply)).toBe("They're not in the server.");
  });

  it("right-clicking a message keeps a copy as evidence, even if the message is deleted later", async () => {
    const showModal = vi.fn(async () => undefined);
    const targetMessage = {
      id: "9001",
      channelId: "500",
      url: "https://discord.com/channels/100/500/9001",
      author: { id: "T", bot: false },
      content: "the words they said",
      attachments: new Collection(),
    };
    await w.emit({ isMessageContextMenuCommand: () => true, targetMessage, user: { id: "P" }, showModal });
    const customId = modalJson(showModal).custom_id;
    expect(customId).toBe("file:T:500:9001");

    targetMessage.content = ""; // deleted or edited after the right-click
    const submitted = await fileSubmit(customId, "P", { punishment: "warn", reason: "rude" });
    expect(replyText(submitted.editReply)).toContain("Filed case #1");
    expect(w.store.getCase(1)!.evidence).toMatchObject({
      authorId: "T",
      content: "the words they said",
      url: "https://discord.com/channels/100/500/9001",
    });
  });

  it("hands a right-clicked copy only to the person who right-clicked", async () => {
    const targetMessage = {
      id: "9001",
      channelId: "500",
      url: "https://discord.com/channels/100/500/9001",
      author: { id: "T", bot: false },
      content: "the words they said",
      attachments: new Collection(),
    };
    await w.emit({
      isMessageContextMenuCommand: () => true,
      targetMessage,
      user: { id: "P" },
      showModal: vi.fn(async () => undefined),
    });
    await fileSubmit("file:T:500:9001", "V1", { punishment: "warn", reason: "rude" });
    expect(w.store.getCase(1)!.evidence).toMatchObject({ content: null, authorId: null });
  });

  it("copies a message by id only from a channel the filer can read", async () => {
    const fetchChannel = w.guild.channels.fetch.getMockImplementation()!;
    const canRead = new Set(["P"]);
    const secret = {
      id: "600",
      isTextBased: () => true,
      permissionsFor: (userId: string) => ({ has: () => canRead.has(userId) }),
      messages: {
        fetch: vi.fn(async (id: string) => ({
          id,
          channelId: "600",
          url: `https://discord.com/channels/100/600/${id}`,
          author: { id: "T", bot: false },
          content: "said in a private channel",
          attachments: new Collection(),
        })),
      },
    };
    w.guild.channels.fetch.mockImplementation(async (id: string) => (id === "600" ? secret : fetchChannel(id)));

    await fileSubmit("file:T:600:7001", "V1", { punishment: "warn", reason: "rude" });
    expect(w.store.getCase(1)!.evidence).toMatchObject({ content: null, authorId: null });
    expect(secret.messages.fetch).not.toHaveBeenCalled();

    await fileSubmit("file:V2:600:7002", "P", { punishment: "warn", reason: "rude" });
    expect(w.store.getCase(2)!.evidence).toMatchObject({ content: "said in a private channel", authorId: "T" });
  });

  it("does not take a bot's message as evidence", async () => {
    const r = await w.emit({
      isMessageContextMenuCommand: () => true,
      targetMessage: { author: { id: BOT_ID, bot: true } },
      user: { id: "P" },
    });
    expect(replyText(r.reply)).toBe("That's a bot's message.");
  });

  it("files from the form with the rule left empty and the voice choice from the menu", async () => {
    const r = await fileSubmit("file:T:-:-", "P", { punishment: "warn", where: "text", reason: "  rude  " });
    expect(replyText(r.editReply)).toContain("Filed case #1");
    expect(w.store.getCase(1)).toMatchObject({ stepId: "warn", reason: "rude", rule: null, voice: false });
  });
});

describe("@tribunal @them what they did", () => {
  it("replies with a button only the author can use, which opens the form with their words", async () => {
    w.addMember("42", { displayName: "Sam" });
    const { m, replies } = await w.message("P", `<@${BOT_ID}> <@!42> kept spamming the channel`, {
      mentions: [BOT_ID, "42"],
    });
    expect(replies).toHaveLength(1);
    const button = (replies[0]!.components![0] as { toJSON: () => { components: { custom_id: string }[] } }).toJSON()
      .components[0]!;
    expect(button.custom_id).toBe("open:42:-:-");
    expect((button as unknown as { label: string }).label).toBe("Open the form against Sam");
    expect(m.reply).toHaveBeenCalled();

    const stranger = await w.emit({
      isButton: () => true,
      customId: button.custom_id,
      user: { id: "V1" },
      message: { id: replies[0]!.id, delete: vi.fn(async () => undefined) },
    });
    expect(replyText(stranger.reply)).toContain("That button is for <@P>");

    const showModal = vi.fn(async () => undefined);
    const del = vi.fn(async () => undefined);
    await w.emit({
      isButton: () => true,
      customId: button.custom_id,
      user: { id: "P" },
      message: { id: replies[0]!.id, delete: del },
      showModal,
    });
    expect(component(modalJson(showModal), "reason").value).toBe("kept spamming the channel");
    expect(del).toHaveBeenCalled();
  });

  it("asks for a person when only the bot is tagged", async () => {
    const { replies } = await w.message("P", `<@${BOT_ID}> help`, { mentions: [BOT_ID] });
    expect(replies[0]!.content).toContain("Tag the person too");
  });

  it("as a reply, accuses the replied-to author and carries the message as evidence", async () => {
    const { replies } = await w.message("P", `<@${BOT_ID}> this`, {
      mentions: [BOT_ID],
      repliedTo: { userId: "T", messageId: "4242" },
    });
    const button = (replies[0]!.components![0] as { toJSON: () => { components: { custom_id: string }[] } }).toJSON()
      .components[0]!;
    expect(button.custom_id).toBe("open:T:500:4242");

    // The fake channel cannot be fetched, as with a deleted message: the case keeps a bare link.
    await fileSubmit("file:T:500:4242", "P", { punishment: "warn", reason: "this" });
    expect(w.store.getCase(1)!.evidence).toMatchObject({
      url: "https://discord.com/channels/100/500/4242",
      content: null,
    });
  });

  it("ignores messages that do not tag the bot", async () => {
    const { replies } = await w.message("P", "<@T> hi", { mentions: ["T"] });
    expect(replies).toHaveLength(0);
  });
});

describe("guardrails as a member sees them", () => {
  it("ignores interactions from other servers", async () => {
    const r = await w.emit({ guildId: "999", isChatInputCommand: () => true, commandName: "help", user: { id: "P" } });
    expect(r.reply).not.toHaveBeenCalled();
  });

  it("refuses a case against the owner", async () => {
    w.addMember("owner");
    const r = await w.slash("case", "P", { who: "owner", punishment: "warn", reason: "x" });
    expect(replyText(r.editReply)).toContain("the bot can't act on them");
    expect(w.posted).toHaveLength(0);
  });

  it("refuses a case against someone whose top role is at or above the bot's", async () => {
    w.members.get("T")!.roles.highest.comparePositionTo = () => 0;
    const r = await w.slash("case", "P", { who: "T", punishment: "warn", reason: "x" });
    expect(replyText(r.editReply)).toContain("ranks above the bot");
  });

  it("blocks the accused from filing back, and says a statement is the way", async () => {
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    const back = await w.slash("case", "T", { who: "P", punishment: "warn", reason: "no, you" });
    expect(replyText(back.editReply)).toContain("You can post a statement on that case instead.");
  });

  it("edits the card only when turnout changes, so clicking back and forth cannot flood Discord", async () => {
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    for (const value of ["yes", "no", "yes", "yes", "no"]) await w.button(`vote:1:${value}`, "V1");
    expect(w.posted[0]!.edits).toHaveLength(1);
    expect(w.engine.tally(w.store.getCase(1)!)).toMatchObject({ yes: 0, no: 1 });
    await w.button("vote:1:yes", "V2");
    expect(w.posted[0]!.edits).toHaveLength(2);
  });

  it("counts no vote from the accused, the filer, a bot or a newcomer, and one vote per person", async () => {
    w.addMember("B", { user: { id: "B", bot: true, username: "B" } });
    w.addMember("N", { joinedTimestamp: time.now - DAY });
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    for (const who of ["T", "P", "B", "N"]) {
      const r = await w.button("vote:1:yes", who);
      expect(replyText(r.reply)).toMatch(/can't vote|don't get a vote|not on this case's voter list/);
    }
    await w.button("vote:1:yes", "V1");
    await w.button("vote:1:yes", "V1");
    expect(w.engine.tally(w.store.getCase(1)!)).toMatchObject({ yes: 1, no: 0 });
  });

  it("lets a voter change their vote until the case closes", async () => {
    await w.slash("case", "P", { who: "T", punishment: "warn", reason: "rude" });
    await w.button("vote:1:yes", "V1");
    const changed = await w.button("vote:1:no", "V1");
    expect(replyText(changed.reply)).toBe("Changed your vote to **no**.");
  });

  it("pauses filing after 5 cases in an hour and notes the brake in the log", async () => {
    const pairs = [
      ["P", "T"],
      ["V1", "V2"],
      ["V3", "V4"],
      ["V5", "V6"],
      ["V7", "V8"],
    ];
    for (const [by, who] of pairs) {
      const r = await w.slash("case", by!, { who: who!, punishment: "warn", reason: "x" });
      expect(replyText(r.editReply)).toContain("Filed case");
    }
    const sixth = await w.slash("case", "V9", { who: "V10", punishment: "warn", reason: "x" });
    expect(replyText(sixth.editReply)).toContain("new cases are paused for 60 minutes");
    expect(w.logs.at(-1)).toMatch(/^Brake: /);
  });

  it("answers an old or unknown button plainly", async () => {
    const r = await w.button("nonsense", "V1");
    expect(replyText(r.reply)).toBe("I don't know that button any more.");
  });
});
