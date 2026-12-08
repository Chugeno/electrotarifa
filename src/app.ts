import { Hono } from "hono";
import { cors } from "hono/cors";
import { auth } from "./auth.js";
import * as db from "./db.js";

const app = new Hono<{ Bindings: { CATALOG_BUCKET?: any } }>();

// CORS & Preflight (restringido al dominio oficial; localhost solo en dev)
const ALLOWED_ORIGINS = new Set([
  "https://electrotarifa.eugenioazurmendi.com.ar",
  ...(process.env.BETTER_AUTH_URL?.startsWith("https://") ? [] : ["http://localhost:8000", "http://127.0.0.1:8000"]),
]);

app.use(
  "*",
  cors({
    origin: (origin) => (origin && ALLOWED_ORIGINS.has(origin) ? origin : "https://electrotarifa.eugenioazurmendi.com.ar"),
    allowHeaders: ["Content-Type", "Authorization", "Cookie"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    exposeHeaders: ["Set-Cookie"],
    credentials: true,
  })
);

// Better Auth Endpoints
app.on(["POST", "GET"], "/api/auth/*", (c) => {
  return auth.handler(c.req.raw);
});

// Helper: Get user session from request
async function getUserSession(c: any) {
  try {
    const session = await auth.api.getSession({
      headers: c.req.raw.headers,
    });
    return session;
  } catch (e) {
    return null;
  }
}

// ----------------- Public Catalog API -----------------

app.get("/api/catalog-version", async (c) => {
  c.header("Cache-Control", "no-store");
  if (c.env?.CATALOG_BUCKET) {
    try {
      const obj = await c.env.CATALOG_BUCKET.get("version.json");
      if (obj) return c.json(await obj.json());
    } catch (e) {
      console.error("R2 version.json read error:", e);
    }
  }
  return c.json(await db.getCatalogVersion());
});

app.get("/api/catalog-links", async (c) => {
  c.header("Cache-Control", "no-store");
  if (c.env?.CATALOG_BUCKET) {
    try {
      const obj = await c.env.CATALOG_BUCKET.get("links.json");
      if (obj) {
        return new Response(obj.body, {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }
    } catch (e) {
      console.error("R2 links.json read error:", e);
    }
  }
  return c.json(await db.getAllActiveLinks());
});

app.get("/api/catalog-snapshot", async (c) => {
  if (c.env?.CATALOG_BUCKET) {
    try {
      const obj = await c.env.CATALOG_BUCKET.get("catalog.json.gz");
      if (obj) {
        const hasV = Boolean(c.req.query("v"));
        const cacheControl = hasV ? "public, max-age=31536000, immutable" : "public, max-age=300";
        return new Response(obj.body, {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Encoding": "gzip",
            "Cache-Control": cacheControl,
          },
          encodeBody: "manual",
        } as any);
      }
    } catch (e) {
      console.error("R2 catalog.json.gz read error:", e);
    }
  }
  c.header("Cache-Control", "public, max-age=60");
  const snapshot = await db.buildCatalogSnapshot();
  return c.json(snapshot);
});

// API: Search products
app.get("/api/search", async (c) => {
  const query = c.req.query("q") || "";
  const provider = c.req.query("provider") || "";
  const category = c.req.query("category") || "";
  const raw = c.req.query("raw") === "1";
  const limit = Math.min(Number(c.req.query("limit") || 40), 100);
  const page = Math.max(Number(c.req.query("page") || 1), 1);
  const offset = (page - 1) * limit;

  const res = await db.searchProducts(query, provider, category, limit, offset, !provider && !raw);
  c.header(
    "Cache-Control",
    raw ? "no-store" : "public, max-age=0, s-maxage=120, stale-while-revalidate=300"
  );
  return c.json({
    ...res,
    page,
    limit,
  });
});

// ----------------- Admin & Reviewer Matching API (Backed by match_reviewers) -----------------

async function requireReviewer(
  c: any
): Promise<{ ok: true; email: string; role: "owner" | "reviewer" } | { ok: false; res: Response }> {
  const session = await getUserSession(c);
  const email = String(session?.user?.email || "").trim().toLowerCase();
  if (!email) {
    return { ok: false, res: c.json({ error: "Autenticación requerida" }, 401) };
  }
  const reviewer = await db.getReviewer(email);
  if (!reviewer) {
    return { ok: false, res: c.json({ error: "Sin permisos para revisar vinculaciones" }, 403) };
  }
  return { ok: true, email: reviewer.email, role: reviewer.role };
}

async function requireOwner(
  c: any
): Promise<{ ok: true; email: string } | { ok: false; res: Response }> {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes;
  if (authRes.role !== "owner") {
    return { ok: false, res: c.json({ error: "Solo el propietario puede gestionar accesos" }, 403) };
  }
  return { ok: true, email: authRes.email };
}

async function syncR2Links(bucket: any) {
  if (!bucket) return;
  try {
    const [links, prevObj] = await Promise.all([
      db.getAllActiveLinks(),
      bucket.get("version.json").catch(() => null),
    ]);
    let prev: any = {};
    if (prevObj) {
      try {
        prev = (await prevObj.json()) || {};
      } catch {
        prev = {};
      }
    }
    const linksVersion = new Date().toISOString();
    await Promise.all([
      bucket.put("links.json", JSON.stringify(links), {
        httpMetadata: { contentType: "application/json" },
      }),
      bucket.put(
        "version.json",
        JSON.stringify({
          version: prev?.version || linksVersion,
          linksVersion,
          count: prev?.count || 0,
        }),
        { httpMetadata: { contentType: "application/json" } }
      ),
    ]);
  } catch (e) {
    console.error("Error syncing R2 links:", e);
  }
}

app.post("/api/admin/link", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const body = await c.req.json().catch(() => ({}));
  const res = await db.linkProducts(String(body.uidA || ""), String(body.uidB || ""));
  if ((res as any).error) return c.json(res, 400);
  await syncR2Links(c.env?.CATALOG_BUCKET);
  return c.json(res);
});

app.post("/api/admin/unlink", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const body = await c.req.json().catch(() => ({}));
  const res = await db.unlinkProduct(String(body.uid || ""), authRes.email);
  if ((res as any).error) return c.json(res, 400);
  await syncR2Links(c.env?.CATALOG_BUCKET);
  return c.json(res);
});

