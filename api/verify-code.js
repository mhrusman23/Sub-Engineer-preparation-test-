// Vercel serverless function: /api/verify-code   (upload this file to GitHub as  api/verify-code.js)
//
// Verification CODE for Upload Login changes (Website Settings > Upload Login).
// When the owner sets or changes the upload username/password, this endpoint
// emails a 6-digit code to the OWNER's own inbox (via Resend) and later checks
// the code the owner types back. The code is never stored anywhere: "send"
// returns a signed token binding the target login email + the code's hash +
// a 10-minute expiry, and "check" simply re-computes the signature.
//
//  - Caller must be the site owner: a Firebase ID token for the owner email.
//    The token is proven genuine by reading meta/aikeys with it (Firestore
//    only lets admins read that document) — the same trust pattern as ai.js.
//  - The Resend API key lives in Firestore meta/aikeys, string field
//    "mailkey" (set from Website Settings; the document is admin-only).
//    Optional string field "mailfrom" overrides the From address. Default
//    From is Resend's onboarding sender, which on the free plan can only
//    mail the Resend account's own address — exactly where codes go anyway
//    (the owner's inbox). With a verified domain, set mailfrom to use it.

const crypto = require("crypto");

const PROJECT = process.env.FIREBASE_PROJECT_ID || "engrgroup23";
const OWNER = "maherusman1947@gmail.com";
const FS = "https://firestore.googleapis.com/v1/projects/" + PROJECT + "/databases/(default)/documents/";
const CODE_TTL = 10 * 60 * 1000;
const MAX_FAILS = 5;

function fail(res, status, code, message) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify({ error: { status: code, message } }));
}
function ok(res, obj) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => {
      d += c;
      if (d.length > 20000) resolve(null);
    });
    req.on("end", () => resolve(d));
    req.on("error", () => resolve(null));
  });
}

const fails = new Map(); // token payload -> failed check count (best effort, per instance)
function hmac(key, text) {
  return crypto.createHmac("sha256", key).update(text).digest("hex");
}
function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

