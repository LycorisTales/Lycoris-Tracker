// The tracker page: reads the game's Data Feed (/feed), the disc's names
// (/art/names.json) and the recruit rules (data/recruits.json), and shows who
// can be recruited now.
"use strict";

// In the app (Tauri), the game's feed and art come through the app, not the
// web view: art as the `art` link scheme, the feed as `feed` app events.
const app = globalThis.__TAURI__ ?? null;
const artUrl = (path) => (app ? app.core.convertFileSrc(path, "art") : `art/${path}`);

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
// (otherwise it runs a script, such as a guard turning him back). The walk
// starts where he stands and in the town room the game starts in (map 754):
// areas such as an optional event's own maps are left through their events,
// not their exits. Worked out again when the flags or his map change.
const TOWN_MAP = 754;
const reach = { key: null, maps: null };

function reachable(map) {
  const exits = view.data.exits;
  const start = view.state.map;
  if (!map || !exits) return true;
  const key = `${start}|${view.state.flags.join(",")}`;
  if (reach.key !== key) {
    const starts = [start, TOWN_MAP].filter((at) => exits[at]);
    const maps = new Set(starts);
    const queue = [...starts];
    while (queue.length) {
      const taken = new Set();
      for (const [exit, destination, checks] of exits[queue.pop()] ?? []) {
        if (taken.has(exit) || !allHold(checks, 0)) continue;
        taken.add(exit);
        if (destination && !maps.has(destination)) {
          maps.add(destination);
          queue.push(destination);
        }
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
  // Somewhere Jack cannot get to yet (an area still closed to him): where
  // they stand, or the map they join on when that is fixed. While a story
  // event runs, someone the game has not placed on any map is not there yet
  // (recruits met only through their own event, like Valkyrie, have no map).
  const at = r.site_map ?? view.state.person_maps[r.character];
  if (!view.storyOnly && (at ? !reachable(at) : storyEvent() !== 0)) return false;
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

// Where and when a step happens: " at [map], 17:10–19:00", one per window;
// a whole-day window has no times.
function placeAndTime(step) {
  const parts = [];
  step.at.forEach(([map, from, to], index) => {
    const same = index > 0 && step.at[index - 1][0] === map;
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
  const at = step.at?.length ? placeAndTime(step) : [];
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
  if (step.go != null) return el("span", {}, "Go to ", plate(step.go));
  return "";
}

// ---------------------------------------------------------------- glyphs

// The English disc's own glyphs for page text (art/font.json, art/font.png):
// each glyph is a 32-texel cell drawn at half width, one em tall, placed by
// its spacing-table advance. A character the font lacks keeps the page font.
const font = { metrics: null };

async function loadFont() {
  if (view.names.build !== "usa") return;
  try {
    const response = await fetch(artUrl("font.json"));
    if (!response.ok) return;
    font.metrics = await response.json();
    document.body.classList.add("glyph-font");
    const { columns, rows } = font.metrics;
    document.body.style.setProperty("--atlas-size", `${columns * 0.5}em ${rows}em`);
    glyphs(document.body);
  } catch {
    // No glyphs: the page font stays.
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
    const line = el("span", { class: "gl", "aria-label": text.trim() });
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
  return `${artUrl(`portrait/${c}.png`)}?v=${(hash >>> 0).toString(36)}`;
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
  setText(counts, `Recruited ${have} / ${total}`);
  counts.hidden = view.tab === "map";
  const url = portraitUrl(view.state.current_character);
  if (lead.getAttribute("src") !== url) lead.src = url;
}

function draw() {
  if (!view.data) return;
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
      // With a place and time shown, the time-of-day spot check says nothing more.
      const waits = (step.wait ?? []).filter((check) =>
        words(check, c) != null && !(step.at && Object.keys(check)[0] === "record_bit"));
      const ready = turn && waits.every((check) => holds(check, c));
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
      return el("li", { class: state }, el("span", { class: "line" }, stepText(step)), wait, image, answers);
    })));
  } else {
    const talk = ((r.talk ?? [])[gates.indexOf(best)] ?? []).filter((check) => words(check, c) != null);
    if (talk.length) {
      body.push(el("h3", {}, "When you talk to them"),
        el("ul", { class: "checks" }, ...talk.map((check) => checkItem(check, c))));
    }
  }
  const map = view.state.person_maps[c];
  if (map) {
    body.push(el("p", { class: "where" }, "Now at ",
      el("img", { class: "map-name", src: artUrl(`map/${map}.png`), alt: `map ${map}` })));
  }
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
// Which floor Jack can walk to: the map's normal floor drawn at half the
// canvas's pixels, cut by every wall line, split into the pieces a walk can
// join. Each usable exit is kept with the pieces its
// floor touches. Worked out again only when the map, its walls, the size or
// the exits change.
function exitReach(map, floor, lines, at, width, height) {
  const exits = usableExits(map, floor);
  const radius = view.state?.radius ?? 0;
  const [x0, y0] = at(0, 0);
  const [x1] = at(1, 0);
  const scale = x1 - x0;
  const key = JSON.stringify([map, width, height, x0, y0, scale, radius, view.state?.landscape,
    exits.map(({ destination, triangles }) => [destination, triangles.length])]);
  if (view.exitReach?.key === key) return view.exitReach;
  const q = 0.25 * (window.devicePixelRatio || 1) * 2;
  const [w, h] = [Math.max(1, Math.ceil(width * q)), Math.max(1, Math.ceil(height * q))];
  const mask = document.createElement("canvas");
  mask.width = w;
  mask.height = h;
  const m = mask.getContext("2d", { willReadFrequently: true });
  m.setTransform(q, 0, 0, q, 0, 0);
  const live = view.state?.landscape ?? [];
  m.fillStyle = "#fff";
  floor.groups.forEach((group, index) => {
    const state = live[index];
    const off = state ? (state[0] & 0x8000) !== 0 : group.off;
    if (group.kind !== 0 || off) return;
    const [ox, oz] = state ? [state[1], state[2]] : group.origin;
    const tr = group.triangles;
    for (let i = 0; i + 6 < tr.length; i += 7) {
      m.beginPath();
      m.moveTo(...at(tr[i] + ox, tr[i + 1] + oz));
      m.lineTo(...at(tr[i + 2] + ox, tr[i + 3] + oz));
      m.lineTo(...at(tr[i + 4] + ox, tr[i + 5] + oz));
      m.closePath();
      m.fill();
      // Neighbouring triangles touch without a seam.
      m.strokeStyle = "#fff";
      m.lineWidth = 1 / q;
      m.stroke();
    }
  });
  m.globalCompositeOperation = "destination-out";
  m.lineCap = "round";
  m.lineWidth = 1.5 / q;
  m.beginPath();
  for (const [ax, az, bx, bz] of lines) {
    m.moveTo(...at(ax, az));
    m.lineTo(...at(bx, bz));
  }
  m.stroke();
  const pixels = m.getImageData(0, 0, w, h).data;
  // Pieces: 4-connected runs of walkable pixels.
  const pieces = new Int32Array(w * h).fill(-1);
  let count = 0;
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (pieces[start] >= 0 || pixels[start * 4 + 3] < 128) continue;
    pieces[start] = count;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      const x = i % w;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= w * h || pieces[j] >= 0 || pixels[j * 4 + 3] < 128) continue;
        pieces[j] = count;
        stack.push(j);
      }
    }
    count += 1;
  }
  // The pieces each exit's floor lies in.
  const reached = exits.map(({ destination, triangles }) => {
    const own = document.createElement("canvas");
    own.width = w;
    own.height = h;
    const o = own.getContext("2d", { willReadFrequently: true });
    o.setTransform(q, 0, 0, q, 0, 0);
    o.fillStyle = "#fff";
    o.strokeStyle = "#fff";
    o.lineJoin = "round";
    o.lineWidth = 1 / q;
    let [cx, cz] = [0, 0];
    for (const triangle of triangles) {
      o.beginPath();
      triangle.forEach(([x, z], k) => (k ? o.lineTo(...at(x, z)) : o.moveTo(...at(x, z))));
      o.closePath();
      o.fill();
      o.stroke();
      cx += (triangle[0][0] + triangle[1][0] + triangle[2][0]) / 3;
      cz += (triangle[0][1] + triangle[1][1] + triangle[2][1]) / 3;
    }
    const covered = o.getImageData(0, 0, w, h).data;
    const touches = new Set();
    for (let i = 0; i < w * h; i++) if (covered[i * 4 + 3] >= 128 && pieces[i] >= 0) touches.add(pieces[i]);
    return { destination, triangles, middle: [cx / triangles.length, cz / triangles.length], touches };
  });
  view.exitReach = { key, w, h, q, pieces, exits: reached };
  return view.exitReach;
}

