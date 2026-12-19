const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 3000);
const APP_ROOT = __dirname;
const DB_DIR = path.join(APP_ROOT, "data");
// DB_PATH resolves to /app/data/prayas.sqlite on Railway, which is where the
// persistent volume is mounted (mountPath = /app/data in railway.toml).
const DB_PATH = process.env.PRAYAS_DB_PATH || path.join(DB_DIR, "prayas.sqlite");
const INDEX_PATH = path.join(APP_ROOT, "index.html");
const ASSETS_DIR = path.join(APP_ROOT, "assets");
const ADMIN_PASSWORD = process.env.PRAYAS_ADMIN_PASSWORD || "JanPrayas@2026";
const TOKEN_SECRET = process.env.PRAYAS_TOKEN_SECRET || "replace-this-secret-before-production";
const TOKEN_TTL_MS = 1000 * 60 * 60 * 2; // 2 hours
const ORG_TOKEN_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours — organization login sessions
const DISTRICT_NAME = process.env.PRAYAS_DISTRICT_NAME || "Your District";
const STATE_NAME = process.env.PRAYAS_STATE_NAME || "Your State";
const STATE_ABBR = process.env.PRAYAS_STATE_ABBR || "ST";

// ── Gemini AI ────────────────────────────────────────────────────────────────
// Override with GOOGLE_GEMINI_MODEL env var if Google releases a newer model.
const GEMINI_MODEL = process.env.GOOGLE_GEMINI_MODEL || "gemini-3.8-flash";

// ── WhatsApp Business API ────────────────────────────────────────────────────
const WHATSAPP_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
const WHATSAPP_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || "";
// Comma-separated numbers with country code, e.g. 919876543210,919812345678
// Optionally also set WHATSAPP_GROUP_ID with group JID for group messaging

// ── Email (Gmail SMTP via nodemailer) ────────────────────────────────────────
// Set PRAYAS_GMAIL_USER and PRAYAS_GMAIL_APP_PASSWORD to enable email features.
// Generate an App Password at: myaccount.google.com → Security → App Passwords
const GMAIL_USER = process.env.PRAYAS_GMAIL_USER || "";
const GMAIL_APP_PASSWORD = process.env.PRAYAS_GMAIL_APP_PASSWORD || "";
const ADMIN_EMAIL = process.env.PRAYAS_ADMIN_EMAIL || GMAIL_USER;

if (!process.env.PRAYAS_ADMIN_PASSWORD) {
  console.warn("[WARN] PRAYAS_ADMIN_PASSWORD is not set — using insecure default. Set this env var before exposing the server publicly.");
}
if (!process.env.PRAYAS_TOKEN_SECRET || process.env.PRAYAS_TOKEN_SECRET === "replace-this-secret-before-production") {
  console.warn("[WARN] PRAYAS_TOKEN_SECRET is not set or is still the placeholder value. Set a strong random secret before exposing the server publicly.");
}

// ── Brute-force protection for admin login ───────────────────────────────────
// Tracks failed attempts per IP. After 5 failures within 15 minutes, the IP is
// locked out for 15 minutes. State is in-memory; clears on server restart.
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const loginAttempts = new Map(); // ip -> { count, windowStart }

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.set(ip, { count: 0, windowStart: now });
    return true; // allowed
  }
  return entry.count < LOGIN_MAX_ATTEMPTS;
}

function recordLoginFailure(ip) {
  const entry = loginAttempts.get(ip);
  if (entry) entry.count += 1;
}

function resetLoginAttempts(ip) {
  loginAttempts.delete(ip);
}

// ── Gamification: points, streaks, civic ranks, badges ───────────────────────

const POINTS = {
  register:          10,   // one-time on first registration
  qrVerified:        40,   // QR scan + selfie approved by admin
  walkinAttendance:  15,   // org-marked walk-in (no selfie required)
  milestone5:       100,   // 5+ verified attendances (qr or walkin)
  milestone10:      200,   // 10+ verified attendances
  // Removed: missionJoin (25) — RSVP/joining alone earns 0 points
  // Removed: missionCompleted (50) — completion bonus removed; higher QR rate is the reward
};

const CIVIC_RANKS = [
  { min: 1000, en: "Lok Nayak",    hi: "लोक नायक" },
  { min: 500,  en: "Jan Sewak",    hi: "जन सेवक" },
  { min: 300,  en: "Karyakarta",   hi: "कार्यकर्ता" },
  { min: 150,  en: "Prabhari",     hi: "प्रभारी" },
  { min: 50,   en: "Sevak",        hi: "सेवक" },
  { min: 0,    en: "Nagarik",      hi: "नागरिक" },
];

const CATEGORY_BADGES = [
  { category: "sanitation",     badge: "🧹" },
  { category: "environment",    badge: "🌱" },
  { category: "education",      badge: "📚" },
  { category: "health",         badge: "🏥" },
  { category: "arts",           badge: "🎨" },
  { category: "infrastructure", badge: "🏗️" },
  { category: "awareness",      badge: "📢" },
];

function getCivicRank(points) {
  return CIVIC_RANKS.find((r) => points >= r.min) || CIVIC_RANKS[CIVIC_RANKS.length - 1];
}

// Compute gamification stats for ALL volunteer profiles in two DB queries.
// Returns a Map: profileId -> { points, missionCount, streak, longestStreak, badges, attended }
function computeAllVolunteerStats() {
  const allParticipations = db.prepare(`
    SELECT vp.volunteer_profile_id, vp.mission_id, vp.created_at, vp.date_label, vp.mission_title,
           vp.checkin_method, vp.attended_at, m.status, m.category
    FROM volunteer_participations vp
    LEFT JOIN missions m ON m.id = vp.mission_id
    ORDER BY vp.volunteer_profile_id, vp.created_at ASC
  `).all();

  // Group by profile
  const byProfile = {};
  allParticipations.forEach((row) => {
    const pid = row.volunteer_profile_id;
    if (!byProfile[pid]) byProfile[pid] = [];
    byProfile[pid].push(row);
  });

  const now = new Date();
  const thisYM  = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevYM  = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, "0")}`;

  const statsMap = new Map();

  Object.entries(byProfile).forEach(([pidStr, rows]) => {
    const pid = Number(pidStr);
    const missionCount    = rows.length;
    const completedCount  = rows.filter((r) => r.status === "completed").length;

    // Verified attendance counts — only these earn points
    // qr + attended_at: admin-approved QR selfie check-in
    // walkin: org-marked present (no selfie required)
    // bypass: admin bulk-added offline participant (e.g. donor who couldn't self-register)
    // qr_new (pending) and plain rsvp (attended_at null) earn 0 attendance points
    const qrVerifiedCount   = rows.filter((r) => r.checkin_method === "qr" && r.attended_at).length;
    const walkinCount       = rows.filter((r) => r.checkin_method === "walkin").length;
    const bypassCount       = rows.filter((r) => r.checkin_method === "bypass").length;
    const totalVerified     = qrVerifiedCount + walkinCount + bypassCount;

    // Points: only attendance counts, not just joining
    let points = POINTS.register
      + qrVerifiedCount * POINTS.qrVerified
      + walkinCount     * POINTS.walkinAttendance
      + bypassCount     * POINTS.walkinAttendance;
    if (totalVerified >= 10) points += POINTS.milestone10;
    else if (totalVerified >= 5) points += POINTS.milestone5;

    // Streak — distinct months sorted
    const months = [...new Set(rows.map((r) => r.created_at.slice(0, 7)))].sort();
    let streak = months.length ? 1 : 0;
    let longestStreak = streak;
    for (let i = 1; i < months.length; i++) {
      const [py, pm] = months[i - 1].split("-").map(Number);
      const [cy, cm] = months[i].split("-").map(Number);
      if ((cy - py) * 12 + (cm - pm) === 1) {
        streak++;
        if (streak > longestStreak) longestStreak = streak;
      } else {
        streak = 1;
      }
    }
    const lastYM = months[months.length - 1] || "";
    const currentStreak = (lastYM === thisYM || lastYM === prevYM) ? streak : 0;

    // Category badges
    const catCount = {};
    rows.forEach((r) => { if (r.category) catCount[r.category] = (catCount[r.category] || 0) + 1; });
    const badges = CATEGORY_BADGES.filter((b) => (catCount[b.category] || 0) >= 2).map((b) => b.badge);
    if (totalVerified >= 5)  badges.push("🏅");
    if (totalVerified >= 10) badges.push("🌟");
    if (currentStreak >= 2) badges.push("🔥");

    // Attended missions — carries its own completion flag and date so the
    // client never has to re-derive "was this one completed?" by fuzzy-
    // matching mission titles against the current missions list (titles can
    // be edited or the mission archived after the volunteer attended it).
    const attended = rows
      .filter((r) => r.mission_title)
      .map((r) => ({
        missionId: r.mission_id,
        title: r.mission_title,
        completed: r.status === "completed",
        pending: r.checkin_method === "qr_new",
        checkedIn: !!r.attended_at,
        checkinMethod: r.checkin_method || "rsvp",
        dateLabel: r.date_label || ""
      }));

    statsMap.set(pid, { points, missionCount, completedCount, verifiedCount: totalVerified, qrVerifiedCount, walkinCount, currentStreak, longestStreak, badges, attended });
  });

  return statsMap;
}

// Build real leaders from volunteer_profiles + computed stats
const AVATAR_COLORS = ["#7C3AED","#059669","#DC2626","#D97706","#0284C7","#9D174D","#065F46","#92400E","#B45309","#1D4ED8"];

function buildRealLeaders() {
  const profiles = db.prepare("SELECT id, name, area FROM volunteer_profiles").all();
  if (!profiles.length) return [];

  const statsMap = computeAllVolunteerStats();

  const enriched = profiles.map((p, idx) => {
    const stats = statsMap.get(p.id) || { points: POINTS.register, missionCount: 0, completedCount: 0, currentStreak: 0, longestStreak: 0, badges: [], attended: [] };
    const words = p.name.trim().split(/\s+/);
    const initials = words.slice(0, 2).map((w) => w[0]?.toUpperCase() || "").join("") || "?";
    const rank = getCivicRank(stats.points);
    return {
      id: p.id,
      name: p.name,
      area: p.area || "—",
      initials,
      color: AVATAR_COLORS[idx % AVATAR_COLORS.length],
      ...stats,
      civicRankEn: rank.en,
      civicRankHi: rank.hi,
    };
  });

  enriched.sort((a, b) => b.points - a.points || b.missionCount - a.missionCount);

  return enriched.slice(0, 10).map((v, idx) => ({
    id:           v.id,
    name:         v.name,
    area:         v.area,
    initials:     v.initials,
    color:        v.color,
    points:       v.points,
    missions:     v.missionCount,
    rank:         idx === 0 ? "🥇" : idx === 1 ? "🥈" : idx === 2 ? "🥉" : String(idx + 1),
    cls:          idx === 0 ? "gold" : idx === 1 ? "silver" : idx === 2 ? "bronze" : "",
    badges:       v.badges,
    attended:     v.attended,
    completedCount: v.completedCount,
    civicRankEn:  v.civicRankEn,
    civicRankHi:  v.civicRankHi,
    streak:       v.currentStreak,
    longestStreak:v.longestStreak,
  }));
}

// Self-service passport lookup: any registered volunteer can fetch their own
// full stats (not just the top 10 shown on the public leaderboard) by
// confirming the name + phone they registered with.
function getMyPassport(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  if (!name || !phone) {
    throw publicError(400, "Enter the name and mobile number you registered with.");
  }
  const profile = findVolunteerProfile(name, phone);
  if (!profile) {
    return { found: false };
  }

  const statsMap = computeAllVolunteerStats();
  const stats = statsMap.get(profile.id) || { points: POINTS.register, missionCount: 0, completedCount: 0, currentStreak: 0, longestStreak: 0, badges: [], attended: [] };
  const rank = getCivicRank(stats.points);

  // Rank this volunteer against ALL volunteers by points, not just the top 10.
  const allProfileIds = db.prepare("SELECT id FROM volunteer_profiles").all().map((r) => r.id);
  const totalVolunteers = allProfileIds.length;
  const sortedByPoints = allProfileIds
    .map((id) => ({ id, points: (statsMap.get(id) || { points: POINTS.register }).points }))
    .sort((a, b) => b.points - a.points);
  const position = sortedByPoints.findIndex((row) => row.id === profile.id) + 1;

  const words = profile.name.trim().split(/\s+/);
  const initials = words.slice(0, 2).map((w) => w[0]?.toUpperCase() || "").join("") || "?";

  return {
    found: true,
    leader: {
      id: profile.id,
      name: profile.name,
      area: profile.area || "—",
      phone: profile.phone,
      initials,
      color: AVATAR_COLORS[profile.id % AVATAR_COLORS.length],
      points: stats.points,
      missions: stats.missionCount,
      completedCount: stats.completedCount,
      verifiedCount: stats.verifiedCount ?? 0,
      qrVerifiedCount: stats.qrVerifiedCount ?? 0,
      walkinCount: stats.walkinCount ?? 0,
      rank: position === 1 ? "🥇" : position === 2 ? "🥈" : position === 3 ? "🥉" : String(position),
      cls: position === 1 ? "gold" : position === 2 ? "silver" : position === 3 ? "bronze" : "",
      badges: stats.badges,
      attended: stats.attended,
      civicRankEn: rank.en,
      civicRankHi: rank.hi,
      streak: stats.currentStreak,
      longestStreak: stats.longestStreak,
      position,
      totalVolunteers,
      memberSince: profile.first_registered_at || "",
      profilePhoto: profile.profile_photo || ""
    }
  };
}

// What a certificate/ID-card QR code resolves to. Public by design (mirrors
// what the leaderboard already shows anyone), but never includes the phone
// number — only the self-service passport lookup above does, and only to
// someone who already knows that phone number.
function getPublicVolunteerVerification(profileId) {
  const profile = db.prepare("SELECT id, name, area, first_registered_at FROM volunteer_profiles WHERE id = ?").get(profileId);
  if (!profile) {
    return { valid: false };
  }
  const statsMap = computeAllVolunteerStats();
  const stats = statsMap.get(profile.id) || { points: POINTS.register, missionCount: 0, completedCount: 0 };
  const rank = getCivicRank(stats.points);
  return {
    valid: true,
    name: profile.name,
    area: profile.area || "",
    points: stats.points,
    missions: stats.missionCount,
    completedCount: stats.completedCount,
    civicRankEn: rank.en,
    civicRankHi: rank.hi,
    memberSince: profile.first_registered_at || ""
  };
}

// Ward vs. Ward: aggregate volunteer_profiles by area
function buildWardLeaderboard() {
  return db.prepare(`
    SELECT
      p.area,
      COUNT(DISTINCT p.id)  AS volunteers,
      COUNT(vp.id)          AS participations
    FROM volunteer_profiles p
    LEFT JOIN volunteer_participations vp ON vp.volunteer_profile_id = p.id
    WHERE p.area != ''
    GROUP BY p.area
    ORDER BY participations DESC, volunteers DESC
    LIMIT 20
  `).all().map((r) => ({ area: r.area, volunteers: r.volunteers, participations: r.participations }));
}

// ── Email helpers ─────────────────────────────────────────────────────────────

let _transporter = null;
function getTransporter() {
  if (!GMAIL_USER || !GMAIL_APP_PASSWORD) return null;
  if (!_transporter) {
    const nodemailer = require("nodemailer");
    _transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD }
    });
  }
  return _transporter;
}

async function sendEmail(to, subject, html) {
  const t = getTransporter();
  if (!t) return false;
  try {
    await t.sendMail({ from: `"JanPrayas Portal" <${GMAIL_USER}>`, to, subject, html });
    return true;
  } catch (err) {
    console.error("[EMAIL] Failed:", to, err.message);
    return false;
  }
}

// Fire-and-forget admin alert — never blocks the HTTP response
function notifyAdmin(subject, html) {
  if (!ADMIN_EMAIL) return;
  sendEmail(ADMIN_EMAIL, subject, adminAlertHtml(subject, html)).catch(() => {});
}

function adminAlertHtml(title, bodyHtml) {
  return `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f4f4f4;padding:20px">
    <div style="background:#1B3A6B;color:#fff;padding:14px 20px;border-radius:8px 8px 0 0">
      <span style="font-size:16px;font-weight:700">JanPrayas Portal</span>
      <span style="font-size:13px;opacity:.8;margin-left:8px">Admin Alert</span>
    </div>
    <div style="background:#fff;padding:24px;border-radius:0 0 8px 8px;border:1px solid #ddd">
      <h2 style="margin:0 0 16px;color:#1B3A6B;font-size:18px">${title}</h2>
      ${bodyHtml}
    </div>
    <p style="color:#aaa;font-size:11px;text-align:center;margin-top:10px">
      ${DISTRICT_NAME} District Administration · JanPrayas Citizen Engagement Platform
    </p>
  </div>`;
}

function newsletterEmailHtml(subject, bodyText) {
  const escaped = bodyText
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\n/g, "<br>");
  return `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
    <div style="background:#FF9933;padding:20px;text-align:center;border-radius:8px 8px 0 0">
      <h1 style="color:#fff;margin:0;font-size:26px;letter-spacing:1px">जनप्रयास · JanPrayas</h1>
      <p style="color:#fff;margin:4px 0 0;font-size:13px;opacity:.9">
        ${DISTRICT_NAME} District · Citizen Engagement Platform
      </p>
    </div>
    <div style="padding:30px;background:#fff;border:1px solid #eee">
      <h2 style="color:#1B3A6B;margin-top:0">${subject}</h2>
      <p style="line-height:1.7;color:#333;font-size:15px">${escaped}</p>
    </div>
    <div style="background:#f9f9f9;padding:16px;text-align:center;font-size:12px;color:#aaa;
                border:1px solid #eee;border-top:none;border-radius:0 0 8px 8px">
      You are receiving this because you subscribed to district updates from JanPrayas.<br>
      ${DISTRICT_NAME} District Administration
    </div>
  </div>`;
}

async function sendNewsletterToAll(subject, bodyText) {
  const rows = db.prepare("SELECT email FROM newsletter_subscribers ORDER BY id").all();
  const emails = rows.map((r) => r.email).filter(Boolean);
  if (!emails.length) return 0;
  const html = newsletterEmailHtml(subject, bodyText);
  const results = await Promise.allSettled(
    emails.map((email) => sendEmail(email, subject, html))
  );
  return results.filter((r) => r.status === "fulfilled" && r.value === true).length;
}

const seedAnnouncements = [
  "Van Mahotsav registrations open - 500 spots available.",
  "Wall Art Competition submissions close on 15 April.",
  "Road Safety Corps waitlist now open.",
  "Earth Day Jal Shakti March route updated."
];

const seedMissions = [
  {
    category: "sanitation",
    ward: "Ward 2",
    emoji: "🧹",
    bg: "linear-gradient(135deg,#FFF3E0,#FFE0B2)",
    title: "Swachh Market Drive",
    desc: "Join the Sunday morning market clean-up with gloves, bags, masks, and disposal support already arranged by the administration.",
    date: "Every Sunday, 7-10 AM",
    location: "Civil Lines Market",
    volunteers: 48,
    total: 60,
    status: "completed",
    coordinator: "Anita Mishra (Municipal Officer)",
    duration: "3 hours",
    age: "16+",
    impact: "6 tonnes of waste removed",
    discussion: [
      { name: "Ramesh K.", text: "Do we need to bring our own gloves?", time: "2 days ago" },
      { name: "Admin", text: "No. All equipment is provided at the venue.", time: "1 day ago" },
      { name: "Preethi V.", text: "See everyone on Sunday.", time: "5 hours ago" }
    ]
  },
  {
    category: "arts",
    ward: "Ward 1",
    emoji: "🎨",
    bg: "linear-gradient(135deg,#F3E5F5,#E1BEE7)",
    title: "Wall Art Competition 2026",
    desc: "Paint district boundary walls on themes of national pride, local culture, and civic responsibility. Winning pieces get district recognition.",
    date: "15 Apr 2026",
    location: "MG Road and Station Road",
    volunteers: 72,
    total: 80,
    status: "completed",
    coordinator: "Rahul Gupta (Culture Department)",
    duration: "1 full day",
    age: "All ages",
    impact: "2.4 km of walls beautified",
    discussion: [
      { name: "Ananya S.", text: "Can we use spray paint or only brushes?", time: "3 days ago" },
      { name: "Admin", text: "Both are allowed. Please bring your own supplies.", time: "2 days ago" }
    ]
  },
  {
    category: "environment",
    ward: "Ward 3",
    emoji: "🌳",
    bg: "linear-gradient(135deg,#E8F5E9,#C8E6C9)",
    title: "Van Mahotsav - Plant 1,000 Trees",
    desc: "District-wide plantation campaign across schools, roadsides, parks, and panchayat sites. Saplings and guidance are arranged centrally.",
    date: "20 Apr 2026",
    location: "District-wide (12 sites)",
    volunteers: 320,
    total: 500,
    status: "open",
    coordinator: "Forest Department",
    duration: "Full day",
    age: "14+",
    impact: "840 trees planted so far",
    discussion: [
      { name: "Deepak M.", text: "Which site is nearest to Sector 4?", time: "1 day ago" },
      { name: "Admin", text: "Site 7 at Sector 4 Park. Report at 7 AM.", time: "20 hours ago" }
    ]
  },
  {
    category: "awareness",
    ward: "Ward 1",
    emoji: "🚦",
    bg: "linear-gradient(135deg,#FFF8E1,#FFECB3)",
    title: "Road Safety Volunteer Corps",
    desc: "Support traffic police during peak hours at key intersections, promote school-zone discipline, and guide pedestrians safely.",
    date: "Mon-Sat, 8-10 AM",
    location: "12 major intersections",
    volunteers: 100,
    total: 100,
    status: "full",
    coordinator: "Traffic Police District HQ",
    duration: "2 hours / day",
    age: "18+",
    impact: "40% fewer violations in active zones",
    discussion: [
      { name: "Sunita B.", text: "What if it rains?", time: "4 days ago" },
      { name: "Admin", text: "The drive continues unless there is a storm warning.", time: "3 days ago" }
    ]
  },
  {
    category: "education",
    ward: "Ward 4",
    emoji: "📚",
    bg: "linear-gradient(135deg,#E3F2FD,#BBDEFB)",
    title: "Padh Aage - Evening Classes",
    desc: "Teach children aged 8-14 in weekday evening classes. Volunteers can contribute in language, maths, science, or life skills.",
    date: "Mon, Wed, Fri - 5-7 PM",
    location: "Community Hall, Sector 4",
    volunteers: 22,
    total: 30,
    status: "open",
    coordinator: "Dr. Sunita Rao",
    duration: "2 hours / session",
    age: "18+",
    impact: "86 children enrolled",
    discussion: [
      { name: "Deepak M.", text: "I can teach basic computer skills.", time: "2 days ago" },
      { name: "Dr. Sunita Rao", text: "That would be wonderful. Please register.", time: "1 day ago" }
    ]
  },
  {
    category: "awareness",
    ward: "Ward 5",
    emoji: "💧",
    bg: "linear-gradient(135deg,#E1F5FE,#B3E5FC)",
    title: "Jal Shakti Awareness March",
    desc: "Join the Earth Day march on water conservation, rainwater harvesting, plastic reduction, and protection of local water bodies.",
    date: "22 Apr 2026 (Earth Day)",
    location: "Starting: Collectorate Gate",
    volunteers: 120,
    total: 200,
    status: "upcoming",
    coordinator: "Water Department and NGO Network",
    duration: "Half day",
    age: "All ages",
    impact: "5,000+ citizens expected",
    discussion: [
      { name: "NCC Cadet", text: "Can our battalion join as a group?", time: "1 day ago" },
      { name: "Admin", text: "Absolutely. Group registrations are welcome.", time: "18 hours ago" }
    ]
  }
];

const seedFunds = [
  { missionId: 1, title: "Swachh Drive", emoji: "🧹", color: "#FF9933", target: 50000, raised: 32400, donors: 186, daysLeft: 12 },
  { missionId: 3, title: "Van Mahotsav", emoji: "🌳", color: "#138808", target: 100000, raised: 71200, donors: 341, daysLeft: 8 },
  { missionId: 2, title: "Wall Art", emoji: "🎨", color: "#7C3AED", target: 30000, raised: 18600, donors: 94, daysLeft: 15 },
  { missionId: 5, title: "Padh Aage", emoji: "📚", color: "#0284C7", target: 40000, raised: 11000, donors: 53, daysLeft: 20 }
];

const seedStories = [
  {
    contributor: "Ananya S.",
    initials: "AS",
    color: "#7C3AED",
    role: "Teacher and Volunteer",
    title: "Painting hope on blank walls",
    story: "I coordinated 40 student artists over two weekends. The station road mural now greets thousands daily with messages of pride and civic responsibility.",
    bg: "linear-gradient(135deg,#EDE9FE,#C4B5FD)",
    emoji: "🎨",
    tags: ["Arts", "Youth", "District Winner"],
    likes: 45,
    comments: [
      { name: "District Admin", text: "A beautiful example of citizen-led place making.", time: "2 days ago" }
    ],
    imageUrl: ""
  },
  {
    contributor: "Ramesh K.",
    initials: "RK",
    color: "#059669",
    role: "Retired Banker",
    title: "Planting trees and building ownership",
    story: "At 62, I planted 18 saplings in one day and now water them every week. The mission made me feel useful, healthy, and connected to my ward again.",
    bg: "linear-gradient(135deg,#D1FAE5,#A7F3D0)",
    emoji: "🌱",
    tags: ["Environment", "Senior Volunteer"],
    likes: 62,
    comments: [
      { name: "Meera", text: "This inspired my father to join too.", time: "1 day ago" }
    ],
    imageUrl: ""
  },
  {
    contributor: "Preethi V.",
    initials: "PV",
    color: "#DC2626",
    role: "Medical Student",
    title: "Sunday mornings with purpose",
    story: "The Swachh Market Drive has become my weekly meditation. We cleaned the market, but more importantly, we changed how people treat shared spaces.",
    bg: "linear-gradient(135deg,#FEE2E2,#FECACA)",
    emoji: "🧹",
    tags: ["Sanitation", "Consistency"],
    likes: 31,
    comments: [],
    imageUrl: ""
  },
  {
    contributor: "Deepak M.",
    initials: "DM",
    color: "#D97706",
    role: "Software Engineer",
    title: "Teaching beyond textbooks",
    story: "I joined Padh Aage to teach English but ended up introducing Scratch to a group of curious children. Two now want to become engineers.",
    bg: "linear-gradient(135deg,#FEF3C7,#FDE68A)",
    emoji: "💡",
    tags: ["Education", "Tech Skills"],
    likes: 78,
    comments: [
      { name: "Sunita Rao", text: "The children talk about your class every week.", time: "8 hours ago" }
    ],
    imageUrl: ""
  },
  {
    contributor: "Sunita B.",
    initials: "SB",
    color: "#0284C7",
    role: "Homemaker and Safety Advocate",
    title: "Intersections are safer now",
    story: "Standing at a junction felt daunting at first, but violation numbers dropped in our zone and parents started thanking the volunteer team personally.",
    bg: "linear-gradient(135deg,#DBEAFE,#BFDBFE)",
    emoji: "🚦",
    tags: ["Awareness", "Road Safety"],
    likes: 29,
    comments: [],
    imageUrl: ""
  },
  {
    contributor: "NCC Battalion 7",
    initials: "NCC",
    color: "#065F46",
    role: "Group Volunteer Team",
    title: "A river bank clean-up that shifted habits",
    story: "Our battalion removed plastic from the river edge in four hours. The bigger success was convincing nearby households to start waste segregation.",
    bg: "linear-gradient(135deg,#D1FAE5,#6EE7B7)",
    emoji: "🏞️",
    tags: ["Group Effort", "Environment"],
    likes: 54,
    comments: [],
    imageUrl: ""
  }
];

const seedLeaders = [
  {
    name: "Ananya Srivastava",
    area: "Civil Lines",
    initials: "AS",
    color: "#7C3AED",
    points: 920,
    missions: 14,
    rank: "🥇",
    cls: "gold",
    badges: ["🌱", "🏅", "🌟", "🎨"],
    attended: ["Wall Art Competition", "Van Mahotsav", "Padh Aage", "Swachh Market Drive"]
  },
  {
    name: "Ramesh Kumar",
    area: "Sector 3",
    initials: "RK",
    color: "#059669",
    points: 840,
    missions: 11,
    rank: "🥈",
    cls: "silver",
    badges: ["🌱", "🏅", "🌟", "🌳"],
    attended: ["Van Mahotsav", "Jal Shakti March", "Swachh Market Drive"]
  },
  {
    name: "Preethi Verma",
    area: "Station Road",
    initials: "PV",
    color: "#DC2626",
    points: 790,
    missions: 10,
    rank: "🥉",
    cls: "bronze",
    badges: ["🌱", "🏅", "🌟", "🧹"],
    attended: ["Swachh Market Drive", "Van Mahotsav", "Padh Aage"]
  },
  {
    name: "Deepak Mehta",
    area: "Sector 4",
    initials: "DM",
    color: "#D97706",
    points: 680,
    missions: 8,
    rank: "4",
    cls: "",
    badges: ["🌱", "🏅", "📚"],
    attended: ["Padh Aage", "Wall Art Competition"]
  }
];

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// Startup volume/path sanity check — visible in Railway logs
const DB_EXISTS_AT_BOOT = fs.existsSync(DB_PATH);
console.log(`[BOOT] DB path: ${DB_PATH} | exists: ${DB_EXISTS_AT_BOOT} | dir: ${path.dirname(DB_PATH)}`);

const SERVER_START_TIME = Date.now();

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=NORMAL;
  PRAGMA cache_size=-20000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS missions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    ward TEXT NOT NULL,
    emoji TEXT NOT NULL,
    bg TEXT NOT NULL,
    title TEXT NOT NULL,
    desc TEXT NOT NULL,
    date TEXT NOT NULL,
    location TEXT NOT NULL,
    volunteers INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'admin',
    approval_status TEXT NOT NULL DEFAULT 'approved',
    host_name TEXT NOT NULL DEFAULT '',
    host_phone TEXT NOT NULL DEFAULT '',
    host_email TEXT NOT NULL DEFAULT '',
    nodal_department TEXT NOT NULL DEFAULT '',
    is_demo INTEGER NOT NULL DEFAULT 0,
    coordinator TEXT NOT NULL,
    duration TEXT NOT NULL,
    age TEXT NOT NULL,
    impact TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS mission_discussions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    time_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS funds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id INTEGER REFERENCES missions(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    emoji TEXT NOT NULL,
    color TEXT NOT NULL,
    target INTEGER NOT NULL,
    raised INTEGER NOT NULL DEFAULT 0,
    donors INTEGER NOT NULL DEFAULT 0,
    days_left INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS stories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contributor TEXT NOT NULL,
    initials TEXT NOT NULL,
    color TEXT NOT NULL,
    role TEXT NOT NULL,
    title TEXT NOT NULL,
    story TEXT NOT NULL,
    bg TEXT NOT NULL,
    emoji TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    likes INTEGER NOT NULL DEFAULT 0,
    image_url TEXT NOT NULL DEFAULT '',
    is_demo INTEGER NOT NULL DEFAULT 0,
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS story_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    time_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS leaders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    area TEXT NOT NULL,
    initials TEXT NOT NULL,
    color TEXT NOT NULL,
    points INTEGER NOT NULL,
    missions INTEGER NOT NULL,
    rank_label TEXT NOT NULL,
    cls TEXT NOT NULL,
    badges_json TEXT NOT NULL,
    attended_json TEXT NOT NULL,
    is_demo INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS volunteers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    area TEXT NOT NULL DEFAULT '',
    occupation TEXT NOT NULL DEFAULT '',
    availability TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    skills_json TEXT NOT NULL,
    mission TEXT NOT NULL DEFAULT '',
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS volunteer_profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    normalized_phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    area TEXT NOT NULL DEFAULT '',
    occupation TEXT NOT NULL DEFAULT '',
    availability TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    skills_json TEXT NOT NULL,
    first_registered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_active_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS volunteer_participations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    volunteer_profile_id INTEGER NOT NULL REFERENCES volunteer_profiles(id) ON DELETE CASCADE,
    mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    mission_title TEXT NOT NULL,
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(volunteer_profile_id, mission_id)
  );

  CREATE TABLE IF NOT EXISTS sponsors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company TEXT NOT NULL,
    contact TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL,
    tier TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fund_id INTEGER NOT NULL REFERENCES funds(id) ON DELETE CASCADE,
    donor_name TEXT NOT NULL,
    donor_phone TEXT NOT NULL DEFAULT '',
    donor_email TEXT NOT NULL DEFAULT '',
    anonymous INTEGER NOT NULL DEFAULT 0,
    amount INTEGER NOT NULL,
    preferred_mode TEXT NOT NULL DEFAULT 'cash',
    payment_method TEXT NOT NULL,
    transaction_reference TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    verified_at TEXT,
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS newsletter_subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS in_kind_donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    area TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'other',
    description TEXT NOT NULL,
    pickup TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS admin_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL DEFAULT '',
    target_id INTEGER,
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS mission_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
    volunteer_phone TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
    comment TEXT NOT NULL DEFAULT '',
    date_label TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(mission_id, volunteer_phone)
  );

  CREATE TABLE IF NOT EXISTS admin_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'coordinator',
    scope_ward TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TEXT
  );
`);

try {
  db.exec("ALTER TABLE donations ADD COLUMN donor_phone TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE donations ADD COLUMN donor_email TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE donations ADD COLUMN preferred_mode TEXT NOT NULL DEFAULT 'cash'");
} catch (error) {}
try {
  db.exec("ALTER TABLE announcements ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN source_type TEXT NOT NULL DEFAULT 'admin'");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'approved'");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN host_name TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN host_phone TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN host_email TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN nodal_department TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE stories ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE leaders ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN outcome_note TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN actual_turnout INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN photo_url TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN archived_at TEXT");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN check_in_code TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE volunteer_participations ADD COLUMN attended_at TEXT");
} catch (error) {}
try {
  db.exec("ALTER TABLE volunteer_participations ADD COLUMN selfie_photo TEXT");
} catch (error) {}
try {
  db.exec("ALTER TABLE volunteer_participations ADD COLUMN checkin_method TEXT NOT NULL DEFAULT 'qr'");
} catch (error) {}
try {
  db.exec("ALTER TABLE volunteer_participations ADD COLUMN gps_lat REAL");
} catch (error) {}
try {
  db.exec("ALTER TABLE volunteer_participations ADD COLUMN gps_lng REAL");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN completion_requested INTEGER NOT NULL DEFAULT 0");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN completion_requested_by TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN completion_requested_note TEXT NOT NULL DEFAULT ''");
} catch (error) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mission_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mission_id INTEGER NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
      photo_data TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      uploaded_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN host_type TEXT NOT NULL DEFAULT 'individual'");
} catch (error) {}
try {
  db.exec("ALTER TABLE missions ADD COLUMN org_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL");
} catch (error) {}
try { db.exec("ALTER TABLE missions ADD COLUMN ai_flag TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN ai_flag_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN ai_attendance_flag TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN ai_attendance_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE story_comments ADD COLUMN ai_hidden INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE story_comments ADD COLUMN ai_flag_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE mission_discussions ADD COLUMN ai_hidden INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE mission_discussions ADD COLUMN ai_flag_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE organization_comments ADD COLUMN ai_hidden INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE organization_comments ADD COLUMN ai_flag_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN ai_recommendation TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN ai_recommendation_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN poster_ai_tries INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE volunteer_profiles ADD COLUMN civic_orgs TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_delete INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_manage_settings INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE admin_audit_log ADD COLUMN actor_username TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE admin_audit_log ADD COLUMN actor_name TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_approve_missions INTEGER NOT NULL DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_manage_orgs INTEGER NOT NULL DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_post_announcements INTEGER NOT NULL DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_export_data INTEGER NOT NULL DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE volunteer_participations ADD COLUMN ai_flag TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE admin_users ADD COLUMN can_float_missions INTEGER NOT NULL DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN password_hint TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN description TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE volunteer_profiles ADD COLUMN profile_photo TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'comment',
      message TEXT NOT NULL,
      photo1 TEXT NOT NULL DEFAULT '',
      photo2 TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch(e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      week_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN date_start TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN date_end TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN reset_token TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE organizations ADD COLUMN reset_token_at TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_requested_phone TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_activity_summary TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_closure_photos TEXT NOT NULL DEFAULT '[]'"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_returned_comment TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_returned_at TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE missions ADD COLUMN completion_returned_by TEXT NOT NULL DEFAULT ''"); } catch(e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_type TEXT NOT NULL DEFAULT 'volunteer',
      recipient_phone TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      mission_id INTEGER,
      read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
    )
  `);
} catch(e) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      join_link TEXT NOT NULL DEFAULT '',
      contact_phone TEXT NOT NULL DEFAULT '',
      contact_email TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch (error) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organization_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      photo_data TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch (error) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS story_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
      photo_data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch (error) {}
try {
  db.exec(`
    CREATE TABLE IF NOT EXISTS organization_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      is_volunteer INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
} catch (error) {}

try { db.exec(`CREATE TABLE IF NOT EXISTS ai_auto_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_type TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  item_label TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL,
  reasoning TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
)`); } catch(e) {}

try { db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  reference_id INTEGER,
  message TEXT NOT NULL,
  recipients TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
)`); } catch(e) {}

try { db.exec("ALTER TABLE announcements ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'"); } catch(e) {}
try { db.exec("ALTER TABLE announcements ADD COLUMN source_id INTEGER NOT NULL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE stories ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'"); } catch(e) {}

// ── AI Moderation ─────────────────────────────────────────────────────────────

async function callClaude(system, user, maxTokens = 256) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.1 }
        })
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const match = text.match(/\{[\s\S]*?\}/);
    return match ? JSON.parse(match[0]) : null;
  } catch (e) {
    console.error("[AI] callGemini error:", e.message);
    return null;
  }
}

async function callGeminiRaw(system, user, maxTokens = 300) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.75 }
        })
      }
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error(`[AI] callGeminiRaw HTTP ${res.status}:`, errBody.slice(0, 300));
      return null;
    }
    const data = await res.json();
    return (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
  } catch (e) {
    console.error("[AI] callGeminiRaw error:", e.message);
    return null;
  }
}

// Calls Gemini with an image + text prompt. Returns parsed JSON or null.
async function callGeminiVision(imageDataUrl, prompt, maxTokens = 100) {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) return null;
  const m = imageDataUrl.match(/^data:(image\/[a-zA-Z+]+);base64,(.+)$/);
  if (!m) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [
            { inlineData: { mimeType: m[1], data: m[2] } },
            { text: prompt }
          ]}],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.1 }
        })
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
    const match = text.match(/\{[\s\S]*?\}/);
    return match ? JSON.parse(match[0]) : null;
  } catch (e) {
    console.error("[AI] callGeminiVision error:", e.message);
    return null;
  }
}

// Fire-and-forget: run AI selfie check after check-in is stored, update ai_flag.
function analyzeCheckinSelfieAsync(participationId, selfieDataUrl) {
  setImmediate(async () => {
    try {
      const result = await callGeminiVision(
        selfieDataUrl,
        `This is a volunteer check-in selfie from a civic engagement app. Respond ONLY with JSON: {"flag":"ok"|"dark"|"no_face"|"suspicious","note":"brief reason (max 10 words)"}. Use "ok" if it clearly shows a real person's face. Use "dark" if the photo is very dark or black. Use "no_face" if no human face is visible. Use "suspicious" if it appears to be a screenshot, printed photo, or otherwise fake.`
      );
      if (!result) return;
      const allowed = ["ok", "dark", "no_face", "suspicious"];
      const flag = allowed.includes(result.flag) ? result.flag : "ok";
      db.prepare("UPDATE volunteer_participations SET ai_flag = ? WHERE id = ?").run(flag, participationId);
    } catch (e) {
      console.error("[AI] selfie analyze error:", e.message);
    }
  });
}

