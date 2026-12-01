/**
 * index.js — Aqua AI Server
 */

require("dotenv").config();

// ── Startup validation & index self-healing ───────────────────────────────────
const { runStartupChecks } = require("./utils/startup");

const express  = require("express");
const app      = express();

// ── Core imports ──────────────────────────────────────────────────────────────
const mongoose       = require("mongoose");
const bcrypt         = require("bcrypt");
const session        = require("express-session");
const helmet         = require("helmet");
const { rateLimit }  = require("express-rate-limit");
const multer         = require("multer");
const fs             = require("fs");
const path           = require("path");
const axios          = require("axios");
const passport       = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;

// ── Model imports ─────────────────────────────────────────────────────────────
const User   = require("./models/User");
const Tool   = require("./models/Tool");
const Bundle = require("./models/Bundle");

// ── Service imports ───────────────────────────────────────────────────────────
// ai.client is the platform-internal LLM client (tool insights, bundle
// generation/execution, chat titles). It is NOT a user-facing chatbot —
// AQUA (mounted at /api/aqua) is the only AI product.
const ai            = require("./services/ai.client");
const { usageGuard } = require("./middleware/usage/usageGuard");
const { attachCsrfToken, verifyCsrf, enforceSameOrigin, safeEqual } = require("./middleware/csrf");
const { safeNextPath, rememberPostLoginNext, takePostLoginNext } = require("./middleware/redirectTarget");
const { validateNonce, mintNativeCode, redeemNativeCode } = require("./services/auth/nativeOAuth.service");
const { establishSession } = require("./services/auth/establishSession.service");
const { googleStrategyOptions } = require("./services/auth/googleOAuthOptions.service");
const { recordProductEvent, engineEventTap } = require("./services/analytics/productEvents");
const { attachAquaSettings } = require("./services/account/privacySettings.service");
const identityPolicy = require("./services/auth/identityPolicy.service");
const { createAuthHandlers } = require("./services/auth/authRoutes.service");
const mailer = require("./services/auth/mailer.service");
const PendingSignup = require("./models/PendingSignup");

// ── Static data ───────────────────────────────────────────────────────────────
const blogs = require("./blogs");
let dynamicBlogs = [];

// ═════════════════════════════════════════════════════════════════════════════
// AI ENGINE — delegates to ai.core (Groq → OpenRouter → Gemini)
// ═════════════════════════════════════════════════════════════════════════════

async function generateAI(messages, options = {}, useVision = false) {
  return ai.generateAI(messages, options);
}

// ═════════════════════════════════════════════════════════════════════════════
// EXPRESS SETUP
// ═════════════════════════════════════════════════════════════════════════════

app.set("trust proxy", 1);
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// The one public distribution channel for Aqua AI. Every "Download Aqua AI"
// button in views/ reads this, so the listing URL lives in exactly one place.
app.locals.PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.aquiplex.aqua";
// The daily free allowance every page shows — the same constant the wallet
// enforces (utils/credits/freeAllowance.js). Announced once at boot so a
// stale FREE_DAILY_CREDITS override is visible in the deploy log.
{
  const allowance = require("./utils/credits/freeAllowance");
  allowance.announceAllowance();
  app.locals.FREE_DAILY_CREDITS = allowance.FREE_DAILY_CREDITS;
}

// ── Razorpay webhook — MUST be raw body, mount BEFORE express.json() ──────────
const { verifyWebhookSignature, } = require("./services/billing/razorpay.service");
const { handleWebhookEvent } = require("./services/billing/webhook.handler");
const { createLogger: _createLogger } = require("./utils/logger");
const { sessionTag, errorSummary, stackFrames } = require("./utils/logSafety");
const _webhookLog = _createLogger("WEBHOOK");

app.post(
  "/api/billing/webhook",
  require("express").raw({ type: "application/json" }),
  async (req, res) => {
    try {
      const signature = req.headers["x-razorpay-signature"];
      if (!signature) return res.status(400).json({ error: "MISSING_SIGNATURE" });

      const rawBody = req.body;
      const valid = verifyWebhookSignature(rawBody, signature);
      if (!valid) {
        _webhookLog.warn("Webhook signature mismatch");
        return res.status(400).json({ error: "INVALID_SIGNATURE" });
      }

      const payload = JSON.parse(rawBody.toString());
      if (!payload.event) return res.status(400).json({ error: "MISSING_EVENT" });

      // Process BEFORE acknowledging (2026-11-10). This used to answer 200 and
      // then process in the background, so a processing failure (DB blip
      // while crediting) was never retried — Razorpay had its 200 — and a
      // buyer whose browser closed before checkout verification was never
      // credited. A non-2xx makes Razorpay redeliver; the handler reprocesses
      // unhandled deliveries and credits exactly once (Payment.creditedAt), so
      // a retry can never double-credit. Processing is a few indexed writes.
      try {
        await handleWebhookEvent(payload.event, payload);
      } catch (err) {
        _webhookLog.error("Webhook processing error (Razorpay will retry):", err.message);
        return res.status(500).json({ error: "WEBHOOK_PROCESSING_FAILED" });
      }
      return res.status(200).json({ received: true });
    } catch (err) {
      _webhookLog.error("Webhook handler error:", err.message);
      return res.status(500).json({ error: "WEBHOOK_ERROR" });
    }
  }
);

// ── Security headers ──────────────────────────────────────────────────────────
//
// The audit found NO helmet and NO rate limiting on a service that fronts an
// LLM and hands out free daily credits with no email verification. Both are
// added here.
//
// Placed AFTER the Razorpay webhook (which needs its raw body untouched) and
// BEFORE the body parsers, so every route below is covered.
//
// `trust proxy` is already set at line 52 — VERIFIED, not assumed. It matters
// more than it looks: behind Render every request arrives from the proxy, so
// without it a rate limiter keys the whole internet to one bucket and a single
// abuser locks out every user.
//
// CSP IS DELIBERATELY OFF. This app serves EJS views AND a Vite-built SPA with
// content-hashed assets; a policy written without auditing both breaks the site
// silently and in ways that only show up in a browser. It needs its own pass
// with someone watching the console. Everything helmet does that CANNOT break a
// working page — nosniff, frameguard, HSTS, referrer policy, DNS prefetch
// control — is on.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,   // would block the SPA's cross-origin assets
}));

// ── Rate limiting ─────────────────────────────────────────────────────────────
//
// Two limiters, not one. A single global limiter would have to be loose enough
// for a page load that fetches a dozen content-hashed assets, which makes it
// useless for the two things actually worth protecting.
//
// KNOWN LIMITATION, stated rather than discovered later: the default store is
// in-memory, so limits are PER INSTANCE. Scale to two Render instances and the
// effective limit doubles. That is a degradation, not a hole — and it is the
// same instance-count question already open from the Mongo multiple-writers
// alarm. A shared store is the fix when that is resolved.
const { createRateLimitStore } = require("./utils/rateLimitStore");

// Stores go through utils/rateLimitStore.js: in-memory today (same behaviour as
// the default), a shared backend (Redis) plugs in there without touching these.
const authLimiter = rateLimit({
  store: createRateLimitStore({ prefix: "auth" }),
  windowMs: 15 * 60 * 1000,
  limit: 10,                          // per IP per 15 min — brute force + signup abuse
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many attempts. Please try again in a few minutes." },
});

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const engineLimiter = rateLimit({
  store: createRateLimitStore({ prefix: "engine" }),
  windowMs: 60 * 1000,
  limit: 30,                          // per IP per minute — generous for a human, ruinous for a script
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "You're sending requests faster than we can answer. Give it a moment." },
  // Only requests that can spend money count. It used to count EVERY engine
  // call: one page load makes ~6 reads (conversations, welcome, intro state,
  // workspaces…), so ordinary browsing exhausted the 30/min and the next chat
  // message was refused with a 429 (browser e2e, 2026-10-17).
  skip: (req) => READ_METHODS.has(req.method),
});

// Reads are cheap but not free: a separate, generous ceiling still sits in
// front of requireLogin so an unauthenticated flood of GETs is bounded.
const engineReadLimiter = rateLimit({
  store: createRateLimitStore({ prefix: "engine-read" }),
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Give it a moment." },
  skip: (req) => !READ_METHODS.has(req.method),
});

// ── Body parsers & static ─────────────────────────────────────────────────────
// AQUA project uploads (base64 archives) need a 50 MB JSON body. That parser
// used to run here, globally and before any auth, so an anonymous request to
// any route could make the server buffer and parse 50 MB. Now the engine
// prefixes are skipped here and parsed by `aquaJson` AFTER requireLogin (see
// aquaAccess); every other route gets 1 MB.
const AQUA_API_PREFIX = /^\/(api\/aqua|v1)(\/|$)/;
const platformJson = express.json({ limit: "1mb" });
const aquaJson = express.json({ limit: "50mb" });
app.use((req, res, next) => (AQUA_API_PREFIX.test(req.path) ? next() : platformJson(req, res, next)));
app.use(express.urlencoded({ extended: true }));

// P0 (cache) — the service worker file MUST always be revalidated, otherwise
// browsers keep running whatever worker they installed months ago and the
// kill-switch in public/service-worker.js can never reach them. Registered
// BEFORE express.static so this header always wins.
app.get("/service-worker.js", (req, res) => {
  res.set("Cache-Control", "no-cache, no-store, must-revalidate");
  res.set("Service-Worker-Allowed", "/");
  res.sendFile(path.join(__dirname, "public", "service-worker.js"));
});

// Android App Link verification (Bug 1 dependency). Without this, at exactly
// this path, returning HTTP 200 application/json with NO redirect, Android
// silently leaves the OAuth return hop with Chrome and the native handoff
// above never fires — the bug looks unfixed even though the code is correct.
// Registered as an explicit route rather than a static file: express.static's
// default `dotfiles` option ignores anything under a dotfile directory, which
// `.well-known` is, and would 404 this if left to the static middleware below.
//
// Two fingerprints, not one:
//   - The UPLOAD key: supplied by the current Play Console signing/certificate
//     material and retained here because it is also useful for non-Play builds.
//   - The Play App Signing key: the certificate Google re-signs the app with
//     for real installs is NOT the upload key and cannot be derived from
//     anything in this repository — it only exists in Play Console → Test
//     and release → App integrity → App signing key certificate, after the
//     app has been uploaded there at least once. Sourced from an env var so
//     it can be supplied without a code change; omitted (with a startup
//     warning) rather than faked if not yet set.
const AQUA_ANDROID_PACKAGE = "com.aquiplex.aqua";
const AQUA_ANDROID_UPLOAD_KEY_SHA256 =
  "15:F7:A9:A8:72:79:D4:39:1F:DE:E5:5A:7E:02:B0:D2:9D:56:57:CB:AC:17:F0:CA:0F:ED:61:F4:B1:40:1C:2B";
