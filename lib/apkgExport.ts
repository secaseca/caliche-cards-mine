"use client";

import { getApkgFile, saveApkgFile } from "./apkgStorage";
import { getStudyDb } from "./studyDb";
import type { CardStateEntity, ReviewLogEntity, StudyState } from "./studyTypes";

type SqlValue = string | number | null | Uint8Array;
type SqlResult = { columns: string[]; values: unknown[][] };
type SqlDatabase = {
  exec(sql: string): SqlResult[];
  run(sql: string, params?: SqlValue[]): void;
  export(): Uint8Array;
  close(): void;
};
type SqlJsModule = {
  Database: new (data?: Uint8Array) => SqlDatabase;
};

const DAY_SECONDS = 24 * 60 * 60;
let sqlJsPromise: Promise<SqlJsModule> | null = null;

async function getSqlJs(): Promise<SqlJsModule> {
  if (!sqlJsPromise) {
    sqlJsPromise = (async () => {
      const initSqlJs = (await import("sql.js")).default as unknown as (config: {
        locateFile: (file: string) => string;
        wasmBinary?: Uint8Array;
      }) => Promise<SqlJsModule>;

      let wasmBinary: Uint8Array | undefined;
      try {
        const response = await fetch("/sql-wasm.wasm");
        if (response.ok) wasmBinary = new Uint8Array(await response.arrayBuffer());
      } catch {
        // initSqlJs can still use locateFile as a fallback.
      }

      return initSqlJs({
        locateFile: (file) => `/${file}`,
        wasmBinary,
      });
    })();
  }
  return sqlJsPromise;
}

function isSqliteFile(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  return new TextDecoder().decode(bytes.slice(0, 16)) === "SQLite format 3\u0000";
}

async function decompressCollection(bytes: Uint8Array): Promise<Uint8Array> {
  const isZstd =
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd;
  if (!isZstd) return bytes;

  const mod = (await import("fzstd")) as unknown as {
    decompress?: (data: Uint8Array) => Uint8Array;
    default?: { decompress?: (data: Uint8Array) => Uint8Array };
  };
  const decompress = mod.decompress ?? mod.default?.decompress;
  if (typeof decompress !== "function") {
    throw new Error("This .apkg uses Zstandard compression, which could not be loaded.");
  }
  return decompress(bytes);
}

function getTableColumns(db: SqlDatabase, table: string): Set<string> {
  const result = db.exec(`PRAGMA table_info(${table})`);
  const values = result[0]?.values ?? [];
  return new Set(values.map((row) => String(row[1] ?? "")).filter(Boolean));
}

function firstCell(db: SqlDatabase, sql: string): unknown {
  return db.exec(sql)[0]?.values[0]?.[0];
}

function safeBaseFilename(filename: string): string {
  const base = filename.replace(/\.apkg$/i, "").replace(/[\r\n]/g, "").trim();
  return (base || "deck") + "-with-progress.apkg";
}

function getCollectionPath(zip: { files: Record<string, { dir?: boolean }> }): string {
  const paths = Object.keys(zip.files).filter((path) => !zip.files[path]?.dir);
  const candidates = paths.filter((path) => /(^|\/)collection\.(anki2|anki21|anki21b)$/i.test(path));
  const selected =
    candidates.find((path) => /collection\.anki21b$/i.test(path)) ??
    candidates.find((path) => /collection\.anki21$/i.test(path)) ??
    candidates.find((path) => /collection\.anki2$/i.test(path));
  if (!selected) {
    throw new Error("The cached file does not contain a supported Anki collection database.");
  }
  return selected;
}

function mapStudyState(state: StudyState): { type: number; queue: number } {
  switch (state) {
    case "new": return { type: 0, queue: 0 };
    case "learn": return { type: 1, queue: 1 };
    case "review": return { type: 2, queue: 2 };
    case "relearn": return { type: 3, queue: 3 };
  }
}

function toAnkiReviewInterval(log: ReviewLogEntity): number {
  if (log.nextState === "review") return Math.max(1, Math.round(log.nextIntervalDays));
  if (log.nextState === "learn" || log.nextState === "relearn") {
    return -Math.max(1, Math.round((log.nextDue - log.ts) / 1000));
  }
  return 0;
}

function toAnkiLastInterval(log: ReviewLogEntity): number {
  if (log.prevState === "review") return Math.max(0, Math.round(log.prevIntervalDays));
  if (log.prevState === "learn" || log.prevState === "relearn") {
    return -Math.max(1, Math.round((log.ts - log.prevDue) / 1000));
  }
  return 0;
}