// Parses "4 September 2026, 9:00 AM – 12:00 PM" into a Date for the start time.
// Returns null if the string doesn't match.
function parseMissionStart(dateStr) {
  if (!dateStr) return null;
  const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  const m = String(dateStr).match(/^(\d{1,2})\s+(\w+)\s+(\d{4}),\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return null;
  const monthIdx = MONTHS.indexOf(m[2]);
  if (monthIdx === -1) return null;
  let hour = Number(m[4]) % 12;
  if (/pm/i.test(m[6])) hour += 12;
  // Stored times are IST (UTC+5:30). Convert to UTC so comparison with new Date() is correct
  // regardless of the server's local timezone (Railway runs UTC).
  return new Date(Date.UTC(Number(m[3]), monthIdx, Number(m[1]), hour, Number(m[5])) - 330 * 60 * 1000);
}

async function generatePosterText(title, category, date, venue, lang) {
  const isHi = lang === "hi";
  const sys = isHi
    ? `आप जिला धमतरी, छत्तीसगढ़ के JanPrayas नागरिक जुड़ाव मंच के लिए एक रचनात्मक कॉपीराइटर हैं। आपका काम है सरकारी / नागरिक कार्यक्रम के लिए एक आकर्षक पोस्टर टेक्स्ट लिखना। सिर्फ JSON लौटाएं, कोई अतिरिक्त टेक्स्ट नहीं।`
    : `You are a creative copywriter for JanPrayas, the citizen engagement platform of District Dhamtari, Chhattisgarh, India. Write compelling, motivating poster text for civic events. Return ONLY valid JSON, nothing else.`;
  const prompt = isHi
    ? `कार्यक्रम: ${title}\nश्रेणी: ${category}\nतिथि: ${date}\nस्थान: ${venue}\n\nJSON लौटाएं: {"tagline":"एक पंक्ति में प्रेरणादायक नारा (15 शब्द से कम)","description":"2 वाक्यों में इस कार्यक्रम का उद्देश्य और नागरिकों से अपील","cta":"भाग लेने के लिए एक शक्तिशाली आह्वान (10 शब्द से कम)"}`
    : `Event: ${title}\nCategory: ${category}\nDate: ${date}\nVenue: ${venue}\n\nReturn JSON: {"tagline":"One inspiring slogan under 12 words","description":"2 sentences on the event purpose and why citizens should join","cta":"A powerful call-to-action under 8 words"}`;
  const raw = await callGeminiRaw(sys, prompt, 250);
  if (!raw) return null;
  try {
    const match = raw.match(/\{[\s\S]*?\}/);
    return match ? JSON.parse(match[0]) : null;
  } catch { return null; }
}

function moderateMissionAsync(missionId) {
  setImmediate(async () => {
    const mission = db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId);
    if (!mission) return;
    const result = await callClaude(
      `You are a content moderator for JanPrayas, a citizen engagement portal for Dhamtari district, Chhattisgarh, India. Review mission proposals for legitimacy. Respond ONLY with JSON: {"decision":"approve"|"reject","reason":"1-2 sentence explanation"}. APPROVE all genuine civic or community activities — plantation, Swachhata, health camps, education, cultural events, sports, awareness drives, tree planting, blood donation, cleanliness drives, digital literacy, skill training, welfare camps, heritage walks, or any plausible community activity. Be very generous: approve even if the description is brief or the details are incomplete, as long as the activity is a real civic purpose and not spam. REJECT only clear spam, commercial promotions, product advertisements, completely unrelated content, or pure gibberish with no discernible civic purpose.`,
      `Title: ${mission.title}\nDescription: ${mission.desc}\nCategory: ${mission.category}\nLocation: ${mission.location}, ${mission.ward}\nDate: ${mission.date}\nDuration: ${mission.duration}\nSlots: ${mission.total}\nHost: ${mission.host_name} (${mission.host_type})\nPhone: ${mission.host_phone}\nEmail: ${mission.host_email}`
    );
    if (!result) return;
    const { decision, reason } = result;
    if (mission.approval_status === "pending") {
      if (decision === "approve") {
        db.prepare("UPDATE missions SET approval_status='approved', ai_flag='ok', ai_flag_reason=? WHERE id=?").run(reason, missionId);
        try { ensureCheckInCode(missionId); } catch(e) {}
      } else if (decision === "reject") {
        db.prepare("UPDATE missions SET approval_status='rejected', ai_flag='rejected', ai_flag_reason=? WHERE id=?").run(reason, missionId);
      } else {
        // Anything other than explicit reject → approve (liberal policy)
        db.prepare("UPDATE missions SET approval_status='approved', ai_flag='ok', ai_flag_reason=? WHERE id=?").run(reason, missionId);
        try { ensureCheckInCode(missionId); } catch(e) {}
      }
    } else {
      // Already approved — just tag for info without changing approval
      db.prepare("UPDATE missions SET ai_flag=?, ai_flag_reason=? WHERE id=?").run(decision === "approve" ? "ok" : "flagged", reason, missionId);
    }
  });
}

function moderateCommentAsync(table, idField, rowId, name, text) {
  setImmediate(async () => {
    const result = await callClaude(
      `You moderate comments on a civic engagement platform in Dhamtari, India. Respond ONLY with JSON: {"decision":"ok"|"hide","reason":"brief reason"}. HIDE only clear spam, promotional links, abusive language, or completely irrelevant content. OK for genuine community feedback, even if critical.`,
      `Name: ${name}\nComment: ${text}`
    );
    if (!result || result.decision !== "hide") return;
    db.prepare(`UPDATE ${table} SET ai_hidden=1, ai_flag_reason=? WHERE ${idField}=?`).run(result.reason, rowId);
  });
}

function recommendOrgAsync(orgId) {
  setImmediate(async () => {
    const org = db.prepare("SELECT * FROM organizations WHERE id=?").get(orgId);
    if (!org) return;
    const result = await callClaude(
      `You review NGO/organization registrations for a civic platform in Dhamtari district, Chhattisgarh, India. Respond ONLY with JSON: {"recommendation":"approve"|"review"|"suspicious","reason":"1-2 sentences"}. APPROVE if description coherently describes genuine civic or social work with real-sounding contact details. REVIEW if description is thin but not obviously fake. SUSPICIOUS if no real description, copy-paste boilerplate, or shows spam patterns.`,
      `Name: ${org.name}\nUsername: ${org.username}\nDescription: ${org.description}\nPhone: ${org.contact_phone}\nEmail: ${org.contact_email}\nWebsite: ${org.join_link}`
    );
    if (!result) return;
    db.prepare("UPDATE organizations SET ai_recommendation=?, ai_recommendation_reason=? WHERE id=?")
      .run(result.recommendation, result.reason, orgId);
  });
}

function flagAttendanceAsync(missionId) {
  setImmediate(async () => {
    const mission = db.prepare("SELECT * FROM missions WHERE id=?").get(missionId);
    if (!mission) return;
    const photoCount = db.prepare("SELECT COUNT(*) AS n FROM mission_photos WHERE mission_id=?").get(missionId).n;
    const turnoutRatio = mission.total > 0 ? (mission.actual_turnout / mission.total).toFixed(2) : "unknown";
    const result = await callClaude(
      `You are reviewing attendance figures for a completed civic mission in Dhamtari district, Chhattisgarh, India. Evaluate holistically — large turnouts are normal for health camps, gram sabhas, public rallies, and cultural events; smaller ones are expected for plantation drives, cleanups, or skill workshops. Do NOT flag based on absolute numbers alone. Look for genuine inconsistencies: turnout far exceeding registered slots with no explanation, a very large crowd reported for a 1-hour niche workshop, or a claim of 500+ attendees with zero photos uploaded. Respond ONLY with JSON: {"flag":"ok"|"flagged","reason":"1-2 sentences"}`,
      `Title: ${mission.title}\nDescription: ${mission.desc}\nCategory: ${mission.category}\nLocation: ${mission.location}, ${mission.ward}\nDuration: ${mission.duration}\nRegistered Slots: ${mission.total}\nActual Turnout: ${mission.actual_turnout}\nTurnout/Slots Ratio: ${turnoutRatio}\nPhotos Uploaded: ${photoCount}\nOutcome Note: ${mission.outcome_note || "None"}`
    );
    if (!result) return;
    db.prepare("UPDATE missions SET ai_attendance_flag=?, ai_attendance_reason=? WHERE id=?")
      .run(result.flag, result.reason, missionId);
  });
}

function getAiQueue() {
  const flaggedMissions = db.prepare(`
    SELECT id, title, date, location, ward, host_name, host_type, total, approval_status,
           ai_flag, ai_flag_reason, source_type, created_at
    FROM missions WHERE ai_flag IN ('flagged','rejected') AND archived_at IS NULL
    ORDER BY created_at DESC LIMIT 50
  `).all();

  const hiddenStoryComments = db.prepare(`
    SELECT sc.id, sc.name, sc.text, sc.ai_flag_reason, sc.created_at, s.title AS parent_title
    FROM story_comments sc JOIN stories s ON s.id=sc.story_id
    WHERE sc.ai_hidden=1 ORDER BY sc.created_at DESC LIMIT 30
  `).all().map(r => ({ ...r, commentType: "story_comment" }));

  const hiddenDiscussions = db.prepare(`
    SELECT md.id, md.name, md.text, md.ai_flag_reason, md.created_at, m.title AS parent_title
    FROM mission_discussions md JOIN missions m ON m.id=md.mission_id
    WHERE md.ai_hidden=1 ORDER BY md.created_at DESC LIMIT 30
  `).all().map(r => ({ ...r, commentType: "mission_discussion" }));

  const hiddenOrgComments = db.prepare(`
    SELECT oc.id, oc.name, oc.text, oc.ai_flag_reason, oc.created_at, o.name AS parent_title
    FROM organization_comments oc JOIN organizations o ON o.id=oc.organization_id
    WHERE oc.ai_hidden=1 ORDER BY oc.created_at DESC LIMIT 30
  `).all().map(r => ({ ...r, commentType: "org_comment" }));

  const orgsWithRecommendation = db.prepare(`
    SELECT id, name, username, description, contact_phone, contact_email, status,
           ai_recommendation, ai_recommendation_reason, created_at
    FROM organizations WHERE ai_recommendation IS NOT NULL AND status='pending'
    ORDER BY created_at DESC LIMIT 20
  `).all();

  const orgsAwaitingReview = db.prepare(`
    SELECT id, name, username, contact_phone, contact_email, status, created_at
    FROM organizations WHERE status='pending' AND (ai_recommendation IS NULL OR ai_recommendation='')
    ORDER BY created_at ASC LIMIT 20
  `).all().map(o => ({ ...o, ai_recommendation: null, ai_recommendation_reason: "No AI review yet — pending manual approval.", needs_review: true }));

  const orgIdsSeen = new Set(orgsWithRecommendation.map(o => o.id));
  const allPendingOrgs = [...orgsWithRecommendation, ...orgsAwaitingReview.filter(o => !orgIdsSeen.has(o.id))];

  const attendanceFlags = db.prepare(`
    SELECT id, title, date, location, ward, actual_turnout, total, category,
           ai_attendance_flag, ai_attendance_reason
    FROM missions WHERE ai_attendance_flag='flagged'
    ORDER BY created_at DESC LIMIT 20
  `).all();

  return { flaggedMissions, hiddenComments: [...hiddenStoryComments, ...hiddenDiscussions, ...hiddenOrgComments], orgsWithRecommendation: allPendingOrgs, attendanceFlags };
}

function handleAiQueueAction(body, admin) {
  const { actionType, id, action, commentType } = body;
  if (actionType === "mission") {
    if (action === "approve") {
      db.prepare("UPDATE missions SET approval_status='approved', ai_flag='ok' WHERE id=?").run(id);
      try { ensureCheckInCode(id); } catch(e) {}
      writeAuditLog("ai_queue_approve", "mission", id, `Mission approved from AI queue by ${admin.name}`);
    } else if (action === "reject") {
      db.prepare("UPDATE missions SET approval_status='rejected', ai_flag='rejected' WHERE id=?").run(id);
      writeAuditLog("ai_queue_reject", "mission", id, `Mission rejected from AI queue by ${admin.name}`);
    } else if (action === "dismiss") {
      db.prepare("UPDATE missions SET ai_flag='ok' WHERE id=?").run(id);
    }
  } else if (actionType === "comment") {
    const tableMap = { story_comment: "story_comments", mission_discussion: "mission_discussions", org_comment: "organization_comments" };
    const table = tableMap[commentType];
    if (!table) throw publicError(400, "Unknown comment type.");
    if (action === "restore") {
      db.prepare(`UPDATE ${table} SET ai_hidden=0 WHERE id=?`).run(id);
    } else if (action === "delete") {
      db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
    }
    writeAuditLog(`ai_queue_${action}_comment`, "comment", id, `${commentType} #${id} ${action}d from AI queue by ${admin.name}`);
  } else if (actionType === "org") {
    if (action === "dismiss") {
      db.prepare("UPDATE organizations SET ai_recommendation=NULL, ai_recommendation_reason=NULL WHERE id=?").run(id);
    }
  } else if (actionType === "attendance") {
    if (action === "clear") {
      db.prepare("UPDATE missions SET ai_attendance_flag='ok' WHERE id=?").run(id);
    } else if (action === "confirm") {
      db.prepare("UPDATE missions SET ai_attendance_flag='confirmed_suspicious' WHERE id=?").run(id);
      writeAuditLog("ai_queue_confirm_attendance_flag", "mission", id, `Attendance flag confirmed by ${admin.name}`);
    }
  }
  return { ok: true };
}