const SHA256_FINGERPRINT_RE = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;
function readPlaySigningFingerprints(raw) {
  if (typeof raw !== "string") return [];
  return [...new Set(
    raw
      .split(/[\s,;]+/)
      .map((value) => value.trim().toUpperCase())
      .filter((value) => SHA256_FINGERPRINT_RE.test(value))
  )];
}
const configuredPlaySigningFingerprints = readPlaySigningFingerprints(process.env.PLAY_APP_SIGNING_SHA256);
if (configuredPlaySigningFingerprints.length === 0) {
  console.warn("⚠️  PLAY_APP_SIGNING_SHA256 is not set to a valid SHA-256 certificate fingerprint — /.well-known/assetlinks.json will carry only the upload-key fingerprint until the Play App Signing certificate is configured.");
}
app.get("/.well-known/assetlinks.json", (req, res) => {
  const fingerprints = [...new Set([
    ...configuredPlaySigningFingerprints,
    AQUA_ANDROID_UPLOAD_KEY_SHA256,
  ])];

  res.type("application/json");
  res.set("Cache-Control", "public, max-age=3600");
  return res.status(200).json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: AQUA_ANDROID_PACKAGE,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]);
});

// P0 (cache) — platform assets are NOT content-hashed, so they may never be
// served blind from browser cache across deploys. `no-cache` still allows
// conditional requests: unchanged files answer 304 via ETag (cheap), changed
// files arrive fresh. This is what makes deploys seamless on the EJS pages.
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
    if (/\.(png|jpe?g|gif|webp|svg|ico|woff2?)$/i.test(filePath)) {
      // Images/fonts change rarely and renames are natural — short TTL is safe.
      res.set("Cache-Control", "public, max-age=3600, must-revalidate");
    } else {
      // HTML/CSS/JS: always revalidate (ETag makes unchanged = one 304).
      res.set("Cache-Control", "no-cache, must-revalidate");
    }
  },
}));

// ── Session ───────────────────────────────────────────────────────────────────
// SESSION LIFETIME (Bug 2 fix): 30-day ROLLING window, not a fixed 7-day expiry.
// `rolling: true` makes express-session re-issue Set-Cookie with a fresh
// 30-day Max-Age on every response, and (with resave:false) calls
// store.touch() on the Mongo-backed session record to extend it the same way
// — so a user who opens the app at least once every 30 days never sees an
// unexpected logout purely from elapsed time. A user who genuinely walks away
// for 30+ days does re-authenticate; that is the deliberate ceiling, not an
// oversight — "signed in forever" is not a real security posture, and a
// bounded ceiling is what lets a stale/abandoned session eventually die on
// its own. `ttl` below is set to the SAME 30 days so the Mongo TTL index and
// the cookie never disagree about how long a session should live.
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const isProduction = process.env.NODE_ENV === "production";

// Persistent, shared session store. PRODUCTION MUST NOT SILENTLY FALL BACK TO
// AN IN-PROCESS MEMORYSTORE: that store is per-instance (breaks the moment
// there is more than one server process) and resets on every restart/deploy
// (a user who was signed in five minutes ago is logged out for free). Both
// failure modes look, from the user's side, exactly like Bug 2. So: fail
// fast and loud in production if the persistent store cannot be built: the
// in-memory fallback chain below only ever runs outside production.
let sessionStore;
try {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is not set");
  }
  const { MongoStore } = require("connect-mongo");
  sessionStore = MongoStore.create({
    mongoUrl:   process.env.MONGO_URI,
    ttl:        SESSION_MAX_AGE_MS / 1000, // seconds; kept equal to cookie maxAge
    touchAfter: 24 * 3600,                 // lazy touch: at most one extra write/session/day
  });
  sessionStore.on("error", (err) => {
    // A store that starts fine and later drops its connection does not throw
    // here — express-session surfaces that per-request instead. Logged loudly
    // either way so a degraded store is visible in production logs rather
    // than only showing up as a wave of confused "logged out" reports.
    console.error("[session-store] MongoDB session store error:", err.message);
  });
  console.log(`✅ Session store: MongoDB (connect-mongo), rolling ${Math.round(SESSION_MAX_AGE_MS / 86400000)}-day TTL`);
} catch (err) {
  if (isProduction) {
    console.error(`[FATAL] Persistent session store could not be initialized in production (${err.message}). Refusing to start on an in-process store — sessions would not survive a restart or be shared across instances. Set MONGO_URI and ensure connect-mongo is installed.`);
    process.exit(1);
  }
  console.warn(`⚠️  Persistent session store unavailable in development (${err.message}) — falling back to an in-process store. This path never runs in production (NODE_ENV=production fails fast instead).`);
  try {
    const MemoryStoreFactory = require("memorystore");
    const MemoryStore = MemoryStoreFactory(require("express-session"));
    sessionStore = new MemoryStore({ checkPeriod: 86400000 }); // prune expired every 24h
    console.log("✅ Session store: memorystore (dev only, in-process, resets on restart)");
  } catch (_2) {
    sessionStore = undefined;
    console.warn("⚠️  No persistent session store — using bare MemoryStore (dev only). Run: npm install connect-mongo");
  }
}

app.use(
  session({
    secret:            (() => {
      const s = process.env.SESSION_SECRET;
      if (!s) {
        // SECURITY (Phase 1): a predictable fallback secret lets anyone forge
        // session cookies. Refuse to boot insecure in production; keep the
        // dev-only fallback for local work.
        if (process.env.NODE_ENV === 'production') {
          console.error('[FATAL] SESSION_SECRET is not set in production. Refusing to start with a predictable session secret — set SESSION_SECRET and redeploy.');
          process.exit(1);
        }
        console.warn('[WARN] SESSION_SECRET not set — using an insecure dev-only fallback. Never run this in production.');
      }
      return s || 'aqua-secret-fallback-dev-only';
    })(),
    resave:            false,
    saveUninitialized: false,
    rolling:           true, // re-issue Set-Cookie (and touch the store) on every response — see SESSION_MAX_AGE_MS note above
    name:              "aidex_session",
    store:             sessionStore,
    cookie: {
      maxAge:   SESSION_MAX_AGE_MS,
      httpOnly: true,
      secure:   process.env.NODE_ENV === "production",
      // SECURITY (E1/PR-6): explicit rather than relying on the browser
      // default. "lax" and not "strict" on purpose — "strict" withholds the
      // cookie on top-level navigations arriving from another site, which
      // breaks the Google OAuth callback: the user returns from
      // accounts.google.com and lands logged out. "lax" still blocks the
      // cross-site POST that CSRF depends on, which is the attack. It is
      // also sufficient for /auth/native/complete (Bug 1 fix, below), which
      // is reached by a top-level GET navigation from the WebView, not a
      // cross-site POST.
      sameSite: "lax",
    },
  })
);

// ── Passport ──────────────────────────────────────────────────────────────────
app.use(passport.initialize());
app.use(passport.session());
// A session created before its account's last security change (account
// claimed, Google linked, password removed) is ended here — see
// services/auth/identityPolicy.service.js enforceAuthVersion.
const authVersionGuard = identityPolicy.enforceAuthVersion({ User });
app.use(authVersionGuard);

// ── CSRF + same-origin (E1/PR-6) ─────────────────────────────────────────────
// Mounted after the session (both read it) and before every route, so a new
// route is protected by default rather than by remembering to opt in.
// Two mechanisms, one per surface: a synchroniser token for the server-rendered
// EJS forms, Origin enforcement for the JSON APIs the SPA and page scripts
// call. See middleware/csrf.js for why the API surface is not token-based.
app.use(attachCsrfToken);
app.use(enforceSameOrigin());
app.use(verifyCsrf());

// Configure Google OAuth strategy
passport.use(
  new GoogleStrategy(
    // state + PKCE: a callback is accepted only on the session that started it.
    googleStrategyOptions("signin", process.env.GOOGLE_CALLBACK_URL || "/auth/google/callback"),
    async (accessToken, refreshToken, profile, done) => {
      try {
        // SECURITY (2026-10-19): an account is found by its Google identity,
        // never by email alone, and only a Google-VERIFIED address counts. A
        // password account with the same email is NOT entered automatically —
        // the person chooses on /auth/link. See identityPolicy.service.js.
        const decision = await identityPolicy.resolveGoogleLogin({ User }, profile);
        if (decision.kind === "created") {
          // FIRST RUN. `$locals` is mongoose's per-document scratch space — never
          // persisted, so this marks the request without touching the schema.
          // The callback reads it to send a brand-new account into the product
          // instead of the workspace dashboard. See the redirect note below.
          decision.user.$locals.justCreated = true;
          return done(null, decision.user);
        }
        if (decision.kind === "login") return done(null, decision.user);
        return done(null, false, decision);   // link-required | rejected
      } catch (err) {
        return done(err, null);
      }
    }
  )
);

// ── Google linking strategy (signed-in owner links Google) ───────────────────
// session: false, like google-reauth: it proves possession of a Google
// identity and never signs anyone in. The route binds it to req.session's
// account through identityPolicy.linkGoogleToAccount.
passport.use(
  "google-link",
  new GoogleStrategy(
    googleStrategyOptions("link", process.env.GOOGLE_LINK_CALLBACK_URL || "/auth/google/link/callback"),
    (accessToken, refreshToken, profile, done) => done(null, identityPolicy.googleIdentity(profile))
  )
);

// ── Google reauthentication strategy (account deletion) ──────────────────────
// Deleting an account requires proving ownership right now. Password accounts
// confirm with their password; Google accounts have no password to confirm
// (they carry the "google-oauth" sentinel), so they complete a FRESH OAuth
// round trip instead.
//
// This is a SEPARATE strategy instance on its own callback URL, used with
// { session: false }, so it can never sign anyone in or overwrite the live
// session's identity — its only effect is stamping session.accountDeleteReauth
// (see /auth/google/reauth below). The sign-in strategy above is untouched.
passport.use(
  "google-reauth",
  new GoogleStrategy(
    googleStrategyOptions("reauth", process.env.GOOGLE_REAUTH_CALLBACK_URL || "/auth/google/reauth/callback"),
    async (accessToken, refreshToken, profile, done) => {
      // Never looked up or created in the database — this proves possession of
      // a Google account, nothing more. The route checks it matches the
      // signed-in user. Only a Google-VERIFIED address proves anything.
      const identity = identityPolicy.googleIdentity(profile);
      if (!identity.ok) return done(null, false);
      return done(null, { email: identity.email, googleId: identity.googleId });
    }
  )
);

passport.serializeUser((user, done) => done(null, user._id));
passport.deserializeUser(async (id, done) => {
  try {
    const user = await User.findById(id);
    done(null, user);
  } catch (err) {
    done(err, null);
  }
});

// NOTE: Razorpay webhook is handled inside billing.routes.js (mounted above,
// before express.json()). No duplicate handler needed here.