function insertReviewHistory(
  db: SqlDatabase,
  reviewLogs: ReviewLogEntity[],
  stateByCardId: Map<number, CardStateEntity>
): number {
  const columns = getTableColumns(db, "revlog");
  const required = ["id", "cid", "usn", "ease", "ivl", "lastIvl", "factor", "time", "type"];
  if (!required.every((column) => columns.has(column))) return 0;

  const existing = db.exec("SELECT id FROM revlog")[0]?.values ?? [];
  const usedIds = new Set<number>(existing.map((row) => Number(row[0])).filter(Number.isFinite));
  const insertSql = [
    "INSERT INTO revlog",
    "(id, cid, usn, ease, ivl, lastIvl, factor, time, type)",
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ].join(" ");

  let inserted = 0;
  for (const log of reviewLogs) {
    if (!Number.isFinite(log.ts) || log.ts <= 0) continue;
    let id = Math.floor(log.ts);
    while (usedIds.has(id)) id += 1;
    usedIds.add(id);

    const state = stateByCardId.get(log.cardId);
    const factor = Math.max(1000, Math.round((state?.ease ?? 2) * 1000));
    const reviewType = log.prevState === "review" ? 1 : log.prevState === "relearn" ? 2 : 0;
    const ease = log.result === "pass" ? 3 : 1;
    const elapsed = Math.max(0, Math.min(600_000, Math.round(log.timeTakenMs ?? 0)));

    db.run(insertSql, [
      id,
      log.cardId,
      -1,
      ease,
      toAnkiReviewInterval(log),
      toAnkiLastInterval(log),
      factor,
      elapsed,
      reviewType,
    ]);
    inserted += 1;
  }
  return inserted;
}

