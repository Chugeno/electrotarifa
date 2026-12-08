import { client } from "./auth.js";

export interface Product {
  uid: string;
  provider: string;
  id: number;
  sku: string;
  name: string;
  brand: string;
  slug: string;
  type: string;
  price: number;
  price_neto: number;
  iva_rate: number;
  iva_amount: number;
  regular_price: number;
  sale_price: number;
  price_range_min?: number;
  price_range_max?: number;
  permalink: string;
  image_url: string;
  images_json?: string;
  categories_text: string;
  categories_json?: string;
  attributes_json?: string;
  variations_json?: string;
  short_description?: string;
  description?: string;
  is_in_stock: number;
  images?: any[];
  categories?: any[];
  attributes?: any[];
  variations?: any[];
  group_key?: string | null;
  offers?: Array<{
    uid: string;
    provider: string;
    id: number;
    sku: string;
    name: string;
    brand: string;
    price: number;
    price_neto: number;
    iva_rate: number;
    iva_amount: number;
    is_in_stock: number;
    permalink: string;
    image_url: string;
    source?: string;
  }>;
}

const SEARCH_COLS =
  "p.uid, p.provider, p.id, p.sku, p.name, p.brand, p.slug, p.type, p.price, p.price_neto, p.iva_rate, p.iva_amount, p.regular_price, p.sale_price, p.price_range_min, p.price_range_max, p.permalink, p.image_url, p.categories_text, p.variations_json, p.is_in_stock";

const CATALOG_CACHE_TTL_MS = 180_000;
const CATALOG_CACHE_MAX = 200;
const catalogCache = new Map<string, { exp: number; val: any }>();

export function clearCatalogCache(): void {
  catalogCache.clear();
}

function getCatalogCache<T>(key: string): T | undefined {
  const entry = catalogCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.exp) {
    catalogCache.delete(key);
    return undefined;
  }
  return entry.val as T;
}

function setCatalogCache(key: string, val: any): void {
  if (catalogCache.has(key)) {
    catalogCache.delete(key);
  }
  catalogCache.set(key, { exp: Date.now() + CATALOG_CACHE_TTL_MS, val });
  if (catalogCache.size > CATALOG_CACHE_MAX) {
    const oldest = catalogCache.keys().next().value;
    if (oldest !== undefined) catalogCache.delete(oldest);
  }
}

function normalizePricing(p: any) {
  const price = Number(p.price || 0);
  const ivaRate = Number(p.iva_rate || 21);
  let priceNeto = Number(p.price_neto || 0);
  let ivaAmount = Number(p.iva_amount || 0);

  if (!priceNeto && price > 0) {
    priceNeto = Math.round((price / (1 + ivaRate / 100)) * 100) / 100;
  }
  if (!ivaAmount && price > 0) {
    ivaAmount = Math.round((price - priceNeto) * 100) / 100;
  }

  return {
    price,
    price_neto: priceNeto,
    iva_rate: ivaRate,
    iva_amount: ivaAmount,
  };
}

export function formatProduct(p: any): Product {
  const { images_json, categories_json, attributes_json, variations_json, ...rest } = p;
  return {
    ...rest,
    ...normalizePricing(p),
    images: images_json ? JSON.parse(images_json) : [],
    categories: categories_json ? JSON.parse(categories_json) : [],
    attributes: attributes_json ? JSON.parse(attributes_json) : [],
    variations: variations_json ? JSON.parse(variations_json) : [],
  };
}