// ── Global user locals ────────────────────────────────────────────────────────
// FIX: guard req.session before accessing .user — prevents crash when session
// middleware is not yet initialized or request arrives before session is set.
app.use((req, res, next) => {
  res.locals.user = (req.session && req.session.user) || null;
  next();
});

// ── Auth middleware ───────────────────────────────────────────────────────────
function requireLogin(req, res, next) {
  const isLoggedIn = (req.session && req.session.userId) || (req.user && req.user._id);
  if (!isLoggedIn) {
    // req.path is router-relative inside mounted routers — use originalUrl so
    // /api/aqua/* correctly gets a JSON 401 instead of an HTML redirect.
    if (req.originalUrl.startsWith("/api/") || req.originalUrl.startsWith("/v1") || req.xhr) return res.status(401).json({ error: "Login required" });
    return res.redirect("/login");
  }
  if (req.session && !req.session.userId && req.user) req.session.userId = req.user._id;
  next();
}

function redirectIfLoggedIn(req, res, next) {
  if (req.session && req.session.userId) return res.redirect("/home");
  next();
}

// ── Upload ────────────────────────────────────────────────────────────────────
const uploadDir = path.join(__dirname, "public/uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename:    (req, file, cb) => cb(null, Date.now() + "-" + file.originalname),
});

const ALLOWED_EXTENSIONS = new Set([
  ".pdf",".docx",".txt",
  ".csv",".tsv",".json",".jsonl",
  ".png",".jpg",".jpeg",".gif",".webp",
  ".js",".ts",".py",".java",".cpp",".c",".cs",".go",".rs",".rb",".php",".swift",".sh",".sql",
  ".html",".css",".xml",".yaml",".yml",".md",".jsx",".tsx",".vue",
]);

const upload = multer({
  storage,
  limits:     { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTENSIONS.has(ext)) cb(null, true);
    else cb(new Error(`File type ${ext} is not supported`), false);
  },
});

// ── Database ──────────────────────────────────────────────────────────────────
async function connectDB() {
  try {
    console.log("⏳ Connecting to MongoDB...");
    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS:          45000,
    });
    console.log("✅ MongoDB connected");
  } catch (err) {
  console.error("❌ MongoDB connection failed:");
  console.error(err);
  process.exit(1);
}
}

// ── Trending tools ────────────────────────────────────────────────────────────
async function getTrendingTools(limit = 10) {
  const last24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const tools   = await Tool.find({ status: { $in: ["approved", null, undefined] } }).lean();
  return tools
    .map((tool) => {
      const score = (tool.clickHistory || []).filter((c) => new Date(c.date) > last24h).length;
      return { ...tool, trendingScore: score };
    })
    .sort((a, b) => b.trendingScore - a.trendingScore)
    .slice(0, limit);
}

// ── isTrending helper ─────────────────────────────────────────────────────────
function isTrending(tool, thresholdClicks = 1) {
  const last24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const score = (tool.clickHistory || []).filter((c) => new Date(c.date) > last24h).length;
  return score >= thresholdClicks;
}

// ── Import tools from JSON ────────────────────────────────────────────────────
let jsonTools = [];
try {
  jsonTools = JSON.parse(fs.readFileSync("./data/tools.json", "utf8"));
} catch (err) {}

async function importTools() {
  if (jsonTools.length === 0) return;
  for (const tool of jsonTools) {
    await Tool.updateOne({ name: tool.name }, { $set: tool }, { upsert: true });
  }
  console.log("✅ Tools synced");
}

// ═════════════════════════════════════════════════════════════════════════════
// ROUTES — mounted sub-routers
// ═════════════════════════════════════════════════════════════════════════════

// ── Sub-routers ───────────────────────────────────────────────────────────────
const billingRoutes = require("./routes/billing/billing.routes");

// Billing REST routes (create-order, verify-payment, wallet, history)
// Webhook is handled above before express.json()
app.use("/api/billing", billingRoutes);

// Account self-service (Google Play User Data policy): account details +
// permanent deletion. Auth is enforced inside the router, matching billing.
const accountRoutes = require("./routes/account/account.routes");
app.use("/api/account", accountRoutes);

// ═════════════════════════════════════════════════════════════════════════════
// AQUA — THE ONLY AI (engine API + app shell)
// ═════════════════════════════════════════════════════════════════════════════
//
// Engine:   /api/aqua/*  — chat, streaming, memory, conversations, project
//                          intelligence, universal upload. ESM module loaded
//                          dynamically (aqua/ is its own package).
// App:      /aqua        — built React SPA (aqua-frontend/dist), auth-gated.
//
// Identity bridge: requireLogin guarantees a session; req.aquaUserId carries
// the platform userId into the engine so conversations/memory are per-user.

const aquaEngine = express.Router();

// Until the engine import below finishes (it restores every store from the
// Mongo mirror first), answer 503 + Retry-After instead of metering a request
// that then falls through to the HTML 404 (utils/engineGate.js).
const engineGate = require("./utils/engineGate").createEngineGate();
aquaEngine.use(engineGate.middleware);

// Activation/retention events (no content — see services/analytics/productEvents.js).
aquaEngine.use(engineEventTap());

// Credit metering on generation endpoints (same wallet as the rest of the platform)
aquaEngine.use((req, res, next) => {
  // E11: /v1 is a compatibility alias over the same route tree. Normalize
  // the mounted prefix before applying usage policy so both API surfaces are
  // charged identically.
  const routePath = req.path.replace(/^\/v1(?=\/|$)/, '') || '/';

  if (req.method === "POST" && (routePath === "/chat" || routePath === "/chat/stream")) {
    return usageGuard("chat_message")(req, res, next);
  }
  if (req.method === "POST" && routePath.startsWith("/upload")) {
    return usageGuard("chat_with_file")(req, res, next);
  }
  // Artifact Engine P5 — edit/regenerate re-run generation on an existing
  // artifact; metered at the chat_with_file tier (chat-triggered artifact
  // CREATION already rides the chat_message guard above).
  if (req.method === "POST" && /^\/artifacts\/[^/]+\/(edit|regenerate)$/.test(routePath)) {
    return usageGuard("chat_with_file")(req, res, next);
  }
  // 2026-11-10 — two LLM routes that were reachable without any charge:
  //   POST /project/workspace/:id/edit — the project editor's "propose an
  //     edit" (one model call, more with repair:true). The SAME operation
  //     asked for in chat already costs a chat message; the direct route was
  //     free, so a script could loop it.
  //   POST /intelligence/orchestrate — the task-graph runtime chat uses for
  //     agent turns, exposed directly. Several model calls per request.
  // Both are metered as one chat message, the price their chat equivalents
  // already carry — no new price is introduced. Failures are refunded by the
  // usageGuard net (status ≥ 400).
  if (req.method === "POST"
      && (/^\/project\/workspace\/[^/]+\/edit$/.test(routePath) || routePath === "/intelligence/orchestrate")) {
    return usageGuard("chat_message")(req, res, next);
  }
  next();
});

const aquaAccess = [
  engineLimiter,          // before requireLogin: an unauthenticated flood still costs us sockets
  engineReadLimiter,      // reads: separate, generous ceiling (engineLimiter skips them)
  requireLogin,
  aquaJson,               // the 50 MB upload parser — only for signed-in callers
  (req, res, next) => {
    req.aquaUserId = String(req.session.userId);
    next();
  },
  // Per-user privacy the engine applies on every turn (rememberSensitive).
  attachAquaSettings(req => req.aquaUserId),
  aquaEngine,
];

// E11: keep the platform-native /api/aqua surface and expose the same engine
// at the blueprint's canonical /v1 path. There is still exactly one route
// implementation and one usage-metering layer.
// E12 — Prometheus machine scrape. Every /api/aqua route needs a browser
// session, which a scraper does not have. This one route takes a bearer token
// instead, and answers 404 unless AQUA_METRICS_TOKEN is set (≥ 32 chars). It
// serves the same exposition as /api/aqua/provider-health/metrics.
app.get("/metrics", (req, res, next) => {
  import("./aqua/src/routes/metricsScrape.js")
    .then((m) => m.metricsScrape()(req, res))
    .catch(next);
});

app.use("/api/aqua", ...aquaAccess);
app.use("/v1", ...aquaAccess);

let aquaMounted = false;
import("./aqua/router.js")
  .then((m) => {
    // E11 — mount the SAME router instance at /v1 first. The legacy router has
    // a terminal 404 handler, so ordering makes the alias a real compatibility
    // layer rather than a second route tree.
    aquaEngine.use("/v1", m.default);
    aquaEngine.use(m.default);
    aquaMounted = true;
    engineGate.markMounted();
    console.log("✅ AQUA engine mounted at /api/aqua + /v1 (single route tree)");
    const mem = process.memoryUsage();
    console.log(`[MEM] engine mounted — heap ${(mem.heapUsed / 1048576).toFixed(0)} MB, rss ${(mem.rss / 1048576).toFixed(0)} MB`);
  })
  .catch((err) => {
    engineGate.markFailed();
    console.error("❌ AQUA engine failed to mount:", err);
    aquaEngine.use((req, res) =>
      res.status(503).json({ success: false, error: "AQUA engine unavailable" }));
  });

// AQUA app shell (built SPA)
const AQUA_APP_DIR = path.join(__dirname, "aqua-frontend", "dist");

// P0 (cache) — build identity. The Vite build stamps a build id into
// dist/index.html (<meta name="aqua-build">); the SPA polls this endpoint and
// hard-reloads itself the moment a deploy changes it. Re-read lazily with a
// short memo so a hot dist swap (no server restart) is still detected.
let _buildMemo = { id: null, readAt: 0 };
function currentAquaBuildId() {
  const now = Date.now();
  if (_buildMemo.id && now - _buildMemo.readAt < 5000) return _buildMemo.id;
  try {
    const html = fs.readFileSync(path.join(AQUA_APP_DIR, "index.html"), "utf8");
    const m = html.match(/name="aqua-build"\s+content="([^"]+)"/);
    _buildMemo = { id: m ? m[1] : "unstamped", readAt: now };
  } catch {
    _buildMemo = { id: "unbuilt", readAt: now };
  }
  return _buildMemo.id;
}
app.get("/aqua/build.json", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ buildId: currentAquaBuildId() });
});

