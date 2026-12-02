import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { appSettings, books } from "@/lib/db/schema";
import { isOwnBook } from "@/lib/library/own-book";

export const PHYSICAL_ZONES = ["home", "bag", "work", "lent", "other"] as const;
export type PhysicalZone = (typeof PHYSICAL_ZONES)[number];

export const ZONE_LABELS: Record<PhysicalZone, string> = {
  home: "At Home",
  bag: "In bag",
  work: "At Work",
  lent: "Lent out",
  other: "Other",
};

export const SPINE_COLORS = ["navy", "green", "amber", "burgundy", "slate", "plum"] as const;
export type SpineColor = (typeof SPINE_COLORS)[number];

export const PHYSICAL_SOURCES = [
  "rfid-pad",
  "rfid-home-mat",
  "rfid-work-pad",
  "rfid-wand",
  "iphone-presence",
  "shelf-photo",
  "voice",
  "manual",
] as const;
export type PhysicalEventSource = (typeof PHYSICAL_SOURCES)[number];

export const SOURCE_LABELS: Record<PhysicalEventSource, string> = {
  "rfid-pad": "USB-C RFID pad",
  "rfid-home-mat": "Home bag-drop mat",
  "rfid-work-pad": "Work desk pad",
  "rfid-wand": "Handheld RFID wand",
  "iphone-presence": "iPhone location",
  "shelf-photo": "Shelf photo",
  voice: "Voice note",
  manual: "Manual update",
};

export type PhysicalEvent = {
  at: string;
  zone: PhysicalZone;
  location: string;
  source: PhysicalEventSource;
  note: string;
  rssi?: number;
  station?: string;
};

export type PhysicalCopy = {
  bookId: string;
  epc: string | null;
  zone: PhysicalZone;
  location: string;
  spot: string;
  shelfId: string | null;
  shelfOrder: number | null;
  spineColor: SpineColor | null;
  lentTo: string | null;
  lentAt: string | null;
  lastSeenAt: string;
  lastSeenSource: PhysicalEventSource;
  trail: PhysicalEvent[];
};

export type RfidStation = {
  id: string;
  name: string;
  zone: PhysicalZone;
  lastHeartbeatAt: string;
  detectedEpcs: string[];
};

export type PendingPairScan = {
  epc: string;
  rssi?: number;
  station: string;
  scannedAt: string;
};

export type PhonePresence = {
  at: string;
  zone: "home" | "work" | "away";
};

export type PhysicalStore = {
  version: 1;
  copies: Record<string, PhysicalCopy>;
  stations: Record<string, RfidStation>;
  lastUnpairedScan: PendingPairScan | null;
  phonePresence: PhonePresence | null;
};

export type PhysicalBookSummary = {
  bookId: string;
  epc: string | null;
  zone: PhysicalZone;
  location: string;
  spot: string;
  shelfId: string | null;
  shelfOrder: number | null;
  spineColor: SpineColor | null;
  lentTo: string | null;
  lentAt: string | null;
  lastSeenAt: string;
  lastSeenSource: PhysicalEventSource;
};

export type PhysicalCopyView = PhysicalCopy & {
  title: string;
  author: string;
  coverUrl: string | null;
  hasFile: boolean;
  progress: number;
};

export class PhysicalError extends Error {}

const MAX_TRAIL = 25;
const DEDUPE_MS = 15 * 60 * 1000;
const PAIR_WINDOW_MS = 5 * 60 * 1000;
const PRESENCE_WINDOW_MS = 20 * 60 * 1000;
const BAG_TO_WORK_WINDOW_MS = 3 * 60 * 60 * 1000;

const settingName = (ownerId: string) => `physical-library:${ownerId.toLowerCase()}`;

function emptyStore(): PhysicalStore {
  return {
    version: 1,
    copies: {},
    stations: {},
    lastUnpairedScan: null,
    phonePresence: null,
  };
}

export function isPhysicalZone(value: unknown): value is PhysicalZone {
  return typeof value === "string" && (PHYSICAL_ZONES as readonly string[]).includes(value);
}