// The piece of floor under a point, or null.
function pieceAt(reach, at, [x, z]) {
  const [px, py] = at(x, z);
  const [ix, iy] = [Math.round(px * reach.q), Math.round(py * reach.q)];
  if (ix < 0 || iy < 0 || ix >= reach.w || iy >= reach.h) return null;
  const piece = reach.pieces[iy * reach.w + ix];
  return piece >= 0 ? piece : null;
}

// The piece of floor Jack stands on (the nearest walkable pixel within his
// radius), or null when he is not on this map's floor.
function jackPiece(reach, at, [x, z], radius) {
  const [px, py] = at(x, z);
  const [cx, cy] = [Math.round(px * reach.q), Math.round(py * reach.q)];
  const [ax] = at(0, 0);
  const [bx] = at(1, 0);
  const span = Math.ceil((radius * (bx - ax) + 4) * reach.q);
  let best = null;
  let distance = Infinity;
  for (let dy = -span; dy <= span; dy++) {
    for (let dx = -span; dx <= span; dx++) {
      const [ix, iy] = [cx + dx, cy + dy];
      if (ix < 0 || iy < 0 || ix >= reach.w || iy >= reach.h) continue;
      const piece = reach.pieces[iy * reach.w + ix];
      const d = dx * dx + dy * dy;
      if (piece >= 0 && d < distance) {
        distance = d;
        best = piece;
      }
    }
  }
  return best;
}

