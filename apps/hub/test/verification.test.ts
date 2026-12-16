import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { resolveOwner } from "../src/auth/provision.js";

// Email verification persistence. The flag is a property of the current
// provider email as asserted by the current token, never of the account.
// Admin authorization depends on every one of these transitions.

const ISSUER = "https://accounts.google.com";
const SUBJECT = "g-123";

async function flag(db: ReturnType<typeof createTestD1>): Promise<{ email: string | null; verified: number }> {
  const row = await db.prepare("SELECT email, email_verified as verified FROM owners WHERE issuer = ? AND subject = ?").bind(ISSUER, SUBJECT).first<{ email: string | null; verified: number }>();
  return row!;
}

describe("email verification persistence", () => {
  it("a verified first sign-in sets the flag", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: true });
    expect(await flag(db)).toEqual({ email: "a@x.com", verified: 1 });
  });

  it("verification withdrawn by the provider clears the flag on the next login", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: true });
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: false });
    expect(await flag(db)).toEqual({ email: "a@x.com", verified: 0 });
  });

  it("an unverified email change never inherits the previous email's verification", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: true });
    // the provider now reports a different, unverified email
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "b@x.com", emailVerified: false });
    expect(await flag(db)).toEqual({ email: "b@x.com", verified: 0 });
  });

  it("a verified email change carries the new verification, not the old one", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: false });
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "b@x.com", emailVerified: true });
    expect(await flag(db)).toEqual({ email: "b@x.com", verified: 1 });
  });

  it("a token without an email claim leaves the stored email and flag untouched", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: true });
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, fullName: "New Name" });
    const state = await flag(db);
    expect(state).toEqual({ email: "a@x.com", verified: 1 });
    const name = await db.prepare("SELECT full_name FROM owners WHERE issuer = ?").bind(ISSUER).first<{ full_name: string }>();
    expect(name!.full_name).toBe("New Name");
  });

  it("an undefined verification claim is treated as unverified, never as proof", async () => {
    const db = createTestD1();
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com", emailVerified: true });
    await resolveOwner(db, { issuer: ISSUER, subject: SUBJECT, email: "a@x.com" });
    expect((await flag(db)).verified).toBe(0);
  });
});
