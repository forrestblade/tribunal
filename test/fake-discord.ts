// A fake Discord world for driving the bot end to end: a guild with members, a court
// channel that records posts and edits, a log channel, and helpers that emit interactions
// and messages the way discord.js would. No network, no token.
import { Collection, Events, type Guild, type GuildTextBasedChannel, type Interaction } from "discord.js";
import { vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Actions } from "../src/discord/actions.js";
import { Bot } from "../src/discord/bot.js";
import { Court } from "../src/discord/court.js";
import { Drafts } from "../src/discord/drafts.js";
import { Interactions } from "../src/discord/interactions.js";
import { MentionFiling } from "../src/discord/mentions.js";
import { NoContactGuard } from "../src/discord/no-contact.js";
import { Engine } from "../src/engine/engine.js";
import { Store } from "../src/store.js";

export const DAY = 86_400_000;
export const BOT_ID = "900";
export const START = Date.UTC(2026, 2, 1, 12);
/** The fake clock. Tests move it with `time.now += ...`. */
export const time = { now: START };
const clock = () => time.now;

export const config = parseConfig(
  { applicationId: "1", guildId: "100", courtChannelId: "200", logChannelId: "300", shadow: false },
  { DISCORD_TOKEN: "t" },
);

export interface FakeMember {
  id: string;
  displayName: string;
  user: { id: string; bot: boolean; username: string };
  joinedTimestamp: number;
  communicationDisabledUntilTimestamp: number | null;
  voice: { channelId: string | null; disconnect: ReturnType<typeof vi.fn> };
  roles: { highest: { comparePositionTo: (o: unknown) => number } };
  permissions: { has: () => boolean };
  guild: unknown;
  timeout: ReturnType<typeof vi.fn>;
  kick: ReturnType<typeof vi.fn>;
}

