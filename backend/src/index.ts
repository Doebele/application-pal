import "./sidecar-polyfill.js";
import { buildSchoolCv, normalizeCvData, schoolCvChecks, schoolCvText, type CvLang, type ProfileIn } from "./school-cv.js";
import { schoolCvPdf } from "./school-cv-pdf.js";
import { suggestTrades } from "./career.js";
import { agendaIcs, buildAgenda, detectDeadline, isIsoDate, type AgendaApp } from "./school-dates.js";
import { durationMinutes, isListUrl, parsePlace, regionMatch, sourceHints, type Place, type SourceHints } from "./job-sources.js";
import { normalizeKind, isSchoolKind, detectApplicationKind, detectApprenticeship, salutationPrompt, schoolLeaverRules, schoolLeaverReviewNote, parseSchoolProfile, formatSchoolProfile, formatSchoolAnswers, schoolAnglesTask, normalizeTest, schoolLetterChecks, checksForPrompt, SCHOOL_TEST_EXTRACT_PROMPT, stageTasksFor, SCHOOL_STAGE_TASKS, normalizeDebrief, debriefNotes, upsertTasterExperience, letterSimilarity, SIMILAR_LETTER_THRESHOLD, type SchoolAnswers, type SchoolTest } from "./letter-kinds.js";
import { parseModelJson, ModelJsonError } from "./ai-json.js";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { zValidator } from "@hono/zod-validator";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import {
  AI_SECRET_FIELDS, AI_SECRET_PROVIDERS, type AiSecretProvider, type UserSettingsResponse, type DesktopProfile, type AuthMode,
  applicationImportRequestSchema,
  applicationInsertSchema,
  applicationPatchSchema,
  kbIngestUrlRequestSchema,
  applicationDocumentInsertSchema,
  applicationDocumentPatchSchema,
  applicationActivityInsertSchema,
  applicationContactInsertSchema,
  applicationContactPatchSchema,
  applicationTaskInsertSchema,
  applicationTaskPatchSchema,
  applicationTasks,
  userProfileInsertSchema,
  userDocumentInsertSchema,
  userDocumentPatchSchema,
  applications,
  applicationDocuments,
  applicationActivities,
  applicationContacts,
  userProfile,
  userDocuments,
  googleOAuthTokens,
  kbCompanies,
  kbRoles,
  kbSources,
  kbInsights,
  applicationStageEnum,
  stubDocumentResponseSchema,
  users,
  webauthnCredentials,
  passwordResetTokens,
  invites,
  cvVersions,
  cvDocumentSchema,
  linkedinConnections,
  linkedinVersions,
  linkedInProfileSchema,
  linkedInStateSchema,
  LINKEDIN_LANGS,
  type LinkedInProfile,
  type LinkedInState,
  type LinkedInLang,
  CV_LANGUAGES,
  type CvDocument,
  type AiConfig,
  type UserDocument,
  type CvLanguage,
  COMPAT_PROVIDERS, isCompatProvider, type CompatProviderId,
} from "@application-pal/shared";
import { PDFParse } from "pdf-parse";
import {
  RAV_SHEET, RAV_COL_WIDTHS_PX, RAV_VALIDATION_COLUMNS, RAV_LANGS,
  detectSheetLang, planRavWrite, isRavPlaceholderRow, sortRavApplications, ravRow, ravDate, ravMonthKey,
  type RavLang, type RavApplication, type RavContact
} from "./rav.js";
import { detectCvLang, normalizeParsedCv, verbatimWarnings, cvStats, CV_IMPORT_SYSTEM_PROMPT } from "./cv.js";
import { runCvCheck, cvJudgePrompt, cvJudgeInput, normalizeJudgement, type CvCheckResult, type LlmJudgement, type UiLang } from "./cv-rules.js";
import { analyzePdfLayout, type LayoutFacts } from "./cv-layout.js";
import {
  LINKEDIN_AUTH_URL, LINKEDIN_TOKEN_URL, LINKEDIN_DEFAULT_SCOPE, LINKEDIN_SCOPES, SNAPSHOT_DOMAINS, LinkedInAuthError,
  fetchSnapshot, fetchSnapshotDomain, normalizeSnapshot, rawForStorage, profileFingerprint, profileStats,
  snapshotFromZip, type Snapshot,
} from "./linkedin.js";
import { runLinkedInCheck, profileLang, type LiLlmJudgement, type LiCheckResult } from "./linkedin-rules.js";
import {
  type LiHeadlineVariant, liJudgePrompt, liJudgeInput, normalizeLiJudgement, LI_IMPORT_SYSTEM_PROMPT, normalizeImportedProfile, liVerbatimWarnings,
  type LiJudgeExtras,
} from "./linkedin-llm.js";
import {
  LI_GEN_PARTS, liGenInput, wrongLangTexts, liHeadlineFixPrompt, liHeadlineFixInput, applyHeadlineFix, headlineLenWarnings, draftTranslationPayload, applyDraftTranslation, liTranslatePrompt, liPositioningPrompt, liIntroPrompt, liPositionsPrompt, liSkillsPrompt, liActivityPrompt,
  normalizePositioning, normalizeIntro, normalizePositionsAnswer, normalizeSkillsAnswer, normalizeActivityAnswer,
  initialDraftProfile, applyDraftParts, emptyDraftRaw, placeholderCount, type LiDraftRaw, type LiGenPart,
} from "./linkedin-gen.js";
import { liSourceSuggestions, liSourceFactsText, type LiSourceSuggestions } from "./linkedin-sources.js";
import { buildLiChecklist } from "./linkedin-checklist.js";
import { unzipSync } from "fflate";
import { and, asc, desc, eq, gte, ilike, inArray, lte, ne, or, isNull, lt, getTableColumns, type SQL, type Table } from "drizzle-orm";
import { ZodError } from "zod";
import { db, closeDb } from "./db.js";
import { aiKey, requestCtx, encryptSecrets, decryptSecrets, secretFlags, masterKey, type AiSecrets } from "./secrets.js";
import { env, KB_BASE_PATH } from "./env.js";

const app = new Hono();

// ─── Desktop sidecar guard ───────────────────────────────────
// In the desktop app the backend listens on 127.0.0.1, where any local program
// could reach it. The Tauri shell passes a random DESKTOP_TOKEN and opens
// /__desktop/enter?token=… once; that sets an httpOnly cookie, and every other
// request without the cookie is refused. Unset (web/Docker) = no guard.
if (env.DESKTOP_TOKEN) {
  const expected = Buffer.from(env.DESKTOP_TOKEN);
  const same = (v: string | undefined) => !!v && v.length === expected.length && crypto.timingSafeEqual(Buffer.from(v), expected);
  app.get("/__desktop/enter", (c) => {
    if (!same(c.req.query("token"))) return c.text("Forbidden", 403);
    // Lax, not Strict: the first navigation comes from the tauri:// loading page (another origin),
    // and WKWebView drops Strict cookies on the redirect that follows.
    setCookie(c, "desktop_token", env.DESKTOP_TOKEN, { httpOnly: true, sameSite: "Lax", path: "/" });
    return c.redirect("/", 302);
  });
  app.use("*", async (c, next) => {
    if (c.req.path === "/__desktop/enter" || c.req.path === "/health") return next();
    // Google's loopback redirect arrives in the system browser, which has no cookie.
    // It is only accepted with a pending single-use `state` (checked in the route).
    if (c.req.path === "/api/google/callback" && c.req.query("state")) return next();
    // Same for the Drive picker page opened in the system browser: only with a pending session id.
    if ((c.req.path === "/api/google/picker-page" || c.req.path === "/api/google/picker-result") && c.req.query("s")) return next();
    if (!same(getCookie(c, "desktop_token"))) return c.text("Forbidden", 403);
    return next();
  });
}

// ─── JWT Secret (auto-generate if not set in env) ─────────────
let _jwtSecret: string | null = null;
function getJwtSecret(): string {
  if (_jwtSecret) return _jwtSecret;
  if (env.JWT_SECRET) { _jwtSecret = env.JWT_SECRET; return _jwtSecret; }
  // Auto-generate and cache in memory (persists until container restart)
  _jwtSecret = crypto.randomBytes(32).toString("hex");
  console.warn("[auth] JWT_SECRET not set — generated ephemeral secret. Sessions will reset on container restart. Set JWT_SECRET in .env for persistence.");
  return _jwtSecret;
}

// ─── Auth helpers ─────────────────────────────────────────────
const SESSION_TIMEOUT_SECONDS: Record<string, number> = {
  "15m": 900, "1h": 3600, "6h": 21600,
  "24h": 86400, "7d": 604800, "30d": 2592000
};

function issueTokens(c: Parameters<typeof setCookie>[0], userId: string, rememberMe = false, accessTimeout = "15m"): string {
  const maxAge = SESSION_TIMEOUT_SECONDS[accessTimeout] ?? 900;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const access  = jwt.sign({ userId }, getJwtSecret(), { expiresIn: accessTimeout } as any);
  const refreshExpiry = rememberMe ? "90d" : "1d";
  // Include rememberMe in the refresh token payload so silent refresh can preserve it
  const refresh = jwt.sign({ userId, rememberMe }, getJwtSecret(), { expiresIn: refreshExpiry });
  const secure  = env.APP_URL.startsWith("https");
  setCookie(c, "access_token",  access,  { httpOnly: true, sameSite: "Lax", path: "/", secure, maxAge });
  setCookie(c, "refresh_token", refresh, { httpOnly: true, sameSite: "Lax", path: "/", secure, ...(rememberMe ? { maxAge: 60 * 60 * 24 * 90 } : {}) });
  return refresh;
}

/**
 * The signed-in user of this request, or null. Refreshes silently via the refresh token
 * when the access token is invalid — or already gone: its cookie expires together with
 * the token, so an idle tab sends none. A 401 makes the frontend jump to /setup and back.
 */
async function sessionUserId(c: Parameters<typeof issueTokens>[0]): Promise<string | null> {
  const token = getCookie(c, "access_token");
  if (token) {
    try { return (jwt.verify(token, getJwtSecret()) as { userId: string }).userId; } catch { /* try refresh */ }
  }
  const refresh = getCookie(c, "refresh_token");
  if (!refresh) return null;
  try {
    const rp = jwt.verify(refresh, getJwtSecret()) as { userId: string; rememberMe?: boolean };
    issueTokens(c, rp.userId, rp.rememberMe === true, await getSessionTimeout(rp.userId));
    return rp.userId;
  } catch { return null; }
}

function getUserId(c: Parameters<typeof issueTokens>[0]): string {
  return c.get("userId" as never) as string;
}

async function getSessionTimeout(userId?: string): Promise<string> {
  const where = userId ? eq(userProfile.userId, userId) : undefined;
  const [p] = where
    ? await db.select({ sessionTimeout: userProfile.sessionTimeout }).from(userProfile).where(where).limit(1)
    : await db.select({ sessionTimeout: userProfile.sessionTimeout }).from(userProfile).limit(1);
  return p?.sessionTimeout ?? "15m";
}

function clearTokens(c: Parameters<typeof deleteCookie>[0]) {
  deleteCookie(c, "access_token",  { path: "/" });
  deleteCookie(c, "refresh_token", { path: "/" });
}

async function sendOtpEmail(to: string, code: string) {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    console.warn("[auth] SMTP not configured — OTP code:", code);
    return;
  }
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST, port: env.SMTP_PORT, secure: false,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS }
  });
  await transport.sendMail({
    from: env.SMTP_USER,
    to,
    subject: "Application Pal — Passwort zurücksetzen",
    text: `Dein Code: ${code}\n\nGültig für 15 Minuten.`,
    html: `<p>Dein Code: <strong style="font-size:24px;letter-spacing:4px">${code}</strong></p><p>Gültig für 15 Minuten.</p>`
  });
}

// In-memory store for WebAuthn challenges (keyed by user id or "login")
const webauthnChallenges = new Map<string, string>();

// ─── Auth Middleware ──────────────────────────────────────────
// Runs the rest of the request with the user's decrypted API keys in scope (see secrets.ts).
// Only for non-GET requests — every AI call is a POST.
async function withUserCtx(method: string, userId: string, next: () => Promise<void>) {
  let secrets: AiSecrets = {};
  if (method !== "GET" && masterKey()) {
    const [p] = await db.select({ s: userProfile.aiSecrets }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
    secrets = decryptSecrets(p?.s);
  }
  return requestCtx.run({ userId, secrets }, next);
}

app.use("/api/*", async (c, next) => {
  const p = c.req.path;
  // Public routes: auth endpoints + google/linkedin OAuth callbacks + health
  if (p.startsWith("/api/auth/") || p === "/api/google/callback" || p === "/api/linkedin/callback" || p === "/health"
      || (IS_DESKTOP && (p === "/api/google/picker-page" || p === "/api/google/picker-result"))) {
    return next();
  }
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  c.set("userId" as never, userId);
  return withUserCtx(c.req.method, userId, next);
});

// ─── Auth Routes ──────────────────────────────────────────────

// Check if first-run setup is needed; `mode: "desktop"` switches the login screen to the profile picker.
app.get("/api/auth/status", async (c) => {
  const [u] = await db.select({ id: users.id }).from(users).limit(1);
  // osLang: the login screen of the desktop app speaks the OS language (profiles then use their own).
  return c.json({ setup: !!u, mode: env.APP_MODE, ...(env.OS_LANG ? { osLang: env.OS_LANG } : {}) });
});

const ME_FIELDS = { id: users.id, email: users.email, displayName: users.displayName, authMode: users.authMode };
function meBody(u: { id: string; email: string; displayName: string | null; authMode: string }) {
  return { id: u.id, email: u.email, name: u.displayName || u.email, authMode: u.authMode as AuthMode, mode: env.APP_MODE };
}

// ─── Desktop profiles (APP_MODE=desktop) ─────────────────────
// Several family members share one Mac: a profile picker instead of e-mail login,
// and each profile chooses its own protection: password, PIN or none.
// PIN/none are refused in web mode — there the server is reachable by others.
const PIN_RE = /^\d{4,8}$/;
function validateSecret(mode: AuthMode, secret: string | undefined): string | null {
  if (mode === "none") return null;
  if (mode === "pin") return secret && PIN_RE.test(secret) ? null : "PIN: 4–8 Ziffern";
  return secret && secret.length >= 8 ? null : "Passwort: mindestens 8 Zeichen";
}
function isAuthMode(v: unknown): v is AuthMode { return v === "password" || v === "pin" || v === "none"; }

// Simple brute-force brake per profile: 5 wrong tries → 60 s lock.
const loginFails = new Map<string, { n: number; until: number }>();
function lockedFor(id: string): number {
  const f = loginFails.get(id);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
}
function noteFail(id: string) {
  const f = loginFails.get(id) ?? { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) { f.n = 0; f.until = Date.now() + 60_000; }
  loginFails.set(id, f);
}

app.get("/api/auth/profiles", async (c) => {
  if (env.APP_MODE !== "desktop") return c.json({ error: "Nur in der Desktop-App" }, 404);
  const rows = await db.select(ME_FIELDS).from(users).orderBy(users.createdAt);
  return c.json(rows.map((u): DesktopProfile => ({ id: u.id, name: u.displayName || u.email, authMode: u.authMode as AuthMode })));
});

app.post("/api/auth/profiles", async (c) => {
  if (env.APP_MODE !== "desktop") return c.json({ error: "Nur in der Desktop-App" }, 404);
  const { name, authMode, secret, email } = await c.req.json<{ name?: string; authMode?: AuthMode; secret?: string; email?: string }>();
  const displayName = (name ?? "").trim();
  if (!displayName || displayName.length > 60) return c.json({ error: "Name fehlt (max. 60 Zeichen)" }, 400);
  const mode: AuthMode = isAuthMode(authMode) ? authMode : "none";
  const bad = validateSecret(mode, secret);
  if (bad) return c.json({ error: bad }, 400);
  // users.email is unique and required; a profile without e-mail gets a local placeholder.
  const mail = (email ?? "").trim().toLowerCase() || `profil-${crypto.randomBytes(5).toString("hex")}@profile.local`;
  const [dup] = await db.select({ id: users.id }).from(users).where(eq(users.email, mail)).limit(1);
  if (dup) return c.json({ error: "E-Mail bereits vergeben" }, 409);
  const passwordHash = mode === "none" ? null : await bcrypt.hash(secret!, 12);
  const [user] = await db.insert(users).values({ email: mail, passwordHash, displayName, authMode: mode }).returning();
  // uiSettings without synced keys = new account → client starts from defaults instead of
  // copying the previous profile's local state (null = pre-M1 account to migrate).
  // `onboarding: "pending"` opens the setup wizard after the first login (M3).
  // A new profile starts in the OS language (de/en/fr, else en), like the login screen.
  await db.insert(userProfile).values({
    userId: user.id, name: displayName, uiSettings: JSON.stringify({ onboarding: "pending" }),
    ...(env.OS_LANG ? { uiLanguage: env.OS_LANG } : {}),
  }).onConflictDoNothing();
  issueTokens(c, user.id, true, await getSessionTimeout(user.id));
  return c.json(meBody(user), 201);
});

app.post("/api/auth/profile-login", async (c) => {
  if (env.APP_MODE !== "desktop") return c.json({ error: "Nur in der Desktop-App" }, 404);
  const { id, secret } = await c.req.json<{ id?: string; secret?: string }>();
  if (!id) return c.json({ error: "Profil fehlt" }, 400);
  const wait = lockedFor(id);
  if (wait) return c.json({ error: `Zu viele Versuche — bitte ${wait} s warten`, retryAfter: wait }, 429);
  const [user] = await db.select({ ...ME_FIELDS, passwordHash: users.passwordHash }).from(users).where(eq(users.id, id)).limit(1);
  if (!user) return c.json({ error: "Profil nicht gefunden" }, 404);
  if (user.authMode !== "none") {
    const ok = !!secret && !!user.passwordHash && await bcrypt.compare(secret, user.passwordHash);
    if (!ok) { noteFail(id); return c.json({ error: user.authMode === "pin" ? "Falsche PIN" : "Falsches Passwort" }, 401); }
  }
  loginFails.delete(id);
  issueTokens(c, user.id, true, await getSessionTimeout(user.id));
  return c.json(meBody(user));
});

// Public: list all registered user emails (for user-picker on login/switch screen)
app.get("/api/auth/users", async (c) => {
  const rows = await db.select({ email: users.email }).from(users).orderBy(users.email);
  return c.json(rows.map(r => ({ email: r.email })));
});

// First-run or invited: create a user account
app.post("/api/auth/setup", async (c) => {
  const { email, password, rememberMe, inviteToken } = await c.req.json<{
    email: string; password: string; rememberMe?: boolean; inviteToken?: string;
  }>();

  if (!email || !password || password.length < 8) {
    return c.json({ error: "E-Mail und Passwort (min. 8 Zeichen) erforderlich" }, 400);
  }

  // First user (no users exist yet) can always register
  const [existingAny] = await db.select({ id: users.id }).from(users).limit(1);
  if (existingAny) {
    // Subsequent users: require invite token
    if (!inviteToken) return c.json({ error: "Invite-Token erforderlich" }, 403);
    const [invite] = await db.select().from(invites).where(eq(invites.token, inviteToken)).limit(1);
    if (!invite) return c.json({ error: "Ungültiger Invite-Token" }, 403);
    if (invite.used) return c.json({ error: "Invite-Token bereits verwendet" }, 403);
    if (invite.expiresAt && new Date(invite.expiresAt) < new Date()) return c.json({ error: "Invite-Token abgelaufen" }, 403);
    if (invite.email && invite.email.toLowerCase() !== email.toLowerCase()) return c.json({ error: "Invite-Token gilt nicht für diese E-Mail" }, 403);
    // Mark invite as used
    await db.update(invites).set({ used: true }).where(eq(invites.id, invite.id));
  }

  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
  if (existing) return c.json({ error: "E-Mail bereits registriert" }, 409);

  const passwordHash = await bcrypt.hash(password, 12);
  const [user] = await db.insert(users).values({ email: email.toLowerCase().trim(), passwordHash }).returning();
  // Create empty profile for new user ("{}" = start from default settings, see settingsSync)
  await db.insert(userProfile).values({ userId: user.id, uiSettings: "{}" }).onConflictDoNothing();
  const timeout = await getSessionTimeout(user.id);
  const refreshToken = issueTokens(c, user.id, rememberMe === true, timeout);
  return c.json({ email: user.email, ...(rememberMe ? { autoLoginToken: refreshToken } : {}) });
});

// ─── Invite management ───────────────────────────────────────

// List invites created by current user
app.get("/api/invites", async (c) => {
  const userId = getUserId(c);
  const rows = await db.select().from(invites).where(eq(invites.createdBy, userId)).orderBy(desc(invites.createdAt));
  return c.json(rows);
});

// Create invite
app.post("/api/invites", async (c) => {
  const userId = getUserId(c);
  const { email, expiresInDays = 7 } = await c.req.json<{ email?: string; expiresInDays?: number }>();
  const token = crypto.randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
  const [invite] = await db.insert(invites).values({ token, email: email ?? null, expiresAt, createdBy: userId }).returning();
  return c.json(invite, 201);
});

// Delete invite
app.delete("/api/invites/:id", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  await db.delete(invites).where(and(eq(invites.id, id), eq(invites.createdBy, userId)));
  return c.json({ ok: true });
});

// Login with email + password
app.post("/api/auth/login", async (c) => {
  const { email, password, rememberMe } = await c.req.json<{ email: string; password: string; rememberMe?: boolean }>();
  const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
  if (!user || !user.passwordHash) return c.json({ error: "Ungültige Anmeldedaten" }, 401);
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) return c.json({ error: "Ungültige Anmeldedaten" }, 401);
  const refreshToken = issueTokens(c, user.id, rememberMe === true, await getSessionTimeout(user.id));
  return c.json({ email: user.email, ...(rememberMe ? { autoLoginToken: refreshToken } : {}) });
});

// Auto-login: exchange a stored rememberMe refresh token for a new session (no password needed)
app.post("/api/auth/auto-login", async (c) => {
  const { token } = await c.req.json<{ token: string }>();
  if (!token) return c.json({ error: "Token fehlt" }, 400);
  try {
    const payload = jwt.verify(token, getJwtSecret()) as { userId: string; rememberMe?: boolean };
    const timeout = await getSessionTimeout(payload.userId);
    const newRefresh = issueTokens(c, payload.userId, payload.rememberMe === true, timeout);
    // Return rotated token so frontend can update localStorage
    return c.json({ ok: true, autoLoginToken: newRefresh });
  } catch {
    return c.json({ error: "Token ungültig oder abgelaufen" }, 401);
  }
});

// Logout
app.post("/api/auth/logout", (c) => {
  clearTokens(c);
  return c.json({ ok: true });
});

// Current user
app.get("/api/auth/me", async (c) => {
  // 1. Try access_token
  const token = getCookie(c, "access_token");
  if (token) {
    try {
      const { userId } = jwt.verify(token, getJwtSecret()) as { userId: string };
      const [user] = await db.select(ME_FIELDS).from(users).where(eq(users.id, userId)).limit(1);
      if (user) return c.json(meBody(user));
    } catch { /* expired — fall through to refresh */ }
  }
  // 2. access_token missing/expired → try refresh_token (silent refresh)
  const refresh = getCookie(c, "refresh_token");
  if (refresh) {
    try {
      const rp = jwt.verify(refresh, getJwtSecret()) as { userId: string; rememberMe?: boolean };
      const [user] = await db.select(ME_FIELDS).from(users).where(eq(users.id, rp.userId)).limit(1);
      if (user) {
        const timeout = await getSessionTimeout(rp.userId);
        issueTokens(c, rp.userId, rp.rememberMe === true, timeout);
        return c.json(meBody(user));
      }
    } catch { /* refresh invalid or expired */ }
  }
  return c.json({ error: "Unauthorized" }, 401);
});

// Refresh access token
app.post("/api/auth/refresh", async (c) => {
  const refresh = getCookie(c, "refresh_token");
  if (!refresh) return c.json({ error: "Unauthorized" }, 401);
  try {
    const { userId } = jwt.verify(refresh, getJwtSecret()) as { userId: string };
    issueTokens(c, userId, false, await getSessionTimeout(userId));
    return c.json({ ok: true });
  } catch {
    return c.json({ error: "Unauthorized" }, 401);
  }
});

// Forgot password — send OTP
app.post("/api/auth/forgot-password", async (c) => {
  const { email } = await c.req.json<{ email: string }>();
  const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
  // Always return ok to not reveal if email exists
  if (!user) return c.json({ ok: true });
  // Expire old tokens for this user
  await db.delete(passwordResetTokens).where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)));
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);
  await db.insert(passwordResetTokens).values({ userId: user.id, code: codeHash, expiresAt });
  await sendOtpEmail(user.email, code);
  return c.json({ ok: true });
});

// Reset password with OTP
app.post("/api/auth/reset-password", async (c) => {
  const { email, code, newPassword } = await c.req.json<{ email: string; code: string; newPassword: string }>();
  if (!newPassword || newPassword.length < 8) return c.json({ error: "Passwort zu kurz (min. 8 Zeichen)" }, 400);
  const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase().trim())).limit(1);
  if (!user) return c.json({ error: "Ungültiger Code" }, 400);
  const [token] = await db.select().from(passwordResetTokens)
    .where(and(eq(passwordResetTokens.userId, user.id), eq(passwordResetTokens.used, false)))
    .orderBy(desc(passwordResetTokens.createdAt)).limit(1);
  if (!token || token.expiresAt < new Date()) return c.json({ error: "Code abgelaufen" }, 400);
  const valid = await bcrypt.compare(code, token.code);
  if (!valid) return c.json({ error: "Ungültiger Code" }, 400);
  const passwordHash = await bcrypt.hash(newPassword, 12);
  await db.update(users).set({ passwordHash }).where(eq(users.id, user.id));
  await db.update(passwordResetTokens).set({ used: true }).where(eq(passwordResetTokens.id, token.id));
  return c.json({ ok: true });
});

// Change password (while logged in)
app.post("/api/auth/change-password", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const { currentPassword, newPassword } = await c.req.json<{ currentPassword: string; newPassword: string }>();
  if (!newPassword || newPassword.length < 8) return c.json({ error: "Neues Passwort muss min. 8 Zeichen haben" }, 400);
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || !user.passwordHash) return c.json({ error: "Kein Passwort hinterlegt" }, 400);
  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) return c.json({ error: "Aktuelles Passwort falsch" }, 401);
  await db.update(users).set({ passwordHash: await bcrypt.hash(newPassword, 12) }).where(eq(users.id, userId));
  return c.json({ ok: true });
});

// ─── WebAuthn / Passkey Routes ────────────────────────────────
const RP_NAME = "Application Pal";
// Product name shown to users: the desktop app is "Apply-Pal" (Google OAuth brand), web stays "Application-Pal".
const APP_NAME = env.APP_MODE === "desktop" ? "Apply-Pal" : "Application-Pal";
function getRpId(): string {
  try { return new URL(env.APP_URL).hostname; } catch { return "localhost"; }
}

// Generate registration options
app.get("/api/auth/webauthn/register-options", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return c.json({ error: "Unauthorized" }, 401);
  const existingCreds = await db.select().from(webauthnCredentials).where(eq(webauthnCredentials.userId, userId));
  const options = await generateRegistrationOptions({
    rpName: RP_NAME, rpID: getRpId(),
    userName: user.email, userDisplayName: user.email,
    excludeCredentials: existingCreds.map(c => ({ id: c.credentialId, type: "public-key" as const })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" }
  });
  webauthnChallenges.set(userId, options.challenge);
  return c.json(options);
});

// Complete registration
app.post("/api/auth/webauthn/register", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const { response, deviceName } = await c.req.json<{ response: RegistrationResponseJSON; deviceName?: string }>();
  const challenge = webauthnChallenges.get(userId);
  if (!challenge) return c.json({ error: "Challenge abgelaufen" }, 400);
  try {
    const verification = await verifyRegistrationResponse({
      response, expectedChallenge: challenge,
      expectedOrigin: env.APP_URL, expectedRPID: getRpId(),
      requireUserVerification: false   // allow authenticators without biometric UV
    });
    if (!verification.verified || !verification.registrationInfo) return c.json({ error: "Verifizierung fehlgeschlagen" }, 400);
    const { credential } = verification.registrationInfo;
    await db.insert(webauthnCredentials).values({
      userId, deviceName: deviceName ?? null,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64"),
      counter: credential.counter
    });
    webauthnChallenges.delete(userId);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: "Registrierung fehlgeschlagen: " + String(err) }, 400);
  }
});

// Generate login options
app.get("/api/auth/webauthn/login-options", async (c) => {
  const options = await generateAuthenticationOptions({
    rpID: getRpId(), userVerification: "preferred"
  });
  webauthnChallenges.set("login", options.challenge);
  return c.json(options);
});

// Complete login with passkey
app.post("/api/auth/webauthn/login", async (c) => {
  const { response } = await c.req.json<{ response: AuthenticationResponseJSON }>();
  const challenge = webauthnChallenges.get("login");
  if (!challenge) return c.json({ error: "Challenge abgelaufen" }, 400);
  const [cred] = await db.select().from(webauthnCredentials).where(eq(webauthnCredentials.credentialId, response.id)).limit(1);
  if (!cred) return c.json({ error: "Passkey nicht gefunden" }, 404);
  try {
    const verification = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge,
      expectedOrigin: env.APP_URL, expectedRPID: getRpId(),
      requireUserVerification: false,  // allow authenticators without biometric UV
      credential: {
        id: cred.credentialId,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, "base64")),
        counter: cred.counter
      }
    });
    if (!verification.verified) return c.json({ error: "Passkey-Verifizierung fehlgeschlagen" }, 401);
    await db.update(webauthnCredentials).set({ counter: verification.authenticationInfo.newCounter }).where(eq(webauthnCredentials.id, cred.id));
    issueTokens(c, cred.userId, false, await getSessionTimeout(cred.userId));
    webauthnChallenges.delete("login");
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: "Anmeldung fehlgeschlagen: " + String(err) }, 400);
  }
});

// List credentials
app.get("/api/auth/webauthn/credentials", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const creds = await db.select({ id: webauthnCredentials.id, deviceName: webauthnCredentials.deviceName, createdAt: webauthnCredentials.createdAt })
    .from(webauthnCredentials).where(eq(webauthnCredentials.userId, userId)).orderBy(desc(webauthnCredentials.createdAt));
  return c.json(creds);
});

// Delete credential
app.delete("/api/auth/webauthn/credentials/:credId", async (c) => {
  const userId = await sessionUserId(c);
  if (!userId) return c.json({ error: "Unauthorized" }, 401);
  const credId = c.req.param("credId");
  await db.delete(webauthnCredentials).where(and(eq(webauthnCredentials.id, credId), eq(webauthnCredentials.userId, userId)));
  return c.json({ ok: true });
});

// ─── Stage Task Templates ─────────────────────────────────────
const STAGE_TASK_TEMPLATES: Record<string, string[]> = {
  import_validating: [
    "Relevanz abklären",
    "Checks durchführen",
    "LinkedIn Profil überprüfen",
    "Beschreibung formatieren",
    "Stellenbeschreibung vollständig erfasst",
    "KI Match Score ausgeführt",
    "Relevanz entschieden"
  ],
  preparing_cv: [
    "Master-CV aktualisiert",
    "Relevante Erfahrungen identifiziert",
    "CV-Dokument erstellt",
    "Formatierung geprüft"
  ],
  preparing_letter: [
    "Anschreiben-Entwurf erstellt",
    "Auf Unternehmen personalisiert",
    "Rechtschreibung kontrolliert",
    "Länge angemessen (max. 1 Seite)"
  ],
  application_sent: [
    "Bewerbung vollständig eingereicht",
    "Bestätigung erhalten",
    "Follow-up-Termin gesetzt",
    "HR-Kontakt notiert"
  ],
  pending: [
    "Unternehmenswebseite analysiert",
    "Glassdoor-Bewertungen geprüft",
    "LinkedIn-Profile der Kontakte angeschaut",
    "Aktuelle News zum Unternehmen gelesen"
  ],
  interview_1: [
    "Logistik bestätigt (Zeit / Ort / Format)",
    "Unterlagen vorbereitet",
    "Rollenspezifische Fragen vorbereitet",
    "STAR-Beispiele aus Erfahrungen notiert",
    "Eigene Rückfragen formuliert"
  ],
  interview_2: [
    "Learnings aus Interview 1 notiert",
    "Gehaltsverhandlung vorbereitet",
    "Referenzen bereit",
    "Fortgeschrittene Fachfragen recherchiert"
  ],
  rejected: [
    "Absage-Grund (falls bekannt) notiert",
    "Learnings für nächste Bewerbungen festgehalten"
  ],
  accepted: [
    "Vertragsdetails geprüft",
    "Startdatum bestätigt",
    "Andere laufende Bewerbungen informiert",
    "Absagen für andere Stellen vorbereitet"
  ]
};

async function initTasksForStage(applicationId: string, stage: string): Promise<void> {
  const [appRow] = await db.select({ kind: applications.applicationKind }).from(applications).where(eq(applications.id, applicationId)).limit(1);
  const templates = stageTasksFor(normalizeKind(appRow?.kind), stage, STAGE_TASK_TEMPLATES);
  if (!templates?.length) return;
  // Check which default tasks for this stage already exist (avoid duplicates)
  const existing = await db.select({ title: applicationTasks.title })
    .from(applicationTasks)
    .where(and(eq(applicationTasks.applicationId, applicationId), eq(applicationTasks.stage, stage), eq(applicationTasks.isDefault, true)));
  const existingTitles = new Set(existing.map((t) => t.title));
  const newTasks = templates
    .filter((t) => !existingTitles.has(t))
    .map((title, i) => ({ applicationId, stage, title, sortOrder: i, isDefault: true }));
  if (newTasks.length > 0) {
    await db.insert(applicationTasks).values(newTasks);
  }
}

/**
 * After a kind change: removes the current stage's default tasks that are still open and no
 * longer in the new kind's list, then adds the new kind's defaults. Ticked tasks stay.
 */
async function swapDefaultTasks(applicationId: string, stage: string): Promise<void> {
  const [appRow] = await db.select({ kind: applications.applicationKind }).from(applications).where(eq(applications.id, applicationId)).limit(1);
  const keep = new Set(stageTasksFor(normalizeKind(appRow?.kind), stage, STAGE_TASK_TEMPLATES));
  const allDefaults = new Set([...Object.values(STAGE_TASK_TEMPLATES).flat(), ...Object.values(SCHOOL_STAGE_TASKS).flatMap(k => Object.values(k).flat())]);
  const rows = await db.select().from(applicationTasks)
    .where(and(eq(applicationTasks.applicationId, applicationId), eq(applicationTasks.stage, stage), eq(applicationTasks.isDefault, true)));
  const drop = rows.filter(r => !r.done && !keep.has(r.title) && allDefaults.has(r.title)).map(r => r.id);
  if (drop.length) await db.delete(applicationTasks).where(inArray(applicationTasks.id, drop));
  await initTasksForStage(applicationId, stage);
}

const roleKeywords = [
  "entwickler",
  "developer",
  "software engineer",
  "ux",
  "ui",
  "designer",
  "product design",
  "frontend",
  "backend",
  "full stack",
  "data",
  "analyst",
  "intern"
];

const locationPattern =
  /(?:Standort|Location|in)\s*:?\s*([A-ZÄÖÜ][A-Za-zÄÖÜäöüß -]{2,40})/;
// No /i flag so [A-ZÄÖÜ] stays uppercase-only; no \s so newlines can't bleed in
const companyPattern =
  /(?:Firma|Unternehmen|Company|Arbeitgeber|firma|unternehmen|company|arbeitgeber)\s*:?\s*([A-ZÄÖÜ][A-Za-zÄÖÜäöüß0-9&., -]{2,60})/;

const namedEntityPattern =
  /\b([A-ZÄÖÜ][A-Za-zÄÖÜäöüß0-9&.-]{2,}(?:[ \t]+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß0-9&.-]{2,}){0,3})\b/;

const stageTriggersAppliedAt = new Set(["application_sent"]);

// ─── Work-type tag detection ──────────────────────────────────────────────────
function pickWorkTags(text: string): string[] {
  const tags: string[] = [];

  // Work location — mutually exclusive (Hybrid > Remote > On-site)
  const isRemote = /\b(remote|homeoffice|home[ -]office|work from home|wfh|dezentral)\b/i.test(text);
  const isHybrid = /\b(hybrid|hybrides?\s+arbeiten|teilweise\s+remote|remote.*flexibel|flexibel.*remote)\b/i.test(text);
  const isOnsite = /\b(vor[ -]ort|on[ -]?site|onsite|in[ -]?office|präsenz(?:arbeit)?|im\s+büro)\b/i.test(text);

  if (isHybrid)      tags.push("Hybrid");
  else if (isRemote) tags.push("Remote");
  else if (isOnsite) tags.push("On-site");

  // Work time — "80-100%", "80%", "60%", etc.
  const VALID_PCTS = new Set([40, 50, 60, 70, 80, 90, 100]);

  // Try range first: "80-100%"
  const rangeMatch = text.match(/\b(\d{2,3})\s*[–\-]\s*(\d{2,3})\s*%/);
  if (rangeMatch) {
    const lo = parseInt(rangeMatch[1]);
    const hi = parseInt(rangeMatch[2]);
    if (VALID_PCTS.has(lo) || VALID_PCTS.has(hi)) {
      tags.push(`${rangeMatch[1]}–${rangeMatch[2]}%`); // en-dash for display
    }
  }

  // Single percentage if no range found
  if (!tags.some((t) => t.includes("%"))) {
    const singles = text.matchAll(/\b(\d{2,3})\s*%/g);
    for (const m of singles) {
      const num = parseInt(m[1]);
      if (VALID_PCTS.has(num)) { tags.push(`${num}%`); break; }
    }
  }

  // Vollzeit / Fulltime fallback if no % found
  if (!tags.some((t) => t.includes("%"))) {
    if (/\b(vollzeit|full[- ]?time|fulltime)\b/i.test(text)) tags.push("100%");
  }

  return tags;
}

/** Standard pensum values used in dropdowns */
const PENSUM_OPTIONS = ["100%", "80–100%", "80%", "60–80%", "60%", "50%", "40%"];

/** Normalise a raw percentage string to the nearest standard pensum option */
/** Returns a language instruction to prepend/append to AI system prompts. */
function langPrompt(lang: string | null | undefined): string {
  return lang === "en"
    ? "IMPORTANT: Write ALL output strictly in English, regardless of the language of the instructions below."
    : "WICHTIG: Verfasse die GESAMTE Ausgabe ausschliesslich auf Deutsch, unabhängig von der Sprache der nachfolgenden Anweisungen.";
}

function normalisePensum(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(/[-]/, "–"); // normalise dash to en-dash
  // exact match (case-insensitive)
  const match = PENSUM_OPTIONS.find(o => o.replace(/–/g, "-").toLowerCase() === cleaned.replace(/–/g, "-").toLowerCase());
  if (match) return match;
  return raw.trim();
}

/** Detect work pensum (percentage) from raw job posting text */
function detectJobType(text: string): string | null {
  // Range first: "80-100%", "60–80%", "80 - 100%"
  const rangeMatch = text.match(/\b(\d{2,3})\s*[–\-]\s*(\d{2,3})\s*%/);
  if (rangeMatch) {
    const lo = parseInt(rangeMatch[1]);
    const hi = parseInt(rangeMatch[2]);
    if (lo >= 40 && hi <= 100) return normalisePensum(`${lo}–${hi}%`);
  }
  // Single percentage: "80%", "100 %"
  const singleMatches = [...text.matchAll(/\b(\d{2,3})\s*%/g)];
  for (const m of singleMatches) {
    const pct = parseInt(m[1]);
    if (pct >= 40 && pct <= 100) return normalisePensum(`${pct}%`);
  }
  // Keyword fallback
  if (/\b(vollzeit|full[- ]?time|fulltime)\b/i.test(text)) return "100%";
  if (/\b(teilzeit|part[- ]?time)\b/i.test(text)) return null; // no specific % → leave empty
  return null;
}

/** Detect work model from raw text */
function detectWorkModel(text: string): string | null {
  if (/\b(hybrid|hybrides?\s+arbeiten|teilweise\s+remote|remote.*flexibel|flexibel.*remote)\b/i.test(text)) return "hybrid";
  if (/\b(remote|homeoffice|home[- ]office|work from home|wfh|dezentral)\b/i.test(text)) return "remote";
  if (/\b(vor[- ]?ort|on[- ]?site|onsite|in[- ]?office|präsenz(?:arbeit)?|im\s+büro)\b/i.test(text)) return "onsite";
  return null;
}

/** Detect contract type from raw text */
function detectContractType(text: string): string | null {
  if (/\b(unbefristet|permanent|unlimited|unbegrenzt|dauerhaft)\b/i.test(text)) return "Unbefristet";
  // Duration patterns: "befristet auf X Monate/Jahre", "X-monatig", "X months"
  const months = text.match(/befristet\s+(?:auf\s+)?(\d+)\s*Monate?/i)
    ?? text.match(/(\d+)[- ]?monatig/i)
    ?? text.match(/(\d+)\s*months?\s+contract/i);
  if (months) {
    const n = parseInt(months[1]);
    if (n === 6)  return "6 Monate";
    if (n === 9)  return "9 Monate";
    if (n === 12) return "12 Monate";
    return `${n} Monate`;
  }
  if (/\b(befristet|limited[- ]term|fixed[- ]term|temporär|temporary)\b/i.test(text)) return "Befristet";
  return null;
}

const extractTextFromHtml = (html: string): string =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

const pickRole = (text: string): string | null => {
  const lines = text.split(/[.!?\n]/).map((line) => line.trim()).filter(Boolean);
  const fromKeyword = lines.find((line) =>
    roleKeywords.some((keyword) => line.toLowerCase().includes(keyword))
  );

  return fromKeyword ?? lines[0] ?? null;
};

const pickCompany = (text: string): string | null => {
  const matched = text.match(companyPattern);
  if (matched?.[1]) return matched[1].trim();
  return text.match(namedEntityPattern)?.[1]?.trim() ?? null;
};

const pickLocation = (text: string): string | null => text.match(locationPattern)?.[1]?.trim() ?? null;

// ─── LLM extraction ───────────────────────────────────────────
const EXTRACTION_PROMPT = `Extract job posting fields. Return ONLY this JSON object, nothing else:
{"company":"<employer name>","role":"<exact job title>","contactPerson":"<contact/recruiter full name or null>","location":"<city or region>","salary":"<range or null>","tags":["<skill1>","<skill2>"],"description":"<2 sentence English summary of responsibilities>","jobType":"<fulltime|parttime|freelance|internship|temporary|null>","workModel":"<onsite|hybrid|remote|null>","contractType":"<Unbefristet|6 Monate|9 Monate|12 Monate|<duration>|null>"}

Rules:
- company: employer name only, e.g. "St. Galler Kantonalbank"
- role: job title only, e.g. "Digital Experience Designer 80-100%"
- contactPerson: the named contact person / recruiter for the application if explicitly stated (e.g. "Ihre Ansprechpartnerin: Frau Maria Muster", "Bei Fragen wenden Sie sich an Herrn Hans Meier"). Full name only, without salutation/title; null if no person is named
- location: city only, e.g. "Sankt Gallen"
- salary: numeric range only or null
- tags: 4-6 skills from the requirements, e.g. ["Figma","UX/UI","Wireframing","Agile"]. Also include work-time if mentioned ("80-100%", "80%", "Fulltime", etc.)
- description: 2 sentences summarizing what the person will do (not company overview, not ratings)
- jobType: work percentage as string: "100%" if Vollzeit/full-time; "80–100%", "80%", "60–80%", "60%", "50%", "40%" if mentioned explicitly; use the exact range or single % from the posting (e.g. "80–100%" for "80-100%"); null if no pensum mentioned
- workModel: "remote" if fully remote/homeoffice; "hybrid" if hybrid/teilweise remote; "onsite" if vor Ort/in-office only; null if not mentioned
- contractType: "Unbefristet" if unbefristet/permanent; specific duration like "6 Monate","9 Monate","12 Monate" if mentioned; null if not mentioned
- IGNORE: ratings, "bewerben" buttons, review scores, company size, revenue data`;

const EXTRACTION_PROMPT_USER_PREFIX = `Extract fields from this job posting:\n\n`;

type LlmExtracted = {
  company: string | null;
  role: string | null;
  contactPerson: string | null;
  location: string | null;
  salary: string | null;
  tags: string[];
  description: string;
  jobType: string | null;
  workModel: string | null;
  contractType: string | null;
};

/** In Docker, localhost points to the container itself. Rewrite to host.docker.internal so LM Studio on the host is reachable. */
// Maps a local-model URL (LM Studio / Ollama) to one reachable from inside the container:
// localhost → host.docker.internal, and a LAN IP (e.g. the Mac's own 192.168.x.x) that the
// container can't reach falls back to host.docker.internal on the same port.
const hostUrlCache = new Map<string, { url: string; at: number }>();
const PRIVATE_HOST = /^(https?:\/\/)(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)(:\d+)?/;

async function isReachable(url: string): Promise<boolean> {
  try { await fetch(url, { signal: AbortSignal.timeout(3_000) }); return true; } catch { return false; }
}

async function resolveHostUrl(url: string): Promise<string> {
  // The desktop sidecar runs on the host itself: localhost is localhost.
  if (env.APP_MODE === "desktop") return url;
  const direct = url.replace(/^(https?:\/\/)localhost(:\d+)?/, "$1host.docker.internal$2");
  const m = direct.match(PRIVATE_HOST);
  if (!m) return direct;
  // ponytail: 5-min cache so a dead LAN IP costs one 3s probe, not one per AI call
  const hit = hostUrlCache.get(direct);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.url;
  let resolved = direct;
  if (!(await isReachable(direct))) {
    const fallback = direct.replace(PRIVATE_HOST, `$1host.docker.internal${m[4] ?? ""}`);
    if (await isReachable(fallback)) {
      console.warn(`[local-ai] ${direct} unreachable from container — using ${fallback}`);
      resolved = fallback;
    }
  }
  hostUrlCache.set(direct, { url: resolved, at: Date.now() });
  return resolved;
}

async function extractWithLmStudio(text: string, ai: AiConfig): Promise<LlmExtracted | null> {
  const baseUrl = await resolveHostUrl((ai.lmStudioUrl ?? "http://localhost:1234").replace(/\/$/, ""));
  const model = ai.lmStudioModel || undefined;

  const body = {
    model,
    messages: [
      { role: "system", content: EXTRACTION_PROMPT },
      { role: "user",   content: EXTRACTION_PROMPT_USER_PREFIX + text.slice(0, 6000) }
    ],
    temperature: 0.05,
    max_tokens: 32768  // Qwen3 needs space for its <think> block before JSON output
  };

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(480_000)
  });

  if (!res.ok) {
    console.warn("LM Studio extraction failed:", res.status, await res.text());
    return null;
  }

  const json = await res.json() as { choices?: { message?: { content?: string } }[] };
  const raw = json.choices?.[0]?.message?.content ?? "";
  console.log("[LM Studio] raw response:", raw.slice(0, 500));
  return parseJsonResponse(raw);
}

async function extractWithAnthropic(text: string, ai: AiConfig): Promise<LlmExtracted | null> {
  const apiKey = aiKey(ai, "anthropic");
  if (!apiKey) return null;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 600,
      system: EXTRACTION_PROMPT,
      messages: [{ role: "user", content: EXTRACTION_PROMPT_USER_PREFIX + text.slice(0, 6000) }]
    }),
    signal: AbortSignal.timeout(480_000)
  });

  if (!res.ok) {
    console.warn("Anthropic extraction failed:", res.status, await res.text());
    return null;
  }

  const json = await res.json() as { content?: { type: string; text: string }[] };
  const raw = json.content?.find((b) => b.type === "text")?.text ?? "";
  return parseJsonResponse(raw);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  try {
    // strip Qwen3 thinking block <think>...</think>
    let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    // strip markdown fences
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    // extract first JSON object if there's extra text
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseJsonResponse(raw: string): LlmExtracted | null {
  try {
    const parsed = extractJsonObject(raw);
    if (!parsed) return null;

    // Normalise jobType: LLM returns percentage strings ("80-100%", "100%", etc.)
    // Fall back to regex detection if LLM returns something odd
    const rawJobType = typeof parsed.jobType === "string" ? parsed.jobType.trim() : null;
    const jobType = rawJobType && /\d/.test(rawJobType) ? normalisePensum(rawJobType) : null;

    // Normalise workModel
    const rawWorkModel = typeof parsed.workModel === "string" ? parsed.workModel.toLowerCase().trim() : null;
    const workModelMap: Record<string, string> = { remote: "remote", homeoffice: "remote", hybrid: "hybrid", onsite: "onsite", "on-site": "onsite", "vor ort": "onsite", "in-office": "onsite" };
    const workModel = rawWorkModel ? (workModelMap[rawWorkModel] ?? (["remote","hybrid","onsite"].includes(rawWorkModel) ? rawWorkModel : null)) : null;

    // contractType: keep as-is string (could be "Unbefristet", "9 Monate", etc.)
    const contractType = typeof parsed.contractType === "string" && parsed.contractType.trim() ? parsed.contractType.trim() : null;

    return {
      company:      typeof parsed.company === "string" ? parsed.company : null,
      role:         typeof parsed.role === "string" ? parsed.role : null,
      contactPerson: typeof parsed.contactPerson === "string" && parsed.contactPerson.trim() ? parsed.contactPerson.trim() : null,
      location:     typeof parsed.location === "string" ? parsed.location : null,
      salary:       typeof parsed.salary === "string" ? parsed.salary : null,
      tags:         Array.isArray(parsed.tags) ? parsed.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 6) : [],
      description:  typeof parsed.description === "string" ? parsed.description : "",
      jobType, workModel, contractType
    };
  } catch {
    return null;
  }
}

// Remove portal noise before sending to LLM
function cleanJobText(raw: string): string {
  const noisePatterns = [
    /^Logo von .+$/im,
    /^Auf Website des Arbeitgebers bewerben.*$/gim,
    /^\d+[\s,.]?\d*\s*%.*$/gm,           // rating percentages "82 %"
    /^\d+\.\d+$/gm,                       // standalone ratings "3.8"
    /^(Drucken|Teilen|Merken|Bewerben|Mehr anzeigen)$/gim,
    /^(Würden es empfehlen|Befürworten CEO|Karrierechancen|Vergütung.*|Work-Life-Balance|Führungsebene|Kultur.*|Bewertungen für|Bewertungen$)/gim,
    /^(Größe|Gegründet|Art|Branche|Industriezweig|Umsatz|CEO)\s*$/gim,
    /^\d+\s*(bis|to)\s*\d+\s*(Mitarbeiter|employees).*$/gim,
    /^(Aktiengesellschaft|GmbH|AG|Bank|Finanz).*$/gim,
    /^\d+ Bewertungen?$/gim,
    /^[0-9]+\s*\.\s*[0-9]+$/gm,          // "1 . 000" style
    /Deine Qualifikationen für diesen Job.*$/gs,
  ];

  let text = raw;
  for (const p of noisePatterns) text = text.replace(p, "");

  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 2)          // drop very short lines
    .slice(0, 120)                         // cap at ~120 lines
    .join("\n")
    .trim();
}

async function extractWithOpenAiCompat(text: string, ai: AiConfig, baseUrl: string, apiKey: string, model: string, extraHeaders?: Record<string, string>): Promise<LlmExtracted | null> {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: EXTRACTION_PROMPT }, { role: "user", content: EXTRACTION_PROMPT_USER_PREFIX + text.slice(0, 6000) }],
      temperature: 0.05,
      max_tokens: 8192
    }),
    signal: AbortSignal.timeout(480_000)
  });
  if (!res.ok) { console.warn("AI extraction failed:", res.status, await res.text()); return null; }
  const json = await res.json() as { choices?: { message?: { content?: string } }[] };
  return parseJsonResponse(json.choices?.[0]?.message?.content ?? "");
}

async function extractWithGemini(text: string, ai: AiConfig): Promise<LlmExtracted | null> {
  const apiKey = aiKey(ai, "gemini");
  if (!apiKey) return null;
  const model = (ai as AiConfig & { geminiModel?: string }).geminiModel || "gemini-2.0-flash";
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: EXTRACTION_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: EXTRACTION_PROMPT_USER_PREFIX + text.slice(0, 6000) }] }],
      generationConfig: { temperature: 0.05, maxOutputTokens: 2048 }
    }),
    signal: AbortSignal.timeout(120_000)
  });
  if (!res.ok) { console.warn("Gemini extraction failed:", res.status, await res.text()); return null; }
  const json = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  return parseJsonResponse(json.candidates?.[0]?.content?.parts?.[0]?.text ?? "");
}

async function extractWithAi(text: string, ai: AiConfig): Promise<LlmExtracted | null> {
  const cleaned = cleanJobText(text);
  if (ai.provider === "lm-studio") return extractWithLmStudio(cleaned, ai);
  if (ai.provider === "anthropic") return extractWithAnthropic(cleaned, ai);
  if (ai.provider === "openai") {
    if (!aiKey(ai, "openai")) return null;
    const model = (ai as AiConfig & { openaiModel?: string }).openaiModel || "gpt-4o-mini";
    return extractWithOpenAiCompat(cleaned, ai, "https://api.openai.com", aiKey(ai, "openai"), model);
  }
  if (ai.provider === "gemini") return extractWithGemini(cleaned, ai);
  if (ai.provider === "openrouter") {
    if (!aiKey(ai, "openrouter")) return null;
    const model = (ai as AiConfig & { openrouterModel?: string }).openrouterModel || "anthropic/claude-haiku-4-5";
    return extractWithOpenAiCompat(cleaned, ai, "https://openrouter.ai/api", aiKey(ai, "openrouter"), model, { "HTTP-Referer": "https://application-pal.app", "X-Title": "Application Pal" });
  }
  if (ai.provider === "ollama") {
    const baseUrl = await resolveHostUrl((ai.ollamaUrl ?? "http://localhost:11434").replace(/\/$/, ""));
    const model = ai.ollamaModel || "";
    return extractWithOpenAiCompat(cleaned, ai, baseUrl, "", model);
  }
  if (isCompatProvider(ai.provider)) {
    if (!aiKey(ai, COMPAT_PROVIDERS[ai.provider].keyOf)) return null;
    try {
      const raw = await callCompat(ai.provider, ai, [{ role: "system", content: EXTRACTION_PROMPT }, { role: "user", content: EXTRACTION_PROMPT_USER_PREFIX + cleaned.slice(0, 6000) }], { temperature: 0.05, maxTokens: 8192, timeoutMs: 180_000 });
      return parseJsonResponse(raw);
    } catch (err) { console.warn("AI extraction failed:", (err as Error).message); return null; }
  }
  return null;
}

type KbExtracted = {
  company: {
    name: string;
    website: string | null;
    industry: string | null;
    size: string | null;
    headquarters: string | null;
    cultureNotes: string | null;
  } | null;
  role: {
    title: string;
    seniority: string | null;
    requirements: string[];
    salaryRange: string | null;
  } | null;
  confidence: number;
  notes: string | null;
};

const KB_EXTRACTION_PROMPT = `Extract a job/company knowledge base entry. Return ONLY this JSON object, nothing else:
{"company":{"name":"<company name>","website":"<url or null>","industry":"<industry or null>","size":"<company size or null>","headquarters":"<city or null>","cultureNotes":"<short notes or null>"},"role":{"title":"<role title>","seniority":"<entry/junior/mid/senior or null>","requirements":["<requirement>"],"salaryRange":"<range or null>"},"confidence":0.0,"notes":"<short extraction note or null>"}

Rules:
- Keep company null if the source only describes a role without a clear employer.
- Keep role null if the source only describes a company.
- requirements must be short, concrete skill or qualification bullets.
- confidence must be between 0 and 1.`;

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean).slice(0, 12)
    : [];
}

function parseKbJsonResponse(raw: string): KbExtracted | null {
  const parsed = extractJsonObject(raw);
  if (!parsed) return null;

  const companyRaw = parsed.company && typeof parsed.company === "object" && !Array.isArray(parsed.company)
    ? parsed.company as Record<string, unknown>
    : null;
  const roleRaw = parsed.role && typeof parsed.role === "object" && !Array.isArray(parsed.role)
    ? parsed.role as Record<string, unknown>
    : null;

  const companyName = asString(companyRaw?.name);
  const roleTitle = asString(roleRaw?.title);
  const confidence = typeof parsed.confidence === "number" ? Math.min(1, Math.max(0, parsed.confidence)) : 0.5;

  return {
    company: companyName ? {
      name: companyName,
      website: asString(companyRaw?.website),
      industry: asString(companyRaw?.industry),
      size: asString(companyRaw?.size),
      headquarters: asString(companyRaw?.headquarters),
      cultureNotes: asString(companyRaw?.cultureNotes)
    } : null,
    role: roleTitle ? {
      title: roleTitle,
      seniority: asString(roleRaw?.seniority),
      requirements: asStringArray(roleRaw?.requirements),
      salaryRange: asString(roleRaw?.salaryRange)
    } : null,
    confidence,
    notes: asString(parsed.notes)
  };
}

async function extractKnowledgeBaseWithAnthropic(text: string, ai?: AiConfig): Promise<KbExtracted | null> {
  const apiKey = (aiKey(ai, "anthropic") || process.env.ANTHROPIC_API_KEY);
  if (!apiKey) return null;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json"
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1800,
      system: KB_EXTRACTION_PROMPT,
      messages: [{ role: "user", content: `Extract from this source:\n\n${cleanJobText(text).slice(0, 8000)}` }]
    }),
    signal: AbortSignal.timeout(480_000)
  });

  if (!res.ok) {
    console.warn("Anthropic KB extraction failed:", res.status, await res.text());
    return null;
  }

  const json = await res.json() as { content?: { type: string; text: string }[] };
  const raw = json.content?.find((b) => b.type === "text")?.text ?? "";
  return parseKbJsonResponse(raw);
}

function fallbackKnowledgeBaseExtraction(text: string, sourceUrl?: string): KbExtracted {
  const cleaned = cleanJobText(text);
  const company = pickCompany(cleaned);
  const role = pickRole(cleaned);

  return {
    company: company ? {
      name: company,
      website: sourceUrl ?? null,
      industry: null,
      size: null,
      headquarters: pickLocation(cleaned),
      cultureNotes: cleaned.slice(0, 500) || null
    } : null,
    role: role ? {
      title: role.slice(0, 160),
      seniority: /\b(berufsanfänger|junior|entry|trainee|praktikant)\b/i.test(cleaned) ? "junior" : null,
      requirements: pickWorkTags(cleaned),
      salaryRange: null
    } : null,
    confidence: 0.35,
    notes: "Fallback extraction without Anthropic response"
  };
}

async function extractKnowledgeBase(text: string, ai?: AiConfig, sourceUrl?: string): Promise<KbExtracted> {
  try {
    const llm = await extractKnowledgeBaseWithAnthropic(text, ai);
    if (llm?.company || llm?.role) return llm;
  } catch (error) {
    console.warn("KB LLM extraction failed, falling back to regex:", error);
  }
  return fallbackKnowledgeBaseExtraction(text, sourceUrl);
}

type KbAgentFilePaths = {
  basePath: string;
  indexPath: string;
  sourcePath: string;
  companyPath: string | null;
  rolePath: string | null;
};

function slugify(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "entry";
}

function yamlValue(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "null";
  return JSON.stringify(value);
}

function yamlList(values: string[]): string {
  return values.length > 0
    ? values.map((value) => `  - ${yamlValue(value)}`).join("\n")
    : "  []";
}

async function ensureKbTree(): Promise<void> {
  await Promise.all([
    mkdir(path.join(KB_BASE_PATH, "companies"), { recursive: true }),
    mkdir(path.join(KB_BASE_PATH, "roles"), { recursive: true }),
    mkdir(path.join(KB_BASE_PATH, "sources"), { recursive: true })
  ]);
}

async function markdownLinks(dirName: "companies" | "roles"): Promise<string[]> {
  const dir = path.join(KB_BASE_PATH, dirName);
  const files = await readdir(dir).catch(() => []);
  const links: string[] = [];

  for (const file of files.filter((name) => name.endsWith(".md")).sort()) {
    const body = await readFile(path.join(dir, file), "utf8").catch(() => "");
    const title = body.match(/^#\s+(.+)$/m)?.[1] ?? file.replace(/\.md$/, "");
    links.push(`- [${title}](${dirName}/${file})`);
  }

  return links;
}

async function regenerateKbIndex(): Promise<string> {
  const indexPath = path.join(KB_BASE_PATH, "index.md");
  const [companyLinks, roleLinks] = await Promise.all([
    markdownLinks("companies"),
    markdownLinks("roles")
  ]);

  await writeFile(indexPath, [
    "# Application Knowledge Base",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Companies",
    "",
    companyLinks.length > 0 ? companyLinks.join("\n") : "_No companies yet._",
    "",
    "## Roles",
    "",
    roleLinks.length > 0 ? roleLinks.join("\n") : "_No roles yet._",
    ""
  ].join("\n"), "utf8");

  return indexPath;
}

async function writeKbFiles(args: {
  extracted: KbExtracted;
  sourceId: string;
  kind: "url" | "pdf";
  urlOrPath: string;
  rawText: string;
}): Promise<KbAgentFilePaths & { companySlug: string | null; roleSlug: string | null }> {
  await ensureKbTree();

  const companySlug = args.extracted.company ? slugify(args.extracted.company.name) : null;
  const roleSlug = args.extracted.role
    ? slugify(`${args.extracted.company?.name ?? "role"}-${args.extracted.role.title}`)
    : null;

  const companyPath = companySlug ? path.join(KB_BASE_PATH, "companies", `${companySlug}.md`) : null;
  const rolePath = roleSlug ? path.join(KB_BASE_PATH, "roles", `${roleSlug}.md`) : null;
  const sourcePath = path.join(KB_BASE_PATH, "sources", `${args.sourceId}.md`);

  if (args.extracted.company && companyPath) {
    await writeFile(companyPath, [
      "---",
      `slug: ${yamlValue(companySlug)}`,
      `name: ${yamlValue(args.extracted.company.name)}`,
      `website: ${yamlValue(args.extracted.company.website)}`,
      `industry: ${yamlValue(args.extracted.company.industry)}`,
      `size: ${yamlValue(args.extracted.company.size)}`,
      `headquarters: ${yamlValue(args.extracted.company.headquarters)}`,
      `source_id: ${yamlValue(args.sourceId)}`,
      "---",
      "",
      `# ${args.extracted.company.name}`,
      "",
      args.extracted.company.cultureNotes ?? "_No culture notes extracted._",
      ""
    ].join("\n"), "utf8");
  }

  if (args.extracted.role && rolePath) {
    await writeFile(rolePath, [
      "---",
      `slug: ${yamlValue(roleSlug)}`,
      `company_slug: ${yamlValue(companySlug)}`,
      `title: ${yamlValue(args.extracted.role.title)}`,
      `seniority: ${yamlValue(args.extracted.role.seniority)}`,
      `salary_range: ${yamlValue(args.extracted.role.salaryRange)}`,
      `source_id: ${yamlValue(args.sourceId)}`,
      "requirements:",
      yamlList(args.extracted.role.requirements),
      "---",
      "",
      `# ${args.extracted.role.title}`,
      "",
      "## Requirements",
      "",
      args.extracted.role.requirements.length > 0
        ? args.extracted.role.requirements.map((item) => `- ${item}`).join("\n")
        : "_No requirements extracted._",
      ""
    ].join("\n"), "utf8");
  }

  await writeFile(sourcePath, [
    "---",
    `id: ${yamlValue(args.sourceId)}`,
    `kind: ${yamlValue(args.kind)}`,
    `url_or_path: ${yamlValue(args.urlOrPath)}`,
    `company_slug: ${yamlValue(companySlug)}`,
    `role_slug: ${yamlValue(roleSlug)}`,
    `created_at: ${yamlValue(new Date().toISOString())}`,
    "---",
    "",
    `# Source ${args.sourceId}`,
    "",
    args.rawText,
    ""
  ].join("\n"), "utf8");

  const indexPath = await regenerateKbIndex();
  return { basePath: KB_BASE_PATH, indexPath, sourcePath, companyPath, rolePath, companySlug, roleSlug };
}

async function persistKnowledgeBaseSource(args: {
  kind: "url" | "pdf";
  urlOrPath: string;
  rawText: string;
  ai?: AiConfig;
}) {
  const [source] = await db.insert(kbSources).values({
    kind: args.kind,
    urlOrPath: args.urlOrPath,
    status: "pending",
    rawText: args.rawText
  }).returning();

  try {
    const extracted = await extractKnowledgeBase(args.rawText, args.ai, args.kind === "url" ? args.urlOrPath : undefined);
    if (!extracted.company && !extracted.role) {
      throw new Error("No company or role could be extracted.");
    }

    const fileInfo = await writeKbFiles({
      extracted,
      sourceId: source.id,
      kind: args.kind,
      urlOrPath: args.urlOrPath,
      rawText: args.rawText
    });

    const [company] = extracted.company
      ? await db.insert(kbCompanies).values({
          ...extracted.company,
          slug: fileInfo.companySlug,
          agentFilePath: fileInfo.companyPath
        }).returning()
      : [null];
    const [role] = extracted.role
      ? await db.insert(kbRoles).values({
          ...extracted.role,
          companyId: company?.id ?? null,
          slug: fileInfo.roleSlug,
          agentFilePath: fileInfo.rolePath
        }).returning()
      : [null];

    const insightRows = [
      company ? {
        sourceId: source.id,
        entityType: "company" as const,
        entityId: company.id,
        confidence: extracted.confidence.toFixed(2),
        notes: extracted.notes
      } : null,
      role ? {
        sourceId: source.id,
        entityType: "role" as const,
        entityId: role.id,
        confidence: extracted.confidence.toFixed(2),
        notes: extracted.notes
      } : null
    ].filter((row): row is NonNullable<typeof row> => row !== null);

    if (insightRows.length > 0) await db.insert(kbInsights).values(insightRows);
    await db.update(kbSources).set({
      status: "done",
      errorMessage: null,
      agentFilePath: fileInfo.sourcePath
    }).where(eq(kbSources.id, source.id));

    return {
      companyId: company?.id ?? null,
      roleId: role?.id ?? null,
      sourceId: source.id,
      agentFilePaths: {
        company: fileInfo.companyPath,
        role: fileInfo.rolePath,
        source: fileInfo.sourcePath,
        index: fileInfo.indexPath
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Knowledge base ingestion failed.";
    await db.update(kbSources).set({ status: "error", errorMessage: message }).where(eq(kbSources.id, source.id));
    throw error;
  }
}

app.onError((error, c) => {
  if (error instanceof ZodError) {
    return c.json({ error: "Validation failed", details: error.flatten() }, 400);
  }

  console.error(error);
  return c.json({ error: "Internal server error" }, 500);
});

app.get("/health", (c) =>
  c.json({
    status: "ok",
    timestamp: new Date().toISOString()
  })
);

app.get("/api/applications", async (c) => {
  const userId = getUserId(c);
  const showArchived = c.req.query("archived") === "true";
  const rows = await db.select().from(applications)
    .where(showArchived
      ? and(eq(applications.archived, "true"), eq(applications.userId, userId))
      : and(or(isNull(applications.archived), ne(applications.archived, "true")), eq(applications.userId, userId))
    )
    .orderBy(desc(applications.updatedAt));
  return c.json(rows);
});

// Single application — used by DetailDrawer to get fresh AI data on mount
app.get("/api/applications/:id", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [row] = await db.select().from(applications)
    .where(and(eq(applications.id, id), eq(applications.userId, userId)))
    .limit(1);
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(row);
});

app.post("/api/applications", zValidator("json", applicationInsertSchema), async (c) => {
  const userId = getUserId(c);
  const payload = c.req.valid("json");
  const stage = payload.stage ?? "import_validating";
  const shouldSetAppliedAt = stageTriggersAppliedAt.has(stage) && !payload.appliedAt;
  const [created] = await db
    .insert(applications)
    .values({
      ...payload,
      userId,
      stage,
      appliedAt: shouldSetAppliedAt ? new Date() : payload.appliedAt
    })
    .returning();

  return c.json(created, 201);
});

app.patch("/api/applications/:id", zValidator("json", applicationPatchSchema), async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const payload = c.req.valid("json");
  const stage = payload.stage;
  const shouldSetAppliedAt =
    stage !== undefined && stageTriggersAppliedAt.has(stage) && !payload.appliedAt;

  const existing = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (existing.length === 0) return c.json({ error: "Application not found" }, 404);

  const [updated] = await db
    .update(applications)
    .set({
      ...payload,
      appliedAt: shouldSetAppliedAt ? new Date() : payload.appliedAt,
      updatedAt: new Date()
    })
    .where(eq(applications.id, id))
    .returning();

  // Auto-log stage changes as activity
  if (stage && stage !== existing[0].stage) {
    const stageLabels: Record<string, string> = {
      import_validating: "Inbox", preparing_cv: "Preparing CV",
      preparing_letter: "Preparing Letter", application_sent: "Submitted",
      pending: "Pending", interview_1: "1st Interview",
      interview_2: "2nd Interview", rejected: "Rejected", accepted: "Accepted"
    };
    await db.insert(applicationActivities).values({
      applicationId: id,
      type: "stage_change",
      title: `Stage → ${stageLabels[stage] ?? stage}`
    });
    // Auto-create tasks for the new stage
    await initTasksForStage(id, stage);
  }

  // Kind changed (e.g. Stelle → Lehrstelle): swap the untouched default tasks of the current stage
  if (payload.applicationKind !== undefined && normalizeKind(payload.applicationKind) !== normalizeKind(existing[0].applicationKind)) {
    await swapDefaultTasks(id, updated.stage);
  }

  // Recolor the Drive folder when stage or archived status changed
  if (updated.googleFolderId && (payload.stage !== undefined || payload.archived !== undefined)) {
    const accessToken = await getDriveAccessToken(userId);
    if (accessToken) await setDriveFolderColor(accessToken, updated.googleFolderId, folderColorForApp(updated));
  }

  return c.json(updated);
});

app.delete("/api/applications/:id", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [deleted] = await db.delete(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).returning();
  if (!deleted) {
    return c.json({ error: "Application not found" }, 404);
  }

  return c.json({ ok: true });
});

// Resolve company logo:
// 1. Use Clearbit autocomplete to find the company domain
// 2. Construct Google favicon URL from the domain (Clearbit logo service is no longer available)
async function resolveCompanyLogo(companyName: string | null): Promise<string | null> {
  if (!companyName) return null;
  try {
    const res = await fetch(
      `https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(companyName)}`,
      { signal: AbortSignal.timeout(4_000) }
    );
    if (!res.ok) return null;
    const companies = await res.json() as Array<{ name: string; domain: string; logo?: string | null }>;
    const domain = companies[0]?.domain;
    if (!domain) return null;
    // Google favicon service — reliable, follows 301 redirect in browser automatically
    return `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
  } catch {
    return null;
  }
}

app.post("/api/applications/import", zValidator("json", applicationImportRequestSchema), async (c) => {
  const userId = getUserId(c);
  const payload = c.req.valid("json");
  let text = payload.text ?? "";
  let hints: SourceHints | null = null;
  let fetchError: string | null = null;

  if (payload.url) {
    // A search / list page is not one posting — ask for the posting itself
    if (isListUrl(payload.url) && !payload.text) return c.json({ error: "list_url" }, 400);
    try {
      // Every hop is checked against internal addresses; cookies are kept across redirects
      // (berufsberatung.ch sets a session cookie on its first redirect and refuses without it).
      const { html, finalUrl } = await fetchPostingHtml(payload.url);
      hints = sourceHints(finalUrl, html);
      const pageText = hints?.text || extractTextFromHtml(html);
      text = `${text} ${pageText}`.trim();
    } catch (error) {
      fetchError = error instanceof Error ? error.message : String(error);
      console.warn("Import URL fetch failed", fetchError);
    }
  }

  const normalized = text.trim();
  if (!normalized) return c.json({ error: "fetch_failed", detail: fetchError }, 422);

  // Facts read from the page's structure beat the model and the regex guesses
  const home = await loadHomePlace(userId);
  const withHints = <T extends Record<string, unknown>>(r: T) => {
    const out: Record<string, unknown> = { ...r };
    if (hints) {
      for (const k of ["company", "location", "contactPerson", "contactGender", "applicationKind", "apprenticeship"] as const)
        if (hints[k]) out[k] = hints[k];
      if (hints.role) out.role = hints.role;
      if (hints.sourceLabel) out.source = hints.sourceLabel;
      if (hints.source === "lena") {
        // LENA has no free text: keep the labelled summary plus how to reach the company
        out.description = [hints.text, hints.email && `E-Mail: ${hints.email}`, hints.phone && `Telefon: ${hints.phone}`].filter(Boolean).join("\n");
      }
      if (hints.startDate) out.startDate = hints.startDate;
      if (hints.positions) out.positions = hints.positions;
    }
    const job = parsePlace(String(out.location ?? ""));
    out.region = { level: regionMatch(home, job), home: [home.zip, home.town].filter(Boolean).join(" "), job: [job.zip, job.town, job.canton].filter(Boolean).join(" ") };
    out.structured = hints?.source ?? null;
    return out;
  };

  // Detect work-type tags from raw text (runs for both AI and regex paths)
  const workTags = pickWorkTags(normalized);

  const mergeTags = (aiTags: string[]): string => {
    const lower = aiTags.map((t) => t.toLowerCase());
    const extra = workTags.filter((wt) => !lower.some((t) => t.includes(wt.toLowerCase())));
    return JSON.stringify([...aiTags, ...extra]);
  };

  // Try LLM extraction if AI config provided
  if (payload.ai && payload.ai.provider !== "none") {
    try {
      const llm = await extractWithAi(normalized, payload.ai);
      if (llm) {
        const allTags = mergeTags(llm.tags);
        const logoUrl = await resolveCompanyLogo(llm.company);
        return c.json(withHints({
          company:      llm.company,
          role:         llm.role,
          contactPerson: llm.contactPerson,
          location:     llm.location,
          description:  llm.description || normalized.slice(0, 500),
          salary:       llm.salary,
          tags:         JSON.parse(allTags).length > 0 ? allTags : null,
          source:       null,
          logoUrl,
          jobType:      llm.jobType      ?? detectJobType(normalized),
          workModel:    llm.workModel    ?? detectWorkModel(normalized),
          contractType: llm.contractType ?? detectContractType(normalized),
          applicationKind: detectApplicationKind(normalized),
          apprenticeship: detectApprenticeship(normalized),
          applyDeadline: detectDeadline(normalized, new Date().toISOString().slice(0, 10)),
        }));
      }
    } catch (error) {
      console.warn("LLM extraction failed, falling back to regex:", error);
    }
  }

  // Regex fallback
  const company = pickCompany(normalized);
  const logoUrl = await resolveCompanyLogo(company);
  return c.json(withHints({
    company,
    role:         pickRole(normalized),
    contactPerson: null,
    location:     pickLocation(normalized),
    description:  normalized.slice(0, 1000),
    salary:       null,
    tags:         workTags.length > 0 ? JSON.stringify(workTags) : null,
    source:       null,
    logoUrl,
    jobType:      detectJobType(normalized),
    workModel:    detectWorkModel(normalized),
    contractType: detectContractType(normalized),
    applicationKind: detectApplicationKind(normalized),
    apprenticeship: detectApprenticeship(normalized),
    applyDeadline: detectDeadline(normalized, new Date().toISOString().slice(0, 10)),
  }));
});

// ─────────────────────────────────────────────────────────────────
// Knowledge Base
// ─────────────────────────────────────────────────────────────────
function parseListLimit(value: string | undefined): number {
  const parsed = Number(value ?? 25);
  if (!Number.isFinite(parsed)) return 25;
  return Math.min(Math.max(Math.trunc(parsed), 1), 100);
}

app.post("/api/kb/ingest/url", zValidator("json", kbIngestUrlRequestSchema), async (c) => {
  const payload = c.req.valid("json");
  let html: string;
  try {
    const r = await fetchPublicBytes(payload.url);
    if (!r.ok) return c.json({ error: "Source URL could not be fetched." }, 502);
    html = r.buf.toString("utf8");
  } catch (err) {
    return c.json({ error: `Source URL could not be fetched: ${err instanceof Error ? err.message : String(err)}` }, 400);
  }
  const rawText = extractTextFromHtml(html);
  if (!rawText) return c.json({ error: "Source URL did not contain readable text." }, 422);

  const result = await persistKnowledgeBaseSource({
    kind: "url",
    urlOrPath: payload.url,
    rawText,
    ai: payload.ai
  });

  return c.json(result, 201);
});

app.post("/api/kb/ingest/pdf", async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) {
    return c.json({ error: "Multipart field 'file' is required." }, 400);
  }

  const parser = new PDFParse({ data: Buffer.from(await file.arrayBuffer()) });
  const parsed = await parser.getText();
  await parser.destroy();
  const rawText = parsed.text.trim();
  if (!rawText) return c.json({ error: "PDF did not contain readable text." }, 422);

  const result = await persistKnowledgeBaseSource({
    kind: "pdf",
    urlOrPath: file.name || "uploaded.pdf",
    rawText
  });

  return c.json(result, 201);
});

app.get("/api/kb/companies", async (c) => {
  const q = c.req.query("q")?.trim();
  const industry = c.req.query("industry")?.trim();
  const limit = parseListLimit(c.req.query("limit"));
  const conditions: SQL[] = [];

  if (q) conditions.push(or(ilike(kbCompanies.name, `%${q}%`), ilike(kbCompanies.industry, `%${q}%`))!);
  if (industry) conditions.push(ilike(kbCompanies.industry, `%${industry}%`));
  const where = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : and(...conditions);

  const rows = where
    ? await db.select().from(kbCompanies).where(where).orderBy(desc(kbCompanies.extractedAt)).limit(limit)
    : await db.select().from(kbCompanies).orderBy(desc(kbCompanies.extractedAt)).limit(limit);

  return c.json({ data: rows, limit });
});

app.get("/api/kb/companies/:id", async (c) => {
  const id = c.req.param("id");
  const [company] = await db.select().from(kbCompanies).where(eq(kbCompanies.id, id)).limit(1);
  if (!company) return c.json({ error: "Company not found" }, 404);

  const roles = await db.select().from(kbRoles).where(eq(kbRoles.companyId, id)).orderBy(desc(kbRoles.extractedAt));
  const insightConditions: SQL[] = [
    and(eq(kbInsights.entityType, "company"), eq(kbInsights.entityId, id))!
  ];

  for (const role of roles) {
    insightConditions.push(and(eq(kbInsights.entityType, "role"), eq(kbInsights.entityId, role.id))!);
  }

  const insights = await db.select().from(kbInsights).where(or(...insightConditions)!);
  const sourceIds = Array.from(new Set(insights.map((insight) => insight.sourceId).filter((sourceId): sourceId is string => Boolean(sourceId))));
  const sources = sourceIds.length > 0
    ? await db.select().from(kbSources).where(inArray(kbSources.id, sourceIds)).orderBy(desc(kbSources.createdAt))
    : [];

  return c.json({ ...company, roles, sources, insights });
});

app.get("/api/kb/roles", async (c) => {
  const q = c.req.query("q")?.trim();
  const companyId = c.req.query("companyId")?.trim();
  const seniority = c.req.query("seniority")?.trim();
  const limit = parseListLimit(c.req.query("limit"));
  const conditions: SQL[] = [];

  if (q) conditions.push(ilike(kbRoles.title, `%${q}%`));
  if (companyId) conditions.push(eq(kbRoles.companyId, companyId));
  if (seniority) conditions.push(ilike(kbRoles.seniority, `%${seniority}%`));
  const where = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : and(...conditions);

  const rows = where
    ? await db.select().from(kbRoles).where(where).orderBy(desc(kbRoles.extractedAt)).limit(limit)
    : await db.select().from(kbRoles).orderBy(desc(kbRoles.extractedAt)).limit(limit);

  return c.json({ data: rows, limit });
});

app.get("/api/kb/roles/:id", async (c) => {
  const id = c.req.param("id");
  const [role] = await db.select().from(kbRoles).where(eq(kbRoles.id, id)).limit(1);
  if (!role) return c.json({ error: "Role not found" }, 404);

  const company = role.companyId
    ? (await db.select().from(kbCompanies).where(eq(kbCompanies.id, role.companyId)).limit(1))[0] ?? null
    : null;
  const insights = await db.select().from(kbInsights)
    .where(and(eq(kbInsights.entityType, "role"), eq(kbInsights.entityId, id)))
    .orderBy(desc(kbInsights.id));
  const sourceIds = Array.from(new Set(insights.map((insight) => insight.sourceId).filter((sourceId): sourceId is string => Boolean(sourceId))));
  const sources = sourceIds.length > 0
    ? await db.select().from(kbSources).where(inArray(kbSources.id, sourceIds)).orderBy(desc(kbSources.createdAt))
    : [];

  return c.json({ ...role, company, sources, insights });
});

// Proxy LM Studio model list to avoid CORS issues from the browser
app.get("/api/lm-studio/models", async (c) => {
  const baseUrl = await resolveHostUrl((c.req.query("url") ?? "http://localhost:1234").replace(/\/$/, ""));
  try {
    const res = await fetch(`${baseUrl}/v1/models`, {
      signal: AbortSignal.timeout(5_000)
    });
    if (!res.ok) return c.json({ models: [] });
    const data = await res.json() as { data?: { id: string }[] };
    const models = (data.data ?? []).map((m) => m.id);
    return c.json({ models });
  } catch {
    return c.json({ models: [] });
  }
});

// Settings / wizard: live model list of an OpenAI-compatible cloud provider (uses the stored key).
// POST because the stored key is only in the request context for non-GET requests.
app.post("/api/ai/cloud-models", async (c) => {
  const { provider, ai } = await c.req.json<{ provider?: string; ai?: AiConfig }>();
  if (!provider || !isCompatProvider(provider)) return c.json({ models: [], error: "Unbekannter Anbieter" }, 400);
  try {
    return c.json({ models: await listCompatModels(provider, (ai ?? { provider }) as AiConfig) });
  } catch (err) {
    return c.json({ models: [], error: (err as Error).message.slice(0, 300) });
  }
});

// Setup wizard / settings: one tiny round trip to check the chosen AI really answers.
// Local models can take a while to load on first use, hence the generous limit.
app.post("/api/ai/test", async (c) => {
  const { ai } = await c.req.json<{ ai?: AiConfig }>();
  if (!ai || ai.provider === "none") return c.json({ ok: false, error: "Kein KI-Anbieter gewählt" }, 400);
  const started = Date.now();
  try {
    const reply = await Promise.race([
      callAi("Du bist ein Verbindungstest. Antworte nur mit dem Wort OK.", "Test", ai),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Keine Antwort innerhalb von 90 s")), 90_000)),
    ]);
    const text = reply.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    return c.json({ ok: true, reply: text.slice(0, 80), ms: Date.now() - started });
  } catch (err) {
    return c.json({ ok: false, error: (err as Error).message.slice(0, 300), ms: Date.now() - started });
  }
});

app.get("/api/ollama/models", async (c) => {
  const baseUrl = await resolveHostUrl((c.req.query("url") ?? "http://localhost:11434").replace(/\/$/, ""));
  try {
    // Try OpenAI-compatible endpoint first, fall back to Ollama native /api/tags
    const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(5_000) });
    if (res.ok) {
      const data = await res.json() as { data?: { id: string }[] };
      const models = (data.data ?? []).map((m) => m.id);
      if (models.length > 0) return c.json({ models });
    }
    // Ollama native
    const res2 = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(5_000) });
    if (!res2.ok) return c.json({ models: [] });
    const data2 = await res2.json() as { models?: { name: string }[] };
    const models2 = (data2.models ?? []).map((m) => m.name);
    return c.json({ models: models2 });
  } catch {
    return c.json({ models: [] });
  }
});

app.get("/api/applications/:id/cv", (c) => c.json(stubDocumentResponseSchema.parse({ content: null })));
app.get("/api/applications/:id/letter", (c) =>
  c.json(stubDocumentResponseSchema.parse({ content: null }))
);

// ─────────────────────────────────────────────────────────────────
// User Profile
// ─────────────────────────────────────────────────────────────────
app.get("/api/profile", async (c) => {
  const userId = getUserId(c);
  const rows = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (rows.length === 0) {
    // Auto-create empty profile for this user
    const [created] = await db.insert(userProfile).values({ userId }).returning();
    return c.json(publicProfile(created));
  }
  return c.json(publicProfile(rows[0]));
});

app.put("/api/profile", zValidator("json", userProfileInsertSchema), async (c) => {
  const userId = getUserId(c);
  const payload = c.req.valid("json");
  delete (payload as Record<string, unknown>).aiSecrets;   // only via PUT /api/settings/secrets
  const existing = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (existing.length === 0) {
    const [created] = await db.insert(userProfile).values({ ...payload, userId }).returning();
    return c.json(publicProfile(created), 201);
  }
  const [updated] = await db.update(userProfile)
    .set({ ...payload, updatedAt: new Date() })
    .where(eq(userProfile.userId, userId))
    .returning();
  return c.json(publicProfile(updated));
});

// PATCH /api/profile — partial update (subset of fields, no full-schema validation)
// Used by Settings dropdowns: sessionTimeout, googleCalendarId, driveApplicationsFolderId, etc.
app.patch("/api/profile", async (c) => {
  const userId = getUserId(c);
  const patch = await c.req.json<Partial<typeof userProfile.$inferInsert>>();
  // Ensure userId is never overwritten via the patch body
  delete (patch as Record<string, unknown>).userId;
  delete (patch as Record<string, unknown>).id;
  delete (patch as Record<string, unknown>).aiSecrets;   // only via PUT /api/settings/secrets

  const existing = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (existing.length === 0) {
    const [created] = await db.insert(userProfile).values({ ...patch, userId }).returning();
    return c.json(publicProfile(created), 201);
  }
  const [updated] = await db.update(userProfile)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(userProfile.userId, userId))
    .returning();
  return c.json(publicProfile(updated));
});

// Profile name + protection of the logged-in account.
app.patch("/api/account", async (c) => {
  const userId = getUserId(c);
  const { name } = await c.req.json<{ name?: string }>();
  const displayName = (name ?? "").trim();
  if (!displayName || displayName.length > 60) return c.json({ error: "Name fehlt (max. 60 Zeichen)" }, 400);
  const [u] = await db.update(users).set({ displayName }).where(eq(users.id, userId)).returning(ME_FIELDS);
  return c.json(meBody(u));
});

// Body: { authMode, secret?, current? } — `current` is required unless the profile is unprotected.
app.put("/api/account/protection", async (c) => {
  const userId = getUserId(c);
  const { authMode, secret, current } = await c.req.json<{ authMode?: AuthMode; secret?: string; current?: string }>();
  if (!isAuthMode(authMode)) return c.json({ error: "Ungültiger Schutz" }, 400);
  if (authMode !== "password" && env.APP_MODE !== "desktop") return c.json({ error: "PIN oder kein Schutz nur in der Desktop-App" }, 400);
  const bad = validateSecret(authMode, secret);
  if (bad) return c.json({ error: bad }, 400);
  const [user] = await db.select({ authMode: users.authMode, passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) return c.json({ error: "Profil nicht gefunden" }, 404);
  if (user.authMode !== "none" && user.passwordHash) {
    const wait = lockedFor(userId);
    if (wait) return c.json({ error: `Zu viele Versuche — bitte ${wait} s warten` }, 429);
    if (!current || !(await bcrypt.compare(current, user.passwordHash))) { noteFail(userId); return c.json({ error: "Aktuelle PIN bzw. aktuelles Passwort falsch" }, 401); }
  }
  const passwordHash = authMode === "none" ? null : await bcrypt.hash(secret!, 12);
  const [u] = await db.update(users).set({ authMode, passwordHash }).where(eq(users.id, userId)).returning(ME_FIELDS);
  return c.json(meBody(u));
});

function publicProfile<T extends { aiSecrets?: string | null }>(row: T): Omit<T, "aiSecrets"> {
  const { aiSecrets: _omit, ...rest } = row;
  return rest;
}

// ─── Per-user settings (UI + AI provider) and encrypted API keys ─────────────
async function ensureProfileRow(userId: string) {
  const [row] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (row) return row;
  const [created] = await db.insert(userProfile).values({ userId }).returning();
  return created;
}

const MAX_SETTINGS_BYTES = 64 * 1024;

app.get("/api/settings", async (c) => {
  const row = await ensureProfileRow(getUserId(c));
  let settings: Record<string, unknown> | null = null;
  try { settings = row.uiSettings ? JSON.parse(row.uiSettings) : null; } catch { settings = null; }
  const body: UserSettingsResponse = {
    settings,
    secrets: secretFlags(decryptSecrets(row.aiSecrets)),
    secretsAvailable: !!masterKey(),
  };
  return c.json(body);
});

// Shallow merge; the nested `ai` object is merged one level deeper. Key fields are dropped.
app.patch("/api/settings", async (c) => {
  const userId = getUserId(c);
  const patch = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return c.json({ error: "Ungültige Einstellungen" }, 400);
  const row = await ensureProfileRow(userId);
  let current: Record<string, unknown> = {};
  try { current = row.uiSettings ? JSON.parse(row.uiSettings) : {}; } catch { current = {}; }
  const next: Record<string, unknown> = { ...current, ...patch };
  if (patch.ai && typeof patch.ai === "object") {
    const ai = { ...(current.ai as Record<string, unknown> ?? {}), ...(patch.ai as Record<string, unknown>) };
    for (const f of Object.values(AI_SECRET_FIELDS)) delete ai[f];
    next.ai = ai;
  }
  const json = JSON.stringify(next);
  if (json.length > MAX_SETTINGS_BYTES) return c.json({ error: "Einstellungen zu gross" }, 413);
  await db.update(userProfile).set({ uiSettings: json, updatedAt: new Date() }).where(eq(userProfile.userId, userId));
  return c.json({ ok: true });
});

// Body: { keys: { anthropic?: string, … } } — "" removes a key, missing = unchanged.
app.put("/api/settings/secrets", async (c) => {
  if (!masterKey()) return c.json({ error: "Kein Schlüssel konfiguriert (SECRETS_KEY oder JWT_SECRET)" }, 503);
  const userId = getUserId(c);
  const { keys } = await c.req.json<{ keys?: Partial<Record<AiSecretProvider, string>> }>().catch(() => ({ keys: undefined }));
  if (!keys || typeof keys !== "object") return c.json({ error: "keys fehlt" }, 400);
  const row = await ensureProfileRow(userId);
  const secrets = decryptSecrets(row.aiSecrets);
  for (const p of AI_SECRET_PROVIDERS) {
    const v = keys[p];
    if (typeof v !== "string") continue;
    if (v.trim()) secrets[p] = v.trim(); else delete secrets[p];
  }
  await db.update(userProfile).set({ aiSecrets: encryptSecrets(secrets), updatedAt: new Date() }).where(eq(userProfile.userId, userId));
  return c.json({ secrets: secretFlags(secrets) });
});

// ─────────────────────────────────────────────────────────────────
// User Documents (global document vault)
// ─────────────────────────────────────────────────────────────────
app.get("/api/documents", async (c) => {
  const userId = getUserId(c);
  const rows = await db.select().from(userDocuments).where(eq(userDocuments.userId, userId)).orderBy(desc(userDocuments.createdAt));
  return c.json(rows);
});

app.post("/api/documents", zValidator("json", userDocumentInsertSchema), async (c) => {
  const userId = getUserId(c);
  const payload = c.req.valid("json");
  const [doc] = await db.insert(userDocuments).values({ ...payload, userId }).returning();
  return c.json(doc, 201);
});

app.patch("/api/documents/:id", zValidator("json", userDocumentPatchSchema), async (c) => {
  const userId = getUserId(c);
  const owned = and(eq(userDocuments.id, c.req.param("id")), eq(userDocuments.userId, userId));
  const payload = c.req.valid("json");
  const [prev] = await db.select({ url: userDocuments.url }).from(userDocuments).where(owned).limit(1);
  if (!prev) return c.json({ error: "Not found" }, 404);
  // A new file URL invalidates the cached content summary (the client re-summarizes).
  const urlChanged = payload.url !== undefined && payload.url !== prev.url;
  const [doc] = await db.update(userDocuments)
    .set({ ...payload, ...(urlChanged ? { contentSummary: null, summarizedAt: null } : {}), updatedAt: new Date() })
    .where(owned)
    .returning();
  return c.json(doc);
});

app.delete("/api/documents/:id", async (c) => {
  const userId = getUserId(c);
  const [doc] = await db.delete(userDocuments)
    .where(and(eq(userDocuments.id, c.req.param("id")), eq(userDocuments.userId, userId)))
    .returning({ id: userDocuments.id });
  if (!doc) return c.json({ error: "Not found" }, 404);
  return c.json({ ok: true });
});

// Loads Zeugnisse/Referenzen/Zertifikate/Portfolio from the Documents library as
// AI prompt context — these characterise the candidate's know-how just as much as
// the master CV, so every endpoint using masterCv as candidate context should also use this.
const CONTEXT_DOC_CATEGORIES = ["zeugnis", "referenz", "zertifikat", "portfolio", "lebenslauf"];

// Pupil profile (+ strong test results) for school-leaver letters; "" for everyone else.
/** School-leaver view: persona Schulabgänger, or a Schnupperlehre / Lehrstelle / Praktikum. */
function isSchoolApp(profile: { persona?: string | null } | undefined, app_: { applicationKind?: string | null }): boolean {
  return profile?.persona === "schulabgaenger" || isSchoolKind(normalizeKind(app_.applicationKind));
}

function schoolContext(profile: { persona?: string | null; schoolProfile?: string | null } | undefined, app_: { applicationKind?: string | null; apprenticeship?: string | null; company: string }): string {
  if (profile?.persona !== "schulabgaenger" && !isSchoolKind(normalizeKind(app_.applicationKind))) return "";
  return formatSchoolProfile(parseSchoolProfile(profile?.schoolProfile), app_.apprenticeship, app_.company);
}

async function loadDocumentsContext(userId: string): Promise<string> {
  const docs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), inArray(userDocuments.category, CONTEXT_DOC_CATEGORIES)));
  if (docs.length === 0) return "";
  // Uses the cached content summaries (see summarizeDocument) — no file is read here.
  const docTexts = docs.map((d) => {
    const head = `- ${d.name}${d.description ? `: ${d.description}` : ""}${d.tags ? ` [${d.tags}]` : ""}`;
    return d.contentSummary ? `${head}\n  Inhalt:\n${d.contentSummary.slice(0, 1200).replace(/^/gm, "  ")}` : head;
  }).join("\n");
  return `## Zeugnisse / Zertifikate / Referenzen\n${docTexts.slice(0, 7000)}`;
}

const driveFileId = (url: string) =>
  url.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? url.match(/[?&]id=([a-zA-Z0-9_-]+)/)?.[1];

// True when the Drive file was edited after its summary was built (cheap metadata call).
async function isSummaryStale(doc: UserDocument, token: string | null): Promise<boolean> {
  if (!doc.summarizedAt) return false;
  // Websites have no reliable modification time: re-read them once their summary is a month old.
  if (isWebsiteDoc(doc)) return Date.now() - new Date(doc.summarizedAt).getTime() > WEBSITE_SUMMARY_MAX_AGE_MS;
  const id = doc.url && driveFileId(doc.url);
  if (!id || !token) return false;
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=modifiedTime`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) return false;
  const { modifiedTime } = await res.json() as { modifiedTime?: string };
  return !!modifiedTime && new Date(modifiedTime) > new Date(doc.summarizedAt);
}

const WEBSITE_SUMMARY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const WEBSITE_MAX_BYTES = 5 * 1024 * 1024;

// A public web page (portfolio, personal site, online PDF): any http(s) link that is not a
// Drive/Google Docs file and not Figma (Figma pages need a login and render client-side).
function isWebsiteDoc(doc: UserDocument): boolean {
  if (!doc.url || !/^https?:\/\//i.test(doc.url)) return false;
  if (/^(docs|drive)\.google\.com$/i.test(hostOf(doc.url))) return false;
  return !/(^|\.)figma\.com$/i.test(hostOf(doc.url));
}

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return ""; }
}

// Refuses hosts that resolve to loopback, private, link-local or otherwise internal
// addresses, so a document link can't be used to probe the server's own network.
async function assertPublicHost(url: string): Promise<void> {
  const host = hostOf(url).replace(/^\[|\]$/g, "");
  if (!host) throw new Error("Ungültige URL");
  const { lookup } = await import("node:dns/promises");
  const addrs = await lookup(host, { all: true }).catch(() => { throw new Error(`Host nicht gefunden: ${host}`); });
  for (const { address, family } of addrs) {
    const a = address.toLowerCase();
    const internal = family === 4
      ? /^(0|10|127)\./.test(a) || /^169\.254\./.test(a) || /^192\.168\./.test(a)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)
      : a === "::1" || a === "::" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^::ffff:/.test(a);
    if (internal) throw new Error("Interne Adressen werden nicht gelesen");
  }
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", copy: "©", reg: "®" };

// Visible text of an HTML page: title + meta description, then the body without scripts,
// styles and inline SVG; block elements become line breaks.
function htmlToText(html: string): string {
  const decode = (t: string) => t
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => HTML_ENTITIES[n] ?? m);
  const title = decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim();
  const desc = decode(html.match(/<meta[^>]+name=["'](?:description|og:description)["'][^>]*content=["']([^"']*)["']/i)?.[1] ?? "").trim();
  const body = decode((html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(p|div|section|article|header|footer|li|ul|ol|h[1-6]|br|tr|table|blockquote|figure|figcaption|main|nav)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .split("\n").map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  return [title, desc && desc !== title ? desc : "", body].filter(Boolean).join("\n\n");
}

async function fetchWebsiteText(url: string): Promise<string | null> {
  // Redirects are followed by hand so every hop is checked before it is requested.
  let res: Response | null = null;
  for (let hop = 0; hop < 5; hop++) {
    await assertPublicHost(url);
    res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; ApplicationPal/1.0)", Accept: "text/html,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.5" },
      redirect: "manual", signal: AbortSignal.timeout(30_000),
    });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!next) break;
    url = new URL(next, url).toString();
    if (!/^https?:\/\//i.test(url)) throw new Error("Ungültige Weiterleitung");
    res = null;
  }
  if (!res) throw new Error("Zu viele Weiterleitungen");
  if (!res.ok) throw new Error(`Website: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > WEBSITE_MAX_BYTES) throw new Error("Website zu gross");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > WEBSITE_MAX_BYTES) throw new Error("Website zu gross");
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("pdf") || buf.subarray(0, 5).toString() === "%PDF-") {
    const parser = new PDFParse({ data: buf });
    try { return (await parser.getText()).text.trim() || null; } finally { await parser.destroy(); }
  }
  if (type.includes("html") || type.includes("xml")) {
    const text = htmlToText(buf.toString("utf8"));
    // A page rendered only by JavaScript leaves little more than its title.
    if (text.length < 200) throw new Error("Website liefert kaum Text (per JavaScript gerendert?)");
    return text;
  }
  if (type.startsWith("text/")) return buf.toString("utf8").trim() || null;
  return null; // images and other binary content
}

// Download of a user-supplied URL: every redirect hop is checked by assertPublicHost (no loopback,
// private or link-local targets) and the body is capped. Use this — never a plain fetch(userUrl) —
// for anything a user or a stored link points at.
async function fetchPublicBytes(url: string, opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {}) {
  const { timeoutMs = 30_000, maxBytes = WEBSITE_MAX_BYTES, headers = {} } = opts;
  let res: Response | null = null;
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:\/\//i.test(url)) throw new Error("Nur http(s)-Links werden gelesen");
    await assertPublicHost(url);
    res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!next) break;
    url = new URL(next, url).toString();
    res = null;
  }
  if (!res) throw new Error("Zu viele Weiterleitungen");
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error("Datei zu gross");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Datei zu gross");
  return { ok: res.ok, status: res.status, headers: res.headers, buf, finalUrl: url };
}

// Posting page for the import: like fetchWebsiteText (every hop checked by assertPublicHost,
// 5 MB cap) but keeps cookies across redirects and returns the raw HTML for sourceHints().
async function fetchPostingHtml(url: string): Promise<{ html: string; finalUrl: string }> {
  const jar = new Map<string, Map<string, string>>();   // host → cookie name → value
  let res: Response | null = null;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicHost(url);
    const host = hostOf(url);
    const cookies = [...(jar.get(host) ?? new Map()).entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; ApplicationPal/1.0)",
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "Accept-Language": "de-CH,de;q=0.9,fr;q=0.6,en;q=0.5",
        ...(cookies ? { Cookie: cookies } : {}),
      },
      redirect: "manual", signal: AbortSignal.timeout(20_000),
    });
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair] = sc.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const m = jar.get(host) ?? new Map<string, string>();
        m.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        jar.set(host, m);
      }
    }
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!next) break;
    url = new URL(next, url).toString();
    if (!/^https?:\/\//i.test(url)) throw new Error("Ungültige Weiterleitung");
    res = null;
  }
  if (!res) throw new Error("Zu viele Weiterleitungen");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > WEBSITE_MAX_BYTES) throw new Error("Seite zu gross");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > WEBSITE_MAX_BYTES) throw new Error("Seite zu gross");
  const html = buf.toString("utf8");
  if (/CookieCheckError|Cookie not accepted/i.test(url + html.slice(0, 2000))) throw new Error("Cookie-Sperre");
  return { html, finalUrl: url };
}

/** The pupil's home for the region check: postcode + town from the CV fields, else the profile location. */
async function loadHomePlace(userId: string): Promise<Place> {
  const [p] = await db.select({ location: userProfile.location, schoolProfile: userProfile.schoolProfile }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const cv = parseSchoolProfile(p?.schoolProfile).cv;
  const fromCv = parsePlace(cv?.zipCity);
  return fromCv.zip || fromCv.town ? fromCv : parsePlace(p?.location);
}

// Reads the document's content as plain text: a Drive PDF, a Google Doc, or a public web
// page / online PDF. Returns null when there is nothing readable (Figma, Drive images, folders).
async function fetchDocumentText(doc: UserDocument, userId: string): Promise<string | null> {
  if (!doc.url || !/^https?:\/\//.test(doc.url)) return null;
  if (doc.url.includes("/folders/")) return null; // a Drive folder link, not a file
  if (isWebsiteDoc(doc)) return fetchWebsiteText(doc.url);
  if (!["pdf", "gdoc"].includes(doc.fileType)) return null;
  const driveId = driveFileId(doc.url);
  let res: Response;
  if (driveId) {
    const token = await getDriveAccessToken(userId);
    if (!token) throw new Error("Google Drive nicht verbunden");
    const isGDoc = doc.fileType === "gdoc" || doc.url.includes("docs.google.com/document");
    const url = isGDoc
      ? `https://www.googleapis.com/drive/v3/files/${driveId}/export?mimeType=text/plain`
      : `https://www.googleapis.com/drive/v3/files/${driveId}?alt=media`;
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`Drive Download: HTTP ${res.status}`);
    if (isGDoc) return (await res.text()).trim();
  } else {
    const r = await fetchPublicBytes(doc.url, { timeoutMs: 60_000, maxBytes: 25 * 1024 * 1024 });
    if (!r.ok) throw new Error(`Download: HTTP ${r.status}`);
    res = new Response(r.buf, { status: r.status, headers: r.headers });
  }
  const parser = new PDFParse({ data: Buffer.from(await res.arrayBuffer()) });
  try { return (await parser.getText()).text.trim(); } finally { await parser.destroy(); }
}

// Builds and stores the content summary for one document. Returns the updated row,
// or the unchanged row when the type has no readable content.
async function summarizeDocument(doc: UserDocument, userId: string, ai: AiConfig): Promise<UserDocument> {
  const text = await fetchDocumentText(doc, userId);
  if (!text) return doc;
  const system = `Du fasst ein Bewerbungsdokument (Arbeitszeugnis, Referenz, Zertifikat, Portfolio, Lebenslauf oder die Portfolio-/Website des Kandidaten) für spätere Anschreiben und CV-Anpassungen zusammen.
Bei einer Website: nur Inhalte über den Kandidaten (Projekte, Rollen, Ergebnisse, Kompetenzen) — Navigation, Cookie-Hinweise und Kontaktformulare ignorieren.
Gib 4–8 knappe Stichpunkte (je eine Zeile, beginnend mit "- ") in der Sprache des Dokuments zurück: Aussteller/Arbeitgeber, Zeitraum, Rolle, konkrete Aufgaben und Ergebnisse (mit Zahlen), Bewertungen/Zitate und belegte Kompetenzen.
Nur Fakten aus dem Dokument — nichts erfinden, keine Einleitung, kein Markdown ausser den Stichpunkten.`;
  const raw = await callAi(system, `Dokument: ${doc.name}\n\n${text.slice(0, 12000)}`, ai);
  const summary = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!summary) throw new Error("Leere KI-Antwort");
  const [updated] = await db.update(userDocuments)
    .set({ contentSummary: summary.slice(0, 2000), summarizedAt: new Date() })
    .where(eq(userDocuments.id, doc.id))
    .returning();
  return updated;
}

app.post("/api/documents/:id/summarize", async (c) => {
  const userId = getUserId(c);
  const { ai } = await c.req.json<{ ai: AiConfig }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Provider konfiguriert" }, 400);
  const [doc] = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.id, c.req.param("id")), eq(userDocuments.userId, userId))).limit(1);
  if (!doc) return c.json({ error: "Not found" }, 404);
  try {
    return c.json(await summarizeDocument(doc, userId, ai));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

// Summarizes every prompt-relevant document that has no summary yet or whose Drive file
// changed since (force: all of them). Run by the button and once a day on app start
// (daily: skipped when the profile records a run today — shared across all devices).
// ponytail: sequential loop — fine for a personal library of a few dozen files.
app.post("/api/documents/summarize", async (c) => {
  const userId = getUserId(c);
  const { ai, force, daily } = await c.req.json<{ ai: AiConfig; force?: boolean; daily?: boolean }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Provider konfiguriert" }, 400);
  if (daily) {
    const today = new Date().toISOString().slice(0, 10);
    const [profile] = await db.select({ runAt: userProfile.docSummaryRunAt }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
    if (profile?.runAt?.toISOString().slice(0, 10) === today) return c.json({ skipped: true });
    // Claim the day before running, so a second tab/device opening at the same time doesn't double-run.
    await db.update(userProfile).set({ docSummaryRunAt: new Date() }).where(eq(userProfile.userId, userId));
  }
  const docs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), inArray(userDocuments.category, CONTEXT_DOC_CATEGORIES)));
  const errors: { name: string; error: string }[] = [];
  let done = 0;
  const token = await getDriveAccessToken(userId);
  for (const doc of docs) {
    if (!force && doc.contentSummary && !(await isSummaryStale(doc, token).catch(() => false))) continue;
    try {
      const updated = await summarizeDocument(doc, userId, ai);
      if (updated.contentSummary) done++;
    } catch (e) {
      errors.push({ name: doc.name, error: (e as Error).message });
    }
  }
  const rows = await db.select().from(userDocuments).where(eq(userDocuments.userId, userId)).orderBy(desc(userDocuments.createdAt));
  return c.json({ done, errors, docs: rows });
});

// Persistent cover-letter guidance the user configures once on the "Anschreiben" page
// (Rail → /letter-coach), stored as JSON in user_profile.letter_config.
type LetterConfig = {
  structure?: string;
  values?: string;
  strengths?: string;
  phrases?: string;
  styleRules?: string;
  noGos?: string;
  referenceLetter?: string;
  humanize?: boolean; // undefined = on (opt-out); false = off
};

const LETTER_GUIDANCE_LABELS: Record<Exclude<keyof LetterConfig, "referenceLetter" | "humanize">, string> = {
  structure: "Aufbau",
  values: "Meine Werte & Arbeitsweise",
  strengths: "Kernstärken (mit Belegen)",
  phrases: "Bevorzugte Formulierungen",
  styleRules: "Stil & Ton",
  noGos: "Zu vermeiden",
};

// School leavers fill the same fields with motivation and "strength → example" pairs.
const LETTER_GUIDANCE_LABELS_SCHOOL: Partial<typeof LETTER_GUIDANCE_LABELS> = {
  values: "Meine Motivation (warum diese Berufe, was mich antreibt)",
  strengths: "Was ich gut kann (Stärke → Beispiel)",
};

function buildLetterGuidance(letterConfigRaw: string | null | undefined, persona?: string | null): string {
  if (!letterConfigRaw) return "";
  let cfg: LetterConfig;
  try { cfg = JSON.parse(letterConfigRaw); } catch { return ""; }
  const parts: string[] = [];
  for (const key of Object.keys(LETTER_GUIDANCE_LABELS) as (keyof typeof LETTER_GUIDANCE_LABELS)[]) {
    const val = cfg[key];
    const label = (persona === "schulabgaenger" ? LETTER_GUIDANCE_LABELS_SCHOOL[key] : undefined) ?? LETTER_GUIDANCE_LABELS[key];
    if (val?.trim()) parts.push(`${label}:\n${val.trim().slice(0, 800)}`);
  }
  if (cfg.referenceLetter?.trim()) {
    parts.push(`Referenz-Anschreiben (Stil-Vorbild, nicht kopieren):\n${cfg.referenceLetter.trim().slice(0, 1500)}`);
  }
  if (parts.length === 0) return "";
  return `## Verbindliche Vorgaben des Kandidaten\n${parts.join("\n\n")}`;
}

// Language-specific "human writing" guidance for AI-generated prose (cover letter, opening
// sentences, CV highlights). Condensed rulesets informed by the open-source humanizer skills:
//   DE — github.com/LOGIN-TB/claude-skills (vermenschlichen, MIT)
//   EN — github.com/blader/humanizer (Wikipedia "Signs of AI writing")
//   FR — github.com/samber/cc-skills (humaniseur-fr)
// Note: applied ONLY to AI-generated text, never to the user's own Master CV (facts stay intact).
const HUMANIZER_GUIDELINES: Record<"de" | "en" | "fr", string> = {
  de: `Schreibe wie ein Mensch, nicht wie eine KI. Vermeide typische KI-Merkmale:
- keine aufgeblähten Floskeln/Marketing-Superlative ("maßgeblich", "wegweisend", "hochmotiviert", "leidenschaftlich") ohne Beleg
- keine mechanischen Konnektoren in jedem Absatz ("darüber hinaus", "zudem", "des Weiteren")
- keine unbelegten Verallgemeinerungen ("Studien zeigen", "bekanntlich")
- keine erzwungenen Dreier-Aufzählungen, keine Gedankenstrich-Häufung, keine Synonym-Rotation
- variiere Satzlängen und -anfänge; sei konkret statt abstrakt
Kein Fehler (nicht "korrigieren"): korrekte Grammatik, förmliche Sie-Form, Schweizer Rechtschreibung. Erfinde keine Fakten.`,
  en: `Write like a human, not like AI. Avoid the usual AI tells:
- no filler buzzwords ("delve", "leverage", "tapestry", "underscore", "robust", "seamless")
- no "It's not just X, it's Y" constructions, no forced rule-of-three lists, no em-dash overuse
- no vague attributions ("studies show", "it's well known"), no empty promotional adjectives
- vary sentence length and openings; be concrete and specific
Do not "fix" what isn't a problem: correct grammar and a formal tone are fine. Never invent facts.`,
  fr: `Écris comme un humain, pas comme une IA. Évite les marqueurs typiques de l'IA :
- pas de formules creuses ni de superlatifs marketing ("passionné", "dynamique", "incontournable") sans preuve
- pas d'ouvertures mécaniques répétées ("En effet", "Il convient de noter", "Force est de constater")
- pas d'énumérations en trois temps forcées, pas d'abus de tirets cadratins
- varie la longueur et le début des phrases ; sois concret
À NE PAS "corriger" : les connecteurs formels « néanmoins », « toutefois », « par ailleurs » sont légitimes en français professionnel ; une grammaire correcte et un ton formel ne sont pas des signes d'IA. N'invente aucun fait.`,
};

function humanizerPrompt(lang: string | null | undefined, letterConfigRaw: string | null | undefined): string {
  let on = true; // opt-out: on unless explicitly disabled
  if (letterConfigRaw) {
    try { on = (JSON.parse(letterConfigRaw) as LetterConfig).humanize !== false; } catch { /* keep default */ }
  }
  if (!on) return "";
  const key = (lang === "en" || lang === "fr") ? lang : "de";
  return `## Natürlicher, menschlicher Schreibstil\n${HUMANIZER_GUIDELINES[key]}`;
}

// ─────────────────────────────────────────────────────────────────
// Match Score
// ─────────────────────────────────────────────────────────────────
const MATCH_SCORE_SYSTEM_PROMPT = `Du bist ein erfahrener Karriere-Coach. Analysiere die Übereinstimmung zwischen dem Kandidatenprofil und der Stellenbeschreibung. Antworte NUR mit genau diesem JSON-Objekt, nichts anderes davor oder danach:
{"score":<0-100>,"breakdown":{"fachkompetenz":<0-100>,"erfahrung":<0-100>,"soft_skills":<0-100>,"kulturelle_passung":<0-100>},"staerken":["<Stärke 1>","<Stärke 2>","<Stärke 3>"],"luecken":["<Lücke 1>","<Lücke 2>"],"reasoning":"<Ausführliche Begründung in 4-6 Sätzen: Gesamtbewertung, wichtigste Übereinstimmungen, kritische Lücken, Empfehlung>"}

Regeln:
- score: Gesamtübereinstimmung 0-100
- breakdown: Teilbereiche je 0-100
- staerken: max 4 konkrete Stärken des Kandidaten für diese Stelle
- luecken: max 3 Punkte die fehlen oder schwach sind
- reasoning: vollständige Erklärung wie der Score zustande kommt`;

app.post("/api/applications/:id/match-score", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ ai?: AiConfig }>();
  const aiConfig = body.ai;

  if (!aiConfig || aiConfig.provider === "none") {
    return c.json({ error: "AI-Modell erforderlich. Bitte in Settings konfigurieren." }, 400);
  }

  // Load application
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Bewerbung nicht gefunden" }, 404);
  if (!app_.description?.trim()) return c.json({ error: "Keine Stellenbeschreibung vorhanden" }, 400);

  // Load profile
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);

  // Build profile context
  const profileParts: string[] = [];
  if (profile?.masterCv?.trim()) profileParts.push(`## Master-Lebenslauf\n${profile.masterCv.slice(0, 3000)}`);
  if (profile?.linkedinBio?.trim()) profileParts.push(`## LinkedIn Bio\n${profile.linkedinBio.slice(0, 800)}`);
  if (profile?.headline?.trim()) profileParts.push(`## Expertise\n${profile.headline}`);
  if (profile?.personalNotes?.trim()) profileParts.push(`## Persönliche Prioritäten & Gesprächspunkte\n${profile.personalNotes.slice(0, 600)}`);
  const docsContext = await loadDocumentsContext(userId);
  if (docsContext) profileParts.push(docsContext);

  if (profileParts.length === 0) {
    return c.json({ error: "Profil ist leer. Bitte Master-CV im Profil ausfüllen." }, 400);
  }

  const profileText = profileParts.join("\n\n");
  const userMessage = `${profileText}\n\n## Stellenbeschreibung\nRolle: ${app_.role}\nUnternehmen: ${app_.company}\n${app_.description.slice(0, 2000)}`;

  // Call AI — every provider via callAi (this route used to handle only LM Studio and Anthropic)
  let raw = "";
  try {
    raw = await callAi(MATCH_SCORE_SYSTEM_PROMPT, userMessage, aiConfig);
  } catch (err) {
    console.error("Match score AI call failed:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }

  // Parse response — use dedicated parser (parseJsonResponse only handles LlmExtracted shape)
  let result: { score: number; breakdown: { fachkompetenz: number; erfahrung: number; soft_skills: number; kulturelle_passung: number }; staerken: string[]; luecken: string[]; reasoning: string } | null = null;
  try {
    // parseModelJson repairs what local models break: an unescaped " inside a quote
    // („Show-&-Tell"), a raw line break, or an answer cut off at the end.
    const p = parseModelJson(raw) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    {
      if (typeof p.score === "number" || (typeof p.score === "string" && p.score.trim() !== "" && !isNaN(Number(p.score)))) {
        p.score = Number(p.score);
        result = {
          score: Math.min(100, Math.max(0, Math.round(p.score))),
          breakdown: {
            fachkompetenz:     Math.round(p.breakdown?.fachkompetenz     ?? p.score),
            erfahrung:         Math.round(p.breakdown?.erfahrung         ?? p.score),
            soft_skills:       Math.round(p.breakdown?.soft_skills       ?? p.score),
            kulturelle_passung: Math.round(p.breakdown?.kulturelle_passung ?? p.score),
          },
          staerken: Array.isArray(p.staerken) ? p.staerken : [],
          luecken:  Array.isArray(p.luecken)  ? p.luecken  : [],
          reasoning: typeof p.reasoning === "string" ? p.reasoning : ""
        };
      }
    }
  } catch { /* handled below */ }

  if (!result) {
    // Head and tail: a cut-off answer shows only at the end.
    console.error(`Invalid match score response (${raw.length} chars):`, raw.slice(0, 300), "…", raw.slice(-300));
    return c.json({ error: "KI hat kein gültiges Ergebnis zurückgegeben" }, 502);
  }

  // Persist
  await db.update(applications)
    .set({ matchScore: result.score, matchDetails: JSON.stringify(result), updatedAt: new Date() })
    .where(and(eq(applications.id, id), eq(applications.userId, userId)));

  return c.json(result);
});

// ─────────────────────────────────────────────────────────────────
// Application Documents
// ─────────────────────────────────────────────────────────────────
app.get("/api/applications/:id/documents", async (c) => {
  const id = c.req.param("id");
  const rows = await db.select().from(applicationDocuments)
    .where(eq(applicationDocuments.applicationId, id))
    .orderBy(desc(applicationDocuments.createdAt));
  return c.json(rows);
});

app.post("/api/applications/:id/documents", zValidator("json", applicationDocumentInsertSchema), async (c) => {
  const id = c.req.param("id");
  const payload = c.req.valid("json");
  const [created] = await db.insert(applicationDocuments)
    .values({ ...payload, applicationId: id })
    .returning();
  return c.json(created, 201);
});

app.patch("/api/applications/:id/documents/:docId", zValidator("json", applicationDocumentPatchSchema), async (c) => {
  const docId = c.req.param("docId");
  const payload = c.req.valid("json");
  const [updated] = await db.update(applicationDocuments)
    .set({ ...payload, updatedAt: new Date() })
    .where(eq(applicationDocuments.id, docId))
    .returning();
  if (!updated) return c.json({ error: "Document not found" }, 404);
  return c.json(updated);
});

app.delete("/api/applications/:id/documents/:docId", async (c) => {
  const docId = c.req.param("docId");
  const [deleted] = await db.delete(applicationDocuments).where(eq(applicationDocuments.id, docId)).returning();
  if (!deleted) return c.json({ error: "Document not found" }, 404);
  return c.json({ ok: true });
});

// ─────────────────────────────────────────────────────────────────
// Application Activities
// ─────────────────────────────────────────────────────────────────
app.get("/api/applications/:id/activities", async (c) => {
  const id = c.req.param("id");
  const rows = await db.select().from(applicationActivities)
    .where(eq(applicationActivities.applicationId, id))
    .orderBy(desc(applicationActivities.activityDate));
  return c.json(rows);
});

app.post("/api/applications/:id/activities", zValidator("json", applicationActivityInsertSchema), async (c) => {
  const id = c.req.param("id");
  const payload = c.req.valid("json");
  const [created] = await db.insert(applicationActivities)
    .values({ ...payload, applicationId: id })
    .returning();
  return c.json(created, 201);
});

app.delete("/api/applications/:id/activities/:actId", async (c) => {
  const actId = c.req.param("actId");
  const [deleted] = await db.delete(applicationActivities).where(eq(applicationActivities.id, actId)).returning();
  if (!deleted) return c.json({ error: "Activity not found" }, 404);
  return c.json({ ok: true });
});

// ─── Aggregated calendar events ────────────────────────────────────────────────
// Returns all application_activities for a date range, joined with application
// company/role/stage so the frontend can build CalendarEvent objects.
app.get("/api/calendar/events", async (c) => {
  const userId = getUserId(c);
  const { from, to } = c.req.query();
  const fromDate = from ? new Date(from) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const toDate   = to   ? new Date(to)   : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0);

  const rows = await db
    .select({
      id:              applicationActivities.id,
      applicationId:   applicationActivities.applicationId,
      type:            applicationActivities.type,
      title:           applicationActivities.title,
      description:     applicationActivities.description,
      activityDate:    applicationActivities.activityDate,
      createdAt:       applicationActivities.createdAt,
      company:         applications.company,
      role:            applications.role,
      stage:           applications.stage,
    })
    .from(applicationActivities)
    .leftJoin(applications, eq(applicationActivities.applicationId, applications.id))
    .where(and(
      gte(applicationActivities.activityDate, fromDate),
      lte(applicationActivities.activityDate, toDate),
      eq(applications.userId, userId)
    ))
    .orderBy(asc(applicationActivities.activityDate));

  return c.json(rows);
});

/** Status for a failed Google API call. Google's 401 (token expired or revoked) must not
 *  reach the client as 401 — the frontend treats every 401 as "logged out of the app". */
function googleErrorStatus(status: number): 400 | 403 | 404 | 409 | 500 {
  if (status === 401) return 409;
  return status === 400 || status === 403 || status === 404 ? status : 500;
}

// ─── Google Calendar: list calendars + fetch events ───────────────────────────

// Check whether the stored Google token includes calendar.readonly scope
app.get("/api/google/calendar/status", async (c) => {
  const userId = getUserId(c);
  const [token] = await db.select().from(googleOAuthTokens)
    .where(or(eq(googleOAuthTokens.userId, userId), isNull(googleOAuthTokens.userId)))
    .limit(1);
  if (!token) return c.json({ connected: false, hasCalendarScope: false });
  const scope = token.scope ?? "";
  const hasCalendarScope = scope.includes("calendar");
  return c.json({ connected: true, hasCalendarScope });
});

// List all calendars the user has access to
app.get("/api/google/calendar/list", async (c) => {
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google not connected" }, 503);
  const res = await fetch("https://www.googleapis.com/calendar/v3/users/me/calendarList?fields=items(id,summary,backgroundColor,primary)", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (!res.ok) {
    const err = await res.json() as { error?: { message?: string } };
    return c.json({ error: err.error?.message ?? "Calendar API error", reconnect: res.status === 401 }, googleErrorStatus(res.status));
  }
  const data = await res.json() as { items: { id: string; summary: string; backgroundColor?: string; primary?: boolean }[] };
  return c.json(data.items ?? []);
});

// Fetch events from a specific calendar (or primary) for a date range
app.get("/api/google/calendar/events", async (c) => {
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google not connected" }, 503);

  const { calendarId = "primary", from, to } = c.req.query();
  const timeMin = from ? new Date(from).toISOString() : new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
  const timeMax = to   ? new Date(to).toISOString()   : new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0, 23, 59, 59).toISOString();

  const params = new URLSearchParams({
    timeMin, timeMax,
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "250",
    fields: "items(id,summary,description,start,end,htmlLink,colorId,location)",
  });
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) {
    const err = await res.json() as { error?: { message?: string } };
    return c.json({ error: err.error?.message ?? "Calendar events error", reconnect: res.status === 401 }, googleErrorStatus(res.status));
  }
  const data = await res.json() as { items: unknown[] };
  return c.json(data.items ?? []);
});

// ─────────────────────────────────────────────────────────────────
// Application Contacts
// ─────────────────────────────────────────────────────────────────
app.get("/api/applications/:id/contacts", async (c) => {
  const id = c.req.param("id");
  const rows = await db.select().from(applicationContacts)
    .where(eq(applicationContacts.applicationId, id))
    .orderBy(desc(applicationContacts.createdAt));
  return c.json(rows);
});

app.post("/api/applications/:id/contacts", zValidator("json", applicationContactInsertSchema), async (c) => {
  const id = c.req.param("id");
  const payload = c.req.valid("json");
  const [created] = await db.insert(applicationContacts)
    .values({ ...payload, applicationId: id })
    .returning();
  return c.json(created, 201);
});

app.patch("/api/applications/:id/contacts/:cId", zValidator("json", applicationContactPatchSchema), async (c) => {
  const cId = c.req.param("cId");
  const payload = c.req.valid("json");
  const [updated] = await db.update(applicationContacts)
    .set(payload)
    .where(eq(applicationContacts.id, cId))
    .returning();
  if (!updated) return c.json({ error: "Contact not found" }, 404);
  return c.json(updated);
});

app.delete("/api/applications/:id/contacts/:cId", async (c) => {
  const cId = c.req.param("cId");
  const [deleted] = await db.delete(applicationContacts).where(eq(applicationContacts.id, cId)).returning();
  if (!deleted) return c.json({ error: "Contact not found" }, 404);
  return c.json({ ok: true });
});

// ─── Application Tasks ────────────────────────────────────────
app.get("/api/applications/:id/tasks", async (c) => {
  const id = c.req.param("id");
  const rows = await db.select().from(applicationTasks)
    .where(eq(applicationTasks.applicationId, id))
    .orderBy(applicationTasks.stage, applicationTasks.sortOrder, applicationTasks.createdAt);
  return c.json(rows);
});

// Initialize tasks for a specific stage (called explicitly if needed)
app.post("/api/applications/:id/tasks/init", async (c) => {
  const id = c.req.param("id");
  const { stage } = await c.req.json<{ stage: string }>();
  await initTasksForStage(id, stage);
  const rows = await db.select().from(applicationTasks)
    .where(and(eq(applicationTasks.applicationId, id), eq(applicationTasks.stage, stage)))
    .orderBy(applicationTasks.sortOrder);
  return c.json(rows);
});

app.post("/api/applications/:id/tasks", zValidator("json", applicationTaskInsertSchema), async (c) => {
  const id = c.req.param("id");
  const payload = c.req.valid("json");
  const [created] = await db.insert(applicationTasks)
    .values({ ...payload, applicationId: id, isDefault: false })
    .returning();
  return c.json(created, 201);
});

app.patch("/api/applications/:id/tasks/:taskId", zValidator("json", applicationTaskPatchSchema), async (c) => {
  const taskId = c.req.param("taskId");
  const payload = c.req.valid("json");
  const [updated] = await db.update(applicationTasks)
    .set(payload).where(eq(applicationTasks.id, taskId)).returning();
  if (!updated) return c.json({ error: "Task not found" }, 404);
  return c.json(updated);
});

app.delete("/api/applications/:id/tasks/:taskId", async (c) => {
  const taskId = c.req.param("taskId");
  await db.delete(applicationTasks).where(eq(applicationTasks.id, taskId));
  return c.json({ ok: true });
});

// ─── Stage AI Actions ─────────────────────────────────────────
/** Shared helper: call AI with a system + user prompt, return raw text */
// Local models (LM Studio, Ollama) can take many minutes, mostly in a long <think> phase.
// They are called with `stream: true`: a non-streamed response sends its headers only when
// generation is finished, and Node's fetch gives up waiting for headers after 300 s
// ("fetch failed"). Streaming delivers headers at once and keeps the connection busy.
const LOCAL_AI_TIMEOUT_MS = 20 * 60_000;

async function readChatCompletionStream(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "", out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return out;
      let j: { choices?: { delta?: { content?: string } }[]; error?: { message?: string } | string };
      try { j = JSON.parse(data); } catch { continue; } // keep-alive / partial noise
      if (j.error) throw new Error(`KI-Stream: ${typeof j.error === "string" ? j.error : j.error.message ?? "Fehler"}`);
      out += j.choices?.[0]?.delta?.content ?? "";
    }
  }
  return out;
}

// ── OpenAI-compatible cloud providers (COMPAT_PROVIDERS in shared) ──
// Kimi Code wants the client to identify itself honestly → own User-Agent instead of node's default.
function compatHeaders(provider: CompatProviderId, ai: AiConfig): Record<string, string> {
  const key = aiKey(ai, COMPAT_PROVIDERS[provider].keyOf);
  if (!key) throw new Error(`${COMPAT_PROVIDERS[provider].label}: API-Schlüssel fehlt`);
  return { "Authorization": `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": `${APP_NAME.replace(/\s/g, "")}/1.0` };
}
const compatModel = (provider: CompatProviderId, ai: AiConfig) =>
  ai.cloudModels?.[provider]?.trim() || COMPAT_PROVIDERS[provider].defaultModel;

async function callCompat(provider: CompatProviderId, ai: AiConfig, messages: { role: "system" | "user"; content: string }[], opts: { temperature: number; maxTokens: number; timeoutMs: number }): Promise<string> {
  const { label, baseUrl } = COMPAT_PROVIDERS[provider];
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: compatHeaders(provider, ai),
    body: JSON.stringify({ model: compatModel(provider, ai), messages, temperature: opts.temperature, max_tokens: opts.maxTokens }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) throw new Error(`${label}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 400)}`);
  const json = await res.json() as { choices?: { message?: { content?: string } }[] };
  return json.choices?.[0]?.message?.content ?? "";
}

// Model list for the settings page / wizard: `${baseUrl}/models` with the user's key.
// Non-chat models (embeddings, speech, images, moderation …) are filtered out.
const NON_CHAT_MODEL = /embed|tts|whisper|transcri|speech|audio|image|dall-e|moderation|rerank|ocr|realtime/i;
async function listCompatModels(provider: CompatProviderId, ai: AiConfig): Promise<string[]> {
  const res = await fetch(`${COMPAT_PROVIDERS[provider].baseUrl}/models`, { headers: compatHeaders(provider, ai), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${COMPAT_PROVIDERS[provider].label}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const json = await res.json() as { data?: { id: string }[] };
  return [...new Set((json.data ?? []).map(m => m.id).filter(id => id && !NON_CHAT_MODEL.test(id)))].sort();
}

async function callAi(system: string, user: string, ai: AiConfig, additionalContext?: string): Promise<string> {
  const fullUser = additionalContext?.trim()
    ? `${user}\n\n---\nZusätzliche Hinweise des Nutzers:\n${additionalContext.trim()}`
    : user;
  if (isCompatProvider(ai.provider)) {
    return callCompat(ai.provider, ai, [{ role: "system", content: system }, { role: "user", content: fullUser }], { temperature: 0.15, maxTokens: 8192, timeoutMs: 180_000 });
  }
  if (ai.provider === "lm-studio") {
    const baseUrl = await resolveHostUrl((ai.lmStudioUrl ?? "http://localhost:1234").replace(/\/$/, ""));
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: ai.lmStudioModel || undefined,
        messages: [{ role: "system", content: system }, { role: "user", content: fullUser }],
        temperature: 0.15,
        max_tokens: 32768,
        stream: true
      }),
      signal: AbortSignal.timeout(LOCAL_AI_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`LM Studio error: ${res.status} ${(await res.text().catch(() => "")).slice(0, 400)}`);
    return readChatCompletionStream(res);
  } else if (ai.provider === "anthropic") {
    if (!aiKey(ai, "anthropic")) throw new Error("Anthropic API Key fehlt");
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": aiKey(ai, "anthropic"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 8192, system, messages: [{ role: "user", content: fullUser }] }),
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) throw new Error(`Anthropic error: ${res.status}`);
    const json = await res.json() as { content?: { type: string; text: string }[] };
    return json.content?.find((b) => b.type === "text")?.text ?? "";
  } else if (ai.provider === "openai") {
    if (!aiKey(ai, "openai")) throw new Error("OpenAI API Key fehlt");
    const model = (ai as AiConfig & { openaiModel?: string }).openaiModel || "gpt-4o-mini";
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${aiKey(ai, "openai")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: fullUser }], temperature: 0.15, max_tokens: 8192 }),
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) throw new Error(`OpenAI error: ${res.status} ${await res.text()}`);
    const json = await res.json() as { choices?: { message?: { content?: string } }[] };
    return json.choices?.[0]?.message?.content ?? "";
  } else if (ai.provider === "gemini") {
    if (!aiKey(ai, "gemini")) throw new Error("Gemini API Key fehlt");
    const model = (ai as AiConfig & { geminiModel?: string }).geminiModel || "gemini-2.0-flash";
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${aiKey(ai, "gemini")}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: fullUser }] }],
        generationConfig: { temperature: 0.15, maxOutputTokens: 8192 }
      }),
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) throw new Error(`Gemini error: ${res.status} ${await res.text()}`);
    const json = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  } else if (ai.provider === "openrouter") {
    if (!aiKey(ai, "openrouter")) throw new Error("OpenRouter API Key fehlt");
    const model = (ai as AiConfig & { openrouterModel?: string }).openrouterModel || "anthropic/claude-haiku-4-5";
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${aiKey(ai, "openrouter")}`, "Content-Type": "application/json", "HTTP-Referer": "https://application-pal.app", "X-Title": "Application Pal" },
      body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: fullUser }], temperature: 0.15, max_tokens: 8192 }),
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) throw new Error(`OpenRouter error: ${res.status} ${await res.text()}`);
    const json = await res.json() as { choices?: { message?: { content?: string } }[] };
    return json.choices?.[0]?.message?.content ?? "";
  } else if (ai.provider === "ollama") {
    const baseUrl = await resolveHostUrl((ai.ollamaUrl ?? "http://localhost:11434").replace(/\/$/, ""));
    const model = (ai as AiConfig & { ollamaModel?: string }).ollamaModel || "";
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model || undefined,
        messages: [{ role: "system", content: system }, { role: "user", content: fullUser }],
        temperature: 0.15,
        max_tokens: 32768,
        stream: true
      }),
      signal: AbortSignal.timeout(LOCAL_AI_TIMEOUT_MS)
    });
    if (!res.ok) throw new Error(`Ollama error: ${res.status} ${(await res.text().catch(() => "")).slice(0, 400)}`);
    return readChatCompletionStream(res);
  }
  throw new Error("Kein KI-Modell konfiguriert");
}

/** Strip <think> block + markdown fences, extract JSON object */
const extractJson = parseModelJson;

// ── AI Result Cache Helper ───────────────────────────────────────
async function persistAiResult(appId: string, key: string, data: Record<string, unknown>) {
  const [row] = await db.select({ c: applications.aiResultsCache }).from(applications).where(eq(applications.id, appId)).limit(1);
  const cache: Record<string, unknown> = row?.c ? JSON.parse(row.c) : {};
  cache[key] = { ...data, _savedAt: new Date().toISOString() };
  await db.update(applications).set({ aiResultsCache: JSON.stringify(cache) }).where(eq(applications.id, appId));
}

// CV Highlights
app.post("/api/applications/:id/ai/cv-highlights", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (!profile?.masterCv?.trim()) return c.json({ error: "Kein Master-CV im Profil hinterlegt" }, 400);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const cvHumanize = humanizerPrompt(lang_, profile?.letterConfig);
  const system = `${langPrompt(lang_)} Du bist ein Karriere-Coach. Analysiere den Lebenslauf des Kandidaten und die Stellenbeschreibung.${cvHumanize ? `\n\n${cvHumanize}` : ""}
Antworte NUR mit diesem JSON:
{
  "highlights": ["<Erfahrung/Skill besonders relevant>", ...],  // 5-8 Punkte
  "keywords": ["<Keyword aus Stellenbeschreibung das im CV vorkommt>", ...],  // 3-6
  "gaps": ["<Anforderung im Job die nicht oder schwach im CV steht>", ...]  // 2-4
}`;
  const docsContext = await loadDocumentsContext(userId);
  const user = `## Lebenslauf\n${profile.masterCv.slice(0, 4000)}${docsContext ? `\n\n${docsContext}` : ""}\n\n## Stellenbeschreibung\nRolle: ${app_.role}\n${app_.description?.slice(0, 2000) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { highlights: string[]; keywords: string[]; gaps: string[] };
    await persistAiResult(id, "cv-highlights", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("cv-highlights error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.post("/api/applications/:id/ai/cv-highlights/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { highlights } = await c.req.json<{ highlights: { highlights: string[]; keywords: string[]; gaps: string[] } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `CV-Highlights – ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `${sep}\nRELEVANTE STÄRKEN\n${sep}\n\n` + highlights.highlights.map(h => `• ${h}`).join("\n") + "\n\n";
  content += `${sep}\nKEYWORDS\n${sep}\n\n` + highlights.keywords.join(", ") + "\n\n";
  content += `${sep}\nLÜCKEN\n${sep}\n\n` + highlights.gaps.map(g => `• ${g}`).join("\n");
  try {
    const { docUrl } = await createBlankDoc(token, `CV-Highlights – ${app_.role} @ ${app_.company}`, content, app_.googleFolderId ?? null);
    return c.json({ docUrl });
  } catch (err) {
    console.error("cv-highlights export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// CV Google Doc — creates a Google Doc from Master-CV with a "Für diese Stelle relevant" section
app.post("/api/applications/:id/ai/cv-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext, language: bodyLang } = await c.req.json<{ ai: AiConfig; additionalContext?: string; language?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (!profile?.masterCv?.trim()) return c.json({ error: "Kein Master-CV im Profil hinterlegt" }, 400);
  const accessTokenForDoc = await getDriveAccessToken(userId);
  if (!accessTokenForDoc) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  // Generate highlights to prepend
  let highlightText = "";
  try {
    const lang_ = bodyLang ?? (app_ as typeof app_ & { language?: string }).language;
    const cvDocHumanize = humanizerPrompt(lang_, profile?.letterConfig);
    const system = `${langPrompt(lang_)} Analysiere den Lebenslauf und die Stellenbeschreibung.${cvDocHumanize ? `\n\n${cvDocHumanize}` : ""} Antworte NUR mit JSON:
{"highlights":["<Erfahrung besonders relevant>"],"keywords":["<Keyword>"]}`;
    const docsContext = await loadDocumentsContext(userId);
    const user = `Lebenslauf:\n${profile.masterCv.slice(0, 3000)}${docsContext ? `\n\n${docsContext}` : ""}\n\nStelle: ${app_.role} bei ${app_.company}\n${app_.description?.slice(0, 1500) ?? ""}`;
    const raw = await callAi(system, user, ai, additionalContext);
    const p = extractJson(raw) as { highlights: string[]; keywords: string[] };
    highlightText = `═══ FÜR DIESE STELLE BESONDERS RELEVANT: ${app_.role} @ ${app_.company} ═══\n\n`;
    if (p.highlights?.length) {
      highlightText += p.highlights.map((h: string) => `✓ ${h}`).join("\n") + "\n";
    }
    if (p.keywords?.length) {
      highlightText += `\nSchlüsselbegriffe: ${p.keywords.join(", ")}\n`;
    }
    highlightText += "\n════════════════════════════════════════════════════════\n\n";
  } catch { /* skip highlights if AI fails */ }

  const docTitle = `CV – ${app_.role} @ ${app_.company}`;
  const docContent = highlightText + profile.masterCv;
  // Prefer language from request body (avoids race condition when user just switched the toggle)
  const cvLang = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const templateFileId = getActiveTemplateId(profile?.docTemplates, "cv", cvLang);

  try {
    if (templateFileId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" }),
        NAME: profile?.name ?? "",
        HEADLINE: profile?.headline ?? "",
        EMAIL: profile?.email ?? "",
        ORT: profile?.location ?? "",
        HIGHLIGHTS: highlightText.replace(/[═✓]/g, "").trim(),
        LEBENSLAUF: profile.masterCv,
      };
      const { docUrl, templateMissing } = await createDocFromTemplate(accessTokenForDoc, templateFileId, docTitle, placeholders, app_.googleFolderId ?? null);
      return c.json({ docUrl, title: docTitle, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${accessTokenForDoc}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Doc konnte nicht erstellt werden" }, 502);
      const doc = await docRes.json() as { documentId: string };
      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;

      // Insert content
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${accessTokenForDoc}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: docContent } }] })
      });

      return c.json({ docUrl, title: docTitle });
    }
  } catch (err) {
    console.error("cv-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Cover Letter generation (+ optional Google Doc)
app.post("/api/applications/:id/ai/cover-letter", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext, language: bodyLang, letterInputs } = await c.req.json<{
    ai: AiConfig; additionalContext?: string; language?: string;
    letterInputs?: { angles?: string[]; jobNotes?: string; openingSentence?: string; school?: SchoolAnswers };
  }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);

  // Prefer language from request body (avoids race condition when user just switched the toggle)
  const lang = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const letterGuidance = buildLetterGuidance(profile?.letterConfig, profile?.persona);
  const humanize = humanizerPrompt(lang, profile?.letterConfig);
  const kind = normalizeKind(app_.applicationKind);
  const salutation = salutationPrompt(lang, app_.contactPerson, app_.contactGender);
  const baseTask = isSchoolKind(kind)
    ? `Du hilfst einer Schulabgängerin / einem Schulabgänger, ein eigenes, ehrliches Bewerbungsanschreiben zu schreiben.\n\n${schoolLeaverRules(kind, app_.apprenticeship)}`
    : `Du bist ein erfahrener HR-Berater und Karriere-Texter. Schreibe ein professionelles, individuelles Bewerbungsanschreiben (max. 350 Wörter).
Vermeide generische Floskeln wie "Hiermit bewerbe ich mich" — starte mit einem konkreten, aufmerksamkeitsstarken Bezug zur Firma oder Rolle. Belege Stärken mit konkreten Ergebnissen/Zahlen aus dem Lebenslauf statt unbelegter Adjektive. Spiegle die Schlüsselbegriffe der Stellenbeschreibung. Aktive Sprache, kurze Sätze, kein Superlativ-Marketing.`;
  const system = `${langPrompt(lang)} ${baseTask}${salutation ? `\n${salutation}` : app_.contactPerson ? `\nIst ein Ansprechpartner genannt, sprich diese Person in der Anrede persönlich an (z.B. "Sehr geehrte Frau …" / "Sehr geehrter Herr …"); sonst nutze "Sehr geehrte Damen und Herren".` : ""}${letterGuidance ? `\n\n${letterGuidance}\n\nDiese Vorgaben des Kandidaten sind verbindlich — respektiere Struktur, Stil und No-Gos.${isSchoolKind(kind) ? " Widersprechen Aufbau oder Länge den Regeln für Schulabgänger oben, gelten die Regeln für Schulabgänger." : ""}` : ""}${humanize ? `\n\n${humanize}` : ""}
Antworte NUR mit JSON: { "subject": "<Email-Betreff>", "body": "<Anschreiben-Text mit Absätzen durch \\n\\n getrennt>" }`;
  const candidateParts = [];
  if (profile?.headline) candidateParts.push(`Expertise: ${profile.headline}`);
  if (profile?.masterCv) candidateParts.push(`Lebenslauf:\n${profile.masterCv.slice(0, 3000)}`);
  if (profile?.personalNotes) candidateParts.push(`Persönliche Stichpunkte: ${profile.personalNotes.slice(0, 400)}`);
  const coverLetterDocsContext = await loadDocumentsContext(userId);
  if (coverLetterDocsContext) candidateParts.push(coverLetterDocsContext);
  const coverSchool = schoolContext(profile, app_);
  if (coverSchool) candidateParts.unshift(coverSchool);
  let user = `## Kandidatenprofil\n${candidateParts.join("\n\n")}\n\n## Stelle\nRolle: ${app_.role}${app_.apprenticeship ? `\nLehrberuf: ${app_.apprenticeship}` : ""}\nUnternehmen: ${app_.company}\nAnsprechpartner: ${app_.contactPerson ?? ""}\nOrt: ${app_.location ?? ""}\nGehalt: ${app_.salary ?? ""}\n\n## Stellenbeschreibung\n${app_.description?.slice(0, 2000) ?? ""}`;
  if (letterInputs?.angles?.length) {
    user += `\n\n## Vom Kandidaten ausgewählte Kernaussagen für dieses Anschreiben (unbedingt verwenden)\n${letterInputs.angles.map(a => `- ${a}`).join("\n")}`;
  }
  if (letterInputs?.jobNotes?.trim()) {
    user += `\n\n## Individuelle Angaben zu dieser Stelle\n${letterInputs.jobNotes.trim().slice(0, 800)}`;
  }
  const coverAnswers = formatSchoolAnswers(letterInputs?.school, kind);
  if (coverAnswers) user += `\n\n${coverAnswers}`;
  if (letterInputs?.openingSentence?.trim()) {
    user += `\n\n## Gewählter Eröffnungssatz (beginne das Anschreiben mit diesem Satz — leichte Anpassungen erlaubt)\n${letterInputs.openingSentence.trim().slice(0, 500)}`;
  }
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { subject: string; body: string };
    // Persist to aiResultsCache so the tile system can display it
    await persistAiResult(id, "cover-letter", parsed);
    return c.json(parsed);
  } catch (err) {
    console.error("cover-letter error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Humanizer post-pass: rewrite an EXISTING cover letter to sound more human, applying
// only the language-specific humanizer ruleset (no fact/structure/length changes). This
// is an explicit user action (button) → always applies the rules, independent of the
// letterConfig `humanize` toggle. Does not persist — the frontend saves it as a new version.
app.post("/api/applications/:id/ai/cover-letter/humanize", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, language: bodyLang, subject, body, additionalContext } = await c.req.json<{
    ai: AiConfig; language?: string; subject?: string; body?: string; additionalContext?: string;
  }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  let subj = subject ?? "";
  let bod = body ?? "";
  if (!bod.trim()) {
    try {
      const cache = JSON.parse(app_.aiResultsCache ?? "{}") as Record<string, { subject?: string; body?: string }>;
      const cl = cache["cover-letter"];
      if (cl?.body) { subj = subj || (cl.subject ?? ""); bod = cl.body; }
    } catch { /* ignore */ }
  }
  if (!bod.trim()) return c.json({ error: "Kein Anschreiben vorhanden" }, 400);
  const lang = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const key: "de" | "en" | "fr" = (lang === "en" || lang === "fr") ? lang : "de";
  const system = `${langPrompt(lang)} Du bist ein erfahrener Lektor. Überarbeite das folgende Bewerbungsanschreiben so, dass es natürlicher und menschlicher klingt. Wende dabei NUR die folgenden Regeln an. Ändere KEINE Fakten, Namen, Zahlen, Firmen oder Ergebnisse; behalte die Kernaussagen, die Absatzstruktur und die ungefähre Länge bei. Erfinde nichts.

${HUMANIZER_GUIDELINES[key]}
Antworte NUR mit JSON: { "subject": "<Betreff>", "body": "<überarbeiteter Text, Absätze durch \\n\\n getrennt>" }`;
  const user = `Betreff: ${subj}\n\nAnschreiben:\n${bod}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { subject: string; body: string };
    return c.json(parsed);
  } catch (err) {
    console.error("cover-letter humanize error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// AI-suggested building blocks for the cover letter — touchpoints, value-match, and
// benefit arguments tailored to this job, based on the candidate's global letter config
// (Rail → /letter-coach) plus CV/documents/job description.
app.post("/api/applications/:id/ai/letter-angles", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext, language: bodyLang } = await c.req.json<{ ai: AiConfig; additionalContext?: string; language?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const lang_ = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const letterGuidance = buildLetterGuidance(profile?.letterConfig, profile?.persona);
  const anglesHumanize = humanizerPrompt(lang_, profile?.letterConfig);
  const anglesKind = normalizeKind(app_.applicationKind);
  const anglesTask = isSchoolKind(anglesKind)
    ? schoolAnglesTask(anglesKind, app_.apprenticeship)
    : "Du bist ein Karriere-Coach. Analysiere das Kandidatenprofil und die Stellenbeschreibung und schlage konkrete Bausteine für ein individuelles Anschreiben vor.";
  const system = `${langPrompt(lang_)} ${anglesTask}${anglesHumanize ? `\n\n${anglesHumanize}` : ""}
Antworte NUR mit diesem JSON:
{
  "beruehrungspunkte": [{ "titel": "<kurzer Titel>", "text": "<1-2 Sätze konkreter Anknüpfungspunkt Kandidat↔Firma/Rolle, geeignet für die Einleitung>" }],  // 3-4
  "werteMatch": [{ "wert": "<ein Wert des Kandidaten>", "bezug": "<wie dieser Wert konkret zur Firma/Rolle passt>" }],  // 2-4
  "nutzenArgumente": [{ "argument": "<was der Kandidat der Firma konkret bringt>", "beleg": "<Beleg aus CV, mit Zahl/Ergebnis wenn möglich>" }]  // 3-4
}`;
  const docsContext = await loadDocumentsContext(userId);
  const candidateParts = [];
  if (profile?.masterCv) candidateParts.push(`Lebenslauf:\n${profile.masterCv.slice(0, 3000)}`);
  if (profile?.personalNotes) candidateParts.push(`Persönliche Stichpunkte: ${profile.personalNotes.slice(0, 400)}`);
  if (docsContext) candidateParts.push(docsContext);
  if (letterGuidance) candidateParts.push(letterGuidance);
  const anglesSchool = schoolContext(profile, app_);
  if (anglesSchool) candidateParts.unshift(anglesSchool);
  const user = `## Kandidatenprofil\n${candidateParts.join("\n\n")}\n\n## Stelle\nRolle: ${app_.role}\nUnternehmen: ${app_.company}\n\n## Stellenbeschreibung\n${app_.description?.slice(0, 2000) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as {
      beruehrungspunkte: Array<{ titel: string; text: string }>;
      werteMatch: Array<{ wert: string; bezug: string }>;
      nutzenArgumente: Array<{ argument: string; beleg: string }>;
    };
    await persistAiResult(id, "letter-angles", parsed as unknown as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("letter-angles error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// ─── Pupil CV (persona Schulabgänger) ─────────────────────────
const cvLang = (v: string | undefined): CvLang => (v === "en" || v === "fr" ? v : "de");

async function loadSchoolCvInput(userId: string) {
  const [p] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const person = { name: p?.name, email: p?.email, phone: p?.phone, location: p?.location, photoUrl: p?.photoUrl };
  let profile: ProfileIn = {};
  try { profile = JSON.parse(p?.schoolProfile ?? "{}") as ProfileIn; } catch { /* empty */ }
  return { p, person, profile: { ...parseSchoolProfile(p?.schoolProfile), cv: profile.cv } as ProfileIn };
}

/** Photo bytes: the uploaded photo (data URL) first, else the profile photo URL (public hosts only, ≤ 3 MB). */
async function schoolCvPhoto(profile: ProfileIn, photoUrl: string | null | undefined): Promise<{ bytes: Uint8Array; type: "jpeg" | "png" } | null> {
  const data = normalizeCvData(profile.cv).photo;
  if (data) {
    const m = data.match(/^data:image\/(jpeg|png);base64,(.+)$/);
    if (m) return { bytes: new Uint8Array(Buffer.from(m[2], "base64")), type: m[1] as "jpeg" | "png" };
  }
  const url = (photoUrl ?? "").trim();
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    await assertPublicHost(url);
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
    const type = (r.headers.get("content-type") ?? "").includes("png") ? "png" : (r.headers.get("content-type") ?? "").includes("jpeg") || (r.headers.get("content-type") ?? "").includes("jpg") ? "jpeg" : null;
    if (!r.ok || !type) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    return buf.length <= 3_000_000 ? { bytes: buf, type } : null;
  } catch { return null; }
}

// Career-choice ideas (phase 5e): interests, favourite subjects, strengths with an example and
// strong test results matched to trades — no AI, no external call. Interests are saved with the
// pupil profile (school_profile.interests) via PATCH /api/profile like every other profile field.
app.get("/api/career/suggestions", async (c) => {
  const userId = getUserId(c);
  const [row] = await db.select({ schoolProfile: userProfile.schoolProfile }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  // Every match: the page shows the top ten and filters the rest by area.
  return c.json(suggestTrades(parseSchoolProfile(row?.schoolProfile), { limit: 200 }));
});

// CV model (sections) + deterministic checklist, for the preview
app.get("/api/school-cv", async (c) => {
  const userId = getUserId(c);
  const { person, profile } = await loadSchoolCvInput(userId);
  const lang = cvLang(c.req.query("lang"));
  return c.json({ model: buildSchoolCv(person, profile, lang), checks: schoolCvChecks(person, profile) });
});

// PDF download (A4, photo top right)
app.get("/api/school-cv/pdf", async (c) => {
  const userId = getUserId(c);
  const { person, profile } = await loadSchoolCvInput(userId);
  const model = buildSchoolCv(person, profile, cvLang(c.req.query("lang")));
  const pdf = await schoolCvPdf(model, await schoolCvPhoto(profile, person.photoUrl));
  const file = `${model.title}_${(model.name || "CV").replace(/[^\p{L}\p{N}]+/gu, "_")}.pdf`;
  return new Response(Buffer.from(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file)}` } });
});

// Editable copy as Google Doc (text only — Google Docs can't take the inline photo from here)
app.post("/api/school-cv/export-doc", async (c) => {
  const userId = getUserId(c);
  const { lang } = await c.req.json<{ lang?: string }>().catch(() => ({ lang: undefined }));
  const { p, person, profile } = await loadSchoolCvInput(userId);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const model = buildSchoolCv(person, profile, cvLang(lang));
  try {
    const { docUrl } = await createBlankDoc(token, `${model.title} ${model.name}`.trim(), schoolCvText(model), p?.driveApplicationsFolderId ?? null);
    return c.json({ docUrl });
  } catch (err) {
    console.error("school-cv export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// ─── Commute by public transport (phase 5d, region check) ─────
// On demand only: sends the home town and the workplace town (no street, no name) to
// transport.opendata.ch and stores the fastest weekday-morning connection in aiResultsCache["commute"].
function nextWeekdayMorning(): string {
  const d = new Date();
  do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6);
  return d.toISOString().slice(0, 10);
}

app.post("/api/applications/:id/commute", async (c) => {
  const userId = getUserId(c);
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, c.req.param("id")), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Not found" }, 404);
  const home = await loadHomePlace(userId);
  const job = parsePlace(app_.location);
  // Station lookup works on "Town" / "Town KT" — a postcode makes it match street names instead
  const from = [home.town, home.canton].filter(Boolean).join(" ");
  const to = [job.town, job.canton].filter(Boolean).join(" ");
  if (!from) return c.json({ error: "no_home" }, 400);
  if (!to) return c.json({ error: "no_location" }, 400);
  const q = new URLSearchParams({ from, to, date: nextWeekdayMorning(), time: "07:00", limit: "4" });
  try {
    const r = await fetch(`https://transport.opendata.ch/v1/connections?${q}`, { signal: AbortSignal.timeout(15_000), headers: { Accept: "application/json" } });
    if (!r.ok) return c.json({ error: "transport_failed" }, 502);
    const j = await r.json() as { connections?: { duration?: string; transfers?: number }[]; from?: { name?: string }; to?: { name?: string } };
    const options = (j.connections ?? []).map(x => ({ minutes: durationMinutes(x.duration), transfers: x.transfers ?? 0 })).filter(x => x.minutes != null) as { minutes: number; transfers: number }[];
    if (!options.length) return c.json({ error: "no_connection" }, 404);
    const best = options.sort((a, b) => a.minutes - b.minutes)[0];
    const result = { minutes: best.minutes, transfers: best.transfers, from: j.from?.name ?? from, to: j.to?.name ?? to, region: regionMatch(home, job) };
    await persistAiResult(app_.id, "commute", result);
    return c.json(result);
  } catch (err) {
    console.error("commute error:", err);
    return c.json({ error: "transport_failed" }, 502);
  }
});

// Region level for one application (no external call) — drives the badge in the drawer
app.get("/api/applications/:id/region", async (c) => {
  const userId = getUserId(c);
  const [app_] = await db.select({ location: applications.location }).from(applications).where(and(eq(applications.id, c.req.param("id")), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Not found" }, 404);
  const home = await loadHomePlace(userId);
  const job = parsePlace(app_.location);
  return c.json({ level: regionMatch(home, job), home: [home.zip, home.town].filter(Boolean).join(" "), job: [job.zip, job.town, job.canton].filter(Boolean).join(" ") });
});

// ─── Dates & reminders (deadlines, taster days, interviews, personal dates) ───
// `today` comes from the client (its local date) — the container runs in UTC.
function agendaToday(q: string | undefined): string {
  return isIsoDate(q) ? q : new Date().toISOString().slice(0, 10);
}

async function loadAgenda(userId: string, today: string) {
  const [p] = await db.select({ schoolProfile: userProfile.schoolProfile }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const rows = await db.select({
    id: applications.id, company: applications.company, role: applications.role, stage: applications.stage,
    archived: applications.archived, applicationKind: applications.applicationKind, apprenticeship: applications.apprenticeship,
    applyDeadline: applications.applyDeadline, interview1Details: applications.interview1Details,
    interview2Details: applications.interview2Details, aiResultsCache: applications.aiResultsCache,
  }).from(applications).where(eq(applications.userId, userId));
  return buildAgenda(rows as AgendaApp[], parseSchoolProfile(p?.schoolProfile).dates ?? [], today);
}

app.get("/api/agenda", async (c) => {
  const today = agendaToday(c.req.query("today"));
  return c.json({ today, items: await loadAgenda(getUserId(c), today) });
});

// Calendar file with alarms on the reminder days — import once into the phone / computer calendar
app.get("/api/agenda/ics", async (c) => {
  const today = agendaToday(c.req.query("today"));
  const q = c.req.query("lang");
  const lang = q === "en" || q === "fr" ? q : "de";
  const ics = agendaIcs(await loadAgenda(getUserId(c), today), lang, APP_NAME);
  return new Response(ics, { headers: {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": `attachment; filename="${APP_NAME}-${lang === "de" ? "Termine" : lang === "fr" ? "Rendez-vous" : "Dates"}.ics"`,
  } });
});

// School tests (Stellwerk, Lernpass plus, Multicheck …): read every document in the category
// "schultest" and let the model pull out the scores. The user reviews them in the pupil
// profile — nothing is stored here.
app.post("/api/school-profile/extract-tests", async (c) => {
  const userId = getUserId(c);
  const { ai } = await c.req.json<{ ai: AiConfig }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Provider konfiguriert" }, 400);
  const docs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), eq(userDocuments.category, "schultest")));
  if (docs.length === 0) return c.json({ tests: [], errors: [], docs: 0 });
  const tests: SchoolTest[] = [];
  const errors: { name: string; error: string }[] = [];
  for (const doc of docs) {
    try {
      const text = await fetchDocumentText(doc, userId);
      if (!text?.trim()) { errors.push({ name: doc.name, error: "Kein lesbarer Text (Scan ohne Texterkennung?)" }); continue; }
      const raw = await callAi(SCHOOL_TEST_EXTRACT_PROMPT, `Dokument: ${doc.name}\n\n${text.slice(0, 12000)}`, ai);
      const parsed = extractJson(raw) as { tests?: unknown[] };
      for (const t of parsed.tests ?? []) { const n = normalizeTest(t); if (n?.results.length) tests.push(n); }
    } catch (e) {
      errors.push({ name: doc.name, error: (e as Error).message });
    }
  }
  return c.json({ tests, errors, docs: docs.length });
});

// Persists the user's selection/edits from the letter-angles panel (not AI-generated,
// just a plain save into the same aiResultsCache slot the panel reads on reopen).
app.patch("/api/applications/:id/letter-inputs", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ selectedAngles?: string[]; jobNotes?: string; openingSentence?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  await persistAiResult(id, "letter-inputs", body as unknown as Record<string, unknown>);
  return c.json({ ok: true });
});

// ─── Near-duplicate letters ───────────────────────────────────
/** Other applications of this user whose current letter shares ≥ SIMILAR_LETTER_THRESHOLD of its phrases with `body`. */
async function findSimilarLetters(userId: string, appId: string, body: string): Promise<{ id: string; company: string; role: string; pct: number }[]> {
  if (!body.trim()) return [];
  const rows = await db.select({ id: applications.id, company: applications.company, role: applications.role, cache: applications.aiResultsCache })
    .from(applications).where(and(eq(applications.userId, userId), ne(applications.id, appId)));
  const out: { id: string; company: string; role: string; pct: number }[] = [];
  for (const r of rows) {
    let other = "";
    try { other = (JSON.parse(r.cache ?? "{}") as Record<string, { body?: string }>)["cover-letter"]?.body ?? ""; } catch { /* ignore */ }
    const sim = other ? letterSimilarity(body, other) : 0;
    if (sim >= SIMILAR_LETTER_THRESHOLD) out.push({ id: r.id, company: r.company, role: r.role, pct: Math.round(sim * 100) });
  }
  return out.sort((a, b) => b.pct - a.pct).slice(0, 3);
}

// Letters to other companies that are nearly the same as this application's current letter
app.get("/api/applications/:id/letter-similarity", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  let body = "";
  try { body = (JSON.parse(app_.aiResultsCache ?? "{}") as Record<string, { body?: string }>)["cover-letter"]?.body ?? ""; } catch { /* ignore */ }
  return c.json({ similar: await findSimilarLetters(userId, id, body) });
});

// ─── Schnupperlehre debrief → Lehrstelle ──────────────────────
function readCache(raw: string | null | undefined): Record<string, Record<string, unknown>> {
  try { return JSON.parse(raw ?? "{}"); } catch { return {}; }
}

// Saves the taster debrief (aiResultsCache["schnupper-debrief"]); bridge markers are kept server-side
app.patch("/api/applications/:id/schnupper-debrief", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const prev = normalizeDebrief(readCache(app_.aiResultsCache)["schnupper-debrief"]);
  const next = { ...normalizeDebrief(await c.req.json()), bridgedTo: prev.bridgedTo, savedToProfile: prev.savedToProfile };
  await persistAiResult(id, "schnupper-debrief", next as Record<string, unknown>);
  return c.json(next);
});

/** Writes the taster into the pupil profile (experience of kind "schnupper" for this company). */
async function saveTasterToProfile(userId: string, app_: { company: string; apprenticeship: string | null }, debrief: ReturnType<typeof normalizeDebrief>) {
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (!profile) return;
  const next = upsertTasterExperience(parseSchoolProfile(profile.schoolProfile), debrief, { company: app_.company, apprenticeship: app_.apprenticeship });
  await db.update(userProfile).set({ schoolProfile: JSON.stringify(next) }).where(eq(userProfile.userId, userId));
}

app.post("/api/applications/:id/schnupper-debrief/to-profile", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const debrief = normalizeDebrief(readCache(app_.aiResultsCache)["schnupper-debrief"]);
  await saveTasterToProfile(userId, app_, debrief);
  await persistAiResult(id, "schnupper-debrief", { ...debrief, savedToProfile: true });
  return c.json({ ok: true });
});

/**
 * Creates the Lehrstelle application at the same company from a finished Schnupperlehre:
 * copies company, trade and contact, records the taster in the pupil profile and prefills the
 * letter answers ("schon hier geschnuppert" + notes from the debrief). Runs once per taster.
 */
app.post("/api/applications/:id/lehrstelle-from-schnupper", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [src] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!src) return c.json({ error: "Nicht gefunden" }, 404);
  if (normalizeKind(src.applicationKind) !== "schnupperlehre") return c.json({ error: "Nur für Schnupperlehren" }, 400);
  const cache = readCache(src.aiResultsCache);
  const debrief = normalizeDebrief(cache["schnupper-debrief"]);
  if (debrief.bridgedTo) {
    const [exists] = await db.select({ id: applications.id }).from(applications).where(and(eq(applications.id, debrief.bridgedTo), eq(applications.userId, userId))).limit(1);
    if (exists) return c.json({ id: exists.id, existed: true });
  }
  const trade = src.apprenticeship?.trim() || null;
  const school: SchoolAnswers = { knownFrom: "Schnupperlehre", schnupperHere: "yes", schnupperNotes: debriefNotes(debrief) };
  const prevInputs = cache["letter-inputs"] as { school?: SchoolAnswers } | undefined;
  if (prevInputs?.school?.whyJob) school.whyJob = prevInputs.school.whyJob;
  const [created] = await db.insert(applications).values({
    userId,
    company: src.company,
    role: trade ? `Lehrstelle ${trade}` : "Lehrstelle",
    stage: "import_validating",
    location: src.location,
    url: src.url,
    contactPerson: src.contactPerson,
    contactGender: src.contactGender,
    language: src.language,
    applicationKind: "lehrstelle",
    apprenticeship: trade,
    source: "Schnupperlehre",
    aiResultsCache: JSON.stringify({
      "letter-inputs": { school, _savedAt: new Date().toISOString() },
      "schnupper-source": { id: src.id, _savedAt: new Date().toISOString() },
    }),
  }).returning();
  await initTasksForStage(created.id, created.stage);
  await db.insert(applicationActivities).values({ applicationId: created.id, type: "note", title: `Aus Schnupperlehre bei ${src.company} erstellt` });
  await saveTasterToProfile(userId, src, debrief);
  await persistAiResult(id, "schnupper-debrief", { ...debrief, bridgedTo: created.id, savedToProfile: true });
  return c.json({ id: created.id, existed: false }, 201);
});

// Append the freshly-generated cover letter as a version, and restore a chosen version.
// Versions live in aiResultsCache["letter-versions"] = { versions: [{ subject, body, createdAt }] }.
app.post("/api/applications/:id/ai/letter-versions/save", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { subject, body } = await c.req.json<{ subject: string; body: string }>();
  const [app_] = await db.select({ c: applications.aiResultsCache }).from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  let versions: Array<{ subject: string; body: string; createdAt: string }> = [];
  try { versions = (JSON.parse(app_.c ?? "{}")["letter-versions"]?.versions ?? []) as typeof versions; } catch { /* ignore */ }
  versions.push({ subject, body, createdAt: new Date().toISOString() });
  await persistAiResult(id, "letter-versions", { versions });
  return c.json({ versions });
});

// Update the CURRENT version in place (manual inline edits of the letter). Unlike
// /save this does NOT append a new version — it overwrites versions[index] (keeping
// its original createdAt) and keeps the shown cover-letter in sync. A new version is
// only ever created by the AI "adjust" flow (/save).
app.post("/api/applications/:id/ai/letter-versions/update", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { index, subject, body } = await c.req.json<{ index: number; subject: string; body: string }>();
  const [app_] = await db.select({ c: applications.aiResultsCache }).from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  let versions: Array<{ subject: string; body: string; createdAt: string }> = [];
  try { versions = (JSON.parse(app_.c ?? "{}")["letter-versions"]?.versions ?? []) as typeof versions; } catch { /* ignore */ }
  if (index >= 0 && index < versions.length) {
    versions[index] = { subject, body, createdAt: versions[index].createdAt };
    await persistAiResult(id, "letter-versions", { versions });
  }
  await persistAiResult(id, "cover-letter", { subject, body });
  return c.json({ versions });
});

app.post("/api/applications/:id/ai/letter-versions/restore", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { index } = await c.req.json<{ index: number }>();
  const [app_] = await db.select({ c: applications.aiResultsCache }).from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  let versions: Array<{ subject: string; body: string; createdAt: string }> = [];
  try { versions = (JSON.parse(app_.c ?? "{}")["letter-versions"]?.versions ?? []) as typeof versions; } catch { /* ignore */ }
  const v = versions[index];
  if (!v) return c.json({ error: "Version nicht gefunden" }, 404);
  await persistAiResult(id, "cover-letter", { subject: v.subject, body: v.body });
  return c.json({ subject: v.subject, body: v.body });
});

// Cover-letter export to Google Doc
app.post("/api/applications/:id/ai/cover-letter/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { subject, body, language: bodyLang } = await c.req.json<{ subject: string; body: string; language?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const coverLetterToken = await getDriveAccessToken(userId);
  if (!coverLetterToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  // Prefer language from request body (avoids race condition when user just switched the toggle)
  const lang = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const coverDocTitle = lang === "en"
    ? `Cover Letter – ${app_.role} @ ${app_.company}`
    : `Anschreiben – ${app_.role} @ ${app_.company}`;

  // Use the same getActiveTemplateId helper as all other export endpoints
  const templateFileId = getActiveTemplateId(profile?.docTemplates, "cover-letter", lang);

  try {
    let docUrl: string;
    if (templateFileId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company, ROLLE: app_.role ?? "",
        DATUM: new Date().toLocaleDateString(lang === "en" ? "en-GB" : "de-CH", { day: "2-digit", month: "2-digit", year: "numeric" }),
        NAME: profile?.name ?? "", ORT: profile?.location ?? "",
        BETREFF: subject ?? "", ANSCHREIBEN: body ?? "",
      };
      const result = await createDocFromTemplate(coverLetterToken, templateFileId, coverDocTitle, placeholders, app_.googleFolderId ?? null);
      docUrl = result.docUrl;
      if (result.templateMissing) return c.json({ docUrl, templateMissing: result.templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${coverLetterToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: coverDocTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
      const doc = await docRes.json() as { documentId: string };
      docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${coverLetterToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: `${subject}\n\n${body}` } }] })
      });
    }
    return c.json({ docUrl });
  } catch (err) {
    console.error("cover-letter export-doc error:", err);
    return c.json({ error: "Export fehlgeschlagen" }, 502);
  }
});

// Email Draft
app.post("/api/applications/:id/ai/email-draft", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, type, additionalContext } = await c.req.json<{ ai: AiConfig; type: "application" | "followup" | "decline" | "feedback" | "linkedin" | "thanks"; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const typeDescriptions = {
    application: "eine Bewerbungs-Email (kurze Begleit-Email zur Bewerbung)",
    followup: "eine freundliche Follow-up-Email (3-4 Wochen nach Bewerbung, höflich nach Stand fragen)",
    decline: "eine höfliche Absage-Email (du hast eine andere Stelle angenommen)",
    feedback: "eine höfliche Email um konstruktives Feedback zur Absage zu bitten (kurz und professionell, max. 100 Wörter im Body)",
    linkedin: "eine kurze LinkedIn-Vernetzungsnachricht an HR/Hiring Manager (max. 300 Zeichen, freundlich und professionell)",
    thanks: normalizeKind(app_.applicationKind) === "schnupperlehre"
      ? "eine kurze Dankesmail nach der Schnupperlehre (Dank für die Schnuppertage, ein konkretes Erlebnis, Interesse an einer Lehrstelle ausdrücken)"
      : "eine kurze Dankesmail nach dem Vorstellungsgespräch (Dank für das Gespräch, Interesse bekräftigen)"
  };
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const schoolMail = isSchoolApp(profile, app_)
    ? `\nAbsender ist eine Schülerin oder ein Schüler (14–16 Jahre), es geht um ${normalizeKind(app_.applicationKind) === "schnupperlehre" ? "eine Schnupperlehre" : "eine Lehrstelle"}${app_.apprenticeship ? ` als ${app_.apprenticeship}` : ""}. Schreib höflich (Sie-Form an den Betrieb), einfach und echt wie ein Jugendlicher, ohne Business-Floskeln, max. 100 Wörter im Body, Schweizer Schreibweise (ss statt ß). Konkrete Erlebnisse nur, wenn sie unten genannt sind, sonst [Platzhalter].`
    : "";
  const system = `${langPrompt(lang_)} Schreibe ${typeDescriptions[type]}. Professionell, klar, nicht zu lang (max. 150 Wörter im Body, ausser bei linkedin: max. 300 Zeichen).${schoolMail}
Erkenne die Sprache der Stellenbeschreibung und schreibe in dieser Sprache.
Antworte NUR mit JSON: { "subject": "<Betreff>", "body": "<Email-Text>" }`;
  const contacts = await db.select().from(applicationContacts).where(eq(applicationContacts.applicationId, id)).limit(1);
  const contact = contacts[0];
  const debrief = type === "thanks" ? debriefNotes(normalizeDebrief(readCache(app_.aiResultsCache)["schnupper-debrief"])) : "";
  const recipient = contact ? `${contact.name}${contact.role ? ` (${contact.role})` : ""}` : app_.contactPerson ? `${app_.contactPerson}${salutationPrompt(lang_, app_.contactPerson, app_.contactGender) ? ` — ${salutationPrompt(lang_, app_.contactPerson, app_.contactGender)}` : ""}` : schoolMail ? "Ansprechperson für Lernende" : "HR-Team";
  const user = `Absender: ${profile?.name ?? ""} (${profile?.email ?? ""})\nEmpfänger: ${recipient} bei ${app_.company}\nStelle: ${app_.role}\nStellenbeschreibung: ${app_.description?.slice(0, 500) ?? ""}${debrief ? `\nErlebnisse aus der Schnupperlehre: ${debrief}` : ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { subject: string; body: string };
    return c.json(parsed);
  } catch (err) {
    console.error("email-draft error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Interview Preparation (Chris Voss method + STAR + role-specific)
app.post("/api/applications/:id/ai/interview-prep", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  if (isSchoolApp(profile, app_)) {
    // School leavers: taster days / apprenticeship interview — same JSON keys, school meaning
    const kind = normalizeKind(app_.applicationKind);
    const taster = kind === "schnupperlehre";
    const what = taster ? "die Schnuppertage" : kind === "praktikum" ? "das Gespräch für das Praktikum" : "das Vorstellungsgespräch für die Lehrstelle";
    const trade = app_.apprenticeship?.trim() || app_.role;
    const sys = `${langPrompt(lang_)} Du bereitest eine Schülerin oder einen Schüler (14–16 Jahre) auf ${what} als ${trade} bei ${app_.company} vor. Schreib per Du, einfach, konkret und ermutigend. Keine Verhandlungstaktik, keine Fachbegriffe aus dem Recruiting.
Antworte NUR mit diesem JSON:
{ "rollenFragen": ["<Frage — Tipp: …>", ...], "starBeispiele": [{ "frage": "<Frage>", "situation": "<Was war los?>", "aufgabe": "<Was war deine Aufgabe?>", "aktion": "<Was hast du gemacht?>", "ergebnis": "<Wie ging es aus?>" }], "vossFragenWhatHow": ["<Vorbereitungspunkt>", ...], "rueckfragen": ["<Frage an den Betrieb>", ...] }
Regeln:
- rollenFragen: 8 Fragen, die ${taster ? "dir während oder am Ende der Schnuppertage gestellt werden" : "Lehrbetriebe Jugendlichen typischerweise stellen"} (z.B. Warum dieser Beruf? Warum unser Betrieb? Was machst du in der Freizeit? Was ist dein Lieblingsfach? Was kannst du gut, was weniger? Wo hast du schon geschnuppert?). Jede als "Frage — Tipp: …" mit einem kurzen Tipp, wie du aus deinem Schülerprofil antworten kannst.
- starBeispiele: 3 kurze Beispiele zum Erzählen, nur aus echten Erfahrungen im Schülerprofil (Ämtli, Verein, Taschengeldjob, Schulprojekt, Schnupperlehre). Fehlt ein passendes Erlebnis, schreib "[eigenes Beispiel einsetzen]" — nichts erfinden.
- vossFragenWhatHow: 6 praktische Punkte zur Vorbereitung (${taster ? "Kleidung, Material, Znüni, Anreise und Pünktlichkeit, Handy, Verhalten im Betrieb" : "Unterlagen mitnehmen, Kleidung, Anreise und Pünktlichkeit, Begrüssung, Handy aus, Nachfragen zum Ablauf"}).
- rueckfragen: 5 Fragen, die du dem Betrieb stellen kannst (z.B. Wie sieht ein typischer Arbeitstag aus? Wie viele Lernende gibt es? Wo ist die Berufsschule?).
- Testresultate und Noten nur erwähnen, wenn sie im Schülerprofil als gut aufgeführt sind.`;
    const ctx = schoolContext(profile, app_);
    const usr = `Beruf: ${trade}\nBetrieb: ${app_.company}\nInserat: ${app_.description?.slice(0, 1500) ?? ""}\n\n${ctx || "Kein Schülerprofil hinterlegt."}`;
    try {
      const parsed = extractJson(await callAi(sys, usr, ai, additionalContext)) as Record<string, unknown>;
      return c.json({ ...parsed, school: true, kind });
    } catch (err) {
      console.error("interview-prep (school) error:", err);
      return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
    }
  }
  const system = `${langPrompt(lang_)} Du bist ein erfahrener Interview-Coach und kennst die Methoden von Chris Voss ("Never Split the Difference").
Erstelle eine umfassende Interviewvorbereitung basierend auf der Rolle und dem Kandidatenprofil.
Antworte NUR mit diesem JSON:
{
  "rollenFragen": ["<Frage 1>", ...],
  "starBeispiele": [
    { "frage": "<typische Verhaltensfrage>", "situation": "<aus dem CV>", "aufgabe": "<Aufgabe>", "aktion": "<konkrete Aktion>", "ergebnis": "<messbares Ergebnis>" }
  ],
  "vossFragenWhatHow": ["<What/How-Frage 1>", ...],
  "rueckfragen": ["<Rückfrage an Interviewer 1>", ...]
}
Regeln:
- rollenFragen: 8-10 rollenspezifische Fragen (keine allgemeinen wie "Stellen Sie sich vor")
- starBeispiele: 3 STAR-Beispiele, nutze konkrete Erfahrungen aus dem Lebenslauf
- vossFragenWhatHow: 5-6 Fragen die mit "Was" oder "Wie" (oder "What"/"How") beginnen, taktisch intelligent (nach Erwartungen, Entscheidungsprozessen, Erfolgsmetriken fragen)
- rueckfragen: 5 gute Rückfragen die Interesse und Vorbereitung zeigen`;
  const interviewDocsContext = await loadDocumentsContext(userId);
  const user = `Rolle: ${app_.role}\nUnternehmen: ${app_.company}\nBeschreibung: ${app_.description?.slice(0, 2000) ?? ""}\n\nKandidatenprofil:\n${profile?.masterCv?.slice(0, 2500) ?? "Kein Profil hinterlegt"}${interviewDocsContext ? `\n\n${interviewDocsContext}` : ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as {
      rollenFragen: string[];
      starBeispiele: { frage: string; situation: string; aufgabe: string; aktion: string; ergebnis: string }[];
      vossFragenWhatHow: string[];
      rueckfragen: string[];
    };
    return c.json(parsed);
  } catch (err) {
    console.error("interview-prep error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Export Interview Prep to Google Doc
app.post("/api/applications/:id/ai/interview-prep/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { interviewPrep } = await c.req.json<{ interviewPrep: {
    rollenFragen: string[];
    starBeispiele: { frage: string; situation: string; aufgabe: string; aktion: string; ergebnis: string }[];
    vossFragenWhatHow: string[];
    rueckfragen: string[];
  } }>();
  if (!interviewPrep) return c.json({ error: "Keine Interview-Daten übergeben" }, 400);

  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const [interviewPrepProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const ivLang = (app_ as typeof app_ & { language?: string }).language;
  const interviewTemplateId = getActiveTemplateId(interviewPrepProfile?.docTemplates, "interview-prep", ivLang);

  const sep = "═".repeat(48);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  let content = `Interview-Vorbereitung: ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `${sep}\nROLLENSPEZIFISCHE FRAGEN\n${sep}\n\n`;
  content += interviewPrep.rollenFragen.map((q, i) => `${i + 1}. ${q}`).join("\n") + "\n\n";
  content += `${sep}\nCHRIS VOSS "WHAT / HOW"-FRAGEN\n${sep}\nTaktische offene Fragen nach "Never Split the Difference"\n\n`;
  content += interviewPrep.vossFragenWhatHow.map(q => `→ ${q}`).join("\n") + "\n\n";
  content += `${sep}\nSTAR-BEISPIELE\n${sep}\n\n`;
  content += interviewPrep.starBeispiele.map((s, i) =>
    `Beispiel ${i + 1}: ${s.frage}\nS (Situation): ${s.situation}\nT (Aufgabe): ${s.aufgabe}\nA (Aktion): ${s.aktion}\nR (Ergebnis): ${s.ergebnis}`
  ).join("\n\n") + "\n\n";
  content += `${sep}\nMEINE RÜCKFRAGEN\n${sep}\n\n`;
  content += interviewPrep.rueckfragen.map(q => `? ${q}`).join("\n");

  const docTitle = `Interview-Prep – ${app_.role} @ ${app_.company}`;
  try {
    if (interviewTemplateId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: date,
        NAME: interviewPrepProfile?.name ?? "",
        FRAGEN: interviewPrep.rollenFragen.map((q, i) => `${i+1}. ${q}`).join("\n"),
        STAR: interviewPrep.starBeispiele.map((s, i) => `Beispiel ${i+1}: ${s.frage}\nS: ${s.situation}\nT: ${s.aufgabe}\nA: ${s.aktion}\nR: ${s.ergebnis}`).join("\n\n"),
        VOSS_FRAGEN: interviewPrep.vossFragenWhatHow.map(q => `→ ${q}`).join("\n"),
        RUECKFRAGEN: interviewPrep.rueckfragen.map(q => `• ${q}`).join("\n"),
      };
      const { docId, docUrl, templateMissing } = await createDocFromTemplate(token, interviewTemplateId, docTitle, placeholders, app_.googleFolderId ?? null);
      await db.insert(applicationDocuments).values({
        applicationId: id, type: "other", name: docTitle,
        status: "draft", googleDocId: docId, googleDocUrl: docUrl
      });
      return c.json({ docUrl, title: docTitle, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) {
        const errBody = await docRes.json().catch(() => ({})) as { error?: { message?: string } };
        const msg = errBody?.error?.message ?? `HTTP ${docRes.status}`;
        return c.json({ error: `Google Docs API: ${msg}` }, 502);
      }
      const doc = await docRes.json() as { documentId: string };

      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
      });

      // Move to application Drive folder if one exists
      if (app_.googleFolderId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${app_.googleFolderId}&removeParents=root&fields=id`, {
          method: "PATCH",
          headers: { "Authorization": `Bearer ${token}` }
        });
      }

      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      // Save as applicationDocument
      await db.insert(applicationDocuments).values({
        applicationId: id, type: "other", name: docTitle,
        status: "draft", googleDocId: doc.documentId, googleDocUrl: docUrl
      });
      return c.json({ docUrl, title: docTitle });
    }
  } catch (err) {
    console.error("interview-prep export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Salary Negotiation Tips
app.post("/api/applications/:id/ai/salary-tips", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const system = `${langPrompt(lang_)} Du bist ein Gehaltsverhandlungs-Coach mit Chris Voss Methodik. Gib konkrete, taktische Tipps.
Antworte NUR mit JSON:
{
  "markteinschätzung": "<1-2 Sätze zum Marktgehalt für diese Rolle>",
  "taktiken": ["<Taktik 1>", ...],
  "formulierungen": ["<konkrete Formulierung>", ...],
  "vossAnker": "<Chris Voss Taktik: Wie man einen hohen Anker setzt ohne zu bluffen>"
}`;
  const user = `Rolle: ${app_.role}\nUnternehmen: ${app_.company}\nGenanntes Gehalt in Stellenanzeige: ${app_.salary ?? "nicht angegeben"}\nLocation: ${app_.location ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { markteinschätzung: string; taktiken: string[]; formulierungen: string[]; vossAnker: string };
    await persistAiResult(id, "salary-tips", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("salary-tips error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.post("/api/applications/:id/ai/salary-tips/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { tips } = await c.req.json<{ tips: { markteinschätzung: string; taktiken: string[]; formulierungen: string[]; vossAnker: string } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `Gehaltsverhandlungs-Tipps – ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `Markteinschätzung:\n${tips.markteinschätzung}\n\n`;
  content += `${sep}\nTAKTIKEN\n${sep}\n\n` + tips.taktiken.map(t => `• ${t}`).join("\n") + "\n\n";
  content += `${sep}\nFORMULIERUNGEN\n${sep}\n\n` + tips.formulierungen.map(f => `• ${f}`).join("\n") + "\n\n";
  content += `${sep}\nCHRIS VOSS ANKER\n${sep}\n\n${tips.vossAnker}`;
  try {
    const { docUrl } = await createBlankDoc(token, `Gehaltsverhandlung – ${app_.role} @ ${app_.company}`, content, app_.googleFolderId ?? null);
    return c.json({ docUrl });
  } catch (err) {
    console.error("salary-tips export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Gehalts-Check Schweiz (Inbox stage)
// ── Glassdoor / Unternehmens-Rating ──
app.post("/api/applications/:id/ai/glassdoor-check", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);

  const companySlug = (app_.company ?? "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const glassdoorUrl = `https://www.glassdoor.com/Search/results.htm?keyword=${encodeURIComponent(app_.company ?? "")}`;
  const kununuUrl   = `https://www.kununu.com/search?q=${encodeURIComponent(app_.company ?? "")}`;
  const linkedinUrl = `https://www.linkedin.com/company/${companySlug}`;

  const system = `Du bist ein Unternehmens-Analyst. Schätze basierend auf deinen Trainingsdaten das Glassdoor-Rating und weitere Kennzahlen für das genannte Unternehmen.
Antworte NUR mit diesem JSON (alle Felder pflichtend):
{
  "rating": number_or_null,
  "reviewCount": number_or_null,
  "ceoApproval": number_or_null,
  "recommendToFriend": number_or_null,
  "confidence": "hoch" | "mittel" | "niedrig",
  "summary": "<2-3 Sätze zu Unternehmenskultur und Mitarbeiterzufriedenheit>",
  "pros": ["<string>"],
  "cons": ["<string>"],
  "hinweis": "<kurze Erklärung über Zuverlässigkeit der Daten>"
}
Felder sind null wenn keine verlässlichen Daten vorhanden. confidence="niedrig" für unbekannte/sehr kleine Unternehmen.`;

  const user = `Unternehmen: ${app_.company}\nBranche (aus Stellenbeschreibung): ${app_.description?.slice(0, 300) ?? "unbekannt"}`;

  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as {
      rating: number | null; reviewCount: number | null;
      ceoApproval: number | null; recommendToFriend: number | null;
      confidence: string; summary: string; pros: string[]; cons: string[]; hinweis: string;
    };
    const result = { ...parsed, glassdoorUrl, kununuUrl, linkedinUrl, updatedAt: new Date().toISOString(), manuallyEdited: false };
    // Persist to DB
    await db.update(applications).set({ glassdoorData: JSON.stringify(result) }).where(eq(applications.id, id));
    return c.json(result);
  } catch (err) {
    console.error("glassdoor-check error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Manuell gespeichertes Rating aktualisieren
app.patch("/api/applications/:id/ai/glassdoor-check", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ rating?: number | null; reviewCount?: number | null; glassdoorUrl?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const existing = app_.glassdoorData ? JSON.parse(app_.glassdoorData) : {};
  const updated = { ...existing, ...body, manuallyEdited: true, updatedAt: new Date().toISOString() };
  await db.update(applications).set({ glassdoorData: JSON.stringify(updated) }).where(and(eq(applications.id, id), eq(applications.userId, userId)));
  return c.json(updated);
});

app.post("/api/applications/:id/ai/kununu-check", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);

  const companySlug = (app_.company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const urlEstimate = `https://www.kununu.com/de/${companySlug}`;

  const system = `Du bist ein Unternehmens-Analyst. Schätze basierend auf deinen Trainingsdaten das Kununu-Rating des genannten Unternehmens (Schweiz/DACH-Raum).
Antworte NUR mit diesem JSON:
{
  "rating": number_or_null,
  "reviewCount": number_or_null,
  "confidence": "hoch" | "mittel" | "niedrig",
  "summary": "<2 Sätze zur Mitarbeiterzufriedenheit laut Kununu>",
  "hinweis": "<kurze Erklärung zur Verlässlichkeit>"
}
rating ist null wenn keine Daten bekannt. confidence="niedrig" für unbekannte/sehr kleine Unternehmen.`;
  const user = `Unternehmen: ${app_.company}\nBeschreibung: ${app_.description?.slice(0, 300) ?? ""}`;

  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { rating: number | null; reviewCount: number | null; confidence: string; summary: string; hinweis: string };
    const result = { ...parsed, url: urlEstimate, updatedAt: new Date().toISOString(), manuallyEdited: false };
    await db.update(applications).set({ kununuData: JSON.stringify(result) }).where(eq(applications.id, id));
    return c.json(result);
  } catch (err) {
    console.error("kununu-check error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.patch("/api/applications/:id/ai/kununu-check", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ rating?: number | null; reviewCount?: number | null; url?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const existing = app_.kununuData ? JSON.parse(app_.kununuData) : {};
  const updated = { ...existing, ...body, manuallyEdited: true, updatedAt: new Date().toISOString() };
  await db.update(applications).set({ kununuData: JSON.stringify(updated) }).where(and(eq(applications.id, id), eq(applications.userId, userId)));
  return c.json(updated);
});

app.post("/api/applications/:id/ai/linkedin-profile", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);

  const companySlug = (app_.company ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const urlEstimate = `https://www.linkedin.com/company/${companySlug}`;

  const system = `Du bist ein Unternehmens-Analyst. Ermittle das LinkedIn-Firmenprofil des genannten Unternehmens.
Antworte NUR mit diesem JSON:
{
  "url": "<LinkedIn-Unternehmensseiten-URL, z.B. https://www.linkedin.com/company/firmenname>",
  "employeeCount": "<geschätzte Mitarbeiterzahl, z.B. '500–1000' oder null>",
  "description": "<1-2 Sätze zum Unternehmen>",
  "hinweis": "<Hinweis ob URL bekannt oder nur geschätzt>"
}`;
  const user = `Unternehmen: ${app_.company}\nBeschreibung: ${app_.description?.slice(0, 300) ?? ""}`;

  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { url: string; employeeCount?: string; description?: string; hinweis: string };
    const result = { ...parsed, url: parsed.url || urlEstimate, updatedAt: new Date().toISOString(), manuallyEdited: false };
    await db.update(applications).set({ linkedinData: JSON.stringify(result) }).where(eq(applications.id, id));
    return c.json(result);
  } catch (err) {
    console.error("linkedin-profile error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.patch("/api/applications/:id/ai/linkedin-profile", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ url?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const existing = app_.linkedinData ? JSON.parse(app_.linkedinData) : {};
  const updated = { ...existing, ...body, manuallyEdited: true, updatedAt: new Date().toISOString() };
  await db.update(applications).set({ linkedinData: JSON.stringify(updated) }).where(and(eq(applications.id, id), eq(applications.userId, userId)));
  return c.json(updated);
});

app.post("/api/applications/:id/ai/salary-check", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const system = `${langPrompt(lang_)} Du bist ein Schweizer Lohnexperte. Analysiere die Stellenausschreibung und ermittle ein realistisches Lohnband für die Schweiz. Berücksichtige: Titel/Level, Branche, Region (falls angegeben), Unternehmensgrösse. Antworte NUR mit JSON:
{ "lohnband": { "min": number, "max": number, "median": number }, "waehrung": "CHF", "basis": "Jahresbrutto", "begruendung": "<string 2-3 Sätze>", "faktoren": ["<string>"] }`;
  const user = `Stelle: ${app_.role}\nUnternehmen: ${app_.company}\nBranche (falls erkennbar): aus Stellenbeschreibung ableiten\nStellenbeschreibung:\n${app_.description?.slice(0, 2000) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { lohnband: { min: number; max: number; median: number }; waehrung: string; basis: string; begruendung: string; faktoren: string[] };
    await persistAiResult(id, "salary-check", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("salary-check error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Export Salary Check to Google Doc
app.post("/api/applications/:id/ai/salary-check/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { salaryCheck } = await c.req.json<{ salaryCheck: { lohnband: { min: number; max: number; median: number }; waehrung: string; basis: string; begruendung: string; faktoren: string[] } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const salaryDocToken = await getDriveAccessToken(userId);
  if (!salaryDocToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const [salaryProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const salaryLang = (app_ as typeof app_ & { language?: string }).language;
  const salaryTemplateId = getActiveTemplateId(salaryProfile?.docTemplates, "salary-check", salaryLang);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `Gehalts-Check Schweiz: ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `${sep}\nLOHNBAND\n${sep}\n\n`;
  content += `Minimum:  CHF ${salaryCheck.lohnband.min.toLocaleString("de-CH")}\n`;
  content += `Median:   CHF ${salaryCheck.lohnband.median.toLocaleString("de-CH")}\n`;
  content += `Maximum:  CHF ${salaryCheck.lohnband.max.toLocaleString("de-CH")}\n`;
  content += `Basis: ${salaryCheck.basis}\n\n`;
  content += `${sep}\nBEGRÜNDUNG\n${sep}\n\n${salaryCheck.begruendung}\n\n`;
  if (salaryCheck.faktoren.length > 0) {
    content += `${sep}\nEINFLUSSFAKTOREN\n${sep}\n\n`;
    content += salaryCheck.faktoren.map(f => `• ${f}`).join("\n");
  }
  const docTitle = `Gehalts-Check – ${app_.role} @ ${app_.company}`;
  try {
    if (salaryTemplateId) {
      const salaryData = salaryCheck as unknown as Record<string, unknown>;
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: date,
        LOHNBAND: `${salaryCheck.lohnband?.min ?? "?"} – ${salaryCheck.lohnband?.max ?? "?"} ${salaryCheck.waehrung ?? "CHF"} (Median: ${salaryCheck.lohnband?.median ?? "?"})`,
        TAKTIKEN: (Array.isArray(salaryData.taktiken) ? (salaryData.taktiken as string[]) : []).join("\n"),
        FORMULIERUNGEN: (Array.isArray(salaryData.formulierungen) ? (salaryData.formulierungen as string[]) : []).join("\n"),
        VOSS_ANKER: String(salaryData.vossAnker ?? ""),
      };
      const { docUrl, templateMissing } = await createDocFromTemplate(salaryDocToken, salaryTemplateId, docTitle, placeholders, app_.googleFolderId ?? null);
      return c.json({ docUrl, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${salaryDocToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Docs API fehlgeschlagen" }, 502);
      const doc = await docRes.json() as { documentId: string };
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${salaryDocToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
      });
      if (app_.googleFolderId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${app_.googleFolderId}&removeParents=root&fields=id`, {
          method: "PATCH", headers: { "Authorization": `Bearer ${salaryDocToken}` }
        });
      }
      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      return c.json({ docUrl });
    }
  } catch (err) {
    console.error("salary-check export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// ATS-Keywords extrahieren (Inbox stage)
app.post("/api/applications/:id/ai/ats-keywords", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const system = `${langPrompt(lang_)} Du bist ein Recruiting-Experte. Extrahiere die wichtigsten Keywords für ATS-Systeme aus der Stellenbeschreibung. Antworte NUR mit JSON:
{ "mustHave": ["<string>"], "niceToHave": ["<string>"], "softSkills": ["<string>"], "tools": ["<string>"] }`;
  const user = `Stellenbeschreibung:\n${app_.description?.slice(0, 2500) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { mustHave: string[]; niceToHave: string[]; softSkills: string[]; tools: string[] };
    await persistAiResult(id, "ats-keywords", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("ats-keywords error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Unternehmens- & Branchenrecherche (Pending stage)
app.post("/api/applications/:id/ai/company-research", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const [crProfile] = await db.select({ persona: userProfile.persona }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (isSchoolApp(crProfile, app_)) {
    // School leavers: what the company does + ideas for "why this company" — no market analysis
    const trade = app_.apprenticeship?.trim() || app_.role;
    const sys = `${langPrompt(lang_)} Du hilfst einer Schülerin oder einem Schüler (14–16 Jahre), den Lehrbetrieb ${app_.company} kennen zu lernen, um sich als ${trade} zu bewerben. Schreib per Du und in einfachen Worten.
Antworte NUR mit JSON: { "unternehmensueberblick": "<2–3 Sätze: was der Betrieb macht, für wen>", "branche": "<Branche>", "unternehmenskultur": "<was man über die Arbeit und die Lernenden dort weiss>", "aktuelleThemen": ["<Idee für «Warum dieser Betrieb»>", ...], "marktposition": "", "wettbewerber": [], "gespraechsthemen": [] }
Regeln:
- Nur was im Inserat steht oder über diesen Betrieb allgemein bekannt ist. Bei kleinen Betrieben weisst du oft nichts Sicheres: dann schreib "[auf der Website nachschauen: …]" mit dem, was die Schülerin nachschauen soll (z.B. Projekte, Produkte, Anzahl Lernende). Erfinde keine Zahlen, Auszeichnungen oder Projekte.
- aktuelleThemen: 4 konkrete Ideen, was die Schülerin im Anschreiben bei «Warum dieser Betrieb» schreiben könnte, jeweils mit dem Hinweis, was sie dafür selbst nachschauen oder erlebt haben muss.`;
    const usr = `Betrieb: ${app_.company}\nBeruf: ${trade}\nOrt: ${app_.location ?? ""}\nInserat:\n${app_.description?.slice(0, 2000) ?? ""}`;
    try {
      const parsed = { ...(extractJson(await callAi(sys, usr, ai, additionalContext)) as Record<string, unknown>), marktposition: "", wettbewerber: [], gespraechsthemen: [], school: true };
      await persistAiResult(id, "company-research", parsed);
      return c.json(parsed);
    } catch (err) {
      console.error("company-research (school) error:", err);
      return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
    }
  }
  const system = `${langPrompt(lang_)} Du bist ein Business-Analyst. Erstelle eine strukturierte Unternehmens- und Branchenrecherche basierend auf den verfügbaren Informationen. Antworte NUR mit JSON:
{ "unternehmensueberblick": "<string>", "branche": "<string>", "marktposition": "<string>", "unternehmenskultur": "<string>", "wettbewerber": ["<string>"], "aktuelleThemen": ["<string>"], "gespraechsthemen": ["<string>"] }`;
  const user = `Unternehmen: ${app_.company}\nRolle: ${app_.role}\nStellenbeschreibung:\n${app_.description?.slice(0, 2000) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { unternehmensueberblick: string; branche: string; marktposition: string; unternehmenskultur: string; wettbewerber: string[]; aktuelleThemen: string[]; gespraechsthemen: string[] };
    await persistAiResult(id, "company-research", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("company-research error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Export Company Research to Google Doc
app.post("/api/applications/:id/ai/company-research/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { research } = await c.req.json<{ research: { unternehmensueberblick: string; branche: string; marktposition: string; unternehmenskultur: string; wettbewerber: string[]; aktuelleThemen: string[]; gespraechsthemen: string[] } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const compResToken = await getDriveAccessToken(userId);
  if (!compResToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const [compResProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const compResLang = (app_ as typeof app_ & { language?: string }).language;
  const compResTemplateId = getActiveTemplateId(compResProfile?.docTemplates, "company-research", compResLang);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `Unternehmensrecherche: ${app_.company} – ${app_.role}\n${date}\n\n`;
  content += `${sep}\nUNTERNEHMENSÜBERBLICK\n${sep}\n\n${research.unternehmensueberblick}\n\n`;
  content += `Branche: ${research.branche}\n\n`;
  content += `${sep}\nMARKTPOSITION\n${sep}\n\n${research.marktposition}\n\n`;
  content += `${sep}\nUNTERNEHMENSKULTUR\n${sep}\n\n${research.unternehmenskultur}\n\n`;
  if (research.wettbewerber.length > 0) {
    content += `${sep}\nWETTBEWERBER\n${sep}\n\n${research.wettbewerber.map(w => `• ${w}`).join("\n")}\n\n`;
  }
  if (research.aktuelleThemen.length > 0) {
    content += `${sep}\nAKTUELLE THEMEN\n${sep}\n\n${research.aktuelleThemen.map(t => `• ${t}`).join("\n")}\n\n`;
  }
  if (research.gespraechsthemen.length > 0) {
    content += `${sep}\nGESPRÄCHSTHEMEN FÜRS INTERVIEW\n${sep}\n\n${research.gespraechsthemen.map(t => `💡 ${t}`).join("\n")}`;
  }
  const docTitle = `Unternehmensrecherche – ${app_.company}`;
  const researchData = research as unknown as Record<string, unknown>;
  try {
    if (compResTemplateId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: date,
        UNTERNEHMENSUEBERBLICK: String(researchData.unternehmensueberblick ?? ""),
        BRANCHE: String(researchData.branche ?? ""),
        MARKTPOSITION: String(researchData.marktposition ?? ""),
        KULTUR: String(researchData.unternehmenskultur ?? ""),
        WETTBEWERBER: Array.isArray(researchData.wettbewerber) ? (researchData.wettbewerber as string[]).join("\n") : String(researchData.wettbewerber ?? ""),
        AKTUELLE_THEMEN: Array.isArray(researchData.aktuelleThemen) ? (researchData.aktuelleThemen as string[]).join("\n") : String(researchData.aktuelleThemen ?? ""),
      };
      const { docUrl, templateMissing } = await createDocFromTemplate(compResToken, compResTemplateId, docTitle, placeholders, app_.googleFolderId ?? null);
      return c.json({ docUrl, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${compResToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Docs API fehlgeschlagen" }, 502);
      const doc = await docRes.json() as { documentId: string };
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${compResToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
      });
      if (app_.googleFolderId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${app_.googleFolderId}&removeParents=root&fields=id`, {
          method: "PATCH", headers: { "Authorization": `Bearer ${compResToken}` }
        });
      }
      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      return c.json({ docUrl });
    }
  } catch (err) {
    console.error("company-research export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Ackermann-Verhandlungs-Script (Pending stage)
app.post("/api/applications/:id/ai/ackermann-script", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const system = `${langPrompt(lang_)} Du bist ein Experte für Gehaltsverhandlung aus BEWERBER-Perspektive nach dem Ackermann-Modell (Chris Voss, "Never Split the Difference"). Der Bewerber ist der VERKÄUFER seiner Arbeitskraft — er verhandelt von OBEN nach UNTEN zum Zielgehalt hin, nicht umgekehrt.

Ackermann-Modell für Bewerber (Verkäufer-Perspektive):
1. Zielgehalt = was der Bewerber wirklich erhalten möchte (aus Lohnband / Profil ableiten)
2. Ankergebot (Einstieg) = ca. 120–130% des Zielgehalts — deutlich HÖHER ansetzen, um den Verhandlungsrahmen nach oben zu verschieben
3. Verhandlungsschritte: In 3–4 Runden mit ABNEHMENDEN Zugeständnissen zum Zielgehalt hin
   - Runde 1: Ankergebot nennen (kalibrierte Voss-Frage anhängen)
   - Runde 2: ca. 65% des Abstands (Anker→Ziel) abbauen → immer noch deutlich über Ziel
   - Runde 3: ca. 85% des Abstands abbauen → nahe am Ziel
   - Runde 4 (falls nötig): Zielgehalt mit ungerader Zahl (z.B. 131'750 statt 132'000) + nicht-monetäre Punkte anbieten
4. Ungerade Endzahl signalisiert: "Das ist meine exakte Untergrenze, sorgfältig kalkuliert"
5. Voss-Anker-Formulierung: Empathisch-taktische Eröffnung die den hohen Anker begründet

Antworte NUR mit JSON:
{ "zielgehalt": number, "ankergebot": number, "schritte": [{ "runde": number, "angebot": number, "formulierung": "<string>", "taktik": "<string>" }], "nichtmonetaer": ["<string>"], "vossAnker": "<string>" }`;
  const ackerDocsContext = await loadDocumentsContext(userId);
  const user = `Rolle: ${app_.role}\nUnternehmen: ${app_.company}\nLohnband (falls bekannt): ${app_.salary ?? "nicht angegeben"}\nStellenbeschreibung:\n${app_.description?.slice(0, 1500) ?? ""}\nProfil des Kandidaten: ${profile?.masterCv?.slice(0, 1000) ?? "Kein Profil hinterlegt"}${ackerDocsContext ? `\n\n${ackerDocsContext}` : ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { zielgehalt: number; ankergebot: number; schritte: Array<{ runde: number; angebot: number; formulierung: string; taktik: string }>; nichtmonetaer: string[]; vossAnker: string };
    await persistAiResult(id, "ackermann-script", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("ackermann-script error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Export Ackermann Script to Google Doc
app.post("/api/applications/:id/ai/ackermann-script/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { script } = await c.req.json<{ script: { zielgehalt: number; ankergebot: number; schritte: Array<{ runde: number; angebot: number; formulierung: string; taktik: string }>; nichtmonetaer: string[]; vossAnker: string } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const ackerToken = await getDriveAccessToken(userId);
  if (!ackerToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const [ackerProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const ackerLang = (app_ as typeof app_ & { language?: string }).language;
  const ackerTemplateId = getActiveTemplateId(ackerProfile?.docTemplates, "ackermann-script", ackerLang);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "═".repeat(48);
  let content = `Ackermann-Verhandlungs-Script: ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `${sep}\nZIELGEHALT & ANKERLOHN\n${sep}\n\n`;
  content += `Zielgehalt:   CHF ${script.zielgehalt.toLocaleString("de-CH")}\n`;
  content += `Ankergebot:   CHF ${script.ankergebot.toLocaleString("de-CH")} (Einstiegsangebot ~120–130% des Zielgehalts)\n\n`;
  content += `${sep}\nVERHANDLUNGSSCHRITTE\n${sep}\n\n`;
  content += script.schritte.map(s =>
    `Runde ${s.runde} — CHF ${s.angebot.toLocaleString("de-CH")}\nFormulierung: "${s.formulierung}"\nTaktik: ${s.taktik}`
  ).join("\n\n") + "\n\n";
  content += `${sep}\nCHRIS VOSS ANKER-FORMULIERUNG\n${sep}\n\n${script.vossAnker}\n\n`;
  if (script.nichtmonetaer.length > 0) {
    content += `${sep}\nNICHT-MONETÄRE ALTERNATIVEN\n${sep}\n\n`;
    content += script.nichtmonetaer.map(n => `• ${n}`).join("\n");
  }
  const docTitle = `Ackermann-Script – ${app_.role} @ ${app_.company}`;
  const scriptData = script as unknown as Record<string, unknown>;
  try {
    if (ackerTemplateId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: date,
        ZIELGEHALT_ANKER: `Zielgehalt: ${scriptData.zielgehalt ?? "?"}\nAnkergebot: ${scriptData.ankergebot ?? "?"}`,
        SCHRITTE: Array.isArray(scriptData.schritte) ? (scriptData.schritte as string[]).map((s, i) => `${i+1}. ${s}`).join("\n") : String(scriptData.schritte ?? ""),
        NICHTMONETAER: Array.isArray(scriptData.nichtmonetaer) ? (scriptData.nichtmonetaer as string[]).join("\n") : String(scriptData.nichtmonetaer ?? ""),
        VOSS_ANKER: String(scriptData.vossAnker ?? ""),
      };
      const { docUrl, templateMissing } = await createDocFromTemplate(ackerToken, ackerTemplateId, docTitle, placeholders, app_.googleFolderId ?? null);
      return c.json({ docUrl, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${ackerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Docs API fehlgeschlagen" }, 502);
      const doc = await docRes.json() as { documentId: string };
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${ackerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
      });
      if (app_.googleFolderId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${app_.googleFolderId}&removeParents=root&fields=id`, {
          method: "PATCH", headers: { "Authorization": `Bearer ${ackerToken}` }
        });
      }
      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      return c.json({ docUrl });
    }
  } catch (err) {
    console.error("ackermann-script export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

const REVIEW_LANG_NAMES: Record<string, string> = { de: "German (Deutsch)", en: "English", fr: "French (Français)" };

/** Letter review: explanations in the reader's UI language, quoted/proposed letter wording in the letter's language. */
function reviewLangDirective(uiLang: string, letterLang: string): string {
  const ui = REVIEW_LANG_NAMES[uiLang] ?? REVIEW_LANG_NAMES.de;
  const letter = REVIEW_LANG_NAMES[letterLang] ?? REVIEW_LANG_NAMES.de;
  if (ui === letter) return `IMPORTANT: Write ALL output strictly in ${ui}, regardless of the language of the instructions.`;
  return `IMPORTANT — two languages. The cover letter is written in ${letter}; the person reading this review reads ${ui}.
- Write every explanation, assessment and instruction in ${ui}: "gesamteindruck", "staerken", "verbesserungen", "tonalitaet" and the instruction text of each "promptVorschlaege" entry. Do NOT write them in German just because these instructions are German (unless ${ui} is German).
- Keep in ${letter}, verbatim: every quote taken from the letter, every entry of "cliches" (they are quotes), and any replacement wording proposed for the letter (put it in quotes inside the ${ui} sentence).
Example for a ${letter} letter: an instruction sentence in ${ui} that contains a quoted ${letter} phrase.`;
}

// Anschreiben reviewen (Letter stage)
app.post("/api/applications/:id/ai/letter-review", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, coverLetterContent, additionalContext, language: bodyLang, uiLang: bodyUiLang } = await c.req.json<{ ai: AiConfig; coverLetterContent?: string; additionalContext?: string; language?: string; uiLang?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [reviewProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  // Two languages: the letter's (quotes + wording meant for the letter) and the
  // reader's UI language (everything that explains or instructs).
  const lang_ = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const uiLang_ = REVIEW_LANG_NAMES[bodyUiLang ?? ""] ? bodyUiLang! : REVIEW_LANG_NAMES[reviewProfile?.uiLanguage ?? ""] ? reviewProfile!.uiLanguage! : lang_;
  const reviewGuidance = buildLetterGuidance(reviewProfile?.letterConfig, reviewProfile?.persona);
  const reviewHumanize = humanizerPrompt(lang_, reviewProfile?.letterConfig);
  const letterLangName = REVIEW_LANG_NAMES[lang_] ?? REVIEW_LANG_NAMES.de;
  const reviewKind = normalizeKind(app_.applicationKind);
  const schoolReview = isSchoolKind(reviewKind);
  // Body for the deterministic checks (subject excluded) — set below together with letterText
  let letterBody = coverLetterContent?.trim() ?? "";
  let system = `${reviewLangDirective(uiLang_, lang_)}\n\nDu bist ein erfahrener Karriere-Coach. Analysiere das Anschreiben kritisch. Die Korrespondenzsprache dieser Bewerbung ist ${letterLangName}: Beurteile Rechtschreibung, Grammatik, Stil, Anrede, Grussformel und Formulierungen nach den Regeln und Gepflogenheiten dieser Sprache. Ist das Anschreiben ganz oder teilweise in einer anderen Sprache verfasst, nenne das als erste Verbesserung und als ersten Eintrag in "promptVorschlaege".${schoolLeaverReviewNote(normalizeKind(app_.applicationKind)) ? `\n\n${schoolLeaverReviewNote(normalizeKind(app_.applicationKind))}` : ""}${salutationPrompt(lang_, app_.contactPerson, app_.contactGender) ? `\nDie korrekte Anrede für diesen Brief lautet: "${(salutationPrompt(lang_, app_.contactPerson, app_.contactGender).match(/"([^"]+)"/) ?? [])[1]}" — weicht die Anrede im Brief davon ab oder ist sie grammatisch falsch, nenne das als Verbesserung.` : ""}${reviewGuidance ? ` Prüfe zusätzlich, ob es die folgenden Vorgaben des Kandidaten erfüllt, und nenne Abweichungen in "verbesserungen":\n\n${reviewGuidance}` : ""}${reviewHumanize ? `\n\nBewerte das Anschreiben außerdem an diesen Maßstäben für menschliches Schreiben und nenne Verstöße in "verbesserungen" bzw. "cliches":\n${reviewHumanize}` : ""} Antworte NUR mit JSON:
{ "gesamteindruck": "<string>", "staerken": ["<string>"], "verbesserungen": ["<string>"], "cliches": ["<string>"], "tonalitaet": "<string>", "laenge": "too_long | appropriate | too_short", "personalisierung": "weak | medium | strong", "promptVorschlaege": ["<string>"] }
"laenge" und "personalisierung": genau einer der englischen Codes, nicht übersetzen.
"promptVorschlaege": 2-4 fertig formulierte, direkt einsetzbare Anweisungen, mit denen der Kandidat das Anschreiben gezielt anpassen lassen kann (z.B. sinngemäss "Kürze den zweiten Absatz auf zwei Sätze." oder "Ersetze das Klischee '…' durch einen konkreten Beleg aus dem Lebenslauf."). Jede Anweisung muss eigenständig verständlich sein, ohne den Review-Text zu kennen.

${reviewLangDirective(uiLang_, lang_)}`;
  // Auto-source cover letter: explicit content > cached generated letter > error hint
  let letterText = coverLetterContent?.trim() ?? "";
  if (!letterText) {
    try {
      const [cacheRow] = await db.select({ c: applications.aiResultsCache }).from(applications).where(eq(applications.id, id)).limit(1);
      const cache = JSON.parse(cacheRow?.c ?? "{}") as Record<string, { body?: string; subject?: string }>;
      const cached = cache["cover-letter"];
      if (cached?.body) { letterText = cached.subject ? `${cached.subject}\n\n${cached.body}` : cached.body; letterBody = cached.body; }
    } catch { /* ignore */ }
  }
  if (!letterText) letterText = "Kein Anschreiben vorhanden. Bitte zuerst im Tab 'Aktionen' → Phase Anschreiben ein Anschreiben generieren.";
  // School leavers: deterministic checklist + the four criteria the company looks for
  const checks = schoolReview && letterBody
    ? schoolLetterChecks(letterBody, { lang: lang_, kind: reviewKind, company: app_.company, contactPerson: app_.contactPerson, contactGender: app_.contactGender,
        similar: await findSimilarLetters(userId, id, letterBody).then(r => r[0] ? { company: r[0].company, pct: r[0].pct } : null) })
    : undefined;
  if (schoolReview) {
    const hint = checks ? checksForPrompt(checks) : "";
    system += `\n\nZusätzlich für diese Schulabgänger-Bewerbung: Bewerte die vier Kriterien, auf die der Betrieb achtet, und finde Rechtschreib- und Grammatikfehler. Ergänze das JSON um:
"kriterien": { "motivation": K, "passung": K, "zuverlaessigkeit": K, "persoenlichkeit": K } mit K = { "stufe": "strong | ok | weak", "begruendung": "<1 Satz, per Du>", "tipp": "<1 konkreter Tipp, per Du>" },
"rechtschreibung": [{ "fehler": "<Wortlaut im Brief>", "korrektur": "<richtig>" }] (leer, wenn alles stimmt; Schweizer Schreibweise ss statt ß ist korrekt).
"stufe": genau einer der englischen Codes. Motivation = warum dieser Beruf UND dieser Betrieb, konkret belegt; Passung = passt das Profil zum Berufsbild; Zuverlässigkeit = belegt durch Beispiele (Ämtli, Job, Verein …), nicht behauptet; Persönlichkeit = wirkt die Person echt und sympathisch.${hint ? `\n\n${hint}` : ""}

${reviewLangDirective(uiLang_, lang_)}`;
  }
  const user = `Stelle: ${app_.role} bei ${app_.company}\nStellenbeschreibung:\n${app_.description?.slice(0, 1000) ?? ""}\n\nAnschreiben:\n${letterText}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { gesamteindruck: string; staerken: string[]; verbesserungen: string[]; cliches: string[]; tonalitaet: string; laenge: string; personalisierung: string; promptVorschlaege?: string[]; checks?: unknown; kind?: string };
    if (checks) { parsed.checks = checks; parsed.kind = reviewKind; }
    await persistAiResult(id, "letter-review", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("letter-review error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.post("/api/applications/:id/ai/letter-review/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { review } = await c.req.json<{ review: { gesamteindruck: string; staerken: string[]; verbesserungen: string[]; cliches: string[]; tonalitaet: string; laenge: string; personalisierung: string } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `Anschreiben-Review – ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `Gesamteindruck:\n${review.gesamteindruck}\n\n`;
  content += `Tonalität: ${review.tonalitaet}\nLänge: ${review.laenge}\nPersonalisierung: ${review.personalisierung}\n\n`;
  content += `${sep}\nSTÄRKEN\n${sep}\n\n` + review.staerken.map(s => `• ${s}`).join("\n") + "\n\n";
  content += `${sep}\nVERBESSERUNGEN\n${sep}\n\n` + review.verbesserungen.map(v => `• ${v}`).join("\n") + "\n\n";
  content += `${sep}\nCLICHÉS\n${sep}\n\n` + (review.cliches.length > 0 ? review.cliches.map(cl => `• ${cl}`).join("\n") : "Keine gefunden.");
  try {
    const { docUrl } = await createBlankDoc(token, `Anschreiben-Review – ${app_.role} @ ${app_.company}`, content, app_.googleFolderId ?? null);
    return c.json({ docUrl });
  } catch (err) {
    console.error("letter-review export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Eröffnungssätze (Letter stage)
app.post("/api/applications/:id/ai/opening-sentences", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext, language: bodyLang, letterInputs } = await c.req.json<{
    ai: AiConfig; additionalContext?: string; language?: string;
    letterInputs?: { angles?: string[]; jobNotes?: string; school?: SchoolAnswers };
  }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const lang_ = bodyLang ?? (app_ as typeof app_ & { language?: string }).language ?? "de";
  const openingGuidance = buildLetterGuidance(profile?.letterConfig, profile?.persona);
  const openingHumanize = humanizerPrompt(lang_, profile?.letterConfig);
  const openingKind = normalizeKind(app_.applicationKind);
  const openingTask = isSchoolKind(openingKind)
    ? `Du hilfst einer Schulabgängerin / einem Schulabgänger. Generiere 3 verschiedene Eröffnungssätze für ein Anschreiben für eine ${openingKind === "schnupperlehre" ? "Schnupperlehre" : openingKind === "lehrstelle" ? "Lehrstelle" : "Praktikumsstelle"}${app_.apprenticeship ? ` als ${app_.apprenticeship}` : ""}. Jeder Satz sagt direkt und selbstbewusst, worum es geht (z.B. "Ich bewerbe mich um …"), nie "Hiermit möchte ich …", und verbindet das mit einem konkreten Bezug (woher man den Betrieb kennt, ein Erlebnis mit dem Beruf, etwas Konkretes am Betrieb). Einfache Sprache, wie eine gut vorbereitete Jugendliche / ein gut vorbereiteter Jugendlicher schreibt; nichts erfinden. Ton: ${openingKind === "schnupperlehre" ? "neugierig, kennenlernen wollen" : "selbstbewusst, bei Ihnen lernen wollen"}.`
    : `Du bist ein Kreativtexter für Bewerbungsunterlagen. Generiere 3 verschiedene, aufmerksamkeitsstarke Eröffnungssätze für ein Anschreiben — keine generischen 'Hiermit bewerbe ich mich...' Sätze. Jeder soll einen anderen Ansatz haben (z.B. Ergebnis-orientiert, Neugier-weckend, Persönlich-verbindend).`;
  const system = `${langPrompt(lang_)} ${openingTask}${openingGuidance ? `\n\n${openingGuidance}` : ""}${openingHumanize ? `\n\n${openingHumanize}` : ""} Antworte NUR mit JSON:
{ "saetze": [{ "satz": "<der Eröffnungssatz>", "ansatz": "<kurzes Ansatz-Label>", "erklaerung": "<was diesen Satz in genau diesem Fall speziell/stark macht>", "empfehlung": "<konkrete Empfehlung, wann/wofür man diesen Satz wählen sollte>" }] }`;
  const openingDocsContext = await loadDocumentsContext(userId);
  const openingSchool = schoolContext(profile, app_);
  const openingAnswers = formatSchoolAnswers(letterInputs?.school, openingKind);
  let user = `Stelle: ${app_.role} bei ${app_.company}\nMein Profil: ${openingSchool || (profile?.masterCv?.slice(0, 1500) ?? "Kein Profil hinterlegt")}${openingDocsContext ? `\n\n${openingDocsContext}` : ""}${openingAnswers ? `\n\n${openingAnswers}` : ""}\nStellenbeschreibung:\n${app_.description?.slice(0, 1000) ?? ""}`;
  if (letterInputs?.angles?.length || letterInputs?.jobNotes?.trim()) {
    user += `\n\n## Vom Kandidaten gewählte Kernaussagen & individuelle Angaben — die Eröffnungssätze sollen hierauf konkret Bezug nehmen`;
    if (letterInputs.angles?.length) user += `\n${letterInputs.angles.map(a => `- ${a}`).join("\n")}`;
    if (letterInputs.jobNotes?.trim()) user += `\nIndividuelle Angaben: ${letterInputs.jobNotes.trim().slice(0, 800)}`;
  }
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { saetze: Array<{ satz: string; ansatz: string; erklaerung: string; empfehlung?: string }> };
    await persistAiResult(id, "opening-sentences", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("opening-sentences error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

app.post("/api/applications/:id/ai/opening-sentences/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { sentences } = await c.req.json<{ sentences: { saetze: Array<{ satz: string; ansatz: string; erklaerung: string }> } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  let content = `Eröffnungssätze – ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += sentences.saetze.map((s, i) => `${i + 1}. ${s.satz}\n   Ansatz: ${s.ansatz}\n   ${s.erklaerung}`).join("\n\n");
  try {
    const { docUrl } = await createBlankDoc(token, `Eröffnungssätze – ${app_.role} @ ${app_.company}`, content, app_.googleFolderId ?? null);
    return c.json({ docUrl });
  } catch (err) {
    console.error("opening-sentences export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// Onboarding-Checkliste (Accepted stage)
app.post("/api/applications/:id/ai/onboarding", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { ai, additionalContext } = await c.req.json<{ ai: AiConfig; additionalContext?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const lang_ = (app_ as typeof app_ & { language?: string }).language;
  const system = `${langPrompt(lang_)} Du bist ein Karriere-Coach. Erstelle eine strukturierte Onboarding-Checkliste für die ersten 90 Tage in der neuen Stelle. Antworte NUR mit JSON:
{ "erste30Tage": ["<string>"], "erste60Tage": ["<string>"], "erste90Tage": ["<string>"], "allgemein": ["<string>"] }`;
  const user = `Stelle: ${app_.role}\nUnternehmen: ${app_.company}\nBranche: aus Stellenbeschreibung ableiten\nStellenbeschreibung:\n${app_.description?.slice(0, 1500) ?? ""}`;
  try {
    const raw = await callAi(system, user, ai, additionalContext);
    const parsed = extractJson(raw) as { erste30Tage: string[]; erste60Tage: string[]; erste90Tage: string[]; allgemein: string[] };
    await persistAiResult(id, "onboarding", parsed as Record<string, unknown>);
    return c.json(parsed);
  } catch (err) {
    console.error("onboarding error:", err);
    return c.json({ error: "KI-Anfrage fehlgeschlagen" }, 502);
  }
});

// Export Onboarding Checklist to Google Doc
app.post("/api/applications/:id/ai/onboarding/export-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { checklist } = await c.req.json<{ checklist: { erste30Tage: string[]; erste60Tage: string[]; erste90Tage: string[]; allgemein: string[] } }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  const onboardToken = await getDriveAccessToken(userId);
  if (!onboardToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const [onboardProfile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const onboardLang = (app_ as typeof app_ & { language?: string }).language;
  const onboardTemplateId = getActiveTemplateId(onboardProfile?.docTemplates, "onboarding", onboardLang);
  const date = new Date().toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });
  const sep = "─".repeat(40);
  let content = `Onboarding-Checkliste: ${app_.role} @ ${app_.company}\n${date}\n\n`;
  content += `${sep}\nERSTE 30 TAGE\n${sep}\n\n`;
  content += checklist.erste30Tage.map(t => `☐ ${t}`).join("\n") + "\n\n";
  content += `${sep}\nERSTE 60 TAGE\n${sep}\n\n`;
  content += checklist.erste60Tage.map(t => `☐ ${t}`).join("\n") + "\n\n";
  content += `${sep}\nERSTE 90 TAGE\n${sep}\n\n`;
  content += checklist.erste90Tage.map(t => `☐ ${t}`).join("\n") + "\n\n";
  if (checklist.allgemein.length > 0) {
    content += `${sep}\nALLGEMEIN\n${sep}\n\n`;
    content += checklist.allgemein.map(t => `• ${t}`).join("\n");
  }
  const docTitle = `Onboarding-Checkliste – ${app_.role} @ ${app_.company}`;
  const onboardingData = checklist as unknown as Record<string, unknown>;
  try {
    if (onboardTemplateId) {
      const placeholders: Record<string, string> = {
        FIRMA: app_.company,
        ROLLE: app_.role ?? "",
        DATUM: date,
        ERSTE_30_TAGE: Array.isArray(onboardingData.erste30Tage) ? (onboardingData.erste30Tage as string[]).map(t => `• ${t}`).join("\n") : String(onboardingData.erste30Tage ?? ""),
        ERSTE_60_TAGE: Array.isArray(onboardingData.erste60Tage) ? (onboardingData.erste60Tage as string[]).map(t => `• ${t}`).join("\n") : String(onboardingData.erste60Tage ?? ""),
        ERSTE_90_TAGE: Array.isArray(onboardingData.erste90Tage) ? (onboardingData.erste90Tage as string[]).map(t => `• ${t}`).join("\n") : String(onboardingData.erste90Tage ?? ""),
        ALLGEMEIN: Array.isArray(onboardingData.allgemein) ? (onboardingData.allgemein as string[]).map(t => `• ${t}`).join("\n") : String(onboardingData.allgemein ?? ""),
      };
      const { docUrl, templateMissing } = await createDocFromTemplate(onboardToken, onboardTemplateId, docTitle, placeholders, app_.googleFolderId ?? null);
      return c.json({ docUrl, templateMissing });
    } else {
      const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
        method: "POST",
        headers: { "Authorization": `Bearer ${onboardToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
      if (!docRes.ok) return c.json({ error: "Google Docs API fehlgeschlagen" }, 502);
      const doc = await docRes.json() as { documentId: string };
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${onboardToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
      });
      if (app_.googleFolderId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${app_.googleFolderId}&removeParents=root&fields=id`, {
          method: "PATCH", headers: { "Authorization": `Bearer ${onboardToken}` }
        });
      }
      const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
      return c.json({ docUrl });
    }
  } catch (err) {
    console.error("onboarding export-doc error:", err);
    return c.json({ error: "Google Doc Erstellung fehlgeschlagen" }, 502);
  }
});

// ─────────────────────────────────────────────────────────────────
// Google OAuth
// ─────────────────────────────────────────────────────────────────
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID ?? "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? "";
const GOOGLE_REDIRECT_URI  = process.env.GOOGLE_REDIRECT_URI ?? "http://localhost/api/google/callback";
const GOOGLE_FRONTEND_URL  = process.env.GOOGLE_FRONTEND_URL ?? "http://localhost";
// Scopes include openid+email so Google Sign-In + Drive work in one consent
const IS_DESKTOP = env.APP_MODE === "desktop";
// Desktop: `drive.file` instead of the restricted `drive` scope (no Google security
// assessment needed). The app then sees only files it created itself or the user picked
// in the Google Picker. Docs and Sheets APIs accept drive.file for those files, so
// `documents`/`spreadsheets` are not requested either.
const GOOGLE_SCOPES = IS_DESKTOP
  ? "openid email profile https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/calendar.readonly"
  : (process.env.GOOGLE_SCOPES ?? "") ||
    "openid email profile https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/documents https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/spreadsheets";
// Google Picker (desktop, and web if configured): browser API key + Cloud project number.
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY ?? "";
const GOOGLE_APP_ID  = process.env.GOOGLE_APP_ID ?? "";

// ── Desktop loopback flow (RFC 8252): system browser → http://127.0.0.1:<port>/api/google/callback
// Google blocks sign-in inside embedded web views, so the consent page opens in the
// default browser. PKCE + a random single-use `state` bind the answer to the profile
// that started it; the callback is the only route the sidecar guard lets through
// without its cookie (and only with a `state`).
type PendingGoogleAuth = { userId: string; verifier: string; redirectUri: string; createdAt: number };
const pendingGoogleAuth = new Map<string, PendingGoogleAuth>();
const GOOGLE_AUTH_TTL = 10 * 60 * 1000;

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function desktopGoogleAuthUrl(userId: string): string {
  for (const [k, v] of pendingGoogleAuth) if (Date.now() - v.createdAt > GOOGLE_AUTH_TTL) pendingGoogleAuth.delete(k);
  const state = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const redirectUri = `http://127.0.0.1:${env.PORT}/api/google/callback`;
  pendingGoogleAuth.set(state, { userId, verifier, redirectUri, createdAt: Date.now() });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Open a URL in the user's default browser (desktop sidecar only). */
function openInSystemBrowser(url: string): void {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : ["xdg-open", [url]];
  const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" });
  child.on("error", err => console.error("[google] Browser konnte nicht geöffnet werden:", err.message));
  child.unref();
}

function loopbackPage(ok: boolean, text: string): string {
  const color = ok ? "#16a34a" : "#dc2626";
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>${APP_NAME}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f7f7f5;color:#222}
div{max-width:420px;text-align:center;padding:32px;border-radius:14px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08)}
h1{font-size:18px;color:${color};margin:0 0 8px}p{margin:0;line-height:1.5;color:#555}</style></head>
<body><div><h1>${ok ? "Google verbunden" : "Verbindung fehlgeschlagen"}</h1><p>${text}</p></div></body></html>`;
}

app.post("/api/google/connect", (c) => {
  if (!IS_DESKTOP) return c.json({ error: "Nur in der Desktop-App" }, 404);
  if (!GOOGLE_CLIENT_ID) return c.json({ error: "Google ist in dieser App-Version nicht eingerichtet" }, 503);
  const url = desktopGoogleAuthUrl(getUserId(c));
  openInSystemBrowser(url);
  return c.json({ url });
});

app.get("/api/google/picker-config", async (c) => {
  if (!GOOGLE_API_KEY || !GOOGLE_APP_ID) return c.json({ available: false });
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ available: false, error: "Google Drive nicht verbunden" });
  return c.json({ available: true, apiKey: GOOGLE_API_KEY, appId: GOOGLE_APP_ID, accessToken });
});

// ── Desktop: Drive picker in the system browser ──
// The Google Picker is an iframe from docs.google.com that needs the user's Google
// cookies. WKWebView blocks those (“Can't access your Google Account”), so on the
// desktop the picker runs on a small page of this server opened in the default
// browser, where the user is signed in to Google. The page posts the pick back;
// the app polls the session. A session is single-use, bound to the profile that
// started it, and expires after 10 minutes; only with its id does the sidecar
// guard let the two browser routes through.
type PickerKindB = "folder" | "document" | "spreadsheet" | "template" | "readable" | "any";
type PickerSession = {
  userId: string; kind: PickerKindB; title: string; lang: "de" | "en" | "fr"; createdAt: number;
  /** Open in this folder (siblings of a file the user already picked) / pre-fill the search / allow several. */
  parentId?: string; query?: string; multi?: boolean;
  status: "pending" | "done" | "cancelled"; file?: PickedFileB; files?: PickedFileB[];
};
type PickedFileB = { id: string; name: string; mimeType: string; url: string };
const pickerSessions = new Map<string, PickerSession>();
const PICKER_TTL = 10 * 60 * 1000;
const PICKER_MIME: Record<Exclude<PickerKindB, "any">, string> = {
  folder: "application/vnd.google-apps.folder",
  document: "application/vnd.google-apps.document",
  spreadsheet: "application/vnd.google-apps.spreadsheet",
  template: [
    "application/vnd.google-apps.document",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.google-apps.spreadsheet",
    "application/vnd.google-apps.presentation",
  ].join(","),
  // Files the app can read text from (CVs, certificates): Google Docs and PDFs
  readable: "application/vnd.google-apps.document,application/pdf",
};
const PICKER_TEXT = {
  de: { loading: "Google Drive wird geöffnet …", done: "Übernommen", doneText: `Du kannst dieses Fenster schliessen und zu ${APP_NAME} zurückkehren.`, cancel: "Abgebrochen", cancelText: "Es wurde nichts ausgewählt. Du kannst dieses Fenster schliessen.", expired: "Diese Auswahl ist abgelaufen. Starte sie in der App neu.", failed: "Google Drive konnte nicht geladen werden" },
  en: { loading: "Opening Google Drive …", done: "Done", doneText: `You can close this window and return to ${APP_NAME}.`, cancel: "Cancelled", cancelText: "Nothing was selected. You can close this window.", expired: "This selection has expired. Start it again in the app.", failed: "Google Drive could not be loaded" },
  fr: { loading: "Ouverture de Google Drive …", done: "C’est fait", doneText: `Tu peux fermer cette fenêtre et revenir à ${APP_NAME}.`, cancel: "Annulé", cancelText: "Rien n’a été sélectionné. Tu peux fermer cette fenêtre.", expired: "Cette sélection a expiré. Relance-la dans l’app.", failed: "Impossible de charger Google Drive" },
};
function livePickerSession(id: string | undefined): PickerSession | null {
  for (const [k, v] of pickerSessions) if (Date.now() - v.createdAt > PICKER_TTL) pickerSessions.delete(k);
  return id ? pickerSessions.get(id) ?? null : null;
}

app.post("/api/google/picker-session", async (c) => {
  if (!IS_DESKTOP) return c.json({ error: "Nur in der Desktop-App" }, 404);
  if (!GOOGLE_API_KEY || !GOOGLE_APP_ID) return c.json({ error: "Google-Picker ist nicht eingerichtet" }, 503);
  const userId = getUserId(c);
  if (!(await getDriveAccessToken(userId))) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  type Body = { kind?: string; title?: string; lang?: string; parentId?: string; query?: string; multi?: boolean };
  const body = await c.req.json<Body>().catch(() => ({} as Body));
  const kind = (["folder", "document", "spreadsheet", "template", "readable", "any"].includes(body.kind ?? "") ? body.kind : "any") as PickerKindB;
  const lang = (["de", "en", "fr"].includes(body.lang ?? "") ? body.lang : "de") as PickerSession["lang"];
  livePickerSession(undefined);
  const id = b64url(crypto.randomBytes(24));
  pickerSessions.set(id, {
    userId, kind, title: String(body.title ?? "").slice(0, 120), lang, createdAt: Date.now(), status: "pending",
    parentId: typeof body.parentId === "string" && /^[\w-]{10,200}$/.test(body.parentId) ? body.parentId : undefined,
    query: typeof body.query === "string" ? body.query.slice(0, 120) : undefined,
    multi: body.multi === true,
  });
  openInSystemBrowser(`http://127.0.0.1:${env.PORT}/api/google/picker-page?s=${id}`);
  return c.json({ id });
});

app.get("/api/google/picker-session/:id", (c) => {
  const s = livePickerSession(c.req.param("id"));
  if (!s || s.userId !== getUserId(c)) return c.json({ status: "expired" });
  if (s.status !== "pending") pickerSessions.delete(c.req.param("id"));
  return c.json({ status: s.status, file: s.file ?? null, files: s.files ?? (s.file ? [s.file] : []) });
});

// Explicit cancel from the app (user gave up waiting) — the browser page then shows "expired".
app.delete("/api/google/picker-session/:id", (c) => {
  const s = livePickerSession(c.req.param("id"));
  if (s && s.userId === getUserId(c)) pickerSessions.delete(c.req.param("id"));
  return c.json({ ok: true });
});

app.get("/api/google/picker-page", async (c) => {
  if (!IS_DESKTOP) return c.text("Not found", 404);
  const id = c.req.query("s") ?? "";
  const s = livePickerSession(id);
  const tx = PICKER_TEXT[s?.lang ?? "de"];
  if (!s || s.status !== "pending") return c.html(loopbackPage(false, tx.expired), 410);
  const accessToken = await getDriveAccessToken(s.userId);
  if (!accessToken) return c.html(loopbackPage(false, "Google Drive nicht verbunden"), 400);
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const cfg = JSON.stringify({
    id, kind: s.kind, title: s.title, mime: s.kind === "any" ? "" : PICKER_MIME[s.kind],
    parentId: s.parentId ?? "", query: s.query ?? "", multi: s.kind === "template" || !!s.multi,
    token: accessToken, apiKey: GOOGLE_API_KEY, appId: GOOGLE_APP_ID, tx,
  }).replace(/</g, "\\u003c");
  return c.html(`<!doctype html><html lang="${s.lang}"><head><meta charset="utf-8"><title>${APP_NAME} · Google Drive</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:-apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f7f7f5;color:#222}
#box{max-width:440px;text-align:center;padding:32px;border-radius:14px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08)}
h1{font-size:18px;margin:0 0 8px}p{margin:0;line-height:1.5;color:#555}.ok{color:#16a34a}.bad{color:#dc2626}</style></head>
<body><div id="box"><h1 id="h">${tx.loading}</h1><p id="p"></p></div>
<script>
const C = ${cfg};
const show = (cls, h, p) => { const e = document.getElementById("h"); e.className = cls; e.textContent = h; document.getElementById("p").textContent = p; };
const report = (body) => fetch("/api/google/picker-result?s=" + encodeURIComponent(C.id), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
function start() {
  const p = google.picker;
  let view;
  if (C.kind === "folder") view = new p.DocsView(p.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(C.mime);
  else { view = new p.DocsView(p.ViewId.DOCS).setIncludeFolders(true); if (C.mime) view.setMimeTypes(C.mime); }
  if (C.parentId) view.setParent(C.parentId); else if (C.query) view.setQuery(C.query);
  const b = new p.PickerBuilder().addView(view).setOAuthToken(C.token).setDeveloperKey(C.apiKey).setAppId(C.appId)
    .setOrigin(location.origin).setSize(Math.min(1051, innerWidth - 40), Math.min(650, innerHeight - 40))
    .setCallback(async (d) => {
      const a = d[p.Response.ACTION];
      if (a === p.Action.PICKED) {
        const files = d[p.Response.DOCUMENTS].map((f) => ({ id: f[p.Document.ID], name: f[p.Document.NAME], mimeType: f[p.Document.MIME_TYPE], url: f[p.Document.URL] }));
        await report({ action: "picked", file: files[0], files });
        show("ok", C.tx.done, C.tx.doneText); setTimeout(() => window.close(), 1500);
      } else if (a === p.Action.CANCEL) {
        await report({ action: "cancel" });
        show("", C.tx.cancel, C.tx.cancelText);
      }
    });
  if (C.title) b.setTitle(C.title);
  if (C.multi) b.enableFeature(p.Feature.MULTISELECT_ENABLED);
  b.build().setVisible(true);
}
</script>
<script src="https://apis.google.com/js/api.js" onload="gapi.load('picker', { callback: start, onerror: () => show('bad', C.tx.failed, '') })" onerror="show('bad', C.tx.failed, '')"></script>
</body></html>`);
});

app.post("/api/google/picker-result", async (c) => {
  if (!IS_DESKTOP) return c.json({ error: "Not found" }, 404);
  const s = livePickerSession(c.req.query("s"));
  if (!s || s.status !== "pending") return c.json({ error: "expired" }, 410);
  type RawFile = { id?: string; name?: string; mimeType?: string; url?: string };
  const body = await c.req.json<{ action?: string; file?: RawFile; files?: RawFile[] }>().catch(() => ({} as { action?: string; file?: undefined; files?: undefined }));
  const clean = (f: RawFile | undefined): PickedFileB | null => f?.id && /^[\w-]{10,200}$/.test(f.id)
    ? { id: f.id, name: String(f.name ?? "").slice(0, 300), mimeType: String(f.mimeType ?? "").slice(0, 200), url: String(f.url ?? "").slice(0, 500) }
    : null;
  const f = clean(body.file);
  if (body.action === "picked" && f) {
    s.status = "done";
    s.file = f;
    const many = (Array.isArray(body.files) ? body.files.slice(0, 50) : []).map(clean).filter((x): x is PickedFileB => !!x);
    s.files = many.length ? many : [f];
  } else {
    s.status = "cancelled";
  }
  return c.json({ ok: true });
});

app.get("/api/google/auth-url", (c) => {
  if (!GOOGLE_CLIENT_ID) return c.json({ error: "Google credentials not configured" }, 503);
  if (IS_DESKTOP) return c.json({ error: "Desktop: POST /api/google/connect verwenden" }, 400);
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", GOOGLE_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return c.json({ url: url.toString() });
});

app.get("/api/google/callback", async (c) => {
  if (IS_DESKTOP) {
    // Loopback answer from the system browser. Never stores a shared token, never logs in.
    const state = c.req.query("state") ?? "";
    const pending = pendingGoogleAuth.get(state);
    pendingGoogleAuth.delete(state);
    if (!pending || Date.now() - pending.createdAt > GOOGLE_AUTH_TTL) {
      return c.html(loopbackPage(false, "Diese Anmeldung ist abgelaufen oder wurde schon verwendet. Bitte in der App erneut auf „Google verbinden“ klicken."), 400);
    }
    const code = c.req.query("code");
    if (!code) {
      const denied = c.req.query("error") === "access_denied";
      return c.html(loopbackPage(false, denied ? "Der Zugriff wurde nicht erlaubt. Du kannst dieses Fenster schliessen." : "Google hat keinen Code geliefert."), 400);
    }
    try {
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code, client_id: GOOGLE_CLIENT_ID,
          ...(GOOGLE_CLIENT_SECRET ? { client_secret: GOOGLE_CLIENT_SECRET } : {}),
          redirect_uri: pending.redirectUri, grant_type: "authorization_code",
          code_verifier: pending.verifier,
        }),
      });
      const data = await res.json() as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error_description?: string };
      if (!data.access_token) {
        console.error("[google] Token-Tausch fehlgeschlagen:", data.error_description ?? res.status);
        return c.html(loopbackPage(false, "Google hat die Anmeldung nicht bestätigt. Bitte erneut versuchen."), 502);
      }
      await db.delete(googleOAuthTokens).where(eq(googleOAuthTokens.userId, pending.userId));
      await db.insert(googleOAuthTokens).values({
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? null,
        expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
        scope: data.scope ?? GOOGLE_SCOPES,
        userId: pending.userId,
      });
      return c.html(loopbackPage(true, `Du kannst dieses Fenster schliessen und zu ${APP_NAME} zurückkehren.`));
    } catch (err) {
      console.error("[google] callback error:", err);
      return c.html(loopbackPage(false, "Unerwarteter Fehler. Bitte erneut versuchen."), 500);
    }
  }

  const code = c.req.query("code");
  if (!code) return c.redirect(`${GOOGLE_FRONTEND_URL}/?google_error=no_code`);
  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI, grant_type: "authorization_code"
      })
    });
    const data = await res.json() as { access_token: string; refresh_token?: string; expires_in?: number; scope?: string; id_token?: string };
    if (!data.access_token) return c.redirect(`${GOOGLE_FRONTEND_URL}/?google_error=token_failed`);

    // Decode Google email from id_token for login
    let googleEmail: string | null = null;
    if (data.id_token) {
      try {
        const payload = JSON.parse(Buffer.from(data.id_token.split(".")[1], "base64").toString());
        googleEmail = payload.email ?? null;
      } catch { /* ignore */ }
    }

    // Store Google Drive tokens (linked to user if known)
    const [existingUser] = googleEmail
      ? await db.select().from(users).where(eq(users.email, googleEmail.toLowerCase())).limit(1)
      : [];

    // Get current user from JWT if available (for non-Google-Sign-In OAuth flows)
    const authToken = getCookie(c, "access_token");
    let currentUserId: string | null = null;
    if (authToken) {
      try {
        currentUserId = (jwt.verify(authToken, getJwtSecret()) as { userId: string }).userId;
      } catch { /* ignore */ }
    }

    const expiresAt = data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null;
    await db.delete(googleOAuthTokens).where(
      currentUserId
        ? eq(googleOAuthTokens.userId, currentUserId)
        : isNull(googleOAuthTokens.userId)
    );
    await db.insert(googleOAuthTokens).values({
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt,
      scope: data.scope ?? GOOGLE_SCOPES,
      userId: currentUserId ?? existingUser?.id ?? null
    });

    // If this is a Google Sign-In (we have their email), log them in or create account
    if (googleEmail) {
      const [appUser] = existingUser
        ? [existingUser]
        : await db.insert(users).values({ email: googleEmail.toLowerCase() }).returning();
      issueTokens(c, appUser.id, false, await getSessionTimeout(appUser.id));
      return c.redirect(`${GOOGLE_FRONTEND_URL}/?google_connected=1`);
    }

    return c.redirect(`${GOOGLE_FRONTEND_URL}/settings?google_connected=1`);
  } catch (err) {
    console.error("Google callback error:", err);
    return c.redirect(`${GOOGLE_FRONTEND_URL}/?google_error=exception`);
  }
});

app.get("/api/google/status", async (c) => {
  const userId = getUserId(c);
  // Own token first; the shared admin token (user_id NULL) only in the web version.
  const [own] = await db.select().from(googleOAuthTokens).where(eq(googleOAuthTokens.userId, userId)).limit(1);
  const tokens = own ? [own] : IS_DESKTOP ? [] : await db.select().from(googleOAuthTokens)
    .where(isNull(googleOAuthTokens.userId)).limit(1);
  const extra = { configured: !!GOOGLE_CLIENT_ID, scopeMode: IS_DESKTOP ? "drive.file" : "drive", pickerAvailable: !!(GOOGLE_API_KEY && GOOGLE_APP_ID) };
  if (tokens.length === 0) return c.json({ connected: false, ...extra });
  const token = tokens[0];
  // Connected as long as we have a refresh token (can always renew) OR a non-expired access token
  const hasRefreshToken = !!token.refreshToken;
  const expired = token.expiresAt ? new Date(token.expiresAt) < new Date() : false;
  return c.json({
    connected: hasRefreshToken || !expired,
    expiresAt: token.expiresAt,
    // Changes with every new sign-in: the desktop reconnect polls for a new value,
    // since an old (possibly revoked) token already reports `connected`.
    connectedAt: token.createdAt,
    // The Sheets API accepts the full `drive` scope for read, write and create —
    // `spreadsheets` is only the narrower, explicit alternative. Checking for the
    // latter alone falsely fails every token issued before it was requested.
    // drive.file (desktop) covers sheets the app created or the user picked.
    hasSheetsScope: ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/drive.file"]
      .some(scope => (token.scope ?? "").split(/\s+/).includes(scope)),
    ...extra,
  });
});

app.post("/api/google/docs/create", async (c) => {
  const { title } = await c.req.json<{ title: string }>();
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Not connected to Google" }, 503);
  const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ title })
  });
  if (!docRes.ok) {
    const err = await docRes.text();
    return c.json({ error: "Google Docs API error", details: err }, 502);
  }
  const doc = await docRes.json() as { documentId: string; title: string };
  const docUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
  return c.json({ docId: doc.documentId, docUrl, title: doc.title });
});

app.delete("/api/google/disconnect", async (c) => {
  const userId = getUserId(c);
  await db.delete(googleOAuthTokens).where(eq(googleOAuthTokens.userId, userId));
  return c.json({ ok: true });
});

// ─── Google Drive Folder Structure ───────────────────────────
/** Replace {placeholders} in a naming rule with actual values */
function applyNameRule(rule: string, vars: Record<string, string>): string {
  return rule.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? k);
}

async function getDriveAccessToken(userId?: string): Promise<string | null> {
  let token;
  if (userId) {
    // Try user-specific token first
    const [userToken] = await db.select().from(googleOAuthTokens)
      .where(eq(googleOAuthTokens.userId, userId)).limit(1);
    token = userToken;
  }
  // Fallback to shared token (user_id IS NULL, set by admin) — web only. On the desktop
  // every profile is a different person; one must never write into another's Drive.
  if (!token && !IS_DESKTOP) {
    const [shared] = await db.select().from(googleOAuthTokens)
      .where(isNull(googleOAuthTokens.userId)).limit(1);
    token = shared;
  }
  if (!token) return null;

  // Auto-refresh if expired or expiring within 5 minutes
  const needsRefresh = token.expiresAt
    ? new Date(token.expiresAt).getTime() - Date.now() < 5 * 60 * 1000
    : false;

  if (needsRefresh && token.refreshToken) {
    try {
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          refresh_token: token.refreshToken,
          grant_type: "refresh_token",
        }),
      });
      const data = await res.json() as { access_token?: string; expires_in?: number; error?: string };
      if (!data.access_token) console.warn("[google] Token-Erneuerung fehlgeschlagen:", data.error ?? res.status);
      if (data.access_token) {
        const expiresAt = data.expires_in
          ? new Date(Date.now() + data.expires_in * 1000)
          : new Date(Date.now() + 3600 * 1000);
        await db.update(googleOAuthTokens).set({ accessToken: data.access_token, expiresAt })
          .where(eq(googleOAuthTokens.id, token.id));
        return data.access_token;
      }
    } catch { /* fall through — return existing token and let caller handle 401 */ }
  }

  return token.accessToken;
}

/** Returns the active template ID for a given type and optional language.
 *  Prefers language-specific (activeIdDe/activeIdEn), falls back to universal activeId. */
function getActiveTemplateId(
  docTemplates: string | null | undefined,
  type: string,
  lang?: string | null
): string | null {
  if (!docTemplates) return null;
  try {
    const config = JSON.parse(docTemplates) as Record<string, {
      activeId?: string | null;
      activeIdDe?: string | null;
      activeIdEn?: string | null;
    }>;
    const tc = config[type];
    if (!tc) return null;
    if (lang === "en") return tc.activeIdEn ?? tc.activeId ?? null;
    if (lang === "de") return tc.activeIdDe ?? tc.activeId ?? null;
    return tc.activeId ?? null;
  } catch { return null; }
}

// Header fields of a template; left out when a missing template falls back to a plain doc
const TEMPLATE_META_KEYS = new Set(["FIRMA", "ROLLE", "DATUM", "NAME", "ORT", "EMAIL", "HEADLINE"]);

async function createDocFromTemplate(
  accessToken: string,
  templateFileId: string,
  fileName: string,
  placeholders: Record<string, string>,
  parentFolderId?: string | null
): Promise<{ docId: string; docUrl: string; templateMissing?: string }> {
  const copyBody: Record<string, unknown> = { name: fileName };
  if (parentFolderId) copyBody.parents = [parentFolderId];
  const copyRes = await fetch(`https://www.googleapis.com/drive/v3/files/${templateFileId}/copy`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(copyBody)
  });
  if (copyRes.status === 404 || copyRes.status === 403) {
    // The template is gone or unreadable — on the desktop (drive.file, own OAuth client)
    // always for templates the web version created. Still deliver the content as a plain
    // doc; `templateMissing` = the unreadable template id, so the client can offer to
    // re-link exactly that template (Picker) and export again.
    const text = Object.entries(placeholders)
      .filter(([k, v]) => !TEMPLATE_META_KEYS.has(k) && v.trim())
      .map(([, v]) => v.trim()).join("\n\n");
    const doc = await createBlankDoc(accessToken, fileName, text || fileName, parentFolderId);
    return { ...doc, templateMissing: templateFileId };
  }
  if (!copyRes.ok) throw new Error(`Template copy failed: HTTP ${copyRes.status}`);
  const { id: docId } = await copyRes.json() as { id: string };
  const requests = Object.entries(placeholders).map(([key, value]) => ({
    replaceAllText: {
      containsText: { text: `{{${key}}}`, matchCase: true },
      replaceText: value
    }
  }));
  if (requests.length > 0) {
    await fetch(`https://docs.googleapis.com/v1/documents/${docId}:batchUpdate`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requests })
    });
  }
  return { docId, docUrl: `https://docs.google.com/document/d/${docId}/edit` };
}

// Creates a plain Google Doc with the given text content, used by export-doc endpoints
// that have no Templates-page entry (so there's no template to copy/replace placeholders in).
async function createBlankDoc(
  accessToken: string,
  title: string,
  content: string,
  parentFolderId?: string | null
): Promise<{ docId: string; docUrl: string }> {
  const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ title })
  });
  if (!docRes.ok) throw new Error(`Doc creation failed: HTTP ${docRes.status}`);
  const { documentId } = await docRes.json() as { documentId: string };
  await fetch(`https://docs.googleapis.com/v1/documents/${documentId}:batchUpdate`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ insertText: { location: { index: 1 }, text: content } }] })
  });
  if (parentFolderId) {
    await fetch(`https://www.googleapis.com/drive/v3/files/${documentId}?addParents=${parentFolderId}&removeParents=root&fields=id`, {
      method: "PATCH", headers: { "Authorization": `Bearer ${accessToken}` }
    });
  }
  return { docId: documentId, docUrl: `https://docs.google.com/document/d/${documentId}/edit` };
}

// Drive folder colors per stage — hex values are approximate; Drive snaps to the nearest
// swatch in its fixed folder-color palette, so exact codes don't need to match.
const STAGE_FOLDER_COLORS: Record<string, string> = {
  import_validating: "#94a3b8",
  preparing_cv:       "#60a5fa",
  preparing_letter:   "#22d3ee",
  application_sent:   "#a78bfa",
  pending:            "#fbbf24",
  interview_1:        "#34d399",
  interview_2:        "#10b981",
  rejected:           "#f87171",
  accepted:           "#84cc16"
};
const ARCHIVED_FOLDER_COLOR = "#795548"; // brown ("Schokoladeneis")

function folderColorForApp(app_: { stage: string | null; archived: string | null }): string {
  if (app_.archived === "true") return ARCHIVED_FOLDER_COLOR;
  return STAGE_FOLDER_COLORS[app_.stage ?? ""] ?? STAGE_FOLDER_COLORS.import_validating;
}

async function setDriveFolderColor(accessToken: string, folderId: string, colorHex: string): Promise<boolean> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${folderId}?fields=id`, {
    method: "PATCH",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ folderColorRgb: colorHex })
  });
  return res.ok;
}

// Recolor every Drive folder of the current user's applications to match their current stage/archived status
app.post("/api/drive/sync-folder-colors", async (c) => {
  const userId = getUserId(c);
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const apps = await db.select({ id: applications.id, stage: applications.stage, archived: applications.archived, googleFolderId: applications.googleFolderId })
    .from(applications).where(eq(applications.userId, userId));

  let updated = 0, failed = 0;
  for (const app_ of apps) {
    if (!app_.googleFolderId) continue;
    const ok = await setDriveFolderColor(accessToken, app_.googleFolderId, folderColorForApp(app_));
    if (ok) updated++; else failed++;
  }
  return c.json({ updated, failed, skipped: apps.length - updated - failed });
});

// Create/get Drive folder for an application
app.post("/api/applications/:id/drive/init-folder", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const body = await c.req.json<{ folderRule?: string; parentFolderId?: string }>().catch(() => ({ folderRule: undefined, parentFolderId: undefined }));
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);

  // Idempotent: return existing folder
  if (app_.googleFolderId) {
    return c.json({ folderId: app_.googleFolderId, folderUrl: app_.googleFolderUrl });
  }

  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  // Build folder name from rule
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const vars = {
    firma:  app_.company ?? "Firma",
    rolle:  app_.role ?? "Stelle",
    datum:  `${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    jahr:   String(now.getFullYear()),
    monat:  pad(now.getMonth() + 1),
    name:   "", // profile name added below
    doc:    ""
  };
  const [profile] = await db.select({ name: userProfile.name }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  vars.name = profile?.name ?? "";

  const rule = body.folderRule || "{firma} – {rolle} – {datum}";
  const folderName = applyNameRule(rule, vars);

  // Create folder in Drive
  const body2: Record<string, unknown> = {
    name: folderName,
    mimeType: "application/vnd.google-apps.folder"
  };
  const parentId = body.parentFolderId || env.GOOGLE_APPLICATIONS_FOLDER_ID;
  if (parentId) {
    body2.parents = [parentId];
  }

  const res = await fetch("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body2)
  });
  if (!res.ok) {
    const err = await res.json() as { error?: { message?: string } };
    return c.json({ error: `Drive API: ${err.error?.message ?? res.status}` }, 502);
  }
  const folder = await res.json() as { id: string };
  const folderId = folder.id;
  const folderUrl = `https://drive.google.com/drive/folders/${folderId}`;

  await db.update(applications).set({ googleFolderId: folderId, googleFolderUrl: folderUrl, updatedAt: new Date() }).where(eq(applications.id, id));

  return c.json({ folderId, folderUrl, name: folderName });
});

// List template files from master folder
// Mime types allowed as templates (excludes folders, JSON, etc.)
const TEMPLATE_MIME_ALLOWLIST = new Set([
  "application/vnd.google-apps.document",
  "application/vnd.google-apps.spreadsheet",
  "application/vnd.google-apps.presentation",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

// Validate a Drive folder ID and return its name
// List all files in an application's Drive folder (live from Drive, not DB)
app.get("/api/applications/:id/drive/files", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const [app_] = await db.select({ googleFolderId: applications.googleFolderId })
    .from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_?.googleFolderId) return c.json({ error: "Kein Drive-Ordner für diese Bewerbung" }, 400);
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const files = await listDriveFiles(accessToken, app_.googleFolderId);
  // Return only non-folder files
  return c.json(files.filter(f => f.mimeType !== "application/vnd.google-apps.folder"));
});

// Delete a file from Drive AND optionally from applicationDocuments
app.delete("/api/applications/:id/drive/files/:fileId", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const fileId = c.req.param("fileId");
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  // Delete from Drive
  const delRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
    method: "DELETE",
    headers: { "Authorization": `Bearer ${accessToken}` }
  });
  if (!delRes.ok && delRes.status !== 404) {
    return c.json({ error: `Drive delete: HTTP ${delRes.status}` }, 502);
  }
  // Remove from applicationDocuments if there's a matching googleDocId
  await db.delete(applicationDocuments)
    .where(and(eq(applicationDocuments.applicationId, id), eq(applicationDocuments.googleDocId, fileId)));
  return c.json({ ok: true });
});

// Upload a PDF from a URL directly into the application's Drive folder
app.post("/api/applications/:id/drive/upload-pdf-from-url", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Bewerbung nicht gefunden" }, 404);
  if (!app_.googleFolderId) return c.json({ error: "Kein Drive-Ordner für diese Bewerbung" }, 400);

  const { url, fileName } = await c.req.json<{ url: string; fileName: string }>();
  if (!url) return c.json({ error: "Keine URL angegeben" }, 400);

  // Fetch the PDF — Google Drive URLs need auth-download via Drive API
  let fileBuffer: ArrayBuffer;
  try {
    const driveMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (driveMatch) {
      const fileId = driveMatch[1];
      const fetchRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: { "Authorization": `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(60_000)
      });
      if (fetchRes.status === 404 || fetchRes.status === 403) {
        return c.json({ error: "Kein Zugriff auf das Originaldokument in Google Drive", code: "no_access" }, 403);
      }
      if (!fetchRes.ok) return c.json({ error: `Drive Download: HTTP ${fetchRes.status}` }, 502);
      fileBuffer = await fetchRes.arrayBuffer();
    } else {
      // Guarded: an internal URL here would copy internal content into the user's Drive
      const r = await fetchPublicBytes(url, { maxBytes: 25 * 1024 * 1024 });
      if (!r.ok) return c.json({ error: `Datei nicht erreichbar: HTTP ${r.status}` }, 502);
      fileBuffer = r.buf.buffer.slice(r.buf.byteOffset, r.buf.byteOffset + r.buf.byteLength) as ArrayBuffer;
    }
  } catch {
    return c.json({ error: "Datei-URL nicht erreichbar" }, 502);
  }

  const safeName = fileName.endsWith(".pdf") ? fileName : `${fileName}.pdf`;
  const boundary = "----AppPdfUploadBoundary";
  const metadata = JSON.stringify({ name: safeName, mimeType: "application/pdf", parents: [app_.googleFolderId] });
  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
    Buffer.from(fileBuffer),
    Buffer.from(`\r\n--${boundary}--`)
  ]);

  const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body: multipartBody
  });

  if (!uploadRes.ok) {
    const err = await uploadRes.json() as { error?: { message?: string } };
    return c.json({ error: `Drive Upload: ${err.error?.message ?? uploadRes.status}` }, 502);
  }

  const uploaded = await uploadRes.json() as { id: string; name: string };
  return c.json({ ok: true, fileId: uploaded.id, fileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`, fileName: uploaded.name });
});

app.get("/api/drive/folder-info", async (c) => {
  const folderId = c.req.query("folderId");
  if (!folderId) return c.json({ error: "folderId required" }, 400);
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${folderId}?fields=id,name,mimeType`, {
    headers: { "Authorization": `Bearer ${accessToken}` }
  });
  if (!res.ok) return c.json({ error: "Ordner nicht gefunden oder kein Zugriff" }, 404);
  const f = await res.json() as { id: string; name: string; mimeType: string };
  if (f.mimeType !== "application/vnd.google-apps.folder") return c.json({ error: "Das ist kein Ordner" }, 400);
  return c.json({ id: f.id, name: f.name, url: `https://drive.google.com/drive/folders/${f.id}` });
});

// ─── CV sources (from the Documents library) ─────────────────────
// The CVs are the user_documents rows with category "lebenslauf" — no separate
// setting. Language comes from the name or tags (CV-2026-de, "englisch", …). The
// Drive folder holding a CV is where generated CV docs for that language go, and a
// PDF next to it older than the source means the PDF no longer shows the current CV.
type DriveMeta = { id: string; name: string; mimeType: string; modifiedTime: string; parents?: string[]; webViewLink?: string };

app.get("/api/cv/sources", async (c) => {
  const userId = getUserId(c);
  const docs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), eq(userDocuments.category, "lebenslauf")))
    .orderBy(desc(userDocuments.updatedAt));
  const token = await getDriveAccessToken(userId);
  const authH = token ? { Authorization: `Bearer ${token}` } : undefined;

  const pdfsByFolder = new Map<string, DriveMeta[]>();
  const folderPdfs = async (folderId: string): Promise<DriveMeta[]> => {
    if (!authH) return [];
    if (pdfsByFolder.has(folderId)) return pdfsByFolder.get(folderId)!;
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false and mimeType = 'application/pdf'`);
    const fields = encodeURIComponent("files(id,name,mimeType,modifiedTime,webViewLink)");
    const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=${fields}&orderBy=modifiedTime desc&pageSize=50`, { headers: authH });
    const list = r.ok ? ((await r.json() as { files?: DriveMeta[] }).files ?? []) : [];
    pdfsByFolder.set(folderId, list);
    return list;
  };

  const sources = await Promise.all(docs.map(async (doc) => {
    const lang = detectCvLang(doc.name, doc.tags);
    const driveId = doc.url ? driveFileId(doc.url) : undefined;
    let meta: DriveMeta | null = null;
    if (driveId && authH) {
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${driveId}?fields=id,name,mimeType,modifiedTime,parents`, { headers: authH });
      if (r.ok) meta = await r.json() as DriveMeta;
    }
    const folderId = meta?.parents?.[0] ?? null;
    // Newest PDF of the same language in the same folder (e.g. CV-2026-de.pdf next to CV-2026-de)
    const pdf = folderId && doc.fileType !== "pdf"
      ? (await folderPdfs(folderId)).find(p => detectCvLang(p.name) === lang) ?? null
      : null;
    return {
      documentId: doc.id, name: doc.name, fileType: doc.fileType, url: doc.url, lang,
      modifiedTime: meta?.modifiedTime ?? null, folderId,
      folderUrl: folderId ? `https://drive.google.com/drive/folders/${folderId}` : null,
      pdf: pdf ? { id: pdf.id, name: pdf.name, url: pdf.webViewLink ?? null, modifiedTime: pdf.modifiedTime } : null,
      reachable: !driveId || !!meta,
    };
  }));

  const languages = CV_LANGUAGES.map(lang => {
    const source = sources.find(s => s.lang === lang) ?? null; // newest first
    const status: "missing" | "ok" | "noPdf" | "pdfStale" | "pdfOnly" =
      !source ? "missing"
      : source.fileType === "pdf" ? "pdfOnly"
      : !source.pdf ? "noPdf"
      : source.modifiedTime && new Date(source.pdf.modifiedTime) < new Date(source.modifiedTime) ? "pdfStale"
      : "ok";
    return { lang, documentId: source?.documentId ?? null, status };
  });

  return c.json({ driveConnected: !!token, sources, languages });
});

// ─── CV versions (structured CV, app = source of truth) ──────────
type CvVersionOut = Omit<typeof cvVersions.$inferSelect, "data" | "checkResult"> & { data: unknown; checkResult: unknown };
const cvVersionOut = (row: typeof cvVersions.$inferSelect): CvVersionOut => ({
  ...row,
  data: JSON.parse(row.data),
  checkResult: row.checkResult ? JSON.parse(row.checkResult) : null,
});

// Import a CV from the Documents library into a new structured version. The LLM only
// structures the text; verbatimWarnings() flags anything it did not copy word for word.
// Runs as a background job: a local model can need far longer than the nginx proxy
// timeout (600 s), so the request returns a job id at once and the page polls it.
// Jobs live in memory (lost on restart — the page then simply shows no running job).
type CvImportJob = {
  id: string; userId: string; lang: CvLanguage; documentId: string; documentName: string;
  status: "running" | "done" | "error"; startedAt: string; finishedAt?: string;
  error?: string; versionId?: string; warnings?: ReturnType<typeof verbatimWarnings>; stats?: ReturnType<typeof cvStats>;
};
const cvImportJobs = new Map<string, CvImportJob>();

async function runCvImport(job: CvImportJob, doc: UserDocument, ai: AiConfig) {
  const fail = (error: string) => Object.assign(job, { status: "error", error, finishedAt: new Date().toISOString() });
  let text: string | null;
  try { text = await fetchDocumentText(doc, job.userId); }
  catch (err) { return fail(`CV konnte nicht gelesen werden: ${(err as Error).message}`); }
  if (!text) return fail("Dieses Dokument enthält keinen lesbaren Text (nur PDF und Google Docs)");

  let cv;
  try {
    const raw = await callAi(CV_IMPORT_SYSTEM_PROMPT, `Rohtext des Lebenslaufs:\n\n${text.slice(0, 24000)}`, ai);
    cv = normalizeParsedCv(extractJson(raw));
  } catch (err) {
    console.error("cv import error:", err);
    return fail(`KI-Anfrage fehlgeschlagen oder Antwort nicht lesbar (${(err as Error).message.slice(0, 160)})`);
  }
  if (!cv.sections.length) return fail("Die KI hat keine Abschnitte erkannt");

  const [prev] = await db.select({ id: cvVersions.id }).from(cvVersions)
    .where(and(eq(cvVersions.userId, job.userId), eq(cvVersions.lang, job.lang), isNull(cvVersions.applicationId)))
    .orderBy(desc(cvVersions.createdAt)).limit(1);
  const [row] = await db.insert(cvVersions).values({
    userId: job.userId, lang: job.lang, origin: "import", parentId: prev?.id ?? null, sourceDocumentId: doc.id,
    data: JSON.stringify(cv), note: `Import aus ${doc.name}`,
  }).returning();
  Object.assign(job, { status: "done", versionId: row.id, warnings: verbatimWarnings(cv, text), stats: cvStats(cv), finishedAt: new Date().toISOString() });
}

app.post("/api/cv/import", async (c) => {
  const userId = getUserId(c);
  const { documentId, ai, lang: bodyLang } = await c.req.json<{ documentId: string; ai: AiConfig; lang?: CvLanguage }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  const [doc] = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.id, documentId), eq(userDocuments.userId, userId))).limit(1);
  if (!doc) return c.json({ error: "Dokument nicht gefunden" }, 404);
  const lang = bodyLang ?? detectCvLang(doc.name, doc.tags);
  if (!lang) return c.json({ error: "Sprache des CVs nicht erkannt – bitte angeben" }, 400);

  const running = [...cvImportJobs.values()].find(j => j.userId === userId && j.lang === lang && j.status === "running");
  if (running) return c.json(running, 202); // never run two imports of one language at once

  // Drop this user's finished jobs older than a day
  for (const [id, j] of cvImportJobs) if (j.status !== "running" && Date.now() - Date.parse(j.startedAt) > 86_400_000) cvImportJobs.delete(id);

  const job: CvImportJob = { id: crypto.randomUUID(), userId, lang, documentId: doc.id, documentName: doc.name, status: "running", startedAt: new Date().toISOString() };
  cvImportJobs.set(job.id, job);
  void runCvImport(job, doc, ai).catch(err => {
    console.error("cv import job crashed:", err);
    Object.assign(job, { status: "error", error: "Interner Fehler beim Import", finishedAt: new Date().toISOString() });
  });
  return c.json(job, 202);
});

// This user's import jobs (running + recently finished), newest first.
app.get("/api/cv/import-jobs", (c) => {
  const userId = getUserId(c);
  const jobs = [...cvImportJobs.values()].filter(j => j.userId === userId).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return c.json(jobs.map(({ userId: _u, ...j }) => j));
});

// CV as PDF for the in-app viewer. A Google Doc is exported fresh on every call, so the
// viewer always shows the current text even when the PDF stored in Drive is outdated.
app.get("/api/cv/pdf", async (c) => {
  const userId = getUserId(c);
  const documentId = c.req.query("documentId") ?? "";
  const [doc] = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.id, documentId), eq(userDocuments.userId, userId))).limit(1);
  if (!doc?.url) return c.json({ error: "Dokument nicht gefunden" }, 404);
  const driveId = driveFileId(doc.url);
  if (!driveId) return c.json({ error: "Kein Drive-Dokument" }, 400);
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const isGDoc = doc.fileType === "gdoc" || doc.url.includes("docs.google.com/document");
  const url = isGDoc
    ? `https://www.googleapis.com/drive/v3/files/${driveId}/export?mimeType=application/pdf`
    : `https://www.googleapis.com/drive/v3/files/${driveId}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return c.json({ error: `Drive: HTTP ${res.status}` }, 502);
  const safeName = doc.name.replace(/[^\w.\- ]+/g, "_");
  return new Response(res.body, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${safeName}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
});

// Current CV per language (newest untailored version) + the master language.
app.get("/api/cv/current", async (c) => {
  const userId = getUserId(c);
  const [profile] = await db.select({ cvMasterLang: userProfile.cvMasterLang }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const rows = await db.select().from(cvVersions)
    .where(and(eq(cvVersions.userId, userId), isNull(cvVersions.applicationId)))
    .orderBy(desc(cvVersions.createdAt));
  const current = Object.fromEntries(CV_LANGUAGES.map(l => {
    const own = rows.filter(r => r.lang === l);
    return [l, own[0] ? { ...cvVersionOut(own[0]), versionCount: own.length, stats: cvStats(cvDocumentSchema.parse(JSON.parse(own[0].data))) } : null];
  }));
  return c.json({ masterLang: profile?.cvMasterLang ?? "en", current });
});

// Version history of one language (metadata only).
app.get("/api/cv/versions", async (c) => {
  const userId = getUserId(c);
  const lang = c.req.query("lang");
  const rows = await db.select({
    id: cvVersions.id, lang: cvVersions.lang, origin: cvVersions.origin, parentId: cvVersions.parentId,
    applicationId: cvVersions.applicationId, note: cvVersions.note, createdAt: cvVersions.createdAt,
  }).from(cvVersions)
    .where(lang ? and(eq(cvVersions.userId, userId), eq(cvVersions.lang, lang)) : eq(cvVersions.userId, userId))
    .orderBy(desc(cvVersions.createdAt));
  return c.json(rows);
});

app.get("/api/cv/versions/:id", async (c) => {
  const userId = getUserId(c);
  const [row] = await db.select().from(cvVersions)
    .where(and(eq(cvVersions.id, c.req.param("id")), eq(cvVersions.userId, userId))).limit(1);
  if (!row) return c.json({ error: "Nicht gefunden" }, 404);
  return c.json(cvVersionOut(row));
});

// ─── CV-Check (VMock-style scoring) ──────────────────────────────
// A check run gathers three inputs and stores them on the version row
// (`check_result` = { inputs, result }): PDF layout facts, the Google Doc header text
// (contact details often live there and are missing from the text export) and one LLM
// judgement. Scoring itself is pure (cv-rules.ts), so GET re-scores from the stored
// inputs with the user's current waivers and UI language — accepting a point never
// needs another LLM call.
type CvCheckStored = { inputs: { layout: LayoutFacts | null; headerText: string | null; llm: LlmJudgement | null; sourceDocumentId: string | null; layoutError?: string; llmError?: string }; result: CvCheckResult };
type CvCheckJob = {
  id: string; userId: string; lang: CvLanguage; versionId: string;
  status: "running" | "done" | "error"; step: "import" | "pdf" | "llm" | "score"; startedAt: string; finishedAt?: string; error?: string;
  reimported?: boolean;
};
const cvCheckJobs = new Map<string, CvCheckJob>();

async function fetchDocHeaderText(docId: string, token: string): Promise<string | null> {
  const r = await fetch(`https://docs.googleapis.com/v1/documents/${docId}?fields=headers,footers`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) return null;
  const d = await r.json() as { headers?: Record<string, { content?: unknown[] }>; footers?: Record<string, { content?: unknown[] }> };
  const out: string[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) n.forEach(walk);
    else if (n && typeof n === "object") {
      const o = n as Record<string, unknown>;
      if (o.textRun && typeof (o.textRun as { content?: string }).content === "string") out.push((o.textRun as { content: string }).content);
      Object.values(o).forEach(v => { if (v && typeof v === "object") walk(v); });
    }
  };
  walk([...Object.values(d.headers ?? {}), ...Object.values(d.footers ?? {})].map(h => h.content));
  return out.join("").trim() || null;
}

async function loadCvWaivers(userId: string, lang: CvLanguage): Promise<string[]> {
  const [p] = await db.select({ w: userProfile.cvCheckWaivers }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  try { const all = JSON.parse(p?.w ?? "{}") as Record<string, string[]>; return Array.isArray(all[lang]) ? all[lang] : []; } catch { return []; }
}

const asUiLang = (v: unknown): UiLang => (v === "en" || v === "fr" ? v : "de");

// ─── Re-import before a check ─────────────────────────────────────
// mode "auto": re-import when the CV document in Documents changed after the newest app
// version was created (in-app edits made later are kept). "always": every time.
// "never": check the stored version as is. Bullet ids are random per import, so
// accepted bullet waivers are carried over to bullets with the same text.
type CvReimportMode = "auto" | "always" | "never";

const bulletTexts = (cv: unknown): Map<string, string> => {
  const out = new Map<string, string>();
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    if (typeof o.id === "string" && typeof o.text === "string") out.set(o.id, o.text);
    Object.values(o).forEach(walk);
  };
  walk(cv);
  return out;
};
const normBullet = (s: string) => s.toLowerCase().replace(/ß/g, "ss").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function carryOverBulletWaivers(userId: string, lang: CvLanguage, oldData: string, newData: string) {
  const [p] = await db.select({ w: userProfile.cvCheckWaivers }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  let all: Record<string, string[]> = {};
  try { all = JSON.parse(p?.w ?? "{}"); } catch { /* corrupt → start empty */ }
  const keys = Array.isArray(all[lang]) ? all[lang] : [];
  if (!keys.length) return;
  const oldB = bulletTexts(JSON.parse(oldData)), newB = bulletTexts(JSON.parse(newData));
  const byText = new Map<string, string>();
  for (const [id, text] of newB) if (!byText.has(normBullet(text))) byText.set(normBullet(text), id);
  const next = new Set(keys);
  for (const k of keys) {
    const m = /^(action|specifics):(.+)$/.exec(k);
    if (!m) continue;
    const text = oldB.get(m[2]);
    const newId = text ? byText.get(normBullet(text)) : undefined;
    if (newId) next.add(`${m[1]}:${newId}`);
  }
  all[lang] = [...next].slice(-500);
  await db.update(userProfile).set({ cvCheckWaivers: JSON.stringify(all) }).where(eq(userProfile.userId, userId));
}

/** Re-imports the current CV of the job's language if the mode asks for it. Returns an error text or null. */
async function reimportForCheck(job: CvCheckJob, ai: AiConfig, mode: CvReimportMode): Promise<string | null> {
  if (mode === "never") return null;
  const [ver] = await db.select().from(cvVersions).where(and(eq(cvVersions.id, job.versionId), eq(cvVersions.userId, job.userId))).limit(1);
  if (!ver) return null;
  const docs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, job.userId), eq(userDocuments.category, "lebenslauf")))
    .orderBy(desc(userDocuments.updatedAt));
  const doc = docs.find(d => detectCvLang(d.name, d.tags) === job.lang);
  if (!doc) return null;
  if (mode === "auto") {
    const driveId = doc.url ? driveFileId(doc.url) : undefined;
    const token = await getDriveAccessToken(job.userId);
    if (!driveId || !token) return null;
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${driveId}?fields=modifiedTime`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
    const modified = r?.ok ? (await r.json() as { modifiedTime?: string }).modifiedTime : undefined;
    if (!modified || Date.parse(modified) <= ver.createdAt.getTime()) return null;
  }
  if (!ai || ai.provider === "none") return "Kein KI-Anbieter konfiguriert";
  if ([...cvImportJobs.values()].some(j => j.userId === job.userId && j.lang === job.lang && j.status === "running")) return "Für diese Sprache läuft bereits ein Import";
  job.step = "import";
  const imp: CvImportJob = { id: crypto.randomUUID(), userId: job.userId, lang: job.lang, documentId: doc.id, documentName: doc.name, status: "running", startedAt: new Date().toISOString() };
  cvImportJobs.set(imp.id, imp); // the Structure tab shows it like a manual import
  await runCvImport(imp, doc, ai).catch(err => Object.assign(imp, { status: "error", error: (err as Error).message, finishedAt: new Date().toISOString() }));
  if (imp.status !== "done" || !imp.versionId) return `Neu-Import fehlgeschlagen: ${imp.error ?? "unbekannter Fehler"}`;
  const [fresh] = await db.select({ data: cvVersions.data }).from(cvVersions).where(eq(cvVersions.id, imp.versionId)).limit(1);
  if (fresh) await carryOverBulletWaivers(job.userId, job.lang, ver.data, fresh.data).catch(err => console.error("cv waiver carry-over:", err));
  job.versionId = imp.versionId;
  job.reimported = true;
  return null;
}

async function runCvCheckJob(job: CvCheckJob, ai: AiConfig, uiLang: UiLang, reimport: CvReimportMode = "never") {
  const reErr = await reimportForCheck(job, ai, reimport);
  if (reErr) return Object.assign(job, { status: "error", error: reErr, finishedAt: new Date().toISOString() });
  job.step = "pdf";
  const [row] = await db.select().from(cvVersions).where(and(eq(cvVersions.id, job.versionId), eq(cvVersions.userId, job.userId))).limit(1);
  if (!row) return Object.assign(job, { status: "error", error: "Version nicht gefunden", finishedAt: new Date().toISOString() });
  const cv = cvDocumentSchema.parse(JSON.parse(row.data));
  const inputs: CvCheckStored["inputs"] = { layout: null, headerText: null, llm: null, sourceDocumentId: row.sourceDocumentId ?? null };

  // 1) PDF layout + Doc header from the source document. Candidates: the document the
  // version was imported from, then the current CV of that language in Documents (the
  // one the page shows). On the desktop (drive.file) the import source may be a file
  // the app was never granted — the re-picked current source then still works.
  const token = await getDriveAccessToken(job.userId);
  const candidates: UserDocument[] = [];
  if (row.sourceDocumentId) {
    const [d] = await db.select().from(userDocuments).where(and(eq(userDocuments.id, row.sourceDocumentId), eq(userDocuments.userId, job.userId))).limit(1);
    if (d) candidates.push(d);
  }
  const cvDocs = await db.select().from(userDocuments)
    .where(and(eq(userDocuments.userId, job.userId), eq(userDocuments.category, "lebenslauf")))
    .orderBy(desc(userDocuments.updatedAt));
  const current = cvDocs.find(d => detectCvLang(d.name, d.tags) === job.lang);
  if (current && !candidates.some(d => d.id === current.id)) candidates.push(current);
  const readable = candidates.filter(d => d.url && driveFileId(d.url));
  if (!token) inputs.layoutError = "Google Drive nicht verbunden";
  else if (!readable.length) inputs.layoutError = "Keine Quelldatei";
  for (const doc of token ? readable : []) {
    const driveId = driveFileId(doc.url!)!;
    const isGDoc = doc.fileType === "gdoc" || doc.url!.includes("docs.google.com/document");
    try {
      const url = isGDoc ? `https://www.googleapis.com/drive/v3/files/${driveId}/export?mimeType=application/pdf` : `https://www.googleapis.com/drive/v3/files/${driveId}?alt=media`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(r.status === 403 || r.status === 404
        ? `kein Zugriff auf „${doc.name}“ (Drive HTTP ${r.status}) – Datei im CV-Check oder unter Dokumente neu in Drive auswählen`
        : `Drive HTTP ${r.status}`);
      inputs.layout = await analyzePdfLayout(new Uint8Array(await r.arrayBuffer()));
      inputs.layoutError = undefined;
      inputs.sourceDocumentId = doc.id;
      if (isGDoc) inputs.headerText = await fetchDocHeaderText(driveId, token!).catch(() => null);
      break;
    } catch (err) { inputs.layoutError ??= (err as Error).message.slice(0, 200); }
  }

  // 2) LLM judgement
  job.step = "llm";
  if (ai && ai.provider !== "none") {
    try {
      const raw = await callAi(cvJudgePrompt(job.lang), cvJudgeInput(cv), ai);
      inputs.llm = normalizeJudgement(extractJson(raw), cv);
    } catch (err) {
      console.error("cv check llm error:", err);
      inputs.llmError = (err as Error).message.slice(0, 200);
    }
  } else inputs.llmError = "Kein KI-Anbieter konfiguriert";

  // 3) Score + store
  job.step = "score";
  const result = runCvCheck({ cv, cvLang: job.lang, uiLang, headerText: inputs.headerText, layout: inputs.layout, llm: inputs.llm, accepted: await loadCvWaivers(job.userId, job.lang) });
  const stored: CvCheckStored = { inputs, result };
  await db.update(cvVersions).set({ checkResult: JSON.stringify(stored) }).where(eq(cvVersions.id, row.id));
  Object.assign(job, { status: "done", finishedAt: new Date().toISOString() });
}

app.post("/api/cv/check", async (c) => {
  const userId = getUserId(c);
  const { lang, ai, uiLang, versionId, reimport } = await c.req.json<{ lang: CvLanguage; ai: AiConfig; uiLang?: string; versionId?: string; reimport?: CvReimportMode }>();
  // An explicit version is checked as is; otherwise make sure it is the current CV text.
  const mode: CvReimportMode = versionId ? "never" : reimport === "always" || reimport === "never" ? reimport : "auto";
  if (!CV_LANGUAGES.includes(lang)) return c.json({ error: "Sprache fehlt" }, 400);
  const running = [...cvCheckJobs.values()].find(j => j.userId === userId && j.lang === lang && j.status === "running");
  if (running) return c.json(running, 202);
  const [row] = await db.select({ id: cvVersions.id }).from(cvVersions)
    .where(versionId ? and(eq(cvVersions.id, versionId), eq(cvVersions.userId, userId)) : and(eq(cvVersions.userId, userId), eq(cvVersions.lang, lang), isNull(cvVersions.applicationId)))
    .orderBy(desc(cvVersions.createdAt)).limit(1);
  if (!row) return c.json({ error: "Noch kein importierter CV in dieser Sprache" }, 404);
  for (const [id, j] of cvCheckJobs) if (j.status !== "running" && Date.now() - Date.parse(j.startedAt) > 86_400_000) cvCheckJobs.delete(id);
  const job: CvCheckJob = { id: crypto.randomUUID(), userId, lang, versionId: row.id, status: "running", step: "pdf", startedAt: new Date().toISOString() };
  cvCheckJobs.set(job.id, job);
  void runCvCheckJob(job, ai, asUiLang(uiLang), mode).catch(err => {
    console.error("cv check job crashed:", err);
    Object.assign(job, { status: "error", error: "Interner Fehler bei der Prüfung", finishedAt: new Date().toISOString() });
  });
  return c.json(job, 202);
});

app.get("/api/cv/check-jobs", (c) => {
  const userId = getUserId(c);
  return c.json([...cvCheckJobs.values()].filter(j => j.userId === userId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(({ userId: _u, ...j }) => j));
});

// Latest check of a language, re-scored with the current waivers + UI language.
app.get("/api/cv/check", async (c) => {
  const userId = getUserId(c);
  const lang = c.req.query("lang") as CvLanguage;
  if (!CV_LANGUAGES.includes(lang)) return c.json({ error: "Sprache fehlt" }, 400);
  const rows = await db.select().from(cvVersions)
    .where(and(eq(cvVersions.userId, userId), eq(cvVersions.lang, lang), isNull(cvVersions.applicationId)))
    .orderBy(desc(cvVersions.createdAt));
  const checked = rows.find(r => r.checkResult);
  if (!checked) return c.json({ result: null, versionId: rows[0]?.id ?? null, stale: false });
  const stored = JSON.parse(checked.checkResult!) as CvCheckStored;
  const cv = cvDocumentSchema.parse(JSON.parse(checked.data));
  const result = runCvCheck({ cv, cvLang: lang, uiLang: asUiLang(c.req.query("uiLang")), headerText: stored.inputs.headerText, layout: stored.inputs.layout, llm: stored.inputs.llm, accepted: await loadCvWaivers(userId, lang), now: new Date(stored.result.checkedAt) });
  return c.json({
    result, versionId: checked.id, stale: checked.id !== rows[0].id,
    inputErrors: { layout: stored.inputs.layoutError ?? null, llm: stored.inputs.llmError ?? null },
  });
});

// Accept (waive) or un-accept one point; body { lang, key, accepted }.
app.post("/api/cv/check/waivers", async (c) => {
  const userId = getUserId(c);
  const { lang, key, accepted } = await c.req.json<{ lang: CvLanguage; key: string; accepted: boolean }>();
  if (!CV_LANGUAGES.includes(lang) || !key || key.length > 80) return c.json({ error: "Ungültig" }, 400);
  const [p] = await db.select({ w: userProfile.cvCheckWaivers }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  let all: Record<string, string[]> = {};
  try { all = JSON.parse(p?.w ?? "{}"); } catch { /* reset */ }
  const set = new Set(all[lang] ?? []);
  if (accepted) set.add(key); else set.delete(key);
  all[lang] = [...set];
  await db.update(userProfile).set({ cvCheckWaivers: JSON.stringify(all) }).where(eq(userProfile.userId, userId));
  return c.json({ lang, waivers: all[lang] });
});

// ─────────────────────────────────────────────────────────────────
// LinkedIn connection (Member Data Portability API, read-only)
// ─────────────────────────────────────────────────────────────────
// Each user connects their OWN LinkedIn developer app (self-serve product "Member
// Data Portability API (Member)", EU/EEA + CH only). Two ways to get a token:
// the OAuth redirect flow below, or pasting a token from LinkedIn's token generator.
// Tokens live 60 days and cannot be refreshed. Nothing is ever written to LinkedIn.
// See docs/linkedin-setup.md.
const LINKEDIN_REDIRECT_URI = process.env.LINKEDIN_REDIRECT_URI ?? `${env.APP_URL}/api/linkedin/callback`;
const LINKEDIN_TOKEN_DAYS = 60;

type LinkedInSyncJob = {
  id: string; userId: string; status: "running" | "done" | "error";
  step: number; total: number; domain?: string;
  startedAt: string; finishedAt?: string; error?: string;
  versionId?: string; changed?: boolean; failed?: string[];
};
const linkedinSyncJobs = new Map<string, LinkedInSyncJob>(); // one per user, keyed by userId

async function getLinkedInConnection(userId: string) {
  const [row] = await db.select().from(linkedinConnections).where(eq(linkedinConnections.userId, userId)).limit(1);
  return row ?? null;
}

async function upsertLinkedInConnection(userId: string, patch: Partial<typeof linkedinConnections.$inferInsert>) {
  const set = { ...patch, updatedAt: new Date() };
  await db.insert(linkedinConnections).values({ userId, ...set })
    .onConflictDoUpdate({ target: linkedinConnections.userId, set });
}

/** Newest import; with `lang` the newest import of that profile language ("unknown" = language not detected). */
async function latestLinkedInVersion(userId: string, lang?: string | null) {
  const langCond = lang === undefined || lang === null ? undefined
    : lang === "unknown" ? or(isNull(linkedinVersions.lang), eq(linkedinVersions.lang, "")) : eq(linkedinVersions.lang, lang);
  const [row] = await db.select().from(linkedinVersions)
    .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "import"), langCond))
    .orderBy(desc(linkedinVersions.createdAt)).limit(1);
  return row ?? null;
}

const asLiLang = (v: unknown): LinkedInLang | null => ((LINKEDIN_LANGS as readonly string[]).includes(String(v)) ? v as LinkedInLang : null);

/** Imports saved before languages were tracked get their language detected once
 *  (lang "" = could not be detected; the user sets it on the Source tab). */
async function backfillLinkedInLangs(userId: string) {
  const rows = await db.select({ id: linkedinVersions.id, data: linkedinVersions.data }).from(linkedinVersions)
    .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "import"), isNull(linkedinVersions.lang)));
  for (const r of rows) {
    let lang: string | null = null;
    try { lang = profileLang(linkedInProfileSchema.parse(JSON.parse(r.data))); } catch { /* broken row */ }
    await db.update(linkedinVersions).set({ lang: lang ?? "" }).where(eq(linkedinVersions.id, r.id));
  }
}

function linkedinStatusOut(conn: Awaited<ReturnType<typeof getLinkedInConnection>>) {
  const hasToken = !!conn?.accessToken;
  const expiresMs = conn?.expiresAt?.getTime() ?? null;
  const expired = hasToken && expiresMs !== null && expiresMs <= Date.now();
  return {
    appConfigured: !!conn?.clientId,
    clientId: conn?.clientId ?? null,
    hasSecret: !!conn?.clientSecret,
    requestedScope: conn?.requestedScope ?? LINKEDIN_DEFAULT_SCOPE,
    scopes: LINKEDIN_SCOPES,
    redirectUri: LINKEDIN_REDIRECT_URI,
    connected: hasToken && !expired,
    expired,
    method: conn?.method ?? null,
    scope: conn?.scope ?? null,
    connectedAt: conn?.connectedAt?.toISOString() ?? null,
    expiresAt: conn?.expiresAt?.toISOString() ?? null,
    daysLeft: hasToken && expiresMs !== null ? Math.max(0, Math.floor((expiresMs - Date.now()) / 86_400_000)) : null,
    lastSyncAt: conn?.lastSyncAt?.toISOString() ?? null,
    lastSyncError: conn?.lastSyncError ?? null,
  };
}

/** Saves an imported profile as a new version — unless it equals the latest import of the same
 *  profile language. LinkedIn keeps one profile per language; `lang` = the user's choice, else detected. */
async function saveLinkedInImport(userId: string, data: LinkedInProfile, raw: unknown, source: string, note: string, langOverride?: LinkedInLang | null) {
  const lang = langOverride ?? profileLang(data);
  const prev = await latestLinkedInVersion(userId, lang ?? "unknown");
  let changed = true;
  if (prev) {
    try { changed = profileFingerprint(linkedInProfileSchema.parse(JSON.parse(prev.data))) !== profileFingerprint(data); } catch { /* old shape → save */ }
  }
  if (!changed) return { versionId: prev!.id, changed, lang };
  const [row] = await db.insert(linkedinVersions).values({
    userId, origin: "import", source, lang: lang ?? "", parentId: prev?.id ?? null,
    data: JSON.stringify(data), raw: JSON.stringify(raw), note,
  }).returning({ id: linkedinVersions.id });
  return { versionId: row.id, changed, lang };
}

async function runLinkedInSync(job: LinkedInSyncJob, token: string) {
  const fail = async (error: string) => {
    Object.assign(job, { status: "error", error, finishedAt: new Date().toISOString() });
    await upsertLinkedInConnection(job.userId, { lastSyncError: error });
  };
  let result;
  try {
    result = await fetchSnapshot(token, (d, i) => { job.step = i; job.domain = d; });
  } catch (err) {
    if (err instanceof LinkedInAuthError) {
      // A rejected token is useless: mark it expired so the profile page asks to reconnect.
      if (/abgelehnt/.test(err.message)) await upsertLinkedInConnection(job.userId, { expiresAt: new Date() });
      return fail(err.message);
    }
    console.error("linkedin sync error:", err);
    return fail(`LinkedIn nicht erreichbar (${(err as Error).message.slice(0, 120)})`);
  }
  const { snap, failed } = result;
  if (!snap.PROFILE?.length) {
    return fail("LinkedIn stellt deine Daten noch zusammen. Nach der ersten Freigabe kann das bis zu 30 Minuten dauern – bitte später erneut aktualisieren.");
  }
  const [prof] = await db.select({ linkedinUrl: userProfile.linkedinUrl }).from(userProfile).where(eq(userProfile.userId, job.userId)).limit(1);
  const data = normalizeSnapshot(snap, { source: "api", failed, publicUrl: prof?.linkedinUrl ?? null });
  const { versionId, changed } = await saveLinkedInImport(job.userId, data, rawForStorage(snap), "api", "LinkedIn-Synchronisation");
  await upsertLinkedInConnection(job.userId, {
    lastSyncAt: new Date(),
    lastSyncError: failed.length ? `Teilweise geladen – nicht verfügbar: ${failed.join(", ")}` : null,
  });
  Object.assign(job, { status: "done", step: job.total, versionId, changed, failed, finishedAt: new Date().toISOString() });
}

function startLinkedInSync(userId: string, token: string): LinkedInSyncJob {
  const running = linkedinSyncJobs.get(userId);
  if (running?.status === "running") return running;
  const job: LinkedInSyncJob = { id: crypto.randomUUID(), userId, status: "running", step: 0, total: SNAPSHOT_DOMAINS.length, startedAt: new Date().toISOString() };
  linkedinSyncJobs.set(userId, job);
  void runLinkedInSync(job, token).catch(err => {
    console.error("linkedin sync job crashed:", err);
    Object.assign(job, { status: "error", error: "Interner Fehler bei der Synchronisation", finishedAt: new Date().toISOString() });
  });
  return job;
}

const jobOut = (j: LinkedInSyncJob | undefined) => (j ? (({ userId: _u, ...rest }) => rest)(j) : null);

// Connection state + running/last sync job + summary of the current profile version.
app.get("/api/linkedin/status", async (c) => {
  const userId = getUserId(c);
  const [conn, cur] = await Promise.all([getLinkedInConnection(userId), latestLinkedInVersion(userId)]);
  let current = null;
  if (cur) {
    try {
      const data = linkedInProfileSchema.parse(JSON.parse(cur.data));
      current = { id: cur.id, createdAt: cur.createdAt.toISOString(), source: cur.source, headline: data.basics.headline ?? null,
        summary: data.basics.summary ?? null, name: [data.basics.firstName, data.basics.lastName].filter(Boolean).join(" ") || null,
        stats: profileStats(data), failed: data.meta.failed };
    } catch { /* unreadable version → treat as none */ }
  }
  return c.json({ ...linkedinStatusOut(conn), job: jobOut(linkedinSyncJobs.get(userId)), current });
});

// Store the user's LinkedIn developer app (client id, secret, scope). Empty secret keeps the stored one.
app.put("/api/linkedin/app", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<{ clientId?: string; clientSecret?: string; scope?: string }>();
  const clientId = (body.clientId ?? "").trim();
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(clientId)) return c.json({ error: "Ungültige Client-ID" }, 400);
  const scope = body.scope && (LINKEDIN_SCOPES as readonly string[]).includes(body.scope) ? body.scope : LINKEDIN_DEFAULT_SCOPE;
  const secret = (body.clientSecret ?? "").trim();
  if (secret && secret.length > 200) return c.json({ error: "Ungültiges Client-Secret" }, 400);
  await upsertLinkedInConnection(userId, { clientId, requestedScope: scope, ...(secret ? { clientSecret: secret } : {}) });
  return c.json(linkedinStatusOut(await getLinkedInConnection(userId)));
});

app.get("/api/linkedin/auth-url", async (c) => {
  const userId = getUserId(c);
  const conn = await getLinkedInConnection(userId);
  if (!conn?.clientId || !conn.clientSecret) return c.json({ error: "Zuerst Client-ID und Client-Secret der LinkedIn-App speichern" }, 400);
  const state = jwt.sign({ userId, purpose: "linkedin" }, getJwtSecret(), { expiresIn: "15m" });
  const url = new URL(LINKEDIN_AUTH_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", conn.clientId);
  url.searchParams.set("redirect_uri", LINKEDIN_REDIRECT_URI);
  url.searchParams.set("scope", conn.requestedScope ?? LINKEDIN_DEFAULT_SCOPE);
  url.searchParams.set("state", state);
  return c.json({ url: url.toString() });
});

// Public route (see auth middleware): the user is identified by the signed `state`.
app.get("/api/linkedin/callback", async (c) => {
  const back = (q: string) => c.redirect(`${env.APP_URL}/profile?${q}`);
  const errParam = c.req.query("error");
  if (errParam) return back(`linkedin_error=${encodeURIComponent(c.req.query("error_description") ?? errParam)}`);
  let userId: string;
  try {
    const st = jwt.verify(c.req.query("state") ?? "", getJwtSecret()) as { userId: string; purpose?: string };
    if (st.purpose !== "linkedin") throw new Error("purpose");
    userId = st.userId;
  } catch { return back("linkedin_error=state"); }
  const code = c.req.query("code");
  const conn = await getLinkedInConnection(userId);
  if (!code || !conn?.clientId || !conn.clientSecret) return back("linkedin_error=no_code");
  try {
    const res = await fetch(LINKEDIN_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: conn.clientId, client_secret: conn.clientSecret, redirect_uri: LINKEDIN_REDIRECT_URI }),
    });
    const data = await res.json() as { access_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
    if (!data.access_token) return back(`linkedin_error=${encodeURIComponent(data.error_description ?? data.error ?? "token_failed")}`);
    const expiresAt = new Date(Date.now() + (data.expires_in ?? LINKEDIN_TOKEN_DAYS * 86_400) * 1000);
    await upsertLinkedInConnection(userId, {
      accessToken: data.access_token, expiresAt, scope: data.scope ?? conn.requestedScope ?? LINKEDIN_DEFAULT_SCOPE,
      method: "oauth", connectedAt: new Date(), lastSyncError: null,
    });
    startLinkedInSync(userId, data.access_token);
    return back("linkedin=connected");
  } catch (err) {
    console.error("linkedin callback error:", err);
    return back("linkedin_error=exception");
  }
});

// Fallback: a token generated in LinkedIn's developer portal (OAuth Token Tools).
app.post("/api/linkedin/token", async (c) => {
  const userId = getUserId(c);
  const { accessToken, expiresInDays } = await c.req.json<{ accessToken?: string; expiresInDays?: number }>();
  const token = (accessToken ?? "").trim();
  if (token.length < 20 || token.length > 4000 || /\s/.test(token)) return c.json({ error: "Das sieht nicht nach einem LinkedIn-Zugangsschlüssel aus" }, 400);
  try { await fetchSnapshotDomain(token, "PROFILE"); }
  catch (err) {
    if (err instanceof LinkedInAuthError) return c.json({ error: err.message }, 400);
    return c.json({ error: `LinkedIn nicht erreichbar (${(err as Error).message.slice(0, 120)})` }, 502);
  }
  const days = Number.isFinite(expiresInDays) && expiresInDays! > 0 && expiresInDays! <= 366 ? expiresInDays! : LINKEDIN_TOKEN_DAYS;
  await upsertLinkedInConnection(userId, {
    accessToken: token, expiresAt: new Date(Date.now() + days * 86_400_000), scope: null,
    method: "token", connectedAt: new Date(), lastSyncError: null,
  });
  const job = startLinkedInSync(userId, token);
  return c.json({ ...linkedinStatusOut(await getLinkedInConnection(userId)), job: jobOut(job) });
});

// Disconnect: drops the token; `forgetApp=1` also removes client id/secret. Synced versions stay.
app.delete("/api/linkedin/connection", async (c) => {
  const userId = getUserId(c);
  if (c.req.query("forgetApp") === "1") {
    await db.delete(linkedinConnections).where(eq(linkedinConnections.userId, userId));
  } else {
    await upsertLinkedInConnection(userId, { accessToken: null, expiresAt: null, scope: null, method: null, connectedAt: null });
  }
  return c.json(linkedinStatusOut(await getLinkedInConnection(userId)));
});

app.post("/api/linkedin/sync", async (c) => {
  const userId = getUserId(c);
  const conn = await getLinkedInConnection(userId);
  const st = linkedinStatusOut(conn);
  if (!st.connected || !conn?.accessToken) return c.json({ error: st.expired ? "Die Verbindung ist abgelaufen – bitte neu verbinden" : "LinkedIn ist nicht verbunden" }, 400);
  return c.json(jobOut(startLinkedInSync(userId, conn.accessToken)), 202);
});

// Current profile version (full data) — used by the LinkedIn-Check.
app.get("/api/linkedin/current", async (c) => {
  const row = await latestLinkedInVersion(getUserId(c));
  if (!row) return c.json(null);
  return c.json({ id: row.id, source: row.source, note: row.note, createdAt: row.createdAt.toISOString(), data: JSON.parse(row.data) });
});

// ── LinkedIn-Check (deterministic part; LLM judgements follow in phase 2) ──
async function readLinkedInState(userId: string): Promise<LinkedInState> {
  const [p] = await db.select({ s: userProfile.linkedinState }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  try { return linkedInStateSchema.parse(JSON.parse(p?.s ?? "{}")); } catch { return {}; }
}
async function writeLinkedInState(userId: string, state: LinkedInState) {
  await db.update(userProfile).set({ linkedinState: JSON.stringify(state) }).where(eq(userProfile.userId, userId));
}

app.get("/api/linkedin/state", async (c) => c.json(await readLinkedInState(getUserId(c))));

// Partial update: goal and selfReport are merged key by key (a null selfReport value removes the answer).
app.patch("/api/linkedin/state", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<Record<string, unknown>>();
  const selfPatch = (body.selfReport ?? {}) as Record<string, number | null>;
  const cur = await readLinkedInState(userId);
  const selfReport: Record<string, number> = { ...(cur.selfReport ?? {}) };
  for (const [k, v] of Object.entries(selfPatch)) { if (v === null) delete selfReport[k]; else selfReport[k] = v; }
  const parsed = linkedInStateSchema.safeParse({
    ...cur,
    ...(body.journey !== undefined ? { journey: body.journey } : {}),
    ...(body.goal !== undefined ? { goal: { ...(cur.goal ?? {}), ...(body.goal as object) } } : {}),
    ...(body.checklist !== undefined ? { checklist: body.checklist } : {}),
    // { checklistToggle: { key, done } } — one item, merged server-side so fast clicks don't overwrite each other
    ...(body.checklistToggle !== undefined ? (() => {
      const tg = body.checklistToggle as { key?: string; done?: boolean };
      const key = String(tg.key ?? "").slice(0, 60);
      if (!key) return {};
      const rest = (cur.checklist ?? []).filter(k => k !== key);
      return { checklist: (tg.done ? [...rest, key] : rest).slice(-200) };
    })() : {}),
    ...(body.answers !== undefined ? { answers: { ...(cur.answers ?? {}), ...(body.answers as object) } } : {}),
    // { positioning: { lang, chosen } } — the sentence the user confirmed (or edited) for that profile language
    ...(body.positioning !== undefined ? (() => {
      const pp = body.positioning as { lang?: string; chosen?: string | null };
      const l = asLiLang(pp.lang);
      if (!l) return {};
      const prev = cur.positioning?.[l] ?? { options: [] };
      return { positioning: { ...(cur.positioning ?? {}), [l]: { ...prev, chosen: pp.chosen?.trim() || null } } };
    })() : {}),
    selfReport,
  });
  if (!parsed.success) return c.json({ error: "Ungültige Angaben", details: parsed.error.issues.slice(0, 3) }, 400);
  await writeLinkedInState(userId, parsed.data);
  return c.json(parsed.data);
});

// Scores the latest imported profile version. Computed on every read from the stored
// profile + state, so goal, self-report, waivers and UI language need no new import.
// `lang` picks the profile language (LinkedIn keeps one profile per language); without it the
// language of the newest import is used. The draft of that language is scored alongside.
app.get("/api/linkedin/check", async (c) => {
  const userId = getUserId(c);
  const uiLang = (["de", "en", "fr"].includes(c.req.query("uiLang") ?? "") ? c.req.query("uiLang") : "de") as UiLang;
  const versionId = c.req.query("versionId");
  await backfillLinkedInLangs(userId);
  const state = await readLinkedInState(userId);
  const all = await db.select({ id: linkedinVersions.id, origin: linkedinVersions.origin, lang: linkedinVersions.lang, source: linkedinVersions.source, createdAt: linkedinVersions.createdAt })
    .from(linkedinVersions).where(eq(linkedinVersions.userId, userId)).orderBy(desc(linkedinVersions.createdAt));
  const imports = all.filter(r => r.origin === "import");
  const drafts = all.filter(r => r.origin === "draft");
  const langKey = (l: string | null) => (l ? l : "unknown");
  // Which drafts are translations of another language's draft (raw.translatedFrom); drafts only, imports' raw is large.
  const draftRaws = drafts.length ? await db.select({ id: linkedinVersions.id, raw: linkedinVersions.raw }).from(linkedinVersions)
    .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"))) : [];
  const translatedFrom = new Map(draftRaws.map(r => { try { return [r.id, (JSON.parse(r.raw ?? "{}") as LiDraftRaw).translatedFrom ?? null] as const; } catch { return [r.id, null] as const; } }));
  const langs = [...new Set([...imports.map(r => langKey(r.lang)), ...drafts.map(r => langKey(r.lang))])].map(l => {
    const imp = imports.find(r => langKey(r.lang) === l);
    const dr = drafts.find(r => langKey(r.lang) === l);
    return { lang: l, importId: imp?.id ?? null, importedAt: imp?.createdAt.toISOString() ?? null, source: imp?.source ?? null, draftId: dr?.id ?? null, draftAt: dr?.createdAt.toISOString() ?? null, draftTranslatedFrom: (dr && translatedFrom.get(dr.id)) || null };
  });
  const qLang = c.req.query("lang");
  const newest = imports[0] ?? drafts[0];
  const lang = qLang && (asLiLang(qLang) || qLang === "unknown") ? qLang : newest ? langKey(newest.lang) : null;
  const [row] = versionId
    ? await db.select().from(linkedinVersions).where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.id, versionId))).limit(1)
    : [lang ? await latestLinkedInVersion(userId, lang) : null];
  const availableLangs = [...new Set(imports.map(r => r.lang).filter((l): l is string => !!l))];
  const goal = liGoalOf(state);
  const score = (profile: LinkedInProfile, judged: LiCheckStored | null, pLang: string | null) => runLinkedInCheck({
    profile, uiLang, goal,
    selfReport: state.selfReport ?? null,
    llm: judged?.llm ?? null, cvFacts: judged?.extras.cv ?? null,
    accepted: state.waivers ?? [],
    profileLang: asLiLang(pLang), availableLangs,
  });
  const parse = (data: string) => { try { return linkedInProfileSchema.parse(JSON.parse(data)); } catch { return null; } };

  // Draft of this language: scored like an import; its judgement counts only if it read the current text.
  let draft: Record<string, unknown> | null = null;
  let draftProfile: LinkedInProfile | null = null;
  let draftRawObj: LiDraftRaw | null = null;
  const draftLang = asLiLang(lang);
  if (draftLang) {
    const [d] = await db.select().from(linkedinVersions)
      .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"), eq(linkedinVersions.lang, draftLang)))
      .orderBy(desc(linkedinVersions.createdAt)).limit(1);
    const dp = d ? parse(d.data) : null;
    if (d && dp) {
      draftProfile = dp;
      const dRaw = JSON.parse(d.raw ?? "{}") as LiDraftRaw;
      draftRawObj = dRaw;
      const dJudged = d.checkResult ? JSON.parse(d.checkResult) as LiCheckStored : null;
      const fresh = !!dJudged?.llm && dJudged.checkedAt >= dRaw.updatedAt;
      draft = {
        id: d.id, lang: draftLang, raw: dRaw, profile: dp, placeholders: placeholderCount(dp),
        result: score(dp, fresh ? dJudged : null, draftLang),
        judge: dJudged ? { checkedAt: dJudged.checkedAt, error: dJudged.llmError ?? null, stale: !fresh, extras: dJudged.extras } : null,
      };
    }
  }

  // Checklist: what is left to do on LinkedIn for this language (see linkedin-checklist.ts).
  const checklistOf = (imported: LinkedInProfile | null, src: LiSourceSuggestions, checks: LiCheckResult["checks"]) =>
    buildLiChecklist({ imported, draft: draftProfile, draftRaw: draftRawObj, sources: src, checks, manual: state.checklist ?? [], setup: !imports.length });
  if (!row) {
    const sources = await loadLiSources(userId, draftLang, null, draftProfile);
    const draftChecks = (draft?.result as LiCheckResult | undefined)?.checks ?? [];
    return c.json({ result: null, version: null, state, lang, langs, draft, sources, checklist: checklistOf(null, sources, draftChecks) });
  }
  const profile = parse(row.data);
  if (!profile) return c.json({ error: "Gespeicherte Profilversion ist beschädigt" }, 500);
  const sources = await loadLiSources(userId, asLiLang(row.lang) ?? draftLang, row.origin === "import" ? profile : null, draftProfile);
  // The model's judgement belongs to exactly this version (it read this text).
  const judged = row.checkResult ? JSON.parse(row.checkResult) as LiCheckStored : null;
  const result = score(profile, judged, row.lang);
  const raw = row.raw ? (() => { try { return JSON.parse(row.raw!) as { kind?: string }; } catch { return null; } })() : null;
  return c.json({
    result, state, lang, langs, draft, sources,
    checklist: checklistOf(row.origin === "import" ? profile : null, sources, result.checks),
    judge: judged ? { checkedAt: judged.checkedAt, error: judged.llmError ?? null, cvUsed: judged.cvUsed, extras: judged.extras } : null,
    version: {
      id: row.id, source: row.source, note: row.note, lang: row.lang || null, createdAt: row.createdAt.toISOString(), stats: profileStats(profile),
      hasPdf: raw?.kind === "pdf", profile,
    },
  });
});

/** Skills, certificates and languages from the user's own documents vs. the profile (see linkedin-sources.ts).
 *  Sources: newest general CV-Check version per language (else the Master-CV text) + "zertifikat" documents. */
async function loadLiSources(userId: string, lang: string | null, imported: LinkedInProfile | null, draft: LinkedInProfile | null): Promise<LiSourceSuggestions> {
  const cvRows = await db.select({ lang: cvVersions.lang, data: cvVersions.data }).from(cvVersions)
    .where(and(eq(cvVersions.userId, userId), isNull(cvVersions.applicationId))).orderBy(desc(cvVersions.createdAt));
  const cvs: Array<{ lang: string; doc: CvDocument }> = [];
  for (const r of cvRows) {
    if (cvs.some(c => c.lang === r.lang)) continue;
    try { cvs.push({ lang: r.lang, doc: cvDocumentSchema.parse(JSON.parse(r.data)) }); } catch { /* broken row */ }
  }
  const [prof] = await db.select({ cv: userProfile.masterCv }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const certDocs = await db.select({ name: userDocuments.name, summary: userDocuments.contentSummary }).from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), eq(userDocuments.category, "zertifikat")));
  const b = (imported ?? draft)?.basics;
  const ownName = [b?.firstName, b?.lastName].filter((x): x is string => !!x).flatMap(x => x.split(/\s+/));
  return liSourceSuggestions({ lang, imported, draft, cvs, masterCv: prof?.cv ?? null, certDocs, ownName });
}

const liGoalOf = (s: LinkedInState) => (s.goal
  ? { kind: s.goal.kind ?? undefined, targetRole: s.goal.targetRole ?? undefined, market: s.goal.market ?? undefined }
  : null);

// ── LinkedIn-Check: judgement by the configured (local) model ──
// One call per run, stored on the version row (`check_result`); scoring stays pure and
// re-runs on every GET. Background job because local models exceed the nginx timeout.
type LiCheckStored = { checkedAt: string; uiLang: UiLang; llm: LiLlmJudgement | null; llmError?: string; cvUsed: boolean; extras: LiJudgeExtras };
type LiJob = {
  id: string; userId: string; kind: "check" | "import" | "positioning" | "generate" | "translate"; status: "running" | "done" | "error"; step: string;
  startedAt: string; finishedAt?: string; error?: string; versionId?: string; warnings?: string[]; changed?: boolean;
  lang?: string | null; parts?: string[]; done?: string[]; failed?: string[];
};
const linkedinJobs = new Map<string, LiJob>();
const liJobOut = ({ userId: _u, ...j }: LiJob) => j;
function startLiJob(userId: string, kind: LiJob["kind"], step: string, run: (job: LiJob) => Promise<void>): LiJob {
  const running = [...linkedinJobs.values()].find(j => j.userId === userId && j.kind === kind && j.status === "running");
  if (running) return running;
  for (const [id, j] of linkedinJobs) if (j.status !== "running" && Date.now() - Date.parse(j.startedAt) > 86_400_000) linkedinJobs.delete(id);
  const job: LiJob = { id: crypto.randomUUID(), userId, kind, status: "running", step, startedAt: new Date().toISOString() };
  linkedinJobs.set(job.id, job);
  void run(job).catch(err => {
    console.error(`linkedin ${kind} job crashed:`, err);
    Object.assign(job, { status: "error", error: "Interner Fehler", finishedAt: new Date().toISOString() });
  });
  return job;
}

/** CV facts for the comparison — independent of the CV-Check: Master-CV text, else the
 *  cached summaries of "Lebenslauf" documents. */
async function loadLinkedInCvText(userId: string): Promise<string | null> {
  const [p] = await db.select({ cv: userProfile.masterCv }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  if (p?.cv?.trim()) return p.cv.trim();
  const docs = await db.select({ name: userDocuments.name, s: userDocuments.contentSummary }).from(userDocuments)
    .where(and(eq(userDocuments.userId, userId), eq(userDocuments.category, "lebenslauf")));
  const text = docs.filter(d => d.s).map(d => `### ${d.name}\n${d.s}`).join("\n\n");
  return text || null;
}

app.post("/api/linkedin/check", async (c) => {
  const userId = getUserId(c);
  const { ai, uiLang: rawLang, lang, versionId } = await c.req.json<{ ai: AiConfig; uiLang?: string; lang?: string; versionId?: string }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  // A draft or a specific import (versionId), else the newest import of the profile language.
  const [row] = versionId
    ? await db.select().from(linkedinVersions).where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.id, versionId))).limit(1)
    : [await latestLinkedInVersion(userId, lang || undefined)];
  if (!row) return c.json({ error: "Noch kein LinkedIn-Profil importiert" }, 404);
  const uiLang = asUiLang(rawLang);
  const job = startLiJob(userId, "check", "cv", async job => {
    job.versionId = row.id;
    const profile = linkedInProfileSchema.parse(JSON.parse(row.data));
    const state = await readLinkedInState(userId);
    const cvText = await loadLinkedInCvText(userId);
    job.step = "llm";
    const stored: LiCheckStored = { checkedAt: new Date().toISOString(), uiLang, llm: null, cvUsed: !!cvText, extras: { headlineVariants: [], cv: null, ndaHints: [] } };
    try {
      const input = liJudgeInput(profile, { targetRole: state.goal?.targetRole, market: state.goal?.market, cvText });
      const raw = await callAi(liJudgePrompt(uiLang, !!cvText), input, ai);
      const n = normalizeLiJudgement(extractJson(raw), { hasCv: !!cvText, source: input });
      const profLang = asLiLang(row.lang ?? undefined);
      if (profLang) n.extras.headlineVariants = await lengthenHeadlines(n.extras.headlineVariants, input, input, ai, profLang);
      stored.llm = n.llm; stored.extras = n.extras;
      if (!Object.keys(n.llm).length) stored.llmError = "Die KI-Antwort enthielt keine Bewertung";
    } catch (err) {
      console.error("linkedin judge error:", err);
      stored.llmError = (err as Error).message.slice(0, 200);
    }
    job.step = "score";
    // A failed run never wipes an earlier judgement of this version: keep it, only record the error.
    let save: LiCheckStored = stored;
    if (!stored.llm) {
      const [cur] = await db.select({ r: linkedinVersions.checkResult }).from(linkedinVersions).where(eq(linkedinVersions.id, row.id));
      const prev = (() => { try { return cur?.r ? (JSON.parse(cur.r) as LiCheckStored) : null; } catch { return null; } })();
      if (prev?.llm) save = { ...prev, llmError: stored.llmError };
    }
    await db.update(linkedinVersions).set({ checkResult: JSON.stringify(save) }).where(eq(linkedinVersions.id, row.id));
    Object.assign(job, stored.llmError && !stored.llm
      ? { status: "error", error: `KI-Bewertung fehlgeschlagen: ${stored.llmError}`, finishedAt: new Date().toISOString() }
      : { status: "done", finishedAt: new Date().toISOString() });
  });
  return c.json(liJobOut(job), 202);
});

app.get("/api/linkedin/jobs", (c) => {
  const userId = getUserId(c);
  return c.json([...linkedinJobs.values()].filter(j => j.userId === userId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map(liJobOut));
});

// ── Import from a LinkedIn PDF ("More → Save to PDF") or the copied profile page ──
// The model only structures the text (verbatim); the PDF is kept on the version so the
// check page can show it with pdf.js.
async function runLinkedInTextImport(job: LiJob, userId: string, text: string, ai: AiConfig, source: "pdf" | "text", note: string, pdf?: Uint8Array, lang?: LinkedInLang | null) {
  job.step = "llm";
  let data: LinkedInProfile;
  try {
    const raw = await callAi(LI_IMPORT_SYSTEM_PROMPT, `Text des LinkedIn-Profils:\n\n${text.slice(0, 30000)}`, ai);
    const [prof] = await db.select({ linkedinUrl: userProfile.linkedinUrl }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
    data = normalizeImportedProfile(extractJson(raw), { source, text, publicUrl: prof?.linkedinUrl ?? null });
  } catch (err) {
    console.error("linkedin import llm error:", err);
    Object.assign(job, { status: "error", error: `KI-Anfrage fehlgeschlagen oder Antwort nicht lesbar (${(err as Error).message.slice(0, 160)})`, finishedAt: new Date().toISOString() });
    return;
  }
  if (!data.basics.headline && !data.positions.length) {
    Object.assign(job, { status: "error", error: "Im Text wurde kein LinkedIn-Profil erkannt", finishedAt: new Date().toISOString() });
    return;
  }
  job.step = "save";
  const raw = source === "pdf" ? { kind: "pdf", text, pdfBase64: Buffer.from(pdf!).toString("base64") } : { kind: "text", text };
  const saved = await saveLinkedInImport(userId, data, raw, source, note, lang);
  Object.assign(job, { status: "done", versionId: saved.versionId, changed: saved.changed, lang: saved.lang, warnings: liVerbatimWarnings(data, text), finishedAt: new Date().toISOString() });
}

app.post("/api/linkedin/import/pdf", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.parseBody();
  const file = body.file;
  let ai: AiConfig | null = null;
  try { ai = JSON.parse(String(body.ai ?? "null")); } catch { /* invalid */ }
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  if (!(file instanceof File)) return c.json({ error: "Keine Datei" }, 400);
  if (file.size > 20 * 1024 * 1024) return c.json({ error: "Die Datei ist grösser als 20 MB" }, 413);
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = "";
  try {
    const parser = new PDFParse({ data: Buffer.from(bytes) });
    text = (await parser.getText()).text.trim();
    await parser.destroy();
  } catch { return c.json({ error: "Die Datei ist kein lesbares PDF" }, 400); }
  if (!text) return c.json({ error: "Das PDF enthält keinen lesbaren Text" }, 422);
  const job = startLiJob(userId, "import", "pdf", j => runLinkedInTextImport(j, userId, text, ai!, "pdf", `PDF (${file.name})`, bytes, asLiLang(body.lang)));
  return c.json(liJobOut(job), 202);
});

app.post("/api/linkedin/import/text", async (c) => {
  const userId = getUserId(c);
  const { text, ai, lang } = await c.req.json<{ text: string; ai: AiConfig; lang?: string }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  const t = (text ?? "").trim();
  if (t.length < 80) return c.json({ error: "Zu wenig Text – bitte die ganze Profilseite kopieren" }, 400);
  const job = startLiJob(userId, "import", "text", j => runLinkedInTextImport(j, userId, t.slice(0, 60000), ai, "text", "Kopierter Profiltext", undefined, asLiLang(lang)));
  return c.json(liJobOut(job), 202);
});

// Version history (metadata) and the stored PDF of a PDF import.
/** Scores one stored version the way GET /check does (a draft's judgement only while it read the current text). */
function scoreLiVersion(row: typeof linkedinVersions.$inferSelect, state: LinkedInState, availableLangs: string[], uiLang: UiLang) {
  let profile: LinkedInProfile;
  try { profile = linkedInProfileSchema.parse(JSON.parse(row.data)); } catch { return null; }
  let judged = row.checkResult ? JSON.parse(row.checkResult) as LiCheckStored : null;
  if (judged && row.origin === "draft") {
    const updatedAt = (JSON.parse(row.raw ?? "{}") as Partial<LiDraftRaw>).updatedAt ?? "";
    if (!(judged.llm && judged.checkedAt >= updatedAt)) judged = null;
  }
  const result = runLinkedInCheck({
    profile, uiLang, goal: liGoalOf(state), selfReport: state.selfReport ?? null,
    llm: judged?.llm ?? null, cvFacts: judged?.extras.cv ?? null, accepted: state.waivers ?? [],
    profileLang: asLiLang(row.lang), availableLangs,
  });
  return { profile, result, judged: !!judged?.llm };
}

// Version history: every import and draft, scored on read (so goal / self-report changes apply to all).
app.get("/api/linkedin/versions", async (c) => {
  const userId = getUserId(c);
  const uiLang = asUiLang(c.req.query("uiLang"));
  const rows = await db.select().from(linkedinVersions).where(eq(linkedinVersions.userId, userId)).orderBy(desc(linkedinVersions.createdAt)).limit(60);
  const state = await readLinkedInState(userId);
  const availableLangs = [...new Set(rows.filter(r => r.origin === "import").map(r => r.lang).filter((l): l is string => !!l))];
  return c.json(rows.map(r => {
    const s = scoreLiVersion(r, state, availableLangs, uiLang);
    return {
      id: r.id, origin: r.origin, source: r.source, lang: r.lang || null, note: r.note, createdAt: r.createdAt, parentId: r.parentId,
      judged: s?.judged ?? false,
      total: s?.result.total ?? null,
      areas: s ? Object.fromEntries(Object.entries(s.result.areas).map(([k, v]) => [k, { score: v.score, max: v.max }])) : null,
      stats: s ? profileStats(s.profile) : null,
    };
  }));
});

// One version with its profile and score — for the comparison of two versions.
app.get("/api/linkedin/versions/:id", async (c) => {
  const userId = getUserId(c);
  const [row] = await db.select().from(linkedinVersions).where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.id, c.req.param("id")))).limit(1);
  if (!row) return c.json({ error: "Nicht gefunden" }, 404);
  const imports = await db.select({ lang: linkedinVersions.lang }).from(linkedinVersions).where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "import")));
  const s = scoreLiVersion(row, await readLinkedInState(userId), [...new Set(imports.map(r => r.lang).filter((l): l is string => !!l))], asUiLang(c.req.query("uiLang")));
  if (!s) return c.json({ error: "Gespeicherte Profilversion ist beschädigt" }, 500);
  return c.json({ id: row.id, origin: row.origin, source: row.source, lang: row.lang || null, createdAt: row.createdAt, profile: s.profile, result: s.result, judged: s.judged });
});

// Delete an import (e.g. a duplicate). Drafts have their own route; nothing on LinkedIn changes.
app.delete("/api/linkedin/versions/:id", async (c) => {
  const userId = getUserId(c);
  const res = await db.delete(linkedinVersions)
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "import")))
    .returning({ id: linkedinVersions.id });
  if (!res.length) return c.json({ error: "Nicht gefunden" }, 404);
  return c.json({ ok: true });
});

// Correct the detected profile language of an import; body { lang: "de" | "en" | "fr" }.
app.patch("/api/linkedin/versions/:id", async (c) => {
  const userId = getUserId(c);
  const lang = asLiLang((await c.req.json<{ lang?: string }>()).lang);
  if (!lang) return c.json({ error: "Ungültige Sprache" }, 400);
  const res = await db.update(linkedinVersions).set({ lang })
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "import")))
    .returning({ id: linkedinVersions.id });
  if (!res.length) return c.json({ error: "Nicht gefunden" }, 404);
  return c.json({ id: res[0].id, lang });
});

// ── LinkedIn-Check: text generator ("Profil schärfen" / "Profil aufbauen") ──
// 1) POST /positioning → 3 positioning sentences for one profile language; the user confirms one
//    (PATCH /state { positioning: { lang, chosen } }).
// 2) POST /generate → the texts in up to four calls, written into the draft of that language
//    (linkedin_versions origin "draft", generator state in `raw`). Saved after every part.
async function liGenSources(userId: string, lang: LinkedInLang, applicationId?: string | null) {
  const state = await readLinkedInState(userId);
  // Base: the import of this language, else the newest import of another language, else none (built from the CV).
  const own = await latestLinkedInVersion(userId, lang);
  const baseRow = own ?? await latestLinkedInVersion(userId);
  let baseProfile: LinkedInProfile | null = null;
  try { baseProfile = baseRow ? linkedInProfileSchema.parse(JSON.parse(baseRow.data)) : null; } catch { /* broken row */ }
  const [prof] = await db.select({ letterConfig: userProfile.letterConfig, persona: userProfile.persona }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const beginner = prof?.persona === "berufseinsteiger";
  const cvText = await loadLinkedInCvText(userId);
  const docs = await loadDocumentsContext(userId);
  let jobAd: { company: string | null; role: string | null; description: string | null } | null = null;
  if (applicationId) {
    const [a] = await db.select({ company: applications.company, role: applications.role, description: applications.description }).from(applications)
      .where(and(eq(applications.id, applicationId), eq(applications.userId, userId))).limit(1);
    jobAd = a ?? null;
  }
  // Tone: the user's own About and posts, plus their style rules from the Letter-Coach.
  let rules = "";
  try {
    const lc = JSON.parse(prof?.letterConfig ?? "{}") as { styleRules?: string; noGos?: string };
    rules = [lc.styleRules?.trim() && `Stilregeln: ${lc.styleRules.trim()}`, lc.noGos?.trim() && `No-Gos: ${lc.noGos.trim()}`].filter(Boolean).join("\n");
  } catch { /* no config */ }
  const toneSample = [baseProfile?.basics.summary, ...(baseProfile?.activity.posts ?? []).filter(p => p.text).slice(0, 2).map(p => p.text), rules].filter(Boolean).join("\n---\n") || null;
  // Verbatim skill list, certificates and languages from CV + Documents — short, so never cut off.
  const sourceFacts = liSourceFactsText(await loadLiSources(userId, lang, baseProfile, null)) || null;
  const common = {
    profile: baseProfile, profileLang: baseRow?.lang || null, positioning: state.positioning?.[lang]?.chosen ?? null,
    goal: state.goal ?? null, answers: state.answers ?? null, cvText, docs, toneSample, sourceFacts, beginner,
  };
  const hasAnswers = Object.values(state.answers ?? {}).some(v => v?.trim());
  return {
    state, letterConfig: prof?.letterConfig ?? null, cvText, beginner,
    base: { row: baseProfile ? baseRow : null, profile: baseProfile, sameLang: !!own && !!baseProfile },
    input: liGenInput({ ...common, jobAd }),
    // Figures may only come from the candidate's own sources — never from the job ad.
    guardSource: liGenInput({ ...common, jobAd: null }),
    hasSource: !!baseProfile || !!cvText || !!docs || !!sourceFacts || hasAnswers,
  };
}
const NO_GEN_SOURCE = "Keine Quellen: Profil importieren, Lebenslauf hinterlegen oder die Fragen beantworten";

/** Calls the model for one generator step and enforces the profile language: an answer with
 *  texts in another language gets one translation pass. `wrongLang` = still wrong afterwards. */
async function callLiInLang(system: string, input: string, ai: AiConfig, lang: LinkedInLang): Promise<{ json: unknown; wrongLang: boolean }> {
  let json: unknown;
  try {
    json = extractJson(await callAi(system, input, ai));
  } catch (err) {
    if (!(err instanceof ModelJsonError)) throw err;
    console.error("linkedin: unreadable model JSON, asking once more:", err.message);
    json = extractJson(await callAi(system, input, ai));
  }
  if (!wrongLangTexts(json, lang).length) return { json, wrongLang: false };
  try {
    const fixed = extractJson(await callAi(liTranslatePrompt(lang), JSON.stringify(json), ai));
    if (fixed && typeof fixed === "object") return { json: fixed, wrongLang: wrongLangTexts(fixed, lang).length > 0 };
  } catch (err) {
    console.error("linkedin language fix failed:", err);
  }
  return { json, wrongLang: true };
}

/** One pass over headline variants under the target length; on any failure the originals stay. */
async function lengthenHeadlines(variants: LiHeadlineVariant[], sources: string, guardSource: string, ai: AiConfig, lang: LinkedInLang): Promise<LiHeadlineVariant[]> {
  if (!headlineLenWarnings(variants).length) return variants;
  try {
    const { json, wrongLang } = await callLiInLang(liHeadlineFixPrompt(lang), liHeadlineFixInput(variants, sources), ai, lang);
    return wrongLang ? variants : applyHeadlineFix(variants, json, guardSource);
  } catch (err) {
    console.error("linkedin headline fix failed:", err);
    return variants;
  }
}

app.post("/api/linkedin/positioning", async (c) => {
  const userId = getUserId(c);
  const { ai, lang: rawLang, applicationId } = await c.req.json<{ ai: AiConfig; lang?: string; applicationId?: string | null }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  const lang = asLiLang(rawLang);
  if (!lang) return c.json({ error: "Ungültige Sprache" }, 400);
  const job = startLiJob(userId, "positioning", "sources", async job => {
    job.lang = lang;
    const src = await liGenSources(userId, lang, applicationId);
    const finish = (patch: Partial<LiJob>) => Object.assign(job, { ...patch, finishedAt: new Date().toISOString() });
    if (!src.hasSource) return void finish({ status: "error", error: NO_GEN_SOURCE });
    job.step = "llm";
    try {
      const { json } = await callLiInLang(liPositioningPrompt(lang, src.beginner), src.input, ai, lang);
      // An option still in the wrong language is dropped: it would end up in the draft.
      const all = normalizePositioning(json, src.guardSource);
      const options = all.filter(o => !wrongLangTexts({ text: o.text }, lang).length);
      if (!options.length) throw new Error(all.length ? "Die KI hat nicht in der gewählten Profilsprache geantwortet, bitte nochmals versuchen" : "Die KI-Antwort enthielt keine Positionierung");
      const state = await readLinkedInState(userId);   // re-read: the user may have edited meanwhile
      const prev = state.positioning?.[lang];
      await writeLinkedInState(userId, { ...state, positioning: { ...(state.positioning ?? {}), [lang]: { options, chosen: prev?.chosen ?? null, createdAt: new Date().toISOString() } } });
      finish({ status: "done" });
    } catch (err) {
      console.error("linkedin positioning error:", err);
      finish({ status: "error", error: `KI-Anfrage fehlgeschlagen: ${(err as Error).message.slice(0, 160)}` });
    }
  });
  return c.json(liJobOut(job), 202);
});

async function runLinkedInGenerate(job: LiJob, userId: string, lang: LinkedInLang, parts: LiGenPart[], ai: AiConfig, applicationId: string | null) {
  Object.assign(job, { lang, parts, done: [], failed: [] });
  const src = await liGenSources(userId, lang, applicationId);
  if (!src.hasSource) return void Object.assign(job, { status: "error", error: NO_GEN_SOURCE, finishedAt: new Date().toISOString() });
  let [row] = await db.select().from(linkedinVersions)
    .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"), eq(linkedinVersions.lang, lang)))
    .orderBy(desc(linkedinVersions.createdAt)).limit(1);
  let profile: LinkedInProfile;
  let raw: LiDraftRaw;
  if (row) {
    profile = linkedInProfileSchema.parse(JSON.parse(row.data));
    raw = JSON.parse(row.raw ?? "{}") as LiDraftRaw;
  } else {
    profile = initialDraftProfile(src.base.profile, { sameLang: src.base.sameLang, location: src.state.goal?.market ?? null });
    raw = emptyDraftRaw(lang, src.base.row ? { id: src.base.row.id, lang: src.base.row.lang || null } : null);
    [row] = await db.insert(linkedinVersions).values({
      userId, origin: "draft", source: "builder", lang, parentId: src.base.row?.id ?? null,
      data: JSON.stringify(profile), raw: JSON.stringify(raw), note: "Entwurf",
    }).returning();
  }
  job.versionId = row.id;
  raw.positioning = src.state.positioning?.[lang]?.chosen ?? null;
  raw.applicationId = applicationId;
  const humanize = humanizerPrompt(lang, src.letterConfig);
  const prose = (system: string) => (humanize ? `${system}\n\n${humanize}` : system);
  const setWarnings = (part: LiGenPart, ws: string[]) => { raw.warnings = [...raw.warnings.filter(w => !w.startsWith(`${part}|`)), ...ws.map(w => `${part}|${w}`)]; };
  const addNda = (xs: string[]) => { raw.ndaHints = [...new Set([...raw.ndaHints, ...xs])].slice(0, 10); };
  for (const part of parts) {
    job.step = part;
    let wrongLang = false;
    const ask = async (system: string) => { const r = await callLiInLang(system, src.input, ai, lang); wrongLang = r.wrongLang; return r.json; };
    try {
      if (part === "intro") {
        const out = normalizeIntro(await ask(prose(liIntroPrompt(lang, src.beginner))), src.guardSource);
        if (!out.headline && !out.about) throw new Error("Die KI-Antwort enthielt keine Texte");
        const variants = await lengthenHeadlines(out.headlineVariants, src.input, src.guardSource, ai, lang);
        profile = applyDraftParts(profile, { headline: variants[0]?.text ?? profile.basics.headline, summary: out.about ?? profile.basics.summary });
        raw.headlineVariants = variants; addNda(out.ndaHints); setWarnings(part, [...out.warnings, ...headlineLenWarnings(variants)]);
      } else if (part === "positions") {
        const mode = src.base.profile && profile.positions.length ? (src.base.sameLang ? "rewrite" : "translate") : "build";
        const out = normalizePositionsAnswer(await ask(prose(liPositionsPrompt(lang, mode, src.beginner))), src.guardSource, {
          positions: mode === "build" ? [] : profile.positions, education: mode === "build" ? [] : profile.education, translate: mode === "translate",
        });
        // A career starter may have no job yet — education or volunteering is enough then.
        if (!out.positions.length && !(src.beginner && (out.education?.length || out.volunteering?.length))) throw new Error("Die KI-Antwort enthielt keine Positionen");
        profile = applyDraftParts(profile, { positions: out.positions, education: out.education, volunteering: out.volunteering });
        raw.positionSkills = out.positionSkills; addNda(out.ndaHints); setWarnings(part, out.warnings);
      } else if (part === "skills") {
        const out = normalizeSkillsAnswer(await ask(liSkillsPrompt(lang, src.beginner)), src.guardSource);
        if (!out.skills.length) throw new Error("Die KI-Antwort enthielt keine Kenntnisse");
        profile = applyDraftParts(profile, { skills: out.skills });
        raw.skills = out.skills; raw.featured = out.featured;
        const unverified = out.skills.filter(s => !s.verified).length;
        setWarnings(part, unverified ? [`unverifiedSkills:${unverified}`] : []);
      } else {
        const out = normalizeActivityAnswer(await ask(prose(liActivityPrompt(lang, src.beginner))), src.guardSource);
        if (!out.recRequests.length && !out.pillars.length && !out.plan.length) throw new Error("Die KI-Antwort enthielt keine Vorschläge");
        Object.assign(raw, { recRequests: out.recRequests, pillars: out.pillars, groups: out.groups, plan: out.plan });
      }
      raw.warnings = [...raw.warnings.filter(w => w !== `${part}|wrongLang`), ...(wrongLang ? [`${part}|wrongLang`] : [])];
      raw.generated[part] = new Date().toISOString();
      delete raw.errors[part];
      job.done!.push(part);
    } catch (err) {
      console.error(`linkedin generate ${part} error:`, err);
      raw.errors[part] = err instanceof ModelJsonError ? "invalidJson" : (err as Error).message.slice(0, 200);
      job.failed!.push(part);
    }
    raw.updatedAt = new Date().toISOString();
    await db.update(linkedinVersions).set({ data: JSON.stringify(profile), raw: JSON.stringify(raw) }).where(eq(linkedinVersions.id, row.id));
  }
  // Parts not regenerated or failed keep their old text, which may be in another language
  // (an English draft built on a German base): the draft as a whole has to match its language.
  raw.warnings = raw.warnings.filter(w => w !== "draft|wrongLang");
  const payload = draftTranslationPayload(profile, raw);
  if (job.done!.length && wrongLangTexts(payload, lang).length) {
    job.step = "language";
    try {
      const { json, wrongLang } = await callLiInLang(liTranslatePrompt(lang), JSON.stringify(payload), ai, lang);
      const t = applyDraftTranslation({ profile, raw, id: row.id }, json, lang);
      profile = t.profile;
      raw = { ...t.raw, translatedFrom: raw.translatedFrom, errors: raw.errors, warnings: [...t.raw.warnings, ...(wrongLang ? ["draft|wrongLang"] : [])] };
    } catch (err) {
      console.error("linkedin draft language pass failed:", err);
      raw.warnings.push("draft|wrongLang");
    }
    raw.updatedAt = new Date().toISOString();
    await db.update(linkedinVersions).set({ data: JSON.stringify(profile), raw: JSON.stringify(raw) }).where(eq(linkedinVersions.id, row.id));
  }
  Object.assign(job, job.done!.length
    ? { status: "done", finishedAt: new Date().toISOString() }
    : { status: "error", error: `Keine Texte erzeugt: ${Object.values(raw.errors)[0] ?? "unbekannter Fehler"}`, finishedAt: new Date().toISOString() });
}

app.post("/api/linkedin/generate", async (c) => {
  const userId = getUserId(c);
  const { ai, lang: rawLang, parts: rawParts, applicationId } = await c.req.json<{ ai: AiConfig; lang?: string; parts?: string[]; applicationId?: string | null }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  const lang = asLiLang(rawLang);
  if (!lang) return c.json({ error: "Ungültige Sprache" }, 400);
  const parts = (rawParts?.length ? rawParts : [...LI_GEN_PARTS]).filter((p): p is LiGenPart => (LI_GEN_PARTS as readonly string[]).includes(p));
  if (!parts.length) return c.json({ error: "Keine Abschnitte gewählt" }, 400);
  const state = await readLinkedInState(userId);
  if (!state.positioning?.[lang]?.chosen) return c.json({ error: "Bitte zuerst die Positionierung bestätigen" }, 400);
  const job = startLiJob(userId, "generate", parts[0], j => runLinkedInGenerate(j, userId, lang, parts, ai, applicationId ?? null));
  return c.json(liJobOut(job), 202);
});

// Manual edits of a draft (headline, About, position titles/texts, skills) — overwrite in place.
// Any edit makes an earlier judgement of the draft stale (it read the old text).
app.patch("/api/linkedin/drafts/:id", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<{ headline?: string | null; summary?: string | null; positions?: Array<{ id: string; title?: string | null; description?: string | null }>; skills?: string[] }>();
  const [row] = await db.select().from(linkedinVersions)
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"))).limit(1);
  if (!row) return c.json({ error: "Entwurf nicht gefunden" }, 404);
  let profile = linkedInProfileSchema.parse(JSON.parse(row.data));
  const raw = JSON.parse(row.raw ?? "{}") as LiDraftRaw;
  const clip = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n).trim() || null : null);
  if (body.headline !== undefined) profile.basics.headline = clip(body.headline, 220);
  if (body.summary !== undefined) profile.basics.summary = clip(body.summary, 2600);
  for (const e of Array.isArray(body.positions) ? body.positions : []) {
    const p = profile.positions.find(x => x.id === e.id);
    if (!p) continue;
    if (e.title !== undefined) p.title = clip(e.title, 160);
    if (e.description !== undefined) p.description = clip(e.description, 2000);
  }
  if (Array.isArray(body.skills)) {
    const seen = new Set<string>();
    const names = body.skills.map(s => String(s).trim().slice(0, 80)).filter(s => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase())).slice(0, 100);
    // A skill the user typed is their own statement → counts as verified.
    raw.skills = names.map(n => ({ name: n, verified: raw.skills?.find(s => s.name.toLowerCase() === n.toLowerCase())?.verified ?? true }));
    profile = applyDraftParts(profile, { skills: raw.skills });
  }
  raw.updatedAt = new Date().toISOString();
  await db.update(linkedinVersions).set({ data: JSON.stringify(profile), raw: JSON.stringify(raw) }).where(eq(linkedinVersions.id, row.id));
  return c.json({ id: row.id, updatedAt: raw.updatedAt, placeholders: placeholderCount(profile) });
});

app.delete("/api/linkedin/drafts/:id", async (c) => {
  const userId = getUserId(c);
  const res = await db.delete(linkedinVersions)
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft")))
    .returning({ id: linkedinVersions.id });
  if (!res.length) return c.json({ error: "Entwurf nicht gefunden" }, 404);
  return c.json({ deleted: res[0].id });
});

// Prepares the drafts of other profile languages by translating a draft (not a new generation):
// body { ai, langs }. Each target gets its draft replaced, or created, with raw.translatedFrom set.
// The target's positioning is taken over only when none is confirmed there yet.
app.post("/api/linkedin/drafts/:id/translate", async (c) => {
  const userId = getUserId(c);
  const { ai, langs: rawLangs } = await c.req.json<{ ai: AiConfig; langs?: string[] }>();
  if (!ai || ai.provider === "none") return c.json({ error: "Kein KI-Anbieter konfiguriert" }, 400);
  const [srcRow] = await db.select().from(linkedinVersions)
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"))).limit(1);
  if (!srcRow) return c.json({ error: "Entwurf nicht gefunden" }, 404);
  const targets = [...new Set((rawLangs ?? []).map(asLiLang).filter((l): l is LinkedInLang => !!l && l !== srcRow.lang))];
  if (!targets.length) return c.json({ error: "Keine Zielsprache gewählt" }, 400);
  const job = startLiJob(userId, "translate", targets[0], async job => {
    Object.assign(job, { lang: srcRow.lang, parts: targets, done: [], failed: [] });
    const src = { id: srcRow.id, profile: linkedInProfileSchema.parse(JSON.parse(srcRow.data)), raw: JSON.parse(srcRow.raw ?? "{}") as LiDraftRaw };
    const payload = JSON.stringify(draftTranslationPayload(src.profile, src.raw));
    for (const lang of targets) {
      job.step = lang;
      try {
        const { json, wrongLang } = await callLiInLang(liTranslatePrompt(lang), payload, ai, lang);
        const out = applyDraftTranslation(src, json, lang);
        if (wrongLang) out.raw.warnings.push("translate|wrongLang");
        const [existing] = await db.select({ id: linkedinVersions.id }).from(linkedinVersions)
          .where(and(eq(linkedinVersions.userId, userId), eq(linkedinVersions.origin, "draft"), eq(linkedinVersions.lang, lang)))
          .orderBy(desc(linkedinVersions.createdAt)).limit(1);
        if (existing) {
          await db.update(linkedinVersions).set({ data: JSON.stringify(out.profile), raw: JSON.stringify(out.raw) }).where(eq(linkedinVersions.id, existing.id));
        } else {
          await db.insert(linkedinVersions).values({
            userId, origin: "draft", source: "builder", lang, parentId: srcRow.parentId,
            data: JSON.stringify(out.profile), raw: JSON.stringify(out.raw), note: "Entwurf",
          });
        }
        const state = await readLinkedInState(userId);
        if (out.raw.positioning && !state.positioning?.[lang]?.chosen) {
          await writeLinkedInState(userId, { ...state, positioning: { ...(state.positioning ?? {}), [lang]: { options: state.positioning?.[lang]?.options ?? [], chosen: out.raw.positioning, createdAt: state.positioning?.[lang]?.createdAt ?? null } } });
        }
        job.done!.push(lang);
      } catch (err) {
        console.error(`linkedin translate ${lang} error:`, err);
        job.failed!.push(lang);
      }
    }
    Object.assign(job, job.done!.length
      ? { status: "done", finishedAt: new Date().toISOString() }
      : { status: "error", error: "Übersetzung fehlgeschlagen", finishedAt: new Date().toISOString() });
  });
  return c.json(liJobOut(job), 202);
});

app.get("/api/linkedin/versions/:id/pdf", async (c) => {
  const userId = getUserId(c);
  const [row] = await db.select({ raw: linkedinVersions.raw }).from(linkedinVersions)
    .where(and(eq(linkedinVersions.id, c.req.param("id")), eq(linkedinVersions.userId, userId))).limit(1);
  let raw: { kind?: string; pdfBase64?: string } | null = null;
  try { raw = row?.raw ? JSON.parse(row.raw) : null; } catch { /* none */ }
  if (raw?.kind !== "pdf" || !raw.pdfBase64) return c.json({ error: "Kein PDF zu dieser Version" }, 404);
  return new Response(Buffer.from(raw.pdfBase64, "base64"), { headers: { "Content-Type": "application/pdf", "Cache-Control": "no-store" } });
});

// Accept (waive) or un-accept one checkpoint; body { key, accepted }.
app.post("/api/linkedin/check/waivers", async (c) => {
  const userId = getUserId(c);
  const { key, accepted } = await c.req.json<{ key: string; accepted: boolean }>();
  if (!key || key.length > 60) return c.json({ error: "Ungültig" }, 400);
  const state = await readLinkedInState(userId);
  const set = new Set(state.waivers ?? []);
  if (accepted) set.add(key); else set.delete(key);
  await writeLinkedInState(userId, { ...state, waivers: [...set] });
  return c.json({ waivers: [...set] });
});

// LinkedIn ZIP export (Settings → Data privacy → Get a copy of your data), multipart field "file".
// Only the CSVs the check needs are unpacked; nothing leaves the server.
const LINKEDIN_ZIP_MAX = 50 * 1024 * 1024;
app.post("/api/linkedin/import/zip", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) return c.json({ error: "Keine Datei" }, 400);
  if (file.size > LINKEDIN_ZIP_MAX) return c.json({ error: "Die Datei ist grösser als 50 MB" }, 413);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      filter: f => f.name.toLowerCase().endsWith(".csv") && f.originalSize < 20 * 1024 * 1024,
    });
  } catch {
    return c.json({ error: "Die Datei ist kein gültiges ZIP-Archiv" }, 400);
  }
  const { snap, files: used } = snapshotFromZip(files);
  if (!snap.PROFILE?.length) return c.json({ error: "Kein LinkedIn-Export: Profile.csv fehlt im Archiv" }, 400);
  const [prof] = await db.select({ linkedinUrl: userProfile.linkedinUrl }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const data = normalizeSnapshot(snap, { source: "zip", publicUrl: prof?.linkedinUrl ?? null });
  const saved = await saveLinkedInImport(userId, data, rawForStorage(snap), "zip", `ZIP-Export (${file.name})`, asLiLang(body.lang));
  return c.json({ ...saved, files: used.length, stats: profileStats(data) });
});

type DriveFile = { id: string; name: string; mimeType: string; webViewLink: string; capabilities?: { canCopy?: boolean } };

async function listDriveFiles(accessToken: string, folderId: string): Promise<DriveFile[]> {
  const query = encodeURIComponent(
    `'${folderId}' in parents and trashed = false ` +
    `and mimeType != 'application/json'`
  );
  const fields = encodeURIComponent("files(id,name,mimeType,webViewLink,capabilities/canCopy)");
  const res = await fetch(`https://www.googleapis.com/drive/v3/files?q=${query}&fields=${fields}&orderBy=name&pageSize=50`, {
    headers: { "Authorization": `Bearer ${accessToken}` }
  });
  if (!res.ok) return [];
  const data = await res.json() as { files?: DriveFile[] };
  return data.files ?? [];
}

app.post("/api/drive/templates/create", async (c) => {
  const userId = getUserId(c);
  const { type, language } = await c.req.json<{ type: string; language?: "de" | "en" }>();
  const lang: "de" | "en" = language === "en" ? "en" : "de";
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const date = new Date().toLocaleDateString(lang === "en" ? "en-GB" : "de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });

  // Template definitions per content type
  type Section = { text: string; heading?: 'HEADING_1' | 'HEADING_2'; bold?: boolean; italic?: boolean; gray?: boolean };
  const templates: Record<string, { title: string; sections: Section[] }> = {
    "interview-prep": {
      title: `Interview-Vorbereitung Vorlage`,
      sections: [
        { text: "Interview-Vorbereitung — {{FIRMA}}", heading: "HEADING_1" },
        { text: "Rolle: {{ROLLE}}  ·  Datum: {{DATUM}}  ·  Erstellt von: {{NAME}}", gray: true },
        { text: "" },
        { text: "Rollenspezifische Fragen", heading: "HEADING_2" },
        { text: "{{FRAGEN}}" },
        { text: "" },
        { text: "Chris Voss · What / How Fragen", heading: "HEADING_2" },
        { text: "{{VOSS_FRAGEN}}" },
        { text: "" },
        { text: "STAR-Beispiele", heading: "HEADING_2" },
        { text: "{{STAR}}" },
        { text: "" },
        { text: "Meine Rückfragen an das Unternehmen", heading: "HEADING_2" },
        { text: "{{RUECKFRAGEN}}" },
        { text: "" },
        { text: `Erstellt mit ${APP_NAME} · ${date}`, gray: true, italic: true },
      ]
    },
    "cv": {
      title: "Lebenslauf Vorlage",
      sections: [
        { text: "{{NAME}}", heading: "HEADING_1" },
        { text: "{{HEADLINE}}", gray: true },
        { text: "{{EMAIL}}  ·  {{ORT}}", gray: true },
        { text: "" },
        { text: "Für diese Stelle relevante Erfahrungen", heading: "HEADING_2" },
        { text: "Stelle: {{ROLLE}} bei {{FIRMA}}", italic: true, gray: true },
        { text: "{{HIGHLIGHTS}}" },
        { text: "" },
        { text: "Vollständiger Lebenslauf", heading: "HEADING_2" },
        { text: "{{LEBENSLAUF}}" },
      ]
    },
    "cover-letter": {
      title: "Anschreiben Vorlage",
      sections: [
        { text: "{{NAME}}  ·  {{ORT}}  ·  {{DATUM}}", gray: true },
        { text: "" },
        { text: "{{FIRMA}}", bold: true },
        { text: "z.H. Personalabteilung" },
        { text: "" },
        { text: "Bewerbung als {{ROLLE}}", heading: "HEADING_2" },
        { text: "" },
        { text: "{{ANSCHREIBEN}}" },
        { text: "" },
        { text: "Mit freundlichen Grüssen," },
        { text: "{{NAME}}", bold: true },
      ]
    },
    "salary-check": {
      title: "Gehalts-Check Vorlage",
      sections: [
        { text: "Gehaltsanalyse — {{ROLLE}} bei {{FIRMA}}", heading: "HEADING_1" },
        { text: "{{DATUM}}", gray: true },
        { text: "" },
        { text: "Marktübliches Lohnband", heading: "HEADING_2" },
        { text: "{{LOHNBAND}}" },
        { text: "" },
        { text: "Verhandlungsstrategie", heading: "HEADING_2" },
        { text: "{{TAKTIKEN}}" },
        { text: "" },
        { text: "Formulierungsvorschläge", heading: "HEADING_2" },
        { text: "{{FORMULIERUNGEN}}" },
        { text: "" },
        { text: "Voss-Anker", heading: "HEADING_2" },
        { text: "{{VOSS_ANKER}}" },
      ]
    },
    "company-research": {
      title: "Unternehmensrecherche Vorlage",
      sections: [
        { text: "Unternehmensrecherche — {{FIRMA}}", heading: "HEADING_1" },
        { text: "Stelle: {{ROLLE}}  ·  {{DATUM}}", gray: true },
        { text: "" },
        { text: "Unternehmensüberblick", heading: "HEADING_2" },
        { text: "{{UNTERNEHMENSUEBERBLICK}}" },
        { text: "" },
        { text: "Branche & Marktposition", heading: "HEADING_2" },
        { text: "{{BRANCHE}}" },
        { text: "" },
        { text: "Unternehmenskultur", heading: "HEADING_2" },
        { text: "{{KULTUR}}" },
        { text: "" },
        { text: "Wettbewerber", heading: "HEADING_2" },
        { text: "{{WETTBEWERBER}}" },
        { text: "" },
        { text: "Aktuelle Themen", heading: "HEADING_2" },
        { text: "{{AKTUELLE_THEMEN}}" },
      ]
    },
    "ackermann-script": {
      title: "Gehaltsverhandlungs-Script Vorlage",
      sections: [
        { text: "Gehaltsverhandlungs-Script — {{FIRMA}}", heading: "HEADING_1" },
        { text: "Stelle: {{ROLLE}}  ·  {{DATUM}}", gray: true },
        { text: "" },
        { text: "Zielgehalt & Ankergebot", heading: "HEADING_2" },
        { text: "{{ZIELGEHALT_ANKER}}" },
        { text: "" },
        { text: "Verhandlungsschritte", heading: "HEADING_2" },
        { text: "{{SCHRITTE}}" },
        { text: "" },
        { text: "Nicht-monetäre Alternativen", heading: "HEADING_2" },
        { text: "{{NICHTMONETAER}}" },
        { text: "" },
        { text: "Voss-Anker-Formulierungen", heading: "HEADING_2" },
        { text: "{{VOSS_ANKER}}" },
      ]
    },
    "onboarding": {
      title: "Onboarding-Checkliste Vorlage",
      sections: [
        { text: "Onboarding-Plan — {{FIRMA}}", heading: "HEADING_1" },
        { text: "Rolle: {{ROLLE}}  ·  Datum: {{DATUM}}", gray: true },
        { text: "" },
        { text: "Erste 30 Tage", heading: "HEADING_2" },
        { text: "{{ERSTE_30_TAGE}}" },
        { text: "" },
        { text: "Erste 60 Tage", heading: "HEADING_2" },
        { text: "{{ERSTE_60_TAGE}}" },
        { text: "" },
        { text: "Erste 90 Tage", heading: "HEADING_2" },
        { text: "{{ERSTE_90_TAGE}}" },
        { text: "" },
        { text: "Allgemeine Hinweise", heading: "HEADING_2" },
        { text: "{{ALLGEMEIN}}" },
      ]
    }
  };

  const tmpl = templates[type];
  if (!tmpl) return c.json({ error: `Unbekannter Template-Typ: ${type}` }, 400);

  // Language-specific title suffix
  const langSuffix = lang === "en" ? " EN" : " DE";
  const docTitle = tmpl.title + langSuffix;

  // Build batchUpdate requests
  const requests: unknown[] = [];
  let idx = 1;
  for (const sec of tmpl.sections) {
    const text = sec.text ? sec.text + "\n" : "\n";
    requests.push({ insertText: { location: { index: idx }, text } });
    const range = { startIndex: idx, endIndex: idx + text.length - 1 };
    if (sec.heading) {
      requests.push({ updateParagraphStyle: { range, paragraphStyle: { namedStyleType: sec.heading }, fields: "namedStyleType" } });
    }
    const styleFields: string[] = [];
    const textStyle: Record<string, unknown> = {};
    if (sec.bold)   { textStyle.bold = true; styleFields.push("bold"); }
    if (sec.italic) { textStyle.italic = true; styleFields.push("italic"); }
    if (sec.gray)   { textStyle.foregroundColor = { color: { rgbColor: { red: 0.5, green: 0.5, blue: 0.5 } } }; styleFields.push("foregroundColor"); }
    if (styleFields.length > 0) {
      requests.push({ updateTextStyle: { range, textStyle, fields: styleFields.join(",") } });
    }
    idx += text.length;
  }

  try {
    // Create the doc
    const docRes = await fetch("https://docs.googleapis.com/v1/documents", {
      method: "POST",
      headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: docTitle })
    });
    if (!docRes.ok) return c.json({ error: "Google Doc konnte nicht erstellt werden" }, 502);
    const doc = await docRes.json() as { documentId: string };

    // Apply content and styles
    if (requests.length > 0) {
      await fetch(`https://docs.googleapis.com/v1/documents/${doc.documentId}:batchUpdate`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests })
      });
    }

    // Move into "Pal-Templates" subfolder (inside master folder if configured, else Drive root)
    const masterFolderId = env.GOOGLE_MASTER_FOLDER_ID || undefined;
    const palTemplatesFolderId = await findOrCreateDriveFolder(accessToken, "Pal-Templates", masterFolderId);
    await fetch(`https://www.googleapis.com/drive/v3/files/${doc.documentId}?addParents=${palTemplatesFolderId}&removeParents=root&fields=id`, {
      method: "PATCH",
      headers: { "Authorization": `Bearer ${accessToken}` }
    });

    const fileUrl = `https://docs.google.com/document/d/${doc.documentId}/edit`;
    return c.json({ fileId: doc.documentId, fileName: docTitle, fileUrl });
  } catch (err) {
    console.error("template create error:", err);
    return c.json({ error: "Template-Erstellung fehlgeschlagen" }, 502);
  }
});

app.post("/api/drive/templates/import", async (c) => {
  // A file the user picked in the Google Picker becomes a template: copied into the
  // user's own "Pal-Templates" folder, so the copy stays reachable with drive.file
  // (the Picker grant covers the original, a copy belongs to the app).
  // replaceId: re-link one template row of the Templates page to the picked file
  const { fileId, replaceId } = await c.req.json<{ fileId?: string; replaceId?: string }>();
  if (!fileId || !/^[\w-]+$/.test(fileId)) return c.json({ error: "Datei fehlt" }, 400);
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  const auth = { Authorization: `Bearer ${accessToken}` };
  const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=name,mimeType`, { headers: auth });
  if (!metaRes.ok) return c.json({ error: "Datei nicht gefunden oder kein Zugriff" }, 404);
  const meta = await metaRes.json() as { name: string; mimeType: string };
  if (!TEMPLATE_MIME_ALLOWLIST.has(meta.mimeType)) return c.json({ error: "Dieser Dateityp eignet sich nicht als Vorlage" }, 400);
  const folderId = await findOrCreateDriveFolder(accessToken, "Pal-Templates", env.GOOGLE_MASTER_FOLDER_ID || undefined);
  // Already imported (same name in the app's own Pal-Templates)? Reuse it, no duplicate.
  const existing = (await listDriveFiles(accessToken, folderId).catch(() => []))
    .find(f => f.name.trim().toLowerCase() === meta.name.trim().toLowerCase() && f.mimeType === meta.mimeType);
  let copied: { id: string; name: string; mimeType: string; webViewLink?: string };
  if (existing) {
    copied = { id: existing.id, name: existing.name, mimeType: existing.mimeType };
  } else {
    const copyRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/copy?fields=id,name,mimeType,webViewLink`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ name: meta.name, parents: [folderId] }),
    });
    if (!copyRes.ok) return c.json({ error: "Kopieren fehlgeschlagen" }, 502);
    copied = await copyRes.json();
  }
  const oldIds = [fileId, ...(replaceId && /^[\w-]+$/.test(replaceId) ? [replaceId] : [])];
  const relinked = await relinkTemplateByName(getUserId(c), oldIds, meta.name, copied.id);
  return c.json({ ...copied, relinked });
});

// Template config (user_profile.doc_templates) still pointing at a file the app can't
// read — on the desktop: the templates the web version created — is moved to the
// imported copy: every entry with the same name (or the picked original's id) gets
// the copy's id, active ids included. Returns how many entries changed.
async function relinkTemplateByName(userId: string, oldIds: string[], name: string, newId: string): Promise<number> {
  const [prof] = await db.select({ docTemplates: userProfile.docTemplates }).from(userProfile)
    .where(eq(userProfile.userId, userId)).limit(1);
  if (!prof?.docTemplates) return 0;
  let cfg: Record<string, { activeId?: string | null; activeIdDe?: string | null; activeIdEn?: string | null; templates?: { id: string; name: string }[] }>;
  try { cfg = JSON.parse(prof.docTemplates); } catch { return 0; }
  const norm = (s: string) => s.trim().toLowerCase();
  const stale = new Set(oldIds);
  for (const tc of Object.values(cfg)) {
    for (const t of tc?.templates ?? []) if (t.id !== newId && norm(t.name) === norm(name)) stale.add(t.id);
  }
  stale.delete(newId);
  if (!stale.size) return 0;
  let changed = 0;
  for (const tc of Object.values(cfg)) {
    if (!tc) continue;
    for (const t of tc.templates ?? []) if (stale.has(t.id)) { t.id = newId; t.name = name; changed++; }
    for (const k of ["activeId", "activeIdDe", "activeIdEn"] as const) {
      if (tc[k] && stale.has(tc[k]!)) { tc[k] = newId; changed++; }
    }
    // the same file may now be listed twice
    if (tc.templates) tc.templates = tc.templates.filter((t, i, a) => a.findIndex(x => x.id === t.id) === i);
  }
  if (changed) {
    await db.update(userProfile).set({ docTemplates: JSON.stringify(cfg) }).where(eq(userProfile.userId, userId));
  }
  return changed;
}

// Which Drive files the app can still open (check mark on the Templates and Documents
// pages). drive.file (desktop) answers 404 for files the app neither created nor got
// through the Picker.
const driveFileStatusRoute = async (c: Context) => {
  const { ids } = await c.req.json<{ ids?: string[] }>().catch(() => ({ ids: [] as string[] }));
  const list = [...new Set((ids ?? []).filter(id => typeof id === "string" && /^[\w-]{10,200}$/.test(id)))].slice(0, 100);
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ connected: false, status: {} });
  const status: Record<string, "ok" | "missing" | "unknown"> = {};
  await Promise.all(list.map(async id => {
    try {
      const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,trashed`, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (r.status === 404 || r.status === 403) { status[id] = "missing"; return; }
      if (!r.ok) { status[id] = "unknown"; return; }
      status[id] = (await r.json() as { trashed?: boolean }).trashed ? "missing" : "ok";
    } catch { status[id] = "unknown"; }
  }));
  return c.json({ connected: true, status });
};
app.post("/api/drive/templates/status", driveFileStatusRoute);
app.post("/api/drive/files/status", driveFileStatusRoute);

// Folder of a file the user picked (drive.file grants the file, so its `parents` are
// readable). The client opens the next Picker there, so siblings — the other templates
// or certificates in the same folder — can be linked in one go.
app.get("/api/drive/files/:fileId/parent", async (c) => {
  const fileId = c.req.param("fileId");
  if (!/^[\w-]{10,200}$/.test(fileId)) return c.json({ parent: null });
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ parent: null });
  const auth = { headers: { Authorization: `Bearer ${accessToken}` } };
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=parents&supportsAllDrives=true`, auth).catch(() => null);
  const parentId = r?.ok ? ((await r.json()) as { parents?: string[] }).parents?.[0] : undefined;
  if (!parentId) return c.json({ parent: null });
  // The folder's name may be hidden under drive.file — the id is enough for the Picker.
  const f = await fetch(`https://www.googleapis.com/drive/v3/files/${parentId}?fields=name&supportsAllDrives=true`, auth).catch(() => null);
  const name = f?.ok ? ((await f.json()) as { name?: string }).name ?? "" : "";
  return c.json({ parent: { id: parentId, name } });
});

app.get("/api/drive/templates", async (c) => {
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  // Without a configured master folder (always on the desktop) templates live in the
  // user's own "Pal-Templates" folder, which "Neu erstellen" and the import fill.
  const masterFolderId = env.GOOGLE_MASTER_FOLDER_ID
    || await findOrCreateDriveFolder(accessToken, "Pal-Templates").catch(() => "");
  if (!masterFolderId) return c.json([]);

  const allFiles = await listDriveFiles(accessToken, masterFolderId);
  const docFiles = allFiles.filter(f => TEMPLATE_MIME_ALLOWLIST.has(f.mimeType));
  const subfolders = allFiles.filter(f => f.mimeType === "application/vnd.google-apps.folder");

  // If no direct doc files, look one level into subfolders
  if (docFiles.length === 0 && subfolders.length > 0) {
    const nested = await Promise.all(
      subfolders.map(sf => listDriveFiles(accessToken, sf.id))
    );
    const nestedDocs = nested.flat().filter(f => TEMPLATE_MIME_ALLOWLIST.has(f.mimeType));
    return c.json(nestedDocs);
  }

  // Also include docs from subfolders alongside direct docs
  if (subfolders.length > 0) {
    const nested = await Promise.all(
      subfolders.map(sf => listDriveFiles(accessToken, sf.id))
    );
    const nestedDocs = nested.flat().filter(f => TEMPLATE_MIME_ALLOWLIST.has(f.mimeType));
    const combined = [...docFiles, ...nestedDocs];
    // Deduplicate by ID
    return c.json(combined.filter((f, i, arr) => arr.findIndex(x => x.id === f.id) === i));
  }

  return c.json(docFiles);
});

// Copy a template file into an application's Drive folder
app.post("/api/applications/:id/drive/copy-template", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { templateFileId, docRule } = await c.req.json<{ templateFileId: string; docRule?: string }>();
  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Nicht gefunden" }, 404);
  if (!app_.googleFolderId) return c.json({ error: "Bitte zuerst einen Drive-Ordner erstellen" }, 400);

  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  // Get original file name for the rule
  const metaRes = await fetch(`https://www.googleapis.com/drive/v3/files/${templateFileId}?fields=name,mimeType`, {
    headers: { "Authorization": `Bearer ${accessToken}` }
  });
  if (!metaRes.ok) return c.json({ error: "Vorlage nicht gefunden" }, 404);
  const meta = await metaRes.json() as { name: string; mimeType: string };

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const [profile] = await db.select({ name: userProfile.name }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const vars = {
    doc:    meta.name,
    firma:  app_.company ?? "Firma",
    rolle:  app_.role ?? "Stelle",
    name:   profile?.name ?? "",
    datum:  `${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    jahr:   String(now.getFullYear()),
    monat:  pad(now.getMonth() + 1),
  };
  const rule = docRule || "{doc} – {name} – {firma} – {datum}";
  const newName = applyNameRule(rule, vars);

  // Try copy via Drive API
  let copied: { id: string; mimeType: string } | null = null;
  const copyRes = await fetch(`https://www.googleapis.com/drive/v3/files/${templateFileId}/copy`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: newName, parents: [app_.googleFolderId] })
  });

  if (!copyRes.ok) {
    // Fallback for copy-restricted Google Docs: export as docx → upload as new Google Doc
    if (meta.mimeType === "application/vnd.google-apps.document") {
      try {
        const exportRes = await fetch(
          `https://www.googleapis.com/drive/v3/files/${templateFileId}/export?mimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document`,
          { headers: { "Authorization": `Bearer ${accessToken}` } }
        );
        if (exportRes.ok) {
          const docxBuffer = await exportRes.arrayBuffer();
          // Re-upload as Google Doc (Drive will convert .docx → Google Doc preserving most formatting)
          const boundary = "----UploadBoundary";
          const metadata = JSON.stringify({ name: newName, mimeType: "application/vnd.google-apps.document", parents: [app_.googleFolderId] });
          const multipartBody = Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`),
            Buffer.from(docxBuffer),
            Buffer.from(`\r\n--${boundary}--`)
          ]);
          const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
            method: "POST",
            headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
            body: multipartBody
          });
          if (uploadRes.ok) {
            copied = await uploadRes.json() as { id: string; mimeType: string };
          }
        }
      } catch { /* fall through to original error */ }
    }
    if (!copied) {
      const err = await copyRes.json() as { error?: { message?: string } };
      return c.json({ error: `Kopieren fehlgeschlagen: ${err.error?.message ?? copyRes.status}. Tipp: Öffne das Original-Dokument in Google Drive → Mehr Optionen → Berechtigungen → Kopieren erlauben.` }, 502);
    }
  } else {
    copied = await copyRes.json() as { id: string; mimeType: string };
  }
  const isDoc = copied.mimeType === "application/vnd.google-apps.document";
  const fileUrl = isDoc
    ? `https://docs.google.com/document/d/${copied.id}/edit`
    : `https://drive.google.com/file/d/${copied.id}/view`;

  // Detect document type from name
  const nameLower = meta.name.toLowerCase();
  const docType = nameLower.includes("letter") || nameLower.includes("anschreiben") || nameLower.includes("motivat")
    ? "letter"
    : nameLower.includes("cv") || nameLower.includes("lebenslauf") || nameLower.includes("resume")
    ? "cv"
    : "other";

  // Store in applicationDocuments
  const [saved] = await db.insert(applicationDocuments).values({
    applicationId: id,
    type: docType,
    name: newName,
    googleDocId: copied.id,
    googleDocUrl: fileUrl,
    status: "draft"
  }).returning();

  return c.json({ fileId: copied.id, fileUrl, docId: saved.id, name: newName });
});

// ─────────────────────────────────────────────────────────────────
// Export / Import
// ─────────────────────────────────────────────────────────────────
async function buildExportPayload(userId: string) {
  const appIds = (await db.select({ id: applications.id }).from(applications).where(eq(applications.userId, userId))).map(a => a.id);
  const [apps, docs, activities, contacts, profiles, userDocs, cvRows, liRows] = await Promise.all([
    db.select().from(applications).where(eq(applications.userId, userId)).orderBy(applications.createdAt),
    appIds.length > 0
      ? db.select().from(applicationDocuments).where(inArray(applicationDocuments.applicationId, appIds)).orderBy(applicationDocuments.createdAt)
      : Promise.resolve([]),
    appIds.length > 0
      ? db.select().from(applicationActivities).where(inArray(applicationActivities.applicationId, appIds)).orderBy(applicationActivities.createdAt)
      : Promise.resolve([]),
    appIds.length > 0
      ? db.select().from(applicationContacts).where(inArray(applicationContacts.applicationId, appIds)).orderBy(applicationContacts.createdAt)
      : Promise.resolve([]),
    db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1),
    db.select().from(userDocuments).where(eq(userDocuments.userId, userId)).orderBy(userDocuments.createdAt),
    db.select().from(cvVersions).where(eq(cvVersions.userId, userId)).orderBy(cvVersions.createdAt),
    db.select().from(linkedinVersions).where(eq(linkedinVersions.userId, userId)).orderBy(linkedinVersions.createdAt),
  ]);
  return {
    meta: { version: 1, exportedAt: new Date().toISOString(), app: "application-pal" },
    applications: apps,
    applicationDocuments: docs,
    applicationActivities: activities,
    applicationContacts: contacts,
    userProfile: profiles[0] ? publicProfile(profiles[0]) : null,   // API keys never leave the install
    userDocuments: userDocs,
    cvVersions: cvRows,
    linkedinVersions: liRows,
  };
}

// Find or create a named folder inside a parent (or root if no parent)
async function findOrCreateDriveFolder(accessToken: string, name: string, parentId?: string): Promise<string> {
  const parentQuery = parentId ? ` and '${parentId}' in parents` : " and 'root' in parents";
  const q = encodeURIComponent(`name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentQuery}`);
  const listRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`, {
    headers: { "Authorization": `Bearer ${accessToken}` }
  });
  if (listRes.ok) {
    const data = await listRes.json() as { files?: { id: string }[] };
    if (data.files?.[0]?.id) return data.files[0].id;
  }
  // Not found → create
  const body: Record<string, unknown> = { name, mimeType: "application/vnd.google-apps.folder" };
  if (parentId) body.parents = [parentId];
  const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!createRes.ok) throw new Error(`Could not create Drive folder "${name}"`);
  const folder = await createRes.json() as { id: string };
  return folder.id;
}

// Upload a PDF from an existing URL to Google Drive "Application-PDF" folder
app.post("/api/drive/upload-pdf-from-url", async (c) => {
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const { url, fileName, parentFolderId } = await c.req.json<{ url: string; fileName: string; parentFolderId?: string }>();
  if (!url) return c.json({ error: "Keine URL angegeben" }, 400);

  // Fetch the PDF — Google Drive URLs need auth-download via Drive API
  let fileBuffer: ArrayBuffer;
  try {
    // Detect Google Drive file IDs from view/share URLs
    const driveMatch = url.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (driveMatch) {
      // Use Drive API to download with auth token
      const fileId = driveMatch[1];
      const fetchRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
        headers: { "Authorization": `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(60_000)
      });
      if (!fetchRes.ok) return c.json({ error: `Drive Download: HTTP ${fetchRes.status}` }, 502);
      fileBuffer = await fetchRes.arrayBuffer();
    } else {
      // Regular URL — guarded: an internal URL here would copy internal content into the user's Drive
      const r = await fetchPublicBytes(url, { maxBytes: 25 * 1024 * 1024 });
      if (!r.ok) return c.json({ error: `Datei konnte nicht geladen werden: HTTP ${r.status}` }, 502);
      fileBuffer = r.buf.buffer.slice(r.buf.byteOffset, r.buf.byteOffset + r.buf.byteLength) as ArrayBuffer;
    }
  } catch {
    return c.json({ error: "Datei-URL nicht erreichbar" }, 502);
  }

  const parent = parentFolderId || env.GOOGLE_APPLICATIONS_FOLDER_ID || undefined;
  const pdfFolderId = await findOrCreateDriveFolder(accessToken, "Pal-PDFs", parent);
  const safeName = fileName.endsWith(".pdf") ? fileName : `${fileName}.pdf`;

  const boundary = "----PdfUrlUploadBoundary";
  const metadata = JSON.stringify({ name: safeName, mimeType: "application/pdf", parents: [pdfFolderId] });
  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
    Buffer.from(fileBuffer),
    Buffer.from(`\r\n--${boundary}--`)
  ]);

  const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body: multipartBody
  });

  if (!uploadRes.ok) {
    const err = await uploadRes.json() as { error?: { message?: string } };
    return c.json({ error: `Drive Upload: ${err.error?.message ?? uploadRes.status}` }, 502);
  }

  const uploaded = await uploadRes.json() as { id: string; name: string };
  return c.json({ ok: true, fileId: uploaded.id, fileUrl: `https://drive.google.com/file/d/${uploaded.id}/view`, fileName: uploaded.name });
});

// Upload a PDF file to Google Drive "Application-PDF" folder
app.post("/api/drive/upload-pdf", async (c) => {
  const accessToken = await getDriveAccessToken(getUserId(c));
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const formData = await c.req.formData();
  const file = formData.get("file") as File | null;
  const parentFolderId = (formData.get("parentFolderId") as string | null) || env.GOOGLE_APPLICATIONS_FOLDER_ID || undefined;

  if (!file) return c.json({ error: "Keine Datei übermittelt" }, 400);
  if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
    return c.json({ error: "Nur PDF-Dateien werden unterstützt" }, 400);
  }

  try {
    // Find or create "Pal-PDFs" folder
    const pdfFolderId = await findOrCreateDriveFolder(accessToken, "Pal-PDFs", parentFolderId);

    // Multipart upload
    const boundary = "----PdfUploadBoundary";
    const metadata = JSON.stringify({ name: file.name, mimeType: "application/pdf", parents: [pdfFolderId] });
    const fileBuffer = await file.arrayBuffer();
    const multipartBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`),
      Buffer.from(fileBuffer),
      Buffer.from(`\r\n--${boundary}--`)
    ]);

    const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`
      },
      body: multipartBody
    });

    if (!uploadRes.ok) {
      const err = await uploadRes.json() as { error?: { message?: string } };
      return c.json({ error: `Drive Upload: ${err.error?.message ?? uploadRes.status}` }, 502);
    }

    const uploaded = await uploadRes.json() as { id: string; name: string };
    const fileUrl = `https://drive.google.com/file/d/${uploaded.id}/view`;
    return c.json({ ok: true, fileId: uploaded.id, fileUrl, fileName: uploaded.name });
  } catch (err) {
    console.error("PDF upload error:", err);
    return c.json({ error: "PDF-Upload fehlgeschlagen" }, 502);
  }
});

// Copy a user-library document (by userDocumentId) into the application's Drive folder
app.post("/api/applications/:id/drive/copy-doc", async (c) => {
  const userId = getUserId(c);
  const id = c.req.param("id");
  const { userDocumentId, docRule } = await c.req.json<{ userDocumentId: string; docRule?: string }>();

  const [app_] = await db.select().from(applications).where(and(eq(applications.id, id), eq(applications.userId, userId))).limit(1);
  if (!app_) return c.json({ error: "Bewerbung nicht gefunden" }, 404);
  if (!app_.googleFolderId) return c.json({ error: "Kein Drive-Ordner für diese Bewerbung" }, 400);

  const [libDoc] = await db.select().from(userDocuments).where(and(eq(userDocuments.id, userDocumentId), eq(userDocuments.userId, userId))).limit(1);
  if (!libDoc) return c.json({ error: "Dokument nicht gefunden" }, 404);
  if (!libDoc.url) return c.json({ error: "Dokument hat keine URL" }, 400);

  // Only Google Docs can be copied via Drive API
  if (libDoc.fileType !== "gdoc") {
    return c.json({ error: "Nur Google Docs können in Drive kopiert werden" }, 400);
  }

  // Extract Google Doc file ID from URL
  const docIdMatch = libDoc.url.match(/\/d\/([a-zA-Z0-9_-]+)/);
  if (!docIdMatch) return c.json({ error: "Ungültige Google Docs URL" }, 400);
  const fileId = docIdMatch[1];

  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const [profile] = await db.select({ name: userProfile.name }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const vars = {
    doc:    libDoc.name,
    firma:  app_.company ?? "Firma",
    rolle:  app_.role ?? "Stelle",
    name:   profile?.name ?? "",
    datum:  `${String(now.getFullYear()).slice(2)}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    jahr:   String(now.getFullYear()),
    monat:  pad(now.getMonth() + 1),
  };
  const rule = docRule || "{doc} – {name} – {firma} – {datum}";
  const newName = applyNameRule(rule, vars);

  // Try direct copy first
  let newFileId: string | null = null;
  const copyRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/copy`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: newName, parents: [app_.googleFolderId] })
  });

  if (copyRes.ok) {
    const copied = await copyRes.json() as { id: string };
    newFileId = copied.id;
  } else {
    // Fallback: export as docx → upload
    const exportRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}/export?mimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document`,
      { headers: { "Authorization": `Bearer ${accessToken}` } }
    );
    if (exportRes.ok) {
      const docxBuffer = await exportRes.arrayBuffer();
      const boundary = "----DocCopyBoundary";
      const metadata = JSON.stringify({ name: newName, mimeType: "application/vnd.google-apps.document", parents: [app_.googleFolderId] });
      const multipartBody = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`),
        Buffer.from(docxBuffer),
        Buffer.from(`\r\n--${boundary}--`)
      ]);
      const uploadRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
        method: "POST",
        headers: { "Authorization": `Bearer ${accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
        body: multipartBody
      });
      if (uploadRes.ok) {
        const uploaded = await uploadRes.json() as { id: string };
        newFileId = uploaded.id;
      }
    }
  }

  if (!newFileId) {
    // drive.file (desktop): Google answers 404/403 for originals the app neither
    // created nor got through the Picker. Say so, the drawer then offers the Picker.
    if (copyRes.status === 404 || copyRes.status === 403) {
      return c.json({ error: "Kein Zugriff auf das Originaldokument in Google Drive", code: "no_access" }, 403);
    }
    return c.json({ error: "Kopieren fehlgeschlagen. Prüfe Kopierberechtigung im Originaldokument." }, 502);
  }
  const driveUrl = `https://docs.google.com/document/d/${newFileId}/edit`;
  return c.json({ ok: true, fileId: newFileId, driveUrl, name: newName });
});

// --- RAV / ORP proof sheet ----------------------------------------------------
// One target spreadsheet per user (user_profile.rav_sheet_id). The export always
// writes into it: new applications are appended into their month block, known
// ones are updated in place. See backend/src/rav.ts for the mapping.

const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";
const RAV_VALIDATION_SLACK = 15;   // keep this many spare validated rows below the data

const sheetsHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

async function sheetsFetch<T>(token: string, url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: sheetsHeaders(token) });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string } };
    if (err.error?.status === "PERMISSION_DENIED" || res.status === 403) {
      throw new Error("SHEETS_SCOPE_MISSING");
    }
    throw new Error(err.error?.message ?? `Sheets API: HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

/** Accepts a full spreadsheet URL or a bare ID. */
const parseSpreadsheetId = (raw: string): string => {
  const m = /\/d\/([a-zA-Z0-9_-]+)/.exec(raw ?? "");
  return (m ? m[1] : (raw ?? "")).trim();
};

const a1 = (col: number) => String.fromCharCode(65 + col);

/** Data-validation requests covering rows 2..lastRow for one sheet tab. */
function ravValidationRequests(sheetId: number, lang: RavLang, lastRow: number) {
  return RAV_VALIDATION_COLUMNS.map(({ from, to, field }) => ({
    setDataValidation: {
      range: { sheetId, startRowIndex: 1, endRowIndex: lastRow, startColumnIndex: from, endColumnIndex: to },
      rule: {
        condition: {
          type: "ONE_OF_LIST",
          values: Object.values(RAV_SHEET[lang][field]).map(v => ({ userEnteredValue: v }))
        },
        showCustomUi: true,
        strict: true
      }
    }
  }));
}

const cellRow = (values: string[]) => ({
  values: values.map(v => ({ userEnteredValue: { stringValue: v } }))
});

/** Loads the target sheet: id, tab, language and current contents. */
async function loadRavSheet(token: string, spreadsheetId: string) {
  const meta = await sheetsFetch<{
    properties: { title: string };
    sheets: { properties: { sheetId: number; title: string; gridProperties?: { rowCount?: number } } }[];
  }>(token, `${SHEETS_API}/${spreadsheetId}?fields=properties.title,sheets.properties`);
  const tab = meta.sheets[0]?.properties;
  if (!tab) throw new Error("Die Tabelle enthält kein Blatt.");
  const range = encodeURIComponent(`${tab.title}!A1:L`);
  const data = await sheetsFetch<{ values?: string[][] }>(
    token, `${SHEETS_API}/${spreadsheetId}/values/${range}?majorDimension=ROWS`);
  const rows = data.values ?? [];
  return {
    title: meta.properties.title, tab, rows,
    rowCount: tab.gridProperties?.rowCount ?? rows.length,
    lang: detectSheetLang(rows[0] ?? [])
  };
}

type RavSelection = { applicationIds?: string[]; month?: string; from?: string; to?: string; includeArchived?: boolean };

/** Explicit ids (single/bulk export) or a period (monthly run), plus one contact per application. */
async function selectRavRows(userId: string, sel: RavSelection) {
  const ids = sel.applicationIds?.filter(Boolean) ?? [];
  const where: SQL[] = [eq(applications.userId, userId)];
  if (ids.length > 0) where.push(inArray(applications.id, ids));
  if (sel.includeArchived === false) where.push(ne(applications.archived, "true"));
  let rows = await db.select().from(applications).where(and(...where));

  if (ids.length === 0) {
    const month = sel.month ?? new Date().toISOString().slice(0, 7);
    const from = sel.from ? new Date(sel.from) : new Date(`${month}-01T00:00:00`);
    const to = sel.to ? new Date(sel.to) : new Date(from.getFullYear(), from.getMonth() + 1, 1);
    rows = rows.filter(r => {
      const d = new Date(r.appliedAt ?? r.createdAt);
      return d >= from && d < to;
    });
  }

  const contactsByApp = new Map<string, RavContact>();
  if (rows.length > 0) {
    const contactRows = await db.select().from(applicationContacts)
      .where(inArray(applicationContacts.applicationId, rows.map(r => r.id)))
      .orderBy(applicationContacts.createdAt);
    for (const ct of contactRows) if (!contactsByApp.has(ct.applicationId)) contactsByApp.set(ct.applicationId, ct);
  }
  return { rows, contactsByApp };
}

app.get("/api/rav/sheet-info", async (c) => {
  const spreadsheetId = parseSpreadsheetId(c.req.query("spreadsheetId") ?? "");
  if (!spreadsheetId) return c.json({ error: "spreadsheetId required" }, 400);
  const token = await getDriveAccessToken(getUserId(c));
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);
  try {
    const { title, rows, lang } = await loadRavSheet(token, spreadsheetId);
    if (!lang) return c.json({ error: "Kein RAV-Blatt erkannt — die Kopfzeile passt zu keiner Sprache." }, 400);
    const entries = rows.slice(1).filter(r => !isRavPlaceholderRow(r)).length;
    return c.json({ id: spreadsheetId, title, url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`, lang, entries });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "SHEETS_SCOPE_MISSING") return c.json({ error: "Google-Verbindung ohne Tabellen-Zugriff — bitte Google neu verbinden." }, 403);
    return c.json({ error: "Tabelle nicht gefunden oder kein Zugriff" }, 404);
  }
});

/** Creates an empty, fully formatted RAV sheet (header, widths, all four dropdowns). */
async function createRavSheet(
  token: string, lang: RavLang, title: string, parentId: string | null
): Promise<{ spreadsheetId: string; sheetId: number; title: string }> {
  const created = await sheetsFetch<{ spreadsheetId: string; sheets: { properties: { sheetId: number } }[] }>(
    token, SHEETS_API, {
      method: "POST",
      body: JSON.stringify({
        properties: { title },
        sheets: [{ properties: { title: "Sheet1", gridProperties: { frozenRowCount: 1, rowCount: 200, columnCount: 12 } } }]
      })
    });
  const spreadsheetId = created.spreadsheetId;
  const sheetId = created.sheets[0].properties.sheetId;

  await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({
      requests: [
        { updateCells: { rows: [cellRow(RAV_SHEET[lang].headers)], fields: "userEnteredValue", start: { sheetId, rowIndex: 0, columnIndex: 0 } } },
        { repeatCell: {
            range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
            cell: { userEnteredFormat: { textFormat: { bold: true }, verticalAlignment: "MIDDLE", wrapStrategy: "WRAP" } },
            fields: "userEnteredFormat(textFormat,verticalAlignment,wrapStrategy)"
        } },
        ...RAV_COL_WIDTHS_PX.map((px, i) => ({
          updateDimensionProperties: {
            range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
            properties: { pixelSize: px },
            fields: "pixelSize"
          }
        })),
        ...ravValidationRequests(sheetId, lang, 200)
      ]
    })
  });

  if (parentId) {
    await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheetId}?addParents=${parentId}&removeParents=root&fields=id`, {
      method: "PATCH", headers: sheetsHeaders(token)
    }).catch(() => {});   // wrong folder is not worth failing the whole creation over
  }
  return { spreadsheetId, sheetId, title };
}

/** Folder id from a Drive URL or a bare id, falling back to the user's applications folder. */
const ravParentFolder = (raw: string | undefined, fallback: string | null | undefined): string | null => {
  const v = (raw ?? "").trim();
  const m = /\/folders\/([a-zA-Z0-9_-]+)/.exec(v);
  return (m ? m[1] : v) || fallback || null;
};

const defaultRavTitle = (lang: RavLang) =>
  `${lang === "fr" ? "Recherches d\u2019emploi" : lang === "en" ? "Job search log" : "RAV Arbeitsbem\u00fchungen"} ${new Date().getFullYear()}`;

app.post("/api/rav/create-sheet", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<{ lang?: string; title?: string; parentFolderId?: string }>();
  const lang = (RAV_LANGS as string[]).includes(body.lang ?? "") ? body.lang as RavLang : "de";
  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  try {
    const { spreadsheetId, title } = await createRavSheet(
      token, lang,
      (body.title ?? "").trim() || defaultRavTitle(lang),
      ravParentFolder(body.parentFolderId, profile?.driveApplicationsFolderId)
    );
    await db.update(userProfile).set({ ravSheetId: spreadsheetId, updatedAt: new Date() })
      .where(eq(userProfile.userId, userId));
    return c.json({ id: spreadsheetId, title, lang, entries: 0, url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit` });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "SHEETS_SCOPE_MISSING") return c.json({ error: "Google-Verbindung ohne Tabellen-Zugriff — bitte Google neu verbinden." }, 403);
    return c.json({ error: msg }, 502);
  }
});

/** RFC 4180 quoting; Excel needs CRLF and a BOM to read UTF-8 correctly. */
const csvCell = (v: string) => `"${(v ?? "").replace(/"/g, '""')}"`;

// CSV needs no Google at all — no linked file, no dedupe, numbering starts fresh per month.
app.post("/api/export/rav-csv", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<RavSelection & { lang?: string }>()
    .catch(() => ({} as RavSelection & { lang?: string }));
  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const lang = (RAV_LANGS as string[]).includes(body.lang ?? "")
    ? body.lang as RavLang
    : (RAV_LANGS as string[]).includes(profile?.uiLanguage ?? "") ? profile!.uiLanguage as RavLang : "de";

  const { rows, contactsByApp } = await selectRavRows(userId, body);
  if (rows.length === 0) return c.json({ error: "Keine Bewerbungen im gewählten Zeitraum." }, 400);

  const numByMonth = new Map<string, number>();
  const lines = [RAV_SHEET[lang].headers.map(csvCell).join(",")];
  for (const app_ of sortRavApplications(rows as RavApplication[])) {
    const month = ravMonthKey(ravDate(app_ as RavApplication));
    const num = (numByMonth.get(month) ?? 0) + 1;
    numByMonth.set(month, num);
    lines.push(ravRow(app_ as RavApplication, contactsByApp.get(app_.id) ?? null, lang, num).map(csvCell).join(","));
  }

  const date = new Date().toISOString().slice(0, 10);
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="rav-${date}.csv"`);
  return c.body("\uFEFF" + lines.join("\r\n") + "\r\n");
});

app.post("/api/export/rav-sheet", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<{
    applicationIds?: string[]; month?: string; from?: string; to?: string; includeArchived?: boolean;
    target?: "linked" | "new"; lang?: string; title?: string; parentFolderId?: string;
  }>().catch(() => ({} as Record<string, never>));

  const [profile] = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  const toNewSheet = body.target === "new";
  if (!toNewSheet && !profile?.ravSheetId) {
    return c.json({ error: "Kein RAV-Blatt verknüpft — bitte in den Einstellungen eines anlegen oder verlinken." }, 400);
  }

  const token = await getDriveAccessToken(userId);
  if (!token) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const { rows, contactsByApp } = await selectRavRows(userId, body);
  if (rows.length === 0) return c.json({ error: "Keine Bewerbungen im gewählten Zeitraum." }, 400);

  try {
    // "new" produces a standalone file and deliberately leaves the linked target alone.
    let spreadsheetId = profile?.ravSheetId as string;
    if (toNewSheet) {
      const newLang = (RAV_LANGS as string[]).includes(body.lang ?? "")
        ? body.lang as RavLang
        : (RAV_LANGS as string[]).includes(profile?.uiLanguage ?? "") ? profile!.uiLanguage as RavLang : "de";
      const created = await createRavSheet(
        token, newLang,
        (body.title ?? "").trim() || defaultRavTitle(newLang),
        ravParentFolder(body.parentFolderId, profile?.driveApplicationsFolderId)
      );
      spreadsheetId = created.spreadsheetId;
    }

    const { tab, rows: existing, rowCount, lang } = await loadRavSheet(token, spreadsheetId);
    if (!lang) return c.json({ error: "Kein RAV-Blatt erkannt — die Kopfzeile passt zu keiner Sprache." }, 400);

    const plan = planRavWrite(existing, rows as RavApplication[], contactsByApp, lang);

    const writes = [...plan.updates, ...plan.appends];
    if (writes.length > 0) {
      // The original template is only 25 rows tall; writing or validating past the
      // grid is rejected outright, so grow it first.
      const needRows = plan.lastRow + RAV_VALIDATION_SLACK;
      if (needRows > rowCount) {
        await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
          method: "POST",
          body: JSON.stringify({ requests: [{ appendDimension: { sheetId: tab.sheetId, dimension: "ROWS", length: needRows - rowCount } }] })
        });
      }
      await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}/values:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({
          valueInputOption: "RAW",
          data: writes.map(w => ({ range: `${tab.title}!A${w.row}:L${w.row}`, values: [w.values] }))
        })
      });
      // The template only validates down to row 25 - extend it over the new rows.
      await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({ requests: ravValidationRequests(tab.sheetId, lang, plan.lastRow + RAV_VALIDATION_SLACK) })
      });
    }

    return c.json({
      ok: true, spreadsheetId, lang, target: toNewSheet ? "new" : "linked",
      url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      added: plan.added, updated: plan.updated, skipped: plan.skipped
    });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === "SHEETS_SCOPE_MISSING") return c.json({ error: "Google-Verbindung ohne Tabellen-Zugriff — bitte Google neu verbinden." }, 403);
    return c.json({ error: msg }, 502);
  }
});

app.get("/api/export", async (c) => {
  const payload = await buildExportPayload(getUserId(c));
  const date = new Date().toISOString().slice(0, 10);
  c.header("Content-Disposition", `attachment; filename="application-pal-export-${date}.json"`);
  c.header("Content-Type", "application/json");
  return c.body(JSON.stringify(payload, null, 2));
});

// Save export to Google Drive
app.post("/api/export/drive", async (c) => {
  const userId = getUserId(c);
  const accessToken = await getDriveAccessToken(userId);
  if (!accessToken) return c.json({ error: "Google Drive nicht verbunden" }, 400);

  const payload = await buildExportPayload(userId);
  const date     = new Date().toISOString().slice(0, 10);
  const fileName = `application-pal-backup-${date}.json`;
  const content  = JSON.stringify(payload, null, 2);

  // Multipart upload to Drive
  const boundary = "----ExportBoundary";
  const metadata = JSON.stringify({ name: fileName, mimeType: "application/json" });
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    metadata,
    `--${boundary}`,
    "Content-Type: application/json",
    "",
    content,
    `--${boundary}--`
  ].join("\r\n");

  const res = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`
    },
    body
  });

  if (!res.ok) {
    const err = await res.json() as { error?: { message?: string } };
    return c.json({ error: `Drive Upload: ${err.error?.message ?? res.status}` }, 502);
  }
  const file = await res.json() as { id: string; name: string };
  return c.json({ ok: true, fileId: file.id, fileName, fileUrl: `https://drive.google.com/file/d/${file.id}/view` });
});

app.post("/api/import", async (c) => {
  const userId = getUserId(c);
  const body = await c.req.json<{
    mode?: "replace" | "merge";
    data: {
      meta: { app: string; version: number };
      applications?: Record<string, unknown>[];
      applicationDocuments?: Record<string, unknown>[];
      applicationActivities?: Record<string, unknown>[];
      applicationContacts?: Record<string, unknown>[];
      userProfile?: Record<string, unknown> | null;
      userDocuments?: Record<string, unknown>[];
      cvVersions?: Record<string, unknown>[];
      linkedinVersions?: Record<string, unknown>[];
    };
  }>();

  const { mode = "replace", data } = body;

  if (data?.meta?.app !== "application-pal" || data?.meta?.version !== 1) {
    return c.json({ error: "Ungültige Export-Datei" }, 400);
  }

  // API keys are not part of exports; keep the ones stored for this user across a replace.
  const [keptSecrets] = await db.select({ s: userProfile.aiSecrets }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);

  if (mode === "replace") {
    // Delete only this user's data in FK-safe order
    const userAppIds = (await db.select({ id: applications.id }).from(applications).where(eq(applications.userId, userId))).map(a => a.id);
    if (userAppIds.length > 0) {
      await db.delete(applicationActivities).where(inArray(applicationActivities.applicationId, userAppIds));
      await db.delete(applicationContacts).where(inArray(applicationContacts.applicationId, userAppIds));
      await db.delete(applicationDocuments).where(inArray(applicationDocuments.applicationId, userAppIds));
    }
    await db.delete(applications).where(eq(applications.userId, userId));
    await db.delete(userDocuments).where(eq(userDocuments.userId, userId));
    await db.delete(cvVersions).where(eq(cvVersions.userId, userId));
    await db.delete(linkedinVersions).where(eq(linkedinVersions.userId, userId));
    await db.delete(userProfile).where(eq(userProfile.userId, userId));
  }

  // JSON-Exporte enthalten Zeitstempel als ISO-Strings; Drizzle-Timestamp-Spalten
  // (mode "date") erwarten Date-Objekte, sonst "value.toISOString is not a function".
  const revive = <T extends Record<string, unknown>>(table: Table, row: T): T => {
    const out: Record<string, unknown> = { ...row };
    for (const [key, col] of Object.entries(getTableColumns(table))) {
      const v = out[key];
      if (col.columnType === "PgTimestamp" && typeof v === "string") out[key] = new Date(v);
    }
    return out as T;
  };
  for (const [table, rows] of [
    [applications, data.applications], [applicationDocuments, data.applicationDocuments],
    [applicationActivities, data.applicationActivities], [applicationContacts, data.applicationContacts],
    [userDocuments, data.userDocuments], [cvVersions, data.cvVersions], [linkedinVersions, data.linkedinVersions],
  ] as const) {
    rows?.forEach((r, i) => { rows[i] = revive(table, r); });
  }
  if (data.userProfile) data.userProfile = revive(userProfile, data.userProfile);
  if (data.userProfile) delete (data.userProfile as Record<string, unknown>).aiSecrets;

  // The upserts below key on the row id. If an id already belongs to ANOTHER user — the same
  // file imported into a second desktop profile on one machine, or into a second web account —
  // the upsert would move that row over and the original owner would lose it. Such rows (and
  // the children of a re-keyed application) get fresh ids; references follow the mapping.
  // Re-importing into the own account still updates in place.
  const idMap = new Map<string, string>();
  const idsOf = (rows?: Record<string, unknown>[]) => (rows ?? []).map(r => String(r.id ?? "")).filter(Boolean);
  // Derived, not random: importing the same file into the same profile again maps to the same
  // new ids, so a merge updates instead of duplicating.
  const derivedId = (old: string) => {
    const h = crypto.createHash("sha256").update(`${userId}:${old}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  const claim = async (q: Promise<{ id: string }[]>) => { for (const { id } of await q) idMap.set(id, derivedId(id)); };
  const foreign = <T extends typeof applications | typeof userDocuments | typeof cvVersions | typeof linkedinVersions>(t: T, rows?: Record<string, unknown>[]) => {
    const ids = idsOf(rows);
    const tt = t as unknown as typeof applications;   // all four have id + userId
    return ids.length ? db.select({ id: tt.id }).from(tt).where(and(inArray(tt.id, ids), ne(tt.userId, userId))) : Promise.resolve([]);
  };
  await claim(foreign(applications, data.applications));
  await claim(foreign(userDocuments, data.userDocuments));
  await claim(foreign(cvVersions, data.cvVersions));
  await claim(foreign(linkedinVersions, data.linkedinVersions));
  for (const rows of [data.applicationDocuments, data.applicationActivities, data.applicationContacts]) {
    for (const r of rows ?? []) if (idMap.has(String(r.applicationId)) && r.id) idMap.set(String(r.id), derivedId(String(r.id)));
  }
  if (idMap.size) {
    const remap = (rows: Record<string, unknown>[] | undefined, keys: string[]) => rows?.forEach(r => {
      for (const k of keys) if (typeof r[k] === "string" && idMap.has(r[k] as string)) r[k] = idMap.get(r[k] as string);
    });
    remap(data.applications, ["id"]);
    remap(data.applicationDocuments, ["id", "applicationId", "userDocumentId"]);
    remap(data.applicationActivities, ["id", "applicationId"]);
    remap(data.applicationContacts, ["id", "applicationId"]);
    remap(data.userDocuments, ["id"]);
    remap(data.cvVersions, ["id", "parentId", "sourceDocumentId", "applicationId"]);
    remap(data.linkedinVersions, ["id", "parentId"]);
  }

  // Insert all records — add userId, skip duplicates on conflict (for merge mode)
  if (data.applications?.length) {
    for (const row of data.applications) {
      const r = Object.assign({}, row, { userId }) as never;
      await db.insert(applications).values(r).onConflictDoUpdate({ target: applications.id, set: r });
    }
  }
  if (data.applicationDocuments?.length) {
    for (const row of data.applicationDocuments) {
      await db.insert(applicationDocuments).values(row as never).onConflictDoUpdate({
        target: applicationDocuments.id,
        set: row as never,
      });
    }
  }
  if (data.applicationActivities?.length) {
    for (const row of data.applicationActivities) {
      await db.insert(applicationActivities).values(row as never).onConflictDoUpdate({
        target: applicationActivities.id,
        set: row as never,
      });
    }
  }
  if (data.applicationContacts?.length) {
    for (const row of data.applicationContacts) {
      await db.insert(applicationContacts).values(row as never).onConflictDoUpdate({
        target: applicationContacts.id,
        set: row as never,
      });
    }
  }
  if (data.userDocuments?.length) {
    for (const row of data.userDocuments) {
      const r = Object.assign({}, row, { userId }) as never;
      await db.insert(userDocuments).values(r).onConflictDoUpdate({ target: userDocuments.id, set: r });
    }
  }
  if (data.cvVersions?.length) {
    for (const row of data.cvVersions) {
      // createdAt is already a Date (revive above); String(Date) would drop the milliseconds.
      const r = Object.assign({}, row, { userId }) as never;
      await db.insert(cvVersions).values(r).onConflictDoUpdate({ target: cvVersions.id, set: r });
    }
  }
  if (data.linkedinVersions?.length) {
    for (const row of data.linkedinVersions) {
      const r = Object.assign({}, row, { userId }) as never;
      await db.insert(linkedinVersions).values(r).onConflictDoUpdate({ target: linkedinVersions.id, set: r });
    }
  }
  if (data.userProfile) {
    // One profile row per user: key on userId, never take over the exported row id (it may
    // be another profile's row on this machine).
    const { id: _exportedId, ...prof } = data.userProfile;
    // (user_profile.user_id has no unique index → no ON CONFLICT; update-or-insert instead.)
    const rp = Object.assign({}, prof, { userId }) as never;
    const [own] = await db.select({ id: userProfile.id }).from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
    if (own) await db.update(userProfile).set(rp).where(eq(userProfile.id, own.id));
    else await db.insert(userProfile).values(rp);
  }
  if (keptSecrets?.s) {
    await db.update(userProfile).set({ aiSecrets: keptSecrets.s }).where(eq(userProfile.userId, userId));
  }

  return c.json({ ok: true, mode, imported: {
    applications: data.applications?.length ?? 0,
    documents: data.applicationDocuments?.length ?? 0,
    activities: data.applicationActivities?.length ?? 0,
    contacts: data.applicationContacts?.length ?? 0,
    userDocuments: data.userDocuments?.length ?? 0,
    cvVersions: data.cvVersions?.length ?? 0,
    linkedinVersions: data.linkedinVersions?.length ?? 0,
    userProfile: data.userProfile ? 1 : 0,
  }});
});

// Desktop-Spike (M0): ohne nginx liefert der Sidecar das gebaute Frontend selbst aus
// (gleiche Origin wie /api → Cookies funktionieren ohne CORS). Nur aktiv mit STATIC_DIR.
if (env.STATIC_DIR) {
  const staticRoot = path.resolve(env.STATIC_DIR);
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".mjs": "application/javascript",
    ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
    ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff",
    ".wasm": "application/wasm", ".map": "application/json", ".txt": "text/plain",
  };
  app.get("*", async (c, next) => {
    const p = c.req.path;
    if (p.startsWith("/api/") || p === "/health") return next();
    const rel = path.normalize(decodeURIComponent(p)).replace(/^(\.\.[/\\])+/, "");
    let file = path.join(staticRoot, rel);
    if (!file.startsWith(staticRoot)) return c.notFound();
    let body = await readFile(file).catch(() => null);
    if (!body) { file = path.join(staticRoot, "index.html"); body = await readFile(file).catch(() => null); }
    if (!body) return c.notFound();
    const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    return c.body(new Uint8Array(body), 200, { "content-type": type });
  });
}

void ensureKbTree()
  .then(regenerateKbIndex)
  .catch((error) => console.warn("Knowledge base bootstrap failed:", error));

// Desktop sidecar: the Tauri shell holds our stdin open. When the shell exits — or
// crashes — the pipe closes and we shut down cleanly, so PGlite is flushed and no
// orphaned backend keeps the database locked.
if (process.env.DESKTOP_PARENT_PIPE === "1") {
  let stopping = false;
  const stop = async (why: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[desktop] ${why} — shutting down`);
    const force = setTimeout(() => process.exit(0), 5000);
    try { await closeDb(); } catch (e) { console.warn("[desktop] closeDb failed", e); }
    clearTimeout(force);
    process.exit(0);
  };
  process.stdin.on("end", () => void stop("parent pipe closed"));
  process.stdin.on("close", () => void stop("parent pipe closed"));
  process.stdin.resume();
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

serve(
  {
    fetch: app.fetch,
    port: env.PORT,
    // In Docker muss der Server auf allen Interfaces lauschen (Nginx im Compose-Netz).
    hostname: env.HOST
  },
  (info) => {
    console.log(`backend listening on http://localhost:${info.port}`);
  }
);
