import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";

vi.mock("../src/services/ffprobe.js", async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, probeMediaInfo: vi.fn(async () => null) };
});

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let apiKey: string;
let root: string;
let outside: string;

function touch(filePath: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "x");
  return filePath;
}

async function addRoot(type: string): Promise<number> {
  return Number((await db.prepare("INSERT INTO root_folders (path, media_type, name) VALUES (?, ?, 'Library')").run(root, type)).lastInsertRowid);
}

async function addItem(type: string, title: string, rootFolderId: number): Promise<number> {
  return Number(
    (
      await db
        .prepare("INSERT INTO media_items (type, title, sort_title, monitored, has_file, status, root_folder_id) VALUES (?, ?, ?, 1, 0, 'unknown', ?)")
        .run(type, title, title.toLowerCase(), rootFolderId)
    ).lastInsertRowid
  );
}

const scan = async () => (await request(app).get("/api/system/orphaned-scan?full=1").set("X-Api-Key", apiKey)).body.orphaned as any[];
const link = (body: object) => request(app).post("/api/system/orphaned-import").set("X-Api-Key", apiKey).send(body);

beforeAll(async () => {
  ({ app, db, apiKey } = await setupTestDb());
});

beforeEach(async () => {
  for (const table of ["history", "episodes", "sub_items", "media_items", "root_folders"]) await db.prepare(`DELETE FROM ${table}`).run();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-orphan-link-"));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-orphan-outside-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe("linking an orphaned file", () => {
  it("says what the file seems to be, in or out of a season folder", async () => {
    await addRoot("series");
    touch(path.join(root, "Some Show", "Season 02", "E03 - Title.mkv"));
    touch(path.join(root, "Some Show", "pilot take two.mkv"));
    touch(path.join(root, "Other Show", "Other Show S01E01 & E02.mkv"));

    const found = Object.fromEntries((await scan()).map((o) => [path.basename(o.path), o]));
    expect(found["E03 - Title.mkv"]).toMatchObject({ mediaType: "series", linkable: true, suggestedTitle: "Some Show", suggestedSeason: 2, suggestedEpisodes: [3] });
    expect(found["pilot take two.mkv"]).toMatchObject({ suggestedTitle: "Some Show", suggestedSeason: null, suggestedEpisodes: [] });
    expect(found["Other Show S01E01 & E02.mkv"]).toMatchObject({ suggestedTitle: "Other Show", suggestedSeason: 1, suggestedEpisodes: [1, 2] });
  });

  it("links one file to every episode it holds, and leaves it where it is", async () => {
    const showId = await addItem("series", "Some Show", await addRoot("series"));
    await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, 1, 1, 'Pilot', 1, 0)").run(showId);
    const file = touch(path.join(root, "Some Show", "pilot take two 1080p.mkv"));

    const res = await link({ path: file, mediaItemId: showId, seasonNumber: 1, episodeNumbers: [2, 1] });
    expect(res.status).toBe(200);
    expect(res.body.label).toBe("Some Show S01E01, S01E02");
    expect(fs.existsSync(file)).toBe(true);

    const rows = (await db.prepare("SELECT episode_number, title, has_file, file_path FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
    expect(rows.map((r) => [Number(r.episode_number), r.title, Number(r.has_file), r.file_path])).toEqual([
      [1, "Pilot", 1, file],
      [2, "Episode 2", 1, file],
    ]);
    expect(Number(((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(showId)) as any).has_file)).toBe(1);
    expect(((await db.prepare("SELECT event_type FROM history WHERE media_item_id = ?").all(showId)) as any[]).length).toBe(2);
    expect(await scan()).toEqual([]);
    expect((await link({ path: file, mediaItemId: showId, seasonNumber: 1, episodeNumbers: [3] })).status).toBe(409);
  });

  it("links no episode at all when one of them already has a file", async () => {
    const showId = await addItem("series", "Some Show", await addRoot("series"));
    await db
      .prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?, 1, 2, 'Two', 1, 1, '/elsewhere/two.mkv')")
      .run(showId);
    const file = touch(path.join(root, "Some Show", "both.mkv"));

    const res = await link({ path: file, mediaItemId: showId, seasonNumber: 1, episodeNumbers: [1, 2] });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("S01E02");
    const rows = (await db.prepare("SELECT file_path FROM episodes WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows.map((r) => r.file_path)).toEqual(["/elsewhere/two.mkv"]);
  });

  it("links a film, and refuses a second file for it", async () => {
    const filmId = await addItem("movie", "Some Film", await addRoot("movie"));
    const file = touch(path.join(root, "odd name.mkv"));
    const second = touch(path.join(root, "another.mkv"));
    expect((await link({ path: file, mediaItemId: filmId })).status).toBe(200);
    const row = (await db.prepare("SELECT path, has_file FROM media_items WHERE id = ?").get(filmId)) as any;
    expect([row.path, Number(row.has_file)]).toEqual([file, 1]);
    expect((await link({ path: second, mediaItemId: filmId })).status).toBe(409);
  });

  it("links a book to one the author has, or to a new one", async () => {
    const authorId = await addItem("author", "Some Author", await addRoot("author"));
    const bookId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'First', 1, 0)").run(authorId)).lastInsertRowid);
    const first = touch(path.join(root, "x1.epub"));
    const second = touch(path.join(root, "x2.epub"));
    expect((await link({ path: first, mediaItemId: authorId })).status).toBe(400);
    expect((await link({ path: first, mediaItemId: authorId, subItemId: bookId })).status).toBe(200);
    expect((await link({ path: second, mediaItemId: authorId, childTitle: "Second" })).status).toBe(200);
    const rows = (await db.prepare("SELECT title, file_path FROM sub_items WHERE media_item_id = ? ORDER BY title").all(authorId)) as any[];
    expect(rows.map((r) => [r.title, r.file_path])).toEqual([["First", first], ["Second", second]]);
  });

  it("takes no file from outside the library's root folders, not even through a link", async () => {
    const filmId = await addItem("movie", "Some Film", await addRoot("movie"));
    const secret = touch(path.join(outside, "secret.mkv"));
    expect((await link({ path: secret, mediaItemId: filmId })).status).toBe(400);
    expect((await link({ path: path.join(root, "..", path.basename(outside), "secret.mkv"), mediaItemId: filmId })).status).toBe(400);
    // Whether a file outside exists is not told either.
    expect((await link({ path: path.join(outside, "missing.mkv"), mediaItemId: filmId })).status).toBe(400);
    fs.symlinkSync(secret, path.join(root, "link.mkv"));
    expect((await link({ path: path.join(root, "link.mkv"), mediaItemId: filmId })).status).toBe(400);
    expect((await link({ path: path.join(root, "missing.mkv"), mediaItemId: filmId })).status).toBe(404);
    expect((await link({ path: touch(path.join(root, "notes.txt")), mediaItemId: filmId })).status).toBe(400);
    expect((await link({ path: "relative.mkv", mediaItemId: filmId })).status).toBe(400);
  });
});
