import type { Metadata } from "next";
import { aiIsFake } from "@/lib/ai/index";
import { AiNotConfigured } from "@/lib/ai/model";
import { textModel } from "@/lib/ai/model-picks";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { estimatePathFromGoal, readerPaceSummary } from "@/lib/library/path-from-goal";
import { getReaderProfileSettings } from "@/lib/library/reader-profile";
import { countShelfBooks } from "@/lib/library/shelf";
import { GoalPathClient } from "./GoalPathClient";

export const metadata: Metadata = { title: "Plan from a goal" };
export const dynamic = "force-dynamic";

export default async function GoalPathPage() {
  const user = await requireUser();
  const db = await getDb();
  const [pace, totalBooks, profileSettings, estimate] = await Promise.all([
    readerPaceSummary(db, user.id),
    countShelfBooks(db, user.id),
    getReaderProfileSettings(db, user.id),
    user.role === "admin"
      ? textModel(db, "ask")
          .then((m) => estimatePathFromGoal(db, m, user.id))
          .catch((e) => {
            if (e instanceof AiNotConfigured) return null;
            throw e;
          })
      : Promise.resolve(null),
  ]);

  return (
    <GoalPathClient
      wpm={pace.wpm}
      measuredPace={pace.measured}
      totalBooks={totalBooks}
      memoryEnabled={profileSettings.enabled}
      initialEstimate={estimate}
      fake={aiIsFake()}
    />
  );
}