export function isPhysicalSource(value: unknown): value is PhysicalEventSource {
  return typeof value === "string" && (PHYSICAL_SOURCES as readonly string[]).includes(value);
}

export function isSpineColor(value: unknown): value is SpineColor {
  return typeof value === "string" && (SPINE_COLORS as readonly string[]).includes(value);
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Normalizes any UHF EPC hex string into uppercase 4-character hyphen groups (e.g. E280-1191-A503-0041). */
export function normalizeEpc(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const hex = raw.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (!hex) return null;
  if (hex.length < 8 || hex.length > 32 || hex.length % 2 !== 0) {
    throw new PhysicalError("RFID tag ID must be 8 to 32 hex characters (for example E280-1191-A503-0041).");
  }
  return hex.match(/.{1,4}/g)!.join("-");
}

export function defaultLocationForZone(zone: PhysicalZone, lentTo?: string | null): string {
  if (zone === "home") return "Home · Shelf";
  if (zone === "bag") return "In bag";
  if (zone === "work") return "Work · Desk";
  if (zone === "lent") return lentTo ? `Lent to ${lentTo}` : "Lent out";
  return "Elsewhere";
}

function shelfKeyFromLocation(zone: PhysicalZone, location: string): string | null {
  if (zone !== "home" && zone !== "work") return null;
  const slug = location
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return slug ? `${zone}:${slug}` : null;
}

function pushTrail(trail: PhysicalEvent[], entry: PhysicalEvent): PhysicalEvent[] {
  const prev = trail[0];
  if (
    prev &&
    prev.zone === entry.zone &&
    prev.location === entry.location &&
    prev.source === entry.source &&
    prev.note === entry.note &&
    Math.abs(Date.parse(entry.at) - Date.parse(prev.at)) < DEDUPE_MS
  ) {
    return [{ ...prev, at: entry.at, rssi: entry.rssi ?? prev.rssi }, ...trail.slice(1)];
  }
  return [entry, ...trail].slice(0, MAX_TRAIL);
}

export async function loadPhysicalStore(db: Db, ownerId: string): Promise<PhysicalStore> {
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.name, settingName(ownerId)));
  const raw = row?.value?.data;
  if (typeof raw !== "string" || !raw) return emptyStore();
  try {
    const parsed = JSON.parse(raw) as Partial<PhysicalStore>;
    return {
      version: 1,
      copies: parsed.copies && typeof parsed.copies === "object" ? parsed.copies : {},
      stations: parsed.stations && typeof parsed.stations === "object" ? parsed.stations : {},
      lastUnpairedScan: parsed.lastUnpairedScan ?? null,
      phonePresence: parsed.phonePresence ?? null,
    };
  } catch {
    return emptyStore();
  }
}

export async function savePhysicalStore(db: Db, ownerId: string, store: PhysicalStore): Promise<void> {
  const stored: Record<string, string> = {
    version: "1",
    data: JSON.stringify(store),
  };
  await db
    .insert(appSettings)
    .values({ name: settingName(ownerId), value: stored, updatedAt: new Date(), updatedBy: ownerId })
    .onConflictDoUpdate({
      target: appSettings.name,
      set: { value: stored, updatedAt: new Date(), updatedBy: ownerId },
    });
}

export function activeUnpairedScan(store: PhysicalStore, now = new Date()): PendingPairScan | null {
  const scan = store.lastUnpairedScan;
  if (!scan) return null;
  const age = now.getTime() - Date.parse(scan.scannedAt);
  if (!Number.isFinite(age) || age > PAIR_WINDOW_MS) return null;
  return scan;
}