// ----------------- Matches Review & Candidates API -----------------

app.get("/api/matches/me", async (c) => {
  c.header("Cache-Control", "no-store");
  const session = await getUserSession(c);
  const email = session?.user?.email ? String(session.user.email) : null;
  return c.json(await db.getMatchStatusForUser(email));
});

app.get("/api/matches/candidates/summary", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  c.header("Cache-Control", "no-store");
  return c.json(await db.getCandidatesSummary());
});

app.get("/api/matches/candidates", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  c.header("Cache-Control", "no-store");
  const res = await db.listMatchCandidates({
    status: c.req.query("status") || "pending",
    tier: c.req.query("tier") || "",
    brand: c.req.query("brand") || "",
    search: c.req.query("search") ?? c.req.query("q") ?? "",
    limit: Number(c.req.query("limit") || 20),
    offset: Number(c.req.query("offset") || 0),
  });
  return c.json(res);
});

app.post("/api/matches/candidates/approve-batch", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const body = await c.req.json().catch(() => ({}));
  const ids = Array.isArray(body.ids) ? body.ids : [];
  if (ids.length === 0) {
    return c.json({ error: "Se requiere una lista no vacía de ids" }, 400);
  }
  const res = await db.approveCandidatesBatch(ids, authRes.email);
  if (res.approvedCount > 0) {
    await syncR2Links(c.env?.CATALOG_BUCKET);
  }
  return c.json(res);
});

app.post("/api/matches/candidates/:id/approve", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: "ID inválido" }, 400);
  const body = await c.req.json().catch(() => ({}));
  try {
    const uids = Array.isArray(body.uids) ? body.uids.map(String) : undefined;
    const res = await db.approveCandidate(id, authRes.email, uids);
    await syncR2Links(c.env?.CATALOG_BUCKET);
    return c.json(res);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.post("/api/matches/candidates/:id/reject", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: "ID inválido" }, 400);
  const body = await c.req.json().catch(() => ({}));
  try {
    const res = await db.rejectCandidate(id, authRes.email, String(body.reason || ""));
    await syncR2Links(c.env?.CATALOG_BUCKET);
    return c.json(res);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.post("/api/matches/candidates/:id/reopen", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: "ID inválido" }, 400);
  try {
    const res = await db.reopenCandidate(id, authRes.email);
    await syncR2Links(c.env?.CATALOG_BUCKET);
    return c.json(res);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.get("/api/matches/groups", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  c.header("Cache-Control", "no-store");
  return c.json(
    await db.listConfirmedGroups({
      search: c.req.query("search") ?? c.req.query("q") ?? "",
      brand: c.req.query("brand") || "",
      source: c.req.query("source") || "",
      limit: Number(c.req.query("limit") || 20),
      offset: Number(c.req.query("offset") || 0),
    })
  );
});

