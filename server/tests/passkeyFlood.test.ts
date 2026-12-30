import { describe, expect, it } from "vitest";
import { consumePasskeyCeremony, createPasskeyCeremony } from "../src/services/passkeys.js";

/** Starting a passkey sign-in needs no login, so one caller must not be able to push out what others have started. */
describe("started passkey ceremonies", () => {
  const start = (owner: string) => createPasskeyCeremony({ kind: "authentication", challenge: "c" }, owner);
  const works = (token: string) => consumePasskeyCeremony(token, "authentication") !== null;

  it("keeps another caller's ceremony while one address floods", () => {
    const mine = start("ip:192.168.1.20");
    const flood = Array.from({ length: 6000 }, () => start("ip:203.0.113.9"));
    expect(works(mine)).toBe(true);
    expect(works(flood[0])).toBe(false);
    expect(works(flood[flood.length - 1])).toBe(true);
  });

  it("lets one address have many people signing in at once (all clients can share a proxy's address)", () => {
    const tokens = Array.from({ length: 1000 }, () => start("ip:198.51.100.1"));
    expect(tokens.every(works)).toBe(true);
  });

  it("drops from the caller holding the most when the list is full", () => {
    const mine = start("ip:192.168.1.21");
    for (let address = 0; address < 60; address++) for (let n = 0; n < 100; n++) start(`ip:10.9.0.${address}`);
    expect(works(mine)).toBe(true);
  });
});
