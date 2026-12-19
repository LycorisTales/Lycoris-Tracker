// The tracker page: reads the game's Data Feed (/feed), the disc's names
// (/art/names.json) and the recruit rules (data/recruits.json), and shows who
// can be recruited now.
"use strict";

// In the app (Tauri), the game's feed and art come through the app, not the
// web view: art as the `art` link scheme, the feed as `feed` app events.
const app = globalThis.__TAURI__ ?? null;
// The same path may name different pictures on another disc. Give each
// game its own URLs and ignore responses from an earlier game.
let artRound = 0;
function artUrl(path) {
  const url = app ? app.core.convertFileSrc(path, "art") : `art/${path}`;
  return `${url}?source=${artRound}`;
}

async function readArt(path, apply, format = "json") {
  const round = artRound;
  let data = null;
  try {
    const response = await fetch(artUrl(path));
    if (response.ok) data = await response[format]();
  } catch {
    // Missing art falls back to the page's own text and colours.
  }
  if (round === artRound) apply(data);
}

const RECORD = { recruited: 0x10, level: 0x25, guild: 0x55, guildRank: 0x57 };
const PERSONS = 305;

const view = {
  side: "all",
  data: null,
  names: { characters: [], items: [] },
  state: null,
  connected: false,
  tab: "recruits",
  open: null,
  missedSeen: null,
  bytes: new Map(),
};

// ---------------------------------------------------------------- live state

function record(character) {
  let bytes = view.bytes.get(character);
  if (!bytes) {
    const hex = view.state?.records?.[character] ?? "";
    bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    view.bytes.set(character, bytes);
  }
  return bytes;
}

function flag(n) {
  const word = view.state.flags[Math.floor(n / 32)] >>> 0;
  return ((word >>> (n % 32)) & 1) === 1;
}

function flagValue(first, count) {
  let value = 0;
  for (let bit = 0; bit < count; bit++) if (flag(first + bit)) value |= 1 << bit;
  return value;
}

// Recruited: the record's recruit bit, or for someone who only gets a friend
// book entry (Dynas) their `recruited_when` checks.
const recruited = (c) => (record(c)[RECORD.recruited] & 0x10) !== 0 || joinedOtherwise(c);
const level = (c) => record(c)[RECORD.level] ?? 0;
const guildOf = (c) => record(c)[RECORD.guild] ?? 0;
const field = (name) => (name === "map" ? null : parseInt(name.replace("field_", ""), 16));

// A friend book entry: record byte 0x11 bits 3-4 at 1.
const inFriendBook = (c) => ((record(c)[0x11] ?? 0) >> 3 & 3) === 1;

function joinedOtherwise(c) {
  const when = view.data?.recruits.find((r) => r.character === c)?.recruited_when;
  return when != null && when.every((check) => holds(check, c));
}

function recordField(c, name) {
  if (name === "map") return view.state.person_maps[c] ?? 0;
  // A bit range of a byte: `field_11_bits34` is bits 3-4 of byte 0x11.
  const bits = /^field_([0-9a-f]+)_bits(\d)(\d)$/.exec(name);
  if (bits) {
    const byte = record(c)[parseInt(bits[1], 16)] ?? 0;
    return (byte >> Number(bits[2])) & ((1 << (Number(bits[3]) - Number(bits[2]) + 1)) - 1);
  }
  const at = field(name);
  return Number.isFinite(at) ? record(c)[at] ?? 0 : null;
}

function compare(left, op, right) {
  switch (op) {
    case "==": return left === right;
    case "!=": return left !== right;
    case "<": return left < right;
    case "<=": return left <= right;
    case ">": return left > right;
    case ">=": return left >= right;
    default: return false;
  }
}

// Worn: an inventory row of the item with its equipped bit (flags bit 0).
const equipped = (item) => (view.state.inventory ?? []).some(([number, , flags]) => number === item && (flags & 1) !== 0);
// An event value (value[N]) as the game holds it.
const eventValue = (index) => (view.state.values?.[index] ?? 0) | 0;
// How many of the low `count` bits are set.
const bitCount = (value, count) => {
  let n = 0;
  for (let bit = 0; bit < count; bit += 1) n += (value >> bit) & 1;
  return n;
};

function itemCount(item) {
  return (view.state.inventory ?? [])
    .filter(([number]) => number === item)
    .reduce((sum, [, quantity]) => sum + quantity, 0);
}

function route() {
  const [first, count] = view.data.route.flags;
  return flagValue(first, count);
}

const isSplit = () => [view.data.route.human, view.data.route.nonhuman].includes(route());

function gone(c) {
  const path = route();
  const r = view.data.route;
  if (path === r.human) return r.leave_on_human_path.includes(c);
  if (path === r.nonhuman) return r.leave_on_nonhuman_path.includes(c);
  return false;
}

function guildMembers(guild) {
  return view.data.recruits.map((r) => r.character).filter((c) => guildOf(c) === guild);
}

// One check against the live state, for character `self`.
function holds(check, self) {
  const [kind, arg] = Object.entries(check)[0];
  switch (kind) {
    case "flag": return flag(arg);
    case "flag_clear": return !flag(arg);
    case "flag_value": return flagValue(arg[0], arg[1]) === arg[2];
    case "flag_value_min": return flagValue(arg[0], arg[1]) >= arg[2];
    case "flag_value_compare": return compare(flagValue(arg[0], arg[1]), arg[2], arg[3]);
    case "jack_level_vs_own": return view.storyOnly || level(1) >= level(self) + arg;
    case "jack_level_vs": return view.storyOnly || level(1) >= level(arg[0]) + arg[1];
    case "level": return level(arg[0]) >= arg[1];
    case "recruited": return arg.every(recruited);
    case "not_recruited": return arg.every((c) => !recruited(c));
    case "guild_complete":
      return guildMembers(arg).filter((c) => c !== leaderOf(arg)).every(recruited);
    case "missed": return arg.some((c) => missed(entry(c)));
    case "in_party": return view.state.party.includes(arg);
    case "possible": return recruited(arg) || (view.storyOnly ? possible(arg) : availableNow(arg));
    case "reach_map": return reachable(arg);
    case "has_item": return itemCount(arg[0]) >= arg[1];
    case "fewer_items": return itemCount(arg[0]) < arg[1];
    case "lacks_item": return itemCount(arg) === 0;
    case "equipped": return equipped(arg);
    case "spent": return eventValue(arg[0]) >= arg[1];
    case "records_bought": return bitCount(eventValue(arg[0]), arg[1]) >= arg[1];
    case "on_map": return view.state.person_maps[self] === arg;
    case "present": return view.state.map != null && view.state.person_maps[arg] === view.state.map;
    case "record_bit": return (recordField(arg[0], arg[1]) & arg[2]) !== 0;
    case "record_bit_clear": return (recordField(arg[0], arg[1]) & arg[2]) === 0;
    case "record_value": return recordField(arg[0], arg[1]) === arg[2];
    case "record_compare": return compare(recordField(arg[0], arg[1]), arg[2], arg[3]);
    case "routine": return view.ignoreRoutines || view.state.routines[arg[0]] === arg[1];
    case "value": return (view.state.values[arg[0]] >>> 0) === arg[1];
    case "value_not": return (view.state.values[arg[0]] >>> 0) !== arg[1];
    case "all": return arg.every((inner) => holds(inner, self));
    case "any": return arg.some((inner) => holds(inner, self));
    default: return false;
  }
}

const allHold = (checks, self) => checks.every((check) => holds(check, self));

function leaderOf(guild) {
  return guildMembers(guild).find((c) => record(c)[RECORD.guildRank] === 1);
}

function entry(c) {
  return view.data.recruits.find((r) => r.character === c);
}

// Missable now: someone missable only through others (a guild leader whose
// members can be missed) stops being so once none of those still can be,
// and anyone stops once their closing checks can no longer hold.
function stillMissable(r, seen = new Set()) {
  if (!r?.missable) return false;
  // Not yet at risk (an item not yet picked up that could later be sold).
  if (r.missable_from && !allHold(r.missable_from, r.character)) return false;
  // Once flags that stay set rule out every closing check (Gerald after
  // Chains of Fate).
  if (r.safe_when && allHold(r.safe_when, r.character)) return false;
  if (!r.missable_through) return true;
  seen.add(r.character);
  return r.missable_through.some((c) => !seen.has(c) && !recruited(c) && !gone(c)
    && stillMissable(entry(c), seen));
}

function missed(r) {
  // Someone who left at the route split was not missed, whatever else holds.
  if (!r || recruited(r.character) || gone(r.character)) return false;
  return (r.closes ?? []).some((check) => holds(check, r.character));
}

// The maps Jack can walk to: each exit takes its first row whose conditions
// pass, as the game does, and leads on only when that row has a destination
// (otherwise it runs a script, such as a guard turning him back), plus the
// statue warps. The walk starts where he stands. An area left only through
// its events (an optional event's own maps) has no exits of its own: the walk
// then starts from the last map with exits he stood on, or before any, from
// the town room the game starts in (map 754), which the Nonhuman path shuts
// off. Exits can depend on recruitment as well as flags and the starting map.
const TOWN_MAP = 754;
const reach = { key: null, maps: null, lastOpen: null };

function reachable(map) {
  const exits = view.data.exits;
  if (!map || !exits) return true;
  let start = view.state.map;
  if (exits[start]) reach.lastOpen = start;
  else start = reach.lastOpen ?? (route() === view.data.route.nonhuman ? null : TOWN_MAP);
  if (start == null) return true;
  const key = `${start}|${view.state.flags.join(",")}`;
  if (reach.key !== key) {
    const { from, to } = statues();
    const maps = new Set([start]);
    const queue = [start];
    const visit = (destination) => {
      if (destination && !maps.has(destination)) {
        maps.add(destination);
        queue.push(destination);
      }
    };
    while (queue.length) {
      const at = queue.pop();
      const taken = new Set();
      for (const [exit, destination, checks] of exits[at] ?? []) {
        if (taken.has(exit) || !allHold(checks, 0)) continue;
        taken.add(exit);
        visit(destination);
      }
      for (const [n, there] of from) {
        if (there === at) for (const [m, warp] of to) if (m !== n) visit(warp);
      }
    }
    reach.key = key;
    reach.maps = maps;
  }
  return reach.maps.has(map);
}

const STORY_KINDS = new Set(["flag", "flag_clear", "flag_value", "flag_value_min", "flag_value_compare"]);

// A recruit's steps for this point of the story: a step with `when` checks
// shows only while they hold.
function shownSteps(r) {
  return (r.steps ?? []).filter((step) => !step.when || allHold(step.when, r.character));
}

// The step a hand-checked recruit is on: the first not yet done.
function currentStep(r) {
  return shownSteps(r).find((step) => !allHold(step.done, r.character));
}

function available(r) {
  if (r.story || recruited(r.character) || gone(r.character) || missed(r)) return false;
  // Asked whether they are possible at this point of the story, a recruit
  // with `story_gates` answers by those instead (Thanos: every mission he
  // needs offered, not just one on his list now).
  const gates = view.storyOnly && r.story_gates ? r.story_gates : r.gates;
  if (gates.length && !gates.some((gate) => allHold(gate, r.character))) return false;
  // Somewhere Jack cannot get to yet (an area still closed to him): each step
  // whose turn it is must be somewhere he can reach (later steps may lie where
  // the earlier ones open the way), and with no steps, the recruit.
  const now = stepsNow(r);
  if (!view.storyOnly && (now.length ? now.some((step) => !stepReachable(step, r)) : !personReachable(r.character, r))) {
    return false;
  }
  // A guild leader needs every other member first: each one still to recruit
  // must be possible at this point of the story (their story gates and
  // routines; their level and where they stand right now aside).
  const guild = (r.steps ?? []).flatMap((step) => step.done)
    .map((check) => check.guild_complete).find((value) => value != null);
  if (guild != null && !view.storyOnly) {
    view.storyOnly = true;
    const blocked = guildMembers(guild)
      .filter((c) => c !== r.character && !recruited(c) && !gone(c))
      .some((c) => { const member = entry(c); return !member || !available(member); });
    view.storyOnly = false;
    if (blocked) return false;
  }
  // A step that waits on the story (not the time of day or items) waits
  // for it here too.
  const step = currentStep(r);
  const story = (step?.wait ?? []).filter((check) => STORY_KINDS.has(Object.keys(check)[0]));
  return allHold(story, r.character);
}