export async function searchProducts(
  query = "",
  provider = "",
  category = "",
  limit = 40,
  offset = 0,
  collapseGroups = !provider
) {
  const cacheKey = `search:${JSON.stringify([query, provider, category, limit, offset, collapseGroups])}`;
  const cached = getCatalogCache<{ total: number; products: Product[] }>(cacheKey);
  if (cached) return cached;

  const cleanedQ = query.trim();

  if (cleanedQ) {
    const tokens = cleanedQ
      .split(/\s+/)
      .map((t) => t.replace(/["'*]/g, "").trim())
      .filter(Boolean);

    const canUseFts = tokens.length > 0 && tokens.every((t) => t.length >= 3);

    let fromWhere: string;
    const baseParams: any[] = [];

    if (canUseFts) {
      const ftsQuery = tokens.map((t) => `"${t}"`).join(" AND ");
      fromWhere = `
        FROM products p
        JOIN products_fts fts ON p.rowid = fts.rowid
        WHERE products_fts MATCH ?
      `;
      baseParams.push(ftsQuery);
    } else {
      // Fallback for short words
      fromWhere = "FROM products p WHERE 1=1";
      for (const t of tokens) {
        fromWhere += " AND (p.name LIKE ? OR p.sku LIKE ? OR p.brand LIKE ? OR p.categories_text LIKE ?)";
        baseParams.push(`%${t}%`, `%${t}%`, `%${t}%`, `%${t}%`);
      }
    }

    if (provider) {
      fromWhere += " AND p.provider = ?";
      baseParams.push(provider);
    }
    if (category) {
      fromWhere += " AND p.categories_text LIKE ?";
      baseParams.push(`%${category}%`);
    }

    const rowsSql = `SELECT ${SEARCH_COLS} ${fromWhere} ORDER BY (p.price > 0) DESC, p.is_in_stock DESC, p.price ASC LIMIT ? OFFSET ?`;

    // 1. Prioritize Exact SKU match (only needed for first page)
    const skuPromise = (() => {
      if (offset !== 0) return Promise.resolve(null);
      let skuSql = `SELECT ${SEARCH_COLS} FROM products p WHERE p.sku = ?`;
      const skuParams: any[] = [cleanedQ];
      if (provider) {
        skuSql += " AND p.provider = ?";
        skuParams.push(provider);
      }
      return client.execute({ sql: skuSql, args: skuParams });
    })();

    const [skuRes, rowsRes] = await Promise.all([
      skuPromise,
      client.execute({ sql: rowsSql, args: [...baseParams, limit + 1, offset] }),
    ]);

    const hasMore = rowsRes.rows.length > limit;
    const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;
    const products: Product[] = [];
    const seenUids = new Set<string>();

    if (skuRes) {
      for (const row of skuRes.rows) {
        const prod = formatProduct(row);
        if (!seenUids.has(prod.uid)) {
          products.push(prod);
          seenUids.add(prod.uid);
        }
      }
    }

    for (const row of pageRows) {
      const prod = formatProduct(row);
      if (!seenUids.has(prod.uid)) {
        products.push(prod);
        seenUids.add(prod.uid);
      }
    }

    const enriched = await enrichAndConsolidateProducts(products.slice(0, limit), collapseGroups);
    const total = hasMore ? offset + limit + 1 : offset + enriched.length;
    const result = { total, exactTotal: !hasMore, hasMore, products: enriched };
    if (result.products.length > 0) setCatalogCache(cacheKey, result);
    return result;
  } else {
    let fromWhere = "FROM products p WHERE 1=1";
    const baseParams: any[] = [];
    if (provider) {
      fromWhere += " AND p.provider = ?";
      baseParams.push(provider);
    }
    if (category) {
      fromWhere += " AND p.categories_text LIKE ?";
      baseParams.push(`%${category}%`);
    }

    const rowsSql = `SELECT ${SEARCH_COLS} ${fromWhere} ORDER BY (p.price > 0) DESC, p.is_in_stock DESC, p.price ASC LIMIT ? OFFSET ?`;

    if (!category) {
      const countSql = provider
        ? "SELECT COUNT(*) as cnt FROM products WHERE provider = ?"
        : "SELECT COUNT(*) as cnt FROM products";
      const countArgs = provider ? [provider] : [];

      const [countRes, rowsRes] = await Promise.all([
        client.execute({ sql: countSql, args: countArgs }),
        client.execute({ sql: rowsSql, args: [...baseParams, limit, offset] }),
      ]);

      const total = Number(countRes.rows[0]?.cnt || 0);
      const products = await enrichAndConsolidateProducts(rowsRes.rows.map(formatProduct), collapseGroups);
      const hasMore = offset + rowsRes.rows.length < total;
      const result = { total, exactTotal: true, hasMore, products };
      if (result.products.length > 0) setCatalogCache(cacheKey, result);
      return result;
    } else {
      const rowsRes = await client.execute({ sql: rowsSql, args: [...baseParams, limit + 1, offset] });
      const hasMore = rowsRes.rows.length > limit;
      const pageRows = hasMore ? rowsRes.rows.slice(0, limit) : rowsRes.rows;
      const products = await enrichAndConsolidateProducts(pageRows.map(formatProduct), collapseGroups);
      const total = hasMore ? offset + limit + 1 : offset + products.length;
      const result = { total, exactTotal: !hasMore, hasMore, products };
      if (result.products.length > 0) setCatalogCache(cacheKey, result);
      return result;
    }
  }
}

export async function getProvidersSummary() {
  const cacheKey = "providers";
  const cached = getCatalogCache<Array<{ provider: string; count: number }>>(cacheKey);
  if (cached) return cached;

  const res = await client.execute(
    "SELECT provider, COUNT(*) as count FROM products GROUP BY provider ORDER BY count DESC"
  );
  const result = res.rows.map((r: any) => ({
    provider: String(r.provider),
    count: Number(r.count),
  }));
  if (result.length > 0) setCatalogCache(cacheKey, result);
  return result;
}

export async function getCategories(provider = "") {
  const cacheKey = `categories:${provider}`;
  const cached = getCatalogCache<string[]>(cacheKey);
  if (cached) return cached;

  let sql = "SELECT DISTINCT categories_text FROM products WHERE categories_text != ''";
  const params: any[] = [];
  if (provider) {
    sql += " AND provider = ?";
    params.push(provider);
  }
  const res = await client.execute({ sql, args: params });
  const cats = new Set<string>();
  for (const row of res.rows) {
    const text = String(row.categories_text || "");
    for (const c of text.split(" | ")) {
      const clean = c.trim();
      if (clean) cats.add(clean);
    }
  }
  const result = Array.from(cats).sort();
  if (result.length > 0) setCatalogCache(cacheKey, result);
  return result;
}

export async function getProductByUid(uid: string) {
  const res = await client.execute({
    sql: "SELECT * FROM products WHERE uid = ?",
    args: [uid],
  });
  if (res.rows.length === 0) return null;
  const enriched = await enrichAndConsolidateProducts([formatProduct(res.rows[0])], false);
  return enriched[0] || null;
}

// ------------------- Multi-Provider Product Links & Consolidation -------------------

export async function enrichAndConsolidateProducts(products: Product[], collapseGroups = true): Promise<Product[]> {
  if (!products.length) return products;
  try {
    const uids = products.map((p) => p.uid);
    const placeholders = uids.map(() => "?").join(",");
    const sibRes = await client.execute({
      sql: `
        SELECT ${SEARCH_COLS}, pl.group_key, pl.source as link_source
        FROM product_links pl
        JOIN products p ON p.uid = pl.uid
        WHERE pl.group_key IN (
          SELECT group_key FROM product_links WHERE uid IN (${placeholders}) AND source != 'unlinked'
        ) AND pl.source != 'unlinked'
      `,
      args: uids,
    });
    if (sibRes.rows.length === 0) return products;

    const uidToGroup = new Map<string, string>();
    const byGroup = new Map<string, Array<Product & { link_source?: string }>>();
    for (const row of sibRes.rows) {
      const fp = formatProduct(row) as Product & { link_source?: string };
      fp.link_source = String(row.link_source || "auto");
      const gk = String(row.group_key);
      uidToGroup.set(String(row.uid), gk);
      if (!byGroup.has(gk)) byGroup.set(gk, []);
      byGroup.get(gk)!.push(fp);
    }

    // Ordenar ofertas de cada grupo: 1º en stock y con precio > 0, luego menor precio
    for (const [, list] of byGroup) {
      list.sort((a, b) => {
        const aOk = a.is_in_stock > 0 && a.price > 0 ? 1 : 0;
        const bOk = b.is_in_stock > 0 && b.price > 0 ? 1 : 0;
        if (aOk !== bOk) return bOk - aOk;
        const aHasP = a.price > 0 ? 1 : 0;
        const bHasP = b.price > 0 ? 1 : 0;
        if (aHasP !== bHasP) return bHasP - aHasP;
        return a.price - b.price;
      });
    }

    const out: Product[] = [];
    const seenGroups = new Set<string>();

    for (const p of products) {
      const gk = uidToGroup.get(p.uid);
      if (!gk) {
        out.push(p);
        continue;
      }
      const siblings = byGroup.get(gk);
      if (!siblings || siblings.length <= 1) {
        out.push(p);
        continue;
      }

      const offers = siblings.map((s) => ({
        uid: s.uid,
        provider: s.provider,
        id: s.id,
        sku: s.sku,
        name: s.name,
        brand: s.brand,
        price: s.price,
        price_neto: s.price_neto,
        iva_rate: s.iva_rate,
        iva_amount: s.iva_amount,
        is_in_stock: s.is_in_stock,
        permalink: s.permalink,
        image_url: s.image_url,
        source: s.link_source || "auto",
      }));

      if (collapseGroups) {
        if (seenGroups.has(gk)) continue;
        seenGroups.add(gk);
        const best = { ...siblings[0] };
        if (!best.image_url) {
          const withImg = siblings.find((s) => s.image_url);
          if (withImg) best.image_url = withImg.image_url;
        }
        best.group_key = gk;
        best.offers = offers;
        out.push(best);
      } else {
        out.push({
          ...p,
          group_key: gk,
          offers,
        });
      }
    }

    return out;
  } catch (e) {
    // Si product_links aún no existe en algún entorno, devolver productos sin romper
    return products;
  }
}

export async function linkProducts(uidA: string, uidB: string) {
  await ensureMatchSchema();
  if (!uidA || !uidB || uidA === uidB) return { error: "UIDs inválidos" };
  const existing = await client.execute({
    sql: "SELECT uid, group_key, source FROM product_links WHERE uid IN (?, ?) AND source != 'unlinked'",
    args: [uidA, uidB],
  });

  let targetGroup = `manual_${Date.now()}`;
  const groupsToMerge: string[] = [];
  for (const r of existing.rows) {
    const gk = String(r.group_key);
    if (!groupsToMerge.includes(gk)) groupsToMerge.push(gk);
  }
  if (groupsToMerge.length > 0) {
    targetGroup = groupsToMerge[0];
  }

  const stmts: Array<{ sql: string; args: any[] }> = [];
  if (groupsToMerge.length > 1) {
    for (const oldGk of groupsToMerge.slice(1)) {
      stmts.push({
        sql: "UPDATE product_links SET group_key = ?, source = 'manual', updated_at = CURRENT_TIMESTAMP WHERE group_key = ?",
        args: [targetGroup, oldGk],
      });
    }
  }
  for (const u of [uidA, uidB]) {
    stmts.push({
      sql: "INSERT OR REPLACE INTO product_links (uid, group_key, source, updated_at) VALUES (?, ?, 'manual', CURRENT_TIMESTAMP)",
      args: [u, targetGroup],
    });
  }
  const [pairA, pairB] = orderedPair(uidA, uidB);
  stmts.push({
    sql: "DELETE FROM match_rejections WHERE uid_a = ? AND uid_b = ?",
    args: [pairA, pairB],
  });
  await client.batch(stmts, "write");
  clearCatalogCache();
  return { success: true, group_key: targetGroup };
}

export async function unlinkProduct(uid: string, reviewerEmail = "") {
  await ensureMatchSchema();
  if (!uid) return { error: "UID requerido" };

  const curRes = await client.execute({
    sql: "SELECT group_key, source FROM product_links WHERE uid = ? AND source != 'unlinked'",
    args: [uid],
  });
  const oldGroupKey = curRes.rows.length > 0 ? String(curRes.rows[0].group_key) : null;

  const stmts: Array<{ sql: string; args: any[] }> = [];
  if (oldGroupKey) {
    const sibRes = await client.execute({
      sql: "SELECT uid FROM product_links WHERE group_key = ? AND uid != ? AND source != 'unlinked'",
      args: [oldGroupKey, uid],
    });
    const actor = normalizeEmail(reviewerEmail || OWNER_EMAIL);
    for (const r of sibRes.rows) {
      const [a, b] = orderedPair(uid, String(r.uid));
      stmts.push({
        sql: "INSERT OR IGNORE INTO match_rejections (uid_a, uid_b, rejected_by, reason) VALUES (?, ?, ?, 'manual_unlink')",
        args: [a, b, actor],
      });
    }
  }

  stmts.push({
    sql: "INSERT OR REPLACE INTO product_links (uid, group_key, source, updated_at) VALUES (?, ?, 'unlinked', CURRENT_TIMESTAMP)",
    args: [uid, `unlinked_${uid}`],
  });
  await client.batch(stmts, "write");

  if (oldGroupKey) {
    await cleanupSingletonGroup(oldGroupKey, reviewerEmail);
  }
  clearCatalogCache();
  return { success: true };
}

export async function getAllActiveLinks(): Promise<
  Array<{ uid: string; group_key: string; source: string }>
> {
  try {
    const res = await client.execute(
      "SELECT uid, group_key, source FROM product_links WHERE source != 'unlinked'"
    );
    return res.rows.map((r: any) => ({
      uid: String(r.uid),
      group_key: String(r.group_key),
      source: String(r.source || "auto"),
    }));
  } catch (e) {
    return [];
  }
}

export async function getCatalogVersion(): Promise<{
  version: string;
  linksVersion: string;
  count: number;
}> {
  const prodPromise = client.execute(
    "SELECT COUNT(*) as cnt, MAX(updated_at) as max_upd FROM products"
  );
  const linkPromise = (async () => {
    try {
      return await client.execute("SELECT MAX(updated_at) as max_link_upd FROM product_links");
    } catch (e) {
      return null;
    }
  })();

  const [prodRes, linkRes] = await Promise.all([prodPromise, linkPromise]);
  const cnt = prodRes.rows[0]?.cnt;
  const max_upd = prodRes.rows[0]?.max_upd;
  const max_link_upd = linkRes?.rows[0]?.max_link_upd;
  const fallback = new Date().toISOString();

  return {
    version: String(max_upd || fallback),
    linksVersion: String(max_link_upd || max_upd || fallback),
    count: Number(cnt || 0),
  };
}

export async function buildCatalogSnapshot() {
  const [prodRes, links, ver] = await Promise.all([
    client.execute(
      `SELECT ${SEARCH_COLS} FROM products p ORDER BY (p.price > 0) DESC, p.is_in_stock DESC, p.price ASC`
    ),
    getAllActiveLinks(),
    getCatalogVersion(),
  ]);

  const products: Product[] = prodRes.rows.map((row: any) => ({
    ...row,
    ...normalizePricing(row),
  }));

  return {
    version: ver.version,
    linksVersion: ver.linksVersion,
    products,
    links,
  };
}

export async function analyzeCartOptimization(cartId: number) {
  const cart = await getCartDetails(cartId);
  if (!cart || !cart.items.length) {
    return { stockAlerts: [], savingsByProvider: [], consolidations: [] };
  }

  const uids = Array.from(new Set(cart.items.map((i) => i.product_uid).filter(Boolean)));
  if (!uids.length) {
    return { stockAlerts: [], savingsByProvider: [], consolidations: [] };
  }

  const ph = uids.map(() => "?").join(",");
  const curProdsRes = await client.execute({
    sql: `SELECT uid, provider, is_in_stock, price FROM products WHERE uid IN (${ph})`,
    args: uids,
  });
  const stockByUid = new Map<string, number>();
  for (const r of curProdsRes.rows) {
    stockByUid.set(String(r.uid), Number(r.is_in_stock));
  }

  const linkRes = await client.execute({
    sql: `SELECT uid, group_key FROM product_links WHERE uid IN (${ph}) AND source != 'unlinked'`,
    args: uids,
  });

  const uidToGroup = new Map<string, string>();
  const groupKeys = new Set<string>();
  for (const r of linkRes.rows) {
    const gk = String(r.group_key);
    uidToGroup.set(String(r.uid), gk);
    groupKeys.add(gk);
  }

  const groupOffers = new Map<string, Product[]>();
  if (groupKeys.size > 0) {
    const gkArr = Array.from(groupKeys);
    const gkPh = gkArr.map(() => "?").join(",");
    const sibRes = await client.execute({
      sql: `
        SELECT p.*, pl.group_key
        FROM products p
        JOIN product_links pl ON p.uid = pl.uid
        WHERE pl.group_key IN (${gkPh}) AND pl.source != 'unlinked'
      `,
      args: gkArr,
    });
    for (const row of sibRes.rows) {
      const gk = String(row.group_key);
      if (!groupOffers.has(gk)) groupOffers.set(gk, []);
      groupOffers.get(gk)!.push(formatProduct(row));
    }
  }

  // 1. Alertas de sin stock con alternativa disponible en otro proveedor
  const stockAlerts: any[] = [];
  for (const item of cart.items) {
    const inStock = stockByUid.get(item.product_uid) ?? 1;
    if (inStock === 0) {
      const gk = uidToGroup.get(item.product_uid);
      const alts = (gk ? groupOffers.get(gk) || [] : []).filter(
        (o) => o.uid !== item.product_uid && o.is_in_stock > 0 && o.price > 0
      );
      alts.sort((a, b) => a.price - b.price);
      if (alts.length > 0) {
        const best = alts[0];
        stockAlerts.push({
          itemId: item.id,
          name: item.name,
          quantity: item.quantity,
          fromProvider: item.provider,
          fromPrice: item.price,
          toProvider: best.provider,
          toPrice: best.price,
          toUid: best.uid,
          toProductId: best.id,
          toSku: best.sku,
          toName: best.name,
          toImageUrl: best.image_url || item.image_url,
          toPermalink: best.permalink,
        });
      }
    }
  }

  // 2. Ahorro agrupado por proveedor destino
  const byTargetProv = new Map<string, { targetProvider: string; totalSaving: number; swaps: any[] }>();
  for (const item of cart.items) {
    const gk = uidToGroup.get(item.product_uid);
    if (!gk) continue;
    const alts = (groupOffers.get(gk) || []).filter(
      (o) => o.provider !== item.provider && o.is_in_stock > 0 && o.price > 0 && o.price < item.price
    );
    for (const alt of alts) {
      const saving = (item.price - alt.price) * item.quantity;
      if (saving <= 0) continue;
      if (!byTargetProv.has(alt.provider)) {
        byTargetProv.set(alt.provider, { targetProvider: alt.provider, totalSaving: 0, swaps: [] });
      }
      const bucket = byTargetProv.get(alt.provider)!;
      bucket.totalSaving += saving;
      bucket.swaps.push({
        itemId: item.id,
        quantity: item.quantity,
        fromProvider: item.provider,
        fromName: item.name,
        fromPrice: item.price,
        toProvider: alt.provider,
        toUid: alt.uid,
        toProductId: alt.id,
        toSku: alt.sku,
        toName: alt.name,
        toPrice: alt.price,
        toImageUrl: alt.image_url || item.image_url,
        toPermalink: alt.permalink,
        saving,
      });
    }
  }
  const savingsByProvider = Array.from(byTargetProv.values()).sort((a, b) => b.totalSaving - a.totalSaving);

  // 3. Consolidación logística (pasar ítems sueltos de otros proveedores a un proveedor que ya tenés en el carrito)
  const cartProviders = Array.from(new Set(cart.items.map((i) => i.provider)));
  const consolidations: any[] = [];
  if (cartProviders.length > 1) {
    for (const targetProv of cartProviders) {
      const otherItems = cart.items.filter((i) => i.provider !== targetProv);
      const moves: any[] = [];
      let priceDelta = 0;
      for (const item of otherItems) {
        const gk = uidToGroup.get(item.product_uid);
        if (!gk) continue;
        const match = (groupOffers.get(gk) || []).find(
          (o) => o.provider === targetProv && o.is_in_stock > 0 && o.price > 0
        );
        if (match) {
          const diff = (match.price - item.price) * item.quantity;
          priceDelta += diff;
          moves.push({
            itemId: item.id,
            quantity: item.quantity,
            fromProvider: item.provider,
            fromName: item.name,
            fromPrice: item.price,
            toProvider: match.provider,
            toUid: match.uid,
            toProductId: match.id,
            toSku: match.sku,
            toName: match.name,
            toPrice: match.price,
            toImageUrl: match.image_url || item.image_url,
            toPermalink: match.permalink,
            diff,
          });
        }
      }
      if (moves.length > 0) {
        consolidations.push({
          targetProvider: targetProv,
          movableCount: moves.length,
          totalOtherCount: otherItems.length,
          priceDelta,
          moves,
        });
      }
    }
  }

  return { stockAlerts, savingsByProvider, consolidations };
}

export async function replaceCartItemsBatch(cartId: number, items: any[]) {
  const stmts: Array<{ sql: string; args: any[] }> = [
    { sql: "DELETE FROM cart_items WHERE cart_id = ?", args: [cartId] },
  ];
  for (const it of items) {
    stmts.push({
      sql: `
        INSERT INTO cart_items (
          cart_id, provider, product_uid, product_id, variation_id, name, variant_label,
          sku, price, quantity, image_url, permalink
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: [
        cartId,
        String(it.provider || "Paternal SRL"),
        String(it.product_uid || ""),
        Number(it.product_id || 0),
        it.variation_id ? Number(it.variation_id) : null,
        String(it.name || ""),
        String(it.variant_label || ""),
        String(it.sku || ""),
        Number(it.price || 0),
        Number(it.quantity || 1),
        String(it.image_url || ""),
        String(it.permalink || ""),
      ],
    });
  }
  stmts.push({ sql: "UPDATE carts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?", args: [cartId] });
  await client.batch(stmts, "write");
  return getCartDetails(cartId);
}

// ------------------- Carts Functions (User Scoped) -------------------

export async function listCarts(userId?: string | null) {
  let sql = `
    SELECT c.*, 
           COUNT(i.id) as item_count, 
           COALESCE(SUM(i.price * i.quantity), 0) as total_amount
    FROM carts c
    LEFT JOIN cart_items i ON c.id = i.cart_id
  `;
  const params: any[] = [];

  if (userId) {
    sql += " WHERE c.user_id = ?";
    params.push(userId);
  } else {
    sql += " WHERE c.user_id IS NULL";
  }

  sql += " GROUP BY c.id ORDER BY c.updated_at DESC";

  let res = await client.execute({ sql, args: params });

  // Si no hay ningún carrito para este usuario o sesión anónima, crear uno por defecto
  if (res.rows.length === 0) {
    const defaultName = userId ? "Mi Presupuesto" : "Presupuesto Temporal";
    await createCart(defaultName, userId);
    res = await client.execute({ sql, args: params });
  }

  return res.rows.map((r: any) => ({
    id: Number(r.id),
    name: String(r.name),
    user_id: r.user_id ? String(r.user_id) : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    item_count: Number(r.item_count),
    total_amount: Number(r.total_amount),
  }));
}

export async function createCart(name: string, userId?: string | null) {
  const res = await client.execute({
    sql: "INSERT INTO carts (name, user_id) VALUES (?, ?)",
    args: [name.trim(), userId || null],
  });
  const cartId = Number(res.lastInsertRowid);
  return { id: cartId, name: name.trim(), user_id: userId || null, item_count: 0, total_amount: 0 };
}

export async function getCartOwner(cartId: number): Promise<string | null | undefined> {
  const res = await client.execute({ sql: "SELECT user_id FROM carts WHERE id = ?", args: [cartId] });
  if (res.rows.length === 0) return undefined;
  return res.rows[0].user_id ? String(res.rows[0].user_id) : null;
}

// Si se borra el último carrito, listCarts() crea uno vacío automáticamente.
export async function deleteCart(cartId: number) {
  await client.batch(
    [
      { sql: "DELETE FROM cart_items WHERE cart_id = ?", args: [cartId] },
      { sql: "DELETE FROM carts WHERE id = ?", args: [cartId] },
    ],
    "write"
  );
  return true;
}

export async function deleteUserCarts(userId: string) {
  await client.batch(
    [
      { sql: "DELETE FROM cart_items WHERE cart_id IN (SELECT id FROM carts WHERE user_id = ?)", args: [userId] },
      { sql: "DELETE FROM carts WHERE user_id = ?", args: [userId] },
    ],
    "write"
  );
}

export async function renameCart(cartId: number, newName: string) {
  await client.execute({
    sql: "UPDATE carts SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    args: [newName.trim(), cartId],
  });
  return true;
}

export async function getCartDetails(cartId: number) {
  const cartRes = await client.execute({
    sql: "SELECT * FROM carts WHERE id = ?",
    args: [cartId],
  });
  if (cartRes.rows.length === 0) return null;
  const cart: any = cartRes.rows[0];

  const itemsRes = await client.execute({
    sql: "SELECT * FROM cart_items WHERE cart_id = ? ORDER BY id DESC",
    args: [cartId],
  });

  const items = itemsRes.rows.map((r: any) => ({
    id: Number(r.id),
    cart_id: Number(r.cart_id),
    provider: String(r.provider || "Paternal SRL"),
    product_uid: String(r.product_uid || ""),
    product_id: Number(r.product_id),
    variation_id: r.variation_id ? Number(r.variation_id) : null,
    name: String(r.name),
    variant_label: String(r.variant_label || ""),
    sku: String(r.sku || ""),
    price: Number(r.price),
    quantity: Number(r.quantity),
    image_url: String(r.image_url || ""),
    permalink: String(r.permalink || ""),
    created_at: String(r.created_at),
  }));

  const totalAmount = items.reduce((acc, i) => acc + i.price * i.quantity, 0);

  return {
    id: Number(cart.id),
    name: String(cart.name),
    user_id: cart.user_id ? String(cart.user_id) : null,
    created_at: String(cart.created_at),
    updated_at: String(cart.updated_at),
    items,
    total_amount: totalAmount,
  };
}

export async function addOrUpdateCartItem(cartId: number, itemData: any) {
  const productUid = itemData.product_uid || `${String(itemData.provider || "paternal").toLowerCase()}_${itemData.product_id}`;
  const variationId = itemData.variation_id ? Number(itemData.variation_id) : null;
  const provider = itemData.provider || "Paternal SRL";
  const quantity = Number(itemData.quantity || 1);

  const existingRes = await client.execute({
    sql: `
      SELECT id, quantity FROM cart_items 
      WHERE cart_id = ? AND product_uid = ? AND (variation_id = ? OR (variation_id IS NULL AND ? IS NULL))
    `,
    args: [cartId, productUid, variationId, variationId],
  });

  if (existingRes.rows.length > 0) {
    const existing = existingRes.rows[0];
    const newQty = Number(existing.quantity) + quantity;
    if (newQty <= 0) {
      await client.execute({
        sql: "DELETE FROM cart_items WHERE id = ?",
        args: [Number(existing.id)],
      });
    } else {
      await client.execute({
        sql: "UPDATE cart_items SET quantity = ? WHERE id = ?",
        args: [newQty, Number(existing.id)],
      });
    }
  } else {
    if (quantity > 0) {
      await client.execute({
        sql: `
          INSERT INTO cart_items (
            cart_id, provider, product_uid, product_id, variation_id, name, variant_label, 
            sku, price, quantity, image_url, permalink
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        args: [
          cartId,
          provider,
          productUid,
          Number(itemData.product_id || 0),
          variationId,
          String(itemData.name || ""),
          String(itemData.variant_label || ""),
          String(itemData.sku || ""),
          Number(itemData.price || 0),
          quantity,
          String(itemData.image_url || ""),
          String(itemData.permalink || ""),
        ],
      });
    }
  }

  await client.execute({
    sql: "UPDATE carts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    args: [cartId],
  });

  return getCartDetails(cartId);
}

export async function updateCartItemQty(cartId: number, itemId: number, delta: number) {
  const existingRes = await client.execute({
    sql: "SELECT id, quantity FROM cart_items WHERE cart_id = ? AND id = ?",
    args: [cartId, itemId],
  });
  if (existingRes.rows.length > 0) {
    const existing = existingRes.rows[0];
    const newQty = Number(existing.quantity) + delta;
    if (newQty <= 0) {
      await client.execute({
        sql: "DELETE FROM cart_items WHERE id = ?",
        args: [itemId],
      });
    } else {
      await client.execute({
        sql: "UPDATE cart_items SET quantity = ? WHERE id = ?",
        args: [newQty, itemId],
      });
    }
    await client.execute({
      sql: "UPDATE carts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      args: [cartId],
    });
  }
  return getCartDetails(cartId);
}

export async function removeCartItem(cartId: number, itemId: number) {
  await client.execute({
    sql: "DELETE FROM cart_items WHERE cart_id = ? AND id = ?",
    args: [cartId, itemId],
  });
  await client.execute({
    sql: "UPDATE carts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    args: [cartId],
  });
  return getCartDetails(cartId);
}

export async function clearCart(cartId: number) {
  await client.execute({
    sql: "DELETE FROM cart_items WHERE cart_id = ?",
    args: [cartId],
  });
  await client.execute({
    sql: "UPDATE carts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    args: [cartId],
  });
  return getCartDetails(cartId);
}

// ------------------- Matching, Review & Permissions Functions -------------------

export const OWNER_EMAIL = "eugenioazurmendi@gmail.com";

let matchSchemaPromise: Promise<void> | null = null;

export async function ensureMatchSchema(): Promise<void> {
  if (matchSchemaPromise) return matchSchemaPromise;
  matchSchemaPromise = (async () => {
    await client.batch(
      [
        `CREATE TABLE IF NOT EXISTS product_links (
          uid TEXT PRIMARY KEY,
          group_key TEXT NOT NULL,
          source TEXT DEFAULT 'auto',
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE INDEX IF NOT EXISTS idx_product_links_group ON product_links(group_key)`,
        `CREATE TABLE IF NOT EXISTS match_reviewers (
          email TEXT PRIMARY KEY,
          role TEXT NOT NULL DEFAULT 'reviewer',
          added_by TEXT DEFAULT 'system',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        {
          sql: `INSERT OR IGNORE INTO match_reviewers (email, role, added_by) VALUES (?, 'owner', 'system')`,
          args: [OWNER_EMAIL],
        },
        `CREATE TABLE IF NOT EXISTS match_candidates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_key TEXT NOT NULL UNIQUE,
          tier TEXT NOT NULL,
          score REAL NOT NULL,
          brand TEXT DEFAULT '',
          family TEXT DEFAULT '',
          presentation TEXT DEFAULT '',
          canonical_name TEXT NOT NULL,
          match_reason TEXT DEFAULT '',
          via_unit_conversion INTEGER DEFAULT 0,
          price_diff_pct REAL DEFAULT 0.0,
          evidence_json TEXT DEFAULT '{}',
          uids_json TEXT NOT NULL,
          providers_count INTEGER NOT NULL DEFAULT 2,
          status TEXT NOT NULL DEFAULT 'pending',
          reviewed_by TEXT,
          reviewed_at DATETIME,
          approved_group_key TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE INDEX IF NOT EXISTS idx_match_candidates_status_tier ON match_candidates(status, tier, score DESC)`,
        `CREATE INDEX IF NOT EXISTS idx_match_candidates_brand ON match_candidates(brand)`,
        `CREATE TABLE IF NOT EXISTS match_rejections (
          uid_a TEXT NOT NULL,
          uid_b TEXT NOT NULL,
          rejected_by TEXT DEFAULT '',
          reason TEXT DEFAULT '',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (uid_a, uid_b)
        )`,
      ],
      "write"
    );
  })().catch((err) => {
    matchSchemaPromise = null;
    throw err;
  });
  return matchSchemaPromise;
}

function normalizeEmail(email: string): string {
  return String(email || "").trim().toLowerCase();
}

function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

async function sha1Hex16(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

async function fetchProductsMapByUids(uids: string[]): Promise<Map<string, Product>> {
  const map = new Map<string, Product>();
  const unique = Array.from(new Set(uids.filter(Boolean)));
  for (let i = 0; i < unique.length; i += 400) {
    const chunk = unique.slice(i, i + 400);
    const placeholders = chunk.map(() => "?").join(", ");
    const res = await client.execute({
      sql: `SELECT ${SEARCH_COLS} FROM products p WHERE p.uid IN (${placeholders})`,
      args: chunk,
    });
    for (const row of res.rows) {
      const p = formatProduct(row);
      map.set(p.uid, p);
    }
  }
  return map;
}

function computeMinMaxSpread(items: Product[]) {
  const validPrices = items.map((i) => i.price).filter((p) => p > 0);
  const min_price = validPrices.length ? Math.min(...validPrices) : 0;
  const max_price = validPrices.length ? Math.max(...validPrices) : 0;
  const spread_pct =
    min_price > 0 && max_price > min_price
      ? Math.round(((max_price - min_price) / max_price) * 1000) / 10
      : 0;
  return { min_price, max_price, spread_pct };
}

function sortGroupItems(a: Product, b: Product): number {
  const aOk = a.is_in_stock > 0 && a.price > 0 ? 1 : 0;
  const bOk = b.is_in_stock > 0 && b.price > 0 ? 1 : 0;
  if (aOk !== bOk) return bOk - aOk;
  const aHasP = a.price > 0 ? 1 : 0;
  const bHasP = b.price > 0 ? 1 : 0;
  if (aHasP !== bHasP) return bHasP - aHasP;
  return a.price - b.price || a.provider.localeCompare(b.provider);
}

async function cleanupSingletonGroup(groupKey: string, reviewerEmail = ""): Promise<boolean> {
  if (!groupKey) return false;
  const res = await client.execute({
    sql: "SELECT uid FROM product_links WHERE group_key = ? AND source != 'unlinked'",
    args: [groupKey],
  });
  if (res.rows.length < 2) {
    const stmts: Array<{ sql: string; args: any[] }> = [
      {
        sql: "DELETE FROM product_links WHERE group_key = ? AND source != 'unlinked'",
        args: [groupKey],
      },
    ];
    if (reviewerEmail) {
      stmts.push({
        sql: `UPDATE match_candidates
              SET status = CASE WHEN status = 'approved' THEN 'rejected' ELSE status END,
                  reviewed_by = COALESCE(reviewed_by, ?),
                  reviewed_at = COALESCE(reviewed_at, CURRENT_TIMESTAMP),
                  approved_group_key = NULL,
                  updated_at = CURRENT_TIMESTAMP
              WHERE approved_group_key = ?`,
        args: [normalizeEmail(reviewerEmail), groupKey],
      });
    } else {
      stmts.push({
        sql: `UPDATE match_candidates
              SET approved_group_key = NULL,
                  updated_at = CURRENT_TIMESTAMP
              WHERE approved_group_key = ?`,
        args: [groupKey],
      });
    }
    await client.batch(stmts, "write");
    return true;
  }
  return false;
}

export async function getReviewer(email: string) {
  await ensureMatchSchema();
  const norm = normalizeEmail(email);
  if (!norm) return null;
  const res = await client.execute({
    sql: "SELECT email, role, added_by, created_at FROM match_reviewers WHERE LOWER(email) = ?",
    args: [norm],
  });
  if (res.rows.length === 0) return null;
  const r: any = res.rows[0];
  return {
    email: String(r.email),
    role: String(r.role) as "owner" | "reviewer",
    added_by: String(r.added_by || ""),
    created_at: String(r.created_at || ""),
  };
}

export async function listReviewers() {
  await ensureMatchSchema();
  const res = await client.execute(
    "SELECT email, role, added_by, created_at FROM match_reviewers ORDER BY CASE WHEN role = 'owner' THEN 0 ELSE 1 END, created_at ASC"
  );
  return res.rows.map((r: any) => ({
    email: String(r.email),
    role: String(r.role),
    added_by: String(r.added_by || ""),
    created_at: String(r.created_at || ""),
  }));
}

export async function addReviewer(email: string, addedBy: string) {
  await ensureMatchSchema();
  const norm = normalizeEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) {
    throw new Error("Email inválido");
  }
  await client.execute({
    sql: `
      INSERT INTO match_reviewers (email, role, added_by)
      VALUES (?, 'reviewer', ?)
      ON CONFLICT(email) DO UPDATE SET
        added_by = CASE WHEN match_reviewers.role = 'owner' THEN match_reviewers.added_by ELSE excluded.added_by END
    `,
    args: [norm, normalizeEmail(addedBy)],
  });
  return getReviewer(norm);
}

export async function removeReviewer(email: string): Promise<{ ok: boolean; reason?: string }> {
  await ensureMatchSchema();
  const norm = normalizeEmail(email);
  const existing = await getReviewer(norm);
  if (!existing) return { ok: false, reason: "Revisor no encontrado" };
  if (existing.role === "owner" || norm === OWNER_EMAIL) {
    return { ok: false, reason: "No se puede revocar al propietario principal" };
  }
  await client.execute({
    sql: "DELETE FROM match_reviewers WHERE LOWER(email) = ?",
    args: [norm],
  });
  return { ok: true };
}

export async function getMatchStatusForUser(email?: string | null) {
  await ensureMatchSchema();
  const norm = email ? normalizeEmail(email) : null;
  const reviewer = norm ? await getReviewer(norm) : null;
  if (!reviewer) {
    return {
      isReviewer: false,
      isOwner: false,
      role: null,
      email: norm,
      pendingCount: 0,
      pendingTierA: 0,
      pendingTierB: 0,
      confirmedGroupsCount: 0,
    };
  }

  const [candRes, groupsRes] = await Promise.all([
    client.execute(`
      SELECT
        COUNT(*) as pending_count,
        SUM(CASE WHEN tier = 'A' THEN 1 ELSE 0 END) as tier_a,
        SUM(CASE WHEN tier = 'B' THEN 1 ELSE 0 END) as tier_b
      FROM match_candidates
      WHERE status = 'pending'
    `),
    client.execute(`
      SELECT COUNT(*) as cnt FROM (
        SELECT group_key FROM product_links WHERE source != 'unlinked' GROUP BY group_key HAVING COUNT(*) >= 2
      )
    `),
  ]);

  const cRow: any = candRes.rows[0] || {};
  const gRow: any = groupsRes.rows[0] || {};
  return {
    isReviewer: true,
    isOwner: reviewer.role === "owner",
    role: reviewer.role,
    email: reviewer.email,
    pendingCount: Number(cRow.pending_count || 0),
    pendingTierA: Number(cRow.tier_a || 0),
    pendingTierB: Number(cRow.tier_b || 0),
    confirmedGroupsCount: Number(gRow.cnt || 0),
  };
}

export async function getCandidatesSummary() {
  await ensureMatchSchema();
  const [statusRes, groupsRes, brandsRes] = await Promise.all([
    client.execute(`
      SELECT status, tier, COUNT(*) as cnt
      FROM match_candidates
      GROUP BY status, tier
    `),
    client.execute(`
      SELECT COUNT(*) as cnt FROM (
        SELECT group_key FROM product_links WHERE source != 'unlinked' GROUP BY group_key HAVING COUNT(*) >= 2
      )
    `),
    client.execute(`
      SELECT brand, COUNT(*) as cnt
      FROM match_candidates
      WHERE status = 'pending' AND brand != ''
      GROUP BY brand
      ORDER BY cnt DESC
      LIMIT 35
    `),
  ]);

  let pending = 0;
  let pendingTierA = 0;
  let pendingTierB = 0;
  let approved = 0;
  let rejected = 0;
  for (const r of statusRes.rows as any[]) {
    const st = String(r.status);
    const tr = String(r.tier);
    const cnt = Number(r.cnt || 0);
    if (st === "pending") {
      pending += cnt;
      if (tr === "A") pendingTierA += cnt;
      if (tr === "B") pendingTierB += cnt;
    } else if (st === "approved") {
      approved += cnt;
    } else if (st === "rejected") {
      rejected += cnt;
    }
  }

  return {
    pending,
    pendingTierA,
    pendingTierB,
    approved,
    rejected,
    confirmedGroups: Number((groupsRes.rows[0] as any)?.cnt || 0),
    topBrands: brandsRes.rows.map((r: any) => ({
      brand: String(r.brand),
      count: Number(r.cnt || 0),
    })),
  };
}

export interface ListCandidatesFilters {
  status?: string;
  tier?: string;
  brand?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export async function listMatchCandidates(filters: ListCandidatesFilters = {}) {
  await ensureMatchSchema();
  const status = (filters.status || "pending").trim();
  const tier = (filters.tier || "").trim().toUpperCase();
  const brand = (filters.brand || "").trim().toUpperCase();
  const search = (filters.search || "").trim();
  const limit = Math.min(Math.max(Number(filters.limit || 20), 1), 100);
  const offset = Math.max(Number(filters.offset || 0), 0);

  let where = "WHERE 1=1";
  const args: any[] = [];
  if (status && status !== "all") {
    where += " AND mc.status = ?";
    args.push(status);
  }
  if (tier === "A" || tier === "B") {
    where += " AND mc.tier = ?";
    args.push(tier);
  }
  if (brand) {
    where += " AND UPPER(mc.brand) = ?";
    args.push(brand);
  }
  if (search) {
    where += ` AND (
      mc.canonical_name LIKE ? OR mc.brand LIKE ? OR mc.match_reason LIKE ? OR mc.family LIKE ?
      OR EXISTS (
        SELECT 1 FROM products pq
        WHERE mc.uids_json LIKE '%' || pq.uid || '%'
          AND (pq.name LIKE ? OR pq.sku LIKE ?)
      )
    )`;
    const like = `%${search}%`;
    args.push(like, like, like, like, like, like);
  }

  const orderBy =
    status === "approved" || status === "rejected"
      ? "mc.reviewed_at DESC, mc.id DESC"
      : "CASE WHEN mc.tier = 'A' THEN 0 ELSE 1 END, mc.providers_count DESC, mc.score DESC, mc.price_diff_pct DESC, mc.id ASC";

  const [countRes, rowsRes] = await Promise.all([
    client.execute({ sql: `SELECT COUNT(*) as cnt FROM match_candidates mc ${where}`, args }),
    client.execute({
      sql: `SELECT mc.* FROM match_candidates mc ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    }),
  ]);

  const total = Number((countRes.rows[0] as any)?.cnt || 0);
  const allUids: string[] = [];
  const parsed = rowsRes.rows.map((r: any) => {
    const uids: string[] = JSON.parse(String(r.uids_json || "[]"));
    allUids.push(...uids);
    return { r, uids };
  });

  const prodMap = await fetchProductsMapByUids(allUids);

  const candidates = parsed.map(({ r, uids }) => {
    const items = uids
      .map((u) => prodMap.get(u))
      .filter((p): p is Product => Boolean(p))
      .sort(sortGroupItems);
    const { min_price, max_price, spread_pct } = computeMinMaxSpread(items);
    let evidence: any = {};
    try {
      evidence = JSON.parse(String(r.evidence_json || "{}"));
    } catch {
      evidence = {};
    }
    return {
      id: Number(r.id),
      group_key: String(r.group_key),
      tier: String(r.tier),
      score: Number(r.score || 0),
      brand: String(r.brand || ""),
      family: String(r.family || evidence?.family || ""),
      presentation: String(r.presentation || "unitx1"),
      canonical_name: String(r.canonical_name || items[0]?.name || ""),
      match_reason: String(r.match_reason || ""),
      via_unit_conversion: Boolean(Number(r.via_unit_conversion || (evidence?.via_unit_conversion ? 1 : 0))),
      providers_count: Number(r.providers_count || items.length),
      price_diff_pct: Number(r.price_diff_pct || spread_pct),
      min_price,
      max_price,
      spread_pct,
      status: String(r.status),
      reviewed_by: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewed_at: r.reviewed_at ? String(r.reviewed_at) : null,
      approved_group_key: r.approved_group_key ? String(r.approved_group_key) : null,
      items,
    };
  });

  return { total, candidates };
}

export async function approveCandidate(
  candidateId: number,
  reviewerEmail: string,
  selectedUids?: string[]
) {
  await ensureMatchSchema();
  const candRes = await client.execute({
    sql: "SELECT * FROM match_candidates WHERE id = ?",
    args: [candidateId],
  });
  if (candRes.rows.length === 0) {
    throw new Error("Candidato no encontrado");
  }
  const cand: any = candRes.rows[0];
  const originalUids: string[] = JSON.parse(String(cand.uids_json || "[]"));
  const selected =
    Array.isArray(selectedUids) && selectedUids.length > 0
      ? originalUids.filter((u) => selectedUids.includes(u))
      : originalUids;

  if (selected.length < 2) {
    throw new Error("Debes seleccionar al menos 2 productos del candidato para aprobar");
  }

  const prodMap = await fetchProductsMapByUids(originalUids);
  const selectedProds = selected.map((u) => prodMap.get(u)).filter((p): p is Product => Boolean(p));
  if (selectedProds.length < 2) {
    throw new Error("No se encontraron al menos 2 productos válidos en el catálogo");
  }
  const selectedProvs = new Set(selectedProds.map((p) => p.provider));
  if (selectedProvs.size < 2) {
    throw new Error("Los productos seleccionados deben pertenecer a al menos 2 proveedores distintos");
  }

  const phSel = selected.map(() => "?").join(", ");
  const existingLinks = await client.execute({
    sql: `SELECT uid, group_key FROM product_links WHERE uid IN (${phSel}) AND source != 'unlinked'`,
    args: selected,
  });

  const existingGroups: string[] = [];
  for (const r of existingLinks.rows) {
    const gk = String(r.group_key);
    if (!existingGroups.includes(gk)) existingGroups.push(gk);
  }
  const targetGroupKey = existingGroups.length > 0 ? existingGroups[0] : `match_${candidateId}`;
  const actor = normalizeEmail(reviewerEmail);

  const stmts: Array<{ sql: string; args: any[] }> = [];
  if (existingGroups.length > 1) {
    for (const oldGk of existingGroups.slice(1)) {
      stmts.push({
        sql: "UPDATE product_links SET group_key = ?, source = 'manual', updated_at = CURRENT_TIMESTAMP WHERE group_key = ? AND source != 'unlinked'",
        args: [targetGroupKey, oldGk],
      });
    }
  }
  for (const u of selected) {
    stmts.push({
      sql: "INSERT OR REPLACE INTO product_links (uid, group_key, source, updated_at) VALUES (?, ?, 'manual', CURRENT_TIMESTAMP)",
      args: [u, targetGroupKey],
    });
  }
  for (let i = 0; i < selected.length; i++) {
    for (let j = i + 1; j < selected.length; j++) {
      const [a, b] = orderedPair(selected[i], selected[j]);
      stmts.push({
        sql: "DELETE FROM match_rejections WHERE uid_a = ? AND uid_b = ?",
        args: [a, b],
      });
    }
  }

  const selectedSet = new Set(selected);
  const excludedUids = originalUids.filter((u) => !selectedSet.has(u));
  for (const exUid of excludedUids) {
    for (const okUid of selected) {
      const [a, b] = orderedPair(exUid, okUid);
      stmts.push({
        sql: "INSERT OR IGNORE INTO match_rejections (uid_a, uid_b, rejected_by, reason) VALUES (?, ?, ?, 'excluded_during_review')",
        args: [a, b, actor],
      });
    }
  }

  stmts.push({
    sql: `UPDATE match_candidates
          SET status = 'approved',
              reviewed_by = ?,
              reviewed_at = CURRENT_TIMESTAMP,
              approved_group_key = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [actor, targetGroupKey, candidateId],
  });

  await client.batch(stmts, "write");

  // Auto-split: si quedaron >= 2 excluidos de >= 2 proveedores distintos, crear candidato separado
  let splitCandidateId: number | null = null;
  if (excludedUids.length >= 2) {
    const excludedProds = excludedUids
      .map((u) => prodMap.get(u))
      .filter((p): p is Product => Boolean(p));
    const excludedProvs = new Set(excludedProds.map((p) => p.provider));
    if (excludedProvs.size >= 2) {
      const sortedEx = [...excludedUids].sort();
      const splitKey = await sha1Hex16(sortedEx.join("|"));
      const existingSplitRes = await client.execute({
        sql: "SELECT id, status FROM match_candidates WHERE group_key = ?",
        args: [splitKey],
      });
      const { spread_pct } = computeMinMaxSpread(excludedProds);
      const splitCanonicalName =
        [...excludedProds].sort((a, b) => b.name.length - a.name.length || a.uid.localeCompare(b.uid))[0]?.name ||
        String(cand.canonical_name || "");
      const baseReason = String(cand.match_reason || "");
      const splitReason = baseReason.includes("(separado)")
        ? baseReason
        : `${baseReason} (separado)`.trim();

      if (existingSplitRes.rows.length === 0) {
        const insSplit = await client.execute({
          sql: `
            INSERT INTO match_candidates (
              group_key, tier, score, brand, family, presentation,
              canonical_name, match_reason, via_unit_conversion, price_diff_pct,
              evidence_json, uids_json, providers_count, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
          `,
          args: [
            splitKey,
            String(cand.tier || "B"),
            Number(cand.score || 0.85),
            String(cand.brand || ""),
            String(cand.family || ""),
            String(cand.presentation || "unitx1"),
            splitCanonicalName,
            splitReason,
            Number(cand.via_unit_conversion || 0),
            spread_pct,
            String(cand.evidence_json || "{}"),
            JSON.stringify(sortedEx),
            excludedProvs.size,
          ],
        });
        splitCandidateId = Number(insSplit.lastInsertRowid);
      } else {
        const row: any = existingSplitRes.rows[0];
        splitCandidateId = Number(row.id);
        if (String(row.status) !== "pending") {
          await client.execute({
            sql: `UPDATE match_candidates
                  SET status = 'pending', reviewed_by = NULL, reviewed_at = NULL, approved_group_key = NULL, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [splitCandidateId],
          });
        }
      }
    }
  }

  clearCatalogCache();
  return {
    candidateId,
    groupKey: targetGroupKey,
    group: await getConfirmedGroupByKey(targetGroupKey),
    splitCandidateId,
  };
}

