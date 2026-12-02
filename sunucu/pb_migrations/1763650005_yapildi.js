/// <reference path="../pb_data/types.d.ts" />
// "Yaptım" işareti: tarif denendi mi?
migrate((app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.add(new BoolField({ name: "yapildi" }));
  app.save(c);
}, (app) => {
  const c = app.findCollectionByNameOrId("tarifler");
  c.fields.removeByName("yapildi");
  app.save(c);
});