// P0 (cache) — the two-tier policy that makes deploys seamless:
//   • /aqua/assets/*  (content-hashed by Vite) → cache FOREVER, immutable.
//   • everything else (index.html, manifest)   → always revalidate.
// Old HTML can therefore never pin new chunks, and new HTML always loads.
//
// PWA (2026-07) — deliberately NOT behind requireLogin. PWABuilder (and any
// browser evaluating installability) fetches manifest.webmanifest, sw.js,
// icons, and index.html itself anonymously; a login-gated 302 here means
// none of that is ever seen and the app can never be recognized as
// installable. The actual product surface is unaffected: index.html/JS is
// just the empty app shell, all real data comes from /api/aqua/* which
// keeps requireLogin exactly as before. Unauthenticated visitors now get
// redirected to /login by the client (see apiClient's 401 interceptor in
// aqua-frontend/src/api/client.ts) on first API call instead of by the
// server before the shell loads — same end result, one shell-paint later.
app.use("/aqua", express.static(AQUA_APP_DIR, {
  index: false,
  redirect: false,
  setHeaders(res, filePath) {
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.set("Cache-Control", "public, max-age=31536000, immutable");
    } else {
      res.set("Cache-Control", "no-cache, must-revalidate");
    }
  },
}));
app.get(/^\/aqua(\/.*)?$/, (req, res) => {
  const indexHtml = path.join(AQUA_APP_DIR, "index.html");
  if (!fs.existsSync(indexHtml)) {
    return res
      .status(503)
      .send("AQUA app not built yet. Run: cd aqua-frontend && npm install && npm run build");
  }
  // Never let a browser or proxy serve yesterday's shell after a deploy.
  res.set("Cache-Control", "no-cache, must-revalidate");
  res.sendFile(indexHtml);
});

// ── Legacy AI surface → permanent redirects into AQUA ────────────────────────
app.get(["/chatbot", "/aqua-ai", "/aqua-project-engine", "/workspace", "/workspace/*splat"],
  (req, res) => res.redirect(301, "/aqua"));

// ═════════════════════════════════════════════════════════════════════════════
// INLINE ROUTES
// ═════════════════════════════════════════════════════════════════════════════

app.get("/health", (req, res) => res.status(200).json({ status: "OK", timestamp: new Date().toISOString() }));

// Phase 3 prep — READINESS, separate from liveness (/health stays exactly as it
// was). 503 until this instance can actually serve: Mongo connected, the AQUA
// engine mounted, Postgres reachable when one is configured, and not draining
// after SIGTERM. A load balancer (Cloud Run startup/readiness probe) routes on
// this; nothing here exposes hosts, errors or counts.
let draining = false;
app.get("/ready", async (req, res) => {
  const checks = { mongo: mongoose.connection.readyState === 1, engine: aquaMounted, accepting: !draining };
  // 2026-11-24 (audit/recovery Phase E): stores known to equal the Mongo backup.
  // False while unverified / recovery required — an orchestrator using /ready
  // then restarts the instance, which re-hydrates (aqua/src/core/storeGate.js).
  if (aquaMounted) {
    try {
      const { storeGateReason } = await import("./aqua/src/core/storeGate.js");
      checks.stores = storeGateReason() === null;
    } catch {
      checks.stores = false;
    }
  }
  if (process.env.DATABASE_URL) {
    try {
      const { isReachable } = await import("./aqua/src/core/db/pool.js");
      checks.postgres = await isReachable();
    } catch {
      checks.postgres = false;
    }
  }
  const ready = Object.values(checks).every(Boolean);
  res.set("Cache-Control", "no-store");
  res.status(ready ? 200 : 503).json({ ready, checks });
});

app.get("/", (req, res) => {
  if (req.session && req.session.userId) return res.redirect("/home");
  return res.redirect("/landing");
});

// "/" still sends signed-in users to their workspace. /landing itself renders
// for everyone, so the nav's "Aqua AI" link (/landing#aqua) works signed in too.
app.get("/landing", (req, res) => res.render("landing"));

app.get("/home", requireLogin, async (req, res) => {
  try {
    // Workspace home: the user's own recent projects. Conversations,
    // workspaces, and usage are fetched client-side from existing APIs.
    const bundles = await Bundle.find({ userId: req.session.userId })
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(5)
      .select("title status steps createdAt")
      .lean();
    res.render("home", { bundles: bundles || [] });
  } catch (err) {
    console.error(err);
    res.render("home", { bundles: [] });
  }
});

// ── Retired marketplace surface ───────────────────────────────────────────────
// Aquiplex is an AI Operating System built around Aqua — not a tools directory.
// The old directory URLs stay alive (no dead links, SEO-safe 301s) but resolve
// into the product. Backend tool APIs (/api/tools/*, /visit/:id, admin review)
// remain untouched.
const marketplaceRedirect = (req, res) =>
  res.redirect(301, req.session && req.session.userId ? "/home" : "/landing");

app.get("/tools", marketplaceRedirect);

app.get("/tools/:id", marketplaceRedirect);

app.get("/bundles", (req, res) => res.render("bundles"));

// Bundle generation calls the LLM. It used to be open to anonymous callers and
// free for signed-in ones — a quota drain anyone could script. It now takes a
// session, the engine rate limit, and chat-message credits for the AI step
// (step 1 only returns fixed questions and stays free).
const bundleAiGuard = [
  engineLimiter,
  requireLogin,
  (req, res, next) => (req.body && req.body.step && req.body.step !== 1
    ? usageGuard("chat_message")(req, res, next)
    : next()),
];
app.post("/generate-bundle", ...bundleAiGuard, async (req, res) => {
  const { goal, step, answers } = req.body;
  if (!goal || !goal.trim()) return res.status(400).json({ error: "Goal is required" });

  if (!step || step === 1) {
    return res.json({
      type:      "questions",
      step:      2,
      questions: [
        "What type of project is this? (e.g. SaaS, content, freelancing, startup)",
        "Who is the target audience or end-user?",
        "What is the single most important outcome you want?",
        "Do you prefer a lean/fast approach or a thorough/detailed one?",
        "Any tech, tools, or constraints we should know about?",
      ],
    });
  }

  try {
    const prompt = `
You are an expert project architect. Generate a precise, actionable project plan.

USER GOAL: ${goal}
USER ANSWERS:
${(answers || []).map((a, i) => `  ${i + 1}. ${a}`).join("\n")}

Rules:
- Return ONLY valid JSON. No prose, no markdown fences.
- 5 to 8 steps. Each step must be concrete and self-contained.
- Each step description must be 1-2 sentences explaining WHAT to produce.
- steps[].tools is now steps[].resources — an array of strings naming key resources or methods.

JSON schema:
{
  "title": "Project title",
  "steps": [
    {
      "step": 1,
      "title": "Step title",
      "description": "Specific description of what to produce in this step.",
      "resources": ["resource 1", "resource 2"]
    }
  ]
}`.trim();

    const raw = await generateAI(
      [
        { role: "system", content: "You are an expert project architect. Return ONLY valid JSON." },
        { role: "user",   content: prompt },
      ],
      { temperature: 0.5, maxTokens: 1400 },
    );

    const clean = raw.replace(/```json/g, "").replace(/```/g, "").trim();
    const match = clean.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("No JSON in response");

    const parsed   = JSON.parse(match[0]);
    parsed.steps   = parsed.steps.map((s, i) => ({ ...s, step: i, resources: s.resources || [] }));
    parsed.goal    = goal;
    parsed.answers = answers || [];

    res.json(parsed);
  } catch (err) {
    console.error("❌ /generate-bundle error:", err);
    res.status(500).json({ error: "AI failed to generate bundle" });
  }
});

app.delete("/bundle/:id", requireLogin, async (req, res) => {
  try {
    const result = await Bundle.deleteOne({ _id: req.params.id, userId: req.session.userId });
    if (!result.deletedCount) return res.status(404).json({ error: "Bundle not found" });
    res.json({ success: true });
  } catch (err) {
    console.error("Delete bundle error:", err);
    res.status(500).json({ error: "Failed to delete bundle" });
  }
});

app.get("/api/tools/suggest", async (req, res) => {
  try {
    const q   = req.query.q || "";
    let tools = await Tool.find({ status: { $in: ["approved", null, undefined] } }).lean();
    if (q) {
      tools = tools
        .map((tool) => {
          const text  = ((tool.name || "") + " " + (tool.description || "") + " " + (tool.category || "")).toLowerCase();
          const query = q.toLowerCase();
          const score = (text.includes(query) ? 5 : 0) + (tool.name.toLowerCase().includes(query) ? 3 : 0);
          return { ...tool, score };
        })
        .filter((t) => t.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);
    } else {
      tools = tools.slice(0, 5);
    }
    res.json(tools.map((t) => ({ _id: t._id, name: t.name, url: t.url, category: t.category, logo: t.logo })));
  } catch {
    res.json([]);
  }
});

// ── Visit redirect (tracks click) ─────────────────────────────────────────────
app.get("/visit/:id", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send("Invalid ID");
    const tool = await Tool.findById(req.params.id).lean();
    if (!tool) return res.status(404).send("Tool not found");
    // track click async
    Tool.findByIdAndUpdate(req.params.id, {
      $push: { clickHistory: { date: new Date() } },
      $inc:  { clicks: 1 },
    }).catch(() => {});
    res.redirect(tool.url || "/tools");
  } catch (err) {
    console.error(err);
    res.redirect("/tools");
  }
});

// ── AI Tool Recommendation endpoint ───────────────────────────────────────────
app.get("/api/tools/recommend", async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    const cat = (req.query.cat || "").trim();
    const trendingTools = await getTrendingTools(10);
    const trendingIds = new Set(trendingTools.map(t => t._id.toString()));

    let tools = await Tool.find({ status: { $in: ["approved", null, undefined] } }).lean();

    // filter by category if provided
    if (cat) tools = tools.filter(t => (t.category || "").toLowerCase() === cat.toLowerCase());

    let scored;
    if (q) {
      scored = tools.map(t => {
        const text = ((t.name || "") + " " + (t.description || "") + " " + (t.category || "")).toLowerCase();
        const qLow = q.toLowerCase();
        let score = 0;
        if (t.name.toLowerCase().includes(qLow)) score += 6;
        if (text.includes(qLow)) score += 3;
        score += (t.likes || 0) * 0.1;
        if (trendingIds.has(t._id.toString())) score += 4;
        return { ...t, recScore: score };
      }).filter(t => t.recScore > 0).sort((a, b) => b.recScore - a.recScore).slice(0, 6);
    } else {
      scored = tools
        .map(t => ({ ...t, recScore: (t.likes || 0) + (trendingIds.has(t._id.toString()) ? 10 : 0) + (t.clicks || 0) * 0.1 }))
        .sort((a, b) => b.recScore - a.recScore).slice(0, 6);
    }

    res.json(scored.map(t => ({
      _id: t._id, name: t.name, url: t.url, category: t.category,
      logo: t.logo, description: t.description,
      likes: t.likes || 0, isTrending: trendingIds.has(t._id.toString()),
    })));
  } catch (err) {
    console.error("recommend error:", err);
    res.json([]);
  }
});

