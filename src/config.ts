import { readFileSync } from "node:fs";
import { z } from "zod";
import { allStepIds, DEFAULT_POLICY, type Policy } from "./policy.js";

/** The last entry of every rule menu, added by the bot. */
export const OTHER_RULE = "Other";
/** Discord menus and command choices hold at most 25 entries. */
export const MENU_MAX = 25;
/** Longest ban or no-contact order, so its end stays a real date (10 years). */
const MAX_DAYS = 3650;

/** A string with something in it besides spaces: Discord refuses blank menu entries. */
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0, "must not be blank");

/** Report any value that appears twice, by `key`, on the list itself. */
const noRepeats =
  <T>(key: (item: T) => string, what: string) =>
  (items: T[], ctx: z.RefinementCtx) => {
    const seen = new Set<string>();
    for (const item of items) {
      const k = key(item);
      if (seen.has(k)) ctx.addIssue({ code: "custom", message: `${what} "${k}" is there twice` });
      seen.add(k);
    }
  };

const share = z.enum(["majority", "two-thirds", "three-quarters"]);

const punishment = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("cooloff"), minutes: z.number().int().positive() }),
  z.strictObject({ type: z.literal("warn") }),
  z.strictObject({
    type: z.literal("timeout"),
    minutes: z
      .number()
      .int()
      .positive()
      .max(28 * 24 * 60),
  }),
  z.strictObject({ type: z.literal("kick") }),
  z.strictObject({ type: z.literal("ban"), days: z.number().int().positive().max(MAX_DAYS).nullable() }),
]);

const step = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  label: text(40),
  level: z.number().int().min(1).nullable(),
  punishment,
  yes: z.number().int().min(1),
  share,
  windowMinutes: z
    .number()
    .int()
    .min(1)
    .max(32 * 24 * 60),
  witnessYes: z.number().int().min(0),
  closeOnThreshold: z.boolean(),
  retryAfterFailMinutes: z.number().int().min(0),
});

const steps = z
  .array(step)
  .min(1)
  .superRefine(noRepeats((s: z.infer<typeof step>) => s.id, "step id"));

const voteRule = { yes: z.number().int().min(1), share, windowMinutes: z.number().int().min(1) };

export const policySchema = z
  .strictObject({
    memberMinDays: z.number().min(0),
    strikeWindowDays: z.number().positive(),
    decayDays: z.number().positive(),
    involvementDays: z.number().min(0),
    retaliationLockHours: z.number().min(0),
    witnessWindowMinutes: z.number().positive(),
    voiceRetentionDays: z.number().positive(),
    breaker: z.strictObject({
      maxCasesPerHour: z.number().int().positive(),
      pauseMinutes: z.number().int().positive(),
    }),
    memberSteps: steps,
    newcomerSteps: steps,
    noContact: z.strictObject({
      ...voteRule,
      days: z.number().positive().max(MAX_DAYS),
      retryAfterFailMinutes: z.number().int().min(0),
    }),
    appeal: z.strictObject({
      ...voteRule,
      afterFractionOfBan: z.number().min(0).max(1),
      permanentAfterDays: z.number().min(0),
      retryAfterFailDays: z.number().min(0),
    }),
  })
  .superRefine((policy, ctx) => {
    // The /case punishment menu lists every step id once, from both tracks.
    const ids = allStepIds(policy).length;
    if (ids > MENU_MAX) {
      ctx.addIssue({
        code: "custom",
        message: `${ids} different step ids across memberSteps and newcomerSteps; Discord's menu holds ${MENU_MAX}`,
      });
    }
  });

/** A Discord id (a snowflake), and not the all-zero placeholder from config.example.json. */
const discordId = z
  .string()
  .regex(/^\d+$/, "must be a Discord id: digits only, from Copy ID with Developer Mode on")
  .refine((s) => !/^0+$/.test(s), "still the placeholder from config.example.json; paste the real id");

export const configSchema = z.strictObject({
  /** Bot token. Prefer the DISCORD_TOKEN environment variable; this is a fallback. */
  token: z.string().min(1).optional(),
  /** Application (client) id from the Developer Portal. */
  applicationId: discordId,
  /** The one server this bot serves. */
  guildId: discordId,
  /** Where vote cards are posted. Members need to be able to see and press buttons here. */
  courtChannelId: discordId,
  /** Where results and the audit trail go. Can be the same channel. */
  logChannelId: discordId,
  /** Record everything, act on nothing. Start here. */
  shadow: z.boolean().default(true),
  /** Short names for the server rules, shown as a menu when filing. */
  rules: z
    .array(text(100))
    // Discord menus hold 25 entries and the last one is always "Other".
    .max(MENU_MAX - 1)
    .superRefine(noRepeats((r: string) => r, "rule"))
    .refine((rules) => !rules.includes(OTHER_RULE), `"${OTHER_RULE}" is added to the menu by the bot; leave it out`)
    .default(["Be decent to each other", "No spam", "No slurs or harassment", "Keep it legal"]),
  databasePath: z.string().default("data/tribunal.db"),
  /**
   * Deep merged over the defaults in src/policy.ts: nested objects merge key by
   * key, arrays (the step lists) replace the default list. The result is validated whole.
   */
  policy: z.record(z.string(), z.unknown()).default({}),
});

