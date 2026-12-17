import { describe, expect, it } from "vitest";
import { REQUIRED_PERMISSIONS, inviteUrl } from "../src/invite-url.js";

describe("inviteUrl", () => {
  it("asks for exactly the permissions the README lists, and never Administrator", () => {
    expect(REQUIRED_PERMISSIONS.toArray().sort()).toEqual(
      [
        "BanMembers",
        "EmbedLinks",
        "KickMembers",
        "ManageMessages",
        "ModerateMembers",
        "MoveMembers",
        "ReadMessageHistory",
        "SendMessages",
        "ViewChannel",
      ].sort(),
    );
    expect(REQUIRED_PERMISSIONS.has("Administrator", false)).toBe(false);
  });

  it("points at the one server with the bot and slash command scopes", () => {
    const url = new URL(inviteUrl("123", "456"));
    expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("123");
    expect(url.searchParams.get("guild_id")).toBe("456");
    expect(url.searchParams.get("scope")).toBe("bot applications.commands");
    expect(url.searchParams.get("permissions")).toBe(REQUIRED_PERMISSIONS.bitfield.toString());
  });
});