app.post("/api/tools/:id/like", async (req, res) => {
  if (!req.session || !req.session.userId) return res.status(401).json({ error: "Login required" });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid tool ID" });

  const tool = await Tool.findById(req.params.id);
  if (!tool) return res.status(404).json({ error: "Tool not found" });

  if (!tool.likedBy) tool.likedBy = [];
  const userIdStr = req.session.userId.toString();
  if (tool.likedBy.map((id) => id.toString()).includes(userIdStr)) {
    tool.likes   = Math.max(0, (tool.likes || 0) - 1);
    tool.likedBy = tool.likedBy.filter((id) => id.toString() !== userIdStr);
    await tool.save();
    return res.json({ likes: tool.likes, liked: false });
  }

  tool.likes = (tool.likes || 0) + 1;
  tool.likedBy.push(req.session.userId);
  await tool.save();
  res.json({ likes: tool.likes, liked: true });
});

app.get("/trending", marketplaceRedirect);

app.get("/submit", marketplaceRedirect);

app.post("/submit", upload.single("logo"), async (req, res) => {
  try {
    const { name, category, url, description } = req.body;
    if (!name || !category || !url || !description) return res.status(400).send("All fields are required");
    try { new URL(url); } catch { return res.status(400).send("Invalid URL format"); }

    const logoPath    = req.file ? "/uploads/" + req.file.filename : "/logos/default.png";
    const submittedBy = req.session?.userId ? String(req.session.userId) : "anonymous";

    await new Tool({
      name:        name.trim(),
      category:    category.trim(),
      url:         url.trim(),
      description: description.trim(),
      logo:        logoPath,
      clicks:      0,
      clickHistory: [],
      status:      "pending",   // hidden until admin approves
      submittedBy,
    }).save();

    res.send(`
      <html><head><meta http-equiv="refresh" content="3;url=/home"></head>
      <body style="font-family:sans-serif;text-align:center;padding:4rem">
        <h2>Submission received</h2>
        <p>Thanks — your submission is under review. Redirecting to your workspace…</p>
      </body></html>
    `);
  } catch (err) {
    console.error(err);
    res.status(500).send("Error submitting tool");
  }
});

// ── Admin ─────────────────────────────────────────────────────────────────────

/**
 * requireAdmin — checks Basic Auth against ADMIN_PASSWORD env var.
 * Usage: set ADMIN_PASSWORD=yourpassword in .env
 * Access /admin with password prompt in browser.
 */
function requireAdmin(req, res, next) {
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    return res.status(503).send("Admin not configured. Set ADMIN_PASSWORD in environment.");
  }

  const auth = req.headers.authorization || "";
  if (auth.startsWith("Basic ")) {
    const [, user, pass] = Buffer.from(auth.slice(6), "base64").toString().match(/^([^:]*):(.*)$/) || [];
    // SECURITY (E1/PR-6): constant-time. `===` on a secret returns early at
    // the first differing byte, leaking the prefix to anyone who can measure
    // response time across enough attempts.
    if (safeEqual(pass, adminPassword)) return next();
  }

  res.set("WWW-Authenticate", "Basic realm=\"Aquiplex Admin\"");
  res.status(401).send("Admin authentication required.");
}