// Whether one of the places a step names (where someone stands, where Jack
// goes) can be reached; a step naming none can.
// The unfinished steps whose turn it is: those with no unfinished step before
// them (steps marked `any_order` not waiting for each other).
function stepsNow(r) {
  const steps = shownSteps(r);
  const finished = steps.map((step) => allHold(step.done, r.character));
  return steps.filter((step, index) => !finished[index] && !steps.slice(0, index).some((before, at) =>
    !finished[at] && !(step.any_order && before.any_order)));
}

// A step's places, or with none given, where the person it is with stands.
function stepReachable(step, r) {
  const places = [...(step.at ?? []).map(([map]) => map), ...(step.go != null ? [step.go] : [])];
  if (places.length) return places.some(reachable);
  const person = step.talk ?? step.duel ?? step.person ?? step.give?.[0];
  return person == null || personReachable(person, r);
}

// Where someone can be met: the map a recruit joins on when that is fixed,
// else where they stand now or anywhere their daily routine takes them
// (someone indoors where Jack cannot go comes out during the day). While a
// story event runs, someone the game has not placed on any map is not there
// yet (recruits met only through their own event, like Valkyrie, have no map).
function personReachable(c, r) {
  const site = r?.character === c ? r.site_map : null;
  const at = site ?? view.state.person_maps[c];
  const goes = site ? [] : todaysStops(c).map(([, , map]) => map).filter(Boolean);
  return at ? reachable(at) || goes.some(reachable) : storyEvent() === 0;
}

// Whether someone a step needs can be recruited at this point of the story
// (their story gates and routines, as for a guild's members).
const asking = new Set();

function possible(c) {
  const r = entry(c);
  if (!r || asking.has(c)) return false;
  asking.add(c);
  const was = view.storyOnly;
  view.storyOnly = true;
  try {
    return available(r);
  } finally {
    view.storyOnly = was;
    asking.delete(c);
  }
}

// Whether someone a gate needs can be recruited right now (their level,
// routine and place included): a recruit waiting on them is listed only then.
function availableNow(c) {
  const r = entry(c);
  if (!r || asking.has(c)) return false;
  asking.add(c);
  try {
    return available(r);
  } finally {
    asking.delete(c);
  }
}

// ---------------------------------------------------------------- navigation

// Navigation leads to a person (wherever they are, or to their next stop
// while they are on no map) or to a step's places: view.nav is { person } or
// { maps, items }. Reaching their map ends it; the person reached, or the
// field objects that give the step's items, keep a ring on the map until
// Jack leaves it (view.ring).
const STATUE = 2215;
const onMap = (map) => map > 0 && map < 9999;

// Where a person is now, else where their next stop today takes them.
function personMap(c) {
  const now = view.state.person_maps?.[c];
  if (onMap(now)) return now;
  const time = daySeconds();
  return todaysStops(c).find(([from, , map]) => from > time && onMap(map))?.[2] ?? null;
}

function navMaps(target) {
  if (target.person == null) return target.maps;
  const map = personMap(target.person);
  return map ? [map] : [];
}

// The journey pig statues Jack can warp from (working) and to (registered),
// as [point, map].
function statues() {
  const data = view.data.statues;
  if (!data || !allHold(data.needs, 0)) return { from: [], to: [] };
  return {
    from: data.points.filter(([n]) => !flag(4657 + n)),
    to: data.points.filter(([n]) => flag(1599 + n)),
  };
}

// Each map's distance to the nearest target in moves Jack can make: the
// exits he can take (read as reachable() reads them) and statue warps,
// counted back from the targets.
const routes = { key: null, distance: null };

function distances(targets) {
  const key = `${targets.join(",")}|${view.state.flags.join(",")}`;
  if (routes.key === key) return routes.distance;
  const into = new Map();
  const link = (from, to) => {
    if (!into.has(to)) into.set(to, []);
    into.get(to).push(from);
  };
  for (const [from, rows] of Object.entries(view.data.exits ?? {})) {
    const taken = new Set();
    for (const [exit, destination, checks] of rows) {
      if (taken.has(exit) || !allHold(checks, 0)) continue;
      taken.add(exit);
      if (destination) link(Number(from), destination);
    }
  }
  const { from, to } = statues();
  for (const [n, map] of from) for (const [m, there] of to) if (m !== n && map !== there) link(map, there);
  const distance = new Map(targets.map((map) => [map, 0]));
  const queue = [...targets];
  for (let i = 0; i < queue.length; i++) {
    for (const before of into.get(queue[i]) ?? []) {
      if (distance.has(before)) continue;
      distance.set(before, distance.get(queue[i]) + 1);
      queue.push(before);
    }
  }
  routes.key = key;
  routes.distance = distance;
  return distance;
}

// The moves out of Jack's map that lie on a shortest route: whether an
// exit's destination does, and the maps its statue's warps lead on to.
function navNext() {
  if (!view.nav || !view.state) return null;
  const distance = distances(navMaps(view.nav));
  const here = distance.get(view.state.map);
  if (!here) return null;
  const next = (map) => distance.get(map) === here - 1;
  const { from, to } = statues();
  const statue = from.find(([, map]) => map === view.state.map);
  return {
    exit: next,
    warps: statue ? to.filter(([m, map]) => m !== statue[0] && next(map)).map(([, map]) => map) : [],
  };
}

function canNavigate(target) {
  if (!view.state || storyEvent()) return false;
  if (target.person != null && view.state.party.includes(target.person)) return false;
  const maps = navMaps(target);
  if (!maps.length || (target.person == null && !target.items?.length && maps.includes(view.state.map))) return false;
  return distances(maps).has(view.state.map);
}

// Ended by a story event, by reaching the target's map, or once no route
// leads there.
function updateNav() {
  if (view.ring && (view.state.map !== view.ring.map || storyEvent())) view.ring = null;
  const nav = view.nav;
  if (!nav) return;
  const maps = navMaps(nav);
  if (storyEvent() || !maps.length) {
    view.nav = null;
  } else if (maps.includes(view.state.map)) {
    view.nav = null;
    const ringed = nav.person != null ? [nav.person]
      : (nav.items ?? []).flatMap((item) => view.data.item_objects?.[item] ?? []);
    const spots = (nav.items ?? []).length
      ? (view.items?.[view.state.map] ?? []).filter((item) => item.items.some((i) => nav.items.includes(i)))
      : [];
    if (ringed.length || spots.length) view.ring = { actors: ringed, items: spots, map: view.state.map };
  } else if (!distances(maps).has(view.state.map)) {
    view.nav = null;
  }
}

const sameNav = (a, b) => a != null && b != null && a.person === b.person
  && String(a.maps ?? "") === String(b.maps ?? "");

function startNav(target) {
  view.nav = target;
  view.ring = null;
  closeDetail();
  showTab("map");
  redraw();
}

function stopNav() {
  view.nav = null;
  redraw();
}

function navButton(target) {
  if (sameNav(view.nav, target)) return el("button", { class: "nav-button", type: "button", onclick: stopNav }, "Stop");
  if (!canNavigate(target)) return null;
  return el("button", { class: "nav-button", type: "button", onclick: () => startNav(target) }, "Navigate");
}

// Where a step sends Jack: the other person it names (Thanos for a
// mission), else its places (its windows, the map it goes to, or the maps
// its text names), with the items its text names.
const THANOS = 32;

function stepTarget(step, c) {
  const person = step.person ?? step.talk ?? step.duel ?? step.give?.[0]
    ?? (step.mission != null || step.missions ? THANOS : null);
  if (person != null) return person === c ? null : { person };
  const text = step.text ?? "";
  const items = [...text.matchAll(/\{items ([\d,]+)\}/g)].flatMap((found) => found[1].split(",").map(Number));
  let maps = [];
  if (step.go != null) maps = [step.go];
  else if (step.at?.length) maps = openWindows(step).map(([map]) => map);
  else maps = [...text.matchAll(/\{map (\d+)\}/g)].map((found) => Number(found[1]));
  maps = [...new Set(maps)];
  return maps.length ? { maps, items } : null;
}

// The target on the top bar while navigating, under a heading: their
// portrait (none for someone without one) and the map it leads to, then a
// Stop button.
function drawNav() {
  const node = document.getElementById("nav");
  const nav = view.state ? view.nav : null;
  node.hidden = !nav || view.inBattle;
  if (!nav) return;
  const map = navMaps(nav)[0];
  const signature = `${artRound}|${nav.person != null ? portraitUrl(nav.person) : ""}|${map}`;
  if (node.dataset.signature === signature) return;
  node.dataset.signature = signature;
  const card = nav.person != null
    ? el("img", { class: "nav-card", src: portraitUrl(nav.person), alt: "", onerror: (event) => event.target.remove() })
    : null;
  node.replaceChildren(el("div", { class: "nav-heading" }, "Navigating"),
    el("div", { class: "nav-row" }, ...[card, map ? plate(map) : null].filter(Boolean),
      el("button", { class: "nav-button", type: "button", onclick: stopNav }, "Stop")));
  glyphs(node);
}

// ---------------------------------------------------------------- words

const nameOf = (c) => view.names.characters[c] || `#${c}`;
const itemName = (i) => view.names.items[i] || `item ${i}`;
const missionName = (n) => view.names.missions?.[n - 1] || `Thanos mission ${n}`;