export async function approveCandidatesBatch(candidateIds: number[], reviewerEmail: string) {
  await ensureMatchSchema();
  const ids = Array.from(
    new Set(candidateIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))
  ).slice(0, 100);

  let approvedCount = 0;
  const failedIds: Array<{ id: number; error: string }> = [];
  const results: Array<{ candidateId: number; groupKey: string }> = [];

  for (const id of ids) {
    try {
      const res = await approveCandidate(id, reviewerEmail);
      approvedCount++;
      results.push({ candidateId: id, groupKey: res.groupKey });
    } catch (e: any) {
      failedIds.push({ id, error: String(e?.message || e) });
    }
  }

  return { approvedCount, failedIds, results };
}

export async function rejectCandidate(candidateId: number, reviewerEmail: string, reason = "") {
  await ensureMatchSchema();
  const candRes = await client.execute({
    sql: "SELECT * FROM match_candidates WHERE id = ?",
    args: [candidateId],
  });
  if (candRes.rows.length === 0) {
    throw new Error("Candidato no encontrado");
  }
  const cand: any = candRes.rows[0];
  const uids: string[] = JSON.parse(String(cand.uids_json || "[]"));
  const actor = normalizeEmail(reviewerEmail);
  const approvedGk = cand.approved_group_key ? String(cand.approved_group_key) : null;

  const stmts: Array<{ sql: string; args: any[] }> = [];
  if (approvedGk && uids.length > 0) {
    const ph = uids.map(() => "?").join(", ");
    stmts.push({
      sql: `DELETE FROM product_links WHERE group_key = ? AND uid IN (${ph})`,
      args: [approvedGk, ...uids],
    });
  }

  for (let i = 0; i < uids.length; i++) {
    for (let j = i + 1; j < uids.length; j++) {
      const [a, b] = orderedPair(uids[i], uids[j]);
      stmts.push({
        sql: "INSERT OR IGNORE INTO match_rejections (uid_a, uid_b, rejected_by, reason) VALUES (?, ?, ?, ?)",
        args: [a, b, actor, String(reason || "rejected_in_review")],
      });
    }
  }

  stmts.push({
    sql: `UPDATE match_candidates
          SET status = 'rejected',
              approved_group_key = NULL,
              reviewed_by = ?,
              reviewed_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [actor, candidateId],
  });

  await client.batch(stmts, "write");
  if (approvedGk) {
    await cleanupSingletonGroup(approvedGk, actor);
  }
  clearCatalogCache();
  return { candidateId, status: "rejected" };
}

export async function reopenCandidate(candidateId: number, reviewerEmail: string) {
  await ensureMatchSchema();
  const candRes = await client.execute({
    sql: "SELECT * FROM match_candidates WHERE id = ?",
    args: [candidateId],
  });
  if (candRes.rows.length === 0) {
    throw new Error("Candidato no encontrado");
  }
  const cand: any = candRes.rows[0];
  const uids: string[] = JSON.parse(String(cand.uids_json || "[]"));
  const approvedGk = cand.approved_group_key ? String(cand.approved_group_key) : null;

  const stmts: Array<{ sql: string; args: any[] }> = [];
  if (approvedGk && uids.length > 0) {
    const ph = uids.map(() => "?").join(", ");
    stmts.push({
      sql: `DELETE FROM product_links WHERE group_key = ? AND uid IN (${ph})`,
      args: [approvedGk, ...uids],
    });
  }

  for (let i = 0; i < uids.length; i++) {
    for (let j = i + 1; j < uids.length; j++) {
      const [a, b] = orderedPair(uids[i], uids[j]);
      stmts.push({
        sql: "DELETE FROM match_rejections WHERE uid_a = ? AND uid_b = ?",
        args: [a, b],
      });
    }
  }

  stmts.push({
    sql: `UPDATE match_candidates
          SET status = 'pending',
              approved_group_key = NULL,
              reviewed_by = NULL,
              reviewed_at = NULL,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
    args: [candidateId],
  });

  await client.batch(stmts, "write");
  if (approvedGk) {
    await cleanupSingletonGroup(approvedGk);
  }
  clearCatalogCache();
  return { candidateId, status: "pending", reopenedBy: normalizeEmail(reviewerEmail) };
}

