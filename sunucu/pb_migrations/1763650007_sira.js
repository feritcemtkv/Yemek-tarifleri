/// <reference path="../pb_data/types.d.ts" />
// Elle sıralama: 0 = sıralanmamış (en yeni üstte), 1, 2, 3… = kullanıcının verdiği sıra.
migrate((app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.add(new NumberField({ name: "sira", onlyInt: true }));
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.removeByName("sira");
  app.save(c);
});