// "A", "A or B", "A, B or C".
function orWords(parts) {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} or ${parts.at(-1)}`;
}

// "A", "A and B", "A, B and C".
function joinWords(parts) {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

function list(characters) {
  const names = characters.map(nameOf);
  if (names.length <= 3) return names.join(", ");
  return `${names.length} people: ${names.join(", ")}`;
}

function routeWords(value) {
  return value === view.data.route.human ? "The Human Path"
    : value === view.data.route.nonhuman ? "The Nonhuman Path"
    : "Pre-split";
}

function flagWords(first, count, value, op) {
  if (first === view.data.route.flags[0]) {
    return op === "!=" ? `Not on ${routeWords(value)}` : `On ${routeWords(value)}`;
  }
  if (first >= 7500 && first < 7600 && count === 2) {
    const name = missionName((first - 7500) / 2 + 1);
    if (op === "!=" && value === 0) return `${name} offered`;
    const state = ["not offered", "on the list", "done", "removed"][value];
    return `${name} ${op === "!=" ? "not " : ""}${state}`;
  }
  return null;
}

function words(check, self) {
  const [kind, arg] = Object.entries(check)[0];
  const story = view.data.checkpoints[arg];
  switch (kind) {
    case "flag": return story ?? null;
    case "flag_clear": return story ? `Before: ${story}` : null;
    case "flag_value": return flagWords(arg[0], arg[1], arg[2]);
    case "flag_value_min": return flagWords(arg[0], arg[1], arg[2], ">=");
    case "flag_value_compare": return flagWords(arg[0], arg[1], arg[3], arg[2]);
    // Level 1 or lower always holds: nothing to say.
    case "jack_level_vs_own":
      return level(self) + arg <= 1 ? null
        : `${nameOf(1)} at level ${level(self) + arg} or higher (now ${level(1)})`;
    case "jack_level_vs":
      return level(arg[0]) + arg[1] <= 1 ? null
        : `${nameOf(1)} at level ${level(arg[0]) + arg[1]} or higher (now ${level(1)})`;
    case "level": return arg[1] <= 1 ? null : `${nameOf(arg[0])} at level ${arg[1]} or higher (now ${level(arg[0])})`;
    case "recruited": return `Recruit ${list(arg)}`;
    case "not_recruited": return `${list(arg)} not recruited`;
    case "guild_complete": {
      const others = guildMembers(arg).filter((c) => c !== leaderOf(arg));
      const done = others.filter(recruited).length;
      return `Every other member of ${view.data.guilds[arg] ?? "the guild"} recruited (${done} / ${others.length})`;
    }
    case "missed": return `${list(arg)} missed`;
    case "in_party": return `With ${nameOf(arg)} in your party`;
    case "possible": return words({ recruited: [arg] }, self);
    case "has_item": return `Carry ${arg[1]} × ${itemName(arg[0])} (have ${itemCount(arg[0])})`;
    case "equipped": return `${itemName(arg)} equipped`;
    case "spent":
      return `Spent ${Math.min(eventValue(arg[0]), arg[1]).toLocaleString("en-US")} / ${arg[1].toLocaleString("en-US")} Dagols`;
    case "records_bought": return `Bought ${bitCount(eventValue(arg[0]), arg[1])} / ${arg[1]} records`;
    case "present": return `${nameOf(arg)} nearby`;
    case "record_bit":
      return arg[1] === "field_82" && arg[2] === 64
        ? `${nameOf(arg[0])} at their spot for this (depends on the time of day)`
        : null;
    case "all": {
      const parts = arg.map((inner) => words(inner, self)).filter((text) => text != null);
      return parts.length ? parts.join(" and ") : null;
    }
    // The game's own bookkeeping (quest states, routines, either/ors, maps by
    // number) means nothing to a player: not shown.
    default: return null;
  }
}

const plate = (map) => el("img", { class: "map-name", src: artUrl(`map/${map}.png`), alt: `map ${map}` });
const clock = (seconds) =>
  `${String(Math.floor(seconds / 3600) % 24).padStart(2, "0")}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}`;

// The time of day, in seconds since midnight.
function daySeconds() {
  const day = view.dayTicks ?? 5184000;
  return Math.floor(((view.state.clock >>> 0) % day) / (day / 86400));
}

// Where c's routine list for today puts them: [from, to, map] per stop, in
// seconds of the day (map 0: on no map).
function todaysStops(c) {
  const moves = view.data.schedules?.[c]?.[view.state.routines[c]] ?? [];
  return moves.map(([from, map], index) => [from, moves[index + 1]?.[0] ?? 86400, map]);
}

// A map's name picture by its bytes: an area's rooms share one name, and so
// one picture. Until it has loaded, the map's own number stands in; the open
// sheet is drawn again once it has.
const plateKeys = new Map();

function plateKey(map) {
  if (!plateKeys.has(map)) {
    plateKeys.set(map, `map ${map}`);
    readArt(`map/${map}.png`, (buffer) => {
      if (!buffer) return;
      let hash = 2166136261;
      for (const byte of new Uint8Array(buffer)) hash = Math.imul(hash ^ byte, 16777619);
      plateKeys.set(map, `${buffer.byteLength}:${hash >>> 0}`);
      if (view.open != null && view.state) openDetail(view.open);
    }, "arrayBuffer");
  }
  return plateKeys.get(map);
}

// Today's stops as rows, one per place (rooms under one name together), the
// ones over greyed and the current one marked; all greyed while a story event
// or the party keeps them from it.
function scheduleList(c) {
  const stops = [];
  let previous = 0;
  for (const [from, to, map] of todaysStops(c)) {
    if (map && previous && plateKey(map) === plateKey(previous)) stops.at(-1)[1] = to;
    else if (map) stops.push([from, to, map]);
    previous = map;
  }
  if (!stops.length) return null;
  const now = daySeconds();
  const held = storyEvent() !== 0 || view.state.party.includes(c);
  const row = ([from, to, map]) => [`${clock(from)}–${clock(to)} `, plate(map)];
  // The stop they are at (or the next one) heads it; opened, the rest of the
  // day follows, then the stops already over.
  const current = stops.find(([, to]) => to > now) ?? stops.at(-1);
  const at = stops.indexOf(current);
  const list = el("details", { class: held ? "schedule held" : "schedule" },
    el("summary", {}, ...row(current)),
    el("ul", {}, ...[...stops.slice(at + 1), ...stops.slice(0, at)].map((stop) =>
      el("li", { class: stop[1] <= now ? "past" : stop[0] <= now ? "now" : "" }, ...row(stop)))));
  list.open = view.scheduleOpen;
  list.addEventListener("toggle", () => { view.scheduleOpen = list.open; });
  return list;
}

// A step's windows on maps Jack can get to (a house he cannot enter is left
// out); all of them while none is open yet.
function openWindows(step) {
  const open = step.at.filter(([map]) => reachable(map));
  return open.length ? open : step.at;
}

// Where and when a step happens: " at [map], 17:10–19:00", one per window;
// a whole-day window has no times.
function placeAndTime(step) {
  const parts = [];
  const windows = openWindows(step);
  windows.forEach(([map, from, to], index) => {
    const same = index > 0 && windows[index - 1][0] === map;
    if (same) parts.push(" / ");
    else {
      if (index) parts.push(" / ");
      parts.push(" at ", plate(map));
      if (step.again && index === 0) parts.push(" again on another day");
      parts.push(", ");
    }
    if (!(from === 0 && to === 86400)) parts.push(`${clock(from)}–${clock(to)}`);
    else parts.pop();
  });
  return parts;
}

// A step's text from its kind (talk, duel, give, ...) and place.
function stepText(step) {
  // Without a place, a step for another day still says so.
  const at = step.at?.length ? placeAndTime(step) : step.again ? [" again on another day"] : [];
  // Hand-written text: {at} takes the step's place and time, {map N} that
  // map's name picture, {items N,...} those items' names ("A, B or C").
  if (step.text) {
    const parts = step.text.split(/(\{at\}|\{map \d+\}|\{items [\d,]+\})/).filter((part) => part !== "")
      .map((part) => {
        if (part === "{at}") return at;
        if (/^\{map \d+\}$/.test(part)) return [plate(Number(part.slice(5, -1)))];
        if (part.startsWith("{items ")) return [orWords(part.slice(7, -1).split(",").map((i) => itemName(Number(i))))];
        return [part];
      });
    return el("span", {}, ...parts.flat());
  }
  if (step.mission != null && step.duel != null) {
    return el("span", {}, `Take ${missionName(step.mission)} from Thanos and win the duel`, ...at);
  }
  if (step.mission != null) return el("span", {}, `Take ${missionName(step.mission)} from Thanos`, ...at);
  if (step.missions) {
    // The ones on his list now; between batches, every one still to finish.
    const state = (n) => flagValue(7500 + 2 * (n - 1), 2);
    const open = step.missions.filter((n) => state(n) === 1);
    const shown = open.length ? open : step.missions.filter((n) => state(n) < 2);
    return `Finish ${joinWords(shown.map(missionName))}`;
  }
  if (step.talk != null) return el("span", {}, `Talk to ${nameOf(step.talk)}`, ...at);
  if (step.duel != null) return el("span", {}, `Talk to ${nameOf(step.duel)}`, ...at, " and win the duel");
  if (step.give) return el("span", {}, `Give ${nameOf(step.give[0])} ${itemName(step.give[1])}`, ...at);
  if (step.go != null) {
    // A go step's windows are on its own map: only their times.
    const times = (step.at ?? []).filter(([, from, to]) => !(from === 0 && to === 86400))
      .map(([, from, to]) => `${clock(from)}–${clock(to)}`);
    return el("span", {}, "Go to ", plate(step.go), ...(times.length ? [`, ${times.join(" / ")}`] : []));
  }
  return "";
}

// ---------------------------------------------------------------- glyphs

// The English disc's own glyphs for page text (art/font.json, art/font.png):
// each glyph is a 32-texel cell drawn at half width, one em tall, placed by
// its spacing-table advance. A character the font lacks keeps the page font.
const font = { metrics: null };

function loadFont() {
  if (view.names.build !== "usa") return;
  readArt("font.json", (metrics) => {
    if (!metrics) return;
    font.metrics = metrics;
    document.body.classList.add("glyph-font");
    const { columns, rows } = font.metrics;
    document.body.style.setProperty("--atlas-size", `${columns * 0.5}em ${rows}em`);
    glyphs(document.body);
  });
}

function resetFont() {
  if (!font.metrics) return;
  font.metrics = null;
  document.body.classList.remove("glyph-font");
  document.body.style.removeProperty("--atlas-size");
  for (const line of document.querySelectorAll(".gl[aria-label]")) {
    line.replaceWith(line.getAttribute("aria-label"));
  }
}

function glyphWord(word) {
  const span = el("span", { class: "gw", "aria-hidden": "true" });
  const { glyphs: table, columns, cell } = font.metrics;
  for (const ch of word) {
    const glyph = table[ch];
    if (!glyph) {
      span.append(el("span", { class: "gx" }, ch));
      continue;
    }
    const [index, advance] = glyph;
    const cellBox = el("i");
    cellBox.style.backgroundPosition = `${-(index % columns) * 0.5}em ${-Math.floor(index / columns)}em`;
    const box = el("span", { class: "g" }, cellBox);
    box.style.width = `${(advance / cell) * 0.5}em`;
    span.append(box);
  }
  return span;
}

// Turns the text under `root` into glyphs, once per text node.
function glyphs(root) {
  if (!font.metrics) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node.nodeValue.trim() && !node.parentElement.closest(".gl, script, style, .gx")
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const line = el("span", { class: "gl", "aria-label": text });
    text.split(/(\s+)/).forEach((part) => {
      if (!part) return;
      line.append(/^\s+$/.test(part) ? el("span", { class: "gs" }) : glyphWord(part));
    });
    node.replaceWith(line);
  }
}

// Sets an element's text only when it differs, so its glyphs are not rebuilt.
function setText(node, text) {
  if (node.dataset.text === text) return;
  node.dataset.text = text;
  node.textContent = text;
}

// ---------------------------------------------------------------- drawing

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child != null));
  return node;
}

// The face and name of a record, tagged so a portrait is fetched again only
// when either changes.
function portraitUrl(c) {
  const bytes = record(c);
  let hash = bytes[0x77] ?? 0;
  for (let at = 0x2c; at < 0x4c; at++) hash = (hash * 31 + (bytes[at] ?? 0)) | 0;
  return `${artUrl(`portrait/${c}.png`)}&v=${(hash >>> 0).toString(36)}`;
}

// A character's battle card, tagged so it is fetched again when anything the
// card draws changes: face (worn armour), name, level, skill and rank, ailment.
function cardUrl(c, variant, down) {
  const url = artUrl(`card/${c}/${variant}/${down ? 1 : 0}.png`);
  if (c >= (view.state?.records.length ?? 0)) return url;
  const bytes = record(c);
  let hash = 0;
  for (const at of [0x11, 0x25, 0x54, 0x58, 0x59, 0x77]) hash = (hash * 31 + (bytes[at] ?? 0)) | 0;
  for (let at = 0x2c; at < 0x4c; at++) hash = (hash * 31 + (bytes[at] ?? 0)) | 0;
  return `${url}&v=${(hash >>> 0).toString(36)}`;
}

// Pictures already loaded, by address: redrawing reuses them instead of
// loading them again.
const pictures = new Map();

function picture(src, attributes) {
  let image = pictures.get(src);
  if (!image) {
    image = el("img", attributes);
    image.addEventListener("load", () => image.setAttribute("data-loaded", ""));
    image.src = src;
    if (pictures.size > 600) pictures.clear();
    pictures.set(src, image);
  }
  return image;
}

// Redraws a part of the page only when what it shows has changed.
const shown = new Map();

function changed(part, signature) {
  if (shown.get(part) === signature) return false;
  shown.set(part, signature);
  return true;
}

function card(c) {
  const image = picture(portraitUrl(c), { alt: nameOf(c) });
  image.alt = nameOf(c);
  const button = el("button", {
    class: "card",
    "data-character": c,
    onclick: (event) => {
      if (event.currentTarget.closest(".paused")) showTip(event);
      else openDetail(c);
    },
  },
    image, el("span", { class: "fallback" }, nameOf(c)));
  return button;
}

function groupsOf(recruits) {
  const missable = recruits.filter((r) => stillMissable(r));
  const byGuild = new Map();
  for (const r of recruits.filter((r) => !stillMissable(r))) {
    const guild = guildOf(r.character);
    if (!byGuild.has(guild)) byGuild.set(guild, []);
    byGuild.get(guild).push(r);
  }
  const groups = [];
  if (missable.length) groups.push(["Missable", missable]);
  for (const guild of [...byGuild.keys()].sort((a, b) => a - b)) {
    groups.push([view.data.guilds[guild] ?? "Others", byGuild.get(guild)]);
  }
  return groups;
}

// While a main story event runs, its scripts keep its number in event value
// 3, and every daily routine selection stops early: nobody keeps a routine.
function storyEvent() {
  const value = view.state?.values?.[3] ?? 0;
  return value > 0 && value < 1000 ? value : 0;
}

function drawRecruits() {
  const page = document.getElementById("recruits");
  // During a story event nobody has a routine: the list shows who can be
  // recruited once it ends, greyed out.
  const paused = storyEvent() !== 0;
  let ready;
  if (!paused) {
    ready = view.data.recruits.filter(available);
    view.beforeEvent = ready.map((r) => r.character);
  } else if (view.beforeEvent) {
    // People are moved about while it runs: the list stays as it stood
    // before it began, less anyone recruited or missed since.
    ready = view.beforeEvent.map(entry).filter((r) => !recruited(r.character) && !missed(r) && !gone(r.character));
  } else {
    view.ignoreRoutines = true;
    ready = view.data.recruits.filter(available);
    view.ignoreRoutines = false;
  }
  // Before the split: only those who stay on the path the filter picks.
  if (view.side !== "all" && !isSplit()) {
    const leaving = view.data.route[`leave_on_${view.side}_path`];
    ready = ready.filter((r) => !leaving.includes(r.character));
  }
  const groups = groupsOf(ready);
  const signature = JSON.stringify([view.names.characters.length, paused, view.side, groups.map(([title, members]) =>
    [title, members.map((r) => portraitUrl(r.character))])]);
  if (!changed("recruits", signature)) return;
  page.classList.toggle("paused", paused);
  page.replaceChildren(...groups.map(([title, members]) => el("div", { class: "group" },
    el("h2", {}, title),
    el("div", { class: "cards" }, ...members.map((r) => card(r.character))))));
}

const PAUSED_TIP = "A story event is in progress";

function showTip(event, text = PAUSED_TIP) {
  const tip = document.getElementById("tip");
  tip.replaceChildren(text);
  glyphs(tip);
  tip.style.left = `${event.pageX}px`;
  tip.style.top = `${event.pageY}px`;
  tip.hidden = false;
  // Kept inside the window's width (near an edge on a phone).
  const box = tip.getBoundingClientRect();
  const shift = Math.max(8 - box.left, 0) - Math.max(box.right - (window.innerWidth - 8), 0);
  if (shift) tip.style.left = `${event.pageX + shift}px`;
  clearTimeout(showTip.timer);
  showTip.timer = setTimeout(() => { tip.hidden = true; }, 2500);
}

function drawMissed() {
  const page = document.getElementById("missed");
  const lost = view.data.recruits.filter(missed);
  const tab = document.querySelector('[data-tab="missed"]');
  setText(tab, lost.length ? `Missed (${lost.length})` : "Missed");
  // The tab shows only once someone has been missed.
  tab.hidden = !lost.length;
  if (!lost.length && view.tab === "missed") showTab("recruits");
  // Opens again whenever someone new is missed.
  const opened = view.missedSeen != null && lost.length > view.missedSeen;
  view.missedSeen = lost.length;
  if (opened && view.tab !== "missed") showTab("missed");
  if (!changed("missed", JSON.stringify([view.names.characters.length, lost.map((r) => portraitUrl(r.character))]))) return;
  page.replaceChildren(lost.length
    ? el("div", { class: "group" }, el("h2", {}, "Missed"),
      el("div", { class: "cards" }, ...lost.map((r) => card(r.character))))
    : el("p", { class: "empty" }, "Nobody has been missed."));
}

function drawTop() {
  const connection = document.getElementById("connection");
  const where = document.getElementById("where");
  const counts = document.getElementById("counts");
  const lead = document.getElementById("lead-card");
  if (!view.connected) {
    setText(connection, "Waiting for the game…");
  } else if (!view.state) {
    setText(connection, "No game loaded");
  } else {
    // In game the character card names the current character.
    setText(connection, "");
  }
  connection.hidden = view.connected && view.state != null;
  // In the app, until it reaches the game: how it finds it (Auto, or Manual
  // with an address).
  document.getElementById("address").hidden = !app || view.connected;
  sideFilter();
  if (!view.state) {
    shown.delete("where");
    where.textContent = "";
    drawClock();
    drawNav();
    setText(counts, "");
    lead.removeAttribute("src");
    return;
  }
  const total = view.data.recruits.length;
  // Friend book entries: everyone who ever joined, kept across New Game+.
  const have = view.data.recruits.filter((r) => inFriendBook(r.character)).length;
  if (changed("where", `${view.state.map}`)) {
    where.replaceChildren(...(view.state.map != null
      ? [picture(artUrl(`map/${view.state.map}.png`), { class: "map-name", alt: "" })]
      : []));
  }
  drawClock();
  drawNav();
  setText(counts, `Recruited ${have} / ${total}`);
  counts.hidden = view.tab === "map";
  const url = portraitUrl(view.state.current_character);
  if (lead.getAttribute("src") !== url) lead.src = url;
}

// The time of day, HH:MM; whether it changed.
function drawClock() {
  const node = document.getElementById("clock");
  node.hidden = !view.state || view.inBattle;
  const text = view.state ? clock(daySeconds()) : "";
  if (node.dataset.text === text) return false;
  setText(node, text);
  glyphs(node);
  return true;
}

function draw() {
  if (!view.data) return;
  if (view.state) updateNav();
  drawTop();
  if (!view.state) {
    shown.delete("recruits");
    shown.delete("missed");
    document.getElementById("recruits").replaceChildren();
    document.getElementById("missed").replaceChildren();
    const missedTab = document.querySelector('[data-tab="missed"]');
    missedTab.hidden = true;
    if (view.tab === "missed") showTab("recruits");
    if (view.open != null) closeDetail();
    document.getElementById("tip").hidden = true;
    drawMap();
    return;
  }
  drawRecruits();
  drawMissed();
  // Someone who left at the route split is not shown at all.
  if (view.open != null) {
    if (gone(view.open)) closeDetail();
    else openDetail(view.open);
  }
  drawMap();
  glyphs(document.body);
}

// A requirement: struck through once it holds, still to do otherwise.
// Whether a requirement line shows as met. A `possible` check reads
// "Recruit {name}" and lists the recruit while they can still join, but its
// line is met only once they have.
function met(check, c) {
  const kind = Object.keys(check)[0];
  return kind === "possible" ? recruited(check.possible) : holds(check, c);
}

function checkItem(check, c) {
  const ok = met(check, c);
  return el("li", { class: ok ? "ok" : "" }, el("span", { class: "line" }, words(check, c)));
}

function openDetail(c) {
  view.open = c;
  const r = entry(c);
  const body = r ? recruitDetail(r) : [];
  const map = view.state.person_maps[c];
  if (map) {
    body.push(el("p", { class: "where" }, "Now at ",
      el("img", { class: "map-name", src: artUrl(`map/${map}.png`), alt: `map ${map}` })));
  }
  const schedule = scheduleList(c);
  if (schedule) body.push(schedule);
  const go = navButton({ person: c });
  if (go) body.unshift(el("p", { class: "nav-line" }, go));
  const signature = `${c}|${body.map((node) => node.outerHTML).join("")}`;
  if (!changed("detail", signature)) return;
  setText(document.getElementById("detail-name"), nameOf(c));
  // The portrait carries the name; the written one stands in when it fails.
  const image = document.getElementById("detail-card");
  if (image.getAttribute("src") !== portraitUrl(c)) {
    image.onload = () => image.classList.add("named");
    image.onerror = () => image.classList.remove("named");
    image.src = portraitUrl(c);
  }
  document.getElementById("detail-body").replaceChildren(...body);
  // In the disc's glyphs from the start, not at the next game update.
  glyphs(document.getElementById("detail"));
  document.getElementById("detail").hidden = false;
}

// A recruit's state, requirements and steps.
function recruitDetail(r) {
  const c = r.character;
  const body = [];
  const gates = r.gates.length ? r.gates : [[]];
  const best = gates.find((gate) => allHold(gate, c)) ?? gates[0];
  if (recruited(c)) body.push(el("p", {}, "Recruited."));
  else if (missed(r)) body.push(el("p", {}, "Missed."));
  // Routines and story points already passed say nothing the list doesn't.
  const shown = best.filter((check) => {
    const kind = Object.keys(check)[0];
    return words(check, c) != null && !(STORY_KINDS.has(kind) && holds(check, c));
  });
  if (shown.length) {
    body.push(el("h3", {}, "Requirements"),
      el("ul", { class: "checks" }, ...shown.map((check) => checkItem(check, c))));
  }
  const steps = shownSteps(r);
  if (steps.length) {
    const finished = steps.map((step) => allHold(step.done, c));
    body.push(el("h3", {}, "Steps"), el("ol", { class: "steps" }, ...steps.map((step, index) => {
      // A step waits for the unfinished steps before it (steps marked
      // `any_order` not for each other) and for its own wait checks.
      const turn = !steps.slice(0, index).some((before, at) =>
        !finished[at] && !(step.any_order && before.any_order));
      // Check every requirement, including those already explained by the step text.
      const ready = turn && allHold(step.wait ?? [], c);
      // With a place and time shown, the time-of-day spot check says nothing more.
      const waits = (step.wait ?? []).filter((check) =>
        words(check, c) != null && !(step.at && Object.keys(check)[0] === "record_bit"));
      const parts = [];
      waits.forEach((check, at) => {
        if (at) parts.push(" · ");
        parts.push(el("span", { class: met(check, c) ? "struck" : "" }, words(check, c)));
      });
      const wait = !finished[index] && turn && waits.length ? el("span", { class: "wait" }, ...parts) : null;
      const state = finished[index] ? "done" : ready ? "now" : "later";
      // A picture of where the step happens, full size on a click.
      const image = step.image
        ? el("a", { class: "step-image", href: `steps/${step.image}.webp`, onclick: showPicture },
          el("img", { src: `steps/${step.image}.webp`, alt: "", loading: "lazy" }))
        : null;
      // The right answer to each question the step can ask.
      const answers = step.answers
        ? el("div", { class: "answers" }, el("h4", {}, "Answers"),
          el("ul", {}, ...step.answers.map(([question, answer]) => el("li", {}, `${question}: ${answer}`))))
        : null;
      const target = finished[index] ? null : stepTarget(step, c);
      const go = target ? navButton(target) : null;
      return el("li", { class: state }, el("span", { class: "line" }, stepText(step)), go, wait, image, answers);
    })));
  } else {
    const talk = ((r.talk ?? [])[gates.indexOf(best)] ?? []).filter((check) => words(check, c) != null);
    if (talk.length) {
      body.push(el("h3", {}, "When you talk to them"),
        el("ul", { class: "checks" }, ...talk.map((check) => checkItem(check, c))));
    }
  }
  return body;
}

// A step's picture at full size over the page (the app opens no new
// windows); a click or Escape closes it.
function showPicture(event) {
  event.preventDefault();
  const viewer = document.getElementById("picture");
  viewer.querySelector("img").src = event.currentTarget.href;
  viewer.hidden = false;
}

function closePicture() {
  document.getElementById("picture").hidden = true;
}

function closeDetail() {
  view.open = null;
  view.scheduleOpen = false;
  shown.delete("detail");
  document.getElementById("detail").hidden = true;
}

// The pre-split path filter: on the Recruit tab, before the split.
function sideFilter() {
  document.getElementById("side-filter").hidden = !view.state || isSplit() || view.tab !== "recruits";
}

function showTab(name) {
  view.tab = name;
  if (view.data) sideFilter();
  for (const tab of document.querySelectorAll(".tab")) {
    if (tab.dataset.tab === name) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  for (const page of document.querySelectorAll(".page")) page.hidden = page.id !== name;
  document.getElementById("counts").hidden = name === "map";
  drawMap();
}

// ---------------------------------------------------------------- fullscreen

// Whether the window fills the screen: the app's own window, or in a browser
// the page.
async function isFullscreen() {
  if (app) return app.window.getCurrentWindow().isFullscreen();
  return document.fullscreenElement != null;
}

async function toggleFullscreen() {
  const on = !(await isFullscreen());
  if (app) await app.window.getCurrentWindow().setFullscreen(on);
  else if (on) await document.documentElement.requestFullscreen();
  else await document.exitFullscreen();
  await showFullscreen();
}

async function showFullscreen() {
  document.getElementById("fullscreen").classList.toggle("on", await isFullscreen());
}

// The corner button, and in the app F11 (a browser has its own).
function setUpFullscreen() {
  const button = document.getElementById("fullscreen");
  button.hidden = !app && !document.fullscreenEnabled;
  button.addEventListener("click", () => toggleFullscreen().catch(() => {}));
  if (app) {
    document.addEventListener("keydown", (event) => {
      if (event.key !== "F11") return;
      event.preventDefault();
      toggleFullscreen().catch(() => {});
    });
    window.addEventListener("resize", () => showFullscreen().catch(() => {}));
  } else {
    document.addEventListener("fullscreenchange", () => showFullscreen());
  }
}

// ---------------------------------------------------------------- map

// Floor plans by map number, as the game serves them (null: none).
const floors = new Map();
// Characters with no body on the map: the Event Watcher.
const UNSEEN = new Set([265]);
const faces = new Map();
// Map name plates by map number, for the exits' destinations.
const plates = new Map();

function plateOf(map) {
  let plate = plates.get(map);
  if (!plate) {
    plate = { image: new Image(), ready: false };
    plate.image.onload = () => {
      plate.ready = true;
      redrawMap();
    };
    plate.image.src = artUrl(`map/${map}.png`);
    plates.set(map, plate);
  }
  return plate.ready ? plate.image : null;
}

// The exits Jack can take from this map now: each exit's walkable floor (its
// triangles on normal floor) and where it leads, taken as the game takes it,
// from the exit's first row whose conditions pass.
// Whether a point lies inside the wall lines: a ray from it crosses them an
// odd number of times.
function insideWalls(lines, [px, pz]) {
  let inside = false;
  for (const [ax, az, bx, bz] of lines) {
    if ((az > pz) === (bz > pz)) continue;
    if (px < ax + ((pz - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside;
}

function usableExits(map, floor) {
  const rows = view.data.exits?.[map] ?? [];
  const leads = new Map();
  for (const [exit, destination, checks] of rows) {
    if (leads.has(exit) || !allHold(checks, 0)) continue;
    leads.set(exit, destination);
  }
  const exits = new Map();
  for (const group of floor.groups) {
    if (group.kind !== 0 || group.off) continue;
    const [ox, oz] = group.origin;
    (group.exits ?? []).forEach((exit, index) => {
      // 101 and up only preload exit N - 100 as Jack nears it.
      const destination = exit <= 100 ? leads.get(exit) : null;
      if (!exit || !destination) return;
      const t = group.triangles.slice(index * 7, index * 7 + 6);
      const triangle = [[t[0] + ox, t[1] + oz], [t[2] + ox, t[3] + oz], [t[4] + ox, t[5] + oz]];
      if (!exits.has(exit)) exits.set(exit, { destination, triangles: [] });
      exits.get(exit).triangles.push(triangle);
    });
  }
  // One entry per spot: an exit's trigger floor in separate places (a stair
  // at each end of a room) gets a label at each.
  return [...exits.entries()].flatMap(([exit, { destination, triangles }]) =>
    touchingParts(triangles).map((part) => ({ exit, destination, triangles: part })));
}

// An exit's spots Jack can walk onto, when it has several: spread from the
// map's main floor (its largest stretch without exit triggers) across
// triangles that share an edge, stopping at any trigger, which takes Jack
// off the map. A spot the spread never reaches lies past another exit.
function reachedSpots(spots, floor) {
  if (!spots.some((spot) => spots.some((other) => other !== spot && other.exit === spot.exit))) return spots;
  const triangles = [];
  for (const group of floor.groups) {
    if (group.kind !== 0 || group.off) continue;
    const [ox, oz] = group.origin;
    for (let i = 0; i + 6 < group.triangles.length; i += 7) {
      const t = group.triangles;
      const corners = [[t[i] + ox, t[i + 1] + oz], [t[i + 2] + ox, t[i + 3] + oz], [t[i + 4] + ox, t[i + 5] + oz]];
      const exit = group.exits?.[i / 7] ?? 0;
      triangles.push({ corners, trigger: exit >= 1 && exit <= 100 });
    }
  }
  const key = ([x, z]) => `${Math.round(x)},${Math.round(z)}`;
  const byEdge = new Map();
  triangles.forEach((triangle, index) => {
    const [a, b, c] = triangle.corners.map(key);
    for (const edge of [[a, b], [b, c], [c, a]]) {
      const name = edge.sort().join("|");
      if (!byEdge.has(name)) byEdge.set(name, []);
      byEdge.get(name).push(index);
    }
  });
  const neighbours = (index) => {
    const [a, b, c] = triangles[index].corners.map(key);
    return [[a, b], [b, c], [c, a]].flatMap((edge) => byEdge.get(edge.sort().join("|")) ?? []);
  };
  // Stretches of floor without triggers; the largest is the main floor.
  const stretch = new Array(triangles.length).fill(-1);
  const sizes = [];
  triangles.forEach((triangle, start) => {
    if (triangle.trigger || stretch[start] >= 0) return;
    const id = sizes.length;
    let size = 0;
    const queue = [start];
    stretch[start] = id;
    while (queue.length) {
      const index = queue.pop();
      size++;
      for (const next of neighbours(index)) {
        if (stretch[next] < 0 && !triangles[next].trigger) {
          stretch[next] = id;
          queue.push(next);
        }
      }
    }
    sizes.push(size);
  });
  const main = sizes.indexOf(Math.max(...sizes));
  const reached = new Set();
  triangles.forEach((triangle, index) => {
    if (triangle.trigger && neighbours(index).some((next) => stretch[next] === main)) {
      reached.add(triangle.corners.map(key).join(";"));
    }
  });
  const reaches = (spot) => spot.triangles.some((corners) => reached.has(corners.map(key).join(";")));
  return spots.filter((spot) => {
    const same = spots.filter((other) => other.exit === spot.exit);
    if (same.length < 2 || reaches(spot)) return true;
    return !same.some(reaches);
  });
}

// Triangles split into the spots they form: those that touch, corner to
// corner, or lie within a short gap of each other (one doorway's floor
// pieces need not share corners).
function touchingParts(triangles) {
  const parts = cornerParts(triangles);
  const box = (part) => {
    const xs = part.flat().map(([x]) => x);
    const zs = part.flat().map(([, z]) => z);
    return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
  };
  const near = (a, b) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3])) < 250;
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < parts.length && !merged; i++) {
      for (let j = i + 1; j < parts.length && !merged; j++) {
        if (near(box(parts[i]), box(parts[j]))) {
          parts[i] = parts[i].concat(parts.splice(j, 1)[0]);
          merged = true;
        }
      }
    }
  }
  return parts;
}

function cornerParts(triangles) {
  const parent = triangles.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map();
  triangles.forEach((triangle, i) => {
    for (const [x, z] of triangle) {
      const key = `${Math.round(x)},${Math.round(z)}`;
      if (owner.has(key)) parent[find(i)] = find(owner.get(key));
      else owner.set(key, i);
    }
  });
  const parts = new Map();
  triangles.forEach((triangle, i) => {
    const root = find(i);
    if (!parts.has(root)) parts.set(root, []);
    parts.get(root).push(triangle);
  });
  return [...parts.values()];
}

function floorOf(map) {
  if (!floors.has(map)) {
    floors.set(map, undefined);
    readArt(`floor/${map}.json`, (data) => {
      floors.set(map, data);
      drawMap();
    });
  }
  return floors.get(map);
}

// A character's face: the left square of their portrait.
function faceOf(c) {
  const url = portraitUrl(c);
  let face = faces.get(c);
  if (!face || face.url !== url) {
    face = { url, image: new Image(), ready: false };
    face.image.onload = () => {
      face.ready = true;
      drawMap();
    };
    face.image.src = url;
    faces.set(c, face);
  }
  return face.ready ? face.image : null;
}

// Characters glide between the feed's position updates (a few a second) over
// the time the last update took, instead of jumping; a step longer than a
// fifth of the map, or a new map, places them at once.
const motion = { map: null, last: 0, interval: 100, actors: new Map(), span: 0 };

// The feed's actors, each with a key that tells copies of one number apart
// (several enemies of a kind share their number), in the feed's order.
function keyedActors() {
  const count = new Map();
  return (view.state?.actors ?? []).map(([c, x, z, encounter = 0]) => {
    const n = count.get(c) ?? 0;
    count.set(c, n + 1);
    return { key: `${c}#${n}`, c, x, z, encounter };
  });
}