export async function getConfirmedGroupByKey(groupKey: string) {
  await ensureMatchSchema();
  if (!groupKey) return null;
  const res = await client.execute({
    sql: `
      SELECT ${SEARCH_COLS}, pl.source as link_source, pl.updated_at as link_updated_at
      FROM product_links pl
      JOIN products p ON p.uid = pl.uid
      WHERE pl.group_key = ? AND pl.source != 'unlinked'
    `,
    args: [groupKey],
  });
  if (res.rows.length < 2) return null;

  const items = res.rows
    .map((r: any) => {
      const fp = formatProduct(r) as Product & { link_source?: string; link_updated_at?: string };
      fp.link_source = String(r.link_source || "auto");
      fp.link_updated_at = String(r.link_updated_at || "");
      return fp;
    })
    .sort(sortGroupItems);

  const { min_price, max_price, spread_pct } = computeMinMaxSpread(items);
  const sources = new Set(items.map((i: any) => i.link_source || "auto"));
  const source = sources.has("manual") ? (sources.size > 1 ? "mixed" : "manual") : "auto";
  const brand = items.find((i) => i.brand)?.brand || "";
  const label = [...items].sort((a, b) => b.name.length - a.name.length)[0]?.name || groupKey;
  const updated_at = items.reduce(
    (latest: string, it: any) => (it.link_updated_at > latest ? it.link_updated_at : latest),
    ""
  );

  return {
    group_key: groupKey,
    label,
    brand,
    source,
    updated_at,
    min_price,
    max_price,
    spread_pct,
    items,
  };
}