// GET /admin — review queue dashboard
app.get("/admin", authLimiter, requireAdmin, async (req, res) => {
  try {
    const pending  = await Tool.find({ status: "pending"  }).sort({ createdAt: -1 }).lean();
    const approved = await Tool.find({ status: "approved" }).sort({ createdAt: -1 }).limit(20).lean();
    const rejected = await Tool.find({ status: "rejected" }).sort({ createdAt: -1 }).limit(20).lean();

    const html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Aquiplex Admin</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0d0d0d;color:#eee;margin:0;padding:2rem}
  h1{color:#fff;margin-bottom:.5rem}
  h2{color:#aaa;font-size:1rem;font-weight:500;margin:2rem 0 .75rem;text-transform:uppercase;letter-spacing:.05em}
  .badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:12px;font-weight:600}
  .pending{background:#7c4d00;color:#ffb347}
  .approved{background:#0f4d2a;color:#4caf7d}
  .rejected{background:#4d0f0f;color:#f87171}
  table{width:100%;border-collapse:collapse;margin-bottom:2rem}
  th{text-align:left;padding:10px 12px;font-size:12px;color:#666;border-bottom:1px solid #222}
  td{padding:10px 12px;border-bottom:1px solid #1a1a1a;font-size:14px;vertical-align:middle}
  td a{color:#60a5fa;text-decoration:none}
  .btn{display:inline-block;padding:5px 14px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer;border:none;text-decoration:none}
  .btn-approve{background:#166534;color:#4ade80}
  .btn-reject{background:#7f1d1d;color:#fca5a5}
  form{display:inline}
  .empty{color:#555;font-style:italic;padding:1rem 0}
</style></head><body>
<h1>🛡 Aquiplex Admin</h1>
<p style="color:#666;font-size:13px">Tool submission moderation queue</p>

<h2>⏳ Pending Review (${pending.length})</h2>
${pending.length === 0 ? '<p class="empty">No pending submissions.</p>' : `
<table>
  <tr><th>Name</th><th>Category</th><th>URL</th><th>Submitted</th><th>Actions</th></tr>
  ${pending.map(t => `
  <tr>
    <td><strong>${t.name}</strong></td>
    <td>${t.category}</td>
    <td><a href="${t.url}" target="_blank">${t.url.slice(0, 40)}…</a></td>
    <td style="color:#666;font-size:12px">${new Date(t.createdAt||Date.now()).toLocaleDateString()}</td>
    <td>
      <form method="POST" action="/admin/tools/${t._id}/approve">
        <button class="btn btn-approve">✓ Approve</button>
      </form>
      <form method="POST" action="/admin/tools/${t._id}/reject" style="margin-left:6px">
        <button class="btn btn-reject">✕ Reject</button>
      </form>
    </td>
  </tr>`).join("")}
</table>`}

<h2>✅ Recently Approved (${approved.length})</h2>
${approved.length === 0 ? '<p class="empty">None.</p>' : `
<table>
  <tr><th>Name</th><th>Category</th><th>Clicks</th><th>Actions</th></tr>
  ${approved.map(t => `
  <tr>
    <td>${t.name}</td><td>${t.category}</td><td>${t.clicks||0}</td>
    <td>
      <form method="POST" action="/admin/tools/${t._id}/reject">
        <button class="btn btn-reject">✕ Remove</button>
      </form>
    </td>
  </tr>`).join("")}
</table>`}

<h2>❌ Rejected (${rejected.length})</h2>
${rejected.length === 0 ? '<p class="empty">None.</p>' : `
<table>
  <tr><th>Name</th><th>Category</th><th>Actions</th></tr>
  ${rejected.map(t => `
  <tr>
    <td>${t.name}</td><td>${t.category}</td>
    <td>
      <form method="POST" action="/admin/tools/${t._id}/approve">
        <button class="btn btn-approve">↩ Re-approve</button>
      </form>
    </td>
  </tr>`).join("")}
</table>`}
</body></html>`;
    res.send(html);
  } catch (err) {
    console.error("[admin]", err.message);
    res.status(500).send("Admin error: " + err.message);
  }
});

// POST /admin/tools/:id/approve
app.post("/admin/tools/:id/approve", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send("Invalid ID");
    await Tool.findByIdAndUpdate(req.params.id, { status: "approved", rejectionReason: "" });
    res.redirect("/admin");
  } catch (err) {
    res.status(500).send("Error approving tool: " + err.message);
  }
});

// POST /admin/tools/:id/reject
app.post("/admin/tools/:id/reject", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send("Invalid ID");
    const reason = (req.body?.reason || "").trim();
    await Tool.findByIdAndUpdate(req.params.id, { status: "rejected", rejectionReason: reason });
    res.redirect("/admin");
  } catch (err) {
    res.status(500).send("Error rejecting tool: " + err.message);
  }
});

app.get("/about", (req, res) => res.render("about"));


app.post("/bundle/:id/run", engineLimiter, requireLogin, usageGuard("chat_message"), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid bundle ID" });
    // runBundle loads by id alone — check ownership here first.
    const owned = await Bundle.exists({ _id: req.params.id, userId: req.session.userId });
    if (!owned) return res.status(404).json({ error: "Bundle not found" });
    const { runBundle } = require("./services/execution.service");
    const bundle = await runBundle(req.params.id, generateAI);
    res.json({ success: true, bundle });
  } catch (err) {
    console.error("[bundle run]", err.message);
    res.status(500).json({ error: "Failed to run bundle" });
  }
});

app.post("/bundle/save", requireLogin, async (req, res) => {
  try {
    const { title, steps, goal, answers } = req.body;
    if (!title || !steps || !Array.isArray(steps)) return res.status(400).json({ error: "Invalid bundle" });

    const saved = await new Bundle({
      userId:   req.session.userId,
      title,
      goal:     goal || title,
      answers:  answers || [],
      steps,
      progress: steps.map((s, i) => ({ step: i, status: "pending" })),
      status:   "draft",
    }).save();

    res.json({ success: true, id: saved._id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save bundle" });
  }
});

app.get("/bundle/:id", requireLogin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).send("Invalid bundle ID");
    const bundle = await Bundle.findOne({ _id: req.params.id, userId: req.session.userId }).lean();
    if (!bundle) return res.status(404).send("Bundle not found");
    res.render("bundle-view", { bundle });
  } catch {
    res.status(500).send("Error loading bundle");
  }
});

// ── Execute a single bundle step ──────────────────────────────────────────────
app.post("/execute-step", engineLimiter, requireLogin, usageGuard("chat_message"), async (req, res) => {
  try {
    const { bundleId, stepIndex } = req.body;
    if (!bundleId || stepIndex === undefined) return res.status(400).json({ error: "bundleId and stepIndex required" });
    if (!mongoose.Types.ObjectId.isValid(bundleId)) return res.status(400).json({ error: "Invalid bundleId" });

    const bundle = await Bundle.findOne({ _id: bundleId, userId: req.session.userId });
    if (!bundle) return res.status(404).json({ error: "Bundle not found" });

    const step = bundle.steps[stepIndex];
    if (!step) return res.status(400).json({ error: `Step ${stepIndex} not found` });

    // Build context from previous outputs
    const prevOutputs = bundle.outputs
      .sort((a, b) => a.stepIndex - b.stepIndex)
      .map((o) => `Step ${o.stepIndex + 1} — ${o.title}:\n${o.content}`)
      .join("\n\n");

    const memoryLines = [...(bundle.memory || new Map()).entries()]
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");

    const systemPrompt = `You are an expert project executor. Execute the following project step and produce a detailed, actionable deliverable.

PROJECT: ${bundle.title}
GOAL: ${bundle.goal}
${memoryLines ? `MEMORY:\n${memoryLines}` : ""}
${bundle.contextSummary ? `CONTEXT:\n${bundle.contextSummary}` : ""}
${prevOutputs ? `PREVIOUS STEPS OUTPUT:\n${prevOutputs}` : ""}

Rules:
- Produce the actual deliverable (not a plan to produce it)
- Be specific, detailed, and immediately usable
- Use markdown formatting for clarity
- End with 3 key insights as a JSON block: {"keyInsights":["...","...","..."],"nextStepHints":["...","..."]}`;

    bundle.markStepStarted(stepIndex);
    await bundle.save();

    const startMs = Date.now();
    const raw = await generateAI([
      { role: "system", content: systemPrompt },
      { role: "user", content: `Execute Step ${stepIndex + 1}: ${step.title}\n\n${step.description}` },
    ], { temperature: 0.6, maxTokens: 1800 });

    const durationMs = Date.now() - startMs;

    // Extract JSON block at end if present
    let output = raw;
    let keyInsights = [];
    let nextStepHints = [];
    try {
      const jsonMatch = raw.match(/\{[\s\S]*"keyInsights"[\s\S]*\}(?:\s*)$/);
      if (jsonMatch) {
        const meta = JSON.parse(jsonMatch[0]);
        keyInsights   = meta.keyInsights   || [];
        nextStepHints = meta.nextStepHints || [];
        output = raw.slice(0, raw.lastIndexOf(jsonMatch[0])).trim();
      }
    } catch (_) {}

    bundle.markStepCompleted(stepIndex, {
      title:         step.title,
      content:       output,
      keyInsights,
      nextStepHints,
      durationMs,
      executedAt:    new Date(),
    });

    // Update context summary
    bundle.contextSummary = `${bundle.contextSummary ? bundle.contextSummary + "\n" : ""}Step ${stepIndex + 1} (${step.title}): ${keyInsights.slice(0, 2).join("; ")}`.slice(-800);

    // Merge key insights into memory
    if (keyInsights.length) {
      bundle.mergeMemory({ [`step_${stepIndex + 1}_insights`]: keyInsights.join("; ") });
    }

    await bundle.save();

    return res.json({
      success:       true,
      output,
      keyInsights,
      nextStepHints,
      durationMs,
      progress:      bundle.progress,
      outputs:       bundle.outputs,
      memory:        Object.fromEntries(bundle.memory || new Map()),
      contextSummary: bundle.contextSummary,
      currentStep:   bundle.currentStep,
      status:        bundle.status,
    });
  } catch (err) {
    console.error("❌ /execute-step error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Resume bundle (returns JSON) ──────────────────────────────────────────────
app.get("/resume/:id", requireLogin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, error: "Invalid ID" });
    const bundle = await Bundle.findOne({ _id: req.params.id, userId: req.session.userId }).lean();
    if (!bundle) return res.status(404).json({ success: false, error: "Bundle not found" });
    res.json({ success: true, bundle });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// AUTH
// ═════════════════════════════════════════════════════════════════════════════

// `?next=` exists for ONE caller: "Switch account" in the AQUA sidebar, which
// ends the session and sends the browser to /login?next=/aqua so the next
// account lands back in the product rather than on the workspace dashboard.
// The target is kept in the session, not in the form or the OAuth URL, so it
// survives the Google round trip without touching views/login.ejs. Sanitised
// on the way in and again on the way out — see middleware/redirectTarget.js.
/** A cost-12 hash of a random secret, made once; compared against when no account password exists. */
let loginDummyHashPromise = null;
function loginDummyHash() {
  if (!loginDummyHashPromise) loginDummyHashPromise = bcrypt.hash(require("crypto").randomBytes(24).toString("hex"), 12);
  return loginDummyHashPromise;
}

// Fixed messages for the Google outcomes that end on /login. Keyed, never
// echoed: the query string cannot inject text into the page.
const LOGIN_ERRORS = {
  google_unverified_email: "Google hasn't verified that email address, so it can't be used to sign in.",
  google_missing_email:    "Google didn't share an email address, so we couldn't sign you in.",
  google_missing_subject:  "Google sign-in didn't complete. Try again.",
  google_conflicting_identity: "That email belongs to an account linked to a different Google account.",
  google_expired:          "That took too long. Sign in with Google again.",
  google_failed:           "Google sign-in didn't complete. Try again.",
};

app.get("/login",  redirectIfLoggedIn, (req, res) => {
  rememberPostLoginNext(req, req.query.next, "/home");
  const error = LOGIN_ERRORS[typeof req.query.error === "string" ? req.query.error : ""] || null;
  res.render("login", error ? { error } : undefined);
});
app.get("/signup", redirectIfLoggedIn, (req, res) => res.render("signup"));

app.post("/login", authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).render("login", { error: "Enter your email and password." });
    }

    // One answer for an unknown email and a wrong password, so the form is
    // not an oracle for which addresses have accounts.
    const invalid = () => res.status(401).render("login", { error: "That email and password don't match an account." });
    const user = await User.findOne({ email: email.toLowerCase().trim() });

    // The same bcrypt cost whether or not the account exists (2026-10-19):
    // returning early for an unknown email answered in ~27 ms against ~877 ms
    // for a wrong password — the timing said which addresses have accounts.
    const hasPassword = !!user && user.password !== "google-oauth";
    const isMatch = await bcrypt.compare(password, hasPassword ? user.password : await loginDummyHash());
    if (!hasPassword || !isMatch) return invalid();

    // Read BEFORE the identity is written so the value is consumed exactly
    // once; "/home" stays the default for every login that did not ask.
    const destination = takePostLoginNext(req, "/home");

    await establishSession(req, user);
    recordProductEvent(user._id, "login", { method: "email" });
    res.redirect(destination);
  } catch (err) {
    console.error(err);
    res.status(500).render("login", { error: "Something went wrong signing you in. Try again." });
  }
});

// ── Native (Android WebView) Google OAuth handoff ─────────────────────────────
// See aqua-android's docs/OAUTH_NATIVE_HANDOFF.md for the full contract and
// the reasoning. Short version (Bug 1 fix):
//
// The Android shell cannot run Google OAuth inside its own WebView — Google
// rejects embedded WebViews outright — so it opens the leg in the external
// browser. That means Set-Cookie from /auth/google/callback lands in
// Chrome's cookie jar, which the WebView cannot read; the WebView has a
// separate jar entirely. Sharing cookies between them is neither possible
// nor safe. Instead, the browser leg ends with a short-lived one-time code;
// a verified Android App Link hands that code to the app; and the WEBVIEW
// ITSELF redeems it at /auth/native/complete, so the session cookie is set
// on a request the WebView actually made.
//
// `native=1&nonce=<app-generated>` on the START of the leg is what the app
// sent (see AuthCallback.externalAuthStartUrl in the Android repo); the same
// nonce must come back on the return hop, or the app refuses it. That bind
// defeats a login-CSRF where a malicious app fires a fabricated callback at
// Aqua's exported launcher activity to sign the victim into an
// attacker-controlled account.
app.get("/auth/google", authLimiter, (req, res, next) => {
  // A missing/oversized nonce is IGNORED rather than turned into an error
  // page: the safer failure mode is to fall through to the exact ordinary
  // browser login this route has always done, not to strand the user on an
  // error screen inside Chrome for a malformed app-side value.
  const wantedNative = req.query.native === "1";
  const nativeNonce = req.query.native === "1" ? validateNonce(req.query.nonce) : null;

  // Diagnostics only — never the nonce value itself, per the "never log
  // nonces/codes" rule. This one line is what tells us, on the NEXT report
  // of "browser shows the ordinary website instead of returning to the app",
  // whether the native leg was ever entered at all (app didn't ask for it /
  // nonce got mangled in transit) vs. entered fine here but lost somewhere
  // between here and the callback below.
  if (wantedNative && !nativeNonce) {
    console.warn("[native oauth] /auth/google: native=1 but nonce rejected by validateNonce", {
      nonceLength: typeof req.query.nonce === "string" ? req.query.nonce.length : null,
      nonceType: typeof req.query.nonce,
    });
  } else if (wantedNative) {
    console.log("[native oauth] /auth/google: native leg entered, nonce accepted,", sessionTag(req.sessionID));
  }

  const authOptions = { scope: ["profile", "email"] };
  if (nativeNonce) {
    req.session.nativeReturn = true;
    req.session.nativeNonce  = nativeNonce; // never logged — see validateNonce
    // Chrome may already hold a Google session from a previous native login
    // on this device. Without forcing the chooser, "log out in Aqua, log
    // back in with Google" could silently re-authenticate as the OLD
    // account (Part 18 of the audit). Scoped to the native leg only —
    // ordinary desktop OAuth is unaffected.
    authOptions.prompt = "select_account";
  }
  return passport.authenticate("google", authOptions)(req, res, next);
});

app.get(
  "/auth/google/callback",
  // Consume the switch-account target BEFORE passport runs. Passport 0.6+
  // regenerates the session on login by default, so the safe post-login target
  // is moved onto the request object. The native OAuth marker is intentionally
  // kept only for the native branch: it is short-lived protocol state needed to
  // bridge Chrome -> Android, while ordinary browser logins retain Passport's
  // default session cleanup.
  (req, res, next) => { req._postLoginNext = takePostLoginNext(req, "/home"); next(); },
  (req, res, next) => {
    const keepNativeSessionInfo = req.session?.nativeReturn === true;
    // Diagnostics only. Pairs with the /auth/google log above: if THIS line
    // ever shows `nativeReturn: false` right after that one showed the nonce
    // was accepted, the native marker was lost somewhere in the Google
    // round-trip (session not persisted before the redirect to Google, a
    // different session store row on the way back, etc.) rather than never
    // having been set — a different bug than "the app never asked for it".
    console.log("[native oauth] /auth/google/callback: entering,", sessionTag(req.sessionID),
      "nativeReturn=", keepNativeSessionInfo);
    // Custom callback (2026-10-19): the strategy may decline to sign in because
    // the address belongs to a password account (link required) or because the
    // identity claims are unusable (rejected). Neither is an error page.
    return passport.authenticate("google", (err, user, decision) => {
      if (err) return next(err);
      if (!user) {
        if (decision && decision.kind === "link-required") return authHandlers.startLink(req, res, decision);
        const reason = decision && decision.kind === "rejected" ? decision.reason : "failed";
        return res.redirect(`/login?error=google_${encodeURIComponent(reason)}`);
      }
      req.logIn(user, { keepSessionInfo: keepNativeSessionInfo }, (loginErr) => (loginErr ? next(loginErr) : next()));
    })(req, res, next);
  },
  async (req, res) => {
    req.session.user   = { _id: req.user._id, email: req.user.email, username: req.user.email.split("@")[0] };
    req.session.userId = req.user._id;
    identityPolicy.stampSession(req, req.user);
    // Same first-run rule as /signup — a Google account created during THIS
    // round trip is a new user and belongs in the product. A returning one
    // keeps the workspace. Optional chaining because `$locals` is only set on
    // the creation path. Untouched by the native branch below: first-run
    // status is decided by the Passport verify callback, not by which client
    // is finishing the login.
    const firstRun = req.user?.$locals?.justCreated === true;
    recordProductEvent(req.user._id, firstRun ? "signup_completed" : "login", { method: "google" });

    // NATIVE LEG: this request started at /auth/google?native=1. Ordinary
    // browser logins never set req.session.nativeReturn, so this branch
    // changes nothing about the existing web flow below it.
    console.log("[native oauth] /auth/google/callback: authenticated,", sessionTag(req.sessionID),
      "nativeReturn=", req.session.nativeReturn === true);
    if (req.session.nativeReturn) {
      // The callback middleware above uses keepSessionInfo ONLY when this
      // native marker existed before Passport regenerated the session.
      const nonce = req.session.nativeNonce;
      // Cleared immediately so a replay of this exact callback (e.g. the
      // browser's back button) cannot mint a second code from stale markers.
      delete req.session.nativeReturn;
      delete req.session.nativeNonce;

      try {
        const { code } = await mintNativeCode(req.user._id);
        return req.session.save(() => {
          // The Android App Link (autoVerify, exact path, exact host)
          // intercepts this before Chrome ever renders it. code+nonce are
          // in the URL, which is unavoidable — but PART 5's page never
          // echoes them into the response BODY. See /auth/native/return.
          res.redirect(`/auth/native/return?code=${encodeURIComponent(code)}&nonce=${encodeURIComponent(nonce || "")}`);
        });
      } catch (err) {
        // The Chrome-side session is still validly authenticated at this
        // point (Passport already ran) — only the handoff to the app
        // failed. Degrade to a visible, generic error rather than a silent
        // hang the user can't explain.
        console.error("[native oauth] failed to mint handoff code:", err.message);
        return res.redirect("/auth/native/return?error=server_error");
      }
    }

    req.session.save(() => res.redirect(firstRun ? "/aqua" : (req._postLoginNext || "/home")));
  },
);

// Normally intercepted by the verified Android App Link before the browser
// ever renders it (see AndroidManifest.xml's autoVerify intent-filter on
// exactly this host+path in the aqua-android repo). This route exists only
// for the two cases where that interception does not happen: App Link
// verification failed (see /.well-known/assetlinks.json below), or the URL
// was opened somewhere without the app installed. It authenticates no one,
// creates no session, and never echoes the code into the page body.
app.get("/auth/native/return", (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("Pragma", "no-cache");
  const hadError = typeof req.query.error === "string" && req.query.error.length > 0;
  const rawCode  = typeof req.query.code === "string" && req.query.code.length > 0 ? req.query.code : null;
  const nonce    = typeof req.query.nonce === "string" ? req.query.nonce : "";

  // Explicit-package deep link, computed here rather than left to the App Link
  // alone. autoVerify only governs whether an ORDINARY, non-package-specific
  // top-level https navigation is auto-claimed by the app; it does not gate
  // an explicit `package=`-targeted intent, which still matches the
  // manifest's declared intent-filter even when Digital Asset Links
  // verification failed or never ran. That covers every real reason the
  // App Link itself can miss: a debug-signed build (whose certificate can
  // never match the published upload-key fingerprint — this is not a defect,
  // debug and release are different keys by design), an OEM with unreliable
  // link verification, or a device that simply hasn't re-verified since
  // install. Falls back to the Play listing if the app isn't installed at all.
  const deepLink = rawCode
    ? `intent://aquiplex.com/auth/native/return?code=${encodeURIComponent(rawCode)}&nonce=${encodeURIComponent(nonce)}` +
      `#Intent;scheme=https;package=com.aquiplex.aqua;` +
      `S.browser_fallback_url=${encodeURIComponent("https://play.google.com/store/apps/details?id=com.aquiplex.aqua")};end`
    : null;

  return res.render("auth-native-return", {
    // Reaching this page means the App Link did not open the app, and Chrome
    // often blocks the script jump below without a tap. "Finishing sign-in…"
    // left people waiting in the browser while the app stayed signed out.
    message: hadError
      ? "Sign-in didn't finish. Return to the Aqua app and try again."
      : "You're signed in. Tap Open Aqua App to finish signing in on your phone.",
    deepLink,
  });
});

// The WebView redemption endpoint — this is the request that actually
// establishes the authenticated WebView session (Bug 1's fix point).
app.get("/auth/native/complete", authLimiter, async (req, res) => {
  res.set("Cache-Control", "no-store, max-age=0");
  res.set("Pragma", "no-cache");
  const rawCode = typeof req.query.code === "string" ? req.query.code : "";

  let result;
  try {
    result = await redeemNativeCode(rawCode);
  } catch (err) {
    console.error("[native oauth] redemption lookup failed:", err.message);
    result = { ok: false, reason: "internal_error" };
  }

  if (!result.ok) {
    // Generic on purpose (Part 6 of the audit): never reveal whether the
    // code was missing, expired, already redeemed, or simply invalid — any
    // of those distinctions is free information to an attacker probing the
    // endpoint, and none of them changes what the legitimate user should do
    // (go back to the app and try again).
    return res.redirect("/aqua?auth_error=invalid_code");
  }

  try {
    const user = await User.findById(result.userId);
    if (!user) return res.redirect("/aqua?auth_error=invalid_code");

    // req.login() (Passport 0.6+) regenerates the session before writing the
    // new identity into it — the same session-fixation defence the ordinary
    // /auth/google/callback flow already relies on above, applied here to
    // whatever session, if any, the WebView happened to be carrying.
    req.login(user, (err) => {
      if (err) {
        console.error("[native oauth] req.login failed:", err.message);
        return res.redirect("/aqua?auth_error=invalid_code");
      }
      // Same representation the ordinary callback writes, so every
      // downstream check (requireLogin, res.locals.user, etc.) treats a
      // native completion identically to a normal login.
      req.session.user   = { _id: user._id, email: user.email, username: user.email.split("@")[0] };
      req.session.userId = user._id;
      identityPolicy.stampSession(req, user);
      req.session.save(() => res.redirect("/aqua"));
    });
  } catch (err) {
    console.error("[native oauth] completion failed:", err.message);
    return res.redirect("/aqua?auth_error=invalid_code");
  }
});

// ── Google reauthentication (account deletion only) ──────────────────────────
// Sends the user back through Google to prove ownership, then returns them to
// the page they started from. `session: false` means passport never touches
// the live login session — the ONLY side effect is the timestamped stamp read
// by services/account/accountDeletion.service.js (valid for 10 minutes).

/** Only same-origin app paths may be returned to — never an open redirect. */
// Delegates rather than re-deriving the same rule. The local version accepted
// "/\evil.com", which browsers normalise to a protocol-relative URL and follow
// off-origin — an open redirect. Two derivations of one rule from the same
// prose can disagree silently, and the silent one is the dangerous one.
function safeReauthNext(next) {
  return safeNextPath(next, "/aqua");
}

app.get("/auth/google/reauth", requireLogin, (req, res, next) => {
  req.session.accountDeleteReauthNext = safeReauthNext(req.query.next);
  return passport.authenticate("google-reauth", {
    scope:   ["profile", "email"],
    // Force the account chooser: a silent re-grant would prove nothing about
    // who is holding the device right now.
    prompt:  "select_account consent",
    session: false,
  })(req, res, next);
});

app.get(
  "/auth/google/reauth/callback",
  requireLogin,
  passport.authenticate("google-reauth", { session: false, failureRedirect: "/aqua?deleteReauth=failed" }),
  (req, res) => {
    const target = safeReauthNext(req.session.accountDeleteReauthNext);
    delete req.session.accountDeleteReauthNext;

    req.session.accountDeleteReauth = { at: Date.now(), email: req.user?.email ?? null };
    req.session.save(() => {
      const sep = target.includes("?") ? "&" : "?";
      res.redirect(`${target}${sep}deleteReauth=ok`);
    });
  },
);

// ── Email/password signup, email verification, Google account linking ───────
// SECURITY (2026-10-19). /signup used to create a usable account for any
// address and sign the caller in; Google sign-in then attached to whatever
// account had that email (pre-account takeover). Now:
//   POST /signup        creates NO account. It records a pending signup and
//                       emails a link; the response is identical whether or not
//                       the address already has an account (no enumeration).
//                       With no mail transport configured it is switched off
//                       and Google sign-in remains (fail closed).
//   POST /verify-email  the link's token PLUS the password chosen at signup →
//                       the account is created, verified, and signed in. A new
//                       account still lands in the product (/aqua) and records
//                       the signup_completed event: see
//                       services/auth/authRoutes.service.js verifySubmit.
//   /auth/link          a Google sign-in whose address belongs to a password
//                       account: the person proves the password, or explicitly
//                       claims the account with Google.
// Decisions: services/auth/identityPolicy.service.js.

/** Base for links in email. Never the Host header in production (it is attacker-controlled). */
function linkBaseUrl(req) {
  const configured = String(process.env.APP_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") throw new Error("APP_URL is required to send sign-in links");
  return `${req.protocol}://${req.get("host")}`;
}

/** Sign a user in after /auth/link, on a fresh session (req.logIn regenerates). */
function finishLinkedLogin(req, res, user, { nativeNonce } = {}) {
  req.logIn(user, (err) => {
    if (err) {
      console.error("[AUTH] sign-in after linking failed:", err.message);
      return res.redirect("/login?error=google_failed");
    }
    req.session.user   = { _id: user._id, email: user.email, username: user.email.split("@")[0] };
    req.session.userId = user._id;
    identityPolicy.stampSession(req, user);
    recordProductEvent(user._id, "login", { method: "google" });
    if (nativeNonce) {
      // The link page ran in the external browser during the Android leg: hand
      // the session to the app exactly as /auth/google/callback does.
      return mintNativeCode(user._id)
        .then(({ code }) => req.session.save(() =>
          res.redirect(`/auth/native/return?code=${encodeURIComponent(code)}&nonce=${encodeURIComponent(nativeNonce)}`)))
        .catch((mintErr) => {
          console.error("[native oauth] failed to mint handoff code after linking:", mintErr.message);
          res.redirect("/auth/native/return?error=server_error");
        });
    }
    req.session.save(() => res.redirect("/home"));
  });
}

const authHandlers = createAuthHandlers({
  User,
  PendingSignup,
  sendMail: mailer.sendMail,
  // Ready = a transport, plus APP_URL in production. When not, the server log
  // says exactly what to set (throttled); the page only offers Google.
  mailerAvailable: () => {
    const status = mailer.mailerStatus();
    if (!status.ready) mailer.warnUnavailable(status);
    return status.ready;
  },
  baseUrl: linkBaseUrl,
  establishSession,
  finishLogin: finishLinkedLogin,
  recordEvent: recordProductEvent,
  versionGuard: authVersionGuard,
});

app.post("/signup", authLimiter, authHandlers.signup);
app.get("/verify-email", authHandlers.verifyForm);
app.post("/verify-email", authLimiter, authHandlers.verifySubmit);
app.get("/auth/link", authHandlers.linkForm);
app.post("/auth/link/password", authLimiter, authHandlers.linkPassword);
app.post("/auth/link/claim", authLimiter, authHandlers.linkClaim);

// A signed-in owner links Google to their account (explicit, from the product).
app.get("/auth/google/link", requireLogin, authLimiter, (req, res, next) =>
  passport.authenticate("google-link", { scope: ["profile", "email"], prompt: "select_account", session: false })(req, res, next));

app.get(
  "/auth/google/link/callback",
  requireLogin,
  passport.authenticate("google-link", { session: false, failureRedirect: "/aqua?googleLink=failed" }),
  async (req, res) => {
    try {
      const result = await identityPolicy.linkGoogleToAccount({ User }, req.session.userId, req.user);
      if (!result.ok) return res.redirect(`/aqua?googleLink=${encodeURIComponent(result.reason)}`);
      // Other sessions end (authVersion bumped); this one continues on the new version.
      authVersionGuard.forget(result.user._id);
      identityPolicy.stampSession(req, result.user);
      recordProductEvent(result.user._id, "account_linked", { method: "google-settings" });
      return req.session.save(() => res.redirect("/aqua?googleLink=ok"));
    } catch (err) {
      console.error("[AUTH] google link failed:", err.message);
      return res.redirect("/aqua?googleLink=failed");
    }
  },
);

app.get("/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("aidex_session");
    res.redirect("/");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// STATIC PAGES
// ═════════════════════════════════════════════════════════════════════════════

app.get("/founders",            (req, res) => res.render("founders"));

// ── Account deletion information page ─────────────────────────────────────────
// Deliberately PUBLIC (no requireLogin). Google Play requires a deletion route
// that is reachable without signing in — including for users who have lost
// access to their account and can only email support.
app.get("/delete-account", (req, res) => res.render("delete-account"));

// ── Pricing page ───────────────────────────────────────────────────────────────
app.get("/pricing", async (req, res) => {
  // Where a buyer goes after a verified purchase: back to what they were doing
  // (e.g. /aqua, from the out-of-credits prompt) — same-origin paths only.
  const next = req.query.next ? safeNextPath(String(req.query.next), "/wallet") : "/wallet";
  try {
    let pricingUser = null;
    if (req.session && req.session.userId) {
      // Through the wallet service so the balance shown is today's (reset and
      // allowance cap applied), i.e. what the next message will be charged against.
      const u = await require("./services/credits/wallet.service").refreshDailyAllowance(req.session.userId);
      if (u) pricingUser = { email: u.email, phone: u.phone, wallet: u.wallet };
      recordProductEvent(req.session.userId, "pricing_viewed", { from: next.startsWith("/aqua") ? "aqua" : "web" });
    }
    return res.render("pricing", { pricingUser, next });
  } catch (err) {
    console.error("[pricing]", err.message);
    return res.render("pricing", { pricingUser: null, next });
  }
});

app.get("/wallet", requireLogin, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId)
      .select("wallet email billingEmail phone")
      .lean();
    res.render("wallet", { user });
  } catch (err) {
    console.error("[wallet page]", err.message);
    res.status(500).send("Error loading wallet page");
  }
});




app.get("/download", (req, res) => {
  const filePath = path.join(__dirname, "public/uploads/Aquiplex.apk");
  if (!fs.existsSync(filePath)) return res.status(404).send("Download not available yet");
  res.download(filePath, "Aquiplex.apk", (err) => {
    if (err && !res.headersSent) res.status(500).send("Download failed");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// BLOG ROUTES
// ═════════════════════════════════════════════════════════════════════════════

app.get("/write", (req, res) => res.render("write"));

// /blog → /blogs canonical redirect
app.get("/blog", (req, res) => res.redirect(301, "/blogs"));

app.get("/blogs", (req, res) => {
  const allBlogs = [...dynamicBlogs, ...blogs];
  res.render("blogs", { blogs: allBlogs });
});

app.get("/blogs/:slug", (req, res) => {
  const allBlogs = [...dynamicBlogs, ...blogs];
  const blog     = allBlogs.find((b) => b.slug === req.params.slug);
  if (!blog) {
    try { return res.status(404).render("404"); } catch (_) {}
    return res.status(404).send("Blog not found");
  }
  res.render("blog-detail", { blog });
});

app.post("/write", (req, res) => {
  const { title, content } = req.body;
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  dynamicBlogs.unshift({
    title,
    content,
    slug,
    author:      "You",
    createdAt:   new Date().toISOString().split("T")[0],
    description: content.substring(0, 120),
    readTime:    Math.ceil(content.split(" ").length / 200) + " min read",
  });
  console.log("✅ New blog written:", slug);
  res.redirect("/blogs");
});

// ── Billing page ───────────────────────────────────────────────────────────────
app.get("/billing", async (req, res) => {
  try {
    let billingUser = null;
    if (req.session && req.session.userId) {
      // FIXED: `plan` field removed in v2 — derive from role + isUnlimited
      const u = await User.findById(req.session.userId)
        .select("wallet email role isUnlimited")
        .lean();
      if (u) {
        // Compute plan string so templates don't get undefined
        u.plan = u.role === "admin" ? "admin" : (u.isUnlimited ? "pro" : "free");
        billingUser = u;
      }
    }
    return res.render("billing", { billingUser, user: billingUser });
  } catch (err) {
    console.error("[billing page]", err.message);
    return res.render("billing", { billingUser: null, user: null });
  }
});

// ── Categories page (retired marketplace surface) ─────────────────────────────
app.get("/categories", marketplaceRedirect);

// ═════════════════════════════════════════════════════════════════════════════
// ERROR HANDLERS
// ═════════════════════════════════════════════════════════════════════════════

app.use((req, res) => {
  // Try to render a 404 view, fall back to plain text
  try { return res.status(404).render("404"); } catch (_) {}
  res.status(404).send("Page not found");
});

app.use((err, req, res, next) => {
  // Never the error OBJECT: a malformed-JSON error carries the raw request body
  // (utils/logSafety.js). Class/code/status/type + stack frames instead.
  console.error(`Unhandled error: ${errorSummary(err)}`, `\n${stackFrames(err)}`);
  if (err.code === "LIMIT_FILE_SIZE")        return res.status(400).json({ reply: "⚠️ File too large. Maximum size is 10MB." });
  if (err.message?.includes("not supported")) return res.status(400).json({ reply: `⚠️ ${err.message}` });
  // The message is logged above; the response never carries it (stack-level
  // detail, driver errors with hosts or collection names).
  res.status(500).json({ reply: "⚠️ Something went wrong. Please try again." });
});

// ═════════════════════════════════════════════════════════════════════════════
// START
// ═════════════════════════════════════════════════════════════════════════════

async function startServer() {
  // Connect DB first (startup checks need mongoose connection)
  await connectDB();

  // Startup validation: env vars, index self-healing, Razorpay key check
  await runStartupChecks();

  await importTools();

  const PORT   = process.env.PORT || 5000;
  const http   = require("http");
  const server = http.createServer(app);

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.log("⚠️ Port busy, retrying...");
      setTimeout(() => server.listen(0, "0.0.0.0"), 1000);
    }
  });

  server.listen(PORT, "0.0.0.0", () => console.log(`🚀 Aqua AI running on port ${PORT}`));

  // Gmail release (2026-12-01): with Gmail Connect on, build its wiring at boot rather than
  // on the first Gmail request, so encrypted storage is enabled and the boot recovery
  // (resume / migrate plaintext / generations) starts now (aqua/src/connect/gmail/gmailRelease.js).
  // Off (the default): nothing is imported. A failure is logged by code; Gmail routes then refuse.
  import("./aqua/src/connect/gmail/gmailOAuthConfig.js")
    .then(async ({ gmailConnectEnabled }) => {
      if (!gmailConnectEnabled()) return;
      const { productionConnectDeps } = await import("./aqua/src/connect/productionDeps.js");
      await productionConnectDeps();
    })
    .catch((err) => console.warn(`[CONNECT] Gmail wiring at boot failed (${String(err?.code ?? "ERROR").slice(0, 40)}); Gmail routes stay unavailable until it builds`));

  // Phase 3 prep — with an explicit AQUA_ROLE (the split runtime), SIGTERM first
  // stops accepting connections and reports not-ready, so the platform routes new
  // requests elsewhere while the existing drains (stores, mirror, deferred jobs —
  // core/atomicStore.js) run. prependListener: this runs before that handler,
  // which exits the process. Without AQUA_ROLE nothing changes (today's Render
  // process keeps its current shutdown exactly).
  if (process.env.AQUA_ROLE) {
    // Phase 3 — requests already in progress FINISH before the final flush and
    // exit (core/atomicStore.js shutdown blockers): a chat turn mid-commit is
    // either acknowledged durably or not at all, never cut between the two.
    // Bounded by AQUA_API_SHUTDOWN_MS (default 7 s; the whole shutdown by AQUA_SHUTDOWN_BUDGET_MS).
    // 7 s default: the store drains that follow get the rest of one 9.5 s budget
    // (AQUA_SHUTDOWN_BUDGET_MS, core/atomicStore.js) — inside a 10 s platform grace.
    const shutdownMs = Number(process.env.AQUA_API_SHUTDOWN_MS) > 0 ? Number(process.env.AQUA_API_SHUTDOWN_MS) : 7_000;
    let closed = null;
    import("./aqua/src/core/atomicStore.js").then(({ registerShutdownBlocker }) => {
      registerShutdownBlocker(() => Promise.race([
        closed ?? Promise.resolve(),
        new Promise(r => setTimeout(r, shutdownMs).unref()),
      ]));
    }).catch(err => console.error(`[ROLE] shutdown blocker not registered: ${err?.message ?? err}`));
    process.prependListener("SIGTERM", () => {
      if (draining) return;
      draining = true;
      const t0 = Date.now();
      // server.close's callback fires when every connection has ended.
      closed = new Promise(resolve => server.close(() => resolve()));
      server.closeIdleConnections?.();
      // Keep-alive sockets become idle as their requests finish: close them too.
      const idle = setInterval(() => server.closeIdleConnections?.(), 200);
      idle.unref();
      closed.then(() => { clearInterval(idle); console.log(`[ROLE] ${process.env.AQUA_ROLE} — in-flight requests finished in ${Date.now() - t0}ms`); });
      console.log(`[ROLE] ${process.env.AQUA_ROLE} — SIGTERM: not accepting new connections; draining (≤${shutdownMs}ms)`);
    });
  }
}

startServer();