// Field enemies, drawn as red dots: actors the map's encounter groups placed
// (the game removes them once beaten), as the feed marks them, that can fight.
// Wildlife the groups also place (birds, fish, insects) never starts a battle.
const isEnemy = ({ c, encounter }) => encounter === 1 && c >= (view.state?.records.length ?? Infinity)
  && (!view.data?.fighters || view.data.fighters.includes(c));

function noteActors() {
  const now = performance.now();
  if (view.state?.map !== motion.map) {
    motion.map = view.state?.map ?? null;
    motion.actors.clear();
  } else if (motion.last) {
    motion.interval = Math.min(250, Math.max(40, now - motion.last));
  }
  motion.last = now;
  const seen = new Set();
  for (const { key, x, z } of keyedActors()) {
    seen.add(key);
    const was = motion.actors.get(key);
    const [fx, fz] = was ? glide(was, now) : [x, z];
    const far = motion.span && Math.hypot(x - fx, z - fz) > motion.span / 5;
    motion.actors.set(key, far || !was
      ? { fx: x, fz: z, tx: x, tz: z, t0: now, dur: 0 }
      : { fx, fz, tx: x, tz: z, t0: now, dur: motion.interval });
  }
  for (const key of motion.actors.keys()) if (!seen.has(key)) motion.actors.delete(key);
}

