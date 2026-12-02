"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  PHYSICAL_ZONES,
  SOURCE_LABELS,
  SPINE_COLORS,
  ZONE_LABELS,
  type PendingPairScan,
  type PhysicalCopyView,
  type PhysicalZone,
  type RfidStation,
  type SpineColor,
} from "@/lib/library/physical";
import styles from "./PhysicalDrawer.module.css";

export type PhysicalCatalogPayload = {
  copies: PhysicalCopyView[];
  stations: RfidStation[];
  lastUnpairedScan: PendingPairScan | null;
};

type BookChoice = { id: string; title: string; author: string };

type Props = {
  open: boolean;
  /** Book ID to inspect/edit, or null when opening in "Track a physical book" add mode. */
  bookId: string | null;
  /** Optional book title/author hint when tracking an existing book that has no physical copy yet. */
  bookHint?: { id: string; title: string; author: string } | null;
  /** Existing library books offered in the "Track a physical book" picker. */
  libraryChoices?: BookChoice[];
  initialData?: PhysicalCatalogPayload | null;
  onClose: () => void;
  onSelectBook?: (bookId: string) => void;
  onChange?: (data: PhysicalCatalogPayload) => void;
};

function formatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(ts);
  } catch {
    return iso.slice(0, 16);
  }
}

export function PhysicalDrawer(props: Props) {
  if (!props.open) return null;
  const resetKey = `${props.bookId ?? props.bookHint?.id ?? "new"}`;
  return <PhysicalDrawerInner key={resetKey} {...props} />;
}

