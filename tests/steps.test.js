const test = require("node:test");
const assert = require("node:assert/strict");
const { tracker } = require("./harness.js");

// Inspect the readiness classes assigned by the real recruit sheet without
// rendering its map pictures or navigation buttons.
function sheet() {
  const api = tracker();
  api.el = (tag, attrs, ...children) => ({ tag, ...attrs, children });
  api.stepText = () => "";
  api.navButton = () => null;
  api.steps = character => api.recruitDetail(api.entry(character))
    .find(node => node.class === "steps").children.map(step => step.class);
  return api;
}

test("Franklin and Paul wait for a qualifying party member even without a separate wait label", () => {
  const api = sheet();
  for (const id of [49, 103]) {
    api.view.state.party = [1];
    assert.deepEqual(api.steps(id), ["later"]);
    api.view.state.party.push(3);
    assert.deepEqual(api.steps(id), ["now"]);
  }
});

test("Few requires a party member from each of three groups", () => {
  const api = sheet();
  api.view.state.party = [1, 188, 202];
  assert.deepEqual(api.steps(184), ["later"]);
  api.view.state.party.push(216);
  assert.deepEqual(api.steps(184), ["now"]);
});

test("Ricky's herb step waits for the previous talk and any one of the eligible items", () => {
  const api = sheet();
  assert.deepEqual(api.steps(216), ["now", "later", "later"]);
  const record = Buffer.alloc(132);
  record[0x81] = 1;
  api.applyChange({ records: { 216: record.toString("hex") } });
  assert.deepEqual(api.steps(216), ["done", "later", "later"]);
  api.view.state.inventory = [[826, 1, 0]];
  assert.deepEqual(api.steps(216), ["done", "now", "later"]);
});

test("Christoph's time window still checks the characters' spot flags", () => {
  const api = sheet();
  api.view.state.map = 652;
  api.view.state.person_maps[37] = 652;
  assert.equal(api.steps(40)[0], "later");
  const record = Buffer.alloc(132);
  record[0x82] = 0x40;
  api.applyChange({ records: { 37: record.toString("hex"), 40: record.toString("hex") } });
  assert.equal(api.steps(40)[0], "now");
});
