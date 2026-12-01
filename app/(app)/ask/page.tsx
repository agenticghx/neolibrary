import type { Metadata } from "next";
import { aiIsFake } from "@/lib/ai/index";
import { AiNotConfigured } from "@/lib/ai/model";
import { textModel } from "@/lib/ai/model-picks";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { estimateLibraryAsk, listLibraryAsks } from "@/lib/library/ask-library";
import { getReaderProfileSettings } from "@/lib/library/reader-profile";
import { cachedListCollections } from "@/lib/library/request-cache";
import { countShelfBooks } from "@/lib/library/shelf";
import { AskLibraryClient } from "./AskLibraryClient";

export const metadata: Metadata = { title: "Ask your library" };
export const dynamic = "force-dynamic";

export default async function AskLibraryPage() {
  const user = await requireUser();
  const db = await getDb();
  const [history, collections, totalBooks, estimate, profileSettings] = await Promise.all([
    listLibraryAsks(db, user.id, 30),
    cachedListCollections(user.id),
    countShelfBooks(db, user.id),
    user.role === "admin"
      ? textModel(db, "ask")
          .then((m) => estimateLibraryAsk(m))
          .catch((e) => {
            if (e instanceof AiNotConfigured) return null;
            throw e;
          })
      : Promise.resolve(null),
    getReaderProfileSettings(db, user.id),
  ]);

  return (
    <AskLibraryClient
      initialHistory={history}
      initialEstimate={estimate}
      initialMemoryEnabled={profileSettings.enabled}
      collections={collections.map((c) => ({ id: c.id, name: c.name }))}
      totalBooks={totalBooks}
      fake={aiIsFake()}
    />
  );
}
