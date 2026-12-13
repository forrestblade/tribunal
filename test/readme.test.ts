// The README is the manual. These tests keep its config examples loadable, its
// reference tables equal to the real defaults, and its commands real.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { REQUIRED_PERMISSIONS } from "../src/invite-url.js";
import { DEFAULT_POLICY } from "../src/policy.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  scripts: Record<string, string>;
  engines: { node: string };
};
const env = { DISCORD_TOKEN: "t" };
const ids = { applicationId: "1", guildId: "2", courtChannelId: "3", logChannelId: "4" };

/** The text under a `## ` or `### ` heading, up to the next heading of any level. */
function section(title: string): string {
  const start = readme.search(new RegExp(`^#{2,3} ${title}$`, "m"));
  if (start < 0) throw new Error(`no section ${title}`);
  const rest = readme.slice(readme.indexOf("\n", start) + 1);
  const next = rest.search(/^#{2,6} /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** Table rows as arrays of trimmed cells, without the header and separator. */
function rows(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("|"))
    .slice(2)
    .map((l) =>
      l
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim()),
    );
}

const code = (cell: string) => /^`(.*)`$/.exec(cell)?.[1];

function at(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], obj);
}

function leaves(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    if (Array.isArray(v)) return [];
    if (typeof v === "object" && v !== null) return leaves(v as Record<string, unknown>, `${prefix}${k}.`);
    return [`${prefix}${k}`];
  });
}

describe("README", () => {
  it("every JSON example loads", () => {
    const blocks = [...readme.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const block of blocks) {
      // A block that starts with a key is the inside of config.json.
      const raw = JSON.parse(block.startsWith('"') ? `{${block}}` : block) as Record<string, unknown>;
      const filled = { ...raw, ...(block.startsWith('"') ? ids : {}) };
      expect(() => parseConfig(filled, env), block.slice(0, 60)).not.toThrow();
    }
  });

  it("the policy table matches the defaults and covers every setting", () => {
    const table = rows(section("Policy"));
    const documented = new Map<string, string>();
    for (const [key, def] of table) {
      const k = code(key!);
      const v = code(def!);
      if (k && v) documented.set(k, v);
    }
    for (const [key, value] of documented) expect(JSON.parse(value), key).toEqual(at(DEFAULT_POLICY, key));
    expect([...documented.keys()].sort()).toEqual(leaves(DEFAULT_POLICY as unknown as Record<string, unknown>).sort());
  });

  it("the top-level config table matches the defaults", () => {
    const defaults = parseConfig(ids, env);
    const checked: string[] = [];
    for (const [key, def] of rows(section("Configuration"))) {
      const k = code(key!);
      const v = code(def!);
      if (!k || !v) continue;
      expect(JSON.parse(v), k).toEqual(k === "policy" ? {} : (defaults as unknown as Record<string, unknown>)[k]);
      checked.push(k);
    }
    expect(checked.sort()).toEqual(["databasePath", "policy", "rules", "shadow"]);
  });

  it("the ladder table matches the member steps", () => {
    const ladder = rows(section("How it works")).filter((r) => r.length === 5);
    expect(ladder).toHaveLength(DEFAULT_POLICY.memberSteps.length);
    ladder.forEach(([level, , yes], i) => {
      const step = DEFAULT_POLICY.memberSteps[i]!;
      expect(Number(yes), step.id).toBe(step.yes);
      expect(level === "–" ? null : Number(level), step.id).toBe(step.level);
    });
  });

  it("lists exactly the permissions the invite link asks for", () => {
    const names: Record<string, string> = {
      "View Channels": "ViewChannel",
      "Send Messages": "SendMessages",
      "Embed Links": "EmbedLinks",
      "Read Message History": "ReadMessageHistory",
      "Manage Messages": "ManageMessages",
      "Timeout Members": "ModerateMembers",
      "Kick Members": "KickMembers",
      "Ban Members": "BanMembers",
      "Move Members": "MoveMembers",
    };
    const listed = /It asks for exactly: ([^.]+)\./.exec(readme)![1]!.split(", ");
    expect(listed.map((n) => names[n] ?? n).sort()).toEqual(REQUIRED_PERMISSIONS.toArray().sort());
  });

  it("only mentions npm scripts that exist", () => {
    const used = new Set([...readme.matchAll(/npm run ([a-z-]+)/g)].map((m) => m[1]!));
    for (const name of used) expect(pkg.scripts, name).toHaveProperty(name);
    expect(readme).toContain("npm start");
    expect(pkg.scripts).toHaveProperty("start");
  });

  it("states the Node version that engines asks for, and CI tests it", () => {
    const min = /^>=(\d+)\.(\d+)\.0$/.exec(pkg.engines.node);
    expect(min, pkg.engines.node).not.toBeNull();
    const short = `${min![1]}.${min![2]}`;
    const stated = [...readme.matchAll(/Node\.js (\d+\.\d+)/g)].map((m) => m[1]);
    expect(stated.length).toBeGreaterThanOrEqual(1);
    for (const v of stated) expect(v).toBe(short);
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const matrix = /node: \[([^\]]+)\]/
      .exec(ci)![1]!
      .split(",")
      .map((s) => s.trim());
    expect(matrix).toContain(`${short}.0`);
  });
});
