// MCPHub pilot facade for Cloudflare Workers.
// Based on the DSH gateway facade; the target is a separate Worker and KV.
const ADMIN_PATH = "/_upstream";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.UPSTREAM) {
      return new Response("KV binding UPSTREAM is not configured on this Worker", { status: 500 });
    }

    if (url.pathname === ADMIN_PATH) {
      if (request.method !== "PUT") return new Response("method not allowed", { status: 405 });
      if (!env.ADMIN_SECRET) return new Response("ADMIN_SECRET is not configured", { status: 500 });
      if (request.headers.get("authorization") !== `Bearer ${env.ADMIN_SECRET}`) {
        return new Response("forbidden", { status: 403 });
      }
      const upstream = (await request.text()).trim().replace(/\/+$/, "");
      if (!/^https:\/\/[a-z0-9.-]+$/.test(upstream)) {
        return new Response("bad upstream origin", { status: 400 });
      }
      await env.UPSTREAM.put("url", upstream);
      return Response.json({ ok: true, upstream });
    }

    const base = await env.UPSTREAM.get("url");
    if (!base) {
      return new Response("upstream not registered yet", { status: 503 });
    }

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("cf-connecting-ip");
    headers.delete("cf-ipcountry");
    headers.delete("cf-ray");
    headers.delete("cf-visitor");
    headers.delete("cdn-loop");

    const upstream = await fetch(base + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    });
  },
};
