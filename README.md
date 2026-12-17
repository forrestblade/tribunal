# tribunal

[![ci](https://github.com/forrestblade/tribunal/actions/workflows/ci.yml/badge.svg)](https://github.com/forrestblade/tribunal/actions/workflows/ci.yml)

A Discord bot that lets a small server moderate itself by vote. Anyone who has been around long enough can put a punishment to a vote; the server decides; the bot carries it out, logs it, and undoes it when the time is up. There are no moderators in the loop. The design assumes a tight-knit server of a few dozen people where the main problems are friction between regulars and the occasional outsider, and voice chat is where most of it happens.

Built for one server at a time. TypeScript, discord.js 14 and zod, SQLite through Node's built-in `node:sqlite`; no other runtime dependencies.

## Quick start

With Node.js 22.16+ and a bot already created in the Discord Developer Portal (Server Members Intent on; [Setup](#setup) has the clicks):

```sh
git clone https://github.com/forrestblade/tribunal.git && cd tribunal
npm ci && npm run build
cp config.example.json config.json   # paste your application, server and channel ids
npm run invite                       # open the link, add the bot, then drag its role up
export DISCORD_TOKEN=...             # your bot token
npm run register                     # once, and again after changing steps or rules
npm start                            # starts in trial-run mode: it records votes but punishes nobody
```

Type `/help` in the server to check it answers.

## How it works

**Filing.** A member files a case with `/case`, by right-clicking a person or a message ("Apps > File a case"), or by tagging the bot and the person (`@tribunal @them what they did`). A case names a punishment, optionally a rule, and a reason. Filing from a message copies the message as evidence, so deleting it later changes nothing.

**Voting.** The bot posts a card in the court channel with Yes and No buttons. The tally is hidden while the vote runs; only the turnout shows. When the case closes, the result and every voter's name are public, and a line goes to the log channel. A case closes at its deadline, or earlier once the outcome can't change. Voters can change their vote until then.

**Who votes.** Members who had been in the server 14+ days when the case was filed and aren't timed out. Not the accused, not the person who filed (their filing is their vote), and not anyone who filed against, or was filed against by, the accused in the last 7 days. The voter list is fixed when the case is filed.

**Who can be tried.** Anyone the bot can act on. The owner, administrators and anyone whose top role is above the bot's are out of reach by Discord's rules, so the bot refuses those cases up front.

**The ladder.** Punishments go up one step at a time. Each passed case records a strike at that step's level. A person can only be proposed for one level above their current one. The level drops one step for every 30 clean days after the last punishment ends, and strikes are forgotten 90 days after they end.

| Level | Punishment                          | Yes votes | Share                                 | Voting window |
| ----- | ----------------------------------- | --------- | ------------------------------------- | ------------- |
| –     | Cool-off: 10 min timeout, no strike | 3         | majority, closes as soon as it hits 3 | 3 min         |
| 1     | Warning by DM                       | 3         | majority                              | 30 min        |
| 2     | Timeout 1h                          | 4         | 2/3                                   | 15 min        |
| 3     | Timeout 24h                         | 5         | 2/3                                   | 2h            |
| 4     | Timeout 7 days                      | 6         | 2/3                                   | 24h           |
| 5     | Ban 30 days, lifted by the bot      | 8         | 3/4                                   | 48h           |
| 6     | Permanent ban                       | 10        | 3/4                                   | 72h           |

**Newcomers** (under 14 days) are on a shorter track: cool-off with 2 yes, kick with 3 yes (2/3, 15 min), ban with 4 yes (2/3, 1h).

**Voice.** The bot never joins voice and records nothing. It keeps 7 days of who was in which voice channel when. For a case about voice, the person filing must have shared a voice channel with the accused in the last 30 minutes, and some of the yes votes (2 up to level 3, 3 from level 4) must come from people who were there too. Timeouts also disconnect the person from voice.

**Feuds.** After A files against B, B can't file against A for 24 hours, but can post a statement on the case with the Statement button. Someone outside a feud can propose a 7 day **no-contact order** with `/nocontact`: the bot removes replies and mentions between the two and moves whoever joins the other's voice channel. 4 yes, 2/3, 2 hours.

**Appeals.** Any member can propose lifting a ban with `/appeal` once half of it has passed (30 days for a permanent ban). 5 yes, majority, 24 hours. If it passes the ban is lifted and the strike voided (if that ban ran out during the vote and the person was banned again, only the old strike is voided); if Discord refuses the unban, the bot asks again every hour. When the person has another ban from the bot, that one stands: lifting a ban, by appeal or because it ran out, then leaves them banned in Discord, and the appeal's result says which case keeps them out. An appeal is about one ban, the person's newest: `/appeal` lists each banned person once, naming that ban's case and how many more bans stay, and each of those needs its own appeal after it (a refused `/appeal` says so when an older ban is already past its date). A person has at most one open appeal, and a failed appeal can't be retried for 30 days. The banned person isn't in the server, so the bot DMs them the result and how appeals work before it bans them.

**Guardrails.** One open case per person per lane (cool-offs run alongside regular cases). After a failed vote the same punishment can't be proposed against the same person for 24 hours (30 minutes for cool-offs). More than 5 cases in an hour pauses filing for an hour. A case that couldn't pass with the voters available is refused with the reason. Every action carries the case number in Discord's audit log.

**Trial run.** With `"shadow": true` in the config everything works, strikes and ladders included, but nothing is applied to anyone. Run that for a couple of weeks, read the log, adjust the numbers, then set it to `false`. Each case is carried out the way it was filed: a trial-run vote still open when you switch stays a trial run, and a live ban still lifts on time if you switch back.

## A case, start to finish

A server of 15 regulars, default policy, live mode. Ana thinks Ben has been needling people all evening and Ben has a clean record.

1. Ana types `/case who:@Ben punishment:Warning reason:"kept baiting people in #general" rule:"Be decent to each other"`. A clean record means a warning is the highest step she can ask for; `/case ... punishment:Timeout 24h` would be refused with "Ben is at level 0, so the most a case can ask for is Warning".
2. The engine freezes the voter list: the 13 people who are neither Ana nor Ben and are past their first 14 days. It needs 3 yes votes and a majority of votes cast, within 30 minutes.
3. A card appears in the court channel with Yes and No. It shows turnout ("6 of 13 have voted"), not the count.
4. At the 30 minute mark there are 4 yes and 2 no. 4 is at least 3 and more than half of 6, so it passes. It didn't close earlier because 7 people still hadn't voted, and 7 more no votes could still have sunk it.
5. The bot DMs Ben the warning, records a level 1 strike, updates the card with the result and every voter's name, and writes a line to the log channel. `/record @Ben` now shows level 1, and the next case against him can ask for a 1 hour timeout. After 30 clean days he drops back to level 0.

In trial-run mode the same thing happens, except the bot's DM tells Ben what would have happened and the strike lives in the trial-run records, apart from live ones.

## Commands

|                                                       |                                                                                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `/case who punishment reason [rule] [voice]`          | File a case                                                                              |
| Right-click a user > Apps > File a case               | Same, with a form                                                                        |
| Right-click a message > Apps > File a case about this | Same, and the message is attached as evidence                                            |
| `@tribunal @them what they did`                       | Same, the bot replies with a button that opens the form; reply to a message to attach it |
| `/nocontact first second reason`                      | Propose a no-contact order                                                               |
| `/appeal who reason`                                  | Propose lifting a ban                                                                    |
| `/record [who]`                                       | Someone's level, strikes and what can currently be proposed                              |
| `/status`                                             | Open cases, whether filing is paused, trial run or live                                  |
| `/help`                                               | The rules above, generated from the live policy                                          |

## Setup

You need Node.js 22.16 or newer (`node --version`), npm and git, and a Discord server where you can add bots.

### 1. Create the bot in Discord

1. Go to the [Developer Portal](https://discord.com/developers/applications), **New Application**, name it.
2. **Bot** tab: **Reset Token**, copy it. Turn off **Public Bot**. Under **Privileged Gateway Intents** turn on **Server Members Intent**. Leave Presence and Message Content off; the bot doesn't need them.
3. **General Information**: copy the **Application ID**.
4. In Discord, turn on Developer Mode (Settings > Advanced), then right-click the server, the court channel and the log channel and **Copy ID** for each. The court channel is where cards are posted and everyone votes; the log channel gets results. They can be the same channel.

### 2. Install and configure

```sh
git clone https://github.com/forrestblade/tribunal.git && cd tribunal
npm ci
npm run build
cp config.example.json config.json   # paste the four ids and your rules; leave "shadow": true
npm run invite                       # prints the invite link; needs the ids, not the token
```

The bot refuses to start while any id is still the `000000000000000000` placeholder, and it says which one.

Open the invite link and add the bot to the server. It asks for exactly: View Channels, Send Messages, Embed Links, Read Message History, Manage Messages, Timeout Members, Kick Members, Ban Members, Move Members. Never give it Administrator.

Then in **Server Settings > Roles**, drag the bot's role **above** every role it should be able to act on. People at or above it are immune, and `/record` says so.

### 3. Register the commands and start

```sh
export DISCORD_TOKEN=...             # the token from step 1
npm run register                     # registers the slash commands and right-click menus on your server
npm start                            # logs "ready as <bot> in <server>; TRIAL RUN (shadow)"
```

`export` lasts as long as that terminal. To keep the token, put `"token": "..."` in `config.json` instead (git ignores that file); `DISCORD_TOKEN` wins when both are set. Run `npm run register` again whenever you change the steps or the rules in `config.json`, then restart the bot.

Check it works: type `/help` in the server. It answers privately with the ladder and your rules. `/status` says "trial run" until you set `"shadow": false` and restart.

### 4. Run it somewhere

`deploy/gcp.md` walks through a free-tier Google Cloud VM with a systemd service, hardening, and nightly SQLite snapshots. `deploy/install.sh` does the install and updates on any Debian or Ubuntu machine with systemd; on first run it prints the remaining steps.

### npm scripts

| Script                              | What                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `npm run build`                     | Compiles `src/` to `dist/`. The other scripts run `dist/`, so build first. |
| `npm run invite`                    | Prints the invite link with the permissions above                          |
| `npm run register`                  | Registers the slash commands and menus on the server in `config.json`      |
| `npm start`                         | Runs the bot in the foreground. Ctrl-C stops it cleanly.                   |
| `npm run backup`                    | Writes a consistent snapshot to `data/backups/tribunal-YYYY-MM-DD.db`      |
| `npm run backup -- path/to/copy.db` | The same, to a path you choose. Safe while the bot is running.             |
| `npm run check`                     | Typecheck, lint and tests                                                  |

Every script reads `./config.json`, or the file in `TRIBUNAL_CONFIG` (`TRIBUNAL_CONFIG=/etc/tribunal.json npm start`).

### When something is wrong

| You see                                                           | Why, and the fix                                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `could not read config.json`                                      | No config in the current directory. `cp config.example.json config.json`, or set `TRIBUNAL_CONFIG`.                            |
| `config.json: invalid config: guildId: still the placeholder ...` | Paste the real id from **Copy ID**.                                                                                            |
| `... Unrecognized key: "memberMinDay"`                            | A typo in a key name. Every key is listed below; unknown keys stop the bot rather than being ignored.                          |
| `set DISCORD_TOKEN in the environment or "token" in config.json`  | `register` and `start` need the token; `invite` and `backup` don't.                                                            |
| `courtChannelId ... is not a text channel I can post in`          | The id is a voice channel or a category. Use a text channel's id.                                                              |
| An error about disallowed or privileged intents at start          | **Server Members Intent** is off in the Developer Portal (step 1.2).                                                           |
| `Missing Access` from `npm run register`                          | The bot isn't in the server yet, or was invited without the `applications.commands` scope. Use the link from `npm run invite`. |
| A case is refused with "can't act on them"                        | The person is the owner, an admin, or at or above the bot's role. Move the bot's role up.                                      |
| `no database at data/tribunal.db yet; start the bot first`        | `npm run backup` copies the database `npm start` creates; there is nothing to copy before the first start.                     |

## Configuration

`config.json` is plain JSON. Only the four ids are required; everything else has a default. Unknown keys are an error.

| Key              | Default                                                                             | What                                                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `applicationId`  | required                                                                            | Application ID from the Developer Portal                                                                                                      |
| `guildId`        | required                                                                            | The one server this bot serves                                                                                                                |
| `courtChannelId` | required                                                                            | Text channel for vote cards. Members need to see it and press buttons there.                                                                  |
| `logChannelId`   | required                                                                            | Text channel for results. Can be the court channel.                                                                                           |
| `token`          | none                                                                                | Bot token, used when `DISCORD_TOKEN` is unset or empty                                                                                        |
| `shadow`         | `true`                                                                              | `true` for a trial run (record everything, act on nothing), `false` to act                                                                    |
| `rules`          | `["Be decent to each other", "No spam", "No slurs or harassment", "Keep it legal"]` | Short rule names shown as a menu when filing, 1 to 100 characters each, not blank, no repeats, at most 24 (the menu adds "Other" as the 25th) |
| `databasePath`   | `"data/tribunal.db"`                                                                | SQLite file, relative to the directory the bot starts in. The folder is created if missing.                                                   |
| `policy`         | `{}`                                                                                | Changes to the rules of the game, merged over the defaults below                                                                              |

### Policy

`policy` holds only what you want to change. Nested objects such as `breaker` or `appeal` merge key by key, so `"breaker": { "maxCasesPerHour": 3 }` keeps the default pause. A step list (`memberSteps`, `newcomerSteps`) replaces the default list whole. The merged policy is checked at startup and the bot refuses to start on a bad value, naming it. The defaults live in `src/policy.ts`; this table is tested against them.

| Key                               | Default        | What                                                                                                             |
| --------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| `memberMinDays`                   | `14`           | Days since first joining before someone is a member: can file and vote. Under it they are on the newcomer track. |
| `strikeWindowDays`                | `90`           | A strike is forgotten this many days after its punishment ends                                                   |
| `decayDays`                       | `30`           | The level drops one step for every this many clean days after the last punishment ends                           |
| `involvementDays`                 | `7`            | Filing against someone, or being filed against by them, keeps you off their votes this long                      |
| `retaliationLockHours`            | `24`           | After A files against B, B can't file against A for this long                                                    |
| `witnessWindowMinutes`            | `30`           | Voice witnesses are people who shared a voice channel with the accused this long before the case                 |
| `voiceRetentionDays`              | `7`            | How long the who-was-in-voice log is kept                                                                        |
| `breaker.maxCasesPerHour`         | `5`            | Cases filed in an hour before filing pauses                                                                      |
| `breaker.pauseMinutes`            | `60`           | How long filing pauses                                                                                           |
| `noContact.days`                  | `7`            | How long a no-contact order lasts, at most 3650 (10 years)                                                       |
| `noContact.yes`                   | `4`            | Yes votes needed                                                                                                 |
| `noContact.share`                 | `"two-thirds"` | Share of votes cast that must be yes                                                                             |
| `noContact.windowMinutes`         | `120`          | Voting window                                                                                                    |
| `noContact.retryAfterFailMinutes` | `1440`         | Wait after a failed vote before the same pair can be proposed again                                              |
| `appeal.afterFractionOfBan`       | `0.5`          | A temporary ban can be appealed once this fraction of it has passed                                              |
| `appeal.permanentAfterDays`       | `30`           | A permanent ban can be appealed after this many days                                                             |
| `appeal.retryAfterFailDays`       | `30`           | Wait after a failed appeal before the same ban can be appealed again                                             |
| `appeal.yes`                      | `5`            | Yes votes needed                                                                                                 |
| `appeal.share`                    | `"majority"`   | Share of votes cast that must be yes                                                                             |
| `appeal.windowMinutes`            | `1440`         | Voting window                                                                                                    |
| `memberSteps`                     | the ladder     | The member track: the table under "The ladder" above, in order                                                   |
| `newcomerSteps`                   | three steps    | The newcomer track: `cooloff`, `kick`, `ban`                                                                     |

Shares: `"majority"` is more yes than no, `"two-thirds"` is at least 2/3 of votes cast, `"three-quarters"` at least 3/4. The yes count and the share must both be met.

Each step in `memberSteps` and `newcomerSteps` has every one of these fields:

| Field                   | What                                                                                                                                                                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | Lowercase letters, digits and dashes, once per track. Stable: used in commands and the database, so keep it when you change numbers.                                                                                                              |
| `label`                 | Shown in menus and on cards, 1 to 40 characters, not blank                                                                                                                                                                                        |
| `level`                 | Ladder level, 1 or more. A case can ask for at most one level above the person's current one. `null` is outside the ladder: no strike.                                                                                                            |
| `punishment`            | One of `{ "type": "cooloff", "minutes": 10 }`, `{ "type": "warn" }`, `{ "type": "timeout", "minutes": 60 }` (at most 40320, Discord's 28 days), `{ "type": "kick" }`, `{ "type": "ban", "days": 30 }` (at most 3650; `"days": null` is permanent) |
| `yes`                   | Yes votes needed, not counting the person who filed                                                                                                                                                                                               |
| `share`                 | As above                                                                                                                                                                                                                                          |
| `windowMinutes`         | Voting window, 1 to 46080 (32 days)                                                                                                                                                                                                               |
| `witnessYes`            | Yes votes that must come from voice witnesses when the case is about voice                                                                                                                                                                        |
| `closeOnThreshold`      | `true` passes the moment `yes` and the share are met; `false` waits until the result can't change or the window ends                                                                                                                              |
| `retryAfterFailMinutes` | Wait after a failed vote before the same step can be proposed against the same person                                                                                                                                                             |

At least one track needs a step with id `"cooloff"`. The two tracks together can use at most 25 different ids, the most Discord's punishment menu holds. After changing steps, run `npm run register` so the menus match.

### Examples

The smallest working `config.json` (token from `DISCORD_TOKEN`, trial run, default rules and policy):

```json
{
  "applicationId": "1180000000000000001",
  "guildId": "1180000000000000002",
  "courtChannelId": "1180000000000000003",
  "logChannelId": "1180000000000000003"
}
```

A small server of about ten regulars, live, with its own rules, where three yes votes are hard to come by at night: lower bars, longer windows, a stricter brake.

```json
{
  "applicationId": "1180000000000000001",
  "guildId": "1180000000000000002",
  "courtChannelId": "1180000000000000003",
  "logChannelId": "1180000000000000004",
  "shadow": false,
  "rules": ["Be kind", "No spoilers outside #spoilers", "No self-promotion"],
  "policy": {
    "memberMinDays": 7,
    "breaker": { "maxCasesPerHour": 3 },
    "appeal": { "yes": 3 },
    "noContact": { "yes": 3, "windowMinutes": 480 }
  }
}
```

A gentler ladder that stops at a 24 hour timeout (no bans by vote for members). The `policy` part only:

```json
"policy": {
  "breaker": { "maxCasesPerHour": 3, "pauseMinutes": 120 },
  "memberSteps": [
    { "id": "cooloff", "label": "Cool-off 10 min", "level": null, "punishment": { "type": "cooloff", "minutes": 10 }, "yes": 3, "share": "majority", "windowMinutes": 3, "witnessYes": 2, "closeOnThreshold": true, "retryAfterFailMinutes": 30 },
    { "id": "warn", "label": "Warning", "level": 1, "punishment": { "type": "warn" }, "yes": 3, "share": "majority", "windowMinutes": 60, "witnessYes": 2, "closeOnThreshold": false, "retryAfterFailMinutes": 1440 },
    { "id": "timeout-24h", "label": "Timeout 24h", "level": 2, "punishment": { "type": "timeout", "minutes": 1440 }, "yes": 5, "share": "two-thirds", "windowMinutes": 240, "witnessYes": 2, "closeOnThreshold": false, "retryAfterFailMinutes": 1440 }
  ]
}
```

Every example in this README is loaded by the tests (`test/readme.test.ts`).

## Development

```sh
npm ci
npm run check       # typecheck, lint (eslint + prettier), tests
npm test            # 259 tests: rules engine, store, rendering, Discord actions, no-contact guard, config, the deploy script, the README itself, the bot through fake Discord objects, and seeded random configs and votes
npm run build
```

Layout:

- `src/policy.ts` the defaults and the share math
- `src/engine/` pure rules, no Discord: `tally.ts` (when a vote is decided), `ladder.ts` (levels and decay), `witness.ts` (who was in voice), `engine.ts` (filing guards, voting, settling; every check and write in one SQLite transaction)
- `src/store.ts` SQLite schema and queries on `node:sqlite`
- `src/discord/` the adapter
  - `bot.ts` the client, event wiring and the clock
  - `interactions.ts` routes commands, buttons, modals and autocomplete to the engine
  - `court.ts` posts, refreshes and closes vote cards; writes the log channel; runs deadlines and due unbans
  - `actions.ts` the only file that times out, kicks, bans or DMs anyone
  - `no-contact.ts` enforces no-contact orders from mention and voice events
  - `mentions.ts` the `@bot @them ...` entry point
  - `forms.ts`, `custom-ids.ts`, `render.ts`, `commands.ts`, `members.ts`, `drafts.ts`
- `src/config.ts` reads and checks `config.json`; `src/cli.ts` turns any failure into one log line
- `src/format.ts`, `logger.ts`, `ttl-map.ts` small shared pieces
- `src/index.ts`, `register.ts`, `invite.ts` (with `invite-url.ts`), `backup.ts` entrypoints
- `test/fake-discord.ts` a fake guild, channels and interactions for driving the bot without a token; `test/readme.test.ts` keeps this README's examples, defaults and permission list honest

## Design notes

Why it looks like this, briefly. More in `DESIGN.md`.

- **Hidden tally.** Seeing a running count changes votes: in a randomized experiment a single early upvote made later positive votes 32% more likely (Muchnik, Aral and Taylor, _Science_ 2013). The count is hidden until the case closes.
- **Public names afterwards.** In a small group, secret votes breed suspicion about who voted which way. Names being public after the fact is accountability without letting early votes steer later ones.
- **The proposer doesn't vote and can't be voted against in return for a day.** Lobsters requires a reason on every flag "to curb punishing disagreement"; Wikipedia community bans are decided by editors "not involved in the underlying dispute." Both ideas are in here.
- **Steps, not jumps.** League of Legends' Tribunal reported that 74% of players warned once never came back. Mild first punishments do most of the work, so the ladder forces them.
- **Voice needs witnesses.** Interviews with Discord moderators found voice moderation ran on "hearsay and first impressions" and produced false accusations (Jiang et al., CSCW 2019). The bot can't record voice and shouldn't, so it requires the people who were there to agree.
- **No-contact orders.** Most regular-on-regular trouble is two people who can't leave each other alone. Wikipedia's interaction ban, including the no-fault two-way kind, is the model.
- **Cooldowns and a brake.** Straight from game vote-kick systems: TF2 waits five minutes after a failed vote; CS2 escalates cooldowns for people who keep calling votes.
- **Trial run first.** Thresholds for a 30 person server are guesses until you've watched real cases.

## Limits

- One server per bot process. Run two processes with two configs for two servers.
- Discord's Server Members intent is required (it's a switch in the Developer Portal; review only kicks in above 10,000 users).
- The bot can't DM people who have DMs closed; it notes that on the card and in the log.
- Statements are plain text on the card, not threads.
- `node:sqlite` is marked experimental by Node, so the start script silences that one warning. The API has been stable since Node 22.13.

MIT.
