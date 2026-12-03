"use client";

import { useState } from "react";
import { BookCarousel } from "@/components/home/BookCarousel";
import type { LibraryItem } from "@/lib/library/home";
import { PhysicalDrawer, type PhysicalCatalogPayload } from "./PhysicalDrawer";

type Props = {
  items: LibraryItem[];
  label: string;
  testId?: string;
  initialPhysical: PhysicalCatalogPayload;
};

/**
 * Wraps BookCarousel on /library so Option A's quiet location chip under any physical book
 * opens the Shelf Spotlight & RFID pairing drawer directly without leaving the shelf.
 */
export function LibraryCarouselWithPhysical({ items, label, testId = "shelf", initialPhysical }: Props) {
  const [physical, setPhysical] = useState<PhysicalCatalogPayload>(initialPhysical);
  const [openBookId, setOpenBookId] = useState<string | null>(null);

  const byId = new Map(physical.copies.map((c) => [c.bookId, c]));
  const liveItems = items.map((item) => {
    const updated = byId.get(item.id);
    if (!updated) return item.physical ? { ...item, physical: null } : item;
    return {
      ...item,
      physical: {
        bookId: updated.bookId,
        epc: updated.epc,
        zone: updated.zone,
        location: updated.location,
        spot: updated.spot,
        shelfId: updated.shelfId,
        shelfOrder: updated.shelfOrder,
        spineColor: updated.spineColor,
        lentTo: updated.lentTo,
        lentAt: updated.lentAt,
        lastSeenAt: updated.lastSeenAt,
        lastSeenSource: updated.lastSeenSource,
      },
    };
  });

  return (
    <>
      <BookCarousel items={liveItems} label={label} testId={testId} onOpenPhysical={(id) => setOpenBookId(id)} />
      <PhysicalDrawer
        open={openBookId !== null}
        bookId={openBookId}
        initialData={physical}
        onClose={() => setOpenBookId(null)}
        onSelectBook={(id) => setOpenBookId(id)}
        onChange={(next) => setPhysical(next)}
      />
    </>
  );
}
