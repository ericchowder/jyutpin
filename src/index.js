// Jyutpin — Worker API + per-user storage (Durable Object with SQLite).
// Static files in /public are served by Cloudflare before this code runs;
// only /api/* requests reach the fetch handler below.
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
    for (const key of ["days", "newDays"]) {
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });

    // Cloudflare Access adds this header after you sign in. Without it the
    // app refuses to read or save anything, so turn Access on for this Worker.
    const email = request.headers.get("cf-access-authenticated-user-email");
    if (!email) return json({ error: "access_required" }, 401);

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
