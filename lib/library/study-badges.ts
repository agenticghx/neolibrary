import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import type { StudyTab } from "@/app/(reader)/books/[id]/read/StudyTabs";

export type StudyBadges = Partial<Record<StudyTab, string>>;

type BadgeRow = {
  xrayCount: number;
  genealogyCount: number;
  knowCount: number;
  questionsCount: number;
  askCount: number;
  explainCount: number;
};

/**
 * Lightweight counts of cached Study artifacts for one book, rendered as quiet
 * CSS badges on the 6 Study tabs so the reader sees what is already cached for
 * free vs. what needs a fresh AI call. One fast SQL query, zero migrations.
 */
export async function studyBadgesFor(db: Db, ownerId: string, bookId: string): Promise<StudyBadges> {
  const res = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM xray_entries WHERE book_id = ${bookId}) AS "xrayCount",
      (SELECT count(*)::int FROM genealogy_links WHERE book_id = ${bookId}) AS "genealogyCount",
      (SELECT count(*)::int FROM generations WHERE owner_id = ${ownerId} AND book_id = ${bookId} AND kind = 'prerequisites') AS "knowCount",
      (SELECT count(*)::int FROM generations WHERE owner_id = ${ownerId} AND book_id = ${bookId} AND kind = 'questions') AS "questionsCount",
      (SELECT count(*)::int FROM generations WHERE owner_id = ${ownerId} AND book_id = ${bookId} AND kind IN ('ask', 'counterpoint')) AS "askCount",
      (SELECT count(*)::int FROM generations WHERE owner_id = ${ownerId} AND book_id = ${bookId} AND kind = 'explain-back') AS "explainCount"
  `);
  const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as BadgeRow[];
  const r = rows[0];
  if (!r) return {};
  const badges: StudyBadges = {};
  if (Number(r.knowCount) > 0) badges.know = "Saved";
  if (Number(r.questionsCount) > 0) badges.questions = "Saved";
  if (Number(r.askCount) > 0) badges.ask = String(Number(r.askCount));
  if (Number(r.explainCount) > 0) badges.explain = String(Number(r.explainCount));
  if (Number(r.xrayCount) > 0) badges.xray = String(Number(r.xrayCount));
  if (Number(r.genealogyCount) > 0) badges.genealogy = String(Number(r.genealogyCount));
  return badges;
}