export async function listConfirmedGroups(
  filters: { search?: string; brand?: string; source?: string; limit?: number; offset?: number } = {}
) {
  await ensureMatchSchema();
  const search = (filters.search || "").trim();
  const brand = (filters.brand || "").trim().toUpperCase();
  const source = (filters.source || "").trim().toLowerCase();
  const limit = Math.min(Math.max(Number(filters.limit || 20), 1), 100);
  const offset = Math.max(Number(filters.offset || 0), 0);

  let where = "WHERE pl.source != 'unlinked'";
  const args: any[] = [];
  if (brand) {
    where += ` AND pl.group_key IN (
      SELECT DISTINCT plb.group_key FROM product_links plb
      JOIN products pb ON pb.uid = plb.uid
      WHERE plb.source != 'unlinked' AND UPPER(pb.brand) = ?
    )`;
    args.push(brand);
  }
  if (search) {
    where += ` AND pl.group_key IN (
      SELECT DISTINCT pls.group_key FROM product_links pls
      JOIN products ps ON ps.uid = pls.uid
      WHERE pls.source != 'unlinked'
        AND (ps.name LIKE ? OR ps.sku LIKE ? OR ps.brand LIKE ? OR pls.group_key LIKE ?)
    )`;
    const like = `%${search}%`;
    args.push(like, like, like, like);
  }

  let having = "HAVING COUNT(*) >= 2";
  if (source === "manual") {
    having += " AND MAX(CASE WHEN pl.source = 'manual' THEN 1 ELSE 0 END) = 1";
  } else if (source === "auto") {
    having += " AND MAX(CASE WHEN pl.source = 'manual' THEN 1 ELSE 0 END) = 0";
  }

  const groupedSql = `
    SELECT pl.group_key, MAX(pl.updated_at) as max_upd
    FROM product_links pl
    JOIN products p ON p.uid = pl.uid
    ${where}
    GROUP BY pl.group_key
    ${having}
  `;

  const [countRes, keysRes] = await Promise.all([
    client.execute({ sql: `SELECT COUNT(*) as cnt FROM (${groupedSql})`, args }),
    client.execute({
      sql: `${groupedSql} ORDER BY max_upd DESC, pl.group_key ASC LIMIT ? OFFSET ?`,
      args: [...args, limit, offset],
    }),
  ]);

  const total = Number((countRes.rows[0] as any)?.cnt || 0);
  const groupKeys = keysRes.rows.map((r: any) => String(r.group_key));
  const groups: any[] = [];

  if (groupKeys.length > 0) {
    const ph = groupKeys.map(() => "?").join(", ");
    const rowsRes = await client.execute({
      sql: `
        SELECT ${SEARCH_COLS}, pl.group_key, pl.source as link_source, pl.updated_at as link_updated_at
        FROM product_links pl
        JOIN products p ON p.uid = pl.uid
        WHERE pl.group_key IN (${ph}) AND pl.source != 'unlinked'
      `,
      args: groupKeys,
    });
    const byKey = new Map<string, Array<Product & { link_source?: string; link_updated_at?: string }>>();
    for (const r of rowsRes.rows as any[]) {
      const gk = String(r.group_key);
      const fp = formatProduct(r) as Product & { link_source?: string; link_updated_at?: string };
      fp.link_source = String(r.link_source || "auto");
      fp.link_updated_at = String(r.link_updated_at || "");
      const arr = byKey.get(gk) || [];
      arr.push(fp);
      byKey.set(gk, arr);
    }

    for (const gk of groupKeys) {
      const items = (byKey.get(gk) || []).sort(sortGroupItems);
      if (items.length < 2) continue;
      const { min_price, max_price, spread_pct } = computeMinMaxSpread(items);
      const sources = new Set(items.map((i) => i.link_source || "auto"));
      const grpSource = sources.has("manual") ? (sources.size > 1 ? "mixed" : "manual") : "auto";
      const grpBrand = items.find((i) => i.brand)?.brand || "";
      const label = [...items].sort((a, b) => b.name.length - a.name.length)[0]?.name || gk;
      const updated_at = items.reduce(
        (latest, it) => ((it.link_updated_at || "") > latest ? (it.link_updated_at || "") : latest),
        ""
      );
      groups.push({
        group_key: gk,
        label,
        brand: grpBrand,
        source: grpSource,
        updated_at,
        min_price,
        max_price,
        spread_pct,
        items,
      });
    }
  }

  return { total, groups };
}

