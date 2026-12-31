import { useEffect, useState, type FormEvent } from "react";
import Modal from "./Modal.js";
import { api } from "../api/client.js";
import { useMediaTypes } from "../hooks/useMediaTypes.js";
import { notify } from "../utils/notify.js";
import type { MediaItem } from "../types.js";

interface Child {
  id: number;
  title: string;
  hasFile: 0 | 1;
}

/** One file of the orphaned-file scan, with what its name and folders suggest it is. */
export interface OrphanedFile {
  path: string;
  sizeBytes: number;
  mediaType: string;
  linkable: boolean;
  suggestedTitle: string;
  suggestedSeason: number | null;
  suggestedEpisodes: number[];
}

/** "1", "1-2", "1, 3" as episode numbers; null when it is not such a list. */
function parseEpisodes(text: string): number[] | null {
  const numbers = new Set<number>();
  for (const part of text.split(/[,&+\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
    if (!m) return null;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    if (to < from || to - from >= 100) return null;
    for (let n = from; n <= to; n++) numbers.add(n);
  }
  return numbers.size > 0 && numbers.size <= 100 ? [...numbers] : null;
}

/** Links a file that is in a root folder but belongs to no title to one the admin picks. The file is not moved. */
export default function OrphanLinkModal({ file, onClose, onLinked }: { file: OrphanedFile; onClose: () => void; onLinked: (path: string) => void }) {
  const mediaType = useMediaTypes().find((t) => t.key === file.mediaType);
  const childLabel = mediaType?.childLabel ?? "Item";
  const [query, setQuery] = useState(file.suggestedTitle);
  const [titles, setTitles] = useState<MediaItem[] | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [season, setSeason] = useState(file.suggestedSeason === null ? "1" : String(file.suggestedSeason));
  const [episodes, setEpisodes] = useState(file.suggestedEpisodes.join(", "));
  const [children, setChildren] = useState<Child[]>([]);
  const [childId, setChildId] = useState<number | null>(null);
  const [childTitle, setChildTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Only the answer to the latest text counts: a slower, earlier one must not replace it.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      api
        .get<{ items: MediaItem[] }>(`/media?type=${encodeURIComponent(file.mediaType)}&q=${encodeURIComponent(query.trim())}&sort=title&limit=50`)
        .then(({ items }) => {
          if (!current) return;
          setTitles(items);
          setPicked((prev) => (items.some((i) => i.id === prev) ? prev : items.length === 1 ? items[0].id : null));
        })
        .catch((e) => current && setError((e as Error).message));
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, file.mediaType]);

  useEffect(() => {
    setChildren([]);
    setChildId(null);
    if (mediaType?.shape !== "collection" || picked === null) return;
    let current = true;
    api
      .get<{ children?: Child[] }>(`/media/${picked}`)
      .then((item) => current && setChildren((item.children ?? []).filter((c) => !c.hasFile)))
      .catch((e) => current && setError((e as Error).message));
    return () => {
      current = false;
    };
  }, [picked, mediaType?.shape]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (picked === null) return;
    setError(null);
    const body: Record<string, unknown> = { path: file.path, mediaItemId: picked };
    if (mediaType?.shape === "episodic") {
      const numbers = parseEpisodes(episodes);
      if (!numbers || !/^\d{1,4}$/.test(season.trim())) {
        setError("Enter the season and the episodes, for example season 1 and episodes 1-2.");
        return;
      }
      body.seasonNumber = Number(season);
      body.episodeNumbers = numbers;
    } else if (mediaType?.shape === "collection") {
      if (childId !== null) body.subItemId = childId;
      else if (childTitle.trim()) body.childTitle = childTitle.trim();
      else {
        setError(`Choose the ${childLabel.toLowerCase()} this file is, or type the name of a new one.`);
        return;
      }
    }
    setSaving(true);
    try {
      const linked = await api.post<{ label: string }>("/system/orphaned-import", body);
      notify.success(`Linked to ${linked.label}.`);
      onLinked(file.path);
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <Modal title="Link file to a title" onClose={onClose} maxWidth={560}>
      <form className="form-panel" onSubmit={submit} style={{ padding: 0 }}>
        <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0, overflowWrap: "anywhere" }}>{file.path}</p>
        <label htmlFor="orphan-link-search">Find the title{mediaType ? ` in ${mediaType.label}` : ""}</label>
        <input id="orphan-link-search" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label htmlFor="orphan-link-title">Title</label>
        <select id="orphan-link-title" value={picked ?? ""} onChange={(e) => setPicked(e.target.value ? Number(e.target.value) : null)} required>
          <option value="">{titles === null ? "Searching..." : titles.length === 0 ? "No title found: add it to the library first" : "Choose a title..."}</option>
          {(titles ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
              {t.year ? ` (${t.year})` : ""}
            </option>
          ))}
        </select>
        {mediaType?.shape === "episodic" && (
          <>
            <label htmlFor="orphan-link-season">Season (0 for specials)</label>
            <input id="orphan-link-season" value={season} onChange={(e) => setSeason(e.target.value)} inputMode="numeric" required />
            <label htmlFor="orphan-link-episodes">Episodes in this file</label>
            <input id="orphan-link-episodes" value={episodes} onChange={(e) => setEpisodes(e.target.value)} placeholder="1 or 1-2 or 1, 3" required />
          </>
        )}
        {mediaType?.shape === "collection" && picked !== null && (
          <>
            <label htmlFor="orphan-link-child">{childLabel}</label>
            <select id="orphan-link-child" value={childId ?? ""} onChange={(e) => setChildId(e.target.value ? Number(e.target.value) : null)}>
              <option value="">New, with the name below</option>
              {children.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            {childId === null && (
              <>
                <label htmlFor="orphan-link-new">Name of the new {childLabel.toLowerCase()}</label>
                <input id="orphan-link-new" value={childTitle} onChange={(e) => setChildTitle(e.target.value)} />
              </>
            )}
          </>
        )}
        {error && (
          <p role="alert" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        )}
        <button type="submit" disabled={saving || picked === null}>
          {saving ? "Linking..." : "Link file"}
        </button>
      </form>
    </Modal>
  );
}
