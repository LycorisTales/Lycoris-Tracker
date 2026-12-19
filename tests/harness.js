// Run the same page code and packaged data as the app, without opening a
// window or connecting to a game. Tests can supply the APIs they exercise.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const web = path.resolve(__dirname, "../web");
const source = fs.readFileSync(path.join(web, "tracker.js"), "utf8").replace(/\nstart\(\);\s*$/, "\n");
const recruits = fs.readFileSync(path.join(web, "data/recruits.json"), "utf8");

function state() {
  return {
    map: 754,
    flags: Array(512).fill(0),
    values: Array(1024).fill(0),
    records: Array(305).fill("00".repeat(132)),
    person_maps: Array(305).fill(0),
    routines: Array(305).fill(0),
    party: [1],
    current_character: 1,
    clock: 0,
    inventory: [],
    actors: [],
    battle: [],
    landscape: [],
    camera: null,
  };
}

function tracker(globals = {}) {
  const api = vm.createContext({ console, performance, requestAnimationFrame: () => 1, ...globals });
  api.run = code => vm.runInContext(code, api);
  api.run(source);
  api.view = api.run("view");
  api.view.data = JSON.parse(recruits);
  api.view.state = state();
  return api;
}

module.exports = { tracker, state };
