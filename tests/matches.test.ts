import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const tmpDbPath = path.join(os.tmpdir(), `test_electrotarifa_matches_${Date.now()}_${process.pid}.db`);

// Configurar entorno aislado ANTES de importar src/auth.ts o src/server.ts
process.env.DATABASE_URL = `file:${tmpDbPath}`;
process.env.BETTER_AUTH_URL = "http://localhost:8000";
process.env.BETTER_AUTH_SECRET = "test-secret-key-for-matches-suite-2026";
process.env.DISABLE_AUTO_LISTEN = "1";
delete process.env.BREVO_API_KEY;

function seedIsolatedFixtureDb() {
  const pyScript = `
import json, sqlite3, database

db_path = ${JSON.stringify(tmpDbPath)}
database.init_db(db_path)
conn = sqlite3.connect(db_path)

# Esquema Better Auth + user_id en carts para tests aislados
conn.executescript("""
CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
CREATE TABLE IF NOT EXISTS "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);
CREATE TABLE IF NOT EXISTS "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
CREATE TABLE IF NOT EXISTS "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
""")
try:
    conn.execute("ALTER TABLE carts ADD COLUMN user_id TEXT")
except sqlite3.OperationalError:
    pass

products = [
    # Grupo 1 (Tier A, 4 proveedores incl. Elec. Gallardo): Cambre 6960
    ("adma_6960", "Adma Distribuidora", 101, "6960", "MODULO CARGADOR DOBLE USB 220V BLANCO CAMBRE 6960", "CAMBRE", 33500.0, 1, "Cambre"),
    ("gallardo_6960", "Elec. Gallardo", 102, "6960", "Modulo Cargador USB Doble 220V Blanco Cambre", "CAMBRE", 34900.0, 1, "Cambre"),
    ("jalux_6960", "Jalux", 103, "C6960/1/10 UNID", "Modulo Usb Doble 220V Bco Cambre", "CAMBRE", 36100.0, 1, "Cambre"),
    ("paternal_6960", "Paternal SRL", 104, "7264", "Modulo USB Doble 220V Blanco Cambre 6960", "CAMBRE", 35200.0, 1, "Cambre"),

    # Grupo 2 (Tier A, 2 proveedores): Kalop KL41010
    ("adma_kl41010", "Adma Distribuidora", 201, "KL41010", "MODULO PUNTO SIMPLE BLANCO KALOP KL41010", "KALOP", 1850.0, 1, "Kalop"),
    ("tucuman_kl41010", "Electro Tucumán", 202, "KL41010", "MODULO INTERRUPTOR 1 PUNTO BLANCO KALOP", "KALOP", 2100.0, 1, "Kalop"),

    # Grupo 3 (Tier A, 2 proveedores): Sica 782016
    ("adma_782016", "Adma Distribuidora", 301, "782016", "TERMICA BIPOLAR 2X16A SICA LIMIT 782016", "SICA", 7900.0, 1, "Sica"),
    ("gallardo_782016", "Elec. Gallardo", 302, "782016", "Interruptor Termomagnetico Bipolar 2x16A Sica", "SICA", 8200.0, 1, "Sica"),

    # Grupo 4 (Tier A, 2 proveedores): Cambre 7921
    ("adma_7921", "Adma Distribuidora", 401, "7921", "CAJA ALOJE OJO DE BUEY GRIS CAMBRE 7921", "CAMBRE", 1678.0, 1, "Cambre"),
    ("city_7921", "Electrocity", 402, "01CAM00695", "Caja de Aloje Ojo de Buey Gris Cambre 7921", "CAMBRE", 2200.0, 1, "Cambre"),

    # Grupo 5 (Tier B con conversión cm vs mm, 2 proveedores): Genrod Caja Pase Estanca
    ("paternal_caja", "Paternal SRL", 501, "3751", "Caja Plastica De Paso Estanca IP65 21x21x16.5cm Genrod", "GENROD", 18500.0, 1, "Cajas Estancas"),
    ("tucuman_caja", "Electro Tucumán", 502, "990212", "CAJA DE PASE ESTANCA IP65 210x210x165mm GENROD", "GENROD", 14900.0, 1, "Cajas Estancas"),
]

for uid, prov, pid, sku, name, brand, price, stock, cat in products:
    neto = round(price / 1.21, 2)
    iva = round(price - neto, 2)
    desc = f"Producto original marca {brand} codigo {sku}" if prov == "Paternal SRL" else ""
    conn.execute("""
        INSERT INTO products (
            uid, provider, id, sku, name, brand, slug, type,
            price, price_neto, iva_rate, iva_amount, regular_price, sale_price,
            permalink, image_url, categories_text, description, is_in_stock
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'simple', ?, ?, 21.0, ?, ?, 0.0, ?, '', ?, ?, ?)
    """, (uid, prov, pid, sku, name, brand, uid, price, neto, iva, price, f"https://example.com/{uid}", cat, desc, stock))

# También insertar un grupo auto con barra '/' en group_key para verificar encoding en URL
conn.execute("INSERT INTO product_links (uid, group_key, source) VALUES ('adma_auto_slash', 'JELUZ::3002/13', 'auto')")
conn.execute("INSERT INTO product_links (uid, group_key, source) VALUES ('jalux_auto_slash', 'JELUZ::3002/13', 'auto')")
conn.execute("""
    INSERT INTO products (uid, provider, id, sku, name, brand, price, price_neto, iva_rate, iva_amount, is_in_stock)
    VALUES
      ('adma_auto_slash', 'Adma Distribuidora', 901, '3002/13', 'TAPA BASTIDOR JELUZ MITO 3002/13', 'JELUZ', 575.0, 475.21, 21.0, 99.79, 1),
      ('jalux_auto_slash', 'Jalux', 902, '3002/13/50 UNID', 'Bastidor-Tapa Mito Bco-Ngr 3002/13', 'JELUZ', 610.0, 504.13, 21.0, 105.87, 1)
""")

conn.commit()
conn.close()
`;
  execFileSync("python3", ["-c", pyScript], { encoding: "utf-8" });
}