seedDatabase();
migrateLegacyDemoRecords();
migrateVolunteerRegistry();
migrateCheckInCodes();
seedAdminUsers();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  // Stashed for sendJson / static helpers (compression + ETag revalidation).
  res._acceptEncoding = req.headers["accept-encoding"] || "";
  res._ifNoneMatch = req.headers["if-none-match"] || "";
  // Any write may change bootstrap data; drop the cached payload so the next
  // bootstrap fetch rebuilds it. Background-timer writes are bounded by TTL.
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    invalidateBootstrapCache();
  }

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    if (url.pathname === "/health") {
      let dbOk = false;
      let dbStats = {};
      try {
        db.prepare("SELECT 1").get();
        dbOk = true;
        dbStats = {
          volunteers: db.prepare("SELECT COUNT(*) AS n FROM volunteer_profiles").get().n,
          missions: db.prepare("SELECT COUNT(*) AS n FROM missions WHERE archived_at IS NULL").get().n,
          participations: db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations").get().n,
          dbPath: DB_PATH,
        };
      } catch (e) { dbStats = { error: e.message }; }
      return sendJson(res, dbOk ? 200 : 503, {
        ok: dbOk,
        dbOk,
        uptimeSeconds: Math.floor((Date.now() - SERVER_START_TIME) / 1000),
        ...dbStats
      });
    }

    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      const isAdmin = Boolean(tryGetAdmin(req));
      const { body, etag } = getBootstrapResponse(isAdmin);
      return sendJsonBuffer(res, 200, body, {
        etag,
        // Admin payload contains check-in codes: never shared-cache it.
        cacheControl: isAdmin ? "private, no-cache" : "no-cache"
      });
    }

    // ── Photo serving ──────────────────────────────────────────────────────
    // Decodes a stored base64 data URL and serves it as a real image so
    // browsers/CDNs cache it instead of re-downloading it inside bootstrap
    // on every visit. These photos were already shipped to every anonymous
    // bootstrap caller, so this exposes nothing new.
    const photoRoute = req.method === "GET" && url.pathname.match(
      /^\/api\/photos\/(mission|story|org|volunteer|mission-cover|story-cover)\/(\d+)$/
    );
    const closureRoute = req.method === "GET" && url.pathname.match(
      /^\/api\/photos\/closure\/(\d+)\/(\d+)$/
    );
    if (photoRoute || closureRoute) {
      const dataUrl = closureRoute
        ? getClosurePhotoDataUrl(Number(closureRoute[1]), Number(closureRoute[2]))
        : getStoredPhotoDataUrl(photoRoute[1], Number(photoRoute[2]));
      const match = typeof dataUrl === "string" && dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
      if (!match) {
        return sendJson(res, 404, { error: "Photo not found." });
      }
      const buf = Buffer.from(match[2], "base64");
      const etag = makeEtag(buf);
      const headers = {
        "Content-Type": match[1].toLowerCase(),
        "Cache-Control": "public, max-age=31536000, immutable",
        ETag: etag,
        ...securityHeaders()
      };
      if (etagMatches(res, etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      headers["Content-Length"] = String(buf.length);
      res.writeHead(200, headers);
      res.end(buf);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/login") {
      const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
      if (!checkLoginRateLimit(ip)) {
        return sendJson(res, 429, { error: "Too many failed login attempts. Please wait 15 minutes before trying again." });
      }
      const body = await readJsonBody(req);
      const username = String(body.username || "").trim().toLowerCase();
      const provided = String(body.password || "");
      if (!username || !provided) {
        return sendJson(res, 400, { error: "Username and password are required." });
      }
      const user = db.prepare("SELECT * FROM admin_users WHERE username = ?").get(username);
      const match = user && user.active && verifyPassword(provided, user.password_hash, user.password_salt);
      if (!match) {
        recordLoginFailure(ip);
        return sendJson(res, 401, { error: "Invalid username or password." });
      }
      resetLoginAttempts(ip);
      db.prepare("UPDATE admin_users SET last_login_at = ? WHERE id = ?").run(isoNow(), user.id);
      return sendJson(res, 200, { token: createAdminToken(user), user: sanitizeUserRow(user) });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/me") {
      const admin = requireAdmin(req);
      return sendJson(res, 200, { name: admin.name, username: admin.username, role: admin.role, scope: admin.scope || "" });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/users") {
      requireSuperAdmin(req);
      return sendJson(res, 200, { users: listAdminUsers() });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/users") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, createAdminUser(body));
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/\d+\/toggle$/.test(url.pathname)) {
      const admin = requireSuperAdmin(req);
      const userId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, toggleAdminUser(userId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/\d+\/reset-password$/.test(url.pathname)) {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      const userId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, resetAdminUserPassword(userId, body));
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/\d+\/permissions$/.test(url.pathname)) {
      const actor = requireSuperAdmin(req);
      const userId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateAdminUserPermissions(userId, body, actor));
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/\d+\/update$/.test(url.pathname)) {
      const actor = requireSuperAdmin(req);
      if (actor.username !== "admin") throw publicError(403, "Only the master district administrator can reclassify admin accounts.");
      const userId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateAdminUserDetails(userId, body, actor));
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/\d+\/delete$/.test(url.pathname)) {
      const actor = requireSuperAdmin(req);
      const userId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, deleteAdminUser(userId, actor));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/pending-checkins") {
      requireAdmin(req);
      const rows = db.prepare(`
        SELECT vp.id, vp.volunteer_profile_id, vp.mission_id, vp.mission_title, vp.date_label,
               vp.attended_at, vp.selfie_photo, vp.gps_lat, vp.gps_lng, vp.created_at,
               vp.ai_flag,
               p.name, p.phone, p.area
        FROM volunteer_participations vp
        JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
        WHERE vp.checkin_method = 'qr_new'
        ORDER BY vp.created_at DESC
      `).all();
      return sendJson(res, 200, { pending: rows });
    }

    if (req.method === "POST" && /^\/api\/admin\/pending-checkins\/\d+\/approve$/.test(url.pathname)) {
      const actor = requireAdmin(req);
      const participationId = Number(url.pathname.split("/")[4]);
      const row = db.prepare("SELECT id FROM volunteer_participations WHERE id = ? AND checkin_method = 'qr_new'").get(participationId);
      if (!row) throw publicError(404, "Pending check-in not found.");
      db.prepare("UPDATE volunteer_participations SET checkin_method = 'qr' WHERE id = ?").run(participationId);
      writeAuditLog("approve_checkin", "volunteer_participation", participationId, `Pending check-in approved by ${actor.name}`, null);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && /^\/api\/admin\/pending-checkins\/\d+\/reject$/.test(url.pathname)) {
      const actor = requireAdmin(req);
      const participationId = Number(url.pathname.split("/")[4]);
      const row = db.prepare("SELECT id FROM volunteer_participations WHERE id = ? AND checkin_method = 'qr_new'").get(participationId);
      if (!row) throw publicError(404, "Pending check-in not found.");
      db.prepare("DELETE FROM volunteer_participations WHERE id = ?").run(participationId);
      writeAuditLog("reject_checkin", "volunteer_participation", participationId, `Pending check-in rejected by ${actor.name}`, null);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/pending-checkins/bulk") {
      const actor = requireAdmin(req);
      const body = await readJsonBody(req);
      const { action, ids } = body;
      if (!["approve", "reject"].includes(action)) throw publicError(400, "Invalid action.");
      if (!Array.isArray(ids) || ids.length === 0) throw publicError(400, "No IDs provided.");
      const safeIds = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const placeholders = safeIds.map(() => "?").join(",");
      const validRows = db.prepare(
        `SELECT id FROM volunteer_participations WHERE id IN (${placeholders}) AND checkin_method = 'qr_new'`
      ).all(...safeIds);
      const validIds = validRows.map((r) => r.id);
      if (!validIds.length) return sendJson(res, 200, { ok: true, processed: 0 });
      const ph2 = validIds.map(() => "?").join(",");
      if (action === "approve") {
        db.prepare(`UPDATE volunteer_participations SET checkin_method = 'qr' WHERE id IN (${ph2})`).run(...validIds);
        validIds.forEach((id) => writeAuditLog("approve_checkin", "volunteer_participation", id, `Bulk approved by ${actor.name}`, null));
      } else {
        db.prepare(`DELETE FROM volunteer_participations WHERE id IN (${ph2})`).run(...validIds);
        validIds.forEach((id) => writeAuditLog("reject_checkin", "volunteer_participation", id, `Bulk rejected by ${actor.name}`, null));
      }
      return sendJson(res, 200, { ok: true, processed: validIds.length });
    }

    if (req.method === "POST" && url.pathname === "/api/volunteers") {
      const body = await readJsonBody(req);
      const result = registerVolunteer(body);
      // Fire-and-forget admin notification
      const missionRow = body.missionId
        ? db.prepare("SELECT title FROM missions WHERE id = ?").get(Number(body.missionId))
        : null;
      const missionTitle = missionRow?.title || "";
      notifyAdmin(
        `New volunteer: ${String(body.name || "").trim()}`,
        `<table style="border-collapse:collapse;width:100%;font-size:14px">
          <tr><td style="padding:6px 10px;color:#666;width:120px">Name</td><td style="padding:6px 10px"><strong>${String(body.name || "").trim()}</strong></td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Phone</td><td style="padding:6px 10px">${String(body.phone || "").trim()}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Area</td><td style="padding:6px 10px">${String(body.area || "-").trim()}</td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Mission</td><td style="padding:6px 10px">${missionTitle || "General volunteer (no mission selected)"}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Skills</td><td style="padding:6px 10px">${(Array.isArray(body.skills) ? body.skills : []).join(", ") || "-"}</td></tr>
        </table>`
      );
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/api/volunteers/lookup") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, lookupVolunteerProfile(body));
    }

    // Self-service passport lookup — lets ANY registered volunteer (not just
    // the top-10 public leaderboard) fetch their own stats to view/download
    // their certificate and ID card. Gated the same lightweight way as the
    // existing lookup: the visitor must know both the registered name AND
    // phone number, which the leaderboard-only path did not require.
    if (req.method === "POST" && url.pathname === "/api/volunteers/passport") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, getMyPassport(body));
    }

    if (req.method === "POST" && url.pathname === "/api/volunteers/upload-photo") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, uploadVolunteerPhoto(body));
    }

    if (req.method === "POST" && url.pathname === "/api/volunteers/cancel-rsvp") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, cancelVolunteerRsvp(body));
    }

    if (req.method === "GET" && url.pathname === "/api/volunteer/notifications") {
      const phone = (url.searchParams.get("phone") || "").trim();
      if (!phone) return sendJson(res, 200, { notifications: [] });
      const rows = db.prepare(
        "SELECT id, type, title, message, mission_id, read, created_at FROM notifications WHERE recipient_phone = ? ORDER BY created_at DESC LIMIT 20"
      ).all(phone);
      return sendJson(res, 200, { notifications: rows });
    }

    if (req.method === "POST" && url.pathname === "/api/volunteer/notifications/read") {
      const body = await readJsonBody(req);
      const phone = String(body.phone || "").trim();
      if (!phone) return sendJson(res, 200, { ok: true });
      db.prepare("UPDATE notifications SET read = 1 WHERE recipient_phone = ?").run(phone);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/volunteers/update-phone") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateVolunteerPhone(body));
    }

    if (req.method === "POST" && url.pathname === "/api/cert-downloaded") {
      const body = await readJsonBody(req);
      const name = String(body.volunteerName || "").slice(0, 100);
      const missionId = Number(body.missionId || 0) || null;
      const missionTitle = String(body.missionTitle || "").slice(0, 200);
      writeAuditLog("cert_downloaded", "mission", missionId, `Certificate downloaded by ${name} for mission: ${missionTitle}`);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/org/notifications") {
      const orgPayload = requireOrg(req);
      const rows = db.prepare(
        "SELECT id, type, title, message, mission_id, read, created_at FROM notifications WHERE recipient_type='organization' AND recipient_phone=? ORDER BY created_at DESC LIMIT 20"
      ).all(String(orgPayload.oid));
      return sendJson(res, 200, { notifications: rows });
    }

    if (req.method === "POST" && url.pathname === "/api/org/notifications/read") {
      const orgPayload = requireOrg(req);
      db.prepare("UPDATE notifications SET read = 1 WHERE recipient_type='organization' AND recipient_phone=?").run(String(orgPayload.oid));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/org/request-password-reset") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await requestOrgPasswordReset(body));
    }

    if (req.method === "POST" && url.pathname === "/api/org/confirm-password-reset") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, confirmOrgPasswordReset(body));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/today-summary") {
      requireAdmin(req);
      return sendJson(res, 200, getTodaySummary());
    }

    if (req.method === "POST" && url.pathname === "/api/bot/chat") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await botChat(body));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/bot-logs") {
      requireAdmin(req);
      return sendJson(res, 200, getBotLogs(url.searchParams));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/test-gemini") {
      requireAdmin(req);
      const apiKey = process.env.GOOGLE_API_KEY;
      if (!apiKey) return sendJson(res, 200, { ok: false, error: "GOOGLE_API_KEY env var is not set" });
      try {
        const testRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${apiKey}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "Reply with just: OK" }] }],
              generationConfig: { maxOutputTokens: 10 }
            })
          }
        );
        const body = await testRes.json();
        if (!testRes.ok) return sendJson(res, 200, { ok: false, httpStatus: testRes.status, error: JSON.stringify(body).slice(0, 500) });
        const text = body.candidates?.[0]?.content?.parts?.[0]?.text || "(no text in response)";
        return sendJson(res, 200, { ok: true, httpStatus: testRes.status, reply: text });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.message });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/public-feedback") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, submitPublicFeedback(body));
    }

    if (req.method === "GET" && url.pathname === "/api/admin/public-feedback") {
      requireAdmin(req);
      return sendJson(res, 200, getAdminPublicFeedback(url.searchParams));
    }

    if (req.method === "POST" && /^\/api\/admin\/public-feedback\/\d+\/status$/.test(url.pathname)) {
      const actor = requireAdmin(req);
      const feedbackId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateFeedbackStatus(feedbackId, body, actor));
    }

    // Public certificate/ID-card verification — what the QR code on a
    // downloaded certificate or ID card resolves to. Deliberately returns
    // only information that is already public via the leaderboard (name,
    // area, points, rank) and never the phone number.
    if (req.method === "GET" && /^\/api\/volunteers\/\d+\/verify$/.test(url.pathname)) {
      const profileId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, getPublicVolunteerVerification(profileId));
    }

    if (req.method === "POST" && url.pathname === "/api/community-missions") {
      const body = await readJsonBody(req);
      const result = createCommunityMission(body);
      // Fire-and-forget admin notification
      notifyAdmin(
        `New mission request: ${String(body.title || "").trim()}`,
        `<table style="border-collapse:collapse;width:100%;font-size:14px">
          <tr><td style="padding:6px 10px;color:#666;width:120px">Title</td><td style="padding:6px 10px"><strong>${String(body.title || "").trim()}</strong></td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Host</td><td style="padding:6px 10px">${String(body.hostName || "").trim()}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Phone</td><td style="padding:6px 10px">${String(body.hostPhone || "").trim()}</td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Email</td><td style="padding:6px 10px">${String(body.hostEmail || "").trim()}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Location</td><td style="padding:6px 10px">${String(body.location || "").trim()}, ${String(body.ward || "").trim()}</td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Date</td><td style="padding:6px 10px">${String(body.date || "").trim()}</td></tr>
        </table>
        <p style="margin-top:16px;color:#666;font-size:13px">Log in to the admin panel to review and approve or reject this request.</p>`
      );
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/api/newsletter/subscribe") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, subscribeNewsletter(body));
    }

    if (req.method === "POST" && url.pathname === "/api/stories") {
      const body = await readJsonBody(req);
      const result = createStory(body);
      // Fire-and-forget admin notification
      notifyAdmin(
        `New story submitted: ${String(body.title || "").trim()}`,
        `<table style="border-collapse:collapse;width:100%;font-size:14px">
          <tr><td style="padding:6px 10px;color:#666;width:120px">Title</td><td style="padding:6px 10px"><strong>${String(body.title || "").trim()}</strong></td></tr>
          <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">By</td><td style="padding:6px 10px">${String(body.contributor || "").trim()} · ${String(body.role || "").trim()}</td></tr>
          <tr><td style="padding:6px 10px;color:#666">Category</td><td style="padding:6px 10px">${String(body.category || "").trim()}</td></tr>
        </table>
        <p style="margin-top:16px;color:#666;font-size:13px">Check the Showcase section on the portal to review the story.</p>`
      );
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && /^\/api\/stories\/\d+\/comments$/.test(url.pathname)) {
      const body = await readJsonBody(req);
      const storyId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, addStoryComment(storyId, body));
    }

    if (req.method === "POST" && /^\/api\/stories\/\d+\/cheer$/.test(url.pathname)) {
      const storyId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, cheerStory(storyId));
    }

    if (req.method === "POST" && /^\/api\/missions\/\d+\/discussion$/.test(url.pathname)) {
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, addMissionDiscussion(missionId, body));
    }

    // ── Organizational Showcase — public/org-authenticated routes ─────────────
    if (req.method === "POST" && url.pathname === "/api/organizations/signup") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgSignup(body));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/login") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgLogin(body));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/forgot-username") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgForgotUsername(body));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/forgot-password-hint") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgForgotPasswordHint(body));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/change-password") {
      const org = requireOrg(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgChangePassword(org, body));
    }

    if (req.method === "GET" && url.pathname === "/api/organizations/me") {
      const org = requireOrg(req);
      return sendJson(res, 200, getOrgProfile(org));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/me") {
      const org = requireOrg(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateOrgProfile(org, body));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/me/photos") {
      const org = requireOrg(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, addOrgPhoto(org, body));
    }

    if (req.method === "POST" && /^\/api\/organizations\/me\/photos\/\d+\/delete$/.test(url.pathname)) {
      const org = requireOrg(req);
      const photoId = Number(url.pathname.split("/")[5]);
      return sendJson(res, 200, deleteOwnOrgPhoto(org, photoId));
    }

    if (req.method === "GET" && url.pathname === "/api/organizations/me/missions") {
      const org = requireOrg(req);
      return sendJson(res, 200, listOrgMissions(org));
    }

    if (req.method === "POST" && url.pathname === "/api/organizations/me/missions") {
      const org = requireOrg(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, createOrgMission(org, body));
    }

    if (req.method === "POST" && /^\/api\/organizations\/me\/missions\/\d+\/walkin$/.test(url.pathname)) {
      const org = requireOrg(req);
      const missionId = Number(url.pathname.split("/")[5]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, orgWalkinCheckin(org, missionId, body));
    }

    if (req.method === "POST" && /^\/api\/organizations\/me\/missions\/\d+\/generate-poster-text$/.test(url.pathname)) {
      const org = requireOrg(req);
      const missionId = Number(url.pathname.split("/")[5]);
      const prep = orgGeneratePosterText(org, missionId);
      const body = await readJsonBody(req);
      const lang = String(body.lang || "en");
      const text = await generatePosterText(
        prep.mission.title, prep.mission.category,
        prep.mission.date, prep.mission.location, lang
      );
      return sendJson(res, 200, { ok: true, text, triesUsed: prep.triesUsed, triesRemaining: prep.triesRemaining });
    }

    if (req.method === "GET" && /^\/api\/organizations\/\d+\/public$/.test(url.pathname)) {
      const orgId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, getOrgPublicProfile(orgId));
    }

    if (req.method === "POST" && /^\/api\/organizations\/\d+\/comments$/.test(url.pathname)) {
      const orgId = Number(url.pathname.split("/")[3]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, addOrgComment(orgId, body));
    }

    // ── Organizational Showcase — admin moderation routes ──────────────────────
    if (req.method === "GET" && url.pathname === "/api/admin/organizations") {
      requireAdmin(req);
      return sendJson(res, 200, { organizations: adminListOrganizations() });
    }

    if (req.method === "POST" && /^\/api\/admin\/organizations\/\d+\/review$/.test(url.pathname)) {
      const admin = requireCanApproveMissions(req);
      const body = await readJsonBody(req);
      const organizationId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminReviewOrganization(organizationId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/organizations\/\d+\/update$/.test(url.pathname)) {
      const admin = requireCanManageOrgs(req);
      const body = await readJsonBody(req);
      const organizationId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminUpdateOrganization(organizationId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/organizations\/\d+\/reset-password$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const organizationId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminResetOrgPassword(organizationId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/organizations\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const organizationId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminDeleteOrganization(organizationId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/organizations\/photos\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const photoId = Number(url.pathname.split("/")[5]);
      return sendJson(res, 200, adminDeleteOrgPhoto(photoId, admin));
    }

    // ── Content moderation — stories, story comments, mission discussion ──────
    if (req.method === "POST" && /^\/api\/admin\/stories\/\d+\/update$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const storyId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminUpdateStory(storyId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/stories\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const storyId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminDeleteStory(storyId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/stories\/\d+\/review$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const storyId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, adminReviewStory(storyId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/stories\/photos\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const photoId = Number(url.pathname.split("/")[5]);
      return sendJson(res, 200, adminDeleteStoryPhoto(photoId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/stories\/\d+\/comments\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const parts = url.pathname.split("/");
      const storyId = Number(parts[4]);
      const commentId = Number(parts[6]);
      return sendJson(res, 200, adminDeleteStoryComment(storyId, commentId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/discussion\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const parts = url.pathname.split("/");
      const missionId = Number(parts[4]);
      const discussionId = Number(parts[6]);
      return sendJson(res, 200, adminDeleteMissionDiscussion(missionId, discussionId, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/donations") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, recordDonation(body));
    }

    if (req.method === "POST" && url.pathname === "/api/inkind-donations") {
      const body = await readJsonBody(req);
      const { name, phone, area, category, description, pickup = "", message = "" } = body;
      if (!name || !phone || !area || !category || !description) {
        return sendJson(res, 400, { error: "Missing required fields" });
      }
      const stmt = db.prepare(
        "INSERT INTO in_kind_donations (name, phone, area, category, description, pickup, message) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      const info = stmt.run(name.slice(0, 100), phone.slice(0, 15), area.slice(0, 150), category.slice(0, 50), description.slice(0, 500), pickup.slice(0, 100), message.slice(0, 300));
      return sendJson(res, 200, { ok: true, id: info.lastInsertRowid });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/inkind-donations") {
      requireAdmin(req);
      const rows = db.prepare("SELECT * FROM in_kind_donations ORDER BY created_at DESC").all();
      return sendJson(res, 200, { donations: rows });
    }

    if (req.method === "POST" && /^\/api\/admin\/donations\/\d+\/verify$/.test(url.pathname)) {
      requireAdmin(req);
      const donationId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, verifyDonation(donationId));
    }

    if (req.method === "POST" && url.pathname === "/api/sponsors") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, recordSponsor(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/missions") {
      const admin = requireCanFloatMissions(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, createMission(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/announcements") {
      requireCanPostAnnouncements(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, createAnnouncement(body));
    }

    if (req.method === "POST" && /^\/api\/admin\/announcements\/\d+\/update$/.test(url.pathname)) {
      requireCanPostAnnouncements(req);
      const body = await readJsonBody(req);
      const announcementId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, updateAnnouncement(announcementId, body));
    }

    if (req.method === "POST" && /^\/api\/admin\/announcements\/\d+\/delete$/.test(url.pathname)) {
      requireAdmin(req);
      const announcementId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, deleteAnnouncement(announcementId));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/status$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, updateMissionStatus(missionId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/review$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, reviewMissionRequest(missionId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/update$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, updateMission(missionId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, deleteMission(missionId, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/data-mode") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, setPortalDataMode(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/section-visibility") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      const section = String(body.section || "").trim();
      const visible = !!body.visible;
      if (section === "district-map") {
        setSetting("show_district_map", visible ? "1" : "0");
        return sendJson(res, 200, { ok: true, section, visible });
      }
      throw publicError(400, "Unknown section.");
    }

    if (req.method === "GET" && url.pathname === "/api/admin/ai-queue") {
      requireAdmin(req);
      return sendJson(res, 200, getAiQueue());
    }

    if (req.method === "POST" && url.pathname === "/api/admin/ai-queue/action") {
      const admin = requireCanApproveMissions(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, handleAiQueueAction(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/locations") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveLocationCatalog(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/locations/upload") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, uploadLocationStructure(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/locations/clear") {
      const admin = requireSuperAdmin(req);
      return sendJson(res, 200, clearLocationStructure(admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/locations/structure") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateLocationStructure(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/certificate-settings") {
      const admin = requireCanManageSettings(req);
      const body = await readJsonBody(req);
      const fields = {
        cert_org_title_en: String(body.orgTitleEn || "").trim().slice(0, 120) || "District Administration",
        cert_org_title_hi: String(body.orgTitleHi || "").trim().slice(0, 120) || "जिला प्रशासन",
        cert_sig1_name:    String(body.sig1Name || "").trim().slice(0, 100),
        cert_sig1_title_en: String(body.sig1TitleEn || "").trim().slice(0, 150),
        cert_sig1_title_hi: String(body.sig1TitleHi || "").trim().slice(0, 150),
        cert_sig2_name:    String(body.sig2Name || "").trim().slice(0, 100),
        cert_sig2_title_en: String(body.sig2TitleEn || "").trim().slice(0, 150),
        cert_sig2_title_hi: String(body.sig2TitleHi || "").trim().slice(0, 150),
      };
      if (body.sig1Image && String(body.sig1Image).startsWith("data:image/")) {
        // Limit to ~400KB base64 for a signature image
        if (body.sig1Image.length > 550000) throw publicError(400, "Signature 1 image too large. Max ~400KB.");
        fields.cert_sig1_image = String(body.sig1Image);
      }
      if (body.sig2Image && String(body.sig2Image).startsWith("data:image/")) {
        if (body.sig2Image.length > 550000) throw publicError(400, "Signature 2 image too large. Max ~400KB.");
        fields.cert_sig2_image = String(body.sig2Image);
      }
      Object.entries(fields).forEach(([k, v]) => setSetting(k, v));
      writeAuditLog("update_cert_settings", "settings", null, `Certificate signatory settings updated`, admin);
      return sendJson(res, 200, { ok: true });
    }

    // ── Certificate asset endpoints (public — served to canvas during cert download) ──
    if (req.method === "GET" && /^\/api\/cert-assets\/sig[12]$/.test(url.pathname)) {
      const sigKey = url.pathname.endsWith("1") ? "cert_sig1_image" : "cert_sig2_image";
      const dataUrl = getSetting(sigKey, "");
      if (!dataUrl) { res.writeHead(204); res.end(); return; }
      const match = dataUrl.match(/^data:(image\/[a-z]+);base64,(.+)$/);
      if (!match) { res.writeHead(404); res.end(); return; }
      const buf = Buffer.from(match[2], "base64");
      res.writeHead(200, { "Content-Type": match[1], "Cache-Control": "private, max-age=300", "Content-Length": String(buf.length) });
      res.end(buf);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/branding") {
      requireCanManageSettings(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveBranding(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/district-settings") {
      const admin = requireCanManageSettings(req);
      const body = await readJsonBody(req);
      const districtName = String(body.districtName || "").trim().slice(0, 100);
      const stateName    = String(body.stateName    || "").trim().slice(0, 100);
      const stateAbbr    = String(body.stateAbbr    || "").trim().slice(0, 10).toUpperCase();
      if (districtName) setSetting("site_district_name", districtName);
      if (stateName)    setSetting("site_state_name",    stateName);
      if (stateAbbr)    setSetting("site_state_abbr",    stateAbbr);
      writeAuditLog("update_district_settings", "settings", null, `District settings updated: ${districtName}, ${stateName}`, admin);
      return sendJson(res, 200, { ok: true, districtName: districtName || getSetting("site_district_name", DISTRICT_NAME), stateName: stateName || getSetting("site_state_name", STATE_NAME) });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/departments") {
      requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveDepartmentCatalog(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/mission-categories") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateMissionCategories(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/nodal-departments") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateNodalDepartments(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/activity-templates") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateActivityTemplates(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/ticker-speed") {
      const admin = requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateTickerSpeed(body, admin));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/newsletter") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveNewsletterDraft(body));
    }

    if (req.method === "POST" && url.pathname === "/api/admin/newsletter/send") {
      requireSuperAdmin(req);
      const body = await readJsonBody(req);
      // Save draft first
      saveNewsletterDraft(body);
      if (!getTransporter()) {
        return sendJson(res, 200, { ok: true, sent: 0, emailDisabled: true });
      }
      const sent = await sendNewsletterToAll(
        String(body.subject || "").trim(),
        String(body.body || "").trim()
      );
      return sendJson(res, 200, { ok: true, sent });
    }

    // ── Volunteer search (admin) ──────────────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/admin/volunteers/search") {
      requireAdmin(req);
      return sendJson(res, 200, searchVolunteers(url.searchParams));
    }

    if (req.method === "POST" && /^\/api\/admin\/volunteers\/\d+\/update$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const profileId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, updateVolunteerProfileAdmin(profileId, body, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/volunteers\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireCanDelete(req);
      const profileId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, deleteVolunteerProfileAdmin(profileId, admin));
    }

    // ── Bulk approve/reject community missions ────────────────────────────────
    if (req.method === "POST" && url.pathname === "/api/admin/community-missions/bulk") {
      const admin = requireAdmin(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, bulkReviewMissions(body, admin));
    }

    // ── Soft-delete (archive) a mission ──────────────────────────────────────
    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/archive$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, archiveMission(missionId, admin));
    }

    // ── Restore an archived mission ───────────────────────────────────────────
    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/restore$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, restoreArchivedMission(missionId, admin));
    }

    // ── Analytics dashboard ───────────────────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/admin/analytics") {
      requireAdmin(req);
      return sendJson(res, 200, buildAnalytics());
    }

    if (req.method === "GET" && url.pathname === "/api/admin/analytics-report") {
      requireAdmin(req);
      const d = buildAnalytics();
      const reportDate = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });

      function svgBar(items, valueKey, labelKey, color = "#1B3A6B", maxWidth = 300) {
        if (!items.length) return "<em style='color:#888;font-size:13px'>No data</em>";
        const maxVal = Math.max(...items.map(r => r[valueKey] || 0), 1);
        return items.map(r => {
          const val = r[valueKey] || 0;
          const w = Math.round((val / maxVal) * maxWidth);
          const label = String(r[labelKey] || "").slice(0, 30);
          return `<div style="display:flex;align-items:center;gap:8px;margin-bottom:7px;font-size:13px">
            <div style="width:140px;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#333">${label}</div>
            <div style="background:${color};height:20px;width:${w}px;min-width:2px;border-radius:3px"></div>
            <div style="color:#555;font-weight:600">${val}</div>
          </div>`;
        }).join("");
      }

      function statusBadge(s) {
        const map = { open: "#16a34a", completed: "#1B3A6B", upcoming: "#d97706", full: "#dc2626", closed: "#6b7280" };
        return `<span style="background:${map[s]||"#888"};color:#fff;border-radius:99px;padding:2px 8px;font-size:11px;font-weight:700">${s}</span>`;
      }

      const attendanceRate = d.totalParticipations > 0 ? Math.round((d.totalAttended / d.totalParticipations) * 100) : 0;

      const dailyChartH = 80, dailyChartW = 560;
      const days = d.dailyActivity || [];
      const maxReg = Math.max(...days.map(x => x.registrations || 0), 1);
      const barW = days.length > 0 ? Math.floor((dailyChartW - days.length) / days.length) : 10;
      const dailySvg = days.length ? `<svg width="100%" viewBox="0 0 ${dailyChartW} ${dailyChartH + 20}" style="max-width:100%">
        ${days.map((d2, i) => {
          const h = Math.round(((d2.registrations || 0) / maxReg) * dailyChartH);
          const ha = Math.round(((d2.attended || 0) / maxReg) * dailyChartH);
          const x = i * (barW + 1);
          return `<rect x="${x}" y="${dailyChartH - h}" width="${barW}" height="${h}" fill="#93c5fd" rx="1"/>
                  <rect x="${x}" y="${dailyChartH - ha}" width="${barW}" height="${ha}" fill="#1B3A6B" rx="1"/>`;
        }).join("")}
        <line x1="0" y1="${dailyChartH}" x2="${dailyChartW}" y2="${dailyChartH}" stroke="#e5e7eb" stroke-width="1"/>
        <text x="0" y="${dailyChartH + 16}" font-size="10" fill="#888">${days[0]?.day || ""}</text>
        <text x="${dailyChartW}" y="${dailyChartH + 16}" font-size="10" fill="#888" text-anchor="end">${days[days.length - 1]?.day || ""}</text>
      </svg>` : "<em style='color:#888;font-size:13px'>No activity in last 30 days</em>";

      const alertsHtml = [
        d.alerts.pendingOrgsCount > 0 ? `<div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:4px;font-size:13px">⚠️ <strong>${d.alerts.pendingOrgsCount}</strong> organization(s) pending approval</div>` : "",
        d.alerts.highFreqFlags > 0 ? `<div style="background:#fee2e2;border-left:4px solid #dc2626;padding:10px 14px;border-radius:4px;font-size:13px">🚨 <strong>${d.alerts.highFreqFlags}</strong> suspicious high-frequency check-in(s) flagged by AI</div>` : "",
        d.alerts.rejectedCheckins > 0 ? `<div style="background:#fee2e2;border-left:4px solid #dc2626;padding:10px 14px;border-radius:4px;font-size:13px">❌ <strong>${d.alerts.rejectedCheckins}</strong> check-in(s) rejected</div>` : "",
        d.pendingRequests > 0 ? `<div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:10px 14px;border-radius:4px;font-size:13px">📋 <strong>${d.pendingRequests}</strong> community mission(s) awaiting review</div>` : "",
        (d.alerts.pendingOrgsCount === 0 && d.alerts.highFreqFlags === 0 && d.alerts.rejectedCheckins === 0 && d.pendingRequests === 0) ? `<div style="background:#f0fdf4;border-left:4px solid #22c55e;padding:10px 14px;border-radius:4px;font-size:13px">✅ No active alerts — portal health looks good</div>` : ""
      ].filter(Boolean).join("");

      const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JanPrayas Analytics Report</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f4f6fb;color:#1a1a2e;line-height:1.5}
  .header{background:linear-gradient(135deg,#1B3A6B 0%,#2d5aa0 100%);color:#fff;padding:28px 32px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px}
  .header h1{font-size:22px;font-weight:800;letter-spacing:-0.3px}
  .header .sub{font-size:13px;opacity:.8;margin-top:4px}
  .header .date{text-align:right;font-size:13px;opacity:.85}
  .container{max-width:1100px;margin:0 auto;padding:24px 16px}
  .tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:12px;margin-bottom:28px}
  .tile{background:#fff;border-radius:12px;padding:18px 16px;box-shadow:0 1px 4px rgba(0,0,0,.07)}
  .tile .num{font-size:32px;font-weight:800;color:#1B3A6B}
  .tile .lbl{font-size:12px;color:#666;margin-top:4px}
  .tile .lbl-hi{font-size:11px;color:#999}
  .section{background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 4px rgba(0,0,0,.07);margin-bottom:20px}
  .section h2{font-size:15px;font-weight:700;color:#1B3A6B;margin-bottom:16px;border-bottom:2px solid #F59E0B;padding-bottom:8px}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th{background:#f8f9fb;padding:8px 10px;text-align:left;font-weight:600;color:#444;border-bottom:2px solid #e5e7eb}
  td{padding:8px 10px;border-bottom:1px solid #f0f0f0}
  tr:last-child td{border-bottom:none}
  .two-col{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  @media(max-width:640px){.two-col{grid-template-columns:1fr}.tiles{grid-template-columns:repeat(2,1fr)}}
  .legend{display:flex;gap:16px;font-size:12px;margin-top:8px}
  .legend span{display:flex;align-items:center;gap:5px}
  .legend .dot{width:12px;height:12px;border-radius:2px;display:inline-block}
  .print-btn{display:inline-flex;align-items:center;gap:6px;background:#F59E0B;color:#1a1a2e;border:none;border-radius:8px;padding:8px 16px;font-size:13px;font-weight:700;cursor:pointer;text-decoration:none}
</style></head>
<body>
<div class="header">
  <div>
    <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;opacity:.7;margin-bottom:4px">जनप्रयास | JanPrayas</div>
    <h1>Portal Analytics Report</h1>
    <div class="sub">Dhamtari District Citizen Engagement Platform</div>
  </div>
  <div class="date">Generated: ${reportDate}<br><span style="opacity:.6;font-size:11px">Live data from production database</span></div>
</div>

<div class="container">

<div class="tiles">
  <div class="tile"><div class="num">${d.totalMissions}</div><div class="lbl">Total Missions</div><div class="lbl-hi">कुल मिशन</div></div>
  <div class="tile"><div class="num" style="color:#16a34a">${d.completedMissions}</div><div class="lbl">Completed</div><div class="lbl-hi">पूर्ण</div></div>
  <div class="tile"><div class="num" style="color:#2563eb">${d.openMissions}</div><div class="lbl">Open Now</div><div class="lbl-hi">अभी खुले</div></div>
  <div class="tile"><div class="num">${d.totalVolunteers}</div><div class="lbl">Volunteers</div><div class="lbl-hi">स्वयंसेवक</div></div>
  <div class="tile"><div class="num">${d.totalOrgs}</div><div class="lbl">Orgs Active</div><div class="lbl-hi">संगठन</div></div>
  <div class="tile"><div class="num">${d.totalParticipations}</div><div class="lbl">Registrations</div><div class="lbl-hi">पंजीकरण</div></div>
  <div class="tile"><div class="num" style="color:#16a34a">${d.totalAttended}</div><div class="lbl">Attended</div><div class="lbl-hi">उपस्थित</div></div>
  <div class="tile"><div class="num" style="color:#7c3aed">${d.totalCerts}</div><div class="lbl">Certs Issued</div><div class="lbl-hi">प्रमाण पत्र</div></div>
  <div class="tile"><div class="num">${d.completionRate}%</div><div class="lbl">Completion Rate</div><div class="lbl-hi">समापन दर</div></div>
  <div class="tile"><div class="num">${attendanceRate}%</div><div class="lbl">Attendance Rate</div><div class="lbl-hi">उपस्थिति दर</div></div>
</div>

<div class="section">
  <h2>⚠️ Alerts &amp; Action Items</h2>
  <div style="display:flex;flex-direction:column;gap:8px">${alertsHtml}</div>
</div>

<div class="section">
  <h2>📈 Daily Activity — Last 30 Days</h2>
  ${dailySvg}
  <div class="legend" style="margin-top:10px">
    <span><span class="dot" style="background:#1B3A6B"></span>Attended</span>
    <span><span class="dot" style="background:#93c5fd"></span>Registered</span>
  </div>
</div>

<div class="two-col">
  <div class="section">
    <h2>🏷️ Missions by Category</h2>
    ${svgBar(d.byCategory, "missions", "category", "#F59E0B")}
  </div>
  <div class="section">
    <h2>📍 Volunteers by Area (Top 10)</h2>
    ${svgBar(d.volunteersByWard || [], "count", "area", "#1B3A6B")}
  </div>
</div>

<div class="two-col">
  <div class="section">
    <h2>🏆 Top Volunteers</h2>
    <table><thead><tr><th>#</th><th>Name</th><th>Missions Attended</th></tr></thead><tbody>
    ${(d.topVolunteers || []).map((v, i) => `<tr><td>${i + 1}</td><td>${v.name || "—"}</td><td><strong>${v.attended}</strong></td></tr>`).join("") || "<tr><td colspan=3 style='color:#888'>No data</td></tr>"}
    </tbody></table>
  </div>
  <div class="section">
    <h2>🏢 Top Organizations by Missions</h2>
    <table><thead><tr><th>#</th><th>Organization</th><th>Missions</th></tr></thead><tbody>
    ${(d.topOrgs || []).map((o, i) => `<tr><td>${i + 1}</td><td>${o.name || "—"}</td><td><strong>${o.missions}</strong></td></tr>`).join("") || "<tr><td colspan=3 style='color:#888'>No data</td></tr>"}
    </tbody></table>
  </div>
</div>

<div class="section">
  <h2>🗓️ Recent Missions</h2>
  <table><thead><tr><th>Title</th><th>Category</th><th>Date</th><th>Location</th><th>Regs</th><th>Attended</th><th>Status</th></tr></thead><tbody>
  ${(d.recentMissions || []).map(m => `<tr>
    <td style="font-weight:600;max-width:200px">${(m.title || "").slice(0, 50)}</td>
    <td>${m.category || ""}</td>
    <td style="white-space:nowrap">${m.date_start || ""}</td>
    <td>${(m.location || "").slice(0, 25)}</td>
    <td>${m.regs || 0}</td>
    <td>${m.attended || 0}</td>
    <td>${statusBadge(m.status)}</td>
  </tr>`).join("") || "<tr><td colspan=7 style='color:#888'>No missions</td></tr>"}
  </tbody></table>
</div>

<div class="section">
  <h2>📊 Check-in Method Breakdown</h2>
  ${svgBar(d.checkinMethods || [], "n", "checkin_method", "#1B3A6B")}
</div>

<div style="text-align:center;padding:20px 0;font-size:12px;color:#999">
  JanPrayas Citizen Engagement Platform · Dhamtari, Chhattisgarh · Report generated ${reportDate}
</div>

</div>
</body></html>`;

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200);
      res.end(html);
      return;
    }

    // ── Data exports ──────────────────────────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/admin/export/missions.csv") {
      requireCanExportData(req);
      return sendCsv(res, exportMissionsCsv());
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export/stories.csv") {
      requireCanExportData(req);
      return sendCsv(res, exportStoriesCsv());
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export/subscribers.csv") {
      requireCanExportData(req);
      return sendCsv(res, exportSubscribersCsv());
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export/location-report.csv") {
      requireCanExportData(req);
      return sendCsv(res, buildLocationReportCsv());
    }
    if (req.method === "GET" && url.pathname === "/api/admin/export/audit-log.csv") {
      requireCanExportData(req);
      return sendCsv(res, buildAuditLogCsv());
    }

    // ── Admin audit log ───────────────────────────────────────────────────────
    if (req.method === "GET" && url.pathname === "/api/admin/audit-log") {
      requireAdmin(req);
      const actorFilter = url.searchParams.get("actor") || "";
      return sendJson(res, 200, { entries: getAuditLog(actorFilter) });
    }

    // ── Community mission status tracking (citizen) ───────────────────────────
    if (req.method === "GET" && url.pathname === "/api/my-missions") {
      const phone = String(url.searchParams.get("phone") || "").trim();
      return sendJson(res, 200, getMyMissions(phone));
    }

    // ── QR code check-in ──────────────────────────────────────────────────────
    if (req.method === "POST" && url.pathname === "/api/checkin") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, checkInVolunteer(body));
    }

    // ── Post-mission feedback ─────────────────────────────────────────────────
    if (req.method === "POST" && url.pathname === "/api/feedback") {
      const body = await readJsonBody(req);
      return sendJson(res, 200, submitFeedback(body));
    }

    // ── Mission photo gallery ─────────────────────────────────────────────────
    if (req.method === "POST" && /^\/api\/missions\/\d+\/photos$/.test(url.pathname)) {
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, addMissionPhoto(missionId, body));
    }

    if (req.method === "POST" && /^\/api\/admin\/photos\/\d+\/delete$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const photoId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, deleteMissionPhoto(photoId, admin));
    }

    // ── Citizen-requested mission completion ─────────────────────────────────
    if (req.method === "POST" && /^\/api\/missions\/\d+\/request-completion$/.test(url.pathname)) {
      const body = await readJsonBody(req);
      const missionId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, requestMissionCompletion(missionId, body));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/completion-request\/dismiss$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, dismissCompletionRequest(missionId, admin));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/completion-request\/return$/.test(url.pathname)) {
      const admin = requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, returnCompletionRequest(missionId, body, admin));
    }

    if (req.method === "GET" && /^\/api\/admin\/missions\/\d+\/completion-detail$/.test(url.pathname)) {
      requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, getMissionCompletionDetail(missionId));
    }

    if (req.method === "GET" && /^\/api\/admin\/missions\/\d+\/cert-bundle$/.test(url.pathname)) {
      requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      return sendJson(res, 200, getMissionCertBundle(missionId));
    }

    if (req.method === "POST" && /^\/api\/admin\/missions\/\d+\/bypass-add$/.test(url.pathname)) {
      requireAdmin(req);
      const missionId = Number(url.pathname.split("/")[4]);
      const body = await readJsonBody(req);
      return sendJson(res, 200, bypassAddParticipants(missionId, body));
    }

    if (req.method === "GET" && /^\/api\/missions\/\d+\/attendance-summary$/.test(url.pathname)) {
      const missionId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, getMissionAttendanceSummary(missionId));
    }

    if (req.method === "GET" && /^\/api\/missions\/\d+\/feedback$/.test(url.pathname)) {
      const missionId = Number(url.pathname.split("/")[3]);
      return sendJson(res, 200, { feedback: getMissionFeedback(missionId) });
    }

    if (req.method === "POST" && url.pathname === "/api/generate-poster-text") {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const result = await generatePosterText(
        String(body.title || ""),
        String(body.category || "other"),
        String(body.date || ""),
        String(body.venue || ""),
        String(body.lang || "en")
      );
      return sendJson(res, 200, { ok: true, text: result });
    }

    // ── Mission-specific QR join landing page ─────────────────────────────────
    if (req.method === "GET" && /^\/join\/\d+$/.test(url.pathname)) {
      const missionId = Number(url.pathname.split("/")[2]);
      const mission = db.prepare(
        "SELECT id, title, desc, date, location, ward, category, volunteers, total, status, check_in_code FROM missions WHERE id = ? AND archived_at IS NULL"
      ).get(missionId);
      const notFound = !mission || mission.status === "closed";
      const full = mission && (mission.status === "full" || mission.status === "completed");
      const branding = getSiteBranding();
      const districtName = branding.districtName || "Dhamtari";
      const joinPage = `<!DOCTYPE html><html lang="hi"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${notFound ? "Mission not found" : escapeHtml(mission.title)} — JanPrayas</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+Devanagari:wght@400;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Inter','Noto Sans Devanagari',sans-serif;background:linear-gradient(135deg,#064E3B 0%,#065F46 50%,#047857 100%);min-height:100vh;padding:20px 16px 40px;display:flex;flex-direction:column;align-items:center}
.card{background:#fff;border-radius:20px;max-width:480px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,0.3);overflow:hidden}
.card-header{background:linear-gradient(135deg,#064E3B,#0D9488);padding:24px 24px 20px;text-align:center;position:relative}
.tricolor{display:flex;height:7px}
.tricolor div:nth-child(1){background:#FF9933;flex:1}
.tricolor div:nth-child(2){background:#fff;flex:0.6}
.tricolor div:nth-child(3){background:#138808;flex:1}
.logos{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}
.logos img{width:56px;height:56px;object-fit:contain;background:#fff;border-radius:50%;padding:4px}
.hdr-title{color:rgba(255,255,255,0.85);font-size:13px;font-weight:500;letter-spacing:.5px}
.hdr-district{color:#fff;font-size:20px;font-weight:700;margin:2px 0 4px}
.hdr-platform{color:rgba(255,255,255,0.7);font-size:13px}
.mission-banner{background:rgba(255,255,255,0.12);border-radius:12px;padding:14px 16px;margin-top:16px;text-align:left}
.mission-cat{display:inline-block;background:rgba(255,255,255,0.2);color:#fff;font-size:12px;font-weight:600;letter-spacing:1px;padding:3px 10px;border-radius:20px;margin-bottom:8px;text-transform:uppercase}
.mission-title{color:#fff;font-size:18px;font-weight:700;line-height:1.35;margin-bottom:10px}
.mission-meta{display:flex;flex-direction:column;gap:5px}
.meta-row{display:flex;gap:8px;align-items:flex-start;color:rgba(255,255,255,0.85);font-size:13px}
.meta-icon{flex-shrink:0;width:18px;text-align:center}
.card-body{padding:24px}
.status-full{background:#FEF3C7;border:1.5px solid #F59E0B;border-radius:12px;padding:16px;text-align:center;color:#92400E;font-weight:600;font-size:15px;margin-bottom:0}
.status-ok{color:#065F46;font-size:14px;font-weight:600;margin-bottom:16px;display:flex;align-items:center;gap:6px}
.status-ok span{background:#D1FAE5;padding:4px 10px;border-radius:20px}
label{display:block;font-size:13px;font-weight:600;color:#374151;margin-bottom:5px}
input,select{width:100%;padding:11px 14px;border:1.5px solid #E5E7EB;border-radius:10px;font-size:15px;font-family:inherit;color:#111;transition:border-color .2s;margin-bottom:14px}
input:focus,select:focus{outline:none;border-color:#059669;box-shadow:0 0 0 3px rgba(5,150,105,0.12)}
.btn{width:100%;padding:14px;background:linear-gradient(135deg,#059669,#0D9488);color:#fff;font-size:16px;font-weight:700;font-family:inherit;border:none;border-radius:12px;cursor:pointer;transition:opacity .2s;letter-spacing:.3px}
.btn:disabled{opacity:0.6;cursor:not-allowed}
.btn:hover:not(:disabled){opacity:0.9}
.success-box{text-align:center;padding:10px 0 4px}
.success-icon{font-size:56px;margin-bottom:12px}
.success-title{font-size:22px;font-weight:700;color:#065F46;margin-bottom:8px}
.success-sub{font-size:15px;color:#374151;line-height:1.6;margin-bottom:20px}
.success-badge{background:#D1FAE5;border:1.5px solid #34D399;border-radius:12px;padding:14px;font-size:13px;color:#065F46;font-weight:600;margin-bottom:16px}
.already{background:#EFF6FF;border:1.5px solid #93C5FD;border-radius:12px;padding:14px;font-size:14px;color:#1E40AF;font-weight:600;margin-bottom:16px}
.footer-note{font-size:11px;color:rgba(255,255,255,0.6);margin-top:20px;text-align:center;max-width:480px}
.err{color:#B91C1C;font-size:13px;margin-top:-10px;margin-bottom:10px}
.lang-toggle{position:absolute;top:14px;right:16px}
.lang-btn{background:rgba(255,255,255,0.2);color:#fff;border:1px solid rgba(255,255,255,0.3);border-radius:20px;padding:4px 10px;font-size:12px;cursor:pointer;font-family:inherit}
</style>
</head>
<body>
${notFound ? `
<div class="card"><div class="card-header"><div class="hdr-district">JanPrayas</div><div class="hdr-platform">Mission not found or no longer active.</div></div><div class="card-body"><p style="color:#6B7280;font-size:15px">This mission link may have expired or been removed. Please contact your coordinator.</p></div></div>
` : `
<div class="card">
  <div class="card-header">
    <div class="tricolor"><div></div><div></div><div></div></div>
    <div class="logos">
      <img src="/assets/dhamtari-emblem.png" alt="Dhamtari">
      <div>
        <div class="hdr-title">GOVERNMENT OF CHHATTISGARH</div>
        <div class="hdr-district">जिला ${escapeHtml(districtName)} — ${escapeHtml(districtName)} District</div>
        <div class="hdr-platform">JanPrayas Citizen Engagement Platform</div>
      </div>
      <img src="/assets/janprayas-logo.png" alt="JanPrayas">
    </div>
    <div class="mission-banner">
      <div class="mission-cat">${escapeHtml(mission.category)}</div>
      <div class="mission-title" id="mTitle">${escapeHtml(mission.title)}</div>
      <div class="mission-meta">
        <div class="meta-row"><span class="meta-icon">📅</span><span>${escapeHtml(mission.date)}</span></div>
        <div class="meta-row"><span class="meta-icon">📍</span><span>${escapeHtml(mission.location)}${mission.ward ? ", " + escapeHtml(mission.ward) : ""}</span></div>
        ${mission.total > 0 ? `<div class="meta-row"><span class="meta-icon">👥</span><span>${mission.volunteers}/${mission.total} joined</span></div>` : ""}
      </div>
    </div>
    <button class="lang-btn lang-toggle" onclick="toggleLang()" id="langBtn">हिंदी</button>
  </div>
  <div class="card-body">
    ${full ? `<div class="status-full" id="fullMsg">⚠️ This mission is full or completed. Registration is closed.<br><br>आयोजन भर गया है। पंजीकरण बंद है।</div>` : `
    <div id="formArea">
      <div class="status-ok"><span id="slotsLeft">✅ ${mission.total > mission.volunteers ? (mission.total - mission.volunteers) + " slots available" : "Open registration"}</span></div>
      <form id="joinForm" onsubmit="handleJoin(event)">
        <label id="lName">Full Name / पूरा नाम *</label>
        <input type="text" id="fName" placeholder="Ramkumar Yadav" required autocomplete="name">
        <label id="lPhone">Mobile Number / मोबाइल नंबर *</label>
        <input type="tel" id="fPhone" placeholder="9876543210" required autocomplete="tel" pattern="[0-9]{10}" maxlength="10">
        <div class="err" id="errMsg" hidden></div>
        <label id="lArea">Village / Ward / Area (Optional)</label>
        <input type="text" id="fArea" placeholder="e.g. Ward 5, Dhamtari / वार्ड 5, धमतरी">
        <button type="submit" class="btn" id="joinBtn">🤝 Join this Mission / इस मिशन से जुड़ें</button>
      </form>
    </div>
    <div id="successArea" hidden class="success-box">
      <div class="success-icon">🎉</div>
      <div class="success-title" id="successTitle">You're Registered!</div>
      <div class="success-sub" id="successSub">You have successfully joined <strong>${escapeHtml(mission.title)}</strong>. Show up on <strong>${escapeHtml(mission.date)}</strong> at <strong>${escapeHtml(mission.location)}</strong>.</div>
      <div class="success-badge" id="successBadge">🏆 You earned <strong>+25 civic points</strong> for joining!<br>Attend &amp; complete to earn +50 more. Build your rank on JanPrayas!</div>
    </div>
    <div id="alreadyArea" hidden class="already">✅ <span id="alreadyMsg">You are already registered for this mission!</span></div>
    `}
  </div>
</div>
<p class="footer-note">JanPrayas — District ${escapeHtml(districtName)}, Chhattisgarh &nbsp;|&nbsp; janprayas.in</p>
`}
<script>
const MISSION_ID = ${mission ? mission.id : 0};
let lang = 'en';
const T = {
  en: { name:'Full Name *', phone:'Mobile Number (10 digits) *', area:'Village / Ward / Area (optional)', btn:'🤝 Join this Mission', slots:'slot available', slotsPlural:'slots available', open:'Open registration', ok:'You\'re Registered! आप पंजीकृत हो गए!', sub:'You have successfully joined this mission. Show up on time and earn civic points!', badge:'🏆 You earned +25 civic points for joining! Attend & complete to earn +50 more.', already:'You are already registered for this mission!' },
  hi: { name:'पूरा नाम *', phone:'मोबाइल नंबर (10 अंक) *', area:'गांव / वार्ड / क्षेत्र (वैकल्पिक)', btn:'🤝 इस मिशन से जुड़ें', slots:'स्लॉट बाकी', slotsPlural:'स्लॉट बाकी', open:'खुला पंजीकरण', ok:'आप पंजीकृत हो गए!', sub:'आपने इस मिशन में सफलतापूर्वक पंजीकरण किया। समय पर आएं और नागरिक अंक अर्जित करें!', badge:'🏆 जुड़ने पर +25 अंक मिले! उपस्थित होने पर +50 अतिरिक्त अंक।', already:'आप पहले से इस मिशन में पंजीकृत हैं!' }
};
function toggleLang() {
  lang = lang === 'en' ? 'hi' : 'en';
  document.getElementById('langBtn').textContent = lang === 'en' ? 'हिंदी' : 'English';
  const t = T[lang];
  document.getElementById('lName').textContent = t.name;
  document.getElementById('lPhone').textContent = t.phone;
  document.getElementById('lArea').textContent = t.area;
  document.getElementById('joinBtn').textContent = t.btn;
}
async function handleJoin(e) {
  e.preventDefault();
  const name = document.getElementById('fName').value.trim();
  const phone = document.getElementById('fPhone').value.trim();
  const area = document.getElementById('fArea').value.trim();
  const errEl = document.getElementById('errMsg');
  errEl.hidden = true;
  if (!/^[0-9]{10}$/.test(phone)) {
    errEl.textContent = 'Please enter a valid 10-digit mobile number.';
    errEl.hidden = false; return;
  }
  const btn = document.getElementById('joinBtn');
  btn.disabled = true; btn.textContent = '⏳ Registering…';
  try {
    const res = await fetch('/api/volunteers', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ name, phone, area, missionId: MISSION_ID })
    });
    const data = await res.json();
    if (!res.ok) {
      errEl.textContent = data.error || 'Registration failed. Please try again.';
      errEl.hidden = false;
      btn.disabled = false; btn.textContent = T[lang].btn; return;
    }
    document.getElementById('formArea').hidden = true;
    const t = T[lang];
    if (data.alreadyJoinedMission || data.alreadyRegistered) {
      document.getElementById('alreadyMsg').textContent = t.already;
      document.getElementById('alreadyArea').hidden = false;
    } else {
      document.getElementById('successTitle').textContent = t.ok;
      document.getElementById('successSub').textContent = t.sub;
      document.getElementById('successBadge').textContent = t.badge;
      document.getElementById('successArea').hidden = false;
    }
  } catch(err) {
    errEl.textContent = 'Network error. Please check your connection.'; errEl.hidden = false;
    btn.disabled = false; btn.textContent = T[lang].btn;
  }
}
</script>
</body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ...securityHeaders() });
      res.end(joinPage);
      return;
    }

    // ── Certificate verification standalone page ──────────────────────────────
    if (req.method === "GET" && /^\/verify\/\d+$/.test(url.pathname)) {
      const profileId = Number(url.pathname.split("/")[2]);
      const profile = getPublicVolunteerVerification(profileId);
      const districtName = getSetting("site_district_name", DISTRICT_NAME);
      const verifyPage = `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Certificate Verification — JanPrayas</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&family=Libre+Baskerville:wght@700&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:Inter,sans-serif;background:#F0F4F8;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.card{background:#fff;border-radius:20px;box-shadow:0 8px 40px rgba(0,0,0,0.12);max-width:480px;width:100%;overflow:hidden}
.header{background:linear-gradient(135deg,#1B3A6B,#1E40AF);padding:28px 28px 20px;text-align:center}
.header img{height:56px;margin-bottom:12px}
.header h1{color:#fff;font-family:'Libre Baskerville',serif;font-size:20px;margin-bottom:4px}
.header p{color:rgba(255,255,255,0.75);font-size:13px}
.body{padding:28px}
.status-ok{background:#DCFCE7;border:1.5px solid #16A34A;border-radius:12px;padding:16px 18px;margin-bottom:20px}
.status-fail{background:#FEE2E2;border:1.5px solid #DC2626;border-radius:12px;padding:16px 18px;margin-bottom:20px}
.status-icon{font-size:28px;margin-bottom:8px}
.status-label{font-size:13px;font-weight:700;color:#166534;letter-spacing:.5px;text-transform:uppercase}
.status-label.fail{color:#B91C1C}
.vol-name{font-family:'Libre Baskerville',serif;font-size:28px;color:#1B3A6B;margin:10px 0 4px}
.vol-area{font-size:14px;color:#6B7280;margin-bottom:12px}
.rank-pill{display:inline-block;background:#1B3A6B;color:#fff;font-size:12px;font-weight:700;border-radius:20px;padding:4px 14px;letter-spacing:.5px}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:20px 0}
.stat{background:#F8FAFC;border-radius:10px;padding:12px 8px;text-align:center}
.stat-val{font-size:22px;font-weight:800;color:#1B3A6B}
.stat-lbl{font-size:11px;color:#6B7280;margin-top:2px}
.since{font-size:12px;color:#9CA3AF;margin-top:12px}
.footer{padding:16px 28px;border-top:1px solid #E5E7EB;background:#F8FAFC;text-align:center;font-size:12px;color:#9CA3AF}
.footer a{color:#1E40AF;text-decoration:none;font-weight:600}
</style></head><body>
<div class="card">
  <div class="header">
    <img src="/assets/janprayas-logo.png" alt="JanPrayas">
    <h1>Certificate Verification</h1>
    <p>JanPrayas Citizen Engagement Platform · ${escapeHtml(districtName)}</p>
  </div>
  <div class="body">
    ${profile.valid ? `
    <div class="status-ok">
      <div class="status-icon">✅</div>
      <div class="status-label">Authentic — Verified JanPrayas Volunteer</div>
    </div>
    <div class="vol-name">${escapeHtml(profile.name)}</div>
    <div class="vol-area">${escapeHtml(profile.area || "—")}</div>
    <div class="rank-pill">${escapeHtml(profile.civicRankEn || "Volunteer")}</div>
    <div class="stats">
      <div class="stat"><div class="stat-val">${profile.points}</div><div class="stat-lbl">Points</div></div>
      <div class="stat"><div class="stat-val">${profile.missions}</div><div class="stat-lbl">Missions</div></div>
      <div class="stat"><div class="stat-val">${profile.completedCount}</div><div class="stat-lbl">Completed</div></div>
    </div>
    ${profile.memberSince ? `<div class="since">Volunteer since ${new Date(profile.memberSince).toLocaleDateString("en-IN", { month: "long", year: "numeric" })}</div>` : ""}
    <div style="margin-top:14px;font-size:12px;color:#6B7280;line-height:1.6">This information is fetched live from official JanPrayas records and confirms the authenticity of this volunteer credential.</div>
    ` : `
    <div class="status-fail">
      <div class="status-icon">❌</div>
      <div class="status-label fail">Not Verified</div>
      <div style="font-size:13px;color:#B91C1C;margin-top:6px">This certificate or ID does not match any record in the JanPrayas system. It may be forged or invalid.</div>
    </div>
    `}
  </div>
  <div class="footer">
    <a href="/">← Return to JanPrayas Portal</a><br>
    <span style="margin-top:4px;display:block">${escapeHtml(districtName)} District · janprayas.in</span>
  </div>
</div>
</body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...securityHeaders() });
      res.end(verifyPage);
      return;
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      const index = getIndexCache();
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        ETag: index.etag,
        Vary: "Accept-Encoding",
        ...securityHeaders()
      };
      if (etagMatches(res, index.etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const encoding = acceptedEncoding(res);
      const body = encoding === "br" ? index.br : encoding === "gzip" ? index.gzip : index.raw;
      if (encoding) headers["Content-Encoding"] = encoding;
      headers["Content-Length"] = String(body.length);
      res.writeHead(200, headers);
      res.end(body);
      return;
    }

    if (url.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    // ── Static logo/emblem assets used by the certificate & ID card canvases ──
    // Deliberately narrow: only serves flat filenames (no path traversal) with
    // an allow-listed image extension, straight out of /assets.
    if (req.method === "GET" && /^\/assets\/[A-Za-z0-9][A-Za-z0-9._-]*\.(png|svg)$/.test(url.pathname)) {
      const fileName = path.basename(url.pathname);
      const filePath = path.join(ASSETS_DIR, fileName);
      if (path.dirname(filePath) === ASSETS_DIR && fs.existsSync(filePath)) {
        const asset = getAssetCache(fileName, filePath);
        const headers = {
          "Content-Type": asset.contentType,
          "Cache-Control": "public, max-age=2592000",
          ETag: asset.etag,
          Vary: "Accept-Encoding",
          ...securityHeaders()
        };
        if (etagMatches(res, asset.etag)) {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        const encoding = acceptedEncoding(res);
        const body = encoding === "br" && asset.br ? asset.br
          : encoding === "gzip" && asset.gzip ? asset.gzip
          : asset.raw;
        if (body !== asset.raw) headers["Content-Encoding"] = encoding;
        headers["Content-Length"] = String(body.length);
        res.writeHead(200, headers);
        res.end(body);
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/api/admin/ai-auto-decisions") {
      requireAdmin(req);
      const rows = db.prepare("SELECT * FROM ai_auto_decisions ORDER BY created_at DESC LIMIT 200").all();
      return sendJson(res, 200, { decisions: rows });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/ai-auto-approve/run") {
      requireAdmin(req);
      const result = await runAutoApprovalBatch();
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === "GET" && url.pathname === "/api/admin/whatsapp-notifications") {
      requireAdmin(req);
      const rows = db.prepare("SELECT * FROM whatsapp_notifications ORDER BY created_at DESC LIMIT 200").all();
      return sendJson(res, 200, { notifications: rows });
    }

    if (req.method === "POST" && url.pathname === "/api/admin/whatsapp-notifications/test") {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const to = String(body.to || "").trim();
      const msg = String(body.message || "🙏 JanPrayas WhatsApp integration test. यह एक परीक्षण संदेश है।").trim();
      if (!to) throw publicError(400, "Recipient number required.");
      const result = await sendWhatsAppMessage(to, msg);
      return sendJson(res, 200, result);
    }

    sendJson(res, 404, { error: "Not found." });
  } catch (error) {
    const status = error.statusCode || 500;
    sendJson(res, status, { error: error.publicMessage || error.message || "Unexpected server error." });
  }
});

// ── AI Auto-Approval (3-day rule) ────────────────────────────────────────────

async function runAutoApprovalBatch() {
  const apiKey = process.env.GOOGLE_API_KEY;
  const thresholdMs = 3 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  let processed = 0;

  // --- Pending community missions ---
  const pendingMissions = db.prepare(`
    SELECT id, title, description, created_at FROM missions
    WHERE approval_status = 'pending' AND source_type = 'community' AND archived_at IS NULL
  `).all();

  for (const m of pendingMissions) {
    const age = now - new Date(m.created_at).getTime();
    if (age < thresholdMs) continue;
    const alreadyDone = db.prepare("SELECT id FROM ai_auto_decisions WHERE item_type='mission' AND item_id=?").get(m.id);
    if (alreadyDone) continue;

    let decision = "approve";
    let reasoning = "Auto-approved after 3 days: no admin action taken. The mission appears to be a genuine civic activity.";

    if (apiKey) {
      const result = await callClaude(
        `You are a content moderator for JanPrayas, a citizen engagement portal for Dhamtari district, Chhattisgarh, India. Review this community mission proposal for legitimacy. Respond ONLY with JSON: {"decision":"approve"|"reject","reason":"1-2 sentence explanation"}. APPROVE all genuine civic or community activities. REJECT only clear spam, commercial promotions, or gibberish.`,
        `Mission Title: ${m.title}\nDescription: ${m.description || "(none provided)"}`
      );
      if (result && result.decision) {
        decision = result.decision;
        reasoning = result.reason || reasoning;
      }
    }

    if (decision === "approve") {
      db.prepare("UPDATE missions SET approval_status='approved', ai_flag='ok', ai_flag_reason=? WHERE id=?")
        .run("AI auto-approved after 3-day waiting period: " + reasoning, m.id);
      try { ensureCheckInCode(m.id); } catch(e) {}
    } else {
      db.prepare("UPDATE missions SET approval_status='rejected', ai_flag='rejected', ai_flag_reason=? WHERE id=?")
        .run("AI auto-rejected after 3-day waiting period: " + reasoning, m.id);
    }

    db.prepare("INSERT INTO ai_auto_decisions (item_type, item_id, item_label, decision, reasoning, created_at) VALUES (?,?,?,?,?,?)")
      .run("mission", m.id, m.title, decision, reasoning, isoNow());
    writeAuditLog(`ai_auto_${decision}`, "mission", m.id, `AI auto-${decision}d after 3 days: ${reasoning}`);
    processed++;
  }

  // --- Pending organization registrations ---
  const pendingOrgs = db.prepare(`
    SELECT id, name, description, created_at FROM organizations WHERE status = 'pending'
  `).all();

  for (const org of pendingOrgs) {
    const age = now - new Date(org.created_at).getTime();
    if (age < thresholdMs) continue;
    const alreadyDone = db.prepare("SELECT id FROM ai_auto_decisions WHERE item_type='organization' AND item_id=?").get(org.id);
    if (alreadyDone) continue;

    let decision = "approve";
    let reasoning = "Auto-approved after 3 days: no admin action taken. The organization appears to be a legitimate civic group.";

    if (apiKey) {
      const result = await callClaude(
        `You are a reviewer for JanPrayas, a citizen engagement platform in Dhamtari, Chhattisgarh. Evaluate this organization registration for legitimacy. Respond ONLY with JSON: {"decision":"approve"|"reject","reason":"1-2 sentence explanation"}. APPROVE genuine NGOs, schools, clubs, government bodies, community groups, resident welfare associations, or any organization with a civic purpose. REJECT only clearly fake, commercial, or spammy registrations.`,
        `Organization Name: ${org.name}\nDescription: ${org.description || "(none provided)"}`
      );
      if (result && result.decision) {
        decision = result.decision;
        reasoning = result.reason || reasoning;
      }
    }

    db.prepare("UPDATE organizations SET status=?, updated_at=? WHERE id=?").run(
      decision === "approve" ? "approved" : "rejected", isoNow(), org.id
    );

    if (decision === "approve") {
      const pendingOrgMissions = db.prepare(
        "SELECT id FROM missions WHERE org_id=? AND approval_status='pending' AND archived_at IS NULL"
      ).all(org.id);
      for (const pm of pendingOrgMissions) {
        db.prepare("UPDATE missions SET approval_status='approved', ai_flag='ok', ai_flag_reason=? WHERE id=?")
          .run("Auto-approved: organization AI-verified after 3-day wait.", pm.id);
        try { ensureCheckInCode(pm.id); } catch(e) {}
      }
    }

    db.prepare("INSERT INTO ai_auto_decisions (item_type, item_id, item_label, decision, reasoning, created_at) VALUES (?,?,?,?,?,?)")
      .run("organization", org.id, org.name, decision, reasoning, isoNow());
    writeAuditLog(`ai_auto_${decision}`, "organization", org.id, `AI auto-${decision}d after 3 days: ${reasoning}`);
    processed++;
  }

  // --- Pending QR check-ins ---
  const pendingQrCheckins = db.prepare(`
    SELECT vp.id, vp.ai_flag, vp.created_at, vp.mission_id,
           vp.volunteer_name, vp.volunteer_phone
    FROM volunteer_participations vp
    WHERE vp.checkin_method = 'qr_new'
  `).all();

  for (const ci of pendingQrCheckins) {
    const age = now - new Date(ci.created_at).getTime();
    if (age < thresholdMs) continue;
    const alreadyDone = db.prepare("SELECT id FROM ai_auto_decisions WHERE item_type='checkin' AND item_id=?").get(ci.id);
    if (alreadyDone) continue;

    const isFraud = ci.ai_flag === "high_frequency";
    const decision = isFraud ? "reject" : "approve";
    const reasoning = isFraud
      ? "Auto-rejected: flagged as high-frequency/suspicious check-in pattern. Requires manual review if contested."
      : "Auto-approved after 3 days: no admin action taken. No suspicious patterns detected.";

    if (decision === "approve") {
      db.prepare("UPDATE volunteer_participations SET checkin_method='qr', ai_flag='ok' WHERE id=?").run(ci.id);
    } else {
      db.prepare("UPDATE volunteer_participations SET checkin_method='rejected', ai_flag='rejected' WHERE id=?").run(ci.id);
    }

    db.prepare("INSERT INTO ai_auto_decisions (item_type, item_id, item_label, decision, reasoning, created_at) VALUES (?,?,?,?,?,?)")
      .run("checkin", ci.id, `${ci.volunteer_name || "Unknown"} (Mission #${ci.mission_id})`, decision, reasoning, isoNow());
    writeAuditLog(`ai_auto_${decision}`, "volunteer_participation", ci.id, `Check-in AI auto-${decision}d after 3 days: ${reasoning}`);
    processed++;
  }

  if (processed > 0) {
    console.log(`[AI-AutoApprove] Processed ${processed} item(s).`);
  }
  return { processed };
}

// ── WhatsApp Business API ────────────────────────────────────────────────────

async function sendWhatsAppMessage(to, message) {
  if (!WHATSAPP_PHONE_ID || !WHATSAPP_TOKEN) return { ok: false, error: "WhatsApp not configured." };
  try {
    const res = await fetch(`https://graph.facebook.com/v18.0/${WHATSAPP_PHONE_ID}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${WHATSAPP_TOKEN}`
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body: message, preview_url: false }
      })
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error?.message || "API error" };
    return { ok: true, messageId: data.messages?.[0]?.id };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function broadcastWhatsApp(type, referenceId, message) {
  const recipients = [];
  const rawRecipients = process.env.WHATSAPP_RECIPIENTS || "";
  if (rawRecipients) {
    rawRecipients.split(",").map(r => r.trim()).filter(Boolean).forEach(r => recipients.push(r));
  }
  const groupId = process.env.WHATSAPP_GROUP_ID || "";
  if (groupId) recipients.push(groupId);

  if (!recipients.length) {
    db.prepare("INSERT INTO whatsapp_notifications (type, reference_id, message, recipients, status, error, created_at) VALUES (?,?,?,?,?,?,?)")
      .run(type, referenceId, message, "", "skipped", "No recipients configured", isoNow());
    return;
  }

  const errors = [];
  for (const recipient of recipients) {
    const result = await sendWhatsAppMessage(recipient, message);
    if (!result.ok) errors.push(`${recipient}: ${result.error}`);
  }

  const status = errors.length === 0 ? "sent" : (errors.length === recipients.length ? "failed" : "partial");
  db.prepare("INSERT INTO whatsapp_notifications (type, reference_id, message, recipients, status, error, sent_at, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(type, referenceId, message, recipients.join(","), status, errors.join("; "), isoNow(), isoNow());
}

async function generateAndBroadcastMissionAnnouncement(missionId) {
  const mission = db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId);
  if (!mission) return;
  const org = mission.org_id ? db.prepare("SELECT name FROM organizations WHERE id = ?").get(mission.org_id) : null;

  let message = `🌟 नई गतिविधि | New Mission on JanPrayas!\n\n📋 ${mission.title}\n📍 ${mission.location || "Dhamtari"}\n📅 ${mission.date_start || "Date TBD"}\n${org ? `🏢 By: ${org.name}\n` : ""}${mission.description ? "\n" + mission.description.slice(0, 200) : ""}\n\n👉 जनप्रयास पोर्टल पर रजिस्टर करें और भाग लें!\nRegister on the JanPrayas portal to participate!\n\n#JanPrayas #Dhamtari #CivicEngagement`;

  if (process.env.GOOGLE_API_KEY) {
    const aiMsg = await callGeminiRaw(
      "You write short, enthusiastic WhatsApp announcements in a friendly mix of Hindi and English for civic activities in Dhamtari district, Chhattisgarh. Keep it under 300 words. Use emojis. End with a call to action to register on the JanPrayas portal.",
      `Announce this civic mission:\nTitle: ${mission.title}\nLocation: ${mission.location || "Dhamtari"}\nDate: ${mission.date_start || "TBD"}\nDescription: ${mission.description || "(not provided)"}\nOrganizer: ${org?.name || "JanPrayas Team"}`
    );
    if (aiMsg && typeof aiMsg === "string" && aiMsg.length > 20) {
      message = aiMsg;
    }
  }

  broadcastWhatsApp("mission_announced", missionId, message).catch(e => console.error("[WhatsApp]", e.message));
}

async function generateAndBroadcastMissionCompletion(missionId) {
  const mission = db.prepare("SELECT * FROM missions WHERE id = ?").get(missionId);
  if (!mission) return;
  const turnout = mission.actual_turnout || 0;

  let message = `✅ गतिविधि संपन्न | Mission Completed!\n\n🎉 ${mission.title}\n👥 ${turnout} volunteers participated\n📍 ${mission.location || "Dhamtari"}\n${mission.outcome_note ? "\n📝 " + mission.outcome_note.slice(0, 200) : ""}\n\nधन्यवाद सभी प्रतिभागियों को! | Thank you to all participants!\n\n#JanPrayas #CivicEngagement #Dhamtari`;

  if (process.env.GOOGLE_API_KEY) {
    const aiMsg = await callGeminiRaw(
      "You write short, celebratory WhatsApp messages in a mix of Hindi and English for completed civic events in Dhamtari, Chhattisgarh. Keep it under 300 words. Use emojis. Celebrate the volunteers and their contribution.",
      `Mission just completed:\nTitle: ${mission.title}\nVolunteers who participated: ${turnout}\nLocation: ${mission.location || "Dhamtari"}\nOutcome: ${mission.outcome_note || "(not provided)"}`
    );
    if (aiMsg && typeof aiMsg === "string" && aiMsg.length > 20) {
      message = aiMsg;
    }
  }

  broadcastWhatsApp("mission_completed", missionId, message).catch(e => console.error("[WhatsApp]", e.message));
}

async function autoGenerateMissionAnnouncement(missionId) {
  const mission = db.prepare("SELECT m.*, o.name AS org_name FROM missions m LEFT JOIN organizations o ON o.id=m.org_id WHERE m.id=?").get(missionId);
  if (!mission) return;
  const existing = db.prepare("SELECT id FROM announcements WHERE source='auto_mission' AND source_id=?").get(missionId);
  if (existing) return;
  const orgLabel = mission.org_name ? ` | ${mission.org_name}` : "";
  const dateLabel = mission.date_start || mission.date || "";
  const loc = mission.location || mission.ward || "Dhamtari";
  let text = `${mission.emoji || "🌟"} ${mission.title} — ${dateLabel} at ${loc}${orgLabel}`;
  if (process.env.GOOGLE_API_KEY) {
    const aiText = await callGeminiRaw(
      "You write short, punchy one-line announcements for civic mission activities in Dhamtari district, Chhattisgarh. Max 120 characters. Include the mission name, date, and location. No quotation marks. Use an emoji at the start. Reply with ONLY the announcement text, nothing else.",
      `Mission: ${mission.title}\nDate: ${dateLabel}\nLocation: ${loc}\nOrganizer: ${mission.org_name || "JanPrayas"}\nCategory: ${mission.category || "Community"}`
    );
    if (aiText && typeof aiText === "string" && aiText.length > 10 && aiText.length <= 200) {
      text = aiText.trim().replace(/^["']|["']$/g, "");
    }
  }
  db.prepare("INSERT INTO announcements (text, source, source_id, created_at) VALUES (?,?,?,?)").run(text, "auto_mission", missionId, isoNow());
  const autoCount = db.prepare("SELECT COUNT(*) n FROM announcements WHERE source='auto_mission'").get().n;
  if (autoCount > 10) {
    const oldest = db.prepare("SELECT id FROM announcements WHERE source='auto_mission' ORDER BY created_at ASC LIMIT ?").all(autoCount - 10);
    oldest.forEach(r => db.prepare("DELETE FROM announcements WHERE id=?").run(r.id));
  }
}

server.listen(PORT, () => {
  console.log(`JanPrayas portal running on http://localhost:${PORT}`);
  if (ALLOWED_ORIGIN === "*") {
    console.warn("[WARN] PRAYAS_ALLOWED_ORIGIN is not set — CORS allows all origins. Set this env var to your domain before going public.");
  }
  // Log DB path and row counts on every startup so any path mismatch is
  // immediately visible in Railway logs.
  try {
    const vols = db.prepare("SELECT COUNT(*) AS n FROM volunteer_profiles").get().n;
    const miss = db.prepare("SELECT COUNT(*) AS n FROM missions").get().n;
    const part = db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations").get().n;
    console.log(`[DB] Path: ${DB_PATH}`);
    console.log(`[DB] Volunteers: ${vols} | Missions: ${miss} | Participations: ${part}`);
    if (vols === 0 && miss === 0) {
      console.warn("[DB] WARNING: Database appears empty — verify the volume is mounted at the correct path.");
    }
  } catch (e) {
    console.error("[DB] Could not read startup stats:", e.message);
  }
  // Schedule a daily backup using VACUUM INTO so data survives even if the
  // volume configuration ever changes. Keeps 7 rolling days of backups.
  function backupDatabase() {
    const backupDir = path.join(path.dirname(DB_PATH), "backups");
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      const date = new Date().toISOString().slice(0, 10);
      const dest = path.join(backupDir, `prayas-${date}.sqlite`);
      if (!fs.existsSync(dest)) {
        db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
        console.log(`[DB] Backup written: ${dest}`);
        const kept = fs.readdirSync(backupDir)
          .filter((f) => f.startsWith("prayas-") && f.endsWith(".sqlite"))
          .sort();
        kept.slice(0, Math.max(0, kept.length - 7)).forEach((f) => {
          try { fs.unlinkSync(path.join(backupDir, f)); } catch (_) {}
        });
      }
    } catch (e) {
      console.error("[DB] Backup failed:", e.message);
    }
  }
  setTimeout(backupDatabase, 60_000);                  // 1 min after startup
  setInterval(backupDatabase, 24 * 60 * 60 * 1000);   // then every 24 hours
  // AI auto-approval: runs once 5 min after startup, then every hour
  setTimeout(() => runAutoApprovalBatch().catch(e => console.error("[AI-AutoApprove]", e.message)), 5 * 60 * 1000);
  setInterval(() => runAutoApprovalBatch().catch(e => console.error("[AI-AutoApprove]", e.message)), 60 * 60 * 1000);
});

function gracefulShutdown(signal) {
  console.log(`[${signal}] Closing server gracefully...`);
  server.close(() => {
    console.log("HTTP server closed.");
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Set PRAYAS_ALLOWED_ORIGIN to your domain in production (e.g. "https://janprayas.example.com").
// Defaults to "*" for local development only.
const ALLOWED_ORIGIN = process.env.PRAYAS_ALLOWED_ORIGIN || "*";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}

function securityHeaders() {
  return {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy":
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com; " +
      "font-src 'self' https://fonts.gstatic.com https://cdnjs.cloudflare.com; " +
      "img-src 'self' data: blob: https:; " +
      "connect-src 'self';"
  };
}

function sendCsv(res, csvContent) {
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Cache-Control": "no-cache",
    ...corsHeaders(),
    ...securityHeaders()
  });
  // A leading UTF-8 BOM does two things: it stops Excel from mis-detecting a
  // CSV whose header starts with "ID" as an old SYLK file, and it makes Excel
  // render non-ASCII (Hindi) text correctly instead of as mojibake.
  res.end("﻿" + csvContent);
}

function stripHtml(value) {
  return String(value || "").replace(/<[^>]*>/g, "").trim();
}

// ── Compression / ETag helpers (egress reduction) ────────────────────────────
// The portal previously sent the 1 MB index.html and the full bootstrap JSON
// uncompressed with no ETag on every visit. These helpers add gzip/brotli
// negotiation and conditional-request (304) support without changing any
// response shape. The request's Accept-Encoding / If-None-Match are stashed
// on `res` by the server handler so existing sendJson call sites stay as-is.

function acceptedEncoding(res) {
  const header = String(res._acceptEncoding || "").toLowerCase();
  if (!header) return null;
  const tokens = header.split(",").map((part) => {
    const [name, ...params] = part.trim().split(";");
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return { name: name.trim(), q: Number.isNaN(q) ? 0 : q };
  });
  const usable = (name) => {
    const token = tokens.find((t) => t.name === name) || tokens.find((t) => t.name === "*");
    return token && token.q > 0;
  };
  if (usable("br")) return "br";
  if (usable("gzip")) return "gzip";
  return null;
}

function compressBuffer(buffer, encoding) {
  if (encoding === "br") return zlib.brotliCompressSync(buffer, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  if (encoding === "gzip") return zlib.gzipSync(buffer, { level: 6 });
  return buffer;
}

function makeEtag(buffer) {
  return `"${crypto.createHash("sha1").update(buffer).digest("hex")}"`;
}

function etagMatches(res, etag) {
  const header = String(res._ifNoneMatch || "").trim();
  if (!header) return false;
  return header.split(",").map((part) => part.trim().replace(/^W\//, "")).includes(etag);
}

// Sends a pre-serialized JSON buffer with optional ETag revalidation and
// compression. options: { etag, cacheControl }
function sendJsonBuffer(res, statusCode, body, options = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": options.cacheControl || "no-cache",
    ...corsHeaders(),
    ...securityHeaders()
  };
  if (options.etag) {
    headers.ETag = options.etag;
    headers.Vary = "Accept-Encoding";
    if (statusCode === 200 && etagMatches(res, options.etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let payload = body;
  if (body.length >= 1024) {
    const encoding = acceptedEncoding(res);
    if (encoding) {
      payload = compressBuffer(body, encoding);
      headers["Content-Encoding"] = encoding;
      headers.Vary = "Accept-Encoding";
    }
  }
  headers["Content-Length"] = String(payload.length);
  res.writeHead(statusCode, headers);
  res.end(payload);
}

function sendJson(res, statusCode, payload, options = {}) {
  sendJsonBuffer(res, statusCode, Buffer.from(JSON.stringify(payload), "utf8"), options);
}

// index.html is read and compressed once, then served from memory. ETag +
// no-cache means repeat visits revalidate cheaply (304, ~0 bytes) while a
// new deploy is picked up immediately.
let indexCache = null;
function getIndexCache() {
  if (!indexCache) {
    const raw = fs.readFileSync(INDEX_PATH);
    indexCache = {
      raw,
      gzip: zlib.gzipSync(raw, { level: 6 }),
      br: zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }),
      etag: makeEtag(raw)
    };
  }
  return indexCache;
}

// Static assets (logos/emblems) cached in memory with ETags. Filenames are
// not versioned, so use a long but finite max-age rather than immutable.
const assetCache = new Map(); // fileName -> { raw, gzip, etag, contentType }
function getAssetCache(fileName, filePath) {
  let entry = assetCache.get(fileName);
  if (!entry) {
    const raw = fs.readFileSync(filePath);
    const ext = path.extname(fileName).toLowerCase();
    entry = {
      raw,
      // PNGs are already compressed; only SVG benefits.
      gzip: ext === ".svg" ? zlib.gzipSync(raw, { level: 6 }) : null,
      br: ext === ".svg" ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : null,
      etag: makeEtag(raw),
      contentType: ext === ".svg" ? "image/svg+xml" : "image/png"
    };
    assetCache.set(fileName, entry);
  }
  return entry;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2_500_000) {
        reject(publicError(413, "Request body is too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(publicError(400, "Invalid JSON payload."));
      }
    });
    req.on("error", reject);
  });
}

function publicError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.publicMessage = message;
  return error;
}

function isoNow() {
  return new Date().toISOString();
}

function displayDate(value = isoNow()) {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric"
  }).format(new Date(value));
}

function formatMissionDateRange(dateStart, dateEnd) {
  try {
    const opts = { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true };
    const start = new Intl.DateTimeFormat("en-IN", opts).format(new Date(dateStart));
    if (!dateEnd) return start;
    const endDate = new Date(dateEnd);
    const startDate = new Date(dateStart);
    const sameDay = startDate.toDateString() === endDate.toDateString();
    if (sameDay) {
      const timeOpts = { hour: "numeric", minute: "2-digit", hour12: true };
      const endTime = new Intl.DateTimeFormat("en-IN", timeOpts).format(endDate);
      return `${start} – ${endTime}`;
    }
    return `${start} – ${new Intl.DateTimeFormat("en-IN", opts).format(endDate)}`;
  } catch(e) {
    return dateStart;
  }
}

function getSetting(key, fallback = "") {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

function seedDatabase() {
  const missionCount = db.prepare("SELECT COUNT(*) AS count FROM missions").get().count;
  if (missionCount > 0) return;

  setSetting("portal_data_mode", "demo");
  setSetting("newsletter_subscriber_base", "847");
  setSetting("newsletter_draft_subject", "District Update");
  setSetting("newsletter_draft_body", "Write your newsletter body to preview it here.");

  const insertAnnouncement = db.prepare("INSERT INTO announcements (text, is_demo, created_at) VALUES (?, 1, ?)");
  seedAnnouncements.forEach((text, index) => {
    insertAnnouncement.run(text, new Date(Date.now() - index * 60_000).toISOString());
  });

  const insertMission = db.prepare(`
    INSERT INTO missions (
      category, ward, emoji, bg, title, desc, date, location, volunteers, total, status, source_type, approval_status, host_name, host_phone, host_email, nodal_department, is_demo, coordinator, duration, age, impact, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admin', 'approved', '', '', '', '', 1, ?, ?, ?, ?, ?)
  `);
  const insertDiscussion = db.prepare(`
    INSERT INTO mission_discussions (mission_id, name, text, time_label, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);

  seedMissions.forEach((mission, missionIndex) => {
    const createdAt = new Date(Date.now() - missionIndex * 3_600_000).toISOString();
    const result = insertMission.run(
      mission.category,
      mission.ward,
      mission.emoji,
      mission.bg,
      mission.title,
      mission.desc,
      mission.date,
      mission.location,
      mission.volunteers,
      mission.total,
      mission.status,
      mission.coordinator,
      mission.duration,
      mission.age,
      mission.impact,
      createdAt
    );
    mission.discussion.forEach((entry, discussionIndex) => {
      insertDiscussion.run(
        Number(result.lastInsertRowid),
        entry.name,
        entry.text,
        entry.time,
        new Date(Date.now() - discussionIndex * 60_000).toISOString()
      );
    });
  });

  const insertFund = db.prepare(`
    INSERT INTO funds (mission_id, title, emoji, color, target, raised, donors, days_left)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  seedFunds.forEach((fund) => {
    insertFund.run(fund.missionId, fund.title, fund.emoji, fund.color, fund.target, fund.raised, fund.donors, fund.daysLeft);
  });

  const insertStory = db.prepare(`
    INSERT INTO stories (
      contributor, initials, color, role, title, story, bg, emoji, tags_json, likes, image_url, is_demo, date_label, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const insertStoryComment = db.prepare(`
    INSERT INTO story_comments (story_id, name, text, time_label, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  seedStories.forEach((story, storyIndex) => {
    const createdAt = new Date(Date.now() - storyIndex * 5_400_000).toISOString();
    const result = insertStory.run(
      story.contributor,
      story.initials,
      story.color,
      story.role,
      story.title,
      story.story,
      story.bg,
      story.emoji,
      JSON.stringify(story.tags),
      story.likes,
      story.imageUrl,
      displayDate(createdAt),
      createdAt
    );
    story.comments.forEach((comment, commentIndex) => {
      insertStoryComment.run(
        Number(result.lastInsertRowid),
        comment.name,
        comment.text,
        comment.time,
        new Date(Date.now() - commentIndex * 60_000).toISOString()
      );
    });
  });

  const insertLeader = db.prepare(`
    INSERT INTO leaders (name, area, initials, color, points, missions, rank_label, cls, badges_json, attended_json, is_demo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);
  seedLeaders.forEach((leader) => {
    insertLeader.run(
      leader.name,
      leader.area,
      leader.initials,
      leader.color,
      leader.points,
      leader.missions,
      leader.rank,
      leader.cls,
      JSON.stringify(leader.badges),
      JSON.stringify(leader.attended)
    );
  });
}

function migrateLegacyDemoRecords() {
  seedAnnouncements.forEach((text) => {
    db.prepare("UPDATE announcements SET is_demo = 1 WHERE text = ?").run(text);
  });
  seedMissions.forEach((mission) => {
    db.prepare("UPDATE missions SET is_demo = 1, source_type = COALESCE(NULLIF(source_type, ''), 'admin'), approval_status = COALESCE(NULLIF(approval_status, ''), 'approved') WHERE title = ?").run(mission.title);
  });
  seedStories.forEach((story) => {
    db.prepare("UPDATE stories SET is_demo = 1 WHERE title = ?").run(story.title);
  });
  seedLeaders.forEach((leader) => {
    db.prepare("UPDATE leaders SET is_demo = 1 WHERE name = ?").run(leader.name);
  });
}

function createAdminToken(user) {
  const isSuperAdmin = user.role === "super_admin";
  const payload = {
    uid: user.id,
    name: user.name,
    username: user.username,
    role: user.role,
    scope: user.scope_ward || "",
    canDelete: isSuperAdmin || Boolean(user.can_delete),
    canManageSettings: isSuperAdmin || Boolean(user.can_manage_settings),
    canApproveMissions: isSuperAdmin || Boolean(user.can_approve_missions),
    canManageOrgs: isSuperAdmin || Boolean(user.can_manage_orgs),
    canPostAnnouncements: isSuperAdmin || Boolean(user.can_post_announcements),
    canExportData: isSuperAdmin || Boolean(user.can_export_data),
    canFloatMissions: isSuperAdmin || Boolean(user.can_float_missions),
    exp: Date.now() + TOKEN_TTL_MS
  };
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signature = signValue(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

function requireAdmin(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) {
    throw publicError(401, "Admin authentication required.");
  }
  return verifyAdminToken(token);
}

// Non-throwing check for endpoints (like /api/bootstrap) that serve both the
// public site and the logged-in admin panel from the same handler: returns
// the verified admin payload, or null for anonymous/invalid/expired tokens —
// never throws, so a public visitor with no token just gets null.
function tryGetAdmin(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;
  try {
    return verifyAdminToken(token);
  } catch (error) {
    return null;
  }
}

function requireSuperAdmin(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin") {
    throw publicError(403, "Only the district administrator can do this.");
  }
  return admin;
}

function requireCanDelete(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canDelete) {
    throw publicError(403, "You do not have permission to delete records. Ask the district admin to enable this for your account.");
  }
  return admin;
}

function requireCanManageSettings(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canManageSettings) {
    throw publicError(403, "You do not have permission to change platform settings. Ask the district admin to enable this for your account.");
  }
  return admin;
}

function requireCanApproveMissions(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canApproveMissions) {
    throw publicError(403, "You do not have permission to approve or reject mission requests.");
  }
  return admin;
}

function requireCanManageOrgs(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canManageOrgs) {
    throw publicError(403, "You do not have permission to manage organizations.");
  }
  return admin;
}

function requireCanPostAnnouncements(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canPostAnnouncements) {
    throw publicError(403, "You do not have permission to post announcements.");
  }
  return admin;
}

function requireCanFloatMissions(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canFloatMissions) {
    throw publicError(403, "You do not have permission to create new missions. Ask the district admin to enable 'Float new missions' for your account.");
  }
  return admin;
}

function requireCanExportData(req) {
  const admin = requireAdmin(req);
  if (admin.role !== "super_admin" && !admin.canExportData) {
    throw publicError(403, "You do not have permission to export data.");
  }
  return admin;
}

// Coordinators may only act on missions in their own ward/block. Super admins
// (district / CEO Janpad level) are unrestricted.
function assertMissionScope(admin, missionId) {
  if (!admin || admin.role !== "coordinator") return;
  const row = db.prepare("SELECT ward FROM missions WHERE id = ?").get(missionId);
  if (!row) throw publicError(404, "Mission not found.");
  if (String(row.ward || "").trim() !== String(admin.scope || "").trim()) {
    throw publicError(403, "This mission belongs to a different block. You can only manage missions in your own block.");
  }
}

function verifyAdminToken(token) {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) {
    throw publicError(401, "Invalid admin token.");
  }
  const expected = signValue(encodedPayload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw publicError(401, "Invalid admin token.");
  }
  const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  if (!payload.exp || Date.now() > payload.exp) {
    throw publicError(401, "Admin session expired.");
  }
  return payload;
}

// ── Admin user accounts (district admin + block/ward coordinators) ──────────

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { hash, salt };
}

function verifyPassword(password, hash, salt) {
  const attempt = crypto.scryptSync(String(password), salt, 64).toString("hex");
  const a = Buffer.from(attempt, "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Organization accounts (NGOs / civic groups on the Organizational Showcase) ──
// Uses the same signed-token mechanism as admin auth (see createAdminToken /
// verifyAdminToken above), but with its own `type: "org"` marker so an org
// token can never be replayed against an admin-only route and vice versa.

function createOrgToken(org) {
  const payload = {
    type: "org",
    oid: org.id,
    name: org.name,
    username: org.username,
    exp: Date.now() + ORG_TOKEN_TTL_MS
  };
  const encodedPayload = base64Url(JSON.stringify(payload));
  const signature = signValue(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

function verifyOrgToken(token) {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) {
    throw publicError(401, "Invalid organization session.");
  }
  const expected = signValue(encodedPayload);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw publicError(401, "Invalid organization session.");
  }
  const payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  if (payload.type !== "org") {
    throw publicError(401, "Invalid organization session.");
  }
  if (!payload.exp || Date.now() > payload.exp) {
    throw publicError(401, "Organization session expired. Please log in again.");
  }
  return payload;
}

function requireOrg(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) {
    throw publicError(401, "Organization login required.");
  }
  const payload = verifyOrgToken(token);
  const row = db.prepare("SELECT id, status FROM organizations WHERE id = ?").get(payload.oid);
  if (!row) {
    throw publicError(401, "This organization account no longer exists.");
  }
  if (row.status === "suspended") {
    throw publicError(403, "This organization account has been suspended by the district administration. Contact the district office for details.");
  }
  return payload;
}

function seedAdminUsers() {
  const count = db.prepare("SELECT COUNT(*) AS n FROM admin_users").get().n;
  if (count > 0) return;
  const { hash, salt } = hashPassword(ADMIN_PASSWORD);
  db.prepare(`
    INSERT INTO admin_users (name, username, password_hash, password_salt, role, scope_ward, active, created_at)
    VALUES (?, 'admin', ?, ?, 'super_admin', '', 1, ?)
  `).run(`${DISTRICT_NAME} District Admin`, hash, salt, isoNow());
  console.log('[INFO] Seeded default super admin login — username "admin", password is your PRAYAS_ADMIN_PASSWORD value.');
}

function sanitizeUserRow(row) {
  const isSuperAdmin = row.role === "super_admin";
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    role: row.role,
    scope: row.scope_ward || "",
    active: Boolean(row.active),
    canDelete: isSuperAdmin || Boolean(row.can_delete),
    canManageSettings: isSuperAdmin || Boolean(row.can_manage_settings),
    canApproveMissions: isSuperAdmin || Boolean(row.can_approve_missions),
    canManageOrgs: isSuperAdmin || Boolean(row.can_manage_orgs),
    canPostAnnouncements: isSuperAdmin || Boolean(row.can_post_announcements),
    canExportData: isSuperAdmin || Boolean(row.can_export_data),
    canFloatMissions: isSuperAdmin || Boolean(row.can_float_missions),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || null
  };
}

function listAdminUsers() {
  const rows = db.prepare("SELECT * FROM admin_users ORDER BY role DESC, name ASC").all();
  return rows.map(sanitizeUserRow);
}

function createAdminUser(body) {
  const name = String(body.name || "").trim().slice(0, 100);
  const username = String(body.username || "").trim().toLowerCase().slice(0, 60);
  const password = String(body.password || "");
  const role = body.role === "super_admin" ? "super_admin" : "coordinator";
  const scopeWard = role === "coordinator" ? String(body.scope || "").trim() : "";
  if (!name || !username || !password) {
    throw publicError(400, "Name, username, and password are required.");
  }
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) {
    throw publicError(400, "Username must be 3-60 characters: letters, numbers, dots, dashes, underscores only.");
  }
  if (password.length < 6) {
    throw publicError(400, "Password must be at least 6 characters.");
  }
  // scopeWard is optional — a coordinator with no scope has district-wide access
  const existing = db.prepare("SELECT id FROM admin_users WHERE username = ?").get(username);
  if (existing) {
    throw publicError(409, "That username is already taken.");
  }
  const { hash, salt } = hashPassword(password);
  const canDelete = role === "super_admin" ? 1 : (body.canDelete ? 1 : 0);
  const canManageSettings = role === "super_admin" ? 1 : (body.canManageSettings ? 1 : 0);
  const canApproveMissions = role === "super_admin" ? 1 : (body.canApproveMissions !== false ? 1 : 0);
  const canManageOrgs = role === "super_admin" ? 1 : (body.canManageOrgs !== false ? 1 : 0);
  const canPostAnnouncements = role === "super_admin" ? 1 : (body.canPostAnnouncements !== false ? 1 : 0);
  const canExportData = role === "super_admin" ? 1 : (body.canExportData !== false ? 1 : 0);
  const canFloatMissions = role === "super_admin" ? 1 : (body.canFloatMissions !== false ? 1 : 0);
  db.prepare(`
    INSERT INTO admin_users (name, username, password_hash, password_salt, role, scope_ward, can_delete, can_manage_settings, can_approve_missions, can_manage_orgs, can_post_announcements, can_export_data, can_float_missions, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(name, username, hash, salt, role, scopeWard, canDelete, canManageSettings, canApproveMissions, canManageOrgs, canPostAnnouncements, canExportData, canFloatMissions, isoNow());
  const newId = Number(db.prepare("SELECT last_insert_rowid() AS id").get().id);
  const permFlags = [
    canDelete ? "can_delete" : null, canManageSettings ? "can_manage_settings" : null,
    canApproveMissions ? null : "no_approve_missions", canManageOrgs ? null : "no_manage_orgs",
    canPostAnnouncements ? null : "no_post_announcements", canExportData ? null : "no_export_data",
    canFloatMissions ? null : "no_float_missions"
  ].filter(Boolean).join(", ");
  writeAuditLog("create_user", "admin_user", newId, `Login created for ${name} (${username}) — ${role}${scopeWard ? ", " + scopeWard : ""}${permFlags ? " [" + permFlags + "]" : ""}`, null);
  return { ok: true, id: newId };
}

function toggleAdminUser(userId, admin) {
  const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(userId);
  if (!row) throw publicError(404, "Login not found.");
  if (row.username === "admin" || row.id === admin.uid) {
    throw publicError(400, "You can't deactivate the primary admin login or your own account.");
  }
  const nextActive = row.active ? 0 : 1;
  db.prepare("UPDATE admin_users SET active = ? WHERE id = ?").run(nextActive, userId);
  writeAuditLog(nextActive ? "activate_user" : "deactivate_user", "admin_user", userId, `${row.name} (${row.username}) ${nextActive ? "activated" : "deactivated"}`, admin);
  return { ok: true, active: Boolean(nextActive) };
}

function resetAdminUserPassword(userId, body) {
  const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(userId);
  if (!row) throw publicError(404, "Login not found.");
  const password = String(body.password || "");
  if (password.length < 6) {
    throw publicError(400, "Password must be at least 6 characters.");
  }
  const { hash, salt } = hashPassword(password);
  db.prepare("UPDATE admin_users SET password_hash = ?, password_salt = ? WHERE id = ?").run(hash, salt, userId);
  writeAuditLog("reset_password", "admin_user", userId, `Password reset for ${row.name} (${row.username})`, null);
  return { ok: true };
}

function updateAdminUserPermissions(userId, body, actor) {
  const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(userId);
  if (!row) throw publicError(404, "Login not found.");
  if (row.role === "super_admin") throw publicError(400, "Super admins always have all permissions.");
  const canDelete = body.canDelete ? 1 : 0;
  const canManageSettings = body.canManageSettings ? 1 : 0;
  const canApproveMissions = body.canApproveMissions ? 1 : 0;
  const canManageOrgs = body.canManageOrgs ? 1 : 0;
  const canPostAnnouncements = body.canPostAnnouncements ? 1 : 0;
  const canExportData = body.canExportData ? 1 : 0;
  const canFloatMissions = body.canFloatMissions ? 1 : 0;
  db.prepare(`UPDATE admin_users SET can_delete=?, can_manage_settings=?, can_approve_missions=?, can_manage_orgs=?, can_post_announcements=?, can_export_data=?, can_float_missions=? WHERE id=?`)
    .run(canDelete, canManageSettings, canApproveMissions, canManageOrgs, canPostAnnouncements, canExportData, canFloatMissions, userId);
  writeAuditLog("update_user_permissions", "admin_user", userId, `Permissions updated for ${row.name} (${row.username})`, actor);
  return { ok: true };
}

function updateAdminUserDetails(userId, body, actor) {
  const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(userId);
  if (!row) throw publicError(404, "Login not found.");
  if (row.username === "admin") throw publicError(400, "The master admin account cannot be reclassified.");
  const name = String(body.name || "").trim().slice(0, 100) || row.name;
  const role = ["coordinator", "super_admin"].includes(body.role) ? body.role : row.role;
  const scopeWard = String(body.scope || "").trim().slice(0, 100);
  db.prepare("UPDATE admin_users SET name = ?, role = ?, scope_ward = ? WHERE id = ?")
    .run(name, role, scopeWard, userId);
  writeAuditLog("update_user_details", "admin_user", userId,
    `Details updated for ${row.name} → ${name}, role: ${row.role} → ${role}, scope: "${scopeWard}"`, actor);
  return { ok: true };
}

function deleteAdminUser(userId, actor) {
  const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(userId);
  if (!row) throw publicError(404, "Login not found.");
  if (row.username === "admin") throw publicError(400, "The primary admin login cannot be deleted.");
  if (actor && actor.uid === userId) throw publicError(400, "You cannot delete your own login.");
  db.prepare("DELETE FROM admin_users WHERE id = ?").run(userId);
  writeAuditLog("delete_user", "admin_user", userId, `Login permanently deleted: ${row.name} (${row.username})`, actor);
  return { ok: true };
}

function signValue(value) {
  return crypto.createHmac("sha256", TOKEN_SECRET).update(value).digest("base64url");
}

function base64Url(value) {
  return Buffer.from(value, "utf8").toString("base64url");
}

// ── Bootstrap response cache ─────────────────────────────────────────────────
// Building the bootstrap payload runs many queries and serializes a large
// object on every page load. Cache the serialized body per audience (public
// vs admin, whose payload includes check-in codes) for a short TTL. Any
// mutating HTTP request clears the cache (see server handler), so writes are
// visible immediately; the TTL only bounds staleness from background timers
// (auto-approval, backups) to 30 seconds.
const BOOTSTRAP_CACHE_TTL_MS = 30 * 1000;
const bootstrapCache = new Map(); // "public" | "admin" -> { body, etag, expiresAt }

function invalidateBootstrapCache() {
  bootstrapCache.clear();
}

function getBootstrapResponse(isAdmin) {
  const key = isAdmin ? "admin" : "public";
  const cached = bootstrapCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const body = Buffer.from(JSON.stringify(buildBootstrapPayload(isAdmin)), "utf8");
  const entry = { body, etag: makeEtag(body), expiresAt: Date.now() + BOOTSTRAP_CACHE_TTL_MS };
  bootstrapCache.set(key, entry);
  return entry;
}

// Photos are stored as base64 data URLs in SQLite. Bootstrap used to embed
// every photo inline, so each visitor downloaded all of them on every load.
// It now returns a URL in the same field (the frontend only ever uses these
// values as <img> sources) and the photo route below serves the decoded
// bytes once, with immutable caching. Values that are already external URLs
// pass through unchanged.
function photoFieldUrl(value, routePath) {
  return typeof value === "string" && value.startsWith("data:") ? routePath : value || "";
}

function getStoredPhotoDataUrl(kind, id) {
  const queries = {
    mission: "SELECT photo_data AS data FROM mission_photos WHERE id = ?",
    story: "SELECT photo_data AS data FROM story_photos WHERE id = ?",
    org: "SELECT photo_data AS data FROM organization_photos WHERE id = ?",
    volunteer: "SELECT profile_photo AS data FROM volunteer_profiles WHERE id = ?",
    "mission-cover": "SELECT photo_url AS data FROM missions WHERE id = ?",
    "story-cover": "SELECT image_url AS data FROM stories WHERE id = ?"
  };
  const row = db.prepare(queries[kind]).get(id);
  return row ? row.data : null;
}

function getClosurePhotoDataUrl(missionId, index) {
  const row = db.prepare("SELECT completion_closure_photos FROM missions WHERE id = ?").get(missionId);
  if (!row) return null;
  const photos = safeJsonArray(row.completion_closure_photos);
  const photo = photos[index];
  return photo && typeof photo.data === "string" ? photo.data : null;
}

function buildBootstrapPayload(isAdmin = false) {
  const dataMode = "real";
  const demoFlag = 0;
  const locations = safeJsonArray(getSetting("location_catalog_json", "[]"));
  const departments = safeJsonArray(getSetting("department_catalog_json", "[]"));
  const announcementRows = db.prepare("SELECT id, text FROM announcements WHERE is_demo = ? ORDER BY id DESC").all(demoFlag);
  // The CASE sentinels keep stored photo bytes out of memory: bootstrap only
  // needs to know a data URL exists, the photo route serves the actual bytes.
  const missionRows = db.prepare("SELECT *, CASE WHEN photo_url LIKE 'data:%' THEN 'data:' ELSE photo_url END AS photo_url FROM missions WHERE is_demo = ? AND archived_at IS NULL ORDER BY id DESC").all(demoFlag);
  const discussionStmt = db.prepare("SELECT id, name, text, time_label FROM mission_discussions WHERE mission_id = ? AND ai_hidden = 0 ORDER BY id DESC");
  const photoStmt = db.prepare("SELECT id, caption, uploaded_by, created_at FROM mission_photos WHERE mission_id = ? ORDER BY id ASC");
  const fundRows = [];
  const storyRows = db.prepare("SELECT *, CASE WHEN image_url LIKE 'data:%' THEN 'data:' ELSE image_url END AS image_url FROM stories WHERE is_demo = ? AND (status = 'approved' OR status IS NULL) ORDER BY id DESC").all(demoFlag);
  const storyCommentStmt = db.prepare("SELECT id, name, text, time_label FROM story_comments WHERE story_id = ? AND ai_hidden = 0 ORDER BY id ASC");
  const storyPhotoStmt = db.prepare("SELECT id FROM story_photos WHERE story_id = ? ORDER BY id ASC");
  const organizationRows = db.prepare("SELECT * FROM organizations WHERE status = 'approved' ORDER BY id DESC").all();
  const orgPhotoStmt = db.prepare("SELECT id, caption FROM organization_photos WHERE organization_id = ? ORDER BY id ASC");
  const leaderRows = db.prepare("SELECT * FROM leaders WHERE is_demo = ? ORDER BY points DESC, id ASC").all(demoFlag);
  const volunteerProfileRows = db.prepare("SELECT *, CASE WHEN profile_photo LIKE 'data:%' THEN 'data:' ELSE profile_photo END AS profile_photo FROM volunteer_profiles ORDER BY last_active_at DESC, id DESC").all();
  const volunteerParticipationRows = db.prepare(`
    SELECT vp.id, vp.mission_id, vp.mission_title, vp.date_label, vp.created_at, p.name, p.phone, p.area
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    ORDER BY vp.created_at DESC, vp.id DESC
  `).all();
  const sponsorRows = [];
  const donationRows = [];
  const subscriberRows = db.prepare("SELECT email, date_label FROM newsletter_subscribers ORDER BY id DESC").all();

  // Real volunteers who actually joined each mission — used to show genuine
  // participant initials on the public mission card instead of fabricated
  // placeholder avatars. Only real registrations produce rows here; demo/seed
  // missions have none, so their cards simply show no avatars.
  const participantsByMission = new Map();
  db.prepare(`
    SELECT vp.mission_id, p.id AS profile_id, p.name
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    ORDER BY vp.created_at DESC, vp.id DESC
  `).all().forEach((row) => {
    const list = participantsByMission.get(row.mission_id) || [];
    if (list.length < 5) {
      list.push({
        initials: buildInitials(row.name),
        color: AVATAR_COLORS[row.profile_id % AVATAR_COLORS.length]
      });
      participantsByMission.set(row.mission_id, list);
    }
  });

  const missions = missionRows.map((mission) => ({
    id: mission.id,
    category: mission.category,
    ward: mission.ward,
    emoji: mission.emoji,
    bg: mission.bg,
    title: mission.title,
    desc: mission.desc,
    date: mission.date,
    dateStart: mission.date_start || "",
    dateEnd: mission.date_end || "",
    location: mission.location,
    volunteers: mission.volunteers,
    total: mission.total,
    status: mission.status,
    sourceType: mission.source_type || "admin",
    approvalStatus: mission.approval_status || "approved",
    hostName: mission.host_name || "",
    hostPhone: mission.host_phone || "",
    hostEmail: mission.host_email || "",
    nodalDepartment: mission.nodal_department || "",
    coordinator: mission.coordinator,
    duration: mission.duration,
    age: mission.age,
    impact: mission.impact,
    outcomeNote: mission.outcome_note || "",
    actualTurnout: mission.actual_turnout || 0,
    photoUrl: photoFieldUrl(mission.photo_url, `/api/photos/mission-cover/${mission.id}`),
    // The real check-in code is only meaningful when read out at the venue —
    // shipping it to every anonymous /api/bootstrap caller would let anyone
    // "check in" remotely from the public website. Only a verified admin
    // request (the logged-in admin panel, which calls this same endpoint)
    // gets the real value; everyone else gets "".
    checkInCode: isAdmin ? (mission.check_in_code || "") : "",
    completionRequested: Boolean(mission.completion_requested),
    completionRequestedBy: mission.completion_requested_by || "",
    completionRequestedPhone: mission.completion_requested_phone || "",
    completionRequestedNote: mission.completion_requested_note || "",
    completionActivitySummary: mission.completion_activity_summary || "",
    completionClosurePhotos: safeJsonArray(mission.completion_closure_photos).map((photo, index) => ({
      ...photo,
      data: photoFieldUrl(photo && photo.data, `/api/photos/closure/${mission.id}/${index}`)
    })),
    completionReturnedComment: mission.completion_returned_comment || "",
    completionReturnedAt: mission.completion_returned_at || "",
    completionReturnedBy: mission.completion_returned_by || "",
    hostType: mission.host_type || "individual",
    participantsPreview: participantsByMission.get(mission.id) || [],
    discussion: discussionStmt.all(mission.id).map((entry) => ({
      id: entry.id,
      name: entry.name,
      text: entry.text,
      time: entry.time_label
    })),
    photos: photoStmt.all(mission.id).map((photo) => ({
      id: photo.id,
      dataUrl: `/api/photos/mission/${photo.id}`,
      caption: photo.caption,
      uploadedBy: photo.uploaded_by,
      createdAt: photo.created_at
    }))
  }));

  const funds = fundRows.map((fund) => ({
    id: fund.id,
    missionId: fund.mission_id,
    title: fund.title,
    emoji: fund.emoji,
    color: fund.color,
    target: fund.target,
    raised: fund.raised,
    donors: fund.donors,
    daysLeft: fund.days_left
  }));

  const stories = storyRows.map((story) => ({
    id: story.id,
    contributor: story.contributor,
    initials: story.initials,
    color: story.color,
    role: story.role,
    title: story.title,
    story: story.story,
    bg: story.bg,
    emoji: story.emoji,
    tags: safeJsonArray(story.tags_json),
    likes: story.likes,
    imageUrl: photoFieldUrl(story.image_url, `/api/photos/story-cover/${story.id}`),
    photos: storyPhotoStmt.all(story.id).map((photo) => ({ id: photo.id, dataUrl: `/api/photos/story/${photo.id}` })),
    date: story.date_label,
    comments: storyCommentStmt.all(story.id).map((comment) => ({
      id: comment.id,
      name: comment.name,
      text: comment.text,
      time: comment.time_label
    }))
  }));

  const organizations = organizationRows.map((org) => ({
    id: org.id,
    name: org.name,
    description: org.description || "",
    joinLink: org.join_link || "",
    contactPhone: org.contact_phone || "",
    contactEmail: org.contact_email || "",
    photos: orgPhotoStmt.all(org.id).map((photo) => ({ id: photo.id, dataUrl: `/api/photos/org/${photo.id}`, caption: photo.caption }))
  }));

  // In real mode, compute leaders dynamically from volunteer data.
  // In demo mode (or when no real volunteers exist), fall back to seed records.
  const realVolunteerCount = db.prepare("SELECT COUNT(*) as n FROM volunteer_profiles").get().n;
  const leaders = (dataMode === "real" && realVolunteerCount > 0)
    ? buildRealLeaders()
    : leaderRows.map((leader) => {
        // Demo/seed leaders only ever stored plain title strings with no
        // completion tracking of their own. Normalize to the same
        // { title, completed, dateLabel } shape real leaders use, so the
        // client never has to special-case demo vs. real data. Since these
        // are showcase records with no underlying mission link, every
        // listed activity is treated as completed.
        const attended = safeJsonArray(leader.attended_json).map((title) => ({
          title,
          completed: true,
          dateLabel: ""
        }));
        return {
          id: leader.id,
          name: leader.name,
          area: leader.area,
          initials: leader.initials,
          color: leader.color,
          points: leader.points,
          missions: leader.missions,
          completedCount: attended.length,
          rank: leader.rank_label,
          cls: leader.cls,
          badges: safeJsonArray(leader.badges_json),
          attended,
          civicRankEn: getCivicRank(leader.points).en,
          civicRankHi: getCivicRank(leader.points).hi,
          streak: 0,
          longestStreak: 0,
        };
      });

  const wardLeaderboard = buildWardLeaderboard();

  const volunteerStatsMap = computeAllVolunteerStats();
  const volunteers = volunteerProfileRows.map((volunteer) => ({
    id: volunteer.id,
    name: volunteer.name,
    phone: volunteer.phone,
    email: volunteer.email,
    area: volunteer.area,
    occupation: volunteer.occupation,
    availability: volunteer.availability,
    message: volunteer.message,
    skills: safeJsonArray(volunteer.skills_json),
    mission: "",
    points: volunteerStatsMap.get(volunteer.id)?.points || POINTS.register,
    profilePhoto: photoFieldUrl(volunteer.profile_photo, `/api/photos/volunteer/${volunteer.id}`),
    date: new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", year: "numeric" }).format(new Date(volunteer.last_active_at || volunteer.first_registered_at || new Date()))
  }));

  const volunteerEvents = volunteerParticipationRows.map((entry) => ({
    id: entry.id,
    name: entry.name,
    phone: entry.phone,
    area: entry.area || "",
    mission: entry.mission_title,
    date: entry.date_label
  }));

  const sponsorLeads = sponsorRows.map((lead) => ({
    id: lead.id,
    company: lead.company,
    contact: lead.contact,
    phone: lead.phone,
    email: lead.email,
    tier: lead.tier,
    message: lead.message,
    date: lead.date_label
  }));

  const donations = donationRows.map((donation) => ({
    id: donation.id,
    fundId: donation.fund_id,
    fundTitle: donation.fund_title || "Community Fund",
    donorName: donation.donor_name,
    donorPhone: donation.donor_phone || "",
    donorEmail: donation.donor_email || "",
    anonymous: Boolean(donation.anonymous),
    amount: donation.amount,
    preferredMode: donation.preferred_mode || "cash",
    paymentMethod: donation.payment_method,
    transactionReference: donation.transaction_reference,
    note: donation.note,
    status: donation.status,
    date: donation.date_label
  }));

  const newsletterSignups = subscriberRows.map((subscriber) => ({
    email: subscriber.email,
    date: subscriber.date_label
  }));

  const baseSubscribers = 0; // base was seeded dummy data — always use real signups only

  return {
    dataMode,
    serverStartedAt: new Date(SERVER_START_TIME).toISOString(),
    showDistrictMap: getSetting("show_district_map", "0") === "1",
    districtName: getSetting("site_district_name", DISTRICT_NAME),
    stateName:    getSetting("site_state_name",    STATE_NAME),
    stateAbbr:    getSetting("site_state_abbr",    STATE_ABBR),
    siteBadgeEn: getSetting("site_badge_en", ""),
    siteBadgeHi: getSetting("site_badge_hi", ""),
    certSettings: {
      orgTitleEn: getSetting("cert_org_title_en", "District Administration"),
      orgTitleHi: getSetting("cert_org_title_hi", "जिला प्रशासन"),
      sig1Name:     getSetting("cert_sig1_name", ""),
      sig1TitleEn:  getSetting("cert_sig1_title_en", ""),
      sig1TitleHi:  getSetting("cert_sig1_title_hi", ""),
      sig2Name:     getSetting("cert_sig2_name", ""),
      sig2TitleEn:  getSetting("cert_sig2_title_en", ""),
      sig2TitleHi:  getSetting("cert_sig2_title_hi", ""),
      hasSig1:      Boolean(getSetting("cert_sig1_image", "")),
      hasSig2:      Boolean(getSetting("cert_sig2_image", "")),
    },
    locations,
    locationStructure: safeJsonObject(getSetting("location_structure_json", ""), { blocks: [], municipalBodies: [] }),
    departments,
    missionCategories: safeJsonArrayOr(getSetting("mission_categories_json", ""), DEFAULT_MISSION_CATEGORIES),
    nodalDepartmentsList: safeJsonArrayOr(getSetting("nodal_departments_json", ""), DEFAULT_NODAL_DEPARTMENTS),
    activityTemplatesList: safeJsonArrayOr(getSetting("activity_templates_json", ""), DEFAULT_ACTIVITY_TEMPLATES),
    tickerSpeedSeconds: Math.max(8, Math.min(120, Number(getSetting("ticker_speed_seconds", "18")) || 18)),
    announcements: announcementRows.map((row) => row.text),
    announcementRecords: announcementRows.map((row) => ({ id: row.id, text: row.text })),
    missions,
    funds,
    stories,
    organizations,
    leaders,
    wardLeaderboard,
    volunteers,
    volunteerEvents,
    sponsorLeads,
    donations,
    newsletterSubs: newsletterSignups.length,
    newsletterSubsActual: newsletterSignups.length,
    newsletterSubsBase: 0,
    newsletterSignups,
    newsletterDraft: {
      subject: getSetting("newsletter_draft_subject", "District Update"),
      body: getSetting("newsletter_draft_body", "Write your newsletter body to preview it here.")
    }
  };
}

function safeJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function safeJsonObject(value, fallback) {
  try {
    const parsed = JSON.parse(value || "null");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback;
  } catch (error) {
    return fallback;
  }
}

function safeJsonArrayOr(value, fallback) {
  const parsed = safeJsonArray(value);
  return parsed.length ? parsed : fallback;
}

const DEFAULT_MISSION_CATEGORIES = [
  { key: "sanitation", en: "Sanitation", hi: "स्वच्छता", emoji: "🧹", dot: "#F97316" },
  { key: "environment", en: "Environment", hi: "पर्यावरण", emoji: "🌳", dot: "#16A34A" },
  { key: "awareness", en: "Awareness", hi: "जागरूकता", emoji: "🚦", dot: "#0284C7" },
  { key: "arts", en: "Arts & Culture", hi: "कला व संस्कृति", emoji: "🎨", dot: "#9333EA" },
  { key: "education", en: "Education", hi: "शिक्षा", emoji: "📚", dot: "#2563EB" },
  { key: "health", en: "Health", hi: "स्वास्थ्य", emoji: "🏥", dot: "#DC2626" },
  { key: "sports", en: "Sports", hi: "खेल", emoji: "🏅", dot: "#0F766E" },
  { key: "welfare", en: "Social Welfare", hi: "सामाजिक कल्याण", emoji: "🤝", dot: "#7C3AED" },
  { key: "heritage", en: "Heritage", hi: "विरासत", emoji: "🏛️", dot: "#92400E" },
  { key: "digital", en: "Digital Inclusion", hi: "डिजिटल समावेशन", emoji: "💻", dot: "#1D4ED8" },
  { key: "youth", en: "Youth Engagement", hi: "युवा सहभागिता", emoji: "⚡", dot: "#DB2777" },
  { key: "governance", en: "Public Governance", hi: "जन शासन", emoji: "📋", dot: "#475569" },
  { key: "other", en: "Other / Custom", hi: "अन्य / कस्टम", emoji: "✨", dot: "#64748B" }
];

const DEFAULT_NODAL_DEPARTMENTS = [
  { en: "Municipal Administration", hi: "नगर प्रशासन" },
  { en: "Rural Development", hi: "ग्रामीण विकास" },
  { en: "Education Department", hi: "शिक्षा विभाग" },
  { en: "Health Department", hi: "स्वास्थ्य विभाग" },
  { en: "Women and Child Development", hi: "महिला एवं बाल विकास" },
  { en: "Forest Department", hi: "वन विभाग" },
  { en: "Police / Traffic", hi: "पुलिस / यातायात" },
  { en: "Youth Affairs and Sports", hi: "युवा एवं खेल" },
  { en: "Other", hi: "अन्य" }
];

const DEFAULT_ACTIVITY_TEMPLATES = [
  { key: "sanitation-drive", labelEn: "Sanitation Drive", labelHi: "स्वच्छता अभियान", category: "sanitation", titleEn: "Sanitation Drive", titleHi: "स्वच्छता अभियान", duration: "3 hours", slots: 60, impactEn: "Cleaner public spaces and higher citizen participation", impactHi: "स्वच्छ सार्वजनिक स्थान और अधिक नागरिक भागीदारी", descriptionEn: "Mobilise citizens for cleanliness, waste segregation, sweeping, and public-space restoration with local support teams.", descriptionHi: "नागरिकों को स्वच्छता, कचरा पृथक्करण, सफाई और सार्वजनिक स्थान सुधार के लिए स्थानीय टीमों के साथ जोड़ें।" },
  { key: "blood-donation", labelEn: "Blood Donation Drive", labelHi: "रक्तदान शिविर", category: "awareness", titleEn: "Blood Donation Drive", titleHi: "रक्तदान शिविर", duration: "4 hours", slots: 80, impactEn: "Improved emergency blood availability", impactHi: "आपातकालीन रक्त उपलब्धता में सुधार", descriptionEn: "Coordinate hospitals, blood banks, donor registration, awareness messaging, and volunteer support for a structured blood donation camp.", descriptionHi: "रक्तदान शिविर के लिए अस्पताल, ब्लड बैंक, दाता पंजीकरण, जागरूकता संदेश और स्वयंसेवी सहायता का समन्वय करें।" },
  { key: "wall-painting", labelEn: "Wall Painting / Public Art", labelHi: "वॉल पेंटिंग / सार्वजनिक कला", category: "arts", titleEn: "Wall Painting Drive", titleHi: "वॉल पेंटिंग अभियान", duration: "1 full day", slots: 50, impactEn: "Beautified public areas and civic messaging", impactHi: "सार्वजनिक क्षेत्रों का सौंदर्यीकरण और नागरिक संदेश", descriptionEn: "Organise artists, students, paint logistics, design approvals, and theme-based public murals for civic engagement.", descriptionHi: "नागरिक सहभागिता के लिए कलाकारों, छात्रों, पेंट सामग्री, डिज़ाइन अनुमोदन और थीम-आधारित भित्ति चित्रों का आयोजन करें।" },
  { key: "awareness-drive", labelEn: "Awareness Drive / Rally", labelHi: "जागरूकता अभियान / रैली", category: "awareness", titleEn: "Awareness Drive", titleHi: "जागरूकता अभियान", duration: "2.5 hours", slots: 100, impactEn: "Higher citizen awareness and visibility", impactHi: "अधिक नागरिक जागरूकता और दृश्यता", descriptionEn: "Plan route, marshals, messaging material, public announcements, and institution participation for a focused awareness drive.", descriptionHi: "एक केंद्रित जागरूकता अभियान के लिए मार्ग, मार्शल, संदेश सामग्री, सार्वजनिक घोषणाएँ और संस्थागत भागीदारी की योजना बनाएं।" },
  { key: "tree-plantation", labelEn: "Tree Plantation Drive", labelHi: "वृक्षारोपण अभियान", category: "environment", titleEn: "Tree Plantation Drive", titleHi: "वृक्षारोपण अभियान", duration: "Half day", slots: 120, impactEn: "Improved green cover and long-term stewardship", impactHi: "हरित आवरण में सुधार और दीर्घकालिक संरक्षण", descriptionEn: "Coordinate saplings, pit preparation, watering teams, school participation, and survival tracking for plantation sites.", descriptionHi: "वृक्षारोपण स्थलों के लिए पौधे, गड्ढा तैयारी, सिंचाई टीम, स्कूल भागीदारी और संरक्षण ट्रैकिंग का समन्वय करें।" },
  { key: "teaching-camp", labelEn: "Teaching / Learning Camp", labelHi: "शिक्षण / अध्ययन शिविर", category: "education", titleEn: "Teaching Support Camp", titleHi: "शिक्षण सहायता शिविर", duration: "2 hours", slots: 30, impactEn: "Improved learner attendance and support", impactHi: "सीखने वालों की उपस्थिति और सहायता में सुधार", descriptionEn: "Bring volunteers together for teaching support, reading sessions, remedial help, and activity-based learning.", descriptionHi: "स्वयंसेवकों को शिक्षण सहायता, पठन सत्र, सुधारात्मक मदद और गतिविधि-आधारित सीखने के लिए साथ लाएं।" },
  { key: "health-camp", labelEn: "Health Camp", labelHi: "स्वास्थ्य शिविर", category: "awareness", titleEn: "Community Health Camp", titleHi: "सामुदायिक स्वास्थ्य शिविर", duration: "5 hours", slots: 45, impactEn: "Improved public health outreach and screening", impactHi: "सार्वजनिक स्वास्थ्य पहुंच और स्क्रीनिंग में सुधार", descriptionEn: "Support registrations, patient queues, awareness desks, follow-up coordination, and local medical partners for a health camp.", descriptionHi: "स्वास्थ्य शिविर के लिए पंजीकरण, कतार प्रबंधन, जागरूकता डेस्क, फॉलो-अप समन्वय और चिकित्सा साझेदारों को समर्थन दें।" },
  { key: "sports-event", labelEn: "Sports for Youth", labelHi: "युवा खेल कार्यक्रम", category: "awareness", titleEn: "Community Sports Event", titleHi: "सामुदायिक खेल कार्यक्रम", duration: "4 hours", slots: 60, impactEn: "Youth engagement and fitness", impactHi: "युवा जुड़ाव और फिटनेस", descriptionEn: "Organise neighbourhood sports events to engage youth and promote teamwork.", descriptionHi: "युवाओं को जोड़ने और टीम भावना बढ़ाने के लिए खेल कार्यक्रम आयोजित करें।" },
  { key: "nutrition-drive", labelEn: "Nutrition Awareness", labelHi: "पोषण जागरूकता", category: "awareness", titleEn: "Nutrition Awareness Drive", titleHi: "पोषण जागरूकता अभियान", duration: "3 hours", slots: 45, impactEn: "Improved maternal and child health awareness", impactHi: "मातृ एवं बाल स्वास्थ्य जागरूकता में सुधार", descriptionEn: "Run outreach on nutrition, anemia prevention, and healthy household practices.", descriptionHi: "पोषण, एनीमिया रोकथाम और स्वस्थ घरेलू आदतों पर अभियान चलाएँ।" },
  { key: "career-guidance", labelEn: "Career Guidance Camp", labelHi: "कैरियर मार्गदर्शन शिविर", category: "education", titleEn: "Career Guidance Camp", titleHi: "कैरियर मार्गदर्शन शिविर", duration: "2 hours", slots: 40, impactEn: "Better career awareness for students", impactHi: "छात्रों में बेहतर कैरियर जागरूकता", descriptionEn: "Invite mentors and professionals to guide students on opportunities and exams.", descriptionHi: "मेंटर्स और पेशेवरों को बुलाकर छात्रों को अवसरों और परीक्षाओं पर मार्गदर्शन दें।" },
  { key: "library-drive", labelEn: "Library Setup Drive", labelHi: "पुस्तकालय स्थापना अभियान", category: "education", titleEn: "Library Setup Drive", titleHi: "पुस्तकालय स्थापना अभियान", duration: "1 day", slots: 35, impactEn: "Improved access to books and reading spaces", impactHi: "पुस्तकों और पठन स्थानों तक बेहतर पहुंच", descriptionEn: "Set up or refresh a school or community library with volunteers and book donors.", descriptionHi: "स्वयंसेवकों और पुस्तक दाताओं के साथ स्कूल या समुदाय पुस्तकालय तैयार करें।" },
  { key: "plastic-free", labelEn: "Plastic-Free Campaign", labelHi: "प्लास्टिक मुक्त अभियान", category: "environment", titleEn: "Plastic-Free Campaign", titleHi: "प्लास्टिक मुक्त अभियान", duration: "3 hours", slots: 55, impactEn: "Cleaner public spaces and reduced plastic use", impactHi: "स्वच्छ सार्वजनिक स्थान और कम प्लास्टिक उपयोग", descriptionEn: "Conduct awareness and collection drives to reduce single-use plastic.", descriptionHi: "सिंगल-यूज प्लास्टिक कम करने के लिए जागरूकता और संग्रह अभियान चलाएँ।" },
  { key: "waterbody-cleanup", labelEn: "Water Body Cleanup", labelHi: "जलाशय सफाई अभियान", category: "environment", titleEn: "Water Body Cleanup", titleHi: "जलाशय सफाई अभियान", duration: "Half day", slots: 70, impactEn: "Cleaner ponds, lakes, and river edges", impactHi: "तालाब, झील और नदी किनारे अधिक स्वच्छ", descriptionEn: "Mobilise citizens to clean local water bodies and surrounding zones.", descriptionHi: "स्थानीय जलाशयों और आसपास के क्षेत्रों की सफाई के लिए नागरिकों को जोड़ें।" },
  { key: "public-hearing-support", labelEn: "Public Hearing Support", labelHi: "जन-सुनवाई सहायता", category: "awareness", titleEn: "Public Hearing Support Desk", titleHi: "जन-सुनवाई सहायता डेस्क", duration: "5 hours", slots: 20, impactEn: "Better grievance support and citizen guidance", impactHi: "शिकायत सहायता और नागरिक मार्गदर्शन में सुधार", descriptionEn: "Support queues, guidance desks, and documentation help during grievance camps.", descriptionHi: "शिकायत शिविरों के दौरान कतार, मार्गदर्शन और दस्तावेज़ सहायता दें।" },
  { key: "digital-literacy", labelEn: "Digital Literacy Camp", labelHi: "डिजिटल साक्षरता शिविर", category: "education", titleEn: "Digital Literacy Camp", titleHi: "डिजिटल साक्षरता शिविर", duration: "3 hours", slots: 30, impactEn: "Better citizen access to digital services", impactHi: "डिजिटल सेवाओं तक नागरिक पहुंच में सुधार", descriptionEn: "Teach basic smartphone, internet, and digital service usage to citizens.", descriptionHi: "नागरिकों को स्मार्टफोन, इंटरनेट और डिजिटल सेवाओं का मूल उपयोग सिखाएँ।" },
  { key: "women-safety", labelEn: "Women Safety Outreach", labelHi: "महिला सुरक्षा अभियान", category: "awareness", titleEn: "Women Safety Outreach", titleHi: "महिला सुरक्षा अभियान", duration: "2.5 hours", slots: 35, impactEn: "Safer public spaces and reporting awareness", impactHi: "अधिक सुरक्षित सार्वजनिक स्थान और रिपोर्टिंग जागरूकता", descriptionEn: "Run outreach on safety helplines, safe travel, and reporting support.", descriptionHi: "सुरक्षा हेल्पलाइन, सुरक्षित आवागमन और रिपोर्टिंग सहायता पर अभियान चलाएँ।" },
  { key: "heritage-walk", labelEn: "Heritage Walk", labelHi: "विरासत भ्रमण", category: "arts", titleEn: "Heritage Walk", titleHi: "विरासत भ्रमण", duration: "2 hours", slots: 50, impactEn: "Better heritage awareness and local pride", impactHi: "विरासत जागरूकता और स्थानीय गौरव में सुधार", descriptionEn: "Organise guided community walks around important heritage or cultural sites.", descriptionHi: "महत्वपूर्ण विरासत या सांस्कृतिक स्थलों पर समुदाय भ्रमण आयोजित करें।" },
  { key: "street-theatre", labelEn: "Street Theatre Campaign", labelHi: "नुक्कड़ नाटक अभियान", category: "arts", titleEn: "Street Theatre Campaign", titleHi: "नुक्कड़ नाटक अभियान", duration: "3 hours", slots: 25, impactEn: "Better awareness through creative public messaging", impactHi: "रचनात्मक सार्वजनिक संदेश से अधिक जागरूकता", descriptionEn: "Use theatre to raise awareness on health, sanitation, voting, or safety.", descriptionHi: "स्वास्थ्य, स्वच्छता, मतदान या सुरक्षा पर जागरूकता के लिए नाटक का उपयोग करें।" },
  { key: "school-repair", labelEn: "School Repair Day", labelHi: "स्कूल मरम्मत दिवस", category: "sanitation", titleEn: "School Repair Day", titleHi: "स्कूल मरम्मत दिवस", duration: "1 day", slots: 40, impactEn: "Improved school infrastructure", impactHi: "स्कूल अवसंरचना में सुधार", descriptionEn: "Coordinate small repair and painting activities in public schools.", descriptionHi: "सरकारी स्कूलों में छोटी मरम्मत और पेंटिंग गतिविधियों का समन्वय करें।" },
  { key: "traffic-awareness", labelEn: "Traffic Awareness Drive", labelHi: "यातायात जागरूकता अभियान", category: "awareness", titleEn: "Traffic Awareness Drive", titleHi: "यातायात जागरूकता अभियान", duration: "2 hours", slots: 50, impactEn: "Safer junction behavior", impactHi: "अधिक सुरक्षित यातायात व्यवहार", descriptionEn: "Run junction awareness activities for helmet, seatbelt, and lane discipline.", descriptionHi: "हेलमेट, सीटबेल्ट और लेन अनुशासन पर जागरूकता अभियान चलाएँ।" },
  { key: "waste-segregation", labelEn: "Waste Segregation Drive", labelHi: "कचरा पृथक्करण अभियान", category: "sanitation", titleEn: "Waste Segregation Drive", titleHi: "कचरा पृथक्करण अभियान", duration: "3 hours", slots: 45, impactEn: "Better waste sorting and cleaner neighbourhoods", impactHi: "बेहतर कचरा पृथक्करण और स्वच्छ मोहल्ले", descriptionEn: "Train households and market areas on dry-wet waste segregation practices.", descriptionHi: "घरों और बाजार क्षेत्रों को सूखा-गीला कचरा पृथक्करण सिखाएँ।" }
];

function slugify(text, fallbackPrefix) {
  const base = String(text || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return base || `${fallbackPrefix}-${Date.now()}`;
}

function sanitizeMissionCategories(input) {
  const list = Array.isArray(input?.categories) ? input.categories : [];
  const seenKeys = new Set();
  const cleaned = [];
  list.forEach((item) => {
    const en = String(item?.en || "").trim().slice(0, 60);
    if (!en) return;
    let key = String(item?.key || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "") || slugify(en, "category");
    while (seenKeys.has(key)) key = `${key}-2`;
    seenKeys.add(key);
    cleaned.push({
      key,
      en,
      hi: String(item?.hi || "").trim().slice(0, 60) || en,
      emoji: String(item?.emoji || "").trim().slice(0, 8) || "⭐",
      dot: /^#[0-9A-Fa-f]{3,8}$/.test(String(item?.dot || "")) ? item.dot : "#64748B"
    });
  });
  if (!cleaned.length) {
    throw publicError(400, "Keep at least one mission category — add a new one before removing the last.");
  }
  return cleaned;
}

function sanitizeNodalDepartments(input) {
  const list = Array.isArray(input?.departments) ? input.departments : [];
  const seenEn = new Set();
  const cleaned = [];
  list.forEach((item) => {
    const en = String(item?.en || "").trim().slice(0, 100);
    if (!en || seenEn.has(en.toLowerCase())) return;
    seenEn.add(en.toLowerCase());
    cleaned.push({ en, hi: String(item?.hi || "").trim().slice(0, 100) || en });
  });
  if (!cleaned.length) {
    throw publicError(400, "Keep at least one nodal department — add a new one before removing the last.");
  }
  return cleaned;
}

function sanitizeActivityTemplates(input) {
  const list = Array.isArray(input?.templates) ? input.templates : [];
  const seenKeys = new Set();
  const cleaned = [];
  list.forEach((item) => {
    const labelEn = String(item?.labelEn || "").trim().slice(0, 100);
    if (!labelEn) return;
    let key = String(item?.key || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "") || slugify(labelEn, "template");
    while (seenKeys.has(key)) key = `${key}-2`;
    seenKeys.add(key);
    cleaned.push({
      key,
      labelEn,
      labelHi: String(item?.labelHi || "").trim().slice(0, 100) || labelEn,
      category: String(item?.category || "other").trim().slice(0, 40) || "other",
      titleEn: String(item?.titleEn || "").trim().slice(0, 100) || labelEn,
      titleHi: String(item?.titleHi || "").trim().slice(0, 100) || (String(item?.labelHi || "").trim() || labelEn),
      duration: String(item?.duration || "").trim().slice(0, 40) || "2 hours",
      slots: Math.max(1, Math.min(10000, Number(item?.slots) || 50)),
      impactEn: String(item?.impactEn || "").trim().slice(0, 200),
      impactHi: String(item?.impactHi || "").trim().slice(0, 200),
      descriptionEn: String(item?.descriptionEn || "").trim().slice(0, 500),
      descriptionHi: String(item?.descriptionHi || "").trim().slice(0, 500)
    });
  });
  if (!cleaned.length) {
    throw publicError(400, "Keep at least one activity template — add a new one before removing the last.");
  }
  return cleaned;
}

function persistMissionCategories(list, admin) {
  setSetting("mission_categories_json", JSON.stringify(list));
  writeAuditLog("update_mission_categories", "settings", null, `Mission categories updated (${list.length} categories) by ${admin?.username || "admin"}.`);
  return { ok: true, count: list.length, categories: list };
}

function persistNodalDepartments(list, admin) {
  setSetting("nodal_departments_json", JSON.stringify(list));
  writeAuditLog("update_nodal_departments", "settings", null, `Nodal departments updated (${list.length} departments) by ${admin?.username || "admin"}.`);
  return { ok: true, count: list.length, departments: list };
}

function persistActivityTemplates(list, admin) {
  setSetting("activity_templates_json", JSON.stringify(list));
  writeAuditLog("update_activity_templates", "settings", null, `Activity templates updated (${list.length} templates) by ${admin?.username || "admin"}.`);
  return { ok: true, count: list.length, templates: list };
}

function updateMissionCategories(body, admin) {
  return persistMissionCategories(sanitizeMissionCategories(body), admin);
}

function updateNodalDepartments(body, admin) {
  return persistNodalDepartments(sanitizeNodalDepartments(body), admin);
}

function updateActivityTemplates(body, admin) {
  return persistActivityTemplates(sanitizeActivityTemplates(body), admin);
}

function updateTickerSpeed(body, admin) {
  const seconds = Math.max(8, Math.min(120, Number(body?.seconds) || 18));
  setSetting("ticker_speed_seconds", String(seconds));
  writeAuditLog("update_ticker_speed", "settings", null, `Announcement ticker speed set to ${seconds}s by ${admin?.username || "admin"}.`);
  return { ok: true, seconds };
}

function getAuditLogFull() {
  return db.prepare(`
    SELECT id, action, target_type, target_id, detail, actor_username, actor_name, created_at
    FROM admin_audit_log
    ORDER BY id DESC
  `).all();
}

function buildAuditLogCsv() {
  const rows = getAuditLogFull();
  const header = "ID,Action,TargetType,TargetID,Detail,Actor,ActorName,Time\n";
  const lines = rows.map((r) =>
    [r.id, r.action, r.target_type, r.target_id, r.detail, r.actor_username, r.actor_name, r.created_at].map(csvEscape).join(",")
  );
  return header + lines.join("\n");
}

function migrateVolunteerRegistry() {
  const legacyRows = db.prepare("SELECT * FROM volunteers ORDER BY id ASC").all();
  legacyRows.forEach((row) => {
    const profileId = upsertVolunteerProfile({
      name: row.name,
      phone: row.phone,
      email: row.email,
      area: row.area,
      occupation: row.occupation,
      availability: row.availability,
      message: row.message,
      skills: safeJsonArray(row.skills_json)
    });
    if (!profileId) return;
    const missionTitle = String(row.mission || "").trim();
    if (!missionTitle || missionTitle === "General volunteer") return;
    const mission = db.prepare("SELECT id, title FROM missions WHERE title = ? LIMIT 1").get(missionTitle);
    if (!mission) return;
    db.prepare(`
      INSERT OR IGNORE INTO volunteer_participations (
        volunteer_profile_id, mission_id, mission_title, date_label, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(profileId, mission.id, mission.title, row.date_label || displayDate(), row.created_at || isoNow());
  });
}

function migrateCheckInCodes() {
  const missions = db.prepare("SELECT id FROM missions WHERE (check_in_code IS NULL OR check_in_code = '') AND archived_at IS NULL").all();
  missions.forEach((m) => {
    const code = generateCheckInCode();
    db.prepare("UPDATE missions SET check_in_code = ? WHERE id = ?").run(code, m.id);
  });
}

function registerVolunteer(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  if (!name || !phone) {
    throw publicError(400, "Name and mobile number are required.");
  }
  const normalizedPhone = normalizeVolunteerPhone(phone);
  if (normalizedPhone.length !== 10) {
    throw publicError(400, "Mobile number must be a valid 10-digit number.");
  }
  const emailRaw = String(body.email || "").trim();
  if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
    throw publicError(400, "Please provide a valid email address.");
  }

  const missionId = Number(body.missionId || 0);
  const mission = missionId
    ? db.prepare("SELECT id, title, volunteers, total, status FROM missions WHERE id = ?").get(missionId)
    : null;

  if (missionId && !mission) {
    throw publicError(404, "Mission not found.");
  }

  if (mission && (mission.status === "full" || mission.status === "completed" || mission.status === "closed")) {
    throw publicError(409, mission.status === "completed" ? "This activity has already been completed." : mission.status === "closed" ? "This mission is temporarily closed." : "This mission is already full.");
  }

  const existingProfile = findVolunteerProfile(name, phone);
  const resolvedEmail = String(body.email || "").trim() || existingProfile?.email || "";
  const resolvedArea = String(body.area || "").trim() || existingProfile?.area || "";
  const resolvedOccupation = String(body.occupation || "").trim() || existingProfile?.occupation || "";
  const resolvedAvailability = String(body.availability || "").trim() || existingProfile?.availability || "";
  const resolvedMessage = String(body.message || "").trim() || existingProfile?.message || "";
  const resolvedCivicOrgs = String(body.civicOrgs || "").trim() || existingProfile?.civic_orgs || "";
  const incomingSkills = Array.isArray(body.skills) ? body.skills.map((item) => String(item || "").trim()).filter(Boolean) : [];
  const resolvedSkills = incomingSkills.length ? incomingSkills : (existingProfile ? safeJsonArray(existingProfile.skills_json) : []);

  const dateLabel = displayDate();
  const profileId = upsertVolunteerProfile({
    name,
    phone,
    email: resolvedEmail,
    area: resolvedArea,
    occupation: resolvedOccupation,
    availability: resolvedAvailability,
    message: resolvedMessage,
    civicOrgs: resolvedCivicOrgs,
    skills: resolvedSkills
  });
  const finalProfile = profileId
    ? db.prepare("SELECT * FROM volunteer_profiles WHERE id = ?").get(profileId)
    : existingProfile;

  if (!mission && existingProfile) {
    return { ok: true, returningVolunteer: true, alreadyRegistered: true };
  }

  if (mission && finalProfile) {
    const existingParticipation = db.prepare(`
      SELECT id
      FROM volunteer_participations
      WHERE volunteer_profile_id = ? AND mission_id = ?
      LIMIT 1
    `).get(finalProfile.id, mission.id);
    if (existingParticipation) {
      return { ok: true, returningVolunteer: true, alreadyJoinedMission: true };
    }
    db.exec("BEGIN");
    try {
      db.prepare(`
        INSERT INTO volunteer_participations (
          volunteer_profile_id, mission_id, mission_title, date_label, checkin_method, created_at
        ) VALUES (?, ?, ?, ?, 'rsvp', ?)
      `).run(finalProfile.id, mission.id, mission.title, dateLabel, isoNow());
      const nextVolunteers = Math.min(mission.total, mission.volunteers + 1);
      const nextStatus = nextVolunteers >= mission.total ? "full" : mission.status;
      db.prepare("UPDATE missions SET volunteers = ?, status = ? WHERE id = ?").run(nextVolunteers, nextStatus, mission.id);
      db.exec("COMMIT");
    } catch (txErr) {
      db.exec("ROLLBACK");
      throw txErr;
    }
  }

  return { ok: true, returningVolunteer: Boolean(existingProfile) };
}

function normalizeVolunteerName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeVolunteerPhone(value) {
  const digits = String(value || "").replace(/\D+/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function findVolunteerProfile(name, phone) {
  const normalizedName = normalizeVolunteerName(name);
  const normalizedPhone = normalizeVolunteerPhone(phone);
  if (!normalizedName || !normalizedPhone) return null;
  return db.prepare(`
    SELECT *
    FROM volunteer_profiles
    WHERE normalized_name = ? AND normalized_phone = ?
    ORDER BY id DESC
    LIMIT 1
  `).get(normalizedName, normalizedPhone) || null;
}

function upsertVolunteerProfile(profile) {
  const name = String(profile.name || "").trim();
  const phone = String(profile.phone || "").trim();
  const normalizedName = normalizeVolunteerName(name);
  const normalizedPhone = normalizeVolunteerPhone(phone);
  if (!name || !phone || !normalizedName || !normalizedPhone) return;

  const existing = findVolunteerProfile(name, phone);
  const email = String(profile.email || "").trim();
  const area = String(profile.area || "").trim();
  const occupation = String(profile.occupation || "").trim();
  const availability = String(profile.availability || "").trim();
  const message = String(profile.message || "").trim();
  const civicOrgs = String(profile.civicOrgs || "").trim();
  const skillsJson = JSON.stringify(Array.isArray(profile.skills) ? profile.skills : []);
  const now = isoNow();

  if (existing) {
    db.prepare(`
      UPDATE volunteer_profiles
      SET name = ?, phone = ?, email = ?, area = ?, occupation = ?, availability = ?, message = ?, civic_orgs = ?, skills_json = ?, last_active_at = ?
      WHERE id = ?
    `).run(
      name,
      phone,
      email || existing.email || "",
      area || existing.area || "",
      occupation || existing.occupation || "",
      availability || existing.availability || "",
      message || existing.message || "",
      civicOrgs || existing.civic_orgs || "",
      Array.isArray(profile.skills) && profile.skills.length ? skillsJson : existing.skills_json,
      now,
      existing.id
    );
    return existing.id;
  }

  db.prepare(`
    INSERT INTO volunteer_profiles (
      name, normalized_name, phone, normalized_phone, email, area, occupation, availability, message, civic_orgs, skills_json, first_registered_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name,
    normalizedName,
    phone,
    normalizedPhone,
    email,
    area,
    occupation,
    availability,
    message,
    civicOrgs,
    skillsJson,
    now,
    now
  );
  return Number(db.prepare("SELECT last_insert_rowid() AS id").get().id || 0);
}

function lookupVolunteerProfile(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  if (!name || !phone) {
    throw publicError(400, "Name and mobile number are required.");
  }
  const profile = findVolunteerProfile(name, phone);
  if (!profile) {
    return { found: false };
  }
  return {
    found: true,
    profile: {
      name: profile.name,
      phone: profile.phone,
      email: profile.email || "",
      area: profile.area || "",
      occupation: profile.occupation || "",
      availability: profile.availability || "",
      message: profile.message || "",
      civicOrgs: profile.civic_orgs || "",
      skills: safeJsonArray(profile.skills_json)
    }
  };
}

function subscribeNewsletter(body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw publicError(400, "A valid email address is required.");
  }

  const existing = db.prepare("SELECT id FROM newsletter_subscribers WHERE email = ?").get(email);
  if (existing) {
    throw publicError(409, "This email is already subscribed.");
  }

  db.prepare(`
    INSERT INTO newsletter_subscribers (email, date_label, created_at)
    VALUES (?, ?, ?)
  `).run(email, displayDate(), isoNow());

  return { ok: true };
}

function createStory(body) {
  const contributor = stripHtml(body.contributor).slice(0, 100);
  const role = stripHtml(body.role).slice(0, 100);
  const title = stripHtml(body.title).slice(0, 200);
  const story = stripHtml(body.story).slice(0, 5000);
  const category = stripHtml(body.category).slice(0, 50);
  if (!contributor || !role || !title || !story || !category) {
    throw publicError(400, "Story contributor, role, category, title, and story are required.");
  }

  // Up to MAX_PHOTOS_PER_STORY photos, sent by the client as an array of
  // data-URL strings. The first one also becomes the legacy `image_url`
  // cover field, kept for backward compatibility with older/demo records
  // that only ever had a single photo.
  const photos = (Array.isArray(body.photos) ? body.photos : [])
    .map((value) => String(value || ""))
    .filter((value) => value.startsWith("data:image/"))
    .slice(0, MAX_PHOTOS_PER_STORY);
  const coverImage = photos[0] || String(body.imageUrl || "");

  const result = db.prepare(`
    INSERT INTO stories (
      contributor, initials, color, role, title, story, bg, emoji, tags_json, likes, image_url, date_label, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    contributor,
    buildInitials(contributor),
    ["#7C3AED", "#059669", "#DC2626", "#0284C7", "#D97706"][Math.floor(Math.random() * 5)],
    role,
    title,
    story,
    "linear-gradient(135deg,#EAF2FF,#D4E7FF)",
    categoryEmoji(category),
    JSON.stringify([categoryLabel(category), "Citizen Story"]),
    0,
    coverImage,
    displayDate(),
    "pending",
    isoNow()
  );
  const newStoryId = Number(result.lastInsertRowid);
  const insertPhoto = db.prepare("INSERT INTO story_photos (story_id, photo_data, created_at) VALUES (?, ?, ?)");
  photos.forEach((photoData) => {
    if (photoData.length <= MAX_PHOTO_DATA_LENGTH) {
      insertPhoto.run(newStoryId, photoData, isoNow());
    }
  });

  return { ok: true, id: newStoryId };
}

function addStoryComment(storyId, body) {
  ensureRowExists("stories", storyId, "Story not found.");
  const name = stripHtml(body.name).slice(0, 100);
  const text = stripHtml(body.text).slice(0, 1000);
  if (!name || !text) {
    throw publicError(400, "Comment name and text are required.");
  }
  db.prepare(`
    INSERT INTO story_comments (story_id, name, text, time_label, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(storyId, name, text, "Just now", isoNow());
  const inserted = db.prepare("SELECT last_insert_rowid() AS id").get();
  moderateCommentAsync("story_comments", "id", inserted.id, name, text);
  return { ok: true };
}

function cheerStory(storyId) {
  ensureRowExists("stories", storyId, "Story not found.");
  db.prepare("UPDATE stories SET likes = likes + 1 WHERE id = ?").run(storyId);
  return { ok: true };
}

function addMissionDiscussion(missionId, body) {
  ensureRowExists("missions", missionId, "Mission not found.");
  const name = stripHtml(body.name).slice(0, 100);
  const text = stripHtml(body.text).slice(0, 1000);
  if (!name || !text) {
    throw publicError(400, "Discussion name and text are required.");
  }
  db.prepare(`
    INSERT INTO mission_discussions (mission_id, name, text, time_label, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(missionId, name, text, "Just now", isoNow());
  const inserted = db.prepare("SELECT last_insert_rowid() AS id").get();
  moderateCommentAsync("mission_discussions", "id", inserted.id, name, text);
  return { ok: true };
}

function recordDonation(body) {
  const fundId = Number(body.fundId || 0);
  const amount = Number(body.amount || 0);
  const donorName = String(body.donor || body.donorName || "").trim();
  const donorPhone = String(body.donorPhone || body.phone || "").trim();
  const donorEmail = String(body.donorEmail || body.email || "").trim();
  const preferredMode = String(body.preferredMode || body.paymentMethod || "cash").trim().toLowerCase();
  const paymentMethod = preferredMode;
  const transactionReference = String(body.transactionReference || "").trim();
  if (!fundId || amount <= 0 || !donorName || (!donorPhone && !donorEmail)) {
    throw publicError(400, "Fund, amount, donor name, and at least one contact detail are required.");
  }
  ensureRowExists("funds", fundId, "Fund not found.");
  const status = transactionReference ? "pending" : "lead";
  db.prepare(`
    INSERT INTO donations (
      fund_id, donor_name, donor_phone, donor_email, anonymous, amount, preferred_mode, payment_method, transaction_reference, note, status, date_label, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    fundId,
    donorName,
    donorPhone,
    donorEmail,
    body.anonymous ? 1 : 0,
    amount,
    preferredMode,
    paymentMethod,
    transactionReference || `LEAD-${Date.now()}`,
    String(body.note || "").trim(),
    status,
    displayDate(),
    isoNow()
  );
  return { ok: true };
}

function verifyDonation(donationId) {
  const donation = db.prepare("SELECT * FROM donations WHERE id = ?").get(donationId);
  if (!donation) {
    throw publicError(404, "Donation not found.");
  }
  if (donation.status !== "verified") {
    db.prepare("UPDATE donations SET status = 'verified', verified_at = ? WHERE id = ?").run(isoNow(), donationId);
    db.prepare("UPDATE funds SET raised = raised + ?, donors = donors + 1 WHERE id = ?").run(donation.amount, donation.fund_id);
  }
  return { ok: true };
}

function recordSponsor(body) {
  const company = String(body.company || "").trim();
  const contact = String(body.contact || "").trim();
  const phone = String(body.phone || "").trim();
  const email = String(body.email || "").trim();
  const tier = String(body.tier || "").trim();
  if (!company || !contact || !phone || !email || !tier) {
    throw publicError(400, "Sponsor company, contact, phone, email, and tier are required.");
  }

  db.prepare(`
    INSERT INTO sponsors (company, contact, phone, email, tier, message, date_label, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(company, contact, phone, email, tier, String(body.message || "").trim(), displayDate(), isoNow());

  return { ok: true };
}

function createMission(body, admin) {
  const category = String(body.category || "other").trim() || "other";
  // Block/ward coordinators can only post missions in their own ward — the ward
  // is locked server-side to their assigned scope regardless of what the form sent.
  const ward = admin && admin.role === "coordinator"
    ? String(admin.scope || "").trim()
    : String(body.ward || body.area || "").trim();
  const title = String(body.title || "").trim();
  const desc = String(body.desc || "").trim();
  const dateStart = String(body.dateStart || "").trim();
  const dateEnd = String(body.dateEnd || "").trim();
  // Build a human-readable date string from structured fields if provided
  const date = dateStart
    ? formatMissionDateRange(dateStart, dateEnd)
    : String(body.date || "").trim();
  const location = String(body.location || "").trim();
  const coordinator = String(body.coordinator || "").trim();
  const duration = String(body.duration || "").trim();
  const total = Number(body.total || 0);
  const nodalDepartment = String(body.nodalDepartment || "").trim();

  if (!category || !ward || !title || !desc || !date || !location || !coordinator || !duration || total <= 0 || !nodalDepartment) {
    throw publicError(400, "All mission fields are required.");
  }
  appendDepartmentCatalog(nodalDepartment);

  db.prepare(`
    INSERT INTO missions (
      category, ward, emoji, bg, title, desc, date, date_start, date_end, location, volunteers, total, status, source_type, approval_status, host_name, host_phone, host_email, nodal_department, is_demo, coordinator, duration, age, impact, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admin', 'approved', '', '', '', ?, 0, ?, ?, ?, ?, ?)
  `).run(
    category,
    ward,
    categoryEmoji(category),
    categoryGradient(category),
    title,
    desc,
    date,
    dateStart,
    dateEnd,
    location,
    0,
    total,
    "open",
    nodalDepartment,
    coordinator,
    duration,
    String(body.age || "16+"),
    String(body.impact || "Just launched"),
    isoNow()
  );
  const newMissionId = Number(db.prepare("SELECT last_insert_rowid() AS id").get().id);
  ensureCheckInCode(newMissionId);
  writeAuditLog("create_mission", "mission", newMissionId, `New mission created: ${title}${admin ? ` by ${admin.name} (${admin.role === "coordinator" ? admin.scope : "district admin"})` : ""}`);

  return { ok: true };
}

function createCommunityMission(body) {
  const category = String(body.category || "other").trim() || "other";
  const ward = String(body.ward || body.area || "").trim();
  const title = String(body.title || "").trim();
  const desc = String(body.desc || "").trim();
  const dateStart = String(body.dateStart || "").trim();
  const dateEnd = String(body.dateEnd || "").trim();
  const date = dateStart ? formatMissionDateRange(dateStart, dateEnd) : String(body.date || "").trim();
  const location = String(body.location || "").trim();
  const coordinator = String(body.coordinator || body.hostName || "").trim();
  const duration = String(body.duration || "").trim();
  const total = Number(body.total || 0);
  const hostName = String(body.hostName || "").trim();
  const hostPhone = String(body.hostPhone || "").trim();
  const hostEmail = String(body.hostEmail || "").trim();
  const hostType = String(body.hostType || "individual").trim() === "organization" ? "organization" : "individual";

  if (!ward || !title || !desc || !date || !location || !coordinator || !duration || total <= 0 || !hostName || !hostPhone || !hostEmail) {
    throw publicError(400, "All mission request fields are required, including phone and email.");
  }

  db.prepare(`
    INSERT INTO missions (
      category, ward, emoji, bg, title, desc, date, date_start, date_end, location, volunteers, total, status, source_type, approval_status, host_name, host_phone, host_email, nodal_department, is_demo, coordinator, duration, age, impact, created_at, host_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upcoming', 'community', 'pending', ?, ?, ?, '', 0, ?, ?, ?, ?, ?, ?)
  `).run(
    category,
    ward,
    categoryEmoji(category),
    categoryGradient(category),
    title,
    desc,
    date,
    dateStart,
    dateEnd,
    location,
    0,
    total,
    hostName,
    hostPhone,
    hostEmail,
    coordinator,
    duration,
    String(body.age || "16+"),
    String(body.impact || "Awaiting admin review"),
    isoNow(),
    hostType
  );

  const newId = db.prepare("SELECT last_insert_rowid() AS id").get().id;
  moderateMissionAsync(newId);

  return { ok: true };
}

// ── Organizational Showcase (NGOs / civic groups) ────────────────────────────

function sanitizeOrgRow(row) {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    description: row.description || "",
    joinLink: row.join_link || "",
    contactPhone: row.contact_phone || "",
    contactEmail: row.contact_email || "",
    status: row.status || "pending",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getOrgPhotos(organizationId) {
  return db.prepare("SELECT id, caption, created_at FROM organization_photos WHERE organization_id = ? ORDER BY id ASC")
    .all(organizationId)
    .map((photo) => ({ id: photo.id, dataUrl: `/api/photos/org/${photo.id}`, caption: photo.caption, createdAt: photo.created_at }));
}

function orgSignup(body) {
  const name = stripHtml(body.name).slice(0, 150);
  const username = String(body.username || "").trim().toLowerCase().slice(0, 60);
  const password = String(body.password || "");
  const passwordHint = String(body.passwordHint || "").trim().slice(0, 200);
  const description = stripHtml(body.description).slice(0, 3000);
  const joinLink = String(body.joinLink || "").trim().slice(0, 500);
  const contactPhone = String(body.contactPhone || "").trim().slice(0, 20);
  const contactEmail = String(body.contactEmail || "").trim().slice(0, 150);

  if (!name || !username || !password) {
    throw publicError(400, "Organization name, username, and password are required.");
  }
  if (!/^[a-z0-9._-]{4,60}$/.test(username)) {
    throw publicError(400, "Username may only contain lowercase letters, numbers, dots, dashes and underscores (4-60 characters).");
  }
  if (password.length < 8) {
    throw publicError(400, "Password must be at least 8 characters.");
  }
  if (joinLink && !/^https?:\/\//i.test(joinLink)) {
    throw publicError(400, "Join link must start with http:// or https://");
  }
  const existing = db.prepare("SELECT id FROM organizations WHERE username = ?").get(username);
  if (existing) {
    throw publicError(409, "That username is already taken. Please choose another.");
  }

  const { hash, salt } = hashPassword(password);
  const now = isoNow();
  const result = db.prepare(`
    INSERT INTO organizations (name, username, password_hash, password_salt, password_hint, description, join_link, contact_phone, contact_email, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(name, username, hash, salt, passwordHint, description, joinLink, contactPhone, contactEmail, now, now);
  const orgId = Number(result.lastInsertRowid);
  recommendOrgAsync(orgId);
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgId);

  notifyAdmin(
    `New organization signed up for the Showcase: ${name}`,
    `<p style="margin:0 0 12px;color:#666;font-size:13px">A new organization has registered and is awaiting your review before it appears publicly.</p>
     <table style="border-collapse:collapse;width:100%;font-size:14px">
       <tr><td style="padding:6px 10px;color:#666;width:120px">Name</td><td style="padding:6px 10px"><strong>${name}</strong></td></tr>
       <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Username</td><td style="padding:6px 10px">${username}</td></tr>
       <tr><td style="padding:6px 10px;color:#666">Contact</td><td style="padding:6px 10px">${contactPhone} · ${contactEmail}</td></tr>
     </table>
     <p style="margin-top:16px;color:#666;font-size:13px">Log in to the admin panel's Organizations tab to review and approve or reject this account.</p>`
  );

  return { ok: true, token: createOrgToken(org), org: sanitizeOrgRow(org), photos: [] };
}

function orgLogin(body) {
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  const org = db.prepare("SELECT * FROM organizations WHERE username = ?").get(username);
  if (!org || !verifyPassword(password, org.password_hash, org.password_salt)) {
    throw publicError(401, "Invalid username or password.");
  }
  if (org.status === "suspended") {
    throw publicError(403, "This organization account has been suspended by the district administration.");
  }
  return { ok: true, token: createOrgToken(org), org: sanitizeOrgRow(org), photos: getOrgPhotos(org.id) };
}

function orgForgotUsername(body) {
  const email = String(body.email || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim();
  if (!email && !phone) {
    throw publicError(400, "Please provide your registered email or phone number.");
  }
  let org = null;
  if (email) {
    org = db.prepare("SELECT id, username, name FROM organizations WHERE LOWER(contact_email) = ?").get(email);
  }
  if (!org && phone) {
    org = db.prepare("SELECT id, username, name FROM organizations WHERE contact_phone = ?").get(phone);
  }
  if (!org) {
    throw publicError(404, "No account found with that email or phone number. Please check the details and try again.");
  }
  return { ok: true, username: org.username, name: org.name };
}

function orgForgotPasswordHint(body) {
  const username = String(body.username || "").trim().toLowerCase();
  if (!username) throw publicError(400, "Please enter your username.");
  const org = db.prepare("SELECT id, name, password_hint FROM organizations WHERE username = ?").get(username);
  if (!org) throw publicError(404, "No account found with that username.");
  return { ok: true, hint: org.password_hint || "", name: org.name };
}

function orgChangePassword(orgPayload, body) {
  const currentPassword = String(body.currentPassword || "");
  const newPassword = String(body.newPassword || "");
  const newHint = String(body.newHint || "").trim().slice(0, 200);
  if (!currentPassword || !newPassword) {
    throw publicError(400, "Current and new password are required.");
  }
  if (newPassword.length < 8) {
    throw publicError(400, "New password must be at least 8 characters.");
  }
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgPayload.oid);
  if (!org) throw publicError(404, "Organization not found.");
  if (!verifyPassword(currentPassword, org.password_hash, org.password_salt)) {
    throw publicError(401, "Current password is incorrect.");
  }
  const { hash, salt } = hashPassword(newPassword);
  db.prepare("UPDATE organizations SET password_hash=?, password_salt=?, password_hint=?, updated_at=? WHERE id=?")
    .run(hash, salt, newHint, isoNow(), org.id);
  return { ok: true };
}

function adminResetOrgPassword(organizationId, body, actor) {
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(organizationId);
  if (!org) throw publicError(404, "Organization not found.");
  const password = String(body.password || "");
  if (password.length < 8) throw publicError(400, "Password must be at least 8 characters.");
  const { hash, salt } = hashPassword(password);
  db.prepare("UPDATE organizations SET password_hash=?, password_salt=?, updated_at=? WHERE id=?")
    .run(hash, salt, isoNow(), organizationId);
  writeAuditLog("reset_org_password", "organization", organizationId, `Password reset for ${org.name} (@${org.username})`, actor);
  return { ok: true };
}

function uploadVolunteerPhoto(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  const photoData = String(body.photo || "");
  if (!name || !phone) throw publicError(400, "Name and phone are required.");
  if (!photoData.startsWith("data:image/")) throw publicError(400, "Invalid image format.");
  if (photoData.length > 500000) throw publicError(400, "Photo is too large. Please use a smaller image (under 350 KB).");
  const profile = db.prepare(
    "SELECT * FROM volunteer_profiles WHERE normalized_name = ? AND normalized_phone = ? LIMIT 1"
  ).get(normalizeVolunteerName(name), normalizeVolunteerPhone(phone));
  if (!profile) throw publicError(404, "No volunteer found with that name and phone number.");
  db.prepare("UPDATE volunteer_profiles SET profile_photo = ?, last_active_at = ? WHERE id = ?")
    .run(photoData, isoNow(), profile.id);
  return { ok: true };
}

function getISOWeekKey() {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

const BOT_WEEKLY_LIMIT = 5;

// Rule-based FAQ fallback — always works, no API key needed.
// Returns a matching answer string, or null if no rule matches.
function faqAnswer(q) {
  const t = q.toLowerCase().trim();
  const has = (...words) => words.some(w => t.includes(w));
  const hi = /[ऀ-ॿ]/.test(q); // detect Hindi script

  if (has("register", "sign up", "signup", "join as volunteer", "volunteer ban", "स्वयंसेवक", "पंजीकरण", "रजिस्टर")) {
    return hi
      ? "स्वयंसेवक बनने के लिए पोर्टल पर 'स्वयंसेवक' सेक्शन में जाएं, अपना नाम, मोबाइल नंबर, वार्ड और रुचि के क्षेत्र भरें और 'Register' बटन दबाएं। मोबाइल नंबर आपकी पहचान है — इसे याद रखें।"
      : "To register as a volunteer, go to the 'Volunteer' section on the portal, fill in your name, mobile number, ward/area, and interests, then click Register. Your mobile number is your identity on the portal — keep it handy.";
  }
  if (has("qr", "check in", "check-in", "checkin", "scan", "attend", "क्यूआर", "चेक इन", "उपस्थिति")) {
    return hi
      ? "मिशन में उपस्थिति दर्ज करने के लिए आयोजक द्वारा दिखाए गए QR कोड को स्कैन करें। यदि QR उपलब्ध नहीं है तो आयोजक आपको 'Walk-in' के रूप में दर्ज कर सकता है। QR चेक-इन के बाद एडमिन द्वारा समीक्षा हो सकती है।"
      : "At the mission venue, scan the QR code shown by the coordinator using your phone camera. If no QR is available, the coordinator can mark you as a Walk-in. QR check-ins may go through a brief admin review before they appear confirmed.";
  }
  if (has("certificate", "participation", "प्रमाण पत्र", "सर्टिफिकेट", "download")) {
    return hi
      ? "प्रमाण पत्र डाउनलोड करने के लिए 'मेरे मिशन' सेक्शन में जाएं, अपना नाम और मोबाइल नंबर दर्ज करें, और किसी पूर्ण मिशन के सामने 'Certificate' बटन दबाएं। प्रमाण पत्र PDF के रूप में डाउनलोड होगा।"
      : "To download your participation certificate, go to 'My Missions', enter your name and mobile number, and click the Certificate button next to any completed mission. Certificates are only generated after the admin marks the mission as completed.";
  }
  if (has("id card", "id-card", "identity card", "आईडी कार्ड", "पहचान पत्र")) {
    return hi
      ? "वालंटियर ID कार्ड 'वालंटियर पासपोर्ट' सेक्शन से डाउनलोड किया जा सकता है। इसमें आपका नाम, QR कोड, वार्ड और अंक दिखते हैं।"
      : "Your volunteer ID card can be downloaded from the Volunteer Passport section. Enter your name and mobile number — the card shows your name, ward, points, and a unique QR code.";
  }
  if (has("passport", "पासपोर्ट")) {
    return hi
      ? "वालंटियर पासपोर्ट एक डिजिटल दस्तावेज़ है जो आपकी सभी मिशन भागीदारी, अंक और रैंक दिखाता है। इसे नेविगेशन में 'पासपोर्ट' पर क्लिक करके देखें।"
      : "The Volunteer Passport is a digital record showing all your mission participations, earned points, rank, and badges. Click 'Passport' in the navigation and enter your name and mobile to view it.";
  }
  if (has("point", "rank", "rank", "nagarik", "prabhari", "jan sewak", "lok nayak", "अंक", "रैंक", "नागरिक सेवक", "प्रभारी", "जन सेवक", "लोक नायक")) {
    return hi
      ? "पोर्टल पर 4 रैंक हैं: नागरिक सेवक (शुरुआत), प्रभारी सेवक, जन सेवक, और लोक नायक (सर्वोच्च)। प्रत्येक मिशन में भाग लेने पर अंक मिलते हैं — जितने ज़्यादा मिशन, उतने ज़्यादा अंक और ऊंची रैंक।"
      : "There are 4 volunteer ranks: Nagarik Sewak (starter), Prabhari Sewak, Jan Sewak, and Lok Nayak (highest). You earn points by joining and attending missions. The more missions you complete, the higher your rank and the more badges you unlock.";
  }
  if (has("leaderboard", "top volunteer", "लीडरबोर्ड", "शीर्ष")) {
    return hi
      ? "लीडरबोर्ड पोर्टल के मुख्य पेज पर दिखता है। यह वार्ड के शीर्ष स्वयंसेवकों को उनके अंकों के आधार पर सूचीबद्ध करता है।"
      : "The leaderboard is shown on the main portal page and lists top volunteers by their earned points. You can view it by ward to see who is leading in your area.";
  }
  if (has("mission", "activity", "abhiyan", "अभियान", "मिशन", "गतिविधि", "join", "how to join", "kaise join")) {
    return hi
      ? "पोर्टल पर 'अभियान' सेक्शन में जाएं, किसी मिशन पर क्लिक करें और 'RSVP / Join' बटन दबाएं। अपना नाम और मोबाइल नंबर दर्ज करें। मिशन के दिन QR स्कैन करके उपस्थिति दर्ज करें।"
      : "Go to the 'Missions' section, click on any mission, and press RSVP / Join. Enter your name and mobile number to register. On the day of the mission, scan the QR code at the venue to mark your attendance.";
  }
  if (has("organisation", "organization", "ngo", "org", "संगठन", "एनजीओ", "org login", "org signup", "org register")) {
    return hi
      ? "संगठन पंजीकरण के लिए पोर्टल पर 'Register as Organization' बटन दबाएं। मंज़ूरी के बाद आप मिशन पोस्ट कर सकते हैं, QR कोड से उपस्थिति ले सकते हैं और पूर्णता अनुरोध जमा कर सकते हैं।"
      : "Click 'Register as Organization' on the portal homepage. After admin approval, your org can post missions, use QR check-in at events, mark walk-in attendance, and submit closure requests with photos for admin verification.";
  }
  if (has("completion", "close mission", "mark complete", "पूर्ण", "बंद", "समापन")) {
    return hi
      ? "मिशन पूर्ण होने पर, किसी भी स्वयंसेवक या आयोजक को मिशन कार्ड पर 'Request Completion' भरना होगा — कम से कम 3 फोटो और गतिविधि विवरण अनिवार्य हैं। एडमिन समीक्षा के बाद मिशन बंद होगा और प्रमाण पत्र जारी होंगे।"
      : "When a mission is over, any organiser or participant can submit a Completion Request from the mission card — at least 3 verification photos and an activity summary are required. The admin reviews them before marking it complete and issuing certificates.";
  }
  if (has("password", "forgot", "reset", "पासवर्ड", "भूल गए")) {
    return hi
      ? "संगठन पासवर्ड रीसेट के लिए 'Organization Login' पेज पर 'Forgot Password' लिंक दबाएं और अपना पंजीकृत ईमेल दर्ज करें।"
      : "To reset your organisation password, click 'Forgot Password' on the Organization Login page and enter your registered email address.";
  }
  if (has("contact", "help", "support", "admin", "district", "संपर्क", "मदद", "सहायता")) {
    return hi
      ? "किसी भी समस्या के लिए जिला प्रशासन कार्यालय से संपर्क करें। पोर्टल से जुड़ी तकनीकी समस्याओं के लिए 'Feedback' बटन का उपयोग करें।"
      : "For any issue, contact the district administration office directly. For technical problems with the portal, use the Feedback button on the main page to send a message to the team.";
  }
  return null;
}

async function botChat(body) {
  const phone = String(body.phone || "").trim().replace(/\D/g, "").slice(-10);
  const question = String(body.question || "").trim().slice(0, 500);
  if (!phone || phone.length < 10) throw publicError(400, "Please enter a valid 10-digit phone number to use the assistant.");
  if (!question) throw publicError(400, "Please enter a question.");
  const weekKey = getISOWeekKey();
  const usedThisWeek = db.prepare("SELECT COUNT(*) AS n FROM bot_conversations WHERE phone = ? AND week_key = ?").get(phone, weekKey).n;
  if (usedThisWeek >= BOT_WEEKLY_LIMIT) {
    throw publicError(429, `You have used all ${BOT_WEEKLY_LIMIT} free assistant messages for this week. Your limit resets on Monday.`);
  }

  let answer = null;

  // Try local FAQ rules first — fast, reliable, covers all common portal questions
  answer = faqAnswer(question);

  // Only call Gemini for questions the FAQ didn't match
  if (!answer && process.env.GOOGLE_API_KEY) {
    const systemPrompt = `You are the JanPrayas Portal Assistant — a helpful, concise guide for the JanPrayas Citizen Engagement Portal, a district-level civic action platform.

Answer ONLY questions about the JanPrayas portal:
- Volunteer registration (name, mobile, ward, interests)
- Mission check-in via QR code or walk-in at the venue
- Volunteer passport, participation certificates (PDF), and volunteer ID cards
- How missions/activities work: joining, RSVP, categories
- Organisations signing up, logging in, posting missions, QR check-in
- Points and ranks: Nagarik Sewak → Prabhari Sewak → Jan Sewak → Lok Nayak
- Leaderboard, badges, completion requests, admin review

Keep answers short (2–4 sentences). Respond in the same language the user writes in.`;
    answer = await callGeminiRaw(systemPrompt, question, 350);
  }

  if (!answer) {
    answer = "I can only help with questions about the JanPrayas portal — registering as a volunteer, joining missions, QR check-in, certificates, points, or organisation signup. Please try rephrasing your question.";
  }

  db.prepare("INSERT INTO bot_conversations (phone, question, answer, week_key, created_at) VALUES (?, ?, ?, ?, ?)").run(phone, question, answer, weekKey, isoNow());
  const remaining = BOT_WEEKLY_LIMIT - usedThisWeek - 1;
  return { ok: true, answer, remaining };
}

function getBotLogs(params) {
  const limit = Math.min(Number(params.get("limit") || 100), 500);
  const phone = params.get("phone") || "";
  const rows = phone
    ? db.prepare("SELECT * FROM bot_conversations WHERE phone = ? ORDER BY id DESC LIMIT ?").all(phone, limit)
    : db.prepare("SELECT * FROM bot_conversations ORDER BY id DESC LIMIT ?").all(limit);
  return { logs: rows };
}

// ── Public Feedback (suggestions / complaints / comments) ─────────────────────
const FEEDBACK_TYPES = ["comment", "suggestion", "complaint", "appreciation", "query"];

function submitPublicFeedback(body) {
  const name = stripHtml(String(body.name || "")).trim().slice(0, 150);
  const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
  const type = FEEDBACK_TYPES.includes(body.type) ? body.type : "comment";
  const message = stripHtml(String(body.message || "")).trim().slice(0, 2000);
  const photo1 = String(body.photo1 || "");
  const photo2 = String(body.photo2 || "");

  if (!name) throw publicError(400, "Name is required.");
  if (phone.length < 10) throw publicError(400, "Please enter a valid 10-digit mobile number.");
  if (!message) throw publicError(400, "Please write your feedback message.");
  if (photo1 && !photo1.startsWith("data:image/")) throw publicError(400, "Invalid photo format for photo 1.");
  if (photo2 && !photo2.startsWith("data:image/")) throw publicError(400, "Invalid photo format for photo 2.");
  if (photo1.length > 500000) throw publicError(400, "Photo 1 is too large (max ~350 KB).");
  if (photo2.length > 500000) throw publicError(400, "Photo 2 is too large (max ~350 KB).");

  db.prepare(`
    INSERT INTO public_feedback (name, phone, type, message, photo1, photo2, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'new', ?)
  `).run(name, phone, type, message, photo1, photo2, isoNow());
  return { ok: true };
}

function getAdminPublicFeedback(params) {
  const limit = Math.min(Number(params.get("limit") || 100), 500);
  const type = params.get("type") || "";
  const status = params.get("status") || "";
  let q = "SELECT id, name, phone, type, message, photo1, photo2, status, created_at FROM public_feedback";
  const conditions = [];
  const args = [];
  if (type && FEEDBACK_TYPES.includes(type)) { conditions.push("type = ?"); args.push(type); }
  if (status) { conditions.push("status = ?"); args.push(status); }
  if (conditions.length) q += " WHERE " + conditions.join(" AND ");
  q += " ORDER BY id DESC LIMIT ?";
  args.push(limit);
  return { feedback: db.prepare(q).all(...args) };
}

function updateFeedbackStatus(feedbackId, body, actor) {
  const allowed = ["new", "reviewed", "resolved"];
  const status = allowed.includes(body.status) ? body.status : "reviewed";
  const row = db.prepare("SELECT id FROM public_feedback WHERE id = ?").get(feedbackId);
  if (!row) throw publicError(404, "Feedback not found.");
  db.prepare("UPDATE public_feedback SET status = ? WHERE id = ?").run(status, feedbackId);
  writeAuditLog("update_feedback_status", "public_feedback", feedbackId, `Status set to '${status}' by ${actor.name}`);
  return { ok: true };
}
// ── End Public Feedback ───────────────────────────────────────────────────────

function getOrgProfile(orgPayload) {
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgPayload.oid);
  if (!org) throw publicError(404, "Organization not found.");
  return { org: sanitizeOrgRow(org), photos: getOrgPhotos(org.id) };
}

function updateOrgProfile(orgPayload, body) {
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgPayload.oid);
  if (!org) throw publicError(404, "Organization not found.");
  const name = stripHtml(body.name).slice(0, 150) || org.name;
  const description = stripHtml(body.description).slice(0, 3000);
  const joinLink = String(body.joinLink || "").trim().slice(0, 500);
  const contactPhone = String(body.contactPhone || "").trim().slice(0, 20);
  const contactEmail = String(body.contactEmail || "").trim().slice(0, 150);
  if (joinLink && !/^https?:\/\//i.test(joinLink)) {
    throw publicError(400, "Join link must start with http:// or https://");
  }
  db.prepare(`
    UPDATE organizations SET name = ?, description = ?, join_link = ?, contact_phone = ?, contact_email = ?, updated_at = ?
    WHERE id = ?
  `).run(name, description, joinLink, contactPhone, contactEmail, isoNow(), org.id);
  return getOrgProfile(orgPayload);
}

function createOrgMission(orgPayload, body) {
  const org = db.prepare("SELECT * FROM organizations WHERE id = ?").get(orgPayload.oid);
  if (!org) throw publicError(404, "Organization not found.");
  if (org.status === "suspended") throw publicError(403, "Your account is suspended.");

  const category = String(body.category || "other").trim() || "other";
  const ward = String(body.ward || "").trim();
  const title = String(body.title || "").trim();
  const desc = String(body.desc || "").trim();
  const dateStart = String(body.dateStart || "").trim();
  const dateEnd = String(body.dateEnd || "").trim();
  const location = String(body.location || "").trim();
  const duration = String(body.duration || "").trim();
  const total = Number(body.total || 0);

  if (!ward || !title || !desc || !dateStart || !location || total <= 0) {
    throw publicError(400, "Title, area, description, date & time, location and volunteer slots are required.");
  }

  const date = formatMissionDateRange(dateStart, dateEnd);
  const durationDisplay = duration || (() => {
    if (dateStart && dateEnd) {
      const mins = Math.round((new Date(dateEnd) - new Date(dateStart)) / 60000);
      if (mins > 0) return mins >= 60 ? `${Math.floor(mins/60)}h ${mins%60 ? (mins%60)+"m" : ""}`.trim() : `${mins}m`;
    }
    return "TBD";
  })();

  // Approved orgs bypass the review queue; others wait for admin action.
  const approvalStatus = org.status === "approved" ? "approved" : "pending";
  const missionStatus = "upcoming";

  db.prepare(`
    INSERT INTO missions (
      category, ward, emoji, bg, title, desc, date, date_start, date_end, location, volunteers, total, status,
      source_type, approval_status, host_name, host_phone, host_email, nodal_department,
      is_demo, coordinator, duration, age, impact, created_at, host_type, org_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'org', ?, ?, ?, ?, '', 0, ?, ?, ?, ?, ?, 'organization', ?)
  `).run(
    category, ward, categoryEmoji(category), categoryGradient(category),
    title, desc, date, dateStart, dateEnd, location, total, missionStatus, approvalStatus,
    org.name, org.contact_phone || "", org.contact_email || "",
    org.name, durationDisplay, String(body.age || "16+"),
    approvalStatus === "approved" ? "Mission by " + org.name : "Awaiting district review",
    isoNow(), org.id
  );

  const newId = db.prepare("SELECT last_insert_rowid() AS id").get().id;
  moderateMissionAsync(newId);

  if (approvalStatus === "pending") {
    notifyAdmin(
      `New org mission request: ${title} by ${org.name}`,
      `<table style="border-collapse:collapse;width:100%;font-size:14px">
        <tr><td style="padding:6px 10px;color:#666;width:120px">Organization</td><td style="padding:6px 10px"><strong>${org.name}</strong></td></tr>
        <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Mission</td><td style="padding:6px 10px">${title}</td></tr>
        <tr><td style="padding:6px 10px;color:#666">Date</td><td style="padding:6px 10px">${date}${dateStart ? ` <span style="font-size:12px;color:#888">(${dateStart})</span>` : ""}</td></tr>
        <tr style="background:#f9f9f9"><td style="padding:6px 10px;color:#666">Location</td><td style="padding:6px 10px">${location}, ${ward}</td></tr>
        <tr><td style="padding:6px 10px;color:#666">Slots</td><td style="padding:6px 10px">${total} volunteers</td></tr>
      </table>
      <p style="margin-top:16px;color:#666;font-size:13px">This organization is not yet approved. Review in the admin panel → Community Missions.</p>`
    );
  }

  return { ok: true, autoApproved: approvalStatus === "approved" };
}

function listOrgMissions(orgPayload) {
  const rows = db.prepare(`
    SELECT id, title, category, ward, location, date, status, approval_status,
           volunteers, total, created_at, outcome_note, actual_turnout, poster_ai_tries,
           check_in_code, completion_requested, completion_requested_by,
           completion_requested_phone, completion_requested_note,
           completion_activity_summary, completion_closure_photos,
           completion_returned_comment, completion_returned_at, completion_returned_by
    FROM missions WHERE org_id = ? ORDER BY created_at DESC
  `).all(orgPayload.oid);
  return {
    missions: rows.map(m => {
      const walkinCount = db.prepare(
        `SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ? AND checkin_method = 'walkin'`
      ).get(m.id).n;
      const qrVerifiedCount = db.prepare(
        `SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ? AND checkin_method IN ('qr','qr_new')`
      ).get(m.id).n;
      const volunteerList = db.prepare(
        `SELECT vp.name, vp.normalized_phone, pp.checkin_method, pp.created_at
         FROM volunteer_participations pp
         JOIN volunteer_profiles vp ON vp.id = pp.volunteer_profile_id
         WHERE pp.mission_id = ?
         ORDER BY pp.created_at DESC LIMIT 50`
      ).all(m.id).map(r => ({ name: r.name, phone: r.normalized_phone ? r.normalized_phone.slice(-4).padStart(10,"*") : "", method: r.checkin_method, at: r.created_at }));
      return {
        ...m,
        volunteerList,
        checkInCode: m.check_in_code || "",
        walkinCount,
        qrVerifiedCount,
        completionRequested: Boolean(m.completion_requested),
        completionReturnedComment: m.completion_returned_comment || "",
        completionReturnedAt: m.completion_returned_at || "",
        completionReturnedBy: m.completion_returned_by || "",
        completionRequestedBy: m.completion_requested_by || "",
        completionActivitySummary: m.completion_activity_summary || "",
        completionClosurePhotos: safeJsonArray(m.completion_closure_photos),
      };
    })
  };
}

function orgWalkinCheckin(orgPayload, missionId, body) {
  const mission = db.prepare(
    "SELECT id, title, ward, status, approval_status FROM missions WHERE id = ? AND org_id = ?"
  ).get(missionId, orgPayload.oid);
  if (!mission) throw publicError(404, "Mission not found or not owned by your organization.");
  if (mission.approval_status !== "approved") throw publicError(400, "Walk-in attendance is only available for approved missions.");
  if (mission.status === "completed") throw publicError(400, "This mission is already completed.");

  const name = String(body.name || "").trim().slice(0, 100);
  const phone = String(body.phone || "").trim();
  if (!name) throw publicError(400, "Volunteer name is required.");
  const normalizedPhone = normalizeVolunteerPhone(phone);
  if (normalizedPhone.length !== 10) throw publicError(400, "Please enter a valid 10-digit mobile number.");

  // Auto-register volunteer if not found
  let profile = db.prepare("SELECT * FROM volunteer_profiles WHERE normalized_phone = ? LIMIT 1").get(normalizedPhone);
  const isNewRegistration = !profile;
  if (!profile) {
    const profileId = upsertVolunteerProfile({ name, phone, area: mission.ward || "", email: "", occupation: "", availability: "", message: "", civicOrgs: "", skills: [] });
    profile = db.prepare("SELECT * FROM volunteer_profiles WHERE id = ?").get(profileId);
  }

  const dateLabel = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
  let participation = db.prepare(
    "SELECT id, attended_at FROM volunteer_participations WHERE volunteer_profile_id = ? AND mission_id = ? LIMIT 1"
  ).get(profile.id, mission.id);

  if (participation) {
    if (participation.attended_at) return { ok: true, alreadyCheckedIn: true, volunteerName: profile.name, missionTitle: mission.title };
    db.prepare("UPDATE volunteer_participations SET attended_at = ?, checkin_method = 'walkin' WHERE id = ?").run(isoNow(), participation.id);
  } else {
    db.exec("BEGIN");
    try {
      db.prepare(`INSERT INTO volunteer_participations (volunteer_profile_id, mission_id, mission_title, date_label, attended_at, checkin_method, created_at) VALUES (?, ?, ?, ?, ?, 'walkin', ?)`)
        .run(profile.id, mission.id, mission.title, dateLabel, isoNow(), isoNow());
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  writeAuditLog("walkin_checkin", "volunteer_participation", profile.id,
    `Walk-in attendance: ${profile.name} (${normalizedPhone}) for mission "${mission.title}"${isNewRegistration ? " — auto-registered" : ""}`, null);
  return { ok: true, checkedIn: true, volunteerName: profile.name, isNewRegistration, missionTitle: mission.title };
}

function orgGeneratePosterText(orgPayload, missionId) {
  const mission = db.prepare(
    "SELECT id, title, category, date, location, ward, org_id, poster_ai_tries FROM missions WHERE id = ? AND org_id = ?"
  ).get(missionId, orgPayload.oid);
  if (!mission) throw publicError(404, "Mission not found or not owned by your organization.");
  const MAX_TRIES = 3;
  if (mission.poster_ai_tries >= MAX_TRIES) {
    throw publicError(429, `AI poster text limit reached. Maximum ${MAX_TRIES} generations are allowed per mission to conserve resources.`);
  }
  db.prepare("UPDATE missions SET poster_ai_tries = poster_ai_tries + 1 WHERE id = ?").run(missionId);
  const remaining = MAX_TRIES - mission.poster_ai_tries - 1;
  return { missionId, triesUsed: mission.poster_ai_tries + 1, triesRemaining: remaining, mission };
}

function getOrgPublicProfile(orgId) {
  const org = db.prepare("SELECT * FROM organizations WHERE id = ? AND status = 'approved'").get(orgId);
  if (!org) throw publicError(404, "Organization not found or not yet approved.");
  const photos = getOrgPhotos(orgId);
  const missions = db.prepare(`
    SELECT id, title, category, emoji, ward, location, date, status, volunteers, total, actual_turnout, outcome_note
    FROM missions WHERE org_id = ? AND approval_status = 'approved' ORDER BY date DESC
  `).all(orgId);
  const comments = db.prepare(`
    SELECT id, name, text, is_volunteer, created_at FROM organization_comments
    WHERE organization_id = ? AND ai_hidden = 0 ORDER BY created_at DESC LIMIT 50
  `).all(orgId);
  const totalAttendees = missions.filter((m) => m.status === "completed").reduce((s, m) => s + (m.actual_turnout || 0), 0);
  const completedCount = missions.filter((m) => m.status === "completed").length;
  return {
    org: sanitizeOrgRow(org),
    photos,
    missions,
    comments,
    stats: {
      missionCount: missions.length,
      completedCount,
      totalAttendees,
      points: completedCount * 20 + totalAttendees * 5
    }
  };
}

function addOrgComment(orgId, body) {
  const org = db.prepare("SELECT id FROM organizations WHERE id = ? AND status = 'approved'").get(orgId);
  if (!org) throw publicError(404, "Organization not found.");
  const name = stripHtml(body.name).slice(0, 100);
  const text = stripHtml(body.text).slice(0, 1000);
  if (!name || !text) throw publicError(400, "Name and comment text are required.");
  const volunteerMatch = db.prepare("SELECT id FROM volunteers WHERE name = ? LIMIT 1").get(name);
  const isVolunteer = !!volunteerMatch;
  db.prepare(`
    INSERT INTO organization_comments (organization_id, name, text, is_volunteer, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(orgId, name, text, isVolunteer ? 1 : 0, isoNow());
  const inserted = db.prepare("SELECT last_insert_rowid() AS id").get();
  moderateCommentAsync("organization_comments", "id", inserted.id, name, text);
  return { ok: true, isVolunteer };
}

function addOrgPhoto(orgPayload, body) {
  const org = ensureRowExists("organizations", orgPayload.oid, "Organization not found.");
  const photoData = String(body.photoData || "");
  const caption = String(body.caption || "").trim().slice(0, 200);
  if (!photoData.startsWith("data:image/")) {
    throw publicError(400, "Photo must be a valid image.");
  }
  if (photoData.length > MAX_PHOTO_DATA_LENGTH) {
    throw publicError(413, "Photo is too large. Please use a smaller or more compressed image.");
  }
  const existingCount = db.prepare("SELECT COUNT(*) AS n FROM organization_photos WHERE organization_id = ?").get(org.id).n;
  if (existingCount >= MAX_PHOTOS_PER_ORGANIZATION) {
    throw publicError(400, `You already have the maximum of ${MAX_PHOTOS_PER_ORGANIZATION} photos. Remove one before adding another.`);
  }
  db.prepare("INSERT INTO organization_photos (organization_id, photo_data, caption, created_at) VALUES (?, ?, ?, ?)")
    .run(org.id, photoData, caption, isoNow());
  return getOrgProfile(orgPayload);
}

function deleteOwnOrgPhoto(orgPayload, photoId) {
  const photo = db.prepare("SELECT organization_id FROM organization_photos WHERE id = ?").get(photoId);
  if (!photo) throw publicError(404, "Photo not found.");
  if (photo.organization_id !== orgPayload.oid) {
    throw publicError(403, "You can only remove your own organization's photos.");
  }
  db.prepare("DELETE FROM organization_photos WHERE id = ?").run(photoId);
  return getOrgProfile(orgPayload);
}

function adminListOrganizations() {
  const rows = db.prepare("SELECT * FROM organizations ORDER BY id DESC").all();
  return rows.map((row) => ({ ...sanitizeOrgRow(row), photos: getOrgPhotos(row.id) }));
}

function adminReviewOrganization(organizationId, body, admin) {
  const org = ensureRowExists("organizations", organizationId, "Organization not found.");
  const status = String(body.status || "").trim();
  const allowed = new Set(["approved", "rejected", "pending", "suspended"]);
  if (!allowed.has(status)) {
    throw publicError(400, "Invalid status.");
  }
  db.prepare("UPDATE organizations SET status = ?, updated_at = ? WHERE id = ?").run(status, isoNow(), org.id);
  writeAuditLog("review_organization", "organization", org.id, `Organization #${org.id} set to "${status}" by ${admin ? admin.name : "admin"}`);

  // When an org is approved, auto-approve any missions they already submitted
  // that are still waiting in the pending queue (common when org posts missions
  // immediately after signup, before admin gets to their org review).
  if (status === "approved") {
    const pendingOrgMissions = db.prepare(
      "SELECT id FROM missions WHERE org_id = ? AND approval_status = 'pending' AND archived_at IS NULL"
    ).all(org.id);
    for (const m of pendingOrgMissions) {
      db.prepare("UPDATE missions SET approval_status = 'approved', ai_flag = 'ok', ai_flag_reason = ? WHERE id = ?")
        .run("Auto-approved: organization verified by admin.", m.id);
      try { ensureCheckInCode(m.id); } catch(e) {}
    }
    if (pendingOrgMissions.length > 0) {
      writeAuditLog("auto_approve_org_missions", "organization", org.id,
        `${pendingOrgMissions.length} pending mission(s) auto-approved on org approval by ${admin ? admin.name : "admin"}`);
    }
  }

  return { ok: true, autoApprovedMissions: status === "approved" ? db.prepare("SELECT COUNT(*) AS n FROM missions WHERE org_id = ? AND approval_status = 'approved'").get(org.id).n : 0 };
}

function adminUpdateOrganization(organizationId, body, admin) {
  const org = ensureRowExists("organizations", organizationId, "Organization not found.");
  const name = stripHtml(body.name).slice(0, 150);
  const description = stripHtml(body.description).slice(0, 3000);
  const joinLink = String(body.joinLink || "").trim().slice(0, 500);
  if (!name) throw publicError(400, "Organization name is required.");
  if (joinLink && !/^https?:\/\//i.test(joinLink)) {
    throw publicError(400, "Join link must start with http:// or https://");
  }
  db.prepare("UPDATE organizations SET name = ?, description = ?, join_link = ?, updated_at = ? WHERE id = ?")
    .run(name, description, joinLink, isoNow(), org.id);
  writeAuditLog("edit_organization", "organization", org.id, `Organization #${org.id} edited by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminDeleteOrganization(organizationId, admin) {
  const org = ensureRowExists("organizations", organizationId, "Organization not found.");
  db.prepare("DELETE FROM organization_photos WHERE organization_id = ?").run(org.id);
  db.prepare("DELETE FROM organizations WHERE id = ?").run(org.id);
  writeAuditLog("delete_organization", "organization", organizationId, `Organization #${organizationId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminDeleteOrgPhoto(photoId, admin) {
  const photo = db.prepare("SELECT organization_id FROM organization_photos WHERE id = ?").get(photoId);
  if (!photo) throw publicError(404, "Photo not found.");
  db.prepare("DELETE FROM organization_photos WHERE id = ?").run(photoId);
  writeAuditLog("delete_organization_photo", "organization", photo.organization_id, `Photo #${photoId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

// ── Content moderation (stories, story comments, mission discussion) ────────
// Reactive moderation tools for the admin: edit or remove anything already
// published — a story, one of its photos, a comment on it, or a message in a
// mission's discussion thread — to deal with vulgar, fake, or otherwise
// inappropriate content after the fact.

function adminUpdateStory(storyId, body, admin) {
  ensureRowExists("stories", storyId, "Story not found.");
  const title = stripHtml(body.title).slice(0, 200);
  const story = stripHtml(body.story).slice(0, 5000);
  const contributor = stripHtml(body.contributor).slice(0, 100);
  const role = stripHtml(body.role).slice(0, 100);
  if (!title || !story || !contributor) {
    throw publicError(400, "Title, story text, and contributor name are required.");
  }
  db.prepare("UPDATE stories SET title = ?, story = ?, contributor = ?, role = ? WHERE id = ?")
    .run(title, story, contributor, role, storyId);
  writeAuditLog("edit_story", "story", storyId, `Story #${storyId} edited by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminDeleteStory(storyId, admin) {
  ensureRowExists("stories", storyId, "Story not found.");
  db.prepare("DELETE FROM story_photos WHERE story_id = ?").run(storyId);
  db.prepare("DELETE FROM story_comments WHERE story_id = ?").run(storyId);
  db.prepare("DELETE FROM stories WHERE id = ?").run(storyId);
  writeAuditLog("delete_story", "story", storyId, `Story #${storyId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminDeleteStoryPhoto(photoId, admin) {
  const photo = db.prepare("SELECT story_id FROM story_photos WHERE id = ?").get(photoId);
  if (!photo) throw publicError(404, "Photo not found.");
  db.prepare("DELETE FROM story_photos WHERE id = ?").run(photoId);
  writeAuditLog("delete_story_photo", "story", photo.story_id, `Photo #${photoId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminDeleteStoryComment(storyId, commentId, admin) {
  ensureRowExists("stories", storyId, "Story not found.");
  const comment = db.prepare("SELECT id FROM story_comments WHERE id = ? AND story_id = ?").get(commentId, storyId);
  if (!comment) throw publicError(404, "Comment not found.");
  db.prepare("DELETE FROM story_comments WHERE id = ?").run(commentId);
  writeAuditLog("delete_story_comment", "story", storyId, `Comment #${commentId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function adminReviewStory(storyId, body, admin) {
  ensureRowExists("stories", storyId, "Story not found.");
  const status = String(body.status || "").trim();
  if (!["approved", "rejected"].includes(status)) throw publicError(400, "Invalid status.");
  db.prepare("UPDATE stories SET status=? WHERE id=?").run(status, storyId);
  writeAuditLog(`${status}_story`, "story", storyId, `Story ${status} by ${admin?.name || "admin"}`);
  return { ok: true };
}

function adminDeleteMissionDiscussion(missionId, discussionId, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  const row = db.prepare("SELECT id FROM mission_discussions WHERE id = ? AND mission_id = ?").get(discussionId, missionId);
  if (!row) throw publicError(404, "Message not found.");
  db.prepare("DELETE FROM mission_discussions WHERE id = ?").run(discussionId);
  writeAuditLog("delete_mission_discussion", "mission", missionId, `Discussion message #${discussionId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function createAnnouncement(body) {
  const text = String(body.text || "").trim();
  if (!text) {
    throw publicError(400, "Announcement text is required.");
  }
  db.prepare("INSERT INTO announcements (text, created_at) VALUES (?, ?)").run(text, isoNow());
  return { ok: true };
}

function updateAnnouncement(announcementId, body) {
  ensureRowExists("announcements", announcementId, "Announcement not found.");
  const text = String(body.text || "").trim();
  if (!text) {
    throw publicError(400, "Announcement text is required.");
  }
  db.prepare("UPDATE announcements SET text = ? WHERE id = ?").run(text, announcementId);
  writeAuditLog("update_announcement", "announcement", announcementId, `Announcement updated: ${text.slice(0, 80)}`);
  return { ok: true };
}

function deleteAnnouncement(announcementId) {
  ensureRowExists("announcements", announcementId, "Announcement not found.");
  db.prepare("DELETE FROM announcements WHERE id = ?").run(announcementId);
  writeAuditLog("delete_announcement", "announcement", announcementId, `Announcement #${announcementId} deleted`);
  return { ok: true };
}

function updateMissionStatus(missionId, body, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  const status = String(body.status || "").trim();
  const allowed = new Set(["open", "upcoming", "full", "completed", "closed"]);
  if (!allowed.has(status)) {
    throw publicError(400, "Invalid activity status.");
  }
  if (status === "completed") {
    const outcomeNote = String(body.outcomeNote || "").trim();
    const actualTurnout = Math.max(0, Number(body.actualTurnout || 0));
    const photoUrl = String(body.photoUrl || "").trim();
    db.prepare(`
      UPDATE missions
      SET status = ?, outcome_note = ?, actual_turnout = ?, photo_url = ?,
          completion_requested = 0, completion_requested_by = '', completion_requested_phone = '',
          completion_requested_note = '', completion_activity_summary = '', completion_closure_photos = '[]',
          completion_returned_comment = '', completion_returned_at = '', completion_returned_by = ''
      WHERE id = ?
    `).run(status, outcomeNote, actualTurnout, photoUrl, missionId);
    flagAttendanceAsync(missionId);
    generateAndBroadcastMissionCompletion(missionId).catch(e => console.error("[WhatsApp complete]", e.message));
  } else {
    db.prepare("UPDATE missions SET status = ? WHERE id = ?").run(status, missionId);
  }
  return { ok: true };
}

function reviewMissionRequest(missionId, body, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  const approvalStatus = String(body.approvalStatus || "").trim();
  const nodalDepartment = String(body.nodalDepartment || "").trim();
  const status = String(body.status || "open").trim();
  const allowed = new Set(["approved", "rejected"]);
  if (!allowed.has(approvalStatus)) {
    throw publicError(400, "Invalid review action.");
  }
  if (approvalStatus === "approved" && !nodalDepartment) {
    throw publicError(400, "Select a nodal department before approval.");
  }
  appendDepartmentCatalog(nodalDepartment);
  const newStatus = approvalStatus === "approved" ? status : "upcoming";
  if (approvalStatus === "approved") {
    ensureCheckInCode(missionId);
  }
  db.prepare("UPDATE missions SET approval_status = ?, nodal_department = ?, status = ? WHERE id = ?").run(
    approvalStatus,
    nodalDepartment,
    newStatus,
    missionId
  );
  writeAuditLog(`${approvalStatus}_mission`, "mission", missionId, `Mission ${approvalStatus} by ${admin ? admin.name : "admin"}, dept: ${nodalDepartment}`);
  // Notify the org about their mission decision
  try {
    const mRow = db.prepare("SELECT title, org_id FROM missions WHERE id = ?").get(missionId);
    if (mRow && mRow.org_id) {
      const notifTitle = approvalStatus === "approved" ? "Mission Approved ✅" : "Mission Rejected ❌";
      const notifMsg = approvalStatus === "approved"
        ? `Your mission "${mRow.title}" has been approved and is now live on the portal.`
        : `Your mission "${mRow.title}" was not approved. Please contact the district admin for details.`;
      db.prepare(
        "INSERT INTO notifications (recipient_type, recipient_phone, type, title, message, mission_id) VALUES ('organization', ?, 'mission_review', ?, ?, ?)"
      ).run(String(mRow.org_id), notifTitle, notifMsg, missionId);
    }
  } catch(e) { console.error("[OrgNotif]", e.message); }
  if (approvalStatus === "approved") {
    generateAndBroadcastMissionAnnouncement(missionId).catch(e => console.error("[WhatsApp mission]", e.message));
    autoGenerateMissionAnnouncement(missionId).catch(e => console.error("[AutoAnnounce]", e.message));
  }
  return { ok: true };
}

function setPortalDataMode(body) {
  const mode = String(body.mode || "").trim();
  if (!["demo", "real"].includes(mode)) {
    throw publicError(400, "Invalid portal data mode.");
  }
  setSetting("portal_data_mode", mode);
  return { ok: true, mode };
}

function saveLocationCatalog(body) {
  const locations = Array.isArray(body.locations) ? body.locations : [];
  const cleaned = [...new Set(locations.map((item) => String(item || "").trim()).filter(Boolean))];
  setSetting("location_catalog_json", JSON.stringify(cleaned));
  return { ok: true, count: cleaned.length };
}

// ── District location structure: Blocks → Gram Panchayats, plus Municipal
// Bodies (nagar panchayat / nagar nigam etc). This replaces the old flat
// "ward" list with the real administrative hierarchy a district actually
// has, uploaded once as a CSV. We still also maintain the old flat
// "location_catalog_json" string list underneath it (auto-derived) so every
// existing dropdown/datalist/filter that already reads that list keeps
// working without change — the structure is additive, not a schema break.
function flattenLocationLabel(entry) {
  if (entry.type === "municipal") return entry.name; // name already has Nagar Nigam/Panchayat/Janpad prefix
  return `${entry.name} (${entry.block})`;
}

function flattenLocationStructure(structure) {
  const flat = [];
  (structure.blocks || []).forEach((block) => {
    (block.gps || []).forEach((gp) => {
      flat.push({ type: "gp", block: block.name, name: gp, label: `${gp} (${block.name})` });
    });
  });
  (structure.municipalBodies || []).forEach((name) => {
    flat.push({ type: "municipal", block: "", name, label: `${name} (Municipal)` });
  });
  return flat;
}

// Parses an uploaded CSV/TSV with header row: Type,Block,Name
// Type is "GP" (a gram panchayat inside a block) or "Municipal" (a nagar
// panchayat/parishad/nigam, no block). Tolerant of extra whitespace, blank
// lines, and either comma or tab separation.
function parseLocationCsv(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw publicError(400, "The uploaded file is empty.");

  const splitLine = (line) => (line.includes("\t") ? line.split("\t") : line.split(","))
    .map((cell) => cell.trim().replace(/^"|"$/g, ""));

  const header = splitLine(lines[0]).map((h) => h.toLowerCase());
  const typeIdx = header.indexOf("type");
  const blockIdx = header.indexOf("block");
  const nameIdx = header.indexOf("name");
  const hasHeader = typeIdx !== -1 && nameIdx !== -1;
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const effTypeIdx = hasHeader ? typeIdx : 0;
  const effBlockIdx = hasHeader ? blockIdx : 1;
  const effNameIdx = hasHeader ? nameIdx : 2;

  const blockMap = new Map(); // name -> Set of GP names
  const municipalSet = new Set();

  dataLines.forEach((line) => {
    const cells = splitLine(line);
    const type = String(cells[effTypeIdx] || "").trim().toLowerCase();
    const block = String(cells[effBlockIdx] || "").trim();
    const name = String(cells[effNameIdx] || "").trim();
    if (!name) return;
    if (type === "municipal" || type === "municipality" || type === "nagar panchayat" || type === "nagar nigam") {
      municipalSet.add(name);
    } else {
      // Default to GP when the type column is missing/unrecognised, since
      // that's the overwhelming majority of rows in a real district list.
      if (!block) return; // a GP row needs a block name to mean anything
      if (!blockMap.has(block)) blockMap.set(block, new Set());
      blockMap.get(block).add(name);
    }
  });

  if (!blockMap.size && !municipalSet.size) {
    throw publicError(400, "No valid rows found. Expected columns: Type (GP/Municipal), Block, Name.");
  }

  return {
    blocks: [...blockMap.entries()].map(([name, gps]) => ({ name, gps: [...gps] })),
    municipalBodies: [...municipalSet]
  };
}

function persistLocationStructure(structure, admin) {
  setSetting("location_structure_json", JSON.stringify(structure));
  const flatLabels = flattenLocationStructure(structure).map((entry) => entry.label);
  setSetting("location_catalog_json", JSON.stringify([...new Set(flatLabels)]));
  const gpCount = (structure.blocks || []).reduce((sum, b) => sum + (b.gps || []).length, 0);
  writeAuditLog(
    "update_location_structure",
    "settings",
    null,
    `Location structure updated by ${admin ? admin.name : "admin"}: ${(structure.blocks || []).length} blocks, ${gpCount} GPs, ${(structure.municipalBodies || []).length} municipal bodies`
  );
  return { ok: true, blocks: (structure.blocks || []).length, gps: gpCount, municipalBodies: (structure.municipalBodies || []).length };
}

function uploadLocationStructure(body, admin) {
  const structure = parseLocationCsv(body.csvText);
  return persistLocationStructure(structure, admin);
}

// Direct edits from the admin panel (rename/delete/add a single Block, GP, or
// Municipal Body) send the whole edited structure back here rather than a
// CSV — the client does the small edit locally, this just validates and
// re-saves it the same way a fresh upload would.
function sanitizeLocationStructure(input) {
  const blocksIn = Array.isArray(input?.blocks) ? input.blocks : [];
  const blocks = blocksIn
    .map((b) => ({
      name: String(b?.name || "").trim().slice(0, 100),
      gps: Array.isArray(b?.gps) ? [...new Set(b.gps.map((g) => String(g || "").trim().slice(0, 100)).filter(Boolean))] : []
    }))
    .filter((b) => b.name);
  const municipalBodies = [...new Set(
    (Array.isArray(input?.municipalBodies) ? input.municipalBodies : [])
      .map((m) => String(m || "").trim().slice(0, 100))
      .filter(Boolean)
  )];
  if (!blocks.length && !municipalBodies.length) {
    throw publicError(400, "The geography can't be saved empty — delete it with Clear Geography instead.");
  }
  return { blocks, municipalBodies };
}

function updateLocationStructure(body, admin) {
  const structure = sanitizeLocationStructure(body);
  return persistLocationStructure(structure, admin);
}

function clearLocationStructure(admin) {
  setSetting("location_structure_json", JSON.stringify({ blocks: [], municipalBodies: [] }));
  writeAuditLog("clear_location_structure", "settings", null, `Location structure cleared by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function buildLocationReportCsv() {
  const structure = safeJsonObject(getSetting("location_structure_json", ""), { blocks: [], municipalBodies: [] });
  const entries = flattenLocationStructure(structure);
  const missions = db.prepare(`
    SELECT ward, status FROM missions WHERE is_demo = 0 AND archived_at IS NULL
  `).all();
  const byLabel = new Map();
  missions.forEach((m) => {
    const key = String(m.ward || "").trim();
    if (!key) return;
    if (!byLabel.has(key)) byLabel.set(key, { total: 0, open: 0, completed: 0 });
    const bucket = byLabel.get(key);
    bucket.total += 1;
    if (m.status === "completed") bucket.completed += 1;
    else bucket.open += 1;
  });

  const header = "Type,Block,Location,TotalActivities,OpenOrUpcoming,Completed\n";
  const rows = entries
    .sort((a, b) => (a.block || "").localeCompare(b.block || "") || a.name.localeCompare(b.name))
    .map((entry) => {
      const stats = byLabel.get(entry.label) || { total: 0, open: 0, completed: 0 };
      return [
        entry.type === "municipal" ? "Municipal Body" : "Gram Panchayat",
        entry.block,
        entry.name,
        stats.total,
        stats.open,
        stats.completed
      ].map(csvEscape).join(",");
    });
  return header + rows.join("\n");
}

function saveBranding(body) {
  const badgeEn = String(body.badgeEn || "").trim().slice(0, 80);
  const badgeHi = String(body.badgeHi || "").trim().slice(0, 80);
  if (!badgeEn) {
    throw publicError(400, "The English badge line cannot be empty.");
  }
  setSetting("site_badge_en", badgeEn);
  setSetting("site_badge_hi", badgeHi || badgeEn);
  writeAuditLog("update_branding", "settings", null, `Hero badge text updated to "${badgeEn}"`);
  return { ok: true, badgeEn, badgeHi: badgeHi || badgeEn };
}

function saveDepartmentCatalog(body) {
  const departments = Array.isArray(body.departments) ? body.departments : [];
  const cleaned = [...new Set(departments.map((item) => String(item || "").trim()).filter(Boolean))];
  setSetting("department_catalog_json", JSON.stringify(cleaned));
  return { ok: true, count: cleaned.length };
}

function appendDepartmentCatalog(departmentName) {
  const value = String(departmentName || "").trim();
  if (!value) return;
  const existing = safeJsonArray(getSetting("department_catalog_json", "[]"));
  if (existing.includes(value)) return;
  setSetting("department_catalog_json", JSON.stringify([...existing, value]));
}

function updateMission(missionId, body, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  const category = String(body.category || "").trim();
  const ward = String(body.ward || body.area || "").trim();
  const title = String(body.title || "").trim();
  const desc = String(body.desc || "").trim();
  const date = String(body.date || "").trim();
  const location = String(body.location || "").trim();
  const coordinator = String(body.coordinator || "").trim();
  const duration = String(body.duration || "").trim();
  const total = Number(body.total || 0);
  const nodalDepartment = String(body.nodalDepartment || "").trim();
  const status = String(body.status || "open").trim();
  if (!category || !ward || !title || !desc || !date || !location || !coordinator || !duration || total <= 0 || !nodalDepartment) {
    throw publicError(400, "All mission fields are required.");
  }
  appendDepartmentCatalog(nodalDepartment);
  db.prepare(`
    UPDATE missions
    SET category = ?, ward = ?, emoji = ?, bg = ?, title = ?, desc = ?, date = ?, location = ?, total = ?, status = ?, nodal_department = ?, coordinator = ?, duration = ?, age = ?, impact = ?, approval_status = 'approved'
    WHERE id = ?
  `).run(
    category,
    ward,
    categoryEmoji(category),
    categoryGradient(category),
    title,
    desc,
    date,
    location,
    total,
    status,
    nodalDepartment,
    coordinator,
    duration,
    String(body.age || "16+"),
    String(body.impact || "Updated"),
    missionId
  );
  return { ok: true };
}

function deleteMission(missionId, admin) {
  return archiveMission(missionId, admin);
}

function archiveMission(missionId, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  db.prepare("UPDATE missions SET archived_at = ? WHERE id = ?").run(isoNow(), missionId);
  writeAuditLog("archive_mission", "mission", missionId, `Mission ${missionId} archived by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function restoreArchivedMission(missionId, admin) {
  const row = db.prepare("SELECT id FROM missions WHERE id = ?").get(missionId);
  if (!row) throw publicError(404, "Mission not found.");
  assertMissionScope(admin, missionId);
  db.prepare("UPDATE missions SET archived_at = NULL WHERE id = ?").run(missionId);
  writeAuditLog("restore_mission", "mission", missionId, `Mission ${missionId} restored by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function saveNewsletterDraft(body) {
  const subject = String(body.subject || "").trim();
  const draftBody = String(body.body || "").trim();
  if (!subject || !draftBody) {
    throw publicError(400, "Newsletter subject and body are required.");
  }
  setSetting("newsletter_draft_subject", subject);
  setSetting("newsletter_draft_body", draftBody);
  return { ok: true };
}

const ALLOWED_TABLES = new Set(["stories", "missions", "funds", "announcements", "mission_photos", "organizations", "organization_photos", "story_photos", "story_comments", "mission_discussions"]);

function ensureRowExists(table, id, message) {
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`ensureRowExists: invalid table name "${table}"`);
  }
  const row = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(id);
  if (!row) {
    throw publicError(404, message);
  }
  return row;
}

function buildInitials(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("") || "PV";
}

function categoryEmoji(category) {
  return {
    sanitation: "🧹",
    environment: "🌳",
    awareness: "🚦",
    arts: "🎨",
    education: "📚"
  }[category] || "⭐";
}

function categoryLabel(category) {
  return {
    sanitation: "Sanitation",
    environment: "Environment",
    awareness: "Awareness",
    arts: "Arts",
    education: "Education"
  }[category] || category;
}

function categoryGradient(category) {
  return {
    sanitation: "linear-gradient(135deg,#FFF3E0,#FFE0B2)",
    environment: "linear-gradient(135deg,#E8F5E9,#C8E6C9)",
    awareness: "linear-gradient(135deg,#E1F5FE,#B3E5FC)",
    arts: "linear-gradient(135deg,#F3E5F5,#E1BEE7)",
    education: "linear-gradient(135deg,#E3F2FD,#BBDEFB)"
  }[category] || "linear-gradient(135deg,#EEF2F8,#DCE8F7)";
}

// ── Admin audit log ───────────────────────────────────────────────────────────

function writeAuditLog(action, targetType, targetId, detail, actor) {
  try {
    const actorUsername = (actor && actor.username) ? actor.username : "";
    const actorName     = (actor && actor.name)     ? actor.name     : "";
    db.prepare(`
      INSERT INTO admin_audit_log (action, target_type, target_id, detail, actor_username, actor_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(action, targetType || "", targetId || null, detail || "", actorUsername, actorName, isoNow());
  } catch (e) {
    console.error("[AUDIT LOG ERROR]", e.message);
  }
}

function getAuditLog(actorFilter) {
  if (actorFilter) {
    return db.prepare(`
      SELECT id, action, target_type, target_id, detail, actor_username, actor_name, created_at
      FROM admin_audit_log
      WHERE actor_username = ?
      ORDER BY id DESC
      LIMIT 500
    `).all(actorFilter);
  }
  return db.prepare(`
    SELECT id, action, target_type, target_id, detail, actor_username, actor_name, created_at
    FROM admin_audit_log
    ORDER BY id DESC
    LIMIT 200
  `).all();
}

// ── Volunteer search (admin) ──────────────────────────────────────────────────

function searchVolunteers(params) {
  const q = String(params.get("q") || "").trim();
  const ward = String(params.get("ward") || "").trim();
  const skill = String(params.get("skill") || "").trim();
  const sort = String(params.get("sort") || "recent").trim();
  const page = Math.max(1, Number(params.get("page") || 1));
  const limit = Math.min(100, Math.max(1, Number(params.get("limit") || 50)));

  let where = "1=1";
  const args = [];

  if (q) {
    where += " AND (name LIKE ? OR phone LIKE ? OR area LIKE ?)";
    const like = `%${q}%`;
    args.push(like, like, like);
  }
  if (ward) {
    where += " AND area = ?";
    args.push(ward);
  }
  if (skill) {
    where += " AND skills_json LIKE ?";
    args.push(`%${skill}%`);
  }

  const allRows = db.prepare(`
    SELECT id, name, phone, email, area, occupation, availability, civic_orgs, skills_json,
           first_registered_at, last_active_at
    FROM volunteer_profiles
    WHERE ${where}
  `).all(...args);

  const statsMap = sort === "points" ? computeAllVolunteerStats() : null;
  const withPoints = allRows.map((r) => ({
    row: r,
    points: statsMap ? (statsMap.get(r.id)?.points || POINTS.register) : null
  }));

  withPoints.sort((a, b) => {
    if (sort === "points") return (b.points || 0) - (a.points || 0);
    if (sort === "points_asc") return (a.points || 0) - (b.points || 0);
    if (sort === "oldest") return new Date(a.row.first_registered_at || 0) - new Date(b.row.first_registered_at || 0);
    // default: most recent first
    return new Date(b.row.first_registered_at || 0) - new Date(a.row.first_registered_at || 0) || (b.row.id - a.row.id);
  });

  const total = withPoints.length;
  const offset = (page - 1) * limit;
  const pageRows = withPoints.slice(offset, offset + limit);

  // Points are shown for every row regardless of sort mode, so reuse the
  // stats map already computed for "points" sort, or compute it once here.
  const pointsLookup = statsMap || computeAllVolunteerStats();

  return {
    total,
    page,
    limit,
    volunteers: pageRows.map(({ row: r }) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      email: r.email || "",
      area: r.area || "",
      occupation: r.occupation || "",
      availability: r.availability || "",
      civicOrgs: r.civic_orgs || "",
      skills: safeJsonArray(r.skills_json),
      points: pointsLookup.get(r.id)?.points || POINTS.register,
      registeredAt: r.first_registered_at || "",
      joinedDate: new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true })
        .format(new Date(r.first_registered_at || isoNow()))
    }))
  };
}

function updateVolunteerProfileAdmin(profileId, body, admin) {
  const existing = db.prepare("SELECT * FROM volunteer_profiles WHERE id = ?").get(profileId);
  if (!existing) throw publicError(404, "Volunteer not found.");

  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  if (!name || !phone) {
    throw publicError(400, "Name and mobile number are required.");
  }
  const normalizedPhone = normalizeVolunteerPhone(phone);
  if (normalizedPhone.length !== 10) {
    throw publicError(400, "Mobile number must be a valid 10-digit number.");
  }
  const email = String(body.email || "").trim();
  const area = String(body.area || "").trim();
  const occupation = String(body.occupation || "").trim();
  const availability = String(body.availability || "").trim();
  const civicOrgs = String(body.civicOrgs || "").trim();

  db.prepare(`
    UPDATE volunteer_profiles
    SET name = ?, normalized_name = ?, phone = ?, normalized_phone = ?, email = ?, area = ?, occupation = ?, availability = ?, civic_orgs = ?
    WHERE id = ?
  `).run(name, normalizeVolunteerName(name), phone, normalizedPhone, email, area, occupation, availability, civicOrgs, profileId);

  writeAuditLog("update_volunteer", "volunteer_profile", profileId, `Volunteer #${profileId} edited by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

function deleteVolunteerProfileAdmin(profileId, admin) {
  const existing = db.prepare("SELECT id, name FROM volunteer_profiles WHERE id = ?").get(profileId);
  if (!existing) throw publicError(404, "Volunteer not found.");
  // ON DELETE CASCADE (foreign_keys = ON) also removes this volunteer's
  // participations, so their points/leaderboard/mission counts update
  // automatically once the profile itself is gone.
  db.prepare("DELETE FROM volunteer_profiles WHERE id = ?").run(profileId);
  writeAuditLog("delete_volunteer", "volunteer_profile", profileId, `Volunteer "${existing.name}" (#${profileId}) deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

// ── Bulk approve/reject community missions ────────────────────────────────────

function bulkReviewMissions(body, admin) {
  const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
  const action = String(body.action || "").trim();
  const nodalDepartment = String(body.nodalDepartment || "").trim();
  if (!ids.length) throw publicError(400, "No mission IDs provided.");
  if (!["approve", "reject"].includes(action)) throw publicError(400, "Action must be 'approve' or 'reject'.");
  if (action === "approve" && !nodalDepartment) throw publicError(400, "Select a nodal department for bulk approval.");
  ids.forEach((id) => assertMissionScope(admin, id));

  const approvalStatus = action === "approve" ? "approved" : "rejected";
  const missionStatus = action === "approve" ? "open" : "upcoming";

  db.exec("BEGIN");
  try {
    const stmt = db.prepare(
      "UPDATE missions SET approval_status = ?, nodal_department = ?, status = ? WHERE id = ?"
    );
    ids.forEach((id) => {
      stmt.run(approvalStatus, action === "approve" ? nodalDepartment : "", missionStatus, id);
      writeAuditLog(`bulk_${action}_mission`, "mission", id, `Bulk ${action} by ${admin ? admin.name : "admin"}`);
    });
    if (action === "approve" && nodalDepartment) appendDepartmentCatalog(nodalDepartment);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }

  return { ok: true, processed: ids.length };
}

// ── Mission analytics ─────────────────────────────────────────────────────────

function buildAnalytics() {
  const isDemoInt = 0;

  const totalVolunteers = db.prepare("SELECT COUNT(*) AS n FROM volunteer_profiles").get().n;
  const totalMissions = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE archived_at IS NULL AND is_demo = ?").get(isDemoInt).n;
  const completedMissions = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE status = 'completed' AND archived_at IS NULL AND is_demo = ?").get(isDemoInt).n;
  const pendingRequests = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE source_type = 'community' AND approval_status = 'pending' AND archived_at IS NULL AND is_demo = ?").get(isDemoInt).n;
  const totalParticipations = db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations").get().n;

  const byCategory = db.prepare(`
    SELECT category, COUNT(*) AS missions, SUM(volunteers) AS participants
    FROM missions
    WHERE archived_at IS NULL AND is_demo = ?
    GROUP BY category
    ORDER BY participants DESC
  `).all(isDemoInt);

  const top5Missions = db.prepare(`
    SELECT m.id, m.title, m.category, m.volunteers, m.total, m.status, m.date
    FROM missions m
    WHERE m.archived_at IS NULL AND m.is_demo = ?
    ORDER BY m.volunteers DESC
    LIMIT 5
  `).all(isDemoInt);

  const volunteersByWard = db.prepare(`
    SELECT area, COUNT(*) AS count
    FROM volunteer_profiles
    WHERE area != ''
    GROUP BY area
    ORDER BY count DESC
    LIMIT 10
  `).all();

  const monthlyRegistrations = db.prepare(`
    SELECT strftime('%Y-%m', first_registered_at) AS month, COUNT(*) AS count
    FROM volunteer_profiles
    GROUP BY month
    ORDER BY month DESC
    LIMIT 12
  `).all();

  const avgRating = db.prepare("SELECT AVG(rating) AS avg FROM mission_feedback").get().avg;

  const totalOrgs = db.prepare("SELECT COUNT(*) AS n FROM organizations WHERE status='approved'").get().n;
  const totalAttended = db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations WHERE attended_at IS NOT NULL").get().n;
  const totalCerts = db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations WHERE attended_at IS NOT NULL AND checkin_method IN ('qr','walkin','bypass')").get().n;
  const openMissions = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE status='open' AND approval_status='approved' AND archived_at IS NULL").get().n;

  const dailyActivity = db.prepare(`
    SELECT date(created_at) day, COUNT(*) registrations,
           SUM(CASE WHEN attended_at IS NOT NULL THEN 1 ELSE 0 END) attended
    FROM volunteer_participations WHERE created_at >= date('now','-30 days')
    GROUP BY day ORDER BY day
  `).all();

  const topVolunteers = db.prepare(`
    SELECT vp.name, COUNT(*) attended FROM volunteer_profiles vp
    JOIN volunteer_participations p ON p.volunteer_profile_id=vp.id
    WHERE p.attended_at IS NOT NULL GROUP BY vp.id ORDER BY attended DESC LIMIT 10
  `).all();

  const topOrgs = db.prepare(`
    SELECT o.name, COUNT(m.id) missions FROM organizations o
    LEFT JOIN missions m ON m.org_id=o.id AND m.archived_at IS NULL
    WHERE o.status='approved' GROUP BY o.id ORDER BY missions DESC LIMIT 10
  `).all();

  const recentMissions = db.prepare(`
    SELECT m.title, m.status, m.date_start, m.location, m.category,
           (SELECT COUNT(*) FROM volunteer_participations WHERE mission_id=m.id) regs,
           (SELECT COUNT(*) FROM volunteer_participations WHERE mission_id=m.id AND attended_at IS NOT NULL) attended
    FROM missions m WHERE m.archived_at IS NULL ORDER BY m.created_at DESC LIMIT 20
  `).all();

  const checkinMethods = db.prepare("SELECT checkin_method, COUNT(*) n FROM volunteer_participations GROUP BY checkin_method").all();

  const highFreqFlags = db.prepare("SELECT COUNT(*) n FROM volunteer_participations WHERE ai_flag='high_frequency'").get().n;
  const rejectedCheckins = db.prepare("SELECT COUNT(*) n FROM volunteer_participations WHERE checkin_method='rejected'").get().n;
  const pendingOrgsCount = db.prepare("SELECT COUNT(*) n FROM organizations WHERE status='pending'").get().n;

  return {
    totalVolunteers,
    totalMissions,
    completedMissions,
    pendingRequests,
    totalParticipations,
    completionRate: totalMissions > 0 ? Math.round((completedMissions / totalMissions) * 100) : 0,
    avgFeedbackRating: avgRating ? Math.round(avgRating * 10) / 10 : null,
    byCategory,
    top5Missions,
    volunteersByWard,
    monthlyRegistrations,
    totalOrgs,
    totalAttended,
    totalCerts,
    openMissions,
    dailyActivity,
    topVolunteers,
    topOrgs,
    recentMissions,
    checkinMethods,
    alerts: { highFreqFlags, rejectedCheckins, pendingOrgsCount }
  };
}

// ── CSV exports ───────────────────────────────────────────────────────────────

function csvEscape(value) {
  const str = String(value == null ? "" : value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function exportMissionsCsv() {
  const rows = db.prepare(`
    SELECT m.id, m.title, m.category, m.ward, m.date, m.location, m.status,
           m.approval_status, m.volunteers, m.total, m.coordinator,
           m.nodal_department, m.host_name, m.host_phone, m.created_at
    FROM missions m
    WHERE m.is_demo = 0 AND m.archived_at IS NULL
    ORDER BY m.id DESC
  `).all();
  const header = "ID,Title,Category,Ward,Date,Location,Status,Approval,Registered,Capacity,Coordinator,Department,HostName,HostPhone,CreatedAt\n";
  const lines = rows.map((r) =>
    [r.id, r.title, r.category, r.ward, r.date, r.location, r.status, r.approval_status,
     r.volunteers, r.total, r.coordinator, r.nodal_department, r.host_name, r.host_phone, r.created_at]
      .map(csvEscape).join(",")
  );
  return header + lines.join("\n");
}

function exportStoriesCsv() {
  const rows = db.prepare(`
    SELECT id, contributor, role, title, likes, date_label, created_at
    FROM stories
    WHERE is_demo = 0
    ORDER BY id DESC
  `).all();
  const header = "ID,Contributor,Role,Title,Likes,Date,CreatedAt\n";
  const lines = rows.map((r) =>
    [r.id, r.contributor, r.role, r.title, r.likes, r.date_label, r.created_at]
      .map(csvEscape).join(",")
  );
  return header + lines.join("\n");
}

function exportSubscribersCsv() {
  const rows = db.prepare("SELECT email, date_label, created_at FROM newsletter_subscribers ORDER BY id DESC").all();
  const header = "Email,SubscribedDate,CreatedAt\n";
  const lines = rows.map((r) => [r.email, r.date_label, r.created_at].map(csvEscape).join(","));
  return header + lines.join("\n");
}

// ── Community mission tracking (citizen) ─────────────────────────────────────

function getMyMissions(phone) {
  if (!phone) return { missions: [] };
  const normalized = normalizeVolunteerPhone(phone);
  if (normalized.length < 10) return { missions: [] };

  const rows = db.prepare(`
    SELECT id, title, category, date, location, status, approval_status, created_at
    FROM missions
    WHERE host_phone LIKE ?
    ORDER BY id DESC
  `).all(`%${normalized}%`);

  return {
    missions: rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      date: r.date,
      location: r.location,
      status: r.status,
      approvalStatus: r.approval_status,
      createdAt: displayDate(r.created_at)
    }))
  };
}

// ── QR code check-in ──────────────────────────────────────────────────────────

function generateCheckInCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase(); // 6-char hex e.g. "A3F2B1"
}

function ensureCheckInCode(missionId) {
  const row = db.prepare("SELECT check_in_code FROM missions WHERE id = ?").get(missionId);
  if (!row) throw publicError(404, "Mission not found.");
  if (row.check_in_code) return row.check_in_code;
  const code = generateCheckInCode();
  db.prepare("UPDATE missions SET check_in_code = ? WHERE id = ?").run(code, missionId);
  return code;
}

function checkInVolunteer(body) {
  const code = String(body.code || "").trim().toUpperCase();
  const phone = String(body.phone || "").trim();
  if (!code || !phone) throw publicError(400, "Check-in code and volunteer phone are required.");

  const selfiePhoto = String(body.selfiePhoto || "").trim();
  if (!selfiePhoto || !selfiePhoto.startsWith("data:image/")) {
    throw publicError(400, "A selfie photo is required to verify your presence at the venue.");
  }
  if (selfiePhoto.length > 500_000) throw publicError(400, "Selfie photo is too large. Please retake.");

  const gpsLat = typeof body.gpsLat === "number" && isFinite(body.gpsLat) ? body.gpsLat : null;
  const gpsLng = typeof body.gpsLng === "number" && isFinite(body.gpsLng) ? body.gpsLng : null;
  const volunteerName = String(body.name || "").trim().slice(0, 100);

  const normalizedPhone = normalizeVolunteerPhone(phone);

  const mission = db.prepare("SELECT id, title, status, ward, date FROM missions WHERE check_in_code = ? AND archived_at IS NULL").get(code);
  if (!mission) throw publicError(404, "Invalid check-in code. Please verify with your mission coordinator.");

  // Enforce: check-in only allowed on or after the mission's start time.
  const missionStart = parseMissionStart(mission.date);
  if (missionStart && new Date() < missionStart) {
    const fmt = missionStart.toLocaleString("en-IN", { day:"numeric", month:"long", year:"numeric", hour:"2-digit", minute:"2-digit" });
    throw publicError(400, `Check-in opens at ${fmt}. Please return when the mission begins.`);
  }

  // Join across ALL profiles with this phone — avoids the wrong-profile bug when
  // the same phone has multiple profile rows (different name spellings).
  const participation = db.prepare(`
    SELECT vp.id, vp.attended_at
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    WHERE p.normalized_phone = ? AND vp.mission_id = ?
    ORDER BY vp.id DESC
    LIMIT 1
  `).get(normalizedPhone, mission.id);

  // High-frequency fraud check: if this volunteer checked into 3+ distinct
  // missions today, flag as suspicious and force pending review.
  const todayPrefix = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
  let highFrequency = false;
  {
    const profile0 = db.prepare(
      "SELECT id FROM volunteer_profiles WHERE normalized_phone = ? LIMIT 1"
    ).get(normalizedPhone);
    if (profile0) {
      const todayCount = db.prepare(`
        SELECT COUNT(DISTINCT mission_id) AS n FROM volunteer_participations
        WHERE volunteer_profile_id = ? AND created_at LIKE ? AND mission_id != ?
      `).get(profile0.id, `${todayPrefix}%`, mission.id).n;
      if (todayCount >= 3) highFrequency = true;
    }
  }

  if (!participation) {
    // Volunteer not registered for this mission.
    // If they provided their name, auto-register + mark attendance (on-the-spot check-in).
    if (!volunteerName) {
      return { ok: false, notRegistered: true, missionTitle: mission.title };
    }
    // Match by phone alone — not name+phone — so an existing volunteer who
    // types a different name spelling is recognised rather than duplicated.
    let profile = db.prepare("SELECT * FROM volunteer_profiles WHERE normalized_phone = ? ORDER BY id DESC LIMIT 1").get(normalizedPhone);
    if (!profile) {
      const profileId = upsertVolunteerProfile({ name: volunteerName, phone, area: mission.ward || "", email: "", occupation: "", availability: "", message: "", civicOrgs: "", skills: [] });
      profile = db.prepare("SELECT * FROM volunteer_profiles WHERE id = ?").get(profileId);
    }
    const dateLabel = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
    // checkin_method='qr_new' = auto-registered at venue — marks attendance as pending review.
    // Admin must approve before it counts for certificates/leaderboard.
    const initialFlag = highFrequency ? "high_frequency" : "";
    db.prepare(`INSERT INTO volunteer_participations (volunteer_profile_id, mission_id, mission_title, date_label, attended_at, selfie_photo, checkin_method, gps_lat, gps_lng, created_at, ai_flag)
      VALUES (?, ?, ?, ?, ?, ?, 'qr_new', ?, ?, ?, ?)`)
      .run(profile.id, mission.id, mission.title, dateLabel, isoNow(), selfiePhoto, gpsLat, gpsLng, isoNow(), initialFlag);
    const newRow = db.prepare("SELECT id FROM volunteer_participations WHERE volunteer_profile_id = ? AND mission_id = ? ORDER BY id DESC LIMIT 1").get(profile.id, mission.id);
    if (newRow && !highFrequency) analyzeCheckinSelfieAsync(newRow.id, selfiePhoto);
    writeAuditLog("checkin_auto_register", "volunteer_participation", profile.id,
      `On-spot QR check-in (pending review): ${volunteerName} (${normalizedPhone}) auto-registered for "${mission.title}"${highFrequency ? " [HIGH-FREQUENCY FLAG]" : ""}`, null);
    return { ok: true, pendingReview: true, isNewRegistration: true, missionTitle: mission.title };
  }

  if (participation.attended_at) return { ok: true, alreadyCheckedIn: true, missionTitle: mission.title };

  // Existing registered volunteer checking in.
  // High-frequency: force pending review + flag. Otherwise auto-confirm.
  if (highFrequency) {
    db.prepare("UPDATE volunteer_participations SET attended_at = ?, selfie_photo = ?, gps_lat = ?, gps_lng = ?, checkin_method = 'qr_new', ai_flag = 'high_frequency' WHERE id = ?")
      .run(isoNow(), selfiePhoto, gpsLat, gpsLng, participation.id);
    writeAuditLog("checkin_flagged", "volunteer_participation", participation.id,
      `Check-in flagged high-frequency for ${normalizedPhone} on mission "${mission.title}"`, null);
    return { ok: true, pendingReview: true, missionTitle: mission.title };
  }

  // Normal path: auto-confirm, run AI analysis in background for admin info.
  // Always stamp checkin_method='qr' so 'rsvp' volunteers who scan QR become cert-eligible.
  db.prepare("UPDATE volunteer_participations SET attended_at = ?, selfie_photo = ?, gps_lat = ?, gps_lng = ?, checkin_method = 'qr' WHERE id = ?")
    .run(isoNow(), selfiePhoto, gpsLat, gpsLng, participation.id);
  analyzeCheckinSelfieAsync(participation.id, selfiePhoto);
  return { ok: true, checkedIn: true, missionTitle: mission.title };
}

// ── Mission photo gallery ──────────────────────────────────────────────────────

const MAX_PHOTOS_PER_MISSION = 8;
const MAX_PHOTOS_PER_STORY = 5;
const MAX_PHOTOS_PER_ORGANIZATION = 10;
const MAX_PHOTO_DATA_LENGTH = 2_000_000; // ~1.5MB decoded, plenty for a compressed JPEG

function addMissionPhoto(missionId, body) {
  const mission = ensureRowExists("missions", missionId, "Mission not found.");
  const photoData = String(body.photoData || "");
  const caption = String(body.caption || "").trim().slice(0, 200);

  // Require volunteer authentication — phone + name must match a registered profile
  const uploaderName = String(body.uploaderName || "").trim();
  const uploaderPhone = String(body.uploaderPhone || "").trim();
  if (!uploaderName || !uploaderPhone) {
    throw publicError(401, "Please enter your registered name and mobile number to upload photos.");
  }
  const volunteerProfile = findVolunteerProfile(uploaderName, uploaderPhone);
  if (!volunteerProfile) {
    throw publicError(401, "No volunteer account found with that name and phone. Please register as a volunteer first.");
  }
  const uploadedBy = volunteerProfile.name;

  if (!photoData.startsWith("data:image/")) {
    throw publicError(400, "Photo must be a valid image.");
  }
  if (photoData.length > MAX_PHOTO_DATA_LENGTH) {
    throw publicError(413, "Photo is too large. Please use a smaller or more compressed image.");
  }

  const existingCount = db.prepare("SELECT COUNT(*) AS n FROM mission_photos WHERE mission_id = ?").get(missionId).n;
  if (existingCount >= MAX_PHOTOS_PER_MISSION) {
    throw publicError(400, `This mission already has the maximum of ${MAX_PHOTOS_PER_MISSION} photos. Remove one before adding another.`);
  }

  db.prepare(`
    INSERT INTO mission_photos (mission_id, photo_data, caption, uploaded_by, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(missionId, photoData, caption, uploadedBy, isoNow());

  return { ok: true, count: existingCount + 1 };
}

function deleteMissionPhoto(photoId, admin) {
  const photo = db.prepare("SELECT mission_id FROM mission_photos WHERE id = ?").get(photoId);
  if (!photo) throw publicError(404, "Photo not found.");
  assertMissionScope(admin, photo.mission_id);
  db.prepare("DELETE FROM mission_photos WHERE id = ?").run(photoId);
  writeAuditLog("delete_mission_photo", "mission", photo.mission_id, `Photo #${photoId} deleted by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

// ── Citizen-requested mission completion ────────────────────────────────────────

function requestMissionCompletion(missionId, body) {
  ensureRowExists("missions", missionId, "Mission not found.");
  const row = db.prepare("SELECT status, archived_at FROM missions WHERE id = ?").get(missionId);
  if (row.archived_at) throw publicError(400, "This mission has been archived.");
  if (row.status === "completed") throw publicError(400, "This mission is already marked completed.");

  const requestedBy = String(body.requestedBy || "").trim().slice(0, 100);
  const requestedPhone = String(body.requestedPhone || "").trim().slice(0, 20);
  const note = String(body.note || "").trim().slice(0, 300);
  const activitySummary = String(body.activitySummary || "").trim().slice(0, 500);
  const closurePhotos = Array.isArray(body.closurePhotos) ? body.closurePhotos : [];

  if (!requestedBy) throw publicError(400, "Your name is required to request completion.");
  if (!requestedPhone) throw publicError(400, "Your mobile number is required to request completion.");
  if (!activitySummary) throw publicError(400, "Please describe what happened during the mission (activity summary required).");
  if (closurePhotos.length < 3) {
    throw publicError(400, `Please upload at least 3 closure verification photos (showing activity, volunteers present, and event evidence). You have uploaded ${closurePhotos.length} so far.`);
  }

  const validatedPhotos = closurePhotos.slice(0, 10).map((p) => ({
    data: String(p.data || "").slice(0, 2000000),
    caption: String(p.caption || "").trim().slice(0, 200)
  })).filter((p) => p.data);

  if (validatedPhotos.length < 3) {
    throw publicError(400, "At least 3 valid closure photos are required.");
  }

  db.prepare(`
    UPDATE missions
    SET completion_requested = 1,
        completion_requested_by = ?,
        completion_requested_phone = ?,
        completion_requested_note = ?,
        completion_activity_summary = ?,
        completion_closure_photos = ?,
        completion_returned_comment = '',
        completion_returned_at = '',
        completion_returned_by = ''
    WHERE id = ?
  `).run(requestedBy, requestedPhone, note, activitySummary, JSON.stringify(validatedPhotos), missionId);
  return { ok: true };
}

function createNotification(recipientPhone, type, title, message, missionId) {
  try {
    db.prepare(`INSERT INTO notifications (recipient_type, recipient_phone, type, title, message, mission_id)
      VALUES ('volunteer', ?, ?, ?, ?, ?)`).run(recipientPhone, type, title, message, missionId || null);
  } catch(e) {}
}

function returnCompletionRequest(missionId, body, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  const row = db.prepare("SELECT completion_requested, title, completion_requested_phone FROM missions WHERE id = ?").get(missionId);
  if (!row.completion_requested) throw publicError(400, "No pending completion request to return.");
  const comment = String(body.comment || "").trim().slice(0, 500);
  if (!comment) throw publicError(400, "Please enter a message explaining what needs to be fixed or added.");
  const adminName = admin ? admin.name : "Admin";
  db.prepare(`
    UPDATE missions SET completion_returned_comment = ?, completion_returned_at = ?, completion_returned_by = ?
    WHERE id = ?
  `).run(comment, isoNow(), adminName, missionId);
  writeAuditLog("return_completion_request", "mission", missionId,
    `Returned by ${adminName}: ${comment}`);
  if (row.completion_requested_phone) {
    createNotification(
      row.completion_requested_phone,
      "completion_returned",
      `Action needed: "${row.title}"`,
      `Your completion request was sent back: "${comment}" — Please resubmit with the requested updates.`,
      missionId
    );
  }
  return { ok: true };
}

function dismissCompletionRequest(missionId, admin) {
  ensureRowExists("missions", missionId, "Mission not found.");
  assertMissionScope(admin, missionId);
  db.prepare(`UPDATE missions SET completion_requested = 0, completion_requested_by = '',
    completion_requested_phone = '', completion_requested_note = '',
    completion_activity_summary = '', completion_closure_photos = '[]',
    completion_returned_comment = '', completion_returned_at = '', completion_returned_by = ''
    WHERE id = ?`).run(missionId);
  writeAuditLog("dismiss_completion_request", "mission", missionId, `Completion request dismissed by ${admin ? admin.name : "admin"}`);
  return { ok: true };
}

// ── Completion detail (admin + org/volunteer views) ───────────────────────────

function getMissionCompletionDetail(missionId) {
  ensureRowExists("missions", missionId, "Mission not found.");
  const mission = db.prepare(`SELECT id, title, completion_requested_note,
    completion_activity_summary, completion_closure_photos,
    completion_requested_by, completion_requested_phone, completion_returned_comment
    FROM missions WHERE id = ?`).get(missionId);

  const qrVolunteers = db.prepare(`
    SELECT p.name, vp.attended_at, vp.checkin_method, vp.selfie_photo, vp.ai_flag
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    WHERE vp.mission_id = ? AND vp.checkin_method IN ('qr', 'qr_new', 'rsvp')
    ORDER BY vp.attended_at ASC
  `).all(missionId);

  const walkinVolunteers = db.prepare(`
    SELECT p.name, vp.attended_at
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    WHERE vp.mission_id = ? AND vp.checkin_method = 'walkin'
    ORDER BY vp.attended_at ASC
  `).all(missionId);

  const bypassVolunteers = db.prepare(`
    SELECT p.name, vp.attended_at, p.phone
    FROM volunteer_participations vp
    JOIN volunteer_profiles p ON p.id = vp.volunteer_profile_id
    WHERE vp.mission_id = ? AND vp.checkin_method = 'bypass'
    ORDER BY p.name ASC
  `).all(missionId);

  const totalRsvp = db.prepare(`
    SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ?
  `).get(missionId).n;

  const qrVerifiedCount = qrVolunteers.filter(v => v.attended_at).length;
  const certEligible = qrVerifiedCount + walkinVolunteers.length + bypassVolunteers.length;
  return {
    missionId,
    missionTitle: mission.title,
    selfReportedNote: mission.completion_activity_summary || "",
    selfReportedBy: mission.completion_requested_by || "",
    selfReportedPhone: mission.completion_requested_phone || "",
    closurePhotos: safeJsonArray(mission.completion_closure_photos),
    returnedComment: mission.completion_returned_comment || "",
    qrVerifiedCount,
    qrVolunteers: qrVolunteers.map(v => ({ name: v.name, attendedAt: v.attended_at, pending: v.checkin_method === "qr_new", selfiePhoto: v.selfie_photo || "", aiFlag: v.ai_flag || "" })),
    walkinCount: walkinVolunteers.length,
    walkinVolunteers: walkinVolunteers.map(v => ({ name: v.name, attendedAt: v.attended_at })),
    bypassCount: bypassVolunteers.length,
    bypassVolunteers: bypassVolunteers.map(v => ({ name: v.name, phone: v.phone })),
    totalRsvp,
    certEligibleCount: certEligible,
  };
}

function bypassAddParticipants(missionId, body) {
  ensureRowExists("missions", missionId, "Mission not found.");
  const participants = Array.isArray(body.participants) ? body.participants : [];
  if (!participants.length) throw publicError(400, "No participants provided.");

  let added = 0, skipped = 0;
  const addedNames = [];

  for (const p of participants) {
    const name = String(p.name || "").trim().slice(0, 100);
    const phone = String(p.phone || "").trim();
    if (!name || !phone) { skipped++; continue; }

    const normalizedPhone = normalizeVolunteerPhone(phone);
    if (!normalizedPhone) { skipped++; continue; }

    // Find or create volunteer profile
    let profile = db.prepare("SELECT * FROM volunteer_profiles WHERE normalized_phone = ? ORDER BY id DESC LIMIT 1").get(normalizedPhone);
    if (!profile) {
      const mission = db.prepare("SELECT ward FROM missions WHERE id = ?").get(missionId);
      const profileId = upsertVolunteerProfile({ name, phone, area: mission?.ward || "", email: "", occupation: "", availability: "", message: "", civicOrgs: "", skills: [] });
      profile = db.prepare("SELECT * FROM volunteer_profiles WHERE id = ?").get(profileId);
    }

    // Check if any participation exists for this profile + mission
    const existing = db.prepare(
      "SELECT id, checkin_method, attended_at FROM volunteer_participations WHERE volunteer_profile_id = ? AND mission_id = ? ORDER BY id DESC LIMIT 1"
    ).get(profile.id, missionId);

    if (existing) {
      if (existing.attended_at) { skipped++; continue; } // already attended
      // Upgrade rsvp → bypass
      db.prepare("UPDATE volunteer_participations SET attended_at = ?, checkin_method = 'bypass' WHERE id = ?")
        .run(isoNow(), existing.id);
    } else {
      const missionRow = db.prepare("SELECT title, date, ward FROM missions WHERE id = ?").get(missionId);
      const dateLabel = missionRow?.date?.split(",")[0] || new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
      db.prepare(`INSERT INTO volunteer_participations (volunteer_profile_id, mission_id, mission_title, date_label, attended_at, checkin_method, created_at)
        VALUES (?, ?, ?, ?, ?, 'bypass', ?)`)
        .run(profile.id, missionId, missionRow?.title || "", dateLabel, isoNow(), isoNow());
    }
    added++;
    addedNames.push(name);
  }

  writeAuditLog("bypass_add", "mission", missionId,
    `Admin bulk-added ${added} offline participant(s) via bypass: ${addedNames.join(", ")}`, null);
  return { ok: true, added, skipped, addedNames };
}

function getMissionCertBundle(missionId) {
  const mission = db.prepare("SELECT id, title FROM missions WHERE id = ?").get(missionId);
  if (!mission) throw publicError(404, "Mission not found.");

  const eligibleIds = db.prepare(`
    SELECT DISTINCT volunteer_profile_id
    FROM volunteer_participations
    WHERE mission_id = ? AND attended_at IS NOT NULL
      AND checkin_method IN ('qr', 'walkin', 'bypass')
  `).all(missionId).map(r => r.volunteer_profile_id);

  if (!eligibleIds.length) return { missionTitle: mission.title, volunteers: [] };

  const statsMap = computeAllVolunteerStats();

  const volunteers = eligibleIds.map(profileId => {
    const p = db.prepare("SELECT id, name FROM volunteer_profiles WHERE id = ?").get(profileId);
    if (!p) return null;
    const stats = statsMap.get(p.id) || { points: POINTS.register, missionCount: 0, attended: [] };
    const rank = getCivicRank(stats.points);
    return {
      id: p.id,
      name: p.name,
      missions: stats.missionCount,
      points: stats.points,
      attended: stats.attended || [],
      civicRankEn: rank.en,
      civicRankHi: rank.hi,
    };
  }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));

  return { missionTitle: mission.title, volunteers };
}

function getMissionAttendanceSummary(missionId) {
  ensureRowExists("missions", missionId, "Mission not found.");
  const qrCount = db.prepare(`SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ? AND checkin_method IN ('qr','qr_new')`).get(missionId).n;
  const walkinCount = db.prepare(`SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ? AND checkin_method = 'walkin'`).get(missionId).n;
  const totalRsvp = db.prepare(`SELECT COUNT(*) AS n FROM volunteer_participations WHERE mission_id = ?`).get(missionId).n;
  return { qrVerifiedCount: qrCount, walkinCount, totalRsvp };
}

// ── Post-mission feedback ─────────────────────────────────────────────────────

function submitFeedback(body) {
  const missionId = Number(body.missionId || 0);
  const phone = String(body.phone || "").trim();
  const rating = Number(body.rating || 0);
  const comment = stripHtml(body.comment || "").slice(0, 500);

  if (!missionId) throw publicError(400, "Mission ID is required.");
  if (!phone) throw publicError(400, "Phone number is required.");
  if (rating < 1 || rating > 5) throw publicError(400, "Rating must be between 1 and 5.");

  const normalizedPhone = normalizeVolunteerPhone(phone);
  const profile = db.prepare("SELECT id FROM volunteer_profiles WHERE normalized_phone = ? LIMIT 1").get(normalizedPhone);
  if (!profile) throw publicError(404, "Volunteer not found. Please register to leave feedback.");

  const participation = db.prepare(`
    SELECT id FROM volunteer_participations
    WHERE volunteer_profile_id = ? AND mission_id = ?
    LIMIT 1
  `).get(profile.id, missionId);
  if (!participation) throw publicError(403, "You must be registered for this mission to leave feedback.");

  try {
    db.prepare(`
      INSERT INTO mission_feedback (mission_id, volunteer_phone, rating, comment, date_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(missionId, normalizedPhone, rating, comment, displayDate(), isoNow());
  } catch (e) {
    if (e.message && e.message.includes("UNIQUE")) {
      db.prepare("UPDATE mission_feedback SET rating = ?, comment = ? WHERE mission_id = ? AND volunteer_phone = ?")
        .run(rating, comment, missionId, normalizedPhone);
    } else throw e;
  }

  return { ok: true };
}

function getMissionFeedback(missionId) {
  return db.prepare(`
    SELECT rating, comment, date_label
    FROM mission_feedback
    WHERE mission_id = ?
    ORDER BY created_at DESC
    LIMIT 50
  `).all(missionId).map((r) => ({
    rating: r.rating,
    comment: r.comment,
    date: r.date_label
  }));
}

// ── Org self-serve password reset ─────────────────────────────────────────────

function requestOrgPasswordReset(body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (!email) throw publicError(400, "Please enter your registered email address.");
  const org = db.prepare("SELECT id, name, username, contact_email FROM organizations WHERE LOWER(contact_email) = ?").get(email);
  if (!org) throw publicError(404, "No organization account found with that email address.");

  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let token = "";
  for (let i = 0; i < 8; i++) token += chars[Math.floor(Math.random() * chars.length)];

  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  db.prepare("UPDATE organizations SET reset_token=?, reset_token_at=? WHERE id=?").run(token, expiresAt, org.id);

  const emailSent = sendEmail(org.contact_email,
    `JanPrayas Password Reset — ${org.name}`,
    `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:10px">
      <h2 style="color:#1B3A6B;margin-top:0">Password Reset</h2>
      <p>Hello <strong>${org.name}</strong>,</p>
      <p>Your password reset code is:</p>
      <div style="background:#fff;border:2px solid #1B3A6B;border-radius:8px;padding:18px 24px;text-align:center;margin:20px 0">
        <span style="font-size:28px;font-weight:800;letter-spacing:4px;color:#1B3A6B">${token}</span>
      </div>
      <p style="color:#555;font-size:13px">Enter this code on the portal's reset form within 1 hour. Your username is <strong>${org.username}</strong>.</p>
      <p style="color:#999;font-size:12px">If you did not request this, ignore this email.</p>
    </div>`
  ).catch(() => {});

  return { ok: true, emailSent: !!(GMAIL_USER) };
}

function confirmOrgPasswordReset(body) {
  const username = String(body.username || "").trim().toLowerCase();
  const token = String(body.token || "").trim().toUpperCase();
  const newPassword = String(body.newPassword || "");
  if (!username || !token || !newPassword) throw publicError(400, "Username, reset code, and new password are required.");
  if (newPassword.length < 8) throw publicError(400, "New password must be at least 8 characters.");

  const org = db.prepare("SELECT * FROM organizations WHERE username = ?").get(username);
  if (!org) throw publicError(404, "Organization not found.");
  if (!org.reset_token || org.reset_token !== token) throw publicError(401, "Invalid reset code.");
  if (!org.reset_token_at || new Date(org.reset_token_at) < new Date()) throw publicError(401, "Reset code has expired. Please request a new one.");

  const { hash, salt } = hashPassword(newPassword);
  db.prepare("UPDATE organizations SET password_hash=?, password_salt=?, reset_token='', reset_token_at='', updated_at=? WHERE id=?")
    .run(hash, salt, isoNow(), org.id);

  return { ok: true };
}

// ── Volunteer self-service actions ────────────────────────────────────────────

function cancelVolunteerRsvp(body) {
  const name = String(body.name || "").trim();
  const phone = String(body.phone || "").trim();
  const missionId = Number(body.missionId || 0);
  if (!name || !phone || !missionId) throw publicError(400, "Name, phone, and mission ID are required.");

  const profile = findVolunteerProfile(name, phone);
  if (!profile) throw publicError(404, "No volunteer account found with that name and phone.");

  const participation = db.prepare(`
    SELECT id, attended_at FROM volunteer_participations
    WHERE volunteer_profile_id = ? AND mission_id = ? LIMIT 1
  `).get(profile.id, missionId);
  if (!participation) throw publicError(404, "You are not registered for this mission.");
  if (participation.attended_at) throw publicError(400, "You have already checked in to this mission — RSVP cannot be cancelled after check-in.");

  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM volunteer_participations WHERE id = ?").run(participation.id);
    const mission = db.prepare("SELECT volunteers, total, status FROM missions WHERE id = ?").get(missionId);
    if (mission) {
      const newCount = Math.max(0, mission.volunteers - 1);
      const newStatus = mission.status === "full" ? "open" : mission.status;
      db.prepare("UPDATE missions SET volunteers = ?, status = ? WHERE id = ?").run(newCount, newStatus, missionId);
    }
    db.exec("COMMIT");
  } catch(e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { ok: true };
}

function updateVolunteerPhone(body) {
  const name = String(body.name || "").trim();
  const oldPhone = String(body.oldPhone || "").trim();
  const newPhone = String(body.newPhone || "").trim();
  if (!name || !oldPhone || !newPhone) throw publicError(400, "Name, current phone, and new phone are required.");

  const profile = findVolunteerProfile(name, oldPhone);
  if (!profile) throw publicError(404, "No account found with that name and phone. Please check the details.");

  const normalizedNew = normalizeVolunteerPhone(newPhone);
  if (normalizedNew.length !== 10) throw publicError(400, "New phone must be a valid 10-digit mobile number.");

  const conflict = db.prepare("SELECT id FROM volunteer_profiles WHERE normalized_phone = ? AND id != ? LIMIT 1").get(normalizedNew, profile.id);
  if (conflict) throw publicError(409, "Another account is already registered with that phone number.");

  db.prepare("UPDATE volunteer_profiles SET phone = ?, normalized_phone = ?, updated_at = ? WHERE id = ?")
    .run(newPhone, normalizedNew, isoNow(), profile.id);
  return { ok: true };
}

// ── Admin Today Summary ───────────────────────────────────────────────────────

function getTodaySummary() {
  const pendingCheckins = db.prepare("SELECT COUNT(*) AS n FROM volunteer_participations WHERE checkin_method='qr_new'").get().n;
  const pendingCommunityMissions = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE source_type='community' AND approval_status='pending' AND archived_at IS NULL").get().n;
  const pendingOrgs = db.prepare("SELECT COUNT(*) AS n FROM organizations WHERE status='pending'").get().n;
  const aiQueueItems = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE ai_flag IN ('flagged','rejected') AND archived_at IS NULL").get().n +
    db.prepare("SELECT COUNT(*) AS n FROM story_comments WHERE ai_hidden=1").get().n +
    db.prepare("SELECT COUNT(*) AS n FROM mission_discussions WHERE ai_hidden=1").get().n;
  const newFeedback = db.prepare("SELECT COUNT(*) AS n FROM public_feedback WHERE status='new'").get().n;
  const completionRequests = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE completion_requested=1 AND status!='completed' AND archived_at IS NULL").get().n;
  let pendingStories = 0;
  try { pendingStories = db.prepare("SELECT COUNT(*) AS n FROM stories WHERE status='pending'").get().n; } catch(e) {}
  const completionMissions = db.prepare(
    "SELECT id, title, completion_requested_by, completion_requested_note FROM missions WHERE completion_requested=1 AND status!='completed' AND archived_at IS NULL ORDER BY id DESC LIMIT 5"
  ).all();

  const recentActivity = db.prepare(`
    SELECT vp.volunteer_profile_id, vp.checkin_method, vp.created_at, m.title AS mission_title, m.ward
    FROM volunteer_participations vp
    JOIN missions m ON m.id = vp.mission_id
    ORDER BY vp.created_at DESC LIMIT 8
  `).all();

  return {
    pendingCheckins,
    pendingCommunityMissions,
    pendingOrgs,
    aiQueueItems,
    newFeedback,
    completionRequests,
    pendingStories,
    completionMissions,
    totalActionItems: pendingCheckins + pendingCommunityMissions + pendingOrgs + newFeedback + completionRequests + pendingStories,
    recentActivity
  };
}
