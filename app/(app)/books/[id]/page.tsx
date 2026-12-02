import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AttachFile } from "@/components/AttachFile";
import { Cover } from "@/components/Cover";
import { PhysicalBookControl } from "@/components/physical/PhysicalBookControl";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { coverSigner } from "@/lib/library/covers";
import { KIND_WORDS } from "@/lib/library/path-words";
import { getBook } from "@/lib/library/paths";
import { listPhysicalCopies } from "@/lib/library/physical";
import { getBatchModel } from "@/lib/ai";
import { mayMakeTextEditions, pdfTextEditionForPage, textEditionForPage } from "@/lib/library/text-edition";
import { getStorage } from "@/lib/storage";
import { PdfTextEdition } from "./PdfTextEdition";
import { TextEdition } from "./TextEdition";
import { isReadingList } from "@/lib/library/seed";
import { NotesExport, NotesImport } from "@/components/NotesExport";
import { listAnnotations } from "@/lib/library/annotations";
import { availabilityLabel } from "@/lib/library/availability";
import { needsReread } from "@/lib/library/questions";
import { collectionsForBook } from "@/lib/library/shelf";
import { listImports } from "@/lib/readalong/importer";
import { AudiobookUpload } from "./AudiobookUpload";
import { isPublicDomainEdition } from "@/lib/library/open-shelf";
import { PaperDetails } from "./PaperDetails";
import { copiesOf, sharedBy } from "@/lib/library/shared-papers";
import { PaperSummary } from "./PaperSummary";
import { byline } from "@/lib/papers/model";
import { removeBookAction, setBookFinishedAction, setShelfSwitchAction, toggleCollectionAction } from "../../actions";
import styles from "./page.module.css";

export const metadata: Metadata = { title: "Book" };
export const dynamic = "force-dynamic";

/** A reading list's own words for its kinds of title (your own Paths use KIND_WORDS: Story first, Go deeper, Any order). */
const LIST_KIND = { N: "narrative, read first", E: "engineering & economics, read second", extra: "extra", master: "master key, read last" };