export type Settings = Omit<z.infer<typeof configSchema>, "policy" | "token"> & { policy: Policy };
export type Config = Settings & { token: string };

/** A config problem a person can fix: the message says what and where, with no stack trace needed. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

function describe(error: z.ZodError, prefix: string): string {
  const lines = error.issues.map((issue) => {
    const where = [prefix, ...issue.path.map(String)].filter(Boolean).join(".");
    return `  ${where || "(top level)"}: ${issue.message}`;
  });
  return lines.join("\n");
}

/** Everything in config.json except the token, validated, with the policy merged over the defaults. */
export function parseSettings(raw: unknown): Settings {
  return parse(raw).settings;
}

function parse(raw: unknown): { settings: Settings; fileToken: string | undefined } {
  const top = configSchema.safeParse(raw);
  if (!top.success) throw new ConfigError(`invalid config:\n${describe(top.error, "")}`);
  const { token: fileToken, ...parsed } = top.data;
  // deepMerge skips these keys and zod drops a top-level __proto__, so look at the file's own object.
  const reserved = reservedKey((raw as { policy?: unknown }).policy, "policy");
  if (reserved) throw new ConfigError(`invalid policy:\n  ${reserved}`);
  const merged = policySchema.safeParse(deepMerge(DEFAULT_POLICY, parsed.policy));
  if (!merged.success) throw new ConfigError(`invalid policy:\n${describe(merged.error, "policy")}`);
  const policy: Policy = merged.data;
  const stepIds = new Set([...policy.memberSteps, ...policy.newcomerSteps].map((s) => s.id));
  if (!stepIds.has("cooloff")) throw new ConfigError('policy needs a step with id "cooloff" on at least one track');
  return { settings: { ...parsed, policy }, fileToken };
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const { settings, fileToken } = parse(raw);
  // An empty DISCORD_TOKEN (as in a freshly installed /etc/tribunal/env) falls through to config.json.
  const token = env.DISCORD_TOKEN || fileToken;
  if (!token) throw new ConfigError('set DISCORD_TOKEN in the environment or "token" in config.json');
  return { ...settings, token };
}
const RESERVED = ["__proto__", "constructor", "prototype"];

/** The first object key that can't be merged safely, as "where: message", or null. */
function reservedKey(v: unknown, where: string): string | null {
  if (Array.isArray(v)) {
    for (const [i, item] of v.entries()) {
      const found = reservedKey(item, `${where}.${i}`);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(v)) return null;
  for (const k of Object.keys(v)) {
    if (RESERVED.includes(k)) return `${where}: Unrecognized key: "${k}"`;
    const found = reservedKey(v[k], `${where}.${k}`);
    if (found) return found;
  }
  return null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Merge `over` into `base`: plain objects recursively, everything else (arrays included) replaced. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(over)) return (over === undefined ? base : over) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (RESERVED.includes(k)) continue;
    out[k] = deepMerge(out[k], v);
  }
  return out as T;
}

export const configPath = (env: NodeJS.ProcessEnv = process.env): string => env.TRIBUNAL_CONFIG ?? "config.json";

/** Reads and JSON-parses the config file. Throws a ConfigError naming the file on any problem. */
export function readConfigFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`could not read ${path}. Copy config.example.json to config.json and fill it in.`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${path} is not valid JSON: ${jsonProblem(e)}`);
  }
}

/**
 * The parser's complaint without the slice of the file V8 quotes for some errors
 * (`Unexpected token 'M', ..."token": MTIz"...`): that slice can be part of the token.
 */
function jsonProblem(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (!/["']/.test(message)) return message;
  return `${message.replace(/["'][\s\S]*$/, "").replace(/[\s,]+$/, "")}; check the quotes and commas`;
}

export function loadConfig(path = configPath()): Config {
  return withPath(path, () => parseConfig(readConfigFile(path)));
}

/** Like loadConfig, without needing the token (for the invite link). */
export function loadSettings(path = configPath()): Settings {
  return withPath(path, () => parseSettings(readConfigFile(path)));
}

function withPath<T>(path: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof ConfigError && e.message.startsWith("invalid")) throw new ConfigError(`${path}: ${e.message}`);
    throw e;
  }
}
