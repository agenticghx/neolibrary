import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { books } from "@/lib/db/schema";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { focusRedirect, isRunning, openFocus, redirectInfo, runningFocus } from "@/lib/library/focus-lock";
import { narrationOn } from "@/lib/library/listenable";
import { getBook } from "@/lib/library/paths";
import { getSpeechModel } from "@/lib/speech";
import { getPreferences } from "@/lib/library/preferences";
import { isCfi } from "@/lib/library/reading";
import { editionOf } from "@/lib/library/text-edition";
import { whereWereWe } from "@/lib/library/where-were-we";
import { serverSecret } from "@/lib/secrets";
import { signFileUrl } from "@/lib/signed-url";
import { citationsFor, forReader } from "@/lib/library/citations";
import { figureRedrawsFor } from "@/lib/library/figure-redraws";
import { getBookAngle } from "@/lib/library/book-angle";
import { bookPaceDataFor } from "@/lib/library/reading-pace";
import { studyBadgesFor } from "@/lib/library/study-badges";
import { Reader } from "./Reader";
import { isOwnBook } from "@/lib/library/own-book";

export const metadata: Metadata = { title: "Reading" };
export const dynamic = "force-dynamic";

export default async function ReadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ at?: string; listen?: string; page?: string; view?: string; genealogy?: string; from?: string }>;
}) {
  const user = await requireUser();
  const db = await getDb();
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  // M26 R4a: while a focus session runs, any other book sends the reader to the focused one. Checked here, in the
  // page, because the reader's layout is not run again when the command palette opens another book.
  // M26 R5: a whole-book focus lets both editions of the focused book open, and sends other books to its page.
  const [focus, found] = await Promise.all([
    openFocus(db, user.id),
    getBook(db, user.id, id, narrationOn(getSpeechModel, user)),
  ]);
  const running = focus && isRunning(focus) ? await runningFocus(db, user.id) : null;
  const to = focusRedirect(await redirectInfo(db, user.id, running), `/books/${id}/read`);
  if (to) redirect(to);
  // A sitting (R3/R4) shows only the page; a whole-book focus (R5) is the ordinary reader, with its own line.
  const sitting = running?.kind === "sitting" ? running : null;
  if (!found || !found.available.read || !found.book.fileType) notFound();
  const { book } = found;
  // ?at=<cfi> (e.g. from a search result) opens at that spot instead of the saved one.
  const at = sp.at;
  // M25: a scanned PDF with a text edition (a book of its own), or that edition: the reader offers Scan | Text.
  // ?page=<n> opens the text edition at the marker of the scan's page n.
  const text = book.editionOf ? { id: book.id } : await editionOf(db, user.id, book.id);
  const edition = text
    ? { scanId: book.editionOf ?? book.id, textId: text.id, current: book.editionOf ? ("text" as const) : ("scan" as const) }
    : undefined;
  // Text by default (Samuel, 2026-10-17): a scan with a text edition opens the edition, at the edition's own place,
  // or, first time, at the page reached in the scan. The scan opens only when asked for: Scan in the footer
  // (?view=scan) or a place in it (?at=, e.g. a search result).
  // Not while a sitting is on this scan: the text edition would send the reader straight back here.
  if (edition?.current === "scan" && sp.view !== "scan" && !isCfi(at) && !(focus?.kind === "sitting" && focus.bookId === book.id)) {
    const [own] = await db.select({ position: books.position }).from(books).where(isOwnBook(edition.textId, user.id));
    const scanPage = Number(/^epubcfi\(\/6\/(\d+)/.exec(book.position ?? "")?.[1]) / 2;
    const q = new URLSearchParams();
    if (!own?.position && Number.isInteger(scanPage) && scanPage > 0) q.set("page", String(scanPage));
    if (sp.listen === "1") q.set("listen", "1");
    redirect(`/books/${edition.textId}/read${q.size ? `?${q}` : ""}`);
  }
  const page = Number(sp.page);
  const openPage = edition?.current === "text" && Number.isInteger(page) && page > 0 ? page : undefined;
  // M28 S3: "Where were we?" on coming back on a later day; not during a focus session, nor when opened at a
  // place of its own (a search result, a review card, a shared link): the reader came for that place.
  // A whole-book focus lasts days, so "Where were we?" still helps there.
  // M41 R5: a paper's citations, for Aa > Citations (worked out from its stored text; nothing for a book without).
  // M41 R6: its figures redrawn cleanly (sent from the laptop; the owner's, for a paper shared with this reader).
  const [secret, { rewrittenView }, rawCitations, figures, recall, paceData, studyBadges, bookAngle] = await Promise.all([
    serverSecret(db, "file-links"),
    getPreferences(db, user.id),
    book.fileType === "epub" ? citationsFor(db, user.id, book.id) : Promise.resolve(null),
    book.fileType === "epub" ? figureRedrawsFor(db, book) : Promise.resolve([]),
    sitting || isCfi(at) || openPage ? Promise.resolve(null) : whereWereWe(db, user.id, book.id),
    bookPaceDataFor(db, user.id, book.id, book.kind),
    studyBadgesFor(db, user.id, book.id),
    getBookAngle(db, user.id, book.id),
  ]);
  const fileUrl = signFileUrl(secret, book.fileKey!);
  const citations = rawCitations ? forReader(rawCitations) : null;
  const backHref = sp.from && /^\/[a-zA-Z0-9/_-]*$/.test(sp.from) ? sp.from : undefined;
  return (
    <Reader
      readerId={user.id}
      bookId={book.id}
      title={book.title}
      author={book.author}
      fileUrl={fileUrl}
      fileType={book.fileType!}
      initialCfi={isCfi(at) ? at : openPage ? null : book.position}
      savedCfi={book.position}
      edition={edition}
      openPage={openPage}
      initialFraction={book.progress}
      startListening={sp.listen === "1" && found.available.listen}
      openGenealogyAt={typeof sp.genealogy === "string" ? sp.genealogy.slice(0, 250) : undefined}
      rewrittenView={rewrittenView}
      recall={recall}
      ownKeys={user.role !== "admin"}
      citations={citations}
      figures={figures}
      paceData={paceData}
      studyBadges={studyBadges}
      initialBookAngle={bookAngle}
      backHref={backHref}
    />
  );
}