export async function unlinkProductFromGroup(
  groupKey: string,
  uid: string,
  reviewerEmail: string
) {
  await ensureMatchSchema();
  const rowsRes = await client.execute({
    sql: "SELECT uid, source FROM product_links WHERE group_key = ? AND source != 'unlinked'",
    args: [groupKey],
  });
  const members = rowsRes.rows.map((r: any) => ({ uid: String(r.uid), source: String(r.source || "auto") }));
  if (!members.some((m) => m.uid === uid)) {
    throw new Error("El producto no pertenece a ese grupo");
  }

  const actor = normalizeEmail(reviewerEmail);
  const stmts: Array<{ sql: string; args: any[] }> = [];
  for (const m of members) {
    if (m.uid === uid) continue;
    const [a, b] = orderedPair(uid, m.uid);
    stmts.push({
      sql: "INSERT OR IGNORE INTO match_rejections (uid_a, uid_b, rejected_by, reason) VALUES (?, ?, ?, 'unlinked_from_group')",
      args: [a, b, actor],
    });
  }
  stmts.push({
    sql: "INSERT OR REPLACE INTO product_links (uid, group_key, source, updated_at) VALUES (?, ?, 'unlinked', CURRENT_TIMESTAMP)",
    args: [uid, `unlinked_${uid}`],
  });
  await client.batch(stmts, "write");

  const dissolved = await cleanupSingletonGroup(groupKey, actor);
  clearCatalogCache();
  return {
    dissolved,
    group: dissolved ? null : await getConfirmedGroupByKey(groupKey),
  };
}

