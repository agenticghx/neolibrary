"use client";

import { useState } from "react";
import { Cover } from "@/components/Cover";
import { ZONE_LABELS, type PhysicalZone } from "@/lib/library/physical";
import { PhysicalDrawer, type PhysicalCatalogPayload } from "./PhysicalDrawer";
import styles from "./PhysicalShelfView.module.css";

type BookChoice = { id: string; title: string; author: string };

type Props = {
  initialData: PhysicalCatalogPayload;
  libraryChoices: BookChoice[];
  query?: string;
};

const ZONE_FILTERS: ["all" | PhysicalZone, string][] = [
  ["all", "All spots"],
  ["home", ZONE_LABELS.home],
  ["bag", ZONE_LABELS.bag],
  ["work", ZONE_LABELS.work],
  ["lent", ZONE_LABELS.lent],
];

export function PhysicalShelfView({ initialData, libraryChoices, query = "" }: Props) {
  const [data, setData] = useState<PhysicalCatalogPayload>(initialData);
  const [zone, setZone] = useState<"all" | PhysicalZone>("all");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeBookId, setActiveBookId] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const filtered = data.copies.filter((c) => {
    if (zone !== "all" && c.zone !== zone) return false;
    if (!q) return true;
    return (
      c.title.toLowerCase().includes(q) ||
      c.author.toLowerCase().includes(q) ||
      c.location.toLowerCase().includes(q) ||
      c.spot.toLowerCase().includes(q) ||
      (c.spineColor && c.spineColor.toLowerCase().includes(q)) ||
      (c.lentTo && c.lentTo.toLowerCase().includes(q))
    );
  });

  const latestStation = data.stations[0] ?? null;

  return (
    <div className={styles.wrap} data-testid="physical-shelf">
      <div className={styles.topBar}>
        <div className={styles.stationRow}>
          <span className={latestStation ? styles.onlineDot : styles.offlineDot} aria-hidden="true" />
          {latestStation ? (
            <span>
              <strong>{latestStation.name}</strong> · {latestStation.detectedEpcs.length} tagged{" "}
              {latestStation.detectedEpcs.length === 1 ? "book" : "books"} in range
            </span>
          ) : (
            <span>No RFID reader connected yet — plug in your USB-C pad or add books manually</span>
          )}
        </div>
        <button
          type="button"
          className={styles.addBtn}
          onClick={() => {
            setActiveBookId(null);
            setDrawerOpen(true);
          }}
        >
          + Track physical book
        </button>
      </div>

      {data.lastUnpairedScan ? (
        <div className={styles.scanBanner}>
          <span>
            New sticker <strong className={styles.epc}>{data.lastUnpairedScan.epc}</strong> detected on{" "}
            {data.lastUnpairedScan.station}
          </span>
          <button
            type="button"
            className={styles.addBtn}
            onClick={() => {
              setActiveBookId(null);
              setDrawerOpen(true);
            }}
          >
            Pair with a book
          </button>
        </div>
      ) : null}

      <div className={styles.zoneRow} role="group" aria-label="Physical zones">
        {ZONE_FILTERS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={styles.zonePill}
            aria-pressed={zone === key}
            onClick={() => setZone(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {filtered.length ? (
        <ul className={styles.grid}>
          {filtered.map((c) => (
            <li key={c.bookId} className={styles.card}>
              <button
                type="button"
                className={styles.coverBtn}
                onClick={() => {
                  setActiveBookId(c.bookId);
                  setDrawerOpen(true);
                }}
              >
                <Cover
                  title={c.title}
                  available={{ read: c.hasFile, listen: c.hasFile }}
                  caption={false}
                  decorative
                  size="fill"
                  imageUrl={c.coverUrl}
                  marks={{ notes: false, audiobook: false, finished: c.progress >= 1 }}
                />
                <span className={styles.bookTitle}>{c.title}</span>
                {c.author ? <span className={styles.bookAuthor}>{c.author}</span> : null}
              </button>
              <button
                type="button"
                className={styles.locChip}
                onClick={() => {
                  setActiveBookId(c.bookId);
                  setDrawerOpen(true);
                }}
              >
                <span className={styles.dot} data-zone={c.zone} aria-hidden="true" />
                <span className={styles.locText}>{c.location}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className={styles.empty}>
          <p className={styles.emptyNote}>
            {data.copies.length === 0
              ? "No physical books tracked yet. Link a paper copy from your library (or add a paper-only book), set its Home or Work shelf, and pair a UHF RFID sticker whenever your reader is plugged in."
              : "No physical copies match this zone or search."}
          </p>
          {data.copies.length === 0 ? (
            <button
              type="button"
              className={styles.addBtn}
              onClick={() => {
                setActiveBookId(null);
                setDrawerOpen(true);
              }}
            >
              + Track your first physical book
            </button>
          ) : null}
        </div>
      )}

      <PhysicalDrawer
        open={drawerOpen}
        bookId={activeBookId}
        libraryChoices={libraryChoices}
        initialData={data}
        onClose={() => setDrawerOpen(false)}
        onSelectBook={(id) => setActiveBookId(id)}
        onChange={(next) => setData(next)}
      />
    </div>
  );
}