function usableExits(map, floor) {
  const rows = view.data.exits?.[map] ?? [];
  const leads = new Map();
  for (const [exit, destination, checks, knockOnly] of rows) {
    if (leads.has(exit) || !allHold(checks, 0)) continue;
    // A house door Jack only knocks at: its people answer, he stays out.
    leads.set(exit, knockOnly ? 0 : destination);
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
  return [...exits.values()];
}

function floorOf(map) {
  if (!floors.has(map)) {
    floors.set(map, undefined);
    fetch(artUrl(`floor/${map}.json`))
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null)
      .then((data) => {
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
// (the game removes them once beaten), as the feed marks them.
const isEnemy = ({ c, encounter }) => encounter === 1 && c >= (view.state?.records.length ?? Infinity);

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
async function loadHpLayout() {
  try {
    const response = await fetch(artUrl("hp.json"));
    if (response.ok) view.hpLayout = await response.json();
  } catch {
    // No disc yet: asked again at the next connection.
  }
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
      swapPicture(card, artUrl(`card/${c}/${variant}/${hp === 0 ? 1 : 0}.png`));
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
const battleView = { cards: null, rows: new Map(), order: "" };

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
  const on = all.length > 0;
  // A battle starting brings its view up; its end goes back to the tab shown
  // before it.
  const started = on && !view.inBattle;
  const ended = !on && view.inBattle;
  view.inBattle = on;
  if (started) {
    view.beforeBattle = view.tab;
    if (view.tab !== "map") {
      showTab("map");
      return;
    }
  }
  if (ended && view.beforeBattle && view.beforeBattle !== view.tab) {
    const back = view.beforeBattle;
    view.beforeBattle = null;
    showTab(back);
    return;
  }
  const tab = document.querySelector('[data-tab="map"]');
  if (tab.dataset.text !== (on ? "Battle" : "Map")) {
    setText(tab, on ? "Battle" : "Map");
    glyphs(tab);
  }
  // The map's name and the lead's portrait say nothing in battle.
  document.getElementById("where").hidden = on;
  document.getElementById("lead-card").hidden = on;
  const panel = document.getElementById("battle");
  panel.hidden = !on;
  document.getElementById("map-canvas").hidden = on;
  if (!on || view.tab !== "map") {
    if (battleView.cards) {
      panel.replaceChildren();
      battleView.cards = null;
      battleView.rows.clear();
      battleView.order = "";
    }
    return;
  }
  if (!view.hpLayout) {
    loadHpLayout().then(() => {
      if (view.hpLayout) drawBattle();
    });
    return;
  }
  const hero = all.find(({ mark }) => mark === 1);
  const side = hero?.team;
  // Each fighter keyed by its place in the battle's pool.
  const keyed = all.map((fighter, index) => ({ ...fighter, key: `${index}:${fighter.c}:${fighter.variant}` }));
  const allies = keyed.filter(({ team }) => team === side);
  const foes = keyed.filter(({ team, hp }) => team !== side && hp > 0);
  const target = keyed.find(({ mark, team, hp }) => mark === 2 && (team === side || hp > 0));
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

function drawMap() {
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
  // +z up.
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
  // `top` is the largest z (drawn at the top), `bottom` the smallest.
  let [left, top, right, bottom] = [Infinity, -Infinity, -Infinity, Infinity];
  for (const [x1, z1, x2, z2] of lines) {
    left = Math.min(left, x1, x2);
    right = Math.max(right, x1, x2);
    top = Math.max(top, z1, z2);
    bottom = Math.min(bottom, z1, z2);
  }
  // Room for the items too. Characters and enemies past the walls do not
  // widen the map, and on one map it never shrinks, so it holds still.
  for (const [x, z] of (view.items?.[map] ?? []).map((item) => itemSpot(floor, item)).filter(Boolean)) {
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.max(top, z);
    bottom = Math.min(bottom, z);
  }
  const held = view.mapBounds?.map === map ? view.mapBounds : null;
  if (held) {
    left = Math.min(left, held.left);
    right = Math.max(right, held.right);
    top = Math.max(top, held.top);
    bottom = Math.min(bottom, held.bottom);
  }
  view.mapBounds = { map, left, right, top, bottom };
  const pad = 24;
  const scale = Math.min((width - 2 * pad) / Math.max(right - left, 1),
    (window.innerHeight * 0.75 - 2 * pad) / Math.max(top - bottom, 1));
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
  const at = (x, z) => [pad + (x - left) * scale, pad + (top - z) * scale];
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
  // Where Jack can walk from where he stands.
  const reach = exitReach(map, floor, lines, at, width, height);
  const jack = keyedActors().find(({ c }) => c === view.state.current_character);
  const piece = jack ? jackPiece(reach, at, [jack.x, jack.z], view.state.radius ?? 0) : null;
  view.mapMarks = [];
  for (const item of view.items?.[map] ?? []) {
    let spot = itemSpot(floor, item);
    if (!spot) continue;
    // One off the floor Jack walks on is drawn on the nearest wall line.
    if (piece != null && pieceAt(reach, at, spot) !== piece) spot = nearestOnLine(lines, spot) ?? spot;
    const [px, py] = at(spot[0], spot[1]);
    const taken = flagValue(item.flag[0], item.flag[1]) === 3;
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
    view.mapMarks.push({ px, py, r: d + 4, title: item.items.map(itemName).join(", ") });
  }
  const now = performance.now();
  let moving = false;
  // Exits Jack can take and walk to from where he stands: their floor shaded,
  // and the destination's name plate beside it.
  {
    for (const { destination, triangles, middle, touches } of reach.exits) {
      if (piece != null && !touches.has(piece)) continue;
      g.fillStyle = "rgba(60, 120, 70, 0.4)";
      g.strokeStyle = "rgba(40, 90, 50, 0.6)";
      g.lineWidth = 1;
      for (const triangle of triangles) {
        g.beginPath();
        triangle.forEach(([x, z], k) => (k ? g.lineTo(...at(x, z)) : g.moveTo(...at(x, z))));
        g.closePath();
        g.fill();
        g.stroke();
      }
      const plate = plateOf(destination);
      if (!plate) continue;
      const [px, py] = at(...middle);
      const h = 26 * unit;
      const w = plate.naturalWidth * (h / plate.naturalHeight);
      // Kept inside the canvas.
      const x = Math.max(2, Math.min(width - w - 2, px - w / 2));
      const y = Math.max(2, Math.min(height - h - 2, py - h - 6));
      g.drawImage(plate, x, y, w, h);
    }
  }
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
    view.mapMarks.push({ px, py, r: face ? size / 2 : 6, title: view.names.characters[c] ? nameOf(c) : "" });
  }
  if (moving) redrawMap();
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

function mapTap(event) {
  const title = mapMarkAt(event)?.title;
  if (title) showTip(event, title);
}

// ---------------------------------------------------------------- feed

function applyChange(change) {
  for (const [key, value] of Object.entries(change)) {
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
  }).then(() => app.core.invoke("feed_start", { address: wantedAddress() }));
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

function connect() {
  const feed = feedSource();
  feed.addEventListener("hello", () => {
    view.connected = true;
    // The card layout comes from the game just reached.
    view.hpLayout = null;
    // In the app the art comes from the game just found: what failed before
    // (another address, or none yet) is asked for again.
    if (app) {
      styleArt();
      if (!font.metrics) loadFont().then(redraw);
    }
    redraw();
  });
  feed.addEventListener("state", (event) => {
    view.state = JSON.parse(event.data);
    view.bytes.clear();
    noteActors();
    // Names come from the disc; a page opened before one was loaded asks again.
    if (view.state && !view.names.characters.length) loadNames().then(redraw);
    redraw();
  });
  feed.addEventListener("change", (event) => {
    if (!view.state) return;
    const change = JSON.parse(event.data);
    // The world clock and event values move every tick; they redraw nothing,
    // except value 3, the running story event.
    const quiet = Object.keys(change).every((key) => key === "clock" || key === "actors" || key === "landscape"
      || key === "battle" || (key === "values" && !Object.hasOwn(change.values, "3")));
    applyChange(change);
    if (Object.hasOwn(change, "actors") || Object.hasOwn(change, "map")) noteActors();
    if (!quiet) redraw();
    // Moving characters redraw the map alone.
    else if (Object.hasOwn(change, "actors") || Object.hasOwn(change, "landscape")) redrawMap();
    if (quiet && Object.hasOwn(change, "battle")) drawMap();
  });
  // The game closed: nothing it showed holds any more. The feed reconnects
  // on its own when the game runs again.
  feed.addEventListener("error", () => {
    view.connected = false;
    view.state = null;
    view.missedSeen = null;
    redraw();
  });
}

async function loadNames() {
  try {
    const response = await fetch(artUrl("names.json"));
    if (response.ok) view.names = await response.json();
  } catch {
    // No disc yet: the next state asks again.
  }
  if (!font.metrics) await loadFont();
}

const STYLE_ART = { back: "back.png", font: "font.png", tab0: "tab/0.png", tab1: "tab/1.png", tab2: "tab/2.png",
  tab0on: "tab/0-on.png", tab1on: "tab/1-on.png", tab2on: "tab/2-on.png", message: "message.png",
  party: "party.png" };

// The stylesheet's pictures from the app's art scheme; each connection asks
// for them afresh.
let artRound = 0;
function styleArt() {
  artRound += 1;
  for (const [name, path] of Object.entries(STYLE_ART)) {
    document.documentElement.style.setProperty(`--art-${name}`, `url("${artUrl(path)}?c=${artRound}")`);
  }
}

async function start() {
  if (app) {
    addressForm();
    styleArt();
  }
  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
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
  view.data = await fetch("data/recruits.json").then((response) => response.json());
  // The items each map's scripts give (chests, pots, crates), by map.
  view.items = await fetch("data/items.json").then((response) => (response.ok ? response.json() : {}))
    .catch(() => ({}));
  showTab("recruits");
  connect();
  draw();
  // The first names request reads the disc's art; the feed does not wait.
  loadNames().then(redraw);
}

start();