function glide(m, now) {
  const k = m.dur ? Math.min(1, (now - m.t0) / m.dur) : 1;
  return [m.fx + (m.tx - m.fx) * k, m.fz + (m.tz - m.fz) * k];
}

// Where an item is taken: the middle of the event floor that starts its
// script (where a kick or a check there lands), or else the object it names.
function itemSpot(floor, item) {
  floor.spots ??= new Map();
  if (!floor.spots.has(item.script)) {
    let [x, z, count] = [0, 0, 0];
    for (const group of floor.groups) {
      const events = group.events ?? [];
      const [ox, oz] = group.origin;
      events.forEach((lanes, index) => {
        if (![lanes & 255, (lanes >> 8) & 255, (lanes >> 16) & 255].includes(item.script)) return;
        const t = group.triangles.slice(index * 7, index * 7 + 6);
        x += (t[0] + t[2] + t[4]) / 3 + ox;
        z += (t[1] + t[3] + t[5]) / 3 + oz;
        count += 1;
      });
    }
    const spot = count ? [x / count, z / count] : floor.objects?.[item.object] ?? null;
    // Kept only where this map's walkable floor reaches it: a map also holds
    // the scenery and pickups of the stretch next door, taken from that map.
    floor.spots.set(item.script, spot && onFloor(floor, spot) ? spot : null);
  }
  return floor.spots.get(item.script);
}

// Whether a point is on, or within a short reach of, the map's normal floor.
function onFloor(floor, [px, pz]) {
  const reach = 150;
  for (const group of floor.groups) {
    if (group.kind !== 0 || group.off) continue;
    const [ox, oz] = group.origin;
    const t = group.triangles;
    for (let i = 0; i + 6 < t.length; i += 7) {
      const points = [[t[i] + ox, t[i + 1] + oz], [t[i + 2] + ox, t[i + 3] + oz], [t[i + 4] + ox, t[i + 5] + oz]];
      const xs = points.map((p) => p[0]), zs = points.map((p) => p[1]);
      if (px < Math.min(...xs) - reach || px > Math.max(...xs) + reach
        || pz < Math.min(...zs) - reach || pz > Math.max(...zs) + reach) continue;
      if (insideTriangle([px, pz], points) || points.some((a, k) => segmentDistance([px, pz], a, points[(k + 1) % 3]) <= reach)) {
        return true;
      }
    }
  }
  return false;
}

// The nearest point on the wall lines to a point.
function nearestOnLine(lines, [px, pz]) {
  let best = null;
  let distance = Infinity;
  for (const [ax, az, bx, bz] of lines) {
    const dx = bx - ax, dz = bz - az;
    const length = dx * dx + dz * dz;
    const k = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / length)) : 0;
    const point = [ax + k * dx, az + k * dz];
    const d = Math.hypot(px - point[0], pz - point[1]);
    if (d < distance) {
      distance = d;
      best = point;
    }
  }
  return best;
}

function insideTriangle([x, z], [[x1, z1], [x2, z2], [x3, z3]]) {
  const d1 = (x - x2) * (z1 - z2) - (x1 - x2) * (z - z2);
  const d2 = (x - x3) * (z2 - z3) - (x2 - x3) * (z - z3);
  const d3 = (x - x1) * (z3 - z1) - (x3 - x1) * (z - z1);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function segmentDistance([x, z], [ax, az], [bx, bz]) {
  const dx = bx - ax, dz = bz - az;
  const length = dx * dx + dz * dz;
  const k = length ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / length)) : 0;
  return Math.hypot(x - (ax + k * dx), z - (az + k * dz));
}

let mapPending = false;
function redrawMap() {
  if (mapPending) return;
  mapPending = true;
  requestAnimationFrame(() => {
    mapPending = false;
    drawMap();
  });
}

// ---------------------------------------------------------------- battle