function PhysicalDrawerInner({
  open,
  bookId,
  bookHint = null,
  libraryChoices = [],
  initialData = null,
  onClose,
  onSelectBook,
  onChange,
}: Props) {
  const [data, setData] = useState<PhysicalCatalogPayload>(
    initialData ?? { copies: [], stations: [], lastUnpairedScan: null },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeCopy = bookId ? data.copies.find((c) => c.bookId === bookId) ?? null : null;

  // Form state initialized cleanly per key (zero setState-in-effect).
  const [selectedBookId, setSelectedBookId] = useState<string>(activeCopy?.bookId ?? bookId ?? bookHint?.id ?? "");
  const [newTitle, setNewTitle] = useState("");
  const [newAuthor, setNewAuthor] = useState("");
  const [zone, setZone] = useState<PhysicalZone>(activeCopy?.zone ?? "home");
  const [location, setLocation] = useState(activeCopy?.location ?? "Home · Study shelf 1");
  const [spot, setSpot] = useState(activeCopy?.spot ?? "");
  const [lentTo, setLentTo] = useState(activeCopy?.lentTo ?? "");
  const [epcInput, setEpcInput] = useState(activeCopy?.epc ?? "");
  const [spineColor, setSpineColor] = useState<SpineColor>(activeCopy?.spineColor ?? "navy");

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/physical", { cache: "no-store" });
      if (!res.ok) return;
      const next = (await res.json()) as PhysicalCatalogPayload;
      setData(next);
      onChange?.(next);
    } catch {
      // Quietly retry on next poll if offline
    }
  }, [onChange]);

  // Gently poll while open so live USB-C RFID scans appear in 3s.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const poll = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/physical", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const next = (await res.json()) as PhysicalCatalogPayload;
        if (cancelled) return;
        setData(next);
        onChange?.(next);
      } catch {
        // Ignore transient offline error
      }
    };
    const first = setTimeout(() => void poll(), 0);
    const timer = setInterval(() => void poll(), 2500);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [open, onChange]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const shelfNeighbors = activeCopy
    ? data.copies
        .filter((c) => (activeCopy.shelfId ? c.shelfId === activeCopy.shelfId : c.zone === activeCopy.zone && c.location === activeCopy.location))
        .sort((a, b) => (a.shelfOrder ?? 999) - (b.shelfOrder ?? 999) || a.title.localeCompare(b.title))
    : [];

  async function savePatch(payload: Record<string, unknown>, switchToSaved = false) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/physical", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as PhysicalCatalogPayload & { copy?: { bookId: string }; error?: string };
      if (!res.ok) {
        setError(json.error ?? "Could not save physical copy.");
        return;
      }
      const nextData: PhysicalCatalogPayload = {
        copies: json.copies ?? [],
        stations: json.stations ?? [],
        lastUnpairedScan: json.lastUnpairedScan ?? null,
      };
      setData(nextData);
      onChange?.(nextData);
      if (switchToSaved && json.copy?.bookId) {
        onSelectBook?.(json.copy.bookId);
      }
    } catch {
      setError("Network error while saving.");
    } finally {
      setBusy(false);
    }
  }

  async function removeTracking() {
    if (!activeCopy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/physical?bookId=${encodeURIComponent(activeCopy.bookId)}`, { method: "DELETE" });
      if (!res.ok) {
        setError("Could not remove physical tracking.");
        return;
      }
      await refresh();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  const liveScan = data.lastUnpairedScan;
  const headingTitle = activeCopy ? activeCopy.title : bookHint ? bookHint.title : "Track a physical book";
  const headingAuthor = activeCopy ? activeCopy.author : bookHint ? bookHint.author : "Link a paper copy from your shelf or pair an RFID sticker";

  return (
    <div
      className={styles.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="Physical copy details"
      data-testid="physical-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.drawer}>
        <header className={styles.head}>
          <div>
            <p className={styles.eyebrow}>Physical copy</p>
            <h2 className={styles.title}>{headingTitle}</h2>
            {headingAuthor ? <p className={styles.author}>{headingAuthor}</p> : null}
          </div>
          <button type="button" className={styles.close} onClick={onClose}>
            Close
          </button>
        </header>

        {error ? <p className={styles.error}>{error}</p> : null}

        {liveScan ? (
          <div className={styles.liveScan} data-testid="live-rfid-scan">
            <span>
              Sticker <strong className={styles.epc}>{liveScan.epc}</strong> detected on {liveScan.station}
            </span>
            {activeCopy ? (
              <button
                type="button"
                className={styles.primary}
                disabled={busy}
                onClick={() => void savePatch({ bookId: activeCopy.bookId, epc: liveScan.epc, source: "rfid-pad" })}
              >
                Pair now
              </button>
            ) : (
              <button type="button" className={styles.quiet} onClick={() => setEpcInput(liveScan.epc)}>
                Use tag
              </button>
            )}
          </div>
        ) : null}

        {activeCopy ? (
          <>
            <div className={styles.statusCard}>
              <div>
                <div className={styles.statusLabel}>Last seen location</div>
                <div className={styles.statusValue}>
                  <span className={styles.dot} data-zone={activeCopy.zone} aria-hidden="true" />
                  <span>{activeCopy.location}</span>
                </div>
              </div>
              <div className={styles.statusMeta}>
                {SOURCE_LABELS[activeCopy.lastSeenSource]} · {formatTime(activeCopy.lastSeenAt)}
              </div>
            </div>

            {activeCopy.zone === "home" || activeCopy.zone === "work" ? (
              <section className={styles.spotlight} aria-label="Shelf spotlight">
                <div className={styles.spotlightHead}>
                  <strong>Shelf spotlight · {activeCopy.location}</strong>
                  <span>{activeCopy.spot || `${shelfNeighbors.length} on this shelf`}</span>
                </div>
                <div className={styles.spines}>
                  {shelfNeighbors.map((neighbor) => (
                    <button
                      key={neighbor.bookId}
                      type="button"
                      className={styles.spine}
                      data-color={neighbor.spineColor ?? "navy"}
                      data-lit={neighbor.bookId === activeCopy.bookId ? "true" : undefined}
                      data-dim={neighbor.bookId !== activeCopy.bookId ? "true" : undefined}
                      title={`${neighbor.title} (${neighbor.spot || neighbor.location})`}
                      onClick={() => onSelectBook?.(neighbor.bookId)}
                    >
                      <span className={styles.spineLabel}>{neighbor.title}</span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}

            <div className={styles.rfidBox}>
              <div className={styles.rfidRow}>
                <div>
                  <div className={styles.statusLabel}>UHF RFID sticker</div>
                  {activeCopy.epc ? (
                    <div className={styles.epc}>{activeCopy.epc}</div>
                  ) : (
                    <div className={styles.statusMeta}>Not paired yet — place book on your USB-C pad or enter tag ID below</div>
                  )}
                </div>
                {activeCopy.epc ? (
                  <button
                    type="button"
                    className={styles.quiet}
                    disabled={busy}
                    onClick={() => void savePatch({ bookId: activeCopy.bookId, epc: null, note: "Unpaired RFID sticker" })}
                  >
                    Unpair
                  </button>
                ) : null}
              </div>
            </div>

            <div className={styles.actionsRow} aria-label="Quick move">
              <button
                type="button"
                className={styles.quiet}
                aria-pressed={activeCopy.zone === "home"}
                disabled={busy}
                onClick={() => void savePatch({ bookId: activeCopy.bookId, zone: "home", location: location.startsWith("Home") ? location : "Home · Study shelf 1" })}
              >
                Home shelf
              </button>
              <button
                type="button"
                className={styles.quiet}
                aria-pressed={activeCopy.zone === "bag"}
                disabled={busy}
                onClick={() => void savePatch({ bookId: activeCopy.bookId, zone: "bag", location: "In bag" })}
              >
                In bag
              </button>
              <button
                type="button"
                className={styles.quiet}
                aria-pressed={activeCopy.zone === "work"}
                disabled={busy}
                onClick={() => void savePatch({ bookId: activeCopy.bookId, zone: "work", location: "Work · Office desk" })}
              >
                Work desk
              </button>
              <button
                type="button"
                className={styles.quiet}
                aria-pressed={activeCopy.zone === "lent"}
                disabled={busy}
                onClick={() => {
                  setZone("lent");
                  setLocation(lentTo ? `Lent to ${lentTo}` : "Lent out");
                }}
              >
                Lend out
              </button>
            </div>
          </>
        ) : null}

        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            if (!activeCopy && !selectedBookId && !newTitle.trim()) {
              setError("Choose a book from your library or type a new book title.");
              return;
            }
            const payload: Record<string, unknown> = {
              zone,
              location: zone === "lent" && lentTo.trim() ? `Lent to ${lentTo.trim()}` : location.trim(),
              spot: spot.trim(),
              lentTo: zone === "lent" ? lentTo.trim() : null,
              spineColor,
              epc: epcInput.trim() || null,
            };
            if (activeCopy) {
              payload.bookId = activeCopy.bookId;
            } else if (selectedBookId) {
              payload.bookId = selectedBookId;
            } else {
              payload.createBook = { title: newTitle.trim(), author: newAuthor.trim() };
            }
            void savePatch(payload, true);
          }}
        >
          {!activeCopy && !bookHint ? (
            <>
              <label className={styles.field}>
                Link to an existing book in Neolibrary
                <select
                  className={styles.select}
                  value={selectedBookId}
                  onChange={(e) => setSelectedBookId(e.target.value)}
                >
                  <option value="">Add a new paper-only book instead…</option>
                  {libraryChoices.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.title}
                      {b.author ? ` — ${b.author}` : ""}
                    </option>
                  ))}
                </select>
              </label>

              {!selectedBookId ? (
                <>
                  <label className={styles.field}>
                    Book title
                    <input
                      className={styles.input}
                      type="text"
                      placeholder="e.g. Gödel, Escher, Bach"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      required
                    />
                  </label>
                  <label className={styles.field}>
                    Author (optional)
                    <input
                      className={styles.input}
                      type="text"
                      placeholder="e.g. Douglas Hofstadter"
                      value={newAuthor}
                      onChange={(e) => setNewAuthor(e.target.value)}
                    />
                  </label>
                </>
              ) : null}
            </>
          ) : null}

          <label className={styles.field}>
            Zone
            <select
              className={styles.select}
              value={zone}
              onChange={(e) => {
                const nextZone = e.target.value as PhysicalZone;
                setZone(nextZone);
                if (nextZone === "home" && !location.startsWith("Home")) setLocation("Home · Study shelf 1");
                if (nextZone === "bag") setLocation("In bag");
                if (nextZone === "work" && !location.startsWith("Work")) setLocation("Work · Office desk");
                if (nextZone === "lent") setLocation(lentTo ? `Lent to ${lentTo}` : "Lent out");
              }}
            >
              {PHYSICAL_ZONES.map((z) => (
                <option key={z} value={z}>
                  {ZONE_LABELS[z]}
                </option>
              ))}
            </select>
          </label>

          {zone === "lent" ? (
            <label className={styles.field}>
              Lent to (name)
              <input
                className={styles.input}
                type="text"
                placeholder="e.g. Alex"
                value={lentTo}
                onChange={(e) => setLentTo(e.target.value)}
              />
            </label>
          ) : (
            <label className={styles.field}>
              Shelf or spot name
              <input
                className={styles.input}
                type="text"
                placeholder="e.g. Home · Study shelf 2"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
              />
            </label>
          )}

          <label className={styles.field}>
            Exact spot (optional)
            <input
              className={styles.input}
              type="text"
              placeholder="e.g. 3rd from left, or top of desk stack"
              value={spot}
              onChange={(e) => setSpot(e.target.value)}
            />
          </label>

          <label className={styles.field}>
            RFID tag ID / EPC (optional — auto-fills from USB-C pad)
            <input
              className={styles.input}
              type="text"
              placeholder="e.g. E280-1191-A503-0041"
              value={epcInput}
              onChange={(e) => setEpcInput(e.target.value)}
            />
          </label>

          <div className={styles.field}>
            <span>Spine colour (helps search by colour)</span>
            <div className={styles.colors}>
              {SPINE_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={styles.swatch}
                  data-color={c}
                  aria-label={`Spine colour ${c}`}
                  aria-pressed={spineColor === c}
                  onClick={() => setSpineColor(c)}
                />
              ))}
            </div>
          </div>

          <button type="submit" className={styles.primary} disabled={busy}>
            {busy ? "Saving…" : activeCopy ? "Save changes" : "Save physical copy"}
          </button>
        </form>

        {activeCopy && activeCopy.trail.length > 0 ? (
          <section aria-label="Movement history">
            <h3 className={styles.sectionTitle}>Recent movement</h3>
            <ul className={styles.trail}>
              {activeCopy.trail.slice(0, 8).map((ev, idx) => (
                <li key={`${ev.at}-${idx}`} className={styles.trailItem}>
                  <span className={styles.trailNote}>{ev.note}</span>
                  <span className={styles.trailMeta}>
                    {ev.location} · {SOURCE_LABELS[ev.source]} · {formatTime(ev.at)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {activeCopy ? (
          <div className={styles.footRow}>
            <Link href={`/books/${activeCopy.bookId}`} className={styles.bookLink} onClick={onClose}>
              Open book page
            </Link>
            <button type="button" className={styles.remove} disabled={busy} onClick={() => void removeTracking()}>
              Stop tracking physical copy
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
