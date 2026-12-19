const test = require("node:test");
const assert = require("node:assert/strict");
const { tracker, state } = require("./harness.js");

// Drive the actual Tauri event listener, without starting a game or webview.
function fixture() {
  let listener;
  const requests = [];
  const styles = new Map();
  const classes = new Set();
  const lines = [];
  const art = new Map();
  const api = tracker({
    __TAURI__: {
      core: { convertFileSrc: path => "art/" + path, invoke: async () => {} },
      event: { listen: async (_, callback) => { listener = callback; } },
    },
    document: {
      documentElement: { style: { setProperty: (key, value) => styles.set(key, value) } },
      body: {
        classList: { add: c => classes.add(c), remove: c => classes.delete(c) },
        style: { setProperty() {}, removeProperty() {} },
      },
      querySelectorAll: selector => selector === ".gl[aria-label]" ? lines : [],
    },
    fetch: async path => {
      requests.push(path);
      const key = path.split("?")[0];
      return { ok: art.has(key), json: () => art.get(key) };
    },
  });
  api.glyphs = () => {};
  api.drawMap = () => {};
  api.drawBattle = () => {};
  api.view.state = null;
  api.connect();

  async function send(kind, data) {
    listener({ payload: { kind, data: JSON.stringify(data) } });
    await new Promise(resolve => setImmediate(resolve));
  }
  return { api, send, requests, styles, classes, lines, art };
}

test("connecting before disc selection loads the artwork on the first game state", async () => {
  const { api, send, requests, styles, classes, art } = fixture();
  await send("hello", { day_ticks: 5184000 });
  await send("state", null);
  assert.equal(api.view.connected, true);
  assert.equal(requests.length, 0);

  art.set("art/names.json", { build: "usa", characters: ["USA"] });
  art.set("art/font.json", { columns: 10, rows: 4 });
  await send("state", state());
  assert.deepEqual(requests.map(url => url.split("?")[0]).sort(),
    ["art/font.json", "art/index.json", "art/names.json"]);
  assert.match(styles.get("--art-back"), /\/opaque\.png/);
  assert.equal(classes.has("glyph-font"), true);
  const old = styles.get("--art-back");
  await send("change", { records: { 45: "00".repeat(132) } });
  assert.equal(styles.get("--art-back"), old);
  assert.equal(requests.length, 3);
});

test("switching discs on a live feed resets names, font, maps and navigation", async () => {
  const { api, send, styles, classes, lines, art } = fixture();
  art.set("art/names.json", { build: "usa", characters: ["USA"] });
  art.set("art/font.json", { columns: 10, rows: 4 });
  await send("hello", {});
  await send("state", state());
  const old = styles.get("--art-back");
  const portrait = api.portraitUrl(1);
  let restored;
  lines.push({ getAttribute: () => " A ", replaceWith: text => { restored = text; } });
  api.view.nav = { person: 71 };
  api.run("reach.lastOpen = 785; walk.key = '785|0'; floors.set(754, {}); plates.set(754, {}); faces.set(1, {});");
  await send("state", null);
  assert.equal(api.view.state, null);
  assert.equal(api.view.connected, true);
  assert.equal(restored, " A ");
  assert.equal(styles.get("--art-back"), "none");
  assert.equal(api.view.nav, null);
  assert.equal(api.run("reach.lastOpen === null && walk.key === null"), true);
  assert.equal(api.run("floors.size + plates.size + faces.size"), 0);

  art.set("art/names.json", { build: "japan", characters: ["Japan"] });
  await send("state", state());
  assert.equal(api.view.names.characters[0], "Japan");
  assert.equal(classes.has("glyph-font"), false);
  assert.equal(api.run("font.metrics"), null);
  assert.notEqual(styles.get("--art-back"), old);
  assert.notEqual(api.portraitUrl(1), portrait);
});

test("late requests from a disconnected game cannot overwrite the next game", async () => {
  const { api, send, art } = fixture();
  let resolveNames, resolveMap, resolveHp;
  art.set("art/names.json", new Promise(resolve => { resolveNames = resolve; }));
  art.set("art/floor/754.json", new Promise(resolve => { resolveMap = resolve; }));
  art.set("art/hp.json", new Promise(resolve => { resolveHp = resolve; }));
  await send("hello", {});
  await send("state", state());
  api.floorOf(754);
  api.loadHpLayout();
  await send("error");
  assert.equal(api.view.connected, false);
  art.set("art/names.json", { build: "japan", characters: ["New"] });
  art.set("art/floor/754.json", { id: 2 });
  art.set("art/hp.json", { id: 2 });
  await send("hello", {});
  await send("state", state());
  api.floorOf(754);
  api.loadHpLayout();
  await new Promise(resolve => setImmediate(resolve));
  resolveNames({ build: "usa", characters: ["Old"] });
  resolveMap({ id: 1 });
  resolveHp({ id: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.view.names.characters[0], "New");
  assert.equal(api.floorOf(754).id, 2);
  assert.equal(api.view.hpLayout.id, 2);
});

test("startup errors replace the waiting message when the app cannot subscribe", async () => {
  const status = { hidden: true, dataset: {} };
  const api = tracker({
    document: { getElementById: () => status },
    __TAURI__: { event: { listen: async () => { throw new Error("Feed subscription failed"); } } },
  });
  api.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Feed subscription failed/);
});