module.exports = async function handler(req, res) {
  try {
    if (req.method !== "POST") return fail(res, 405, "METHOD_NOT_ALLOWED", "POST only");

    const origin = req.headers.origin;
    if (origin) {
      let oh = "";
      try {
        oh = new URL(origin).host;
      } catch (e) {}
      if (oh !== req.headers.host) return fail(res, 403, "PERMISSION_DENIED", "Origin not allowed");
    }

    const ah = String(req.headers.authorization || "");
    const token = ah.startsWith("Bearer ") ? ah.slice(7).trim() : "";
    if (!token || token.length > 4000) return fail(res, 401, "UNAUTHENTICATED", "Login required");

    let claims;
    try {
      claims = JSON.parse(Buffer.from(token.split(".")[1], "base64").toString("utf8"));
    } catch (e) {
      return fail(res, 401, "UNAUTHENTICATED", "Bad token");
    }
    const now = Date.now();
    if (
      claims.aud !== PROJECT ||
      claims.iss !== "https://securetoken.google.com/" + PROJECT ||
      !claims.sub ||
      !(claims.exp * 1000 > now)
    )
      return fail(res, 401, "UNAUTHENTICATED", "Bad token");
    const callerEmail = String(claims.email || "").toLowerCase();
    if (callerEmail !== OWNER || claims.email_verified !== true)
      return fail(res, 403, "PERMISSION_DENIED", "Owner only");

    // prove the token is genuine and read the mail key (admin-only document)
    const kr = await fetch(FS + "meta/aikeys", { headers: { Authorization: "Bearer " + token } });
    if (kr.status === 401 || kr.status === 403) return fail(res, 401, "UNAUTHENTICATED", "Please log in again");
    if (!kr.ok) return fail(res, 503, "UNAVAILABLE", "Could not read settings");
    const fields = ((await kr.json().catch(() => ({}))).fields) || {};
    const mailkey = String((fields.mailkey && fields.mailkey.stringValue) || "").trim();
    const mailfrom =
      String((fields.mailfrom && fields.mailfrom.stringValue) || "").trim() ||
      "Engrgroup23 <onboarding@resend.dev>";
    if (!mailkey)
      return fail(
        res,
        400,
        "FAILED_PRECONDITION",
        "Email service key is not set yet - add the Resend key in Website Settings (Upload Login section) first."
      );

    const raw = await readBody(req);
    if (raw === null) return fail(res, 413, "INVALID_ARGUMENT", "Request too large");
    let b;
    try {
      b = JSON.parse(raw);
    } catch (e) {
      return fail(res, 400, "INVALID_ARGUMENT", "Bad JSON");
    }

    if (b.action === "send") {
      const target = String(b.target || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target))
        return fail(res, 400, "INVALID_ARGUMENT", "Bad target email");
      const code = String(crypto.randomInt(100000, 1000000));
      const exp = now + CODE_TTL;
      const payload = Buffer.from(JSON.stringify({ em: target, exp })).toString("base64url");
      const sig = hmac(mailkey, payload + "." + sha256(code));
      const er = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + mailkey },
        body: JSON.stringify({
          from: mailfrom,
          to: [callerEmail],
          subject: "Engrgroup23 - Upload Login verification code",
          text:
            "Your verification code is: " +
            code +
            "\n\nThis code is for setting or changing the Upload Login (username + password) in Engrgroup23 Website Settings for: " +
            target +
            "\nIt expires in 10 minutes.\n\nIf you did not request this, ignore this email - nothing has changed.",
          html:
            "<div style='font-family:sans-serif;max-width:480px;margin:auto;padding:24px;border:1px solid #e3e6ee;border-radius:12px'>" +
            "<h2 style='color:#14224D;margin:0 0 8px'>Engrgroup23</h2>" +
            "<p style='color:#333'>Your verification code for the Upload Login change (" +
            target +
            ") is:</p>" +
            "<div style='font-size:34px;font-weight:800;letter-spacing:8px;color:#14224D;background:#F6F1DE;border:1px dashed #C9A227;border-radius:10px;text-align:center;padding:14px'>" +
            code +
            "</div>" +
            "<p style='color:#555'>It expires in 10 minutes. If you did not request this, ignore this email - nothing has changed.</p></div>",
        }),
      });
      if (!er.ok) {
        const t = await er.text().catch(() => "");
        return fail(res, 502, "UPSTREAM", "Email could not be sent (" + er.status + "): " + t.replace(/\s+/g, " ").slice(0, 160));
      }
      fails.delete(payload);
      return ok(res, { ok: true, token: payload + "." + sig, exp });
    }

    if (b.action === "check") {
      const vt = String(b.token || "");
      const dot = vt.lastIndexOf(".");
      if (dot < 1) return fail(res, 400, "INVALID_ARGUMENT", "Bad token");
      const payload = vt.slice(0, dot);
      const sig = vt.slice(dot + 1);
      let p;
      try {
        p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      } catch (e) {
        return fail(res, 400, "INVALID_ARGUMENT", "Bad token");
      }
      if (!p || !p.em || !p.exp) return fail(res, 400, "INVALID_ARGUMENT", "Bad token");
      if (p.exp < now) return ok(res, { ok: false, why: "expired" });
      if ((fails.get(payload) || 0) >= MAX_FAILS) return ok(res, { ok: false, why: "too_many" });
      const code = String(b.code || "").trim();
      if (!/^\d{6}$/.test(code)) return ok(res, { ok: false, why: "format" });
      const expect = hmac(mailkey, payload + "." + sha256(code));
      const a = Buffer.from(expect);
      const c2 = Buffer.from(sig);
      if (a.length === c2.length && crypto.timingSafeEqual(a, c2)) {
        fails.delete(payload);
        return ok(res, { ok: true, em: p.em });
      }
      fails.set(payload, (fails.get(payload) || 0) + 1);
      return ok(res, { ok: false, why: "wrong" });
    }

    return fail(res, 400, "INVALID_ARGUMENT", "Unknown action");
  } catch (e) {
    return fail(res, 500, "INTERNAL", String((e && e.message) || e).slice(0, 160));
  }
};
