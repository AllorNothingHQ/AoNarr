import fs from "node:fs";
import path from "node:path";
import { db } from "../db/index.js";
import { mediaItemFromRow, rootFolderFromRow } from "../db/mappers.js";
import { HttpError } from "../middleware/errorHandler.js";
import { suggestForFile } from "./libraryScan.js";
import { probeLibraryFile } from "./mediaInfoSwitch.js";
import { effectiveShape, getMediaTypeConfig, isProbeableFile } from "./mediaTypes.js";
import { FILE_NAME, parseReleaseTitle } from "./releaseParser.js";

export interface OrphanedFile {
  path: string;
  sizeBytes: number;
  mediaType: string;
  /** False for a type whose children are folders of files (an album, an audiobook): one file cannot be linked alone. */
  linkable: boolean;
  /** What the path says the file is, to start the search for its title from. */
  suggestedTitle: string;
  suggestedSeason: number | null;
  suggestedEpisodes: number[];
}

export function describeOrphan(filePath: string, sizeBytes: number, mediaType: string, rootPath: string): OrphanedFile {
  const guess = suggestForFile(mediaType, filePath, rootPath);
  return {
    path: filePath,
    sizeBytes,
    mediaType,
    linkable: !getMediaTypeConfig(mediaType).multiFilePerChild,
    suggestedTitle: guess.title,
    suggestedSeason: guess.seasonNumber,
    suggestedEpisodes: guess.episodeNumbers,
  };
}

const wholeNumber = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

async function trackedAnywhere(filePath: string): Promise<boolean> {
  for (const sql of [
    "SELECT 1 AS ok FROM media_items WHERE path = ? LIMIT 1",
    "SELECT 1 AS ok FROM episodes WHERE file_path = ? LIMIT 1",
    "SELECT 1 AS ok FROM sub_items WHERE file_path = ? LIMIT 1",
    "SELECT 1 AS ok FROM tracks WHERE file_path = ? LIMIT 1",
  ]) {
    if (await db.prepare(sql).get(filePath)) return true;
  }
  return false;
}

/**
 * Links a file that lies in a root folder but belongs to no title to the title a person picked. The file stays where it
 * is, under the name it has; Organize & Rename puts it in the naming template's place later if wanted. An episode or
 * item that already has a file is refused rather than given another one.
 */
