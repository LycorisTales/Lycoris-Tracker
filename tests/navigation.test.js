const test = require("node:test");
const assert = require("node:assert/strict");
const { tracker } = require("./harness.js");

function member(joined) {
  const record = Buffer.alloc(132);
  if (joined) record[0x10] = 0x10;
  return record.toString("hex");
}

test("Ortoroz joining opens the route to Nyx without changing map or flags", () => {
  const api = tracker();
  const state = api.view.state;
  state.map = 785;
  for (const flag of [773, 1013, 1048]) state.flags[flag >>> 5] |= 1 << (flag % 32);
  state.routines[71] = 1;
  state.person_maps[71] = 782;
  for (const id of [12, 33, 53]) state.records[id] = member(true);

  function check(open) {
    assert.equal(api.reachable(782), open);
    assert.equal(api.distances([782]).get(785), open ? 1 : undefined);
    assert.equal(api.available(api.entry(71)), open);
    assert.equal(api.canNavigate({ person: 71 }), open);
  }

  check(false);
  api.applyChange({ records: { 72: member(true) } });
  check(true);
  api.applyChange({ records: { 72: member(false) } });
  check(false);
});

test("replacing all records invalidates decoded bytes and route decisions", () => {
  const api = tracker();
  api.view.state.map = 785;
  assert.equal(api.reachable(782), false);
  assert.equal(api.run("recruited(72)"), false);
  const records = api.view.state.records.slice();
  records[72] = member(true);
  api.applyChange({ records });
  assert.equal(api.run("recruited(72)"), true);
  assert.equal(api.reachable(782), true);
});
