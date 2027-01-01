import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let apiKey: string;

beforeAll(async () => {
  ({ app, db, apiKey } = await setupTestDb());
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } })));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("POST /api/watchlist-import — media type", () => {
  it("reports a row with an unknown type as an error and still handles the other rows", async () => {
    const res = await request(app)
      .post("/api/watchlist-import")
      .set("X-Api-Key", apiKey)
      .send({
        rows: [
          { title: "Wrong Type Row", year: 2020, type: "nonsense" },
          { title: "No Type Row", year: 2020 },
          { title: "Good Row", year: 2020, type: "movie" },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { title: string; status: string }) => [r.title, r.status])).toEqual([
      ["Wrong Type Row", "error"],
      ["No Type Row", "error"],
      ["Good Row", "not_found"],
    ]);
    const queued = (await db.prepare("SELECT title FROM import_review_items").all()) as { title: string }[];
    expect(queued.map((q) => q.title)).toEqual(["Good Row"]);
  });
});
