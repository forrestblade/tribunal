// The court channel and the log channel: posting cards, keeping them current,
// closing them, and the clock duties (deadlines, due unbans).
import type { Guild, GuildTextBasedChannel } from "discord.js";
import type { Engine, Settled } from "../engine/engine.js";
import { channelMention, mention } from "../format.js";
import { errorMessage, logger } from "../logger.js";
import type { Policy } from "../policy.js";
import type { Store } from "../store.js";
import type { CaseRecord } from "../types.js";
import type { Actions } from "./actions.js";
import { caseLink, closedCard, logLine, openCard, unbanLogLine, unbanRetryLogLine } from "./render.js";

/** How long to wait before asking Discord again for an unban it refused. */
const UNBAN_RETRY_MS = 60 * 60_000;

export interface CourtOptions {
  guild: Guild;
  channel: GuildTextBasedChannel;
  logChannel: GuildTextBasedChannel;
  store: Store;
  engine: Engine;
  actions: Actions;
  policy: Policy;
  now?: () => number;
}

export class Court {
  private readonly guild: Guild;
  private readonly channel: GuildTextBasedChannel;
  private readonly logChannel: GuildTextBasedChannel;
  private readonly store: Store;
  private readonly engine: Engine;
  private readonly actions: Actions;
  private readonly policy: Policy;
  private readonly now: () => number;
  /** Cases being carried out right now, so the startup catch-up cannot carry one out a second time. */
  private readonly settling = new Set<number>();

  constructor(o: CourtOptions) {
    this.guild = o.guild;
    this.channel = o.channel;
    this.logChannel = o.logChannel;
    this.store = o.store;
    this.engine = o.engine;
    this.actions = o.actions;
    this.policy = o.policy;
    this.now = o.now ?? Date.now;
  }

  /** Post the vote card for a new case. Returns the case with its message ids filled in. */
  async open(c: CaseRecord): Promise<CaseRecord> {
    const pings = [c.targetId, c.partyBId].filter((id): id is string => id !== null);
    const message = await this.channel.send({
      content: pings.map(mention).join(" "),
      ...openCard(c, this.policy, this.engine.tally(c), this.store.statements(c.id)),
    });
    this.store.setCaseMessage(c.id, message.channelId, message.id);
    return this.store.getCase(c.id) ?? { ...c, channelId: message.channelId, messageId: message.id };
  }

  /**
   * Re-render an open card after a vote or a statement. A card Discord will not edit is logged,
   * not thrown: the vote or statement is saved, and the person should not be told otherwise.
   */
  async refresh(caseId: number): Promise<void> {
    const c = this.store.getCase(caseId);
    if (!c?.messageId || c.status !== "open") return;
    const message = await this.channel.messages.fetch(c.messageId).catch(() => null);
    if (!message) return;
    await message
      .edit(openCard(c, this.policy, this.engine.tally(c), this.store.statements(c.id)))
      .catch((e) => logger.warn(`could not update the card for case #${c.id}`, e));
  }

  /** Apply what a settled case decided, replace its card with the result, and log it. */
  async settle(s: Settled): Promise<void> {
    // In flight here, or done already by whoever got to it first (a list taken before then is stale).
    if (this.settling.has(s.case.id) || this.store.acted(s.case.id)) return;
    this.settling.add(s.case.id);
    try {
      await this.carryOut(s);
    } finally {
      this.settling.delete(s.case.id);
    }
  }

  private async carryOut(s: Settled): Promise<void> {
    const notes = await this.actions.applyAll(s.effects, s.case);
    // Marked before the card and the log: re-applying a punishment is worse than a stale card.
    this.store.markActed(s.case.id, this.now());
    const tally = this.engine.tally(s.case);
    const card = closedCard(s.case, this.policy, tally, this.store.statements(s.case.id), s.effects, notes);
    // The log line goes out even if the court channel is gone or closed to the bot: it is the record.
    const logNotes = [...notes];
    try {
      const message = s.case.messageId ? await this.channel.messages.fetch(s.case.messageId).catch(() => null) : null;
      if (message) await message.edit(card);
      else await this.channel.send(card);
    } catch (e) {
      logNotes.push(`Could not update the card: ${errorMessage(e)}`);
    }
    await this.log(logLine(s.case, this.policy, tally, s.effects, logNotes));
  }

  /** Close cases past their deadline and lift bans that have run their course. */
  async runDue(): Promise<void> {
    for (const s of this.engine.closeDue()) {
      await this.settle(s).catch((e) => logger.error(`could not settle case #${s.case.id}`, e));
    }
    for (const job of this.store.dueScheduled(this.now())) {
      if (!this.store.finishScheduled(job.id, this.now())) continue;
      const c = this.engine.banToLift(job.userId, job.caseId);
      if (!c) continue;
      // Discord first: if it refuses, the ban stays on record and the unban is tried again later.
      const { lifted, notes } = await this.actions.liftBan(job.userId, c);
      if (lifted) {
        this.engine.liftDueBan(job.userId, job.caseId);
        await this.log(unbanLogLine(job.caseId, job.userId, c.shadow, notes));
      } else {
        const retryAt = this.now() + UNBAN_RETRY_MS;
        this.store.schedule("unban", job.userId, job.caseId, retryAt);
        await this.log(unbanRetryLogLine(job.caseId, job.userId, retryAt, notes));
      }
    }
  }

  /** Carry out cases that were decided just before the bot stopped. */
  async finishUnacted(): Promise<void> {
    for (const s of this.engine.unacted()) {
      await this.settle(s).catch((e) => logger.error(`could not settle case #${s.case.id}`, e));
    }
  }

  /**
   * Re-post cards for cases that were filed but never posted (a crash in between). A card
   * Discord refuses is logged and skipped, so one bad case cannot keep the bot from starting.
   */
  async repostMissing(): Promise<void> {
    for (const c of this.store.openCases()) {
      if (c.messageId) continue;
      await this.open(c).catch((e) => logger.error(`could not post the card for case #${c.id}`, e));
    }
  }

  link(c: CaseRecord): string {
    return caseLink(c, this.guild.id) ?? `See ${channelMention(this.channel.id)}.`;
  }

  async log(text: string): Promise<void> {
    logger.info(text.replace(/<@(\d+)>/g, "@$1"));
    await this.logChannel
      .send({ content: text, allowedMentions: { parse: [] } })
      .catch((e) => logger.warn("could not write to the log channel", e));
  }
}