app.get("/api/matches/groups/:key", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  c.header("Cache-Control", "no-store");
  const key = decodeURIComponent(c.req.param("key") || "");
  const grp = await db.getConfirmedGroupByKey(key);
  if (!grp) return c.json({ error: "Grupo no encontrado" }, 404);
  return c.json(grp);
});

app.delete("/api/matches/groups/:key/items/:uid", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  try {
    const key = decodeURIComponent(c.req.param("key") || "");
    const uid = decodeURIComponent(c.req.param("uid") || "");
    const res = await db.unlinkProductFromGroup(key, uid, authRes.email);
    await syncR2Links(c.env?.CATALOG_BUCKET);
    return c.json(res);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.delete("/api/matches/groups/:key", async (c) => {
  const authRes = await requireReviewer(c);
  if (!authRes.ok) return authRes.res;
  try {
    const key = decodeURIComponent(c.req.param("key") || "");
    const res = await db.dissolveGroup(key, authRes.email);
    await syncR2Links(c.env?.CATALOG_BUCKET);
    return c.json(res);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.get("/api/matches/reviewers", async (c) => {
  const authRes = await requireOwner(c);
  if (!authRes.ok) return authRes.res;
  c.header("Cache-Control", "no-store");
  return c.json({ reviewers: await db.listReviewers() });
});

app.post("/api/matches/reviewers", async (c) => {
  const authRes = await requireOwner(c);
  if (!authRes.ok) return authRes.res;
  const body = await c.req.json().catch(() => ({}));
  try {
    const reviewer = await db.addReviewer(String(body.email || ""), authRes.email);
    return c.json({ reviewer }, 201);
  } catch (e: any) {
    return c.json({ error: String(e?.message || e) }, 400);
  }
});

app.delete("/api/matches/reviewers/:email", async (c) => {
  const authRes = await requireOwner(c);
  if (!authRes.ok) return authRes.res;
  const email = decodeURIComponent(c.req.param("email") || "");
  const res = await db.removeReviewer(email);
  if (!res.ok) return c.json({ error: res.reason || "No se pudo revocar" }, 400);
  return c.json({ success: true });
});

// API: Providers summary
app.get("/api/providers", async (c) => {
  const summary = await db.getProvidersSummary();
  c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  return c.json(summary);
});

// API: Categories
app.get("/api/categories", async (c) => {
  const provider = c.req.query("provider") || "";
  const cats = await db.getCategories(provider);
  c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  return c.json(cats);
});

// API: Product details
app.get("/api/product/:uid", async (c) => {
  const uid = c.req.param("uid");
  const product = await db.getProductByUid(uid);
  if (!product) return c.json({ error: "Producto no encontrado" }, 404);
  return c.json(product);
});

// ----------------- Carts API (User Scoped) -----------------

async function currentUserId(c: any): Promise<string | null> {
  const session = await getUserSession(c);
  return session?.user?.id || null;
}

// Devuelve el id del carrito solo si pertenece al usuario actual (o ambos son invitados).
async function ownedCartId(c: any): Promise<number | null> {
  const cartId = Number(c.req.param("id"));
  if (!Number.isFinite(cartId)) return null;
  const owner = await db.getCartOwner(cartId);
  if (owner === undefined) return null; // no existe
  return owner === (await currentUserId(c)) ? cartId : null;
}

const notFound = (c: any) => c.json({ error: "Carrito no encontrado" }, 404);

// List carts for current session/user
app.get("/api/carts", async (c) => {
  return c.json(await db.listCarts(await currentUserId(c)));
});

// Create new cart
app.post("/api/carts", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || "").trim().slice(0, 80) || "Nuevo Presupuesto";
  return c.json(await db.createCart(name, await currentUserId(c)), 201);
});

// Get specific cart details
app.get("/api/carts/:id", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  return c.json(await db.getCartDetails(cartId));
});

// Rename cart
app.put("/api/carts/:id", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || "").trim().slice(0, 80);
  if (!name) return c.json({ error: "Nombre requerido" }, 400);
  await db.renameCart(cartId, name);
  return c.json({ success: true, name });
});

// Delete cart
app.delete("/api/carts/:id", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  await db.deleteCart(cartId);
  return c.json({ success: true });
});