// The fighters of the battle under way (none outside battle), in the
// game's pool order.
function fighters() {
  return (view.state?.battle ?? []).map(([c, variant, team, hp, max, mark]) => ({ c, variant, team, hp, max, mark }));
}

function fighterName({ c, variant }) {
  if (c < (view.state?.records.length ?? 0)) return nameOf(c);
  const enemies = view.names.enemies ?? {};
  return enemies[`${c}:${variant}`] ?? enemies[`${c}:0`] ?? "";
}

// Where the camp card's HP pictures sit on the card, and its gauge fill's
// span, in plane units (`hp.json`).
function loadHpLayout() {
  if (view.hpLoading) return;
  view.hpLoading = true;
  readArt("hp.json", (layout) => {
    view.hpLoading = false;
    view.hpLayout = layout;
    if (layout) drawBattle();
  });
}

// Shows `src` in `image` once it has loaded, so the picture before it stays
// up meanwhile instead of blinking out.
function swapPicture(image, src) {
  if (image.dataset.want === src) return;
  image.dataset.want = src;
  const next = new Image();
  next.onload = () => {
    if (image.dataset.want === src) image.src = src;
  };
  next.src = src;
}

// The camp card's HP gauge and HP/max, laid over each other: the empty gauge
// (left out where a card already has it), its fill cut to the HP with a
// transition, and the number.
function hpGauge(withBase) {
  const node = el("div", { class: "gauge" });
  if (withBase) node.append(el("img", { class: "gauge-base", src: artUrl("gauge-base.png"), alt: "" }));
  const fill = el("img", { class: "gauge-fill", src: artUrl("gauge.png"), alt: "" });
  const number = el("img", { class: "gauge-number", alt: "" });
  node.append(fill, number);
  const layout = view.hpLayout;
  if (layout) {
    const [x0, y0, x1, y1] = layout.hp;
    node.style.aspectRatio = `${x1 - x0} / ${y1 - y0}`;
  }
  return {
    node,
    set(hp, max) {
      const layout = view.hpLayout;
      if (layout) {
        const [x0, , x1] = layout.hp;
        const [left, right] = layout.fill.map((x) => (x - x0) / (x1 - x0));
        const ratio = max > 0 ? Math.min(1, hp / max) : 0;
        fill.style.clipPath = `inset(0 ${(1 - (left + ratio * (right - left))) * 100}% 0 0)`;
      }
      number.alt = `${hp}/${max}`;
      swapPicture(number, artUrl(`hp/${hp}/${max}.png`));
    },
  };
}

// A big card: the fighter's camp card (a monster's from its enemy row) with
// the gauge and number laid over its HP spot.
function bigCard() {
  const card = el("img", { class: "card", alt: "" });
  const gauge = hpGauge(false);
  const node = el("div", { class: "big-card empty" }, card, gauge.node);
  return {
    node,
    set(fighter) {
      node.classList.toggle("empty", !fighter);
      if (!fighter) return;
      const { c, variant, hp, max } = fighter;
      card.alt = fighterName(fighter);
      swapPicture(card, cardUrl(c, variant, hp === 0));
      const layout = view.hpLayout;
      if (layout) {
        const [cx0, cy0, cx1, cy1] = layout.card;
        const [x0, y0, x1, y1] = layout.hp;
        const w = cx1 - cx0;
        const h = cy1 - cy0;
        Object.assign(gauge.node.style, {
          left: `${((x0 - cx0) / w) * 100}%`,
          top: `${((y0 - cy0) / h) * 100}%`,
          width: `${((x1 - x0) / w) * 100}%`,
          height: `${((y1 - y0) / h) * 100}%`,
        });
      }
      gauge.set(hp, max);
    },
  };
}

// The battle view's parts, kept from one change to the next so a gauge
// slides from its last HP: the two big cards and a row per fighter.
const battleView = { cards: null, rows: new Map(), order: "", foe: null };

function fighterRow(fighter) {
  const name = el("span", { class: "name" });
  const gauge = hpGauge(true);
  const node = el("li", {}, name, gauge.node);
  return {
    node,
    set(fighter) {
      setText(name, fighterName(fighter));
      node.classList.toggle("down", fighter.hp === 0);
      node.classList.toggle("marked", fighter.mark !== 0);
      gauge.set(fighter.hp, fighter.max);
    },
  };
}

// In battle the Map tab becomes Battle: the controlled character's card and
// their target's, then everyone fighting, with their HP. Defeated enemies
// leave; defeated allies stay.
function drawBattle() {
  const all = fighters();
  // A battle ends once its fighters have been gone a moment: a list that
  // empties for an instant mid-battle is not a new battle.
  if (all.length) {
    view.battleGone = null;
  } else if (view.inBattle && view.state) {
    view.battleGone ??= performance.now();
    if (performance.now() - view.battleGone < 1500) {
      setTimeout(redrawMap, 1600);
      return;
    }
  }
  const on = all.length > 0;
  // A battle starting brings its view up; its end goes back to the tab shown
  // before it, unless another tab was picked meanwhile.
  const started = on && !view.inBattle;
  const ended = !on && view.inBattle;
  view.inBattle = on;
  if (started) {
    view.beforeBattle = view.tab;
    view.battlePicked = false;
    if (view.tab !== "map") {
      showTab("map");
      return;
    }
  }
  if (ended) {
    const back = view.battlePicked ? null : view.beforeBattle;
    view.beforeBattle = null;
    view.battlePicked = false;
    if (back && back !== view.tab) {
      showTab(back);
      return;
    }
  }
  const tab = document.querySelector('[data-tab="map"]');
  if (tab.dataset.text !== (on ? "Battle" : "Map")) {
    setText(tab, on ? "Battle" : "Map");
    glyphs(tab);
  }
  // The map's name and the time say nothing in battle; the lead's portrait
  // says nothing on the Map tab.
  document.getElementById("where").hidden = on;
  document.getElementById("clock").hidden = on || !view.state;
  document.getElementById("nav").hidden = on || !view.state || !view.nav;
  document.getElementById("lead-card").hidden = view.tab === "map";
  const panel = document.getElementById("battle");
  panel.hidden = !on;
  document.getElementById("map-canvas").hidden = on;
  if (!on || view.tab !== "map") {
    if (battleView.cards) {
      panel.replaceChildren();
      battleView.cards = null;
      battleView.rows.clear();
      battleView.order = "";
      battleView.foe = null;
    }
    return;
  }
  if (!view.hpLayout) {
    loadHpLayout();
    return;
  }
  const hero = all.find(({ mark }) => mark === 1);
  const side = hero?.team;
  // Each fighter keyed by its place in the battle's pool.
  const keyed = all.map((fighter, index) => ({ ...fighter, key: `${index}:${fighter.c}:${fighter.variant}` }));
  const allies = keyed.filter(({ team }) => team === side);
  const foes = keyed.filter(({ team, hp }) => team !== side && hp > 0);
  // The controlled character on the left, an enemy on the right: their
  // target when it is one, else the enemy shown last while it stands, else
  // the first standing enemy.
  const target = foes.find(({ mark }) => mark === 2)
    ?? foes.find(({ key }) => key === battleView.foe) ?? foes[0];
  battleView.foe = target?.key;
  if (!battleView.cards) battleView.cards = [bigCard(), bigCard()];
  battleView.cards[0].set(hero);
  battleView.cards[1].set(target);
  for (const fighter of [...allies, ...foes]) {
    let row = battleView.rows.get(fighter.key);
    if (!row) {
      row = fighterRow(fighter);
      battleView.rows.set(fighter.key, row);
    }
    row.set(fighter);
  }
  // The page's structure changes only when who is shown does.
  const order = `${allies.map(({ key }) => key).join()}|${foes.map(({ key }) => key).join()}`;
  if (order !== battleView.order) {
    battleView.order = order;
    const shownKeys = new Set([...allies, ...foes].map(({ key }) => key));
    for (const key of battleView.rows.keys()) if (!shownKeys.has(key)) battleView.rows.delete(key);
    const list = (group, kind) => el("ul", { class: `fighters ${kind}` },
      ...group.map(({ key }) => battleView.rows.get(key).node));
    panel.replaceChildren(
      el("div", { class: "big-cards" }, ...battleView.cards.map(({ node }) => node)),
      list(allies, "ally"),
      list(foes, "foe"));
  }
  glyphs(panel);
}

// The walkable floor as triangles: their corners, middles and neighbours
// across shared edges (with the edge's middle), kept with the floor.
function floorMesh(floor) {
  if (floor.mesh) return floor.mesh;
  const triangles = [];
  for (const group of floor.groups) {
    if (group.kind !== 0 || group.off) continue;
    const [ox, oz] = group.origin;
    const t = group.triangles;
    for (let i = 0; i + 6 < t.length; i += 7) {
      triangles.push([[t[i] + ox, t[i + 1] + oz], [t[i + 2] + ox, t[i + 3] + oz], [t[i + 4] + ox, t[i + 5] + oz]]);
    }
  }
  const key = ([x, z]) => `${Math.round(x)},${Math.round(z)}`;
  const byEdge = new Map();
  const links = triangles.map(() => []);
  const index = new Map();
  triangles.forEach((corners, n) => {
    index.set(corners.map(key).join(";"), n);
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      const name = [key(corners[a]), key(corners[b])].sort().join("|");
      const middle = [(corners[a][0] + corners[b][0]) / 2, (corners[a][1] + corners[b][1]) / 2];
      const others = byEdge.get(name) ?? [];
      for (const other of others) {
        links[n].push([other, middle]);
        links[other].push([n, middle]);
      }
      byEdge.set(name, [...others, n]);
    }
  });
  // Floor groups meet without sharing corners: outer edges that lie along
  // each other join their triangles too, through the middle of the overlap.
  const outer = [];
  triangles.forEach((corners, n) => {
    for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
      if (byEdge.get([key(corners[a]), key(corners[b])].sort().join("|")).length === 1) {
        outer.push([n, corners[a], corners[b]]);
      }
    }
  });
  const near = 12;
  for (let i = 0; i < outer.length; i++) {
    const [n, a, b] = outer[i];
    for (let j = i + 1; j < outer.length; j++) {
      const [m, c, d] = outer[j];
      if (m === n) continue;
      const close = [
        ...[a, b].filter((point) => segmentDistance(point, c, d) <= near),
        ...[c, d].filter((point) => segmentDistance(point, a, b) <= near),
      ];
      // A real stretch of shared edge, not two corners touching.
      const span = Math.max(0, ...close.flatMap((p) => close.map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))));
      if (span < 2 * near) continue;
      const middle = [close.reduce((sum, [x]) => sum + x, 0) / close.length,
        close.reduce((sum, [, z]) => sum + z, 0) / close.length];
      links[n].push([m, middle]);
      links[m].push([n, middle]);
    }
  }
  const middles = triangles.map(([a, b, c]) => [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]);
  floor.mesh = { triangles, links, middles, index, key };
  return floor.mesh;
}

// The floor triangle under a point, else the one whose middle is nearest.
function triangleAt(mesh, point) {
  let best = -1;
  let distance = Infinity;
  for (let n = 0; n < mesh.triangles.length; n++) {
    if (insideTriangle(point, mesh.triangles[n])) return n;
    const d = Math.hypot(point[0] - mesh.middles[n][0], point[1] - mesh.middles[n][1]);
    if (d < distance) {
      distance = d;
      best = n;
    }
  }
  return best;
}

// How far Jack walks over the floor to each triangle: Dijkstra from the
// triangle he stands on, through the middles of the edges crossed. Kept
// until his triangle or the map changes.
const walk = { key: null, cost: null, entry: null };

