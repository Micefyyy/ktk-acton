// KTK site Worker.
//
// - Serves the single-page site and its images.
// - Stores course signups in D1 (binding DB) so the teacher dashboard and the
//   home-page chart read the same rows the signup form wrote.
// - Allows the repo copy on ktkacton.com (and local development) to call those
//   endpoints cross-origin, so signups keep working on the custom domain.
// - Forwards everything else under /api/* to the Render class server, because
//   that server only allows browser calls from ktkacton.com.
const API_ORIGIN = "https://ktk-zoom-server.onrender.com";

// The custom domain may call this API from its own origin.
const CORS_ORIGINS = ["https://ktkacton.com", "https://www.ktkacton.com"];

// Paths that render the site document; anything else is a real 404.
const PAGES = new Set(["home", "courses", "about", "history", "staff", "join", "joinclass", "signup"]);

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: JSON_HEADERS
  });
}

// The custom domain and localhost may call this API from their own origin;
// every other origin gets no CORS headers and the browser blocks the read.
function allowedOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  if (CORS_ORIGINS.indexOf(origin) !== -1) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

function corsHeaders(origin) {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, accept",
    "access-control-max-age": "86400",
    vary: "Origin"
  };
}

function withCors(request, response) {
  const origin = allowedOrigin(request);
  if (!origin) return response || new Response(null, { status: 204 });

  const headers = new Headers(response ? response.headers : undefined);
  for (const [name, value] of Object.entries(corsHeaders(origin))) {
    headers.set(name, value);
  }
  return new Response(response ? response.body : null, {
    status: response ? response.status : 204,
    statusText: response ? response.statusText : undefined,
    headers: headers
  });
}

function clean(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);
}

// Lazily create the table the first time this isolate needs it.
let schemaReady = null;
function ensureSchema(db) {
  if (!schemaReady) {
    schemaReady = (async function () {
      await db.prepare(
        "CREATE TABLE IF NOT EXISTS signups (" +
          "id INTEGER PRIMARY KEY AUTOINCREMENT," +
          "created_at TEXT NOT NULL," +
          "parent_name TEXT NOT NULL," +
          "email TEXT NOT NULL," +
          "child_name TEXT NOT NULL," +
          "grade TEXT NOT NULL," +
          "course TEXT NOT NULL," +
          "notes TEXT NOT NULL DEFAULT ''" +
        ")"
      ).run();
      await db.prepare(
        "CREATE TABLE IF NOT EXISTS teacher_sessions (" +
          "token_hash TEXT PRIMARY KEY," +
          "teacher_code TEXT NOT NULL," +
          "email TEXT NOT NULL," +
          "courses TEXT NOT NULL," +
          "expires_at TEXT NOT NULL" +
        ")"
      ).run();
    })().catch(function (err) {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

// Teacher sessions: the password is sent once, at login, and the dashboard
// uses a random token for one hour instead of resending credentials.
const SESSION_TTL_MS = 60 * 60 * 1000;

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), function (byte) {
    return byte.toString(16).padStart(2, "0");
  }).join("");
}

function newSessionToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, function (byte) {
    return byte.toString(16).padStart(2, "0");
  }).join("");
}

// Best-effort flood guard: 8 signups per IP per 10 minutes.
const signupHits = new Map();
function signupRateLimited(ip) {
  const windowMs = 10 * 60 * 1000;
  const now = Date.now();
  const recent = (signupHits.get(ip) || []).filter(function (t) {
    return now - t < windowMs;
  });
  recent.push(now);
  signupHits.set(ip, recent);
  return recent.length > 8;
}

async function proxy(request, url) {
  const target = new URL(url.pathname + url.search, API_ORIGIN);
  const headers = new Headers();
  headers.set("content-type", request.headers.get("content-type") || "application/json");
  headers.set("accept", "application/json");

  const init = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }

  const upstream = await fetch(target, init);
  const out = new Headers();
  out.set("content-type", upstream.headers.get("content-type") || "application/json");
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

// A teacher's code + password are checked by the class server, which owns the
// credentials. Only students in that teacher's courses are returned.
async function teacherSession(request, body) {
  const code = clean(body && body.code, 40).toUpperCase();
  const password = String((body && body.password) || "");
  if (!code || !password) return null;

  const headers = { "content-type": "application/json", accept: "application/json" };
  // Keep the class server's per-teacher-IP login limit meaningful now that
  // every login arrives from this Worker rather than the visitor's browser.
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) headers["x-forwarded-for"] = clientIp;

  const res = await fetch(new URL("/api/login", API_ORIGIN), {
    method: "POST",
    headers: headers,
    body: JSON.stringify({ code: code, password: password })
  });
  const data = await res.json().catch(function () {
    return null;
  });
  if (!res.ok || !data || !data.success) return null;
  return data;
}

