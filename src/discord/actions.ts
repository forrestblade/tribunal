// Applies the engine's effects to Discord. The only file that kicks, bans or times anyone out.
import { DiscordAPIError, RESTJSONErrorCodes, type Guild, type GuildMember } from "discord.js";
import type { Effect } from "../engine/engine.js";
import { when } from "../format.js";
import { errorMessage } from "../logger.js";
import type { Policy } from "../policy.js";
import type { Store } from "../store.js";
import type { CaseRecord } from "../types.js";
import { dmForEffect } from "./render.js";

const MIN = 60_000;
/** How long to wait before asking Discord again for an unban it refused. */
export const UNBAN_RETRY_MS = 60 * MIN;

/** Effects aimed at one person that the bot carries out directly. */
type Punishment = Exclude<Effect, { type: "noContact" | "unban" | "staysBanned" }>;

export interface ActionsOptions {
  guild: Guild;
  store: Store;
  policy: Policy;
  now?: () => number;
}

/**
 * Each case is carried out the way it was filed: a trial-run case (`c.shadow`) is never
 * applied, even if the server has gone live since, and a live case is, even if the server
 * has gone back to a trial run. The card and the log already describe a case that way.
 */
export class Actions {
  private readonly guild: Guild;
  private readonly store: Store;
  private readonly policy: Policy;
  private readonly now: () => number;

  constructor(o: ActionsOptions) {
    this.guild = o.guild;
    this.store = o.store;
    this.policy = o.policy;
    this.now = o.now ?? Date.now;
  }

  /** Apply every effect of a settled case. Returns notes for the log: anything that did not go to plan. */
  async applyAll(effects: Effect[], c: CaseRecord): Promise<string[]> {
    const notes: string[] = [];
    for (const e of effects) {
      try {
        notes.push(...(await this.apply(e, c)));
      } catch (err) {
        notes.push(`Could not apply ${e.type}: ${errorMessage(err)}`);
      }
    }
    return notes;
  }

  async apply(e: Effect, c: CaseRecord): Promise<string[]> {
    const reason = this.auditReason(c);
    switch (e.type) {
      case "noContact":
      case "staysBanned":
        return [];
      case "unban": {
        // The appeal has already lifted the ban on record; if Discord refuses, the clock asks again.
        const { lifted, notes } = await this.liftBan(e.userId, c);
        if (lifted) return notes;
        const retryAt = this.now() + UNBAN_RETRY_MS;
        this.store.schedule("unban", e.userId, c.id, retryAt);
        return [...notes, `Trying again ${when(retryAt, "R")}.`];
      }
      case "warn":
      case "cooloff":
      case "timeout":
      case "kick":
      case "ban": {
        // Tell them first: after a kick or ban the bot usually cannot DM them.
        const notes = await this.notify(e, c);
        if (c.shadow) return notes;
        return [...notes, ...(await this.punish(e, c, reason))];
      }
    }
  }

  /** Timeouts owed to someone who left before they could be applied. */
  async applyOwed(member: GuildMember): Promise<void> {
    // Only live cases leave owed timeouts behind.
    for (const p of this.store.pending(member.id, "timeout")) {
      if (!this.store.takePending(p.id)) continue;
      await member
        .timeout((p.minutes ?? 10) * MIN, `Tribunal case #${p.caseId}, applied on return`)
        .catch(() => undefined);
    }
  }

  private auditReason(c: CaseRecord): string {
    return `Tribunal case #${c.id}${c.rule ? `: ${c.rule}` : ""} (${c.shadow ? "trial run" : "voted"})`;
  }

  private async notify(e: Punishment, c: CaseRecord): Promise<string[]> {
    const text = dmForEffect(e, c, this.policy, this.guild.name);
    if (!text) return [];
    const prefix = c.shadow ? "Trial run, nothing is applied yet, but this is what the vote decided.\n\n" : "";
    const sent = await this.dm(e.userId, prefix + text);
    return sent ? [] : ["Could not DM them (DMs closed)."];
  }

  private async punish(e: Punishment, c: CaseRecord, reason: string): Promise<string[]> {
    switch (e.type) {
      case "warn":
        return [];
      case "cooloff":
      case "timeout":
        return this.timeout(e.userId, e.minutes, c.id, reason);
      case "kick":
        return this.kick(e.userId, reason);
      case "ban":
        await this.guild.members.ban(e.userId, { reason, deleteMessageSeconds: 0 });
        return [];
    }
  }

  private async timeout(userId: string, minutes: number, caseId: number, reason: string): Promise<string[]> {
    const member = await this.fetchMember(userId);
    if (!member) {
      this.store.addPending("timeout", userId, caseId, minutes, this.now());
      return ["They have left the server; the timeout will be applied if they come back."];
    }
    await member.timeout(minutes * MIN, reason);
    if (member.voice.channelId) await member.voice.disconnect(reason).catch(() => undefined);
    return [];
  }

  private async kick(userId: string, reason: string): Promise<string[]> {
    const member = await this.fetchMember(userId);
    if (!member) return ["They had already left the server."];
    await member.kick(reason);
    return [];
  }

  /**
   * Lift a ban in Discord. `lifted` is false only when Discord refused and it is worth trying
   * again; a ban that is already gone counts as lifted. Trial-run cases lift nothing.
   */
  async liftBan(userId: string, c: CaseRecord): Promise<{ lifted: boolean; notes: string[] }> {
    if (c.shadow) return { lifted: true, notes: [] };
    try {
      await this.guild.members.unban(userId, this.auditReason(c));
      return { lifted: true, notes: [] };
    } catch (err) {
      if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownBan) {
        return { lifted: true, notes: ["They were not banned in Discord any more."] };
      }
      return { lifted: false, notes: [`Could not unban: ${errorMessage(err)}`] };
    }
  }

  private async fetchMember(userId: string): Promise<GuildMember | null> {
    try {
      return await this.guild.members.fetch(userId);
    } catch (e) {
      const gone =
        e instanceof DiscordAPIError &&
        (e.code === RESTJSONErrorCodes.UnknownMember || e.code === RESTJSONErrorCodes.UnknownUser);
      if (gone) return null;
      throw e;
    }
  }

  private async dm(userId: string, text: string): Promise<boolean> {
    try {
      const user = await this.guild.client.users.fetch(userId);
      await user.send(text);
      return true;
    } catch {
      return false;
    }
  }
}
