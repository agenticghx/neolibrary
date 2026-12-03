"use client";

import { useState } from "react";
import { SOURCE_LABELS, type PhysicalCopyView } from "@/lib/library/physical";
import { PhysicalDrawer, type PhysicalCatalogPayload } from "./PhysicalDrawer";
import styles from "./PhysicalShelfView.module.css";

type Props = {
  book: { id: string; title: string; author: string };
  initialCopy: PhysicalCopyView | null;
  initialCatalog: PhysicalCatalogPayload;
  /** "card" renders the prominent Physical copy bar on /books/[id]; "manage" renders a quiet button inside Manage book. */
  variant: "card" | "manage";
};

export function PhysicalBookControl({ book, initialCopy, initialCatalog, variant }: Props) {
  const [catalog, setCatalog] = useState<PhysicalCatalogPayload>(initialCatalog);
  const [open, setOpen] = useState(false);

  const copy = catalog.copies.find((c) => c.bookId === book.id) ?? initialCopy;

  if (variant === "card" && !copy) return null;
  if (variant === "manage" && copy) return null;

  return (
    <>
      {variant === "card" && copy ? (
        <div className={styles.bookCard} data-testid="physical-book-card">
          <div className={styles.bookCardInfo}>
            <span className={styles.bookCardTitle}>
              <span className={styles.dot} data-zone={copy.zone} aria-hidden="true" />
              <span>Paper copy · {copy.location}</span>
            </span>
            <span className={styles.bookCardMeta}>
              {copy.spot ? `${copy.spot} · ` : ""}
              {copy.epc ? `RFID ${copy.epc}` : "No RFID sticker yet"} · {SOURCE_LABELS[copy.lastSeenSource]}
            </span>
          </div>
          <button type="button" className={styles.quietBtn} onClick={() => setOpen(true)}>
            Shelf &amp; RFID
          </button>
        </div>
      ) : (
        <div>
          <button type="button" className={styles.quietBtn} onClick={() => setOpen(true)}>
            Track physical copy &amp; RFID
          </button>
        </div>
      )}

      <PhysicalDrawer
        open={open}
        bookId={copy ? copy.bookId : null}
        bookHint={book}
        initialData={catalog}
        onClose={() => setOpen(false)}
        onChange={(next) => setCatalog(next)}
      />
    </>
  );
}