export async function dissolveGroup(groupKey: string, reviewerEmail: string) {
  await ensureMatchSchema();
  const rowsRes = await client.execute({
    sql: "SELECT uid, source FROM product_links WHERE group_key = ? AND source != 'unlinked'",
    args: [groupKey],
  });
  if (rowsRes.rows.length === 0) {
    throw new Error("Grupo no encontrado");
  }
  const members = rowsRes.rows.map((r: any) => ({
    uid: String(r.uid),
    source: String(r.source || "auto"),
  }));
  const actor = normalizeEmail(reviewerEmail);

  const stmts: Array<{ sql: string; args: any[] }> = [];
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      const [a, b] = orderedPair(members[i].uid, members[j].uid);
      stmts.push({
        sql: "INSERT OR IGNORE INTO match_rejections (uid_a, uid_b, rejected_by, reason) VALUES (?, ?, ?, 'group_dissolved')",
        args: [a, b, actor],
      });
    }
  }

  for (const m of members) {
    if (m.source === "auto") {
      stmts.push({
        sql: "INSERT OR REPLACE INTO product_links (uid, group_key, source, updated_at) VALUES (?, ?, 'unlinked', CURRENT_TIMESTAMP)",
        args: [m.uid, `unlinked_${m.uid}`],
      });
    } else {
      stmts.push({
        sql: "DELETE FROM product_links WHERE uid = ? AND group_key = ?",
        args: [m.uid, groupKey],
      });
    }
  }

  stmts.push({
    sql: `UPDATE match_candidates
          SET status = 'rejected',
              approved_group_key = NULL,
              reviewed_by = ?,
              reviewed_at = CURRENT_TIMESTAMP,
              updated_at = CURRENT_TIMESTAMP
          WHERE approved_group_key = ?`,
    args: [actor, groupKey],
  });

  await client.batch(stmts, "write");
  clearCatalogCache();
  return { dissolved: true, groupKey };
}