export async function listPhysicalCopies(
  db: Db,
  ownerId: string,
  signCover: (key: string | null) => string | null = () => null,
): Promise<{
  copies: PhysicalCopyView[];
  stations: RfidStation[];
  lastUnpairedScan: PendingPairScan | null;
  phonePresence: PhonePresence | null;
}> {
  const store = await loadPhysicalStore(db, ownerId);
  const bookIds = Object.keys(store.copies);
  if (!bookIds.length) {
    return {
      copies: [],
      stations: Object.values(store.stations),
      lastUnpairedScan: activeUnpairedScan(store),
      phonePresence: store.phonePresence,
    };
  }
  const rows = await db
    .select({
      id: books.id,
      title: books.title,
      author: books.author,
      coverKey: books.coverKey,
      fileKey: books.fileKey,
      progress: books.progress,
    })
    .from(books)
    .where(and(eq(books.ownerId, ownerId), isNull(books.deletedAt), isNull(books.editionOf), inArray(books.id, bookIds)));

  const byId = new Map(rows.map((r) => [r.id, r]));
  const copies: PhysicalCopyView[] = [];
  for (const copy of Object.values(store.copies)) {
    const b = byId.get(copy.bookId);
    if (!b) continue;
    copies.push({
      ...copy,
      title: b.title,
      author: b.author,
      coverUrl: signCover(b.coverKey),
      hasFile: Boolean(b.fileKey),
      progress: b.progress,
    });
  }
  copies.sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || a.title.localeCompare(b.title));
  return {
    copies,
    stations: Object.values(store.stations).sort((a, b) => Date.parse(b.lastHeartbeatAt) - Date.parse(a.lastHeartbeatAt)),
    lastUnpairedScan: activeUnpairedScan(store),
    phonePresence: store.phonePresence,
  };
}

export async function physicalMapForOwner(db: Db, ownerId: string): Promise<Map<string, PhysicalBookSummary>> {
  const store = await loadPhysicalStore(db, ownerId);
  const map = new Map<string, PhysicalBookSummary>();
  for (const c of Object.values(store.copies)) {
    map.set(c.bookId, {
      bookId: c.bookId,
      epc: c.epc,
      zone: c.zone,
      location: c.location,
      spot: c.spot,
      shelfId: c.shelfId,
      shelfOrder: c.shelfOrder,
      spineColor: c.spineColor,
      lentTo: c.lentTo,
      lentAt: c.lentAt,
      lastSeenAt: c.lastSeenAt,
      lastSeenSource: c.lastSeenSource,
    });
  }
  return map;
}

export type UpsertPhysicalInput = {
  bookId?: string;
  createBook?: { title: string; author?: string; isbn?: string };
  epc?: string | null;
  forceReassign?: boolean;
  zone?: PhysicalZone;
  location?: string;
  spot?: string;
  shelfId?: string | null;
  shelfOrder?: number | null;
  spineColor?: SpineColor | null;
  lentTo?: string | null;
  source?: PhysicalEventSource;
  note?: string;
};