export function world() {
  const calls: string[] = [];
  const members = new Collection<string, FakeMember>();
  const guild = {
    id: "100",
    name: "Test",
    ownerId: "owner",
    members: {
      me: { roles: { highest: {} } },
      fetch: vi.fn(async (id?: string) =>
        id ? (members.get(id) ?? Promise.reject(new Error("Unknown Member"))) : members,
      ),
      ban: vi.fn(async () => calls.push("ban")),
      unban: vi.fn(async () => calls.push("unban")),
    },
    channels: { fetch: vi.fn() },
    voiceStates: { cache: new Collection() },
    client: {
      users: {
        fetch: vi.fn(async (id: string) => ({ id, username: `user-${id}`, send: vi.fn(async () => calls.push("dm")) })),
      },
    },
  };
  const addMember = (id: string, over: Partial<FakeMember> = {}) => {
    const m: FakeMember = {
      id,
      displayName: id,
      user: { id, bot: false, username: id },
      joinedTimestamp: time.now - 100 * DAY,
      communicationDisabledUntilTimestamp: null,
      voice: { channelId: null, disconnect: vi.fn() },
      roles: { highest: { comparePositionTo: () => -1 } },
      permissions: { has: () => false },
      guild,
      timeout: vi.fn(async (ms: number) => calls.push(`timeout:${id}:${ms}`)),
      kick: vi.fn(async () => calls.push(`kick:${id}`)),
      ...over,
    };
    members.set(id, m);
    return m;
  };

  const posted: { id: string; payload: unknown; edits: unknown[] }[] = [];
  const channel = {
    id: "200",
    send: vi.fn(async (payload: unknown) => {
      const msg = { id: `m${posted.length + 1}`, channelId: "200", payload, edits: [] as unknown[] };
      posted.push(msg);
      return msg;
    }),
    messages: {
      fetch: vi.fn(async (id: string) => {
        const msg = posted.find((p) => p.id === id);
        if (!msg) throw new Error("Unknown Message");
        return { edit: vi.fn(async (payload: unknown) => msg.edits.push(payload)) };
      }),
    },
  };
  const logs: string[] = [];
  const logChannel = { id: "300", send: vi.fn(async (p: { content: string }) => logs.push(p.content)) };

  const store = new Store(":memory:");
  const engine = new Engine(store, config.policy, config.shadow, clock);
  const bot = new Bot(config, store, engine, clock);
  const g = guild as unknown as Guild;
  const { policy, shadow } = config;
  const actions = new Actions({ guild: g, store, policy, shadow, now: clock });
  const court = new Court({
    guild: g,
    channel: channel as unknown as GuildTextBasedChannel,
    logChannel: logChannel as unknown as GuildTextBasedChannel,
    store,
    engine,
    actions,
    policy,
    shadow,
    now: clock,
  });
  const drafts = new Drafts(clock);
  bot.attach({
    guild: g,
    court,
    actions,
    drafts,
    interactions: new Interactions({ config, guild: g, store, engine, court, drafts, now: clock }),
    mentions: new MentionFiling(bot.client, drafts),
    noContact: new NoContactGuard({ client: bot.client, store, court, guildName: "Test", shadow, now: clock }),
  });

  const emit = async (i: Record<string, unknown>) => {
    const full = {
      id: "i",
      inGuild: () => true,
      guildId: "100",
      isChatInputCommand: () => false,
      isUserContextMenuCommand: () => false,
      isMessageContextMenuCommand: () => false,
      isButton: () => false,
      isModalSubmit: () => false,
      isAutocomplete: () => false,
      isRepliable: () => true,
      deferred: false,
      replied: false,
      reply: vi.fn(async () => undefined),
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
      ...i,
    };
    bot.client.emit(Events.InteractionCreate, full as unknown as Interaction);
    // Let the handler's awaits settle.
    for (let n = 0; n < 4; n++) await new Promise((r) => setTimeout(r, 0));
    return full;
  };
  const slash = (commandName: string, user: string, opts: Record<string, unknown>) =>
    emit({
      isChatInputCommand: () => true,
      commandName,
      user: { id: user },
      options: {
        getUser: (n: string) =>
          opts[n] === undefined ? null : { id: opts[n] as string, username: `user-${opts[n] as string}` },
        getString: (n: string) => (opts[n] as string) ?? null,
        getBoolean: (n: string) => (opts[n] as boolean) ?? null,
      },
    });
  const button = (customId: string, user: string) => emit({ isButton: () => true, customId, user: { id: user } });

  /** The bot's own user, as discord.js sets it on login. */
  (bot.client as unknown as { user: unknown }).user = { id: BOT_ID, bot: true, tag: "tribunal#0000" };

  /** A message in a text channel, delivered through the client like discord.js would. */
  const message = async (
    authorId: string,
    content: string,
    opts: { mentions?: string[]; repliedTo?: { userId: string; messageId: string } } = {},
  ) => {
    const mentioned = opts.mentions ?? [];
    const users = new Collection(
      mentioned.map((id) => [id, { id, bot: id === BOT_ID, displayName: members.get(id)?.displayName ?? id }]),
    );
    const replies: { content: string; components?: unknown[]; id: string }[] = [];
    const m = {
      id: `msg${Math.random().toString(36).slice(2, 8)}`,
      partial: false,
      inGuild: () => true,
      guildId: "100",
      channelId: "500",
      author: { id: authorId, bot: false },
      content,
      reference: opts.repliedTo ? { channelId: "500", messageId: opts.repliedTo.messageId } : null,
      mentions: {
        users,
        repliedUser: opts.repliedTo ? { id: opts.repliedTo.userId, bot: false } : null,
        has: (u: { id: string }) => mentioned.includes(u.id),
      },
      delete: vi.fn(async () => undefined),
      reply: vi.fn(async (payload: { content: string; components?: unknown[] }) => {
        const r = { ...payload, id: `reply${replies.length + 1}` };
        replies.push(r);
        return r;
      }),
    };
    bot.client.emit(Events.MessageCreate, m as never);
    for (let n = 0; n < 4; n++) await new Promise((r) => setTimeout(r, 0));
    return { m, replies };
  };

  return {
    bot,
    guild,
    store,
    engine,
    addMember,
    members,
    calls,
    posted,
    logs,
    emit,
    slash,
    button,
    message,
    tick: () => bot.tick(),
  };
}