export async function exportApkgWithProgress(
  libraryId: string
): Promise<{ blob: Blob; filename: string; cardCount: number; reviewCount: number }> {
  const cached = await getApkgFile(libraryId);
  let sourceBlob: Blob;
  let sourceFilename: string;

  if (cached) {
    sourceBlob = cached.blob;
    sourceFilename = cached.filename || "deck.apkg";
  } else {
    // Older versions of the app stored the original package in the cloud APKG bucket.
    // Current sync stores extracted deck data instead, so this fallback is best-effort.
    const response = await fetch(`/api/sync/download?libraryId=${encodeURIComponent(libraryId)}`, {
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(
        "The original .apkg is not cached on this device or available in the cloud. Re-import the original .apkg here to enable export; re-importing preserves existing progress."
      );
    }
    sourceBlob = await response.blob();
    const disposition = response.headers.get("content-disposition") ?? "";
    const match = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition);
    sourceFilename = match?.[1]?.replace(/"/g, "").trim() || "deck.apkg";
    try {
      const file = new File([sourceBlob], sourceFilename, { type: "application/octet-stream" });
      await saveApkgFile({ libraryId, file });
    } catch {
      // Caching is optional; the generated export can proceed without it.
    }
  }

  const studyDb = getStudyDb();
  const [states, logs] = await Promise.all([
    studyDb.cardStates.where("libraryId").equals(libraryId).toArray(),
    studyDb.reviewLogs.where("libraryId").equals(libraryId).toArray(),
  ]);
  if (states.length === 0) {
    throw new Error("No saved card progress was found for this deck. Nothing was changed.");
  }

  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(await sourceBlob.arrayBuffer());
  const originalCollectionPath = getCollectionPath(zip);
  const collectionEntry = zip.file(originalCollectionPath);
  if (!collectionEntry) {
    throw new Error("The original .apkg collection database could not be read.");
  }

  const rawCollection = await collectionEntry.async("uint8array");
  const sqliteBytes = await decompressCollection(rawCollection);
  if (!isSqliteFile(sqliteBytes)) {
    throw new Error("The Anki collection database could not be decoded. The original file was left untouched.");
  }

  const SQL = await getSqlJs();
  const sqlDb = new SQL.Database(sqliteBytes);
  let reviewCount = 0;
  try {
    const cardColumns = getTableColumns(sqlDb, "cards");
    const requiredCardColumns = ["id", "type", "queue", "due", "ivl", "factor", "reps", "lapses", "mod", "usn"];
    if (!requiredCardColumns.every((column) => cardColumns.has(column))) {
      throw new Error("This Anki collection has an unsupported cards table layout.");
    }
    const collectionCreatedSeconds = Number(firstCell(sqlDb, "SELECT crt FROM col LIMIT 1"));
    if (!Number.isFinite(collectionCreatedSeconds) || collectionCreatedSeconds <= 0) {
      throw new Error("The Anki collection is missing its creation timestamp.");
    }

    const sourceCardDueById = new Map<number, number>();
    for (const row of sqlDb.exec("SELECT id, due FROM cards")[0]?.values ?? []) {
      const cardId = Number(row[0]);
      const cardDue = Number(row[1]);
      if (Number.isFinite(cardId) && Number.isFinite(cardDue)) {
        sourceCardDueById.set(cardId, cardDue);
      }
    }
    const missingIds = states.filter((state) => !sourceCardDueById.has(state.cardId));
    if (missingIds.length > 0) {
      throw new Error(
        `Progress export stopped: ${missingIds.length} saved cards were not found in the original .apkg. Re-import the matching original package; existing progress has not been changed.`
      );
    }

    const stateByCardId = new Map(states.map((state) => [state.cardId, state]));
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    const updateColumns = [
      "type = ?",
      "queue = ?",
      "due = ?",
      "ivl = ?",
      "factor = ?",
      "reps = ?",
      "lapses = ?",
      "mod = ?",
      "usn = ?",
      ...(cardColumns.has("left") ? ["left = ?"] : []),
    ];
    const updateSql = `UPDATE cards SET ${updateColumns.join(", ")} WHERE id = ?`;

    for (const state of states) {
      const mapped = mapStudyState(state.state);
      const queue = state.suspended
        ? -1
        : state.buriedUntil != null && state.buriedUntil > now
          ? -2
          : mapped.queue;
      let due = 0;
      if (state.state === "new") {
        // New-card due values are positions within the new-card queue.
        due = sourceCardDueById.get(state.cardId) ?? 0;
      } else if (state.state === "learn" || state.state === "relearn") {
        due = Math.max(0, Math.ceil(state.due / 1000));
      } else {
        const dueDay = Math.floor(state.due / 1000 / DAY_SECONDS);
        const creationDay = Math.floor(collectionCreatedSeconds / DAY_SECONDS);
        due = dueDay - creationDay;
      }

      const values: SqlValue[] = [
        mapped.type,
        queue,
        due,
        Math.max(0, Math.round(state.intervalDays)),
        Math.max(1000, Math.round(state.ease * 1000)),
        Math.max(0, Math.floor(state.reps)),
        Math.max(0, Math.floor(state.lapses)),
        nowSeconds,
        -1,
      ];
      if (cardColumns.has("left")) {
        const defaultStepsRemaining = state.state === "learn" ? 2 : state.state === "relearn" ? 1 : 0;
        values.push(state.state === "learn" || state.state === "relearn"
          ? Math.max(1, defaultStepsRemaining + 1 - Math.max(0, state.stepIndex))
          : 0);
      }
      values.push(state.cardId);
      sqlDb.run(updateSql, values);
    }

    reviewCount = insertReviewHistory(sqlDb, logs, stateByCardId);
    if (getTableColumns(sqlDb, "col").has("mod")) {
      sqlDb.run("UPDATE col SET mod = ? ", [nowSeconds]);
    }
    if (getTableColumns(sqlDb, "col").has("usn")) {
      sqlDb.run("UPDATE col SET usn = -1");
    }

    const exportedCollection = sqlDb.export();
    const directory = originalCollectionPath.includes("/")
      ? originalCollectionPath.slice(0, originalCollectionPath.lastIndexOf("/") + 1)
      : "";
    const targetCollectionPath = /\.anki21b$/i.test(originalCollectionPath)
      ? `${directory}collection.anki2`
      : originalCollectionPath;

    // Work on a fresh ZIP object; the cached source .apkg remains unchanged.
    if (targetCollectionPath !== originalCollectionPath) {
      zip.remove(originalCollectionPath);
      for (const path of Object.keys(zip.files)) {
        if (path !== targetCollectionPath && /collection\.(anki2|anki21|anki21b)$/i.test(path)) zip.remove(path);
      }
    }
    zip.file(targetCollectionPath, exportedCollection, { binary: true });
    const blob = await zip.generateAsync({
      type: "blob",
      mimeType: "application/apkg",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
    return {
      blob,
      filename: safeBaseFilename(sourceFilename),
      cardCount: states.length,
      reviewCount,
    };
  } finally {
    sqlDb.close();
  }
}