export async function upsertPhysicalCopy(
  db: Db,
  ownerId: string,
  input: UpsertPhysicalInput,
  now = new Date(),
): Promise<PhysicalCopy> {
  const store = await loadPhysicalStore(db, ownerId);
  let bookId = input.bookId?.trim() ?? "";

  if (!bookId && input.createBook) {
    const title = cleanText(input.createBook.title, 200);
    if (!title) throw new PhysicalError("Give the book a title.");
    const author = cleanText(input.createBook.author ?? "", 160);
    const isbn = cleanText(input.createBook.isbn ?? "", 32) || null;
    const [created] = await db
      .insert(books)
      .values({
        ownerId,
        title,
        author,
        isbn,
        kind: "book",
        onShelf: false,
      })
      .returning({ id: books.id });
    bookId = created.id;
  } else {
    if (!bookId) throw new PhysicalError("Choose a book or enter a new title.");
    const [existingBook] = await db.select({ id: books.id }).from(books).where(isOwnBook(bookId, ownerId));
    if (!existingBook) throw new PhysicalError("Book not found.");
  }

  const prev = store.copies[bookId];
  const zone: PhysicalZone = input.zone && isPhysicalZone(input.zone) ? input.zone : (prev?.zone ?? "home");
  const lentTo =
    zone === "lent"
      ? cleanText(input.lentTo !== undefined ? input.lentTo : (prev?.lentTo ?? ""), 80) || null
      : null;
  const locationInput = input.location !== undefined ? cleanText(input.location, 100) : undefined;
  const location =
    locationInput ||
    (input.zone && input.zone !== prev?.zone ? defaultLocationForZone(zone, lentTo) : prev?.location) ||
    defaultLocationForZone(zone, lentTo);
  const spot = input.spot !== undefined ? cleanText(input.spot, 80) : (prev?.spot ?? "");
  const spineColor =
    input.spineColor !== undefined
      ? isSpineColor(input.spineColor)
        ? input.spineColor
        : null
      : (prev?.spineColor ?? null);

  let epc: string | null = prev?.epc ?? null;
  if (input.epc !== undefined) {
    epc = input.epc === null || input.epc === "" ? null : normalizeEpc(input.epc);
  }
  if (epc) {
    for (const other of Object.values(store.copies)) {
      if (other.bookId !== bookId && other.epc === epc) {
        if (!input.forceReassign) {
          throw new PhysicalError("That RFID tag is already paired with another book.");
        }
        other.epc = null;
      }
    }
  }

  const shelfId =
    input.shelfId !== undefined
      ? cleanText(input.shelfId ?? "", 80) || null
      : (shelfKeyFromLocation(zone, location) ?? null);
  const shelfOrder =
    typeof input.shelfOrder === "number" && Number.isFinite(input.shelfOrder)
      ? Math.max(1, Math.min(500, Math.round(input.shelfOrder)))
      : (prev?.shelfOrder ?? null);

  const iso = now.toISOString();
  const source: PhysicalEventSource = input.source && isPhysicalSource(input.source) ? input.source : "manual";
  const note =
    cleanText(input.note ?? "", 160) ||
    (epc && epc !== prev?.epc
      ? `Paired RFID sticker ${epc}`
      : zone === "lent" && lentTo
        ? `Lent to ${lentTo}`
        : `Updated to ${location}`);

  const next: PhysicalCopy = {
    bookId,
    epc,
    zone,
    location,
    spot,
    shelfId,
    shelfOrder,
    spineColor,
    lentTo,
    lentAt: zone === "lent" ? (prev?.zone === "lent" && prev.lentAt ? prev.lentAt : iso) : null,
    lastSeenAt: iso,
    lastSeenSource: source,
    trail: pushTrail(prev?.trail ?? [], {
      at: iso,
      zone,
      location,
      source,
      note,
    }),
  };

  store.copies[bookId] = next;
  if (epc && store.lastUnpairedScan?.epc === epc) {
    store.lastUnpairedScan = null;
  }
  await savePhysicalStore(db, ownerId, store);
  return next;
}

export async function removePhysicalCopy(db: Db, ownerId: string, bookId: string): Promise<boolean> {
  const store = await loadPhysicalStore(db, ownerId);
  if (!store.copies[bookId]) return false;
  delete store.copies[bookId];
  await savePhysicalStore(db, ownerId, store);
  return true;
}

export type RfidIngestPayload =
  | {
      kind: "seen" | "heartbeat";
      stationId: string;
      stationName?: string;
      zone?: PhysicalZone;
      location?: string;
      source?: PhysicalEventSource;
      tags: { epc: string; rssi?: number }[];
    }
  | {
      kind: "departed";
      stationId: string;
      epcs: string[];
      phoneZone?: "home" | "work" | "away";
    }
  | {
      kind: "presence";
      zone: "home" | "work" | "away";
    }
  | {
      kind: "sweep";
      location: string;
      zone?: PhysicalZone;
      shelfId?: string;
      stationId?: string;
      epcs: string[];
    };

export type RfidIngestResult = {
  matched: string[];
  unpaired: string[];
  updated: number;
  missingFromShelf: string[];
};

function findCopyByEpc(store: PhysicalStore, epc: string): PhysicalCopy | null {
  for (const copy of Object.values(store.copies)) {
    if (copy.epc === epc) return copy;
  }
  return null;
}

