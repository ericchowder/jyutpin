// Jyutpin — Worker API + per-user storage (Durable Object with SQLite).
// Static files in /public are served by Cloudflare before this code runs;
// only /api/* and /library.json reach the fetch handler below.
//
// Cloudflare Access should protect /api only, so the page itself is public:
// - signed in: /api/* syncs your words and progress
// - guest: /library.json gives a read-only copy of the owner's words (no review
//   state); guests keep their progress on their own device.
// Settings (Worker → Settings → Variables and Secrets):
// - OWNER_EMAIL (secret): whose words /library.json shares. Unset = empty list.
// - ACCESS_TEAM_DOMAIN + ACCESS_AUD (optional): verify the Access JWT instead of
//   trusting the email header, so a mistake in the Access path can't expose /api.
import { DurableObject } from "cloudflare:workers";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

// One storage object per signed-in person. Each word is its own key ("w:<id>"),
// so the list can grow into the thousands without hitting size limits.
export class Store extends DurableObject {
  async getAll() {
    const words = [...(await this.ctx.storage.list({ prefix: "w:" })).values()];
    const stats = (await this.ctx.storage.get("stats")) || { days: {}, newDays: {} };
    return { words, stats };
  }

  async putWords(list) {
    const batch = {};
    for (const w of list) {
      if (!w || typeof w.id !== "string" || !w.id || typeof w.zh !== "string") continue;
      const prev = await this.ctx.storage.get("w:" + w.id);
      if (prev && (prev.u || 0) > (w.u || 0)) continue; // keep the newer edit
      batch["w:" + w.id] = w;
      if (Object.keys(batch).length === 128) { await this.ctx.storage.put(batch); for (const k in batch) delete batch[k]; }
    }
    if (Object.keys(batch).length) await this.ctx.storage.put(batch);
    return true;
  }

  async deleteWord(id) {
    await this.ctx.storage.delete("w:" + id);
    return true;
  }

  // Review counts from different devices are merged by taking the larger
  // number for each day, so syncing never double-counts or loses a day.
  async mergeStats(s) {
    const cur = (await this.ctx.storage.get("stats")) || { days: {}, newDays: {} };
    for (const key of ["days", "newDays", "newDaysL", "prac"]) {
      cur[key] = cur[key] || {};
      for (const [d, n] of Object.entries((s && s[key]) || {})) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(n)) cur[key][d] = Math.max(cur[key][d] || 0, n);
      }
      const days = Object.keys(cur[key]).sort();
      while (days.length > 400) delete cur[key][days.shift()];
    }
    await this.ctx.storage.put("stats", cur);
    return cur;
  }
}

// ---- Cloudflare Access sign-in ----
const b64url = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
};
let certs = { at: 0, keys: [] };

async function signedInEmail(request, env) {
  // Without the JWT settings, trust the header Access adds (fine while Access covers /api).
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return request.headers.get("cf-access-authenticated-user-email");
  try {
    const token = request.headers.get("cf-access-jwt-assertion") || "";
    const [h, p, sig] = token.split(".");
    if (!sig) return null;
    const dec = (x) => JSON.parse(new TextDecoder().decode(b64url(x)));
    const header = dec(h), payload = dec(p);
    if (Date.now() - certs.at > 3600e3 || !certs.keys.some((k) => k.kid === header.kid)) {
      const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, "").replace(/\/+$/, "");
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
      certs = { at: Date.now(), keys: (await r.json()).keys || [] };
    }
    const jwk = certs.keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(h + "." + p));
    const aud = [].concat(payload.aud || []);
    if (!ok || !aud.includes(env.ACCESS_AUD) || !(payload.exp * 1000 > Date.now())) return null;
    return payload.email || null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Public, read-only copy of the owner's word list for guests.
    if (url.pathname === "/library.json") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "method_not_allowed" }, 405);
      const owner = (env.OWNER_EMAIL || "").trim().toLowerCase();
      let words = [];
      if (owner) {
        words = (await env.STORE.get(env.STORE.idFromName(owner)).getAll()).words
          .map(({ c, cl, ...w }) => w) // review state stays private
          .sort((a, b) => (a.t || 0) - (b.t || 0));
      }
      return new Response(JSON.stringify({ words }), {
        headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
      });
    }

    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });

    // Cloudflare Access adds this after you sign in. Without it the app
    // refuses to read or save anything, so keep Access on /api.
    const email = await signedInEmail(request, env);
    if (!email) return json({ error: "access_required" }, 401);

    // The "Sign in" button opens this page: Access asks you to sign in first,
    // then you land back on the app.
    if (url.pathname === "/api/login") return Response.redirect(new URL("/", url).toString(), 302);

    const store = env.STORE.get(env.STORE.idFromName(email.toLowerCase()));
    const path = url.pathname.slice(5); // after "/api/"
    const method = request.method;

    try {
      if (path === "data" && method === "GET") return json(await store.getAll());
      if (path === "words" && method === "POST") {
        const body = await request.json();
        await store.putWords(Array.isArray(body.words) ? body.words : []);
        return json({ ok: true });
      }
      const m = path.match(/^words\/([\w.~:@+-]{1,80})$/);
      if (m && method === "DELETE") { await store.deleteWord(m[1]); return json({ ok: true }); }
      if (path === "stats" && method === "POST") return json(await store.mergeStats(await request.json()));
      if (path === "me" && method === "GET") return json({ email });
      return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: "server_error", message: String(e && e.message || e) }, 500);
    }
  },
};