// Add or update cart item
app.post("/api/carts/:id/items", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  const body = await c.req.json().catch(() => ({}));
  return c.json(await db.addOrUpdateCartItem(cartId, body));
});

// Update item quantity
app.put("/api/carts/:id/items/:itemId", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  const body = await c.req.json().catch(() => ({}));
  return c.json(await db.updateCartItemQty(cartId, Number(c.req.param("itemId")), Number(body.delta || 0)));
});

// Remove item from cart
app.delete("/api/carts/:id/items/:itemId", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  return c.json(await db.removeCartItem(cartId, Number(c.req.param("itemId"))));
});

// Clear cart
app.post("/api/carts/:id/clear", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  return c.json(await db.clearCart(cartId));
});

// Analyze cart optimization (stock alerts, savings by provider, consolidation)
app.get("/api/carts/:id/optimize", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  return c.json(await db.analyzeCartOptimization(cartId));
});

// Replace cart items batch (apply optimization swap or undo)
app.put("/api/carts/:id/items-batch", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  const body = await c.req.json().catch(() => ({}));
  if (!Array.isArray(body.items)) return c.json({ error: "Items requeridos" }, 400);
  return c.json(await db.replaceCartItemsBatch(cartId, body.items));
});

// Export cart CSV  (?prices=0 → lista de materiales sin precios)
app.get("/api/carts/:id/export", async (c) => {
  const cartId = await ownedCartId(c);
  if (!cartId) return notFound(c);
  const cart = await db.getCartDetails(cartId);
  const withPrices = c.req.query("prices") !== "0";
  const safe = String(cart!.name).replace(/[^\w\-]+/g, "_").slice(0, 40) || cartId;
  return csvResponse(c, buildCsv([cart], withPrices), `presupuesto_${safe}${withPrices ? "" : "_sin_precios"}.csv`);
});

// ----------------- CSV (formato regional AR: ';' y coma decimal) -----------------

const q = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const money = (n: number) => n.toFixed(2).replace(".", ",");

function buildCsv(carts: any[], withPrices: boolean): string {
  const header = withPrices
    ? ["Carrito", "Proveedor", "SKU", "Producto", "Variante", "Cantidad", "Precio Unitario", "Subtotal", "Link"]
    : ["Carrito", "Proveedor", "SKU", "Producto", "Variante", "Cantidad", "Link"];
  const lines = [header.join(";")];
  const grand = new Map<string, number>();
  let grandTotal = 0;

  for (const cart of carts) {
    const byProv = new Map<string, any[]>();
    for (const it of cart.items) {
      const p = it.provider || "Paternal SRL";
      if (!byProv.has(p)) byProv.set(p, []);
      byProv.get(p)!.push(it);
    }
    let cartTotal = 0;
    for (const [prov, items] of [...byProv].sort((a, b) => a[0].localeCompare(b[0]))) {
      let provTotal = 0;
      for (const it of items) {
        const sub = it.price * it.quantity;
        provTotal += sub;
        const base = [q(cart.name), q(prov), q(it.sku), q(it.name), q(it.variant_label), it.quantity];
        lines.push((withPrices ? [...base, money(it.price), money(sub), q(it.permalink)] : [...base, q(it.permalink)]).join(";"));
      }
      cartTotal += provTotal;
      grand.set(prov, (grand.get(prov) || 0) + provTotal);
      if (withPrices) lines.push([q(cart.name), q(prov), "", q(`SUBTOTAL ${prov}`), "", "", "", money(provTotal), ""].join(";"));
    }
    grandTotal += cartTotal;
    if (withPrices) lines.push([q(cart.name), "", "", q(`TOTAL CARRITO ${cart.name}`), "", "", "", money(cartTotal), ""].join(";"));
    lines.push("");
  }

  if (withPrices && carts.length > 1) {
    lines.push(q("RESUMEN GENERAL POR PROVEEDOR"));
    for (const [prov, tot] of [...grand].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(["", q(prov), "", q(`TOTAL ${prov}`), "", "", "", money(tot), ""].join(";"));
    }
    lines.push(["", "", "", q("TOTAL GENERAL"), "", "", "", money(grandTotal), ""].join(";"));
  }
  return "\ufeff" + lines.join("\r\n");
}

function csvResponse(c: any, body: string, filename: string) {
  c.header("Content-Type", "text/csv; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="${filename}"`);
  return c.body(body);
}

export default app;