export async function linkOrphanedFile(input: {
  path: unknown;
  mediaItemId: unknown;
  seasonNumber?: unknown;
  episodeNumbers?: unknown;
  subItemId?: unknown;
  childTitle?: unknown;
}): Promise<{ path: string; mediaItemId: number; label: string }> {
  if (typeof input.path !== "string" || !path.isAbsolute(input.path)) throw new HttpError(400, "path must be the file's full path");
  if (!wholeNumber(input.mediaItemId, 1, Number.MAX_SAFE_INTEGER)) throw new HttpError(400, "mediaItemId is required");
  const filePath = path.resolve(input.path);
  const itemRow = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(input.mediaItemId);
  if (!itemRow) throw new HttpError(404, "Title not found");
  const item = mediaItemFromRow(itemRow);
  const typeConfig = getMediaTypeConfig(item.type);
  const shape = effectiveShape(item);
  if (shape !== typeConfig.shape) throw new HttpError(409, `"${item.title}" hasn't been converted to the new episode structure yet: run Convert to Episodic for this library first`);
  if (typeConfig.multiFilePerChild) throw new HttpError(400, `${typeConfig.label} files are kept by folder: use Scan & Import on the title instead`);

  const roots = ((await db.prepare("SELECT * FROM root_folders WHERE media_type = ?").all(item.type)) as any[]).map(rootFolderFromRow);
  const notInside = () => new HttpError(400, `The file is not in a root folder of the ${typeConfig.label} library`);
  // Checked on the text of the path first, so nothing outside the root folders is even looked at.
  const root = roots.map((r) => path.resolve(r.path) + path.sep).find((r) => filePath.startsWith(r));
  if (!root || !filePath.startsWith(root)) throw notInside();
  // Then on the real path, so a link inside a root folder never brings in a file from outside it.
  const realFile = await fs.promises.realpath(filePath).catch(() => null);
  if (!realFile || !(await fs.promises.stat(realFile)).isFile()) throw new HttpError(404, "File not found");
  const realRoot = await fs.promises.realpath(root).catch(() => null);
  if (!realRoot || !realFile.startsWith(realRoot + path.sep)) throw notInside();
  if (!typeConfig.extensions.includes(path.extname(filePath).toLowerCase())) throw new HttpError(400, `${typeConfig.label} does not take ${path.extname(filePath) || "such"} files`);
  if (await trackedAnywhere(filePath)) throw new HttpError(409, "The file already belongs to a title");

  const base = path.basename(filePath, path.extname(filePath));
  const parsed = parseReleaseTitle(base, FILE_NAME).quality;
  const quality = parsed === "Unknown" ? null : parsed;
  const history: { episodeId: number | null; subItemId: number | null }[] = [];
  const mediaInfo = async (): Promise<string | null> => {
    const info = isProbeableFile(filePath) ? await probeLibraryFile(filePath) : null;
    return info ? JSON.stringify(info) : null;
  };
  let label = item.title;

  if (shape === "episodic") {
    const { seasonNumber, episodeNumbers } = input;
    if (!wholeNumber(seasonNumber, 0, 9999)) throw new HttpError(400, "seasonNumber is required (0 for specials)");
    if (!Array.isArray(episodeNumbers) || episodeNumbers.length === 0 || episodeNumbers.length > 100 || !episodeNumbers.every((n) => wholeNumber(n, 0, 99999))) {
      throw new HttpError(400, "episodeNumbers must list the episodes the file holds");
    }
    const numbers = [...new Set(episodeNumbers as number[])].sort((a, b) => a - b);
    const existing = (await db
      .prepare(`SELECT id, episode_number, has_file FROM episodes WHERE media_item_id = ? AND season_number = ? AND episode_number IN (${numbers.map(() => "?").join(",")})`)
      .all(item.id, seasonNumber, ...numbers)) as { id: number; episode_number: number; has_file: number }[];
    const code = (n: number) => `S${String(seasonNumber).padStart(2, "0")}E${String(n).padStart(2, "0")}`;
    // Checked for every episode first, so a refused file never leaves some of its episodes linked.
    const taken = existing.filter((e) => e.has_file).map((e) => code(Number(e.episode_number)));
    if (taken.length > 0) throw new HttpError(409, `${taken.join(", ")} of "${item.title}" already has a file`);
    const info = await mediaInfo();
    for (const n of numbers) {
      let id = existing.find((e) => Number(e.episode_number) === n)?.id;
      if (id != null) {
        await db.prepare("UPDATE episodes SET has_file = 1, file_path = ?, quality = ?, media_info = ? WHERE id = ?").run(filePath, quality, info, id);
      } else {
        id = Number(
          (
            await db
              .prepare(
                `INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path, quality, media_info)
                 VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`
              )
              .run(item.id, seasonNumber, n, `Episode ${n}`, filePath, quality, info)
          ).lastInsertRowid
        );
      }
      history.push({ episodeId: Number(id), subItemId: null });
    }
    label = `${item.title} ${numbers.map(code).join(", ")}`;
  } else if (shape === "collection") {
    let child: { id: number; title: string; has_file: number } | undefined;
    if (input.subItemId != null) {
      child = (await db.prepare("SELECT id, title, has_file FROM sub_items WHERE id = ? AND media_item_id = ?").get(Number(input.subItemId), item.id)) as typeof child;
      if (!child) throw new HttpError(404, `That ${(typeConfig.childLabel ?? "item").toLowerCase()} is not one of "${item.title}"`);
      if (child.has_file) throw new HttpError(409, `"${child.title}" already has a file`);
    }
    const childTitle = typeof input.childTitle === "string" ? input.childTitle.trim() : "";
    if (!child && !childTitle) throw new HttpError(400, "subItemId or childTitle is required");
    const info = await mediaInfo();
    if (child) {
      await db.prepare("UPDATE sub_items SET has_file = 1, file_path = ?, quality = ?, media_info = ? WHERE id = ?").run(filePath, quality, info, child.id);
    } else {
      const inserted = await db
        .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path, quality, media_info) VALUES (?, ?, 1, 1, ?, ?, ?)")
        .run(item.id, childTitle, filePath, quality, info);
      child = { id: Number(inserted.lastInsertRowid), title: childTitle, has_file: 1 };
    }
    history.push({ episodeId: null, subItemId: Number(child.id) });
    label = `${item.title}: ${child.title}`;
  } else {
    if (item.hasFile) throw new HttpError(409, `"${item.title}" already has a file`);
    await db.prepare("UPDATE media_items SET path = ?, quality = ?, media_info = ? WHERE id = ?").run(filePath, quality, await mediaInfo(), item.id);
    history.push({ episodeId: null, subItemId: null });
  }
  await db.prepare("UPDATE media_items SET has_file = 1 WHERE id = ?").run(item.id);

  for (const h of history) {
    await db
      .prepare("INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'imported', ?)")
      .run(item.id, JSON.stringify({ fileLabel: path.basename(filePath), destPath: filePath, ...h, quality }));
  }
  return { path: filePath, mediaItemId: item.id, label };
}
