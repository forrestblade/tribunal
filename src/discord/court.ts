// The court channel and the log channel: posting cards, keeping them current,
// closing them, and the clock duties (deadlines, due unbans).
import type { Guild, GuildTextBasedChannel } from "discord.js";
import type { Engine, Settled } from "../engine/engine.js";
import { channelMention, mention } from "../format.js";
import { errorMessage, logger } from "../logger.js";
import type { Policy } from "../policy.js";
import type { Store } from "../store.js";
import type { CaseRecord } from "../types.js";
import { UNBAN_RETRY_MS, type Actions } from "./actions.js";
import { caseLink, closedCard, logLine, openCard, unbanLogLine, unbanRetryLogLine } from "./render.js";

/** How long to wait before posting again a case card Discord refused. */
const REPOST_MS = 60_000;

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
  /** Cards being posted right now, so the clock does not post a second one. */
  private readonly posting = new Set<number>();
  /** When to try again a card Discord refused. */
  private readonly postAgainAt = new Map<number, number>();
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

  /**
   * Post the vote card for a new case. Returns the case with its message ids filled in. If Discord
   * refuses, it throws, and the clock posts the card again after a pause (see repostMissing).
   */
  async open(c: CaseRecord): Promise<CaseRecord> {
    const pings = [c.targetId, c.partyBId].filter((id): id is string => id !== null);
    this.posting.add(c.id);
    try {
      const message = await this.channel.send({
        content: pings.map(mention).join(" "),
        ...openCard(c, this.policy, this.engine.tally(c), this.store.statements(c.id)),
      });
      // The clock may have closed the case while Discord was taking the card. Settling it saw no
      // card, so it posts the closed card itself; this one would be a second card with live buttons.
      const now = this.store.getCase(c.id);
      if (now && now.status !== "open") {
        this.postAgainAt.delete(c.id);
        await message.delete().catch((e) => logger.warn(`could not remove the open card of closed case #${c.id}`, e));
        return now;
      }
      this.store.setCaseMessage(c.id, message.channelId, message.id);
      this.postAgainAt.delete(c.id);
      return this.store.getCase(c.id) ?? { ...c, channelId: message.channelId, messageId: message.id };
    } catch (e) {
      this.postAgainAt.set(c.id, this.now() + REPOST_MS);
      throw e;
    } finally {
      this.posting.delete(c.id);
    }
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

  /** Post cards Discord refused earlier, close cases past their deadline, lift bans that have run their course. */
  async runDue(): Promise<void> {
    await this.repostMissing();
    for (const s of this.engine.closeDue()) {
      await this.settle(s).catch((e) => logger.error(`could not settle case #${s.case.id}`, e));
    }
    for (const job of this.store.dueScheduled(this.now())) {
      const c = this.engine.banToLift(job.userId, job.caseId);
      if (!c) {
        this.store.finishScheduled(job.id, this.now());
        continue;
      }
      // Discord first: if it refuses, the ban stays on record and the unban is tried again later.
      // The job stays open until Discord has answered, so a crash in between leaves it due at the
      // next start. Only the clock runs these jobs, one tick at a time, so nothing else takes it meanwhile.
      // While another ban from the bot stands, Discord keeps them banned: lift only the record.
      const other = c.kind === "appeal" ? null : this.engine.otherBan(job.userId, c);
      const { lifted, notes } = other
        ? { lifted: true, notes: [`They are still banned by case #${other.caseId}.`] }
        : await this.actions.liftBan(job.userId, c);
      if (lifted) {
        this.store.tx(() => {
          this.engine.liftDueBan(job.userId, job.caseId);
          this.store.finishScheduled(job.id, this.now());
        });
        await this.log(unbanLogLine(job.caseId, job.userId, c.shadow, notes, c.kind === "appeal"));
      } else {
        const retryAt = this.now() + UNBAN_RETRY_MS;
        this.store.tx(() => {
          this.store.finishScheduled(job.id, this.now());
          this.store.schedule("unban", job.userId, job.caseId, retryAt);
        });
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
   * Post cards for open cases that have none: a crash between filing and posting, or a card
   * Discord refused. A refused card is logged and tried again a minute later, so one bad case
   * cannot keep the bot from starting or flood the log.
   */
  async repostMissing(): Promise<void> {
    for (const c of this.store.openCases()) {
      if (c.messageId || this.posting.has(c.id) || this.now() < (this.postAgainAt.get(c.id) ?? 0)) continue;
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