async function handleSignup(request, env) {
  if (!env.DB) return json({ success: false, error: "Signups are not configured yet." }, 503);

  const body = await request.json().catch(function () {
    return null;
  });
  if (!body) return json({ success: false, error: "Invalid signup data." }, 400);

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (signupRateLimited(ip)) {
    return json({ success: false, error: "Too many signups from this connection. Please try again later." }, 429);
  }

  const row = {
    parent_name: clean(body.parent_name, 120),
    email: clean(body.email, 254),
    child_name: clean(body.child_name, 120),
    grade: clean(body.grade, 6),
    course: clean(body.course, 120),
    notes: clean(body.notes, 1000)
  };

  if (!row.parent_name || !row.email || !row.child_name || !row.grade || !row.course) {
    return json({ success: false, error: "Please fill in all required fields." }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) {
    return json({ success: false, error: "Please enter a valid email address." }, 400);
  }

  await ensureSchema(env.DB);
  const result = await env.DB.prepare(
    "INSERT INTO signups (created_at, parent_name, email, child_name, grade, course, notes) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(new Date().toISOString(), row.parent_name, row.email, row.child_name, row.grade, row.course, row.notes)
    .run();

  return json({ success: true, id: (result.meta && result.meta.last_row_id) || null }, 201);
}

async function handleStats(env) {
  if (!env.DB) return json({ success: false, error: "Signups are not configured yet." }, 503);
  await ensureSchema(env.DB);

  const totals = await env.DB.prepare(
    "SELECT COUNT(*) AS students, COUNT(DISTINCT course) AS courses, COUNT(DISTINCT grade) AS grades FROM signups"
  ).first();

  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const month = await env.DB.prepare("SELECT COUNT(*) AS n FROM signups WHERE created_at >= ?")
    .bind(monthStart)
    .first();

  return json({
    students: (totals && totals.students) || 0,
    courses: (totals && totals.courses) || 0,
    grades: (totals && totals.grades) || 0,
    thisMonth: (month && month.n) || 0
  });
}

async function handleTeacherLogin(request, env) {
  if (!env.DB) return json({ success: false, error: "Signups are not configured yet." }, 503);

  const body = await request.json().catch(function () {
    return null;
  });
  const session = await teacherSession(request, body);
  if (!session) return json({ success: false, error: "Invalid code or password. Please try again." }, 401);

  await ensureSchema(env.DB);
  const token = newSessionToken();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const code = String(session.code || (body && body.code) || "").toUpperCase();
  const courses = Array.isArray(session.courses) ? session.courses : [];

  await env.DB.prepare("DELETE FROM teacher_sessions WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO teacher_sessions (token_hash, teacher_code, email, courses, expires_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(await sha256Hex(token), code, String(session.email || ""), JSON.stringify(courses), expiresAt)
    .run();

  return json({
    success: true,
    token: token,
    code: code,
    email: session.email || "",
    courses: courses,
    expiresAt: expiresAt
  });
}

async function handleStudents(request, env) {
  if (!env.DB) return json({ success: false, error: "Signups are not configured yet." }, 503);

  const body = await request.json().catch(function () {
    return null;
  });
  const token = String((body && body.token) || "");
  if (!token) return json({ success: false, error: "Please sign in again." }, 401);

  await ensureSchema(env.DB);
  const session = await env.DB.prepare(
    "SELECT courses FROM teacher_sessions WHERE token_hash = ? AND expires_at > ?"
  )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first();
  if (!session) return json({ success: false, error: "Your session expired. Please sign in again." }, 401);

  let courses = [];
  try {
    courses = JSON.parse(session.courses || "[]");
  } catch (err) {
    courses = [];
  }

  const result = await env.DB.prepare(
    "SELECT child_name, grade, email, course FROM signups ORDER BY created_at DESC LIMIT 500"
  ).all();

  let rows = result.results || [];
  rows = courses.length
    ? rows.filter(function (row) {
        return courses.indexOf(row.course) !== -1;
      })
    : [];

  return json({ success: true, students: rows });
}

async function notFound(env, request) {
  // Assets rewrites /404.html to /404, so fetch the pretty path directly.
  const page = await env.ASSETS.fetch(new Request(new URL("/404", request.url), request));
  const body = page.status === 200 ? page.body : "Page not found.";
  return new Response(body, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (request.method === "OPTIONS") return withCors(request, null);

      try {
        if (url.pathname === "/api/signups") {
          if (request.method !== "POST") return withCors(request, json({ success: false, error: "Method not allowed." }, 405));
          return withCors(request, await handleSignup(request, env));
        }
        if (url.pathname === "/api/stats") {
          if (request.method !== "GET" && request.method !== "HEAD") {
            return withCors(request, json({ success: false, error: "Method not allowed." }, 405));
          }
          return withCors(request, await handleStats(env));
        }
        if (url.pathname === "/api/teacher/login") {
          if (request.method !== "POST") return withCors(request, json({ success: false, error: "Method not allowed." }, 405));
          return withCors(request, await handleTeacherLogin(request, env));
        }
        if (url.pathname === "/api/students") {
          if (request.method !== "POST") return withCors(request, json({ success: false, error: "Method not allowed." }, 405));
          return withCors(request, await handleStudents(request, env));
        }
      } catch (err) {
        return withCors(
          request,
          json({ success: false, error: "The signup database is unavailable right now. Please try again in a moment." }, 500)
        );
      }

      try {
        return await proxy(request, url);
      } catch (err) {
        return withCors(
          request,
          json({ success: false, error: "The class server is not responding right now. Please try again in a moment." }, 502)
        );
      }
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "Not found" }, 404);
    }

    const res = await env.ASSETS.fetch(request);
    if (res.status !== 404) return res;
    if (url.pathname.includes(".")) return res;

    // single-page app: /staff, /courses … serve the same document
    const segment = url.pathname.replace(/\/+$/, "").split("/").pop();
    if (PAGES.has(segment)) {
      return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
    }
    return notFound(env, request);
  }
};