export default async function BookPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const user = await requireUser();
  const db = await getDb();
  const found = await getBook(db, user.id, (await params).id);
  if (!found) notFound();
  const sp = await searchParams;
  const backHref = sp.from && /^\/[a-zA-Z0-9/_-]*$/.test(sp.from) ? sp.from : "/library";
  const backLabel = backHref.startsWith("/paths/") ? "Back to path" : "Library";
  // M25: a text edition has no page of its own; its scan's page is the book's page.
  if (found.book.editionOf) redirect(`/books/${found.book.editionOf}`);
  const { book, available, places } = found;
  // Most of this page needs the book file (its chapters, collections, questions, audiobooks).
  const hasFile = available.read;
  const paper = book.kind === "paper" ? { byline: byline(book) || book.author || "", doi: book.doi, pmid: book.pmid } : null;
  const sign = await coverSigner();
  const [inCollections, marks, reread, audiobooks, textEdition, fromText, by, sharedCopies, physicalData] = await Promise.all([
    hasFile ? collectionsForBook(db, user.id, book.id) : Promise.resolve([]),
    listAnnotations(db, user.id, book.id),
    hasFile ? needsReread(db, user.id, book.id) : Promise.resolve([]),
    hasFile && book.fileType ? listImports(db, user.id, book.id) : Promise.resolve([]),
    hasFile && book.fileType === "pdf" && mayMakeTextEditions(user)
      ? getStorage().then((storage) => textEditionForPage({ db, storage, model: () => getBatchModel() }, user.id, book.id))
      : Promise.resolve(null),
    hasFile && book.fileType === "pdf" && mayMakeTextEditions(user) ? pdfTextEditionForPage(db, user.id, book.id) : Promise.resolve(null),
    paper ? sharedBy(db, book) : Promise.resolve(null),
    paper && user.role === "admin" ? copiesOf(db, [book.id]) : Promise.resolve(new Map<string, number>()),
    listPhysicalCopies(db, user.id, sign),
  ]);
  const physicalCopy = physicalData.copies.find((c) => c.bookId === book.id) ?? null;
  const physicalCatalog = {
    copies: physicalData.copies,
    stations: physicalData.stations,
    lastUnpairedScan: physicalData.lastUnpairedScan,
  };
  const count = (k: string) => marks.filter((a) => a.kind === k).length;
  const pinnedCount = marks.filter((a) => a.picture).length;
  const voiceCount = count("voice");
  // The cover's N or E letter comes from a reading list only (your own Paths say the words instead).
  const shown = places.find((p) => isReadingList(p.pathSlug)) ?? places[0];
  // M41 R3c: a paper shared with this reader says by whom; the owner's paper says whether, and with how many, it is shared.
  const sharing = !paper
    ? undefined
    : by
      ? { by }
      : user.role === "admin"
        ? { owner: { on: book.sharePapers, readers: sharedCopies.get(book.id) ?? 0 } }
        : undefined;

  const flowingId = fromText?.editionId ?? textEdition?.editionId ?? null;
  const hasAudiobook = audiobooks.some((a) => a.status === "ready");
  const hasCoverCredit =
    (book.coverSource === "upload" && book.coverKey) ||
    (book.coverKey && book.coverSource && book.coverSource !== "file");
  const hasManage =
    user.role === "admin" ||
    Boolean(hasCoverCredit) ||
    Boolean(fromText) ||
    Boolean(textEdition) ||
    (hasFile && Boolean(book.fileType)) ||
    !paper ||
    (hasFile && !places.length);

  return (
    <main className={styles.main}>
      <Link href={backHref} className={styles.back}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className={styles.backIcon}>
          <path d="M9 2 4 7l5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
        {backLabel}
      </Link>
      <div className={styles.layout}>
        <Cover
          title={book.title}
          slot={shown && isReadingList(shown.pathSlug) ? shown.kind : undefined}
          tone={shown?.kind === "E" ? "green" : "navy"}
          available={available}
          caption={false}
          progress={book.progress}
          imageUrl={sign(book.coverKey)}
          paper={paper?.byline}
        />
        <div className={styles.info}>
          <h1 className={styles.title}>{book.title}</h1>
          {paper ? <p className={styles.author}>{paper.byline}</p> : book.author ? <p className={styles.author}>{book.author}</p> : null}

          {hasFile ? (
            <div className={styles.metaPills}>
              <span className={styles.metaPill}>
                <svg className={styles.pillIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                </svg>
                {book.fileType?.toUpperCase()}
                {book.pageCount ? ` · ${book.pageCount} pages` : ""}
                {book.toc.length ? ` · ${book.toc.length} chapters` : ""}
                {book.publisher ? ` · ${book.publisher}` : ""}
              </span>
              <span className={styles.metaPill}>{Math.round(book.progress * 100)}% read</span>
              {user.role === "admin" && book.onShelf ? (
                <span className={styles.metaPill}>
                  <svg className={styles.pillIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
                  </svg>
                  Open shelf
                </span>
              ) : null}
              {hasAudiobook ? (
                <span className={styles.metaPill}>
                  <svg className={styles.pillIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
                    <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3Z" />
                    <path d="M3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3Z" />
                  </svg>
                  Audiobook
                </span>
              ) : null}
            </div>
          ) : null}

          <div className={styles.primaryActions}>
            {hasFile && book.fileType ? (
              <Link id="read-book" href={`/books/${book.id}/read`} className={styles.read}>
                {book.progress > 0 ? "Continue reading" : "Read"}
              </Link>
            ) : null}
            {flowingId ? (
              <Link href={`/books/${flowingId}/read`} className={styles.secondaryAction}>
                <svg className={styles.pillIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 6h16M4 12h16M4 18h10" />
                </svg>
                Flowing text
              </Link>
            ) : null}
            <form action={setBookFinishedAction}>
              <input type="hidden" name="bookId" value={book.id} />
              <input type="hidden" name="finished" value={book.progress >= 1 ? "0" : "1"} />
              <button
                type="submit"
                className={book.progress >= 1 ? `${styles.finishButton} ${styles.finishDone}` : styles.finishButton}
                aria-pressed={book.progress >= 1}
                data-testid="toggle-finished"
              >
                {book.progress >= 1 ? "Finished" : "Mark as finished"}
              </button>
            </form>
          </div>
          <PhysicalBookControl
            book={{ id: book.id, title: book.title, author: book.author }}
            initialCopy={physicalCopy}
            initialCatalog={physicalCatalog}
            variant="card"
          />
          {places.length ? (
            <ul className={styles.places}>
              {places.map((p) => (
                <li key={`${p.pathSlug}-${p.pillarSlug}-${p.kind}`}>
                  {p.path} › {p.pillar} · <span className={styles.kind}>{(isReadingList(p.pathSlug) ? LIST_KIND : KIND_WORDS)[p.kind]}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {book.note ? <p className={styles.note}>{book.note}</p> : null}
          {hasFile && book.description ? <p className={styles.description}>{book.description}</p> : null}
          {/* M41 R4a: a paper's summary card, near the top: what to know before reading it. */}
          {paper && hasFile ? <PaperSummary bookId={book.id} /> : null}
          {paper ? <PaperDetails bookId={book.id} paper={paper} sharing={sharing} /> : null}
          {hasFile && book.toc.length ? (
            <details className={styles.toc}>
              <summary>Contents</summary>
              <ol>
                {book.toc.map((t, i) => (
                  <li key={`${t.href}-${i}`}>{t.label}</li>
                ))}
              </ol>
            </details>
          ) : null}
          {book.unverified ? (
            <p className={styles.unverified}>
              Suggested by an agent and not checked against a catalog. Confirm the title, author and edition before
              buying.
            </p>
          ) : null}
          {inCollections.length ? (
            <div className={styles.collections}>
              <p className={styles.collectionsTitle}>Collections</p>
              <ul>
                {inCollections.map((c) => (
                  <li key={c.id}>
                    <form action={toggleCollectionAction}>
                      <input type="hidden" name="bookId" value={book.id} />
                      <input type="hidden" name="collectionId" value={c.id} />
                      <input type="hidden" name="inside" value={c.inside ? "0" : "1"} />
                      <button type="submit" className={styles.collection} aria-pressed={c.inside}>
                        {c.name}
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {hasFile || marks.length ? (
            <section className={styles.notes} aria-labelledby="your-notes">
              <div className={styles.notesRow}>
                <h2 id="your-notes" className={styles.collectionsTitle}>
                  Your notes
                </h2>
                <p className={styles.notesSummary}>
                  {marks.length
                    ? `${count("highlight")} highlights · ${count("note")} notes on the book · ${count("bookmark")} bookmarks${pinnedCount ? ` · ${pinnedCount} pinned ${pinnedCount === 1 ? "picture" : "pictures"}` : ""}${voiceCount ? ` · ${voiceCount} voice ${voiceCount === 1 ? "note" : "notes"}` : ""}`
                    : "None yet"}
                </p>
              </div>
              <div className={styles.notesTools}>
                {marks.length ? <NotesExport bookId={book.id} title={book.title} /> : null}
                <NotesImport bookId={book.id} />
              </div>
            </section>
          ) : null}
          {reread.length ? (
            <section className={styles.notes} aria-labelledby="reread">
              <h2 id="reread" className={styles.collectionsTitle}>
                Needs a re-read
              </h2>
              <p className={styles.notesSummary}>Chapters where you marked a question-bank answer wrong.</p>
              <ul className={styles.reread}>
                {reread.map((c) => (
                  <li key={c.id}>
                    <Link href={`/books/${book.id}/read?at=${encodeURIComponent(c.cfi)}`}>{c.label}</Link>
                    <span className={styles.rereadCount}>
                      {" "}
                      · {c.wrong} of {c.marked} wrong
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {!hasFile ? (
            <p className={styles.status}>
              <span className={styles.available}>{availabilityLabel(available)}</span>
              {". Add the book file (EPUB, PDF or Markdown) and it attaches here."}
            </p>
          ) : null}
          {/* Always here, so its message outlives the refresh that brings the file (it draws nothing for a book that had one). */}
          <AttachFile bookId={book.id} hasFile={hasFile} readLinkId="read-book" />

          {hasManage ? (
            <details className={styles.manageDrawer} data-testid="manage-book">
              <summary className={styles.manageSummary}>
                <svg className={styles.pillIcon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                <span>Manage book</span>
                <span className={styles.manageHint}>visibility, cover, editions, audiobook, paper, remove</span>
              </summary>
              <div className={styles.manageBody}>
                {user.role === "admin" ? (
                  <div className={styles.collections} data-testid="open-shelf">
                    <p className={styles.collectionsTitle}>Open shelf</p>
                    <ul>
                      {(
                        [
                          ["onShelf", "Anyone can see it", book.onShelf, true],
                          ["freeToRead", "Anyone can read it", book.freeToRead, book.freeToRead || isPublicDomainEdition(book)],
                        ] as const
                      ).map(([which, label, on, allowed]) =>
                        allowed ? (
                          <li key={which}>
                            <form action={setShelfSwitchAction}>
                              <input type="hidden" name="bookId" value={book.id} />
                              <input type="hidden" name="which" value={which} />
                              <input type="hidden" name="on" value={on ? "0" : "1"} />
                              <button type="submit" className={styles.collection} aria-pressed={on}>
                                {label}
                              </button>
                            </form>
                          </li>
                        ) : null,
                      )}
                    </ul>
                    <p className={styles.notesSummary}>
                      {book.freeToRead
                        ? "Visitors who are not signed in can open and read this book."
                        : book.onShelf
                          ? "Visitors see the title, cover, author and description, and a link to find it on Goodreads."
                          : "Hidden from visitors."}
                      {!book.freeToRead && !isPublicDomainEdition(book)
                        ? " Only a public-domain edition (Standard Ebooks, Project Gutenberg) can be free to read."
                        : ""}
                    </p>
                  </div>
                ) : null}

                {book.coverSource === "upload" && book.coverKey ? (
                  <p className={styles.notesSummary} data-testid="cover-credit">
                    The cover is your own picture. <Link href="/covers">Change it?</Link>
                  </p>
                ) : book.coverKey && book.coverSource && book.coverSource !== "file" ? (
                  <p className={styles.notesSummary} data-testid="cover-credit">
                    Cover found in {book.coverSource === "googlebooks" ? "Google Books" : book.coverSource === "openlibrary" ? "Open Library" : "a catalogue"} by
                    title and author. <Link href="/covers">Not the right cover?</Link>
                  </p>
                ) : null}

                {fromText ? <PdfTextEdition bookId={book.id} editionId={fromText.editionId} /> : null}
                {textEdition && !fromText ? <TextEdition bookId={book.id} initial={textEdition} /> : null}
                {hasFile && book.fileType ? <AudiobookUpload bookId={book.id} imports={audiobooks} /> : null}
                {!paper ? <PaperDetails bookId={book.id} paper={paper} sharing={sharing} /> : null}
                <PhysicalBookControl
                  book={{ id: book.id, title: book.title, author: book.author }}
                  initialCopy={physicalCopy}
                  initialCatalog={physicalCatalog}
                  variant="manage"
                />

                {hasFile && !places.length ? (
                  <details className={styles.remove}>
                    <summary>Remove from library</summary>
                    <p className={styles.removeText}>
                      Remove <em>{book.title}</em>? It leaves your shelves, search and reading stats. Your notes and the file are
                      kept, and Your data can bring it back.
                    </p>
                    <form action={removeBookAction}>
                      <input type="hidden" name="bookId" value={book.id} />
                      <button type="submit" className={styles.removeButton}>
                        Remove from library
                      </button>
                    </form>
                  </details>
                ) : null}
              </div>
            </details>
          ) : null}
        </div>
      </div>
    </main>
  );
}
