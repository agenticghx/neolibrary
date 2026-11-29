import { cache } from "react";
import { getDb } from "@/lib/db";
import { listCollections } from "./shelf";

/** Request-scoped deduplication so AppLayout and LibraryPage share one listCollections query. */
export const cachedListCollections = cache(async (ownerId: string) => listCollections(await getDb(), ownerId));