function walkCosts(floor, map, from) {
  const mesh = floorMesh(floor);
  const start = triangleAt(mesh, from);
  if (start < 0) return null;
  const key = `${map}|${start}`;
  if (walk.key !== key) {
    const count = mesh.triangles.length;
    const cost = new Float64Array(count).fill(Infinity);
    const entry = new Array(count);
    cost[start] = 0;
    entry[start] = mesh.middles[start];
    // A binary heap of [cost, triangle].
    const heap = [[0, start]];
    const push = (item) => {
      heap.push(item);
      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (heap[parent][0] <= heap[i][0]) break;
        [heap[parent], heap[i]] = [heap[i], heap[parent]];
        i = parent;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ;) {
          const [l, r] = [2 * i + 1, 2 * i + 2];
          let least = i;
          if (l < heap.length && heap[l][0] < heap[least][0]) least = l;
          if (r < heap.length && heap[r][0] < heap[least][0]) least = r;
          if (least === i) break;
          [heap[least], heap[i]] = [heap[i], heap[least]];
          i = least;
        }
      }
      return top;
    };
    while (heap.length) {
      const [spent, n] = pop();
      if (spent > cost[n]) continue;
      for (const [next, middle] of mesh.links[n]) {
        const step = spent + Math.hypot(middle[0] - entry[n][0], middle[1] - entry[n][1]);
        if (step < cost[next]) {
          cost[next] = step;
          entry[next] = middle;
          push([step, next]);
        }
      }
    }
    walk.key = key;
    walk.cost = cost;
    walk.entry = entry;
  }
  return (point) => {
    const n = triangleAt(mesh, point);
    if (n < 0 || walk.cost[n] === Infinity) return Infinity;
    return walk.cost[n] + Math.hypot(point[0] - walk.entry[n][0], point[1] - walk.entry[n][1]);
  };
}

// The camp map's goal ring (archive 5 member 746 under its looping animation
// 750), every frame of the loop cut to one area around the ring, so it grows
// and shrinks as in the game; the loop's length comes from the feed's index.
// Asked for again with each game reached.
const GOAL_FRAME_MS = 1000 / 60;
const goalRing = { frames: [], timer: null, shown: -1 };

function loadGoalRing() {
  goalRing.frames = [];
  readArt("index.json", (index) => {
    const length = index?.paf?.["5"]?.["750"] ?? 0;
    for (let frame = 0; frame < length; frame += 1) {
      const image = new Image();
      image.onload = () => drawMap();
      image.src = artUrl(`paf/5/746/at-750-${frame}/area--16,-16,16,16.png`);
      goalRing.frames.push(image);
    }
  });
}

// The loop frame showing now: the game moves it one frame each 60 Hz tick.
const goalFrame = () => (goalRing.frames.length
  ? Math.floor(performance.now() / GOAL_FRAME_MS) % goalRing.frames.length
  : -1);

// The goal ring at a point of the map; a frame still loading shows the
// nearest one before it.
function drawGoal(g, px, py, size, frame) {
  for (let back = 0; back < goalRing.frames.length; back++) {
    const image = goalRing.frames[(frame - back + goalRing.frames.length) % goalRing.frames.length];
    if (image.complete && image.naturalWidth) {
      g.drawImage(image, px - size / 2, py - size / 2, size, size);
      return;
    }
  }
}

// The camera's view of the map as Jack arrived (no story event running),
// held for the visit: the map is drawn turned to it, the direction the camera
// looks along at the top. Until then, +z at the top. Taken from the message
// after the one that brings the map, which may still carry the last map's
// camera.
function noteMapView() {
  const map = view.state?.map;
  if (view.mapView?.map !== map) {
    view.mapView = { map, axes: null };
    return false;
  }
  const camera = view.state?.camera;
  if (view.mapView.axes || !camera || storyEvent()) return false;
  view.mapView.axes = camera.map((v) => v / 1000);
  return true;
}

function drawMap() {
  // Set again below while goal rings are drawn; else their redraws stop.
  goalRing.shown = -1;
  drawBattle();
  const canvas = document.getElementById("map-canvas");
  if (!canvas || view.tab !== "map" || fighters().length) return;
  const map = view.state?.map;
  const floor = map != null ? floorOf(map) : null;
  const width = canvas.parentElement.clientWidth;
  if (!floor || !width) {
    canvas.height = 0;
    return;
  }
  // As the debug build's landscape line view draws it: every group's wall
  // lines at the group's position now (the feed's `landscape`; at rest
  // before it arrives), groups switched off left out, fitted to the lines,
  // turned to the camera's view.
  const live = view.state.landscape ?? [];
  const lines = [];
  floor.groups.forEach((group, index) => {
    const state = live[index];
    const off = state ? (state[0] & 0x8000) !== 0 : group.off;
    if (off) return;
    const [ox, oz] = state ? [state[1], state[2]] : group.origin;
    const e = group.edges;
    for (let i = 0; i + 3 < e.length; i += 4) lines.push([e[i] + ox, e[i + 1] + oz, e[i + 2] + ox, e[i + 3] + oz]);
  });
  if (!lines.length) {
    canvas.height = 0;
    return;
  }
  // A world point as across (right on screen) and up the map.
  const axes = view.mapView?.map === map && view.mapView.axes ? view.mapView.axes : [1, 0, 0, 1];
  const turn = (x, z) => [x * axes[0] + z * axes[1], x * axes[2] + z * axes[3]];
  // `top` is the furthest up (drawn at the top), `bottom` the nearest.
  let [left, top, right, bottom] = [Infinity, -Infinity, -Infinity, Infinity];
  const widen = ([u, v]) => {
    left = Math.min(left, u);
    right = Math.max(right, u);
    top = Math.max(top, v);
    bottom = Math.min(bottom, v);
  };
  for (const [x1, z1, x2, z2] of lines) {
    widen(turn(x1, z1));
    widen(turn(x2, z2));
  }
  // Room for the items too. Characters and enemies past the walls do not
  // widen the map, and on one map it never shrinks, so it holds still.
  for (const [x, z] of (view.items?.[map] ?? []).filter((item) => !item.quest).map((item) => itemSpot(floor, item))
    .filter(Boolean)) {
    widen(turn(x, z));
  }
  const held = view.mapBounds?.map === map && view.mapBounds.axes === axes ? view.mapBounds : null;
  if (held) {
    left = Math.min(left, held.left);
    right = Math.max(right, held.right);
    top = Math.max(top, held.top);
    bottom = Math.min(bottom, held.bottom);
  }
  view.mapBounds = { map, axes, left, right, top, bottom };
  const pad = 24;
  // As tall as the window leaves below the top bar (the page's bottom margin
  // kept), so the Map tab does not scroll; never under 40% of the window.
  const room = Math.max(window.innerHeight * 0.4,
    window.innerHeight - (canvas.getBoundingClientRect().top + window.scrollY) - 48);
  const scale = Math.min((width - 2 * pad) / Math.max(right - left, 1),
    (room - 2 * pad) / Math.max(top - bottom, 1));
  const height = (top - bottom) * scale + 2 * pad;
  motion.span = Math.max(right - left, top - bottom);
  const ratio = window.devicePixelRatio || 1;
  // Resized only when the size changes: a resize clears the canvas and is
  // slow, and the map redraws every frame while characters move.
  const [pixelWidth, pixelHeight] = [Math.round(width * ratio), Math.round(height * ratio)];
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    canvas.style.height = `${height}px`;
  }
  const g = canvas.getContext("2d");
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  // Centred across the canvas when the window's height limits the scale.
  const across = (width - (right - left) * scale) / 2;
  const at = (x, z) => {
    const [u, v] = turn(x, z);
    return [across + (u - left) * scale, pad + (top - v) * scale];
  };
  g.strokeStyle = "rgba(47, 33, 19, 0.85)";
  g.lineWidth = 2;
  g.lineCap = "round";
  g.beginPath();
  for (const [x1, z1, x2, z2] of lines) {
    g.moveTo(...at(x1, z1));
    g.lineTo(...at(x2, z2));
  }
  g.stroke();
  // Items at their objects: filled while there, hollow once taken (the
  // script's flag pair reads 3).
  // Marker sizes follow the map's width (smaller on a phone).
  const unit = Math.max(0.6, Math.min(1, width / 700));
  view.mapMarks = [];
  for (const item of view.items?.[map] ?? []) {
    if (item.quest) continue;
    let spot = itemSpot(floor, item);
    if (!spot) continue;
    // One outside the walls is drawn on the nearest wall line.
    if (!insideWalls(lines, spot)) spot = nearestOnLine(lines, spot) ?? spot;
    const [px, py] = at(spot[0], spot[1]);
    const taken = flagValue(item.flag[0], item.flag[1]) === 3;
    // A pickup the map keeps hidden until a flag shows it.
    if (!taken && item.needs && !item.needs.some(flag)) continue;
    const d = 7 * unit;
    g.beginPath();
    g.moveTo(px, py - d);
    g.lineTo(px + d, py);
    g.lineTo(px, py + d);
    g.lineTo(px - d, py);
    g.closePath();
    g.lineWidth = 2;
    g.strokeStyle = taken ? "rgba(47, 33, 19, 0.35)" : "rgba(47, 33, 19, 0.95)";
    g.fillStyle = "rgba(196, 150, 40, 0.95)";
    if (!taken) g.fill();
    g.stroke();
    const gives = item.items.map(itemName);
    if (item.money) gives.push(`${item.money.toLocaleString("en-US")} ${item.money === 1 ? "Dagol" : "Dagols"}`);
    view.mapMarks.push({ px, py, r: d + 4, title: gives.join(", ") });
  }
  const now = performance.now();
  let moving = false;
  const route = navNext();
  const spots = reachedSpots(usableExits(map, floor), floor).map((spot) => {
    let [cx, cz] = [0, 0];
    for (const triangle of spot.triangles) {
      cx += (triangle[0][0] + triangle[1][0] + triangle[2][0]) / 3 / spot.triangles.length;
      cz += (triangle[0][1] + triangle[1][1] + triangle[2][1]) / 3 / spot.triangles.length;
    }
    return { ...spot, middle: [cx, cz] };
  });
  // Where navigation can lead on this map: the exits on a shortest route,
  // the statue when a warp is on one, or what navigation reached. Only one is
  // shown: the one Jack walks to soonest.
  const statue = route?.warps.length ? keyedActors().find(({ c }) => c === STATUE) : null;
  const goals = spots.filter((spot) => route?.exit(spot.destination)).map((spot) => ({ point: spot.middle, spot }));
  if (statue) goals.push({ point: [statue.x, statue.z], statue: true });
  const ringed = new Set(view.ring?.actors ?? []);
  for (const { key, c, x: rawX, z: rawZ } of keyedActors()) {
    if (!ringed.has(c)) continue;
    const m = motion.actors.get(key);
    goals.push({ point: m ? glide(m, now) : [rawX, rawZ] });
  }
  for (const item of view.ring?.items ?? []) {
    const spot = itemSpot(floor, item);
    if (spot && !(item.flag && flagValue(item.flag[0], item.flag[1]) === 3)) goals.push({ point: spot });
  }
  const jack = keyedActors().find(({ c }) => c === view.state.current_character);
  let chosen = goals[0];
  if (jack && goals.length > 1) {
    const m = motion.actors.get(jack.key);
    const from = m ? glide(m, now) : [jack.x, jack.z];
    const walkTo = walkCosts(floor, map, from)
      ?? ((point) => Math.hypot(point[0] - from[0], point[1] - from[1]));
    chosen = goals.reduce((best, next) => (walkTo(next.point) < walkTo(best.point) ? next : best));
  }
  // Exits Jack can take: their trigger floor shaded, and the destination's
  // name plate beside it. The exit navigation leads to stands out; while
  // navigating, the others fade.
  for (const spot of spots) {
    const onRoute = chosen?.spot === spot;
    g.globalAlpha = route && !onRoute ? 0.45 : 1;
    g.fillStyle = onRoute ? "rgba(215, 125, 25, 0.8)" : "rgba(60, 120, 70, 0.4)";
    g.strokeStyle = onRoute ? "rgba(140, 70, 10, 0.95)" : "rgba(40, 90, 50, 0.6)";
    g.lineWidth = onRoute ? 2 : 1;
    for (const triangle of spot.triangles) {
      g.beginPath();
      triangle.forEach(([x, z], k) => (k ? g.lineTo(...at(x, z)) : g.moveTo(...at(x, z))));
      g.closePath();
      g.fill();
      g.stroke();
    }
    const plate = plateOf(spot.destination);
    if (!plate) continue;
    const [px, py] = at(...spot.middle);
    const h = 26 * unit;
    const w = plate.naturalWidth * (h / plate.naturalHeight);
    // Kept inside the canvas.
    const x = Math.max(2, Math.min(width - w - 2, px - w / 2));
    const y = Math.max(2, Math.min(height - h - 2, py - h - 6));
    g.drawImage(plate, x, y, w, h);
  }
  g.globalAlpha = 1;
  // The statue warp navigation leads to, with the name of where it goes.
  if (chosen?.statue) {
    const [px, py] = at(...chosen.point);
    const plate = plateOf(route.warps[0]);
    if (plate) {
      const h = 26 * unit;
      const w = plate.naturalWidth * (h / plate.naturalHeight);
      const x = Math.max(2, Math.min(width - w - 2, px - w / 2));
      const y = Math.max(2, Math.min(height - h - 2, py - h - 14 * unit));
      g.drawImage(plate, x, y, w, h);
    }
  }
  // The goal ring, under the characters.
  const goal = chosen?.point;
  const frame = goalFrame();
  goalRing.shown = goal ? frame : -1;
  if (goal) drawGoal(g, ...at(...goal), 64 * unit, frame);
  // Field enemies: red dots, under the characters.
  for (const actor of keyedActors()) {
    if (!isEnemy(actor)) continue;
    const { key, x: rawX, z: rawZ } = actor;
    const m = motion.actors.get(key);
    const [x, z] = m ? glide(m, now) : [rawX, rawZ];
    if (m && now < m.t0 + m.dur) moving = true;
    const [px, py] = at(x, z);
    g.fillStyle = "rgba(190, 30, 25, 0.95)";
    g.strokeStyle = "rgba(47, 33, 19, 0.9)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(px, py, 6 * unit, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  }
  // Characters: a face where they have a portrait, else a dot; Jack last.
  // Characters only: the numbered people with a record (objects, monsters
  // and script actors are numbered above them).
  const actors = keyedActors().filter(({ c }) => c < view.state.records.length && !UNSEEN.has(c));
  const lead = view.state.current_character;
  actors.sort((a, b) => (a.c === lead) - (b.c === lead));
  for (const { key, c, x: rawX, z: rawZ } of actors) {
    const m = motion.actors.get(key);
    const [x, z] = m ? glide(m, now) : [rawX, rawZ];
    if (m && now < m.t0 + m.dur) moving = true;
    const [px, py] = at(x, z);
    const size = (c === lead ? 34 : 26) * unit;
    const face = c < view.state.records.length ? faceOf(c) : null;
    if (face) {
      g.save();
      g.beginPath();
      g.arc(px, py, size / 2, 0, Math.PI * 2);
      g.clip();
      const side = face.naturalHeight;
      g.drawImage(face, 0, 0, side * 0.92, side, px - size / 2, py - size / 2, size, size);
      g.restore();
      g.lineWidth = c === lead ? 3 : 2;
      g.strokeStyle = c === lead ? "rgba(140, 40, 20, 0.95)" : "rgba(47, 33, 19, 0.9)";
      g.beginPath();
      g.arc(px, py, size / 2, 0, Math.PI * 2);
      g.stroke();
    } else {
      g.fillStyle = "rgba(47, 33, 19, 0.85)";
      g.beginPath();
      g.arc(px, py, 5, 0, Math.PI * 2);
      g.fill();
    }
    view.mapMarks.push({ px, py, r: face ? size / 2 : 6, title: view.names.characters[c] ? nameOf(c) : "", character: c });
  }
  if (moving) redrawMap();
  // The goal rings turn: each display frame, the map is drawn again once the
  // ring's frame has moved on.
  if (goal && !goalRing.timer) {
    const next = () => {
      if (goalRing.shown < 0) {
        goalRing.timer = null;
      } else if (goalFrame() !== goalRing.shown) {
        goalRing.timer = null;
        drawMap();
      } else {
        goalRing.timer = requestAnimationFrame(next);
      }
    };
    goalRing.timer = requestAnimationFrame(next);
  }
}

