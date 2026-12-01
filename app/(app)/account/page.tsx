import type { Metadata } from "next";
import Link from "next/link";
import forms from "@/components/forms.module.css";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db";
import { runningFocus } from "@/lib/library/focus-lock";
import { getBook } from "@/lib/library/paths";
import { getPreferences } from "@/lib/library/preferences";
import { buildReaderProfile } from "@/lib/library/reader-profile";
import { signOutAction } from "../actions";
import { OwnKeysSetting } from "@/components/own-keys/OwnKeysSetting";
import { AccountForms } from "./AccountForms";
import { ReadingPreferences } from "./ReadingPreferences";
import { StudyMemoryCard } from "./StudyMemoryCard";
import styles from "./page.module.css";

export const metadata: Metadata = { title: "Account" };
export const dynamic = "force-dynamic";

/** Reading preferences, the password and other browsers for the signed-in person. */
export default async function AccountPage() {
  const user = await requireUser();
  const db = await getDb();
  const [preferences, readerProfile, focus] = await Promise.all([
    getPreferences(db, user.id),
    buildReaderProfile(db, user.id),
    runningFocus(db, user.id),
  ]);
  // M26 R4a: while a focus session runs, this is the one page besides the book that opens. On a phone the account
  // menu (with Sign out) is on Home, which sends you to the book, so Sign out is offered here. Signing out does not
  // end the session. M26 R5: a whole-book focus leaves this and most pages open; the card says what it does lock.
  const focusBook = focus ? await getBook(db, user.id, focus.bookId) : null;
  return (
    <main className={styles.main}>
      <h1 className={styles.title}>Account</h1>
      {/* On a phone only: desktop shows the name at the foot of the sidebar (fewer labels, 2026-10-22). */}
      <p className={`${styles.lede} ${styles.phoneOnly}`}>
        Signed in as {user.name} ({user.email}).
      </p>
      {focus ? (
        <section className={styles.card} aria-labelledby="focus-running" data-testid="account-focus">
          <h2 id="focus-running" className={styles.cardTitle}>
            {focus.kind === "book" ? "A whole-book focus is running" : "A focus session is running"}
          </h2>
          <p className={styles.cardText}>
            {focus.kind === "book" ? (
              <>Until it ends, other books stay closed and the pages that list them send you to {focusBook ? <cite>{focusBook.book.title}</cite> : "your book"}. Signing out does not end it.</>
            ) : (
              <>Until it ends, the other pages send you back to {focusBook ? <cite>{focusBook.book.title}</cite> : "your book"}. Signing out does not end it.</>
            )}
          </p>
          <Link className={styles.cardLink} href={`/books/${focus.bookId}/read`}>
            Back to the book
          </Link>
          <form action={signOutAction}>
            <button type="submit" className={forms.button}>
              Sign out
            </button>
          </form>
        </section>
      ) : null}
      <ReadingPreferences initial={preferences} />
      <StudyMemoryCard initial={readerProfile} />
      {/* M34 S4: the owner's keys pay only for the owner; everyone else brings their own, kept in their browser. */}
      {user.role === "admin" ? (
        <section className={styles.card} aria-labelledby="owner-tools">
          <h2 id="owner-tools" className={styles.cardTitle}>
            Owner tools
          </h2>
          <p className={styles.cardText}>Manage invited readers and track monthly AI and voice spending against your caps.</p>
          <div className={styles.segment}>
            <Link className={styles.cardLink} href="/admin/costs">
              Spending this month
            </Link>
            <Link className={styles.cardLink} href="/admin/invites">
              Invite people
            </Link>
          </div>
        </section>
      ) : (
        <section className={styles.card} aria-label="Your own keys">
          <OwnKeysSetting />
        </section>
      )}
      <AccountForms />
    </main>
  );
}
