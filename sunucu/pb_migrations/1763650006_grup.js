/// <reference path="../pb_data/types.d.ts" />
// Aynı yemeğin farklı tarifleri: "grup" ortak adı, "alternatif" sekmede görünen kısa farkı.
migrate((app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.add(new TextField({ name: "grup", max: 200 }));
  c.fields.add(new TextField({ name: "alternatif", max: 200 }));
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.removeByName("grup");
  c.fields.removeByName("alternatif");
  app.save(c);
});