const BASE_URL = "http://localhost:8000";
let app: any;
let client: any;

async function req(p: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers || {});
  if (!headers.has("Origin")) headers.set("Origin", BASE_URL);
  return app.fetch(new Request(`${BASE_URL}${p}`, { ...init, headers }));
}

async function signUpOrSignIn(name: string, email: string, password: string): Promise<string> {
  let res = await req("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password }),
  });
  if (res.status !== 200) {
    res = await req("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
  }
  assert.strictEqual(res.status, 200, `Auth debe responder 200 para ${email}`);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] || "";
  assert.ok(cookie.includes("better-auth.session_token"), `Debe devolver cookie de sesión para ${email}`);
  return cookie;
}

describe("🔗 Matching, Revisión, Permisos, Split y Grupos en ElectroTarifa", () => {
  let ownerCookie = "";
  let regularCookie = "";
  let reviewerCookie = "";
  const regularEmail = `comun_${Date.now()}@test.com`;
  const reviewerEmail = `socio_${Date.now()}@test.com`;

  before(async () => {
    seedIsolatedFixtureDb();
    const sync1 = execFileSync(
      "python3",
      ["matcher.py", "--sync-db", "--db", tmpDbPath, "--samples", "0"],
      { encoding: "utf-8" }
    );
    assert.ok(sync1.includes("[SYNC DB]"), "matcher.py --sync-db debe ejecutarse");

    const sync2 = execFileSync(
      "python3",
      ["matcher.py", "--sync-db", "--db", tmpDbPath, "--samples", "0"],
      { encoding: "utf-8" }
    );
    assert.ok(sync2.includes("insertados=0"), "La segunda corrida de matcher.py --sync-db debe ser idempotente");

    const authMod = await import("../src/auth.js");
    const serverMod = await import("../src/server.js");
    const dbMod = await import("../src/db.js");
    client = authMod.client;
    app = serverMod.app;
    await dbMod.ensureMatchSchema();

    ownerCookie = await signUpOrSignIn("Eugenio", "eugenioazurmendi@gmail.com", "ClaveSegura2026!");
    regularCookie = await signUpOrSignIn("Usuario Común", regularEmail, "ClaveSegura2026!");
    reviewerCookie = await signUpOrSignIn("Socio Revisor", reviewerEmail, "ClaveSegura2026!");
  });

  after(() => {
    for (const p of [tmpDbPath, `${tmpDbPath}-wal`, `${tmpDbPath}-shm`]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  test("1. Permisos: anónimo (401), común (403), owner (200) y gestión de revisores", async () => {
    const meAnon = await (await req("/api/matches/me")).json();
    assert.strictEqual(meAnon.isReviewer, false);
    assert.strictEqual((await req("/api/matches/candidates")).status, 401);

    const meReg = await (await req("/api/matches/me", { headers: { Cookie: regularCookie } })).json();
    assert.strictEqual(meReg.isReviewer, false);
    assert.strictEqual((await req("/api/matches/candidates", { headers: { Cookie: regularCookie } })).status, 403);

    const meOwner = await (await req("/api/matches/me", { headers: { Cookie: ownerCookie } })).json();
    assert.strictEqual(meOwner.isReviewer, true);
    assert.strictEqual(meOwner.isOwner, true);
    assert.strictEqual(meOwner.role, "owner");
    assert.ok(meOwner.pendingCount >= 5, "Debe haber al menos 5 candidatos generados");

    const addRes = await req("/api/matches/reviewers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ email: reviewerEmail }),
    });
    assert.strictEqual(addRes.status, 201);

    const revListRes = await req("/api/matches/candidates?limit=5", { headers: { Cookie: reviewerCookie } });
    assert.strictEqual(revListRes.status, 200);

    const revManageRes = await req("/api/matches/reviewers", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: reviewerCookie },
      body: JSON.stringify({ email: regularEmail }),
    });
    assert.strictEqual(revManageRes.status, 403);

    const delOwner = await req(`/api/matches/reviewers/${encodeURIComponent("eugenioazurmendi@gmail.com")}`, {
      method: "DELETE",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(delOwner.status, 400);

    const delRev = await req(`/api/matches/reviewers/${encodeURIComponent(reviewerEmail)}`, {
      method: "DELETE",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(delRev.status, 200);
    assert.strictEqual((await req("/api/matches/candidates", { headers: { Cookie: reviewerCookie } })).status, 403);
  });

  test("2. Aprobar candidato escribe en product_links (manual), consolida /api/search y /api/catalog-links, y Reopen lo revierte", async () => {
    const listRes = await req("/api/matches/candidates?status=pending&search=KL41010", {
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(listRes.status, 200);
    const listData = await listRes.json();
    const cand = listData.candidates[0];
    assert.ok(cand, "Debe existir candidato KL41010");
    assert.strictEqual(cand.items.length, 2);

    const appRes = await req(`/api/matches/candidates/${cand.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({}),
    });
    assert.strictEqual(appRes.status, 200);
    const appData = await appRes.json();
    assert.ok(appData.groupKey);
    assert.strictEqual(appData.group.items.length, 2);

    // /api/catalog-links incluye el grupo manual
    const linksRes = await req("/api/catalog-links");
    const links = await linksRes.json();
    const matchLinks = links.filter((l: any) => l.group_key === appData.groupKey);
    assert.strictEqual(matchLinks.length, 2);
    assert.ok(matchLinks.every((l: any) => l.source === "manual"));

    // /api/search colapsa los 2 proveedores en un solo resultado con offers
    const searchRes = await req("/api/search?q=KL41010");
    const searchData = await searchRes.json();
    assert.strictEqual(searchData.products.length, 1);
    assert.strictEqual(searchData.products[0].offers.length, 2);

    // Reopen (Undo) revierte product_links y devuelve candidato a pending
    const reopenRes = await req(`/api/matches/candidates/${cand.id}/reopen`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(reopenRes.status, 200);

    const linksAfter = await (await req("/api/catalog-links")).json();
    assert.strictEqual(linksAfter.filter((l: any) => l.group_key === appData.groupKey).length, 0);

    const searchAfter = await (await req("/api/search?q=KL41010")).json();
    assert.strictEqual(searchAfter.products.length, 2);
  });

  test("3. Aprobación parcial con >=2 destildados de >=2 proveedores crea candidato separado automáticamente", async () => {
    const listRes = await req("/api/matches/candidates?status=pending&search=6960", {
      headers: { Cookie: ownerCookie },
    });
    const data = await listRes.json();
    const cand4 = data.candidates.find((c: any) => c.items.length === 4);
    assert.ok(cand4, "Debe existir candidato Tier A de 4 proveedores (incl. Elec. Gallardo)");

    const selectedUids = cand4.items.slice(0, 2).map((i: any) => i.uid);
    const excludedUids = cand4.items.slice(2).map((i: any) => i.uid);

    const appRes = await req(`/api/matches/candidates/${cand4.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ uids: selectedUids }),
    });
    assert.strictEqual(appRes.status, 200);
    const appData = await appRes.json();
    assert.ok(appData.splitCandidateId, "Debe devolver splitCandidateId para los 2 excluidos");
    assert.strictEqual(appData.group.items.length, 2);

    const splitRow = await client.execute({
      sql: "SELECT status, uids_json FROM match_candidates WHERE id = ?",
      args: [appData.splitCandidateId],
    });
    assert.strictEqual(String(splitRow.rows[0]?.status), "pending");
    const splitUids: string[] = JSON.parse(String(splitRow.rows[0]?.uids_json || "[]"));
    assert.deepStrictEqual(splitUids.sort(), [...excludedUids].sort());
  });

  test("4. Approve-batch, Reject (preservado en sync) y Reopen desde rechazados", async () => {
    // Batch approve sobre candidatos SICA y CAMBRE 7921
    const sica = (await (await req("/api/matches/candidates?search=782016", { headers: { Cookie: ownerCookie } })).json()).candidates[0];
    const cam = (await (await req("/api/matches/candidates?search=7921", { headers: { Cookie: ownerCookie } })).json()).candidates[0];
    assert.ok(sica && cam);

    const batchRes = await req("/api/matches/candidates/approve-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ ids: [sica.id, cam.id] }),
    });
    assert.strictEqual(batchRes.status, 200);
    const batchData = await batchRes.json();
    assert.strictEqual(batchData.approvedCount, 2);

    // Reject sobre Tier B Genrod
    const genrod = (await (await req("/api/matches/candidates?tier=B&search=GENROD", { headers: { Cookie: ownerCookie } })).json()).candidates[0];
    assert.ok(genrod, "Debe existir candidato Tier B GENROD (cm vs mm)");

    const rejRes = await req(`/api/matches/candidates/${genrod.id}/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: ownerCookie },
      body: JSON.stringify({ reason: "no_son_iguales" }),
    });
    assert.strictEqual(rejRes.status, 200);

    // Correr matcher.py --sync-db no debe re-proponer el par rechazado
    execFileSync("python3", ["matcher.py", "--sync-db", "--db", tmpDbPath, "--samples", "0"], { encoding: "utf-8" });
    const rowAfterSync = await client.execute({
      sql: "SELECT status FROM match_candidates WHERE id = ?",
      args: [genrod.id],
    });
    assert.strictEqual(String(rowAfterSync.rows[0]?.status), "rejected");

    // Reopen desde rechazados lo devuelve a pending y limpia match_rejections
    const reopenRes = await req(`/api/matches/candidates/${genrod.id}/reopen`, {
      method: "POST",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(reopenRes.status, 200);
    const rowAfterReopen = await client.execute({
      sql: "SELECT status FROM match_candidates WHERE id = ?",
      args: [genrod.id],
    });
    assert.strictEqual(String(rowAfterReopen.rows[0]?.status), "pending");
  });

  test("5. Grupos confirmados: listar, desvincular ítem y disolver grupo (incl. group_key con '/')", async () => {
    const groupsRes = await req("/api/matches/groups", { headers: { Cookie: ownerCookie } });
    assert.strictEqual(groupsRes.status, 200);
    const groupsData = await groupsRes.json();
    assert.ok(groupsData.total >= 3, "Debe haber grupos confirmados (manuales y auto)");

    // Verificar grupo auto con '/' en group_key ('JELUZ::3002/13')
    const slashKey = encodeURIComponent("JELUZ::3002/13");
    const getSlash = await req(`/api/matches/groups/${slashKey}`, { headers: { Cookie: ownerCookie } });
    assert.strictEqual(getSlash.status, 200);
    const slashGrp = await getSlash.json();
    assert.strictEqual(slashGrp.items.length, 2);

    // Desvincular 1 de grupo de 2 ítems disuelve el grupo y limpia el huérfano
    const delItemRes = await req(`/api/matches/groups/${slashKey}/items/${encodeURIComponent("adma_auto_slash")}`, {
      method: "DELETE",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(delItemRes.status, 200);
    const delItemData = await delItemRes.json();
    assert.strictEqual(delItemData.dissolved, true);

    // Disolver otro grupo completo manual
    const manualGroups = await (await req("/api/matches/groups?source=manual", { headers: { Cookie: ownerCookie } })).json();
    assert.ok(manualGroups.groups.length >= 1);
    const targetKey = manualGroups.groups[0].group_key;

    const disRes = await req(`/api/matches/groups/${encodeURIComponent(targetKey)}`, {
      method: "DELETE",
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(disRes.status, 200);

    const checkAfter = await req(`/api/matches/groups/${encodeURIComponent(targetKey)}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.strictEqual(checkAfter.status, 404);
  });

  test("6. Summary endpoint y diálogos nativos en frontend HTML", async () => {
    const sumRes = await req("/api/matches/candidates/summary", { headers: { Cookie: ownerCookie } });
    assert.strictEqual(sumRes.status, 200);
    const sum = await sumRes.json();
    assert.strictEqual(typeof sum.pending, "number");
    assert.strictEqual(typeof sum.confirmedGroups, "number");
    assert.ok(Array.isArray(sum.topBrands));

    const html = fs.readFileSync(path.resolve(process.cwd(), "web/index.html"), "utf-8");
    assert.ok(html.includes('id="match-review-dialog"'), "Debe incluir diálogo nativo de revisión");
    assert.ok(html.includes('id="product-detail-dialog"'), "Debe incluir diálogo nativo de detalle");
    assert.ok(html.includes('closedby="any"'), "Los diálogos deben usar closedby='any'");
    assert.ok(html.includes("openMatchReviewDialog"), "Debe incluir openMatchReviewDialog");
    assert.ok(html.includes("triggerReviewUndo"), "Debe incluir triggerReviewUndo");
    assert.ok(!html.includes("v-cloak"), "No debe contener v-cloak obsoleto");
  });
});