// The marker under a point of the map canvas.
function mapMarkAt(event) {
  const box = event.currentTarget.getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  return (view.mapMarks ?? []).findLast((m) => (m.px - x) ** 2 + (m.py - y) ** 2 <= (m.r + 4) ** 2);
}

// A character's or item's name on hover, or on a tap (no hover on a phone).
function mapHover(event) {
  event.currentTarget.title = mapMarkAt(event)?.title ?? "";
}

// A tap on someone with a daily routine opens their sheet; on an item or
// anyone else, their name; on an empty spot it closes the name shown.
function mapTap(event) {
  const mark = mapMarkAt(event);
  document.getElementById("tip").hidden = true;
  if (mark?.character != null && (entry(mark.character) || scheduleList(mark.character))) openDetail(mark.character);
  else if (mark?.title) showTip(event, mark.title);
}

// ---------------------------------------------------------------- feed

function applyChange(change) {
  for (const [key, value] of Object.entries(change)) {
    // Recruiting someone can open a guarded exit without changing any flags.
    if (key === "records") {
      reach.key = routes.key = null;
      if (Array.isArray(value)) view.bytes.clear();
    }
    if (Array.isArray(view.state[key]) && value && typeof value === "object" && !Array.isArray(value)) {
      for (const [index, entryValue] of Object.entries(value)) {
        view.state[key][Number(index)] = entryValue;
        if (key === "records") view.bytes.delete(Number(index));
      }
    } else {
      view.state[key] = value;
    }
  }
}

let pending = false;
function redraw() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    draw();
  });
}

// The feed: the game's Server-Sent Events in a browser; in the app, the same
// messages as `feed` events from the app's connection to the game.
function feedSource() {
  if (!app) return new EventSource("feed");
  const handlers = {};
  app.event.listen("feed", ({ payload }) => {
    for (const handler of handlers[payload.kind] ?? []) handler({ data: payload.data });
  }).then(() => app.core.invoke("feed_start", { address: wantedAddress() }))
    .catch(startupFailed);
  return { addEventListener: (kind, handler) => (handlers[kind] ??= []).push(handler) };
}

// The game address typed in the app, remembered on this device; empty looks
// for a game on this computer.
function savedAddress() {
  try {
    return localStorage.getItem("address") ?? "";
  } catch {
    return "";
  }
}

// Auto finds the game on this computer; Manual uses the typed address. Both
// are remembered on this device.
function connectMode() {
  try {
    return localStorage.getItem("connect-mode") === "manual" ? "manual" : "auto";
  } catch {
    return "auto";
  }
}

function wantedAddress() {
  return connectMode() === "manual" ? savedAddress() : "";
}

function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered: it still applies until the app closes.
  }
}

function addressForm() {
  const form = document.getElementById("address");
  const input = document.getElementById("address-input");
  input.value = savedAddress();
  form.dataset.mode = connectMode();
  for (const radio of form.querySelectorAll('input[name="connect-mode"]')) {
    radio.checked = radio.value === form.dataset.mode;
    radio.addEventListener("change", () => {
      form.dataset.mode = radio.value;
      remember("connect-mode", radio.value);
      // Auto looks for the game here at once; Manual waits for Connect.
      if (radio.value === "auto") app.core.invoke("feed_address", { address: "" });
    });
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const address = input.value.trim();
    remember("address", address);
    app.core.invoke("feed_address", { address });
  });
}

// A full state starts a game. The feed can stay open across an unload and
// the next disc, even when both games are standing on the same map.
function replaceGame(state) {
  if (!view.state && !state) return;
  artRound++;
  view.state = null;
  if (view.inBattle) drawBattle();
  if (view.open != null) {
    closePicture();
    closeDetail();
  }
  view.bytes.clear();
  view.beforeEvent = view.missedSeen = null;
  view.nav = view.ring = view.mapView = view.mapBounds = null;
  view.mapMarks = [];
  motion.actors.clear();
  motion.map = null;
  motion.span = motion.last = 0;
  reach.lastOpen = reach.key = routes.key = null;
  walk.key = walk.cost = walk.entry = null;
  view.names = { characters: [], items: [] };
  view.hpLayout = null;
  view.hpLoading = false;
  goalRing.shown = -1;
  goalRing.frames = [];
  for (const cache of [shown, pictures, floors, faces, plates, plateKeys]) cache.clear();
  resetFont();

  view.state = state;
  styleArt();
  if (!state) return;
  noteActors();
  noteMapView();
  loadGoalRing();
  readArt("names.json", (names) => {
    if (!names) return;
    view.names = names;
    loadFont();
    redraw();
  });
}

function connect() {
  const feed = feedSource();
  feed.addEventListener("hello", (event) => {
    // A connection can precede disc selection. Art is available with the
    // first non-null state, not necessarily when the server says hello.
    replaceGame(null);
    view.connected = true;
    view.dayTicks = JSON.parse(event.data).day_ticks;
    redraw();
  });
  feed.addEventListener("state", (event) => {
    replaceGame(JSON.parse(event.data));
    redraw();
  });
  feed.addEventListener("change", (event) => {
    if (!view.state) return;
    const change = JSON.parse(event.data);
    // The world clock and event values move every tick; they redraw nothing,
    // except value 3, the running story event.
    const quiet = Object.keys(change).every((key) => key === "clock" || key === "actors" || key === "landscape"
      || key === "battle" || key === "camera" || (key === "values" && !Object.hasOwn(change.values, "3")));
    applyChange(change);
    const turned = noteMapView();
    if (Object.hasOwn(change, "actors") || Object.hasOwn(change, "map")) noteActors();
    if (!quiet) redraw();
    // Moving characters redraw the map alone.
    else if (Object.hasOwn(change, "actors") || Object.hasOwn(change, "landscape")) redrawMap();
    if (quiet && (turned || Object.hasOwn(change, "battle"))) drawMap();
    // Each new minute: the clock, and the open sheet's stops.
    if (quiet && Object.hasOwn(change, "clock") && drawClock() && view.open != null) openDetail(view.open);
  });
  // The game closed: nothing it showed holds any more. The feed reconnects
  // on its own when the game runs again.
  feed.addEventListener("error", () => {
    view.connected = false;
    replaceGame(null);
    redraw();
  });
}

// The camp menu's back and tabs, the message box and the party frame, drawn
// by the feed's generic paths.
const STYLE_ART = {
  back: "paf/5/18/hide-2,3/join/common/opaque.png",
  font: "font.png",
  tab0: "paf/5/20/play-32/hide-2,3.png",
  tab1: "paf/5/22/play-32/hide-2,3.png",
  tab2: "paf/5/24/play-32/hide-2,3.png",
  tab0on: "paf/5/20/play-32,36/hide-2,3.png",
  tab1on: "paf/5/22/play-32,36/hide-2,3.png",
  tab2on: "paf/5/24/play-32,36/hide-2,3.png",
  message: "paf/6/1/end/only-0.png",
  party: "window/13/9/plates-2.png",
};

function styleArt() {
  for (const [name, path] of Object.entries(STYLE_ART)) {
    const image = view.state ? `url("${artUrl(path)}")` : "none";
    document.documentElement.style.setProperty(`--art-${name}`, image);
  }
}

function startupFailed(error) {
  const status = document.getElementById("connection");
  status.hidden = false;
  setText(status, `Tracker could not start. ${error.message ?? error}`);
}

async function initialize() {
  if (app) {
    addressForm();
    styleArt();
  }
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => {
      // A tab picked during a battle stays: the battle's end leaves it.
      if (view.inBattle) view.battlePicked = true;
      showTab(tab.dataset.tab);
    });
  }
  document.getElementById("detail-close").addEventListener("click", closeDetail);
  document.getElementById("map-canvas").addEventListener("mousemove", mapHover);
  document.getElementById("map-canvas").addEventListener("click", mapTap);
  window.addEventListener("resize", () => drawMap());
  document.getElementById("detail").addEventListener("click", (event) => {
    if (event.target.id === "detail") closeDetail();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".card, #map-canvas")) document.getElementById("tip").hidden = true;
  });
  document.getElementById("picture").addEventListener("click", closePicture);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!document.getElementById("picture").hidden) closePicture();
    else closeDetail();
  });
  // The pre-split path filter, remembered in this browser.
  try {
    view.side = localStorage.getItem("side") ?? "all";
  } catch {
    view.side = "all";
  }
  for (const radio of document.querySelectorAll('input[name="side"]')) {
    radio.checked = radio.value === view.side;
    radio.addEventListener("change", () => {
      view.side = radio.value;
      try {
        localStorage.setItem("side", view.side);
      } catch {
        // Not remembered: the filter still applies for this visit.
      }
      draw();
    });
  }
  setUpFullscreen();
  // No browser menu on right click, but text boxes keep theirs (paste).
  document.addEventListener("contextmenu", (event) => {
    if (!event.target.closest("input, textarea")) event.preventDefault();
  });
  const recruits = await fetch("data/recruits.json");
  if (!recruits.ok) throw new Error("Recruit data is missing.");
  view.data = await recruits.json();
  // The items each map's scripts give (chests, pots, crates), by map.
  view.items = await fetch("data/items.json").then((response) => (response.ok ? response.json() : {}))
    .catch(() => ({}));
  showTab("recruits");
  connect();
  draw();
}

function start() {
  return initialize().catch(startupFailed);
}

start();