export async function ingestRfidEvent(
  db: Db,
  ownerId: string,
  payload: RfidIngestPayload,
  now = new Date(),
): Promise<RfidIngestResult> {
  const store = await loadPhysicalStore(db, ownerId);
  const iso = now.toISOString();
  const matched: string[] = [];
  const unpaired: string[] = [];
  const missingFromShelf: string[] = [];
  let updated = 0;

  if (payload.kind === "seen" || payload.kind === "heartbeat") {
    const stationId = cleanText(payload.stationId, 60) || "rfid-pad";
    const zone: PhysicalZone = payload.zone && isPhysicalZone(payload.zone) ? payload.zone : "home";
    const stationName = cleanText(payload.stationName ?? "", 80) || stationId;
    const location = cleanText(payload.location ?? "", 100) || defaultLocationForZone(zone);
    const source: PhysicalEventSource =
      payload.source && isPhysicalSource(payload.source)
        ? payload.source
        : zone === "bag"
          ? "rfid-home-mat"
          : zone === "work"
            ? "rfid-work-pad"
            : "rfid-pad";

    const seenEpcs: string[] = [];
    let bestUnpaired: { epc: string; rssi?: number } | null = null;

    for (const rawTag of payload.tags ?? []) {
      const epc = normalizeEpc(rawTag.epc);
      if (!epc) continue;
      if (!seenEpcs.includes(epc)) seenEpcs.push(epc);
      const copy = findCopyByEpc(store, epc);
      if (copy) {
        matched.push(copy.bookId);
        copy.zone = zone;
        copy.location = location;
        copy.shelfId = shelfKeyFromLocation(zone, location);
        copy.lentTo = null;
        copy.lentAt = null;
        copy.lastSeenAt = iso;
        copy.lastSeenSource = source;
        copy.trail = pushTrail(copy.trail, {
          at: iso,
          zone,
          location,
          source,
          note: `Detected by ${stationName}`,
          rssi: typeof rawTag.rssi === "number" ? rawTag.rssi : undefined,
          station: stationId,
        });
        updated++;
      } else {
        if (!unpaired.includes(epc)) unpaired.push(epc);
        if (!bestUnpaired || (rawTag.rssi ?? -999) > (bestUnpaired.rssi ?? -999)) {
          bestUnpaired = { epc, rssi: typeof rawTag.rssi === "number" ? rawTag.rssi : undefined };
        }
      }
    }

    store.stations[stationId] = {
      id: stationId,
      name: stationName,
      zone,
      lastHeartbeatAt: iso,
      detectedEpcs: seenEpcs,
    };

    if (bestUnpaired) {
      store.lastUnpairedScan = {
        epc: bestUnpaired.epc,
        rssi: bestUnpaired.rssi,
        station: stationName,
        scannedAt: iso,
      };
    }
  } else if (payload.kind === "departed") {
    const stationId = cleanText(payload.stationId, 60);
    const station = store.stations[stationId];
    const departedEpcs = (payload.epcs ?? []).map((e) => normalizeEpc(e)).filter((e): e is string => Boolean(e));
    if (station) {
      station.detectedEpcs = station.detectedEpcs.filter((e) => !departedEpcs.includes(e));
      station.lastHeartbeatAt = iso;
    }
    const recentPhone =
      payload.phoneZone ??
      (store.phonePresence && now.getTime() - Date.parse(store.phonePresence.at) <= PRESENCE_WINDOW_MS
        ? store.phonePresence.zone
        : null);

    for (const epc of departedEpcs) {
      const copy = findCopyByEpc(store, epc);
      if (!copy) {
        unpaired.push(epc);
        continue;
      }
      matched.push(copy.bookId);
      const nextZone: PhysicalZone =
        recentPhone === "work" ? "work" : recentPhone === "away" || station?.zone === "bag" ? "bag" : "home";
      const nextLoc =
        nextZone === "work"
          ? "Work · Office desk"
          : nextZone === "bag"
            ? "In bag · left Home"
            : "Home · Moved off mat";
      copy.zone = nextZone;
      copy.location = nextLoc;
      copy.shelfId = shelfKeyFromLocation(nextZone, nextLoc);
      copy.lastSeenAt = iso;
      copy.lastSeenSource = recentPhone ? "iphone-presence" : "rfid-home-mat";
      copy.trail = pushTrail(copy.trail, {
        at: iso,
        zone: nextZone,
        location: nextLoc,
        source: copy.lastSeenSource,
        note: recentPhone
          ? `Left ${station?.name ?? stationId} as iPhone switched to ${recentPhone}`
          : `Left ${station?.name ?? stationId}`,
        station: stationId,
      });
      updated++;
    }
  } else if (payload.kind === "presence") {
    const prev = store.phonePresence;
    store.phonePresence = { at: iso, zone: payload.zone };

    if (payload.zone === "away" && prev?.zone !== "away") {
      // Any book seen on a Home bag-drop mat within the last 20 min is now traveling in your bag.
      for (const copy of Object.values(store.copies)) {
        const age = now.getTime() - Date.parse(copy.lastSeenAt);
        if (copy.zone === "bag" || (copy.lastSeenSource === "rfid-home-mat" && age <= PRESENCE_WINDOW_MS)) {
          copy.zone = "bag";
          copy.location = "In bag · left Home";
          copy.lastSeenAt = iso;
          copy.lastSeenSource = "iphone-presence";
          copy.trail = pushTrail(copy.trail, {
            at: iso,
            zone: "bag",
            location: copy.location,
            source: "iphone-presence",
            note: "iPhone left Home Wi-Fi with bag",
          });
          matched.push(copy.bookId);
          updated++;
        }
      }
    } else if (payload.zone === "work") {
      // Any book currently in transit in your bag arrives at Work.
      for (const copy of Object.values(store.copies)) {
        const age = now.getTime() - Date.parse(copy.lastSeenAt);
        if (copy.zone === "bag" && age <= BAG_TO_WORK_WINDOW_MS) {
          copy.zone = "work";
          copy.location = "Work · In bag / desk";
          copy.shelfId = shelfKeyFromLocation("work", copy.location);
          copy.lastSeenAt = iso;
          copy.lastSeenSource = "iphone-presence";
          copy.trail = pushTrail(copy.trail, {
            at: iso,
            zone: "work",
            location: copy.location,
            source: "iphone-presence",
            note: "iPhone arrived at Work",
          });
          matched.push(copy.bookId);
          updated++;
        }
      }
    }
  } else if (payload.kind === "sweep") {
    const zone: PhysicalZone = payload.zone && isPhysicalZone(payload.zone) ? payload.zone : "home";
    const location = cleanText(payload.location, 100) || defaultLocationForZone(zone);
    const shelfId = cleanText(payload.shelfId ?? "", 80) || shelfKeyFromLocation(zone, location);
    const sweptEpcs = (payload.epcs ?? []).map((e) => normalizeEpc(e)).filter((e): e is string => Boolean(e));
    const sweptSet = new Set(sweptEpcs);

    // Flag books previously on this exact shelf that disappeared during the sweep.
    if (shelfId) {
      for (const copy of Object.values(store.copies)) {
        if (copy.shelfId === shelfId && copy.epc && !sweptSet.has(copy.epc)) {
          missingFromShelf.push(copy.bookId);
          copy.spot = "Not seen in latest shelf sweep";
          copy.trail = pushTrail(copy.trail, {
            at: iso,
            zone: copy.zone,
            location: copy.location,
            source: "rfid-wand",
            note: `Missing from ${location} sweep`,
            station: payload.stationId,
          });
          updated++;
        }
      }
    }

    let order = 1;
    for (const epc of sweptEpcs) {
      const copy = findCopyByEpc(store, epc);
      if (!copy) {
        if (!unpaired.includes(epc)) unpaired.push(epc);
        continue;
      }
      matched.push(copy.bookId);
      copy.zone = zone;
      copy.location = location;
      copy.shelfId = shelfId;
      copy.shelfOrder = order++;
      copy.spot = `Shelf position ${copy.shelfOrder}`;
      copy.lentTo = null;
      copy.lentAt = null;
      copy.lastSeenAt = iso;
      copy.lastSeenSource = "rfid-wand";
      copy.trail = pushTrail(copy.trail, {
        at: iso,
        zone,
        location,
        source: "rfid-wand",
        note: `Confirmed on ${location} by wand sweep`,
        station: payload.stationId,
      });
      updated++;
    }
  }

  await savePhysicalStore(db, ownerId, store);
  return { matched, unpaired, updated, missingFromShelf };
}
