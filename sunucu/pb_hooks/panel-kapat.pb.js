/// <reference path="../pb_data/types.d.ts" />
// Yönetim paneli (/_/) ve yönetici (superuser) girişi dışarıdan kapalı.
// Tailscale Funnel, Cloudflare Tunnel ya da başka bir vekil üzerinden gelen istekler bu başlıklardan
// birini taşır. Panel yalnızca Surface'ın kendisinden veya SSH tüneliyle (http://127.0.0.1:8095/_/) açılır.
//
// Yönetici koleksiyonuna adıyla (_superusers, büyük/küçük harf fark etmez) ya da numarasıyla da
// ulaşılabildiği için ikisi de engellenir.
routerUse((e) => {
  const yol = (e.request.url.path || "").toLowerCase();
  const disaridan = !!(e.request.header.get("Cf-Connecting-Ip") || e.request.header.get("X-Forwarded-For") ||
                       e.request.header.get("Tailscale-User-Login") || e.request.header.get("Tailscale-Headers-Info") ||
                       e.request.header.get("Tailscale-Funnel-Request"));
  if (!disaridan) return e.next();

  let yonetici = yol === "/_" || yol.startsWith("/_/") || yol.includes("_superusers") || yol.startsWith("/api/admins");
  if (!yonetici && yol.startsWith("/api/collections/")) {
    const ad = yol.split("/")[3] || "";
    try {
      const k = $app.findCollectionByNameOrId(ad);
      if (k && k.name === "_superusers") yonetici = true;
    } catch (_) { /* böyle bir koleksiyon yok */ }
  }
  if (yonetici) return e.json(403, { message: "Bu sayfa internetten kapalı." });
  return e.next();
});
