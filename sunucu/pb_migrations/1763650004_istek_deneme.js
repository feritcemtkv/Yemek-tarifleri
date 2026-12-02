/// <reference path="../pb_data/types.d.ts" />
// İşçinin bir isteği kaç kez denediği: işçiyi çökerten bir istek sonsuza dek tekrarlanmasın.
migrate((app) => {
  const c = app.findCollectionByNameOrId("istekler");
  c.fields.add(new NumberField({ name: "deneme", min: 0, onlyInt: true }));
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("istekler");
  c.fields.removeByName("deneme");
  app.save(c);
});
