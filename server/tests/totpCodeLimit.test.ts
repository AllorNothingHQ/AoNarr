import { describe, it, expect, beforeAll } from "vitest";
import crypto from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let apiKey: string;
let auth: typeof import("../src/services/auth.js");
let totp: typeof import("../src/services/totp.js");
let settings: typeof import("../src/services/settingsStore.js");

beforeAll(async () => {
  ({ app, db, apiKey } = await setupTestDb());
  auth = await import("../src/services/auth.js");
  totp = await import("../src/services/totp.js");
  settings = await import("../src/services/settingsStore.js");
});

/** RFC 6238 code for `secretBase32`, `stepOffset` 30s steps from now: a reference computation, independent of totp.ts. */
function totpCode(secretBase32: string, stepOffset = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secretBase32) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30) + stepOffset));
  const hmac = crypto.createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** 6).padStart(6, "0");
}

/** A code that is wrong now and stays wrong if a 30s step passes during the test. */
function wrongCode(secret: string): string {
  const near = [-2, -1, 0, 1, 2, 3].map((step) => totpCode(secret, step));
  return ["000000", "111111", "222222", "333333", "444444", "555555", "666666"].find((c) => !near.includes(c))!;
}

async function createUser(username: string, twoFactor = true) {
  const secret = totp.generateBase32Secret();
  const id = Number(
    (
      await db
        .prepare("INSERT INTO users (username, password_hash, role, totp_secret, totp_enabled) VALUES (?, ?, 'user', ?, ?)")
        .run(username, auth.hashPassword("a-password"), twoFactor ? secret : null, twoFactor ? 1 : 0)
    ).lastInsertRowid
  );
  const { token } = await auth.createSession(id);
  const post = (route: string, code?: unknown, ip = "203.0.113.90") =>
    request(app).post(`/api/auth/totp/${route}`).set("X-Session-Token", token).set("X-Real-IP", ip).send({ code });
  const row = async () =>
    (await db.prepare("SELECT totp_secret, totp_enabled FROM users WHERE id = ?").get(id)) as { totp_secret: string | null; totp_enabled: number };
  return { id, secret, post, row };
}

describe("wrong 2FA codes on the signed-in account", () => {
  for (const route of ["disable", "setup", "verify"]) {
    it(`lock /totp/${route} after ten tries, even when the right code follows`, async () => {
      const user = await createUser(`guess-${route}`);
      const wrong = wrongCode(user.secret);

      for (let i = 0; i < 10; i++) expect((await user.post(route, wrong)).status).toBe(400);

      const res = await user.post(route, totpCode(user.secret));
      expect(res.status).toBe(429);
      expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
      expect(await user.row()).toEqual({ totp_secret: user.secret, totp_enabled: 1 });
    });
  }

  it("count together over the three routes and over different addresses", async () => {
    const user = await createUser("guess-spread");
    const wrong = wrongCode(user.secret);
    const routes = ["disable", "setup", "verify"];

    for (let i = 0; i < 10; i++) expect((await user.post(routes[i % 3], wrong, `203.0.113.${100 + i}`)).status).toBe(400);

    for (const route of routes) expect((await user.post(route, totpCode(user.secret), "203.0.113.120")).status).toBe(429);
  });

  it("cannot get past the limit with parallel tries", async () => {
    const user = await createUser("guess-burst");
    const wrong = wrongCode(user.secret);

    const statuses = (await Promise.all(Array.from({ length: 25 }, () => user.post("disable", wrong)))).map((r) => r.status);

    expect(statuses.filter((s) => s === 400)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
  });

  it("do not lock another account", async () => {
    const guessed = await createUser("guess-target");
    const other = await createUser("guess-bystander");
    for (let i = 0; i < 10; i++) await guessed.post("disable", wrongCode(guessed.secret));

    expect((await other.post("disable", totpCode(other.secret))).status).toBe(204);
    expect(await other.row()).toEqual({ totp_secret: null, totp_enabled: 0 });
  });

  it("are forgotten after a right code", async () => {
    const user = await createUser("guess-forgiven");
    const wrong = wrongCode(user.secret);

    for (let i = 0; i < 9; i++) await user.post("disable", wrong);
    expect((await user.post("verify", totpCode(user.secret))).status).toBe(204);
    for (let i = 0; i < 9; i++) expect((await user.post("disable", wrong)).status).toBe(400);
    expect((await user.post("disable", totpCode(user.secret))).status).toBe(204);
  });

  it("are written to the audit log once, when the lockout starts", async () => {
    const user = await createUser("guess-audited");
    for (let i = 0; i < 12; i++) await user.post("disable", wrongCode(user.secret));

    const rows = () =>
      db.prepare("SELECT username, detail FROM audit_log WHERE user_id = ? AND event_type = 'lockout'").all(user.id) as Promise<{ username: string; detail: string }[]>;
    await expect.poll(async () => (await rows()).length).toBe(1);
    expect((await rows())[0]).toEqual({ username: "guess-audited", detail: "Account 2FA code, from 203.0.113.90" });
  });

  it("are refused, not an error, when the code is not text", async () => {
    const user = await createUser("guess-shape");
    for (const code of [123456, ["123456"], { a: 1 }, null, undefined]) expect((await user.post("disable", code)).status).toBe(400);
    expect((await user.row()).totp_enabled).toBe(1);
  });

  it("do not stand in the way of a first setup", async () => {
    const user = await createUser("first-setup", false);
    for (let i = 0; i < 12; i++) expect((await user.post("setup")).status).toBe(200);
    const { totp_secret: secret } = await user.row();

    expect((await user.post("verify", totpCode(secret!))).status).toBe(204);
    expect(await user.row()).toEqual({ totp_secret: secret, totp_enabled: 1 });
  });
});

describe("wrong 2FA codes on the instance-wide admin login", () => {
  it("lock turning it off after ten tries, counted together with the login check", async () => {
    const secret = totp.generateBase32Secret();
    settings.setSetting("totpSecret", secret);
    settings.setSetting("totpEnabled", "1");
    const post = (route: string, code: string) =>
      request(app).post(`/api/settings/totp/${route}`).set("X-Api-Key", apiKey).set("X-Real-IP", "203.0.113.91").send({ code });
    const wrong = wrongCode(secret);

    for (let i = 0; i < 5; i++) expect((await post("check-login", wrong)).body.ok).toBe(false);
    for (let i = 0; i < 5; i++) expect((await post("disable", wrong)).status).toBe(400);

    expect((await post("disable", totpCode(secret))).status).toBe(429);
    expect((await post("check-login", totpCode(secret))).status).toBe(429);
    expect(settings.getSetting("totpEnabled")).toBe("1");
    expect(settings.getSetting("totpSecret")).toBe(secret);
  });

  it("can still be turned off with the right code", async () => {
    const secret = totp.generateBase32Secret();
    settings.setSetting("totpSecret", secret);
    settings.setSetting("totpEnabled", "1");
    const res = await request(app).post("/api/settings/totp/disable").set("X-Api-Key", apiKey).set("X-Real-IP", "203.0.113.92").send({ code: totpCode(secret) });
    expect(res.body).toEqual({ enabled: false });
    expect(settings.getSetting("totpEnabled")).toBe("0");
  });
});
