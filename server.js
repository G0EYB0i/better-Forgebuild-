
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 25000, pingTimeout: 20000 });
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const W = 180, H = 90, TILE = 32;
const TREE_REGROW_TIME = 60000;
const BERRY_REGROW_TIME = 45000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

let accounts = {};
try { accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8")); } catch (_) {}
const sessions = new Map();
const lastSaveAt = new Map();

function saveAccounts() {
  const tmp = ACCOUNTS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(accounts));
  fs.renameSync(tmp, ACCOUNTS_FILE);
}

function cleanName(value) {
  return String(value || "").trim().slice(0, 16);
}

function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function validCredentials(username, password) {
  return typeof username === "string" &&
    /^[a-zA-Z0-9_]{3,16}$/.test(username) &&
    typeof password === "string" &&
    password.length >= 8 &&
    password.length <= 128;
}

app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};

  if (!validCredentials(username, password)) {
    return res.status(400).json({
      error: "Use a 3–16 character username and a password of at least 8 characters."
    });
  }

  const key = username.toLowerCase();

  if (accounts[key]) {
    return res.status(409).json({ error: "That username is already taken." });
  }

  const salt = crypto.randomBytes(16).toString("hex");

  accounts[key] = {
    username: cleanName(username),
    salt,
    passwordHash: passwordHash(password, salt),
    state: null
  };

  saveAccounts();

  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, key);

  res.json({
    token,
    username: accounts[key].username,
    state: accounts[key].state
  });
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};

  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({ error: "Enter your username and password." });
  }

  const key = username.toLowerCase();
  const account = accounts[key];

  if (!account) {
    return res.status(401).json({ error: "Username or password is incorrect." });
  }

  const actual = Buffer.from(passwordHash(password, account.salt), "hex");
  const expected = Buffer.from(account.passwordHash, "hex");

  if (actual.length !== expected.length ||
      !crypto.timingSafeEqual(actual, expected)) {
    return res.status(401).json({ error: "Username or password is incorrect." });
  }

  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, key);

  res.json({
    token,
    username: account.username,
    state: account.state || null
  });
});

// WORLD GENERATION

function surfaceAt(x) {
  return 27 + Math.floor(
    Math.sin(x * 0.11) * 3 +
    Math.sin(x * 0.037) * 5
  );
}

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = surfaceAt(x);

      if (y < surface) return 0;
      if (y === surface) return 1;
      if (y < surface + 5) return Math.random() < 0.12 ? 3 : 2;
      if (y > H - 5) return 5;

      return Math.random() < 0.10 ? 3 : 2;
    })
  );
}

const world = generateWorld();

const fluidSources = [];
const fluidFlows = new Map();

const fluidSourceKey = (x, y) => `${x},${y}`;

// ORE CHUNKS

function placeOreVeins(tile, minY, maxY, veinCount, minSize = 1, maxSize = 5) {
  for (let vein = 0; vein < veinCount; vein++) {
    const startX = 3 + Math.floor(Math.random() * (W - 6));
    const startY = minY + Math.floor(Math.random() * (maxY - minY + 1));

    if (world[startY]?.[startX] !== 2 &&
        world[startY]?.[startX] !== 3) continue;

    const wanted = minSize +
      Math.floor(Math.random() * (maxSize - minSize + 1));

    const placed = new Set();
    const frontier = [[startX, startY]];

    while (frontier.length && placed.size < wanted) {
      const pick = Math.floor(Math.random() * frontier.length);
      const [x, y] = frontier.splice(pick, 1)[0];

      const key = `${x},${y}`;

      if (placed.has(key) ||
          x < 1 || x >= W - 1 ||
          y < minY || y > maxY) continue;

      if (world[y]?.[x] !== 2 &&
          world[y]?.[x] !== 3) continue;

      world[y][x] = tile;
      placed.add(key);

      const neighbors = [
        [x + 1, y],
        [x - 1, y],
        [x, y + 1],
        [x, y - 1]
      ];

      for (const n of neighbors) {
        if (Math.random() < 0.72) frontier.push(n);
      }
    }
  }
}

// WATER PONDS: FIXED Y LEVEL

function addWaterPonds() {
  const waterLine = 32;
  let made = 0;

  for (let attempt = 0; attempt < 100 && made < 8; attempt++) {
    const cx = 8 + Math.floor(Math.random() * (W - 16));
    const width = 2 + Math.floor(Math.random() * 3);

    let valid = true;

    for (let x = cx - width; x <= cx + width; x++) {
      if (surfaceAt(x) < waterLine - 1) {
        valid = false;
        break;
      }
    }

    if (!valid) continue;

    for (let x = cx - width; x <= cx + width; x++) {
      world[waterLine - 1][x] = 0;

      for (let y = waterLine; y <= waterLine + 2; y++) {
        world[y][x] = 17;
      }

      world[waterLine + 3][x] = 3;
    }

    fluidSources.push({
      x: cx,
      y: waterLine,
      type: 17,
      radius: 8
    });

    made++;
  }
}

// UNDERGROUND LAVA POOLS

function addLavaPools() {
  for (let n = 0; n < 7; n++) {
    const cx = 8 + Math.floor(Math.random() * (W - 16));
    const cy = 55 + Math.floor(Math.random() * 25);

    const rx = 2 + Math.floor(Math.random() * 3);
    const ry = 2;

    for (let y = cy - ry; y <= cy + ry; y++) {
      for (let x = cx - rx - 1; x <= cx + rx + 1; x++) {
        if (x < 1 || x >= W - 1 || y < 40 || y >= H - 5) continue;

        const edge =
          Math.abs(x - cx) === rx + 1 ||
          y === cy - ry ||
          y === cy + ry;

        if (edge && Math.random() < 0.72) {
          world[y][x] = 15;
        } else if (Math.abs(x - cx) <= rx && y >= cy - 1) {
          world[y][x] = 0;
        }
      }
    }

    // Scattered obsidian around the chamber.
    for (let i = 0; i < 4; i++) {
      const ox = cx - rx - 1 +
        Math.floor(Math.random() * (rx * 2 + 3));

      const oy = cy - 2 + Math.floor(Math.random() * 5);

      if (world[oy]?.[ox] !== undefined && world[oy][ox] !== 5) {
        world[oy][ox] = 15;
      }
    }

    const lavaY = cy + 1;

    for (let x = cx - 1; x <= cx + 1; x++) {
      if (world[lavaY]?.[x] !== undefined &&
          world[lavaY][x] !== 15) {
        world[lavaY][x] = 16;
      }
    }

    fluidSources.push({
      x: cx,
      y: lavaY,
      type: 16,
      radius: 5
    });
  }
}

// MATERIAL DEPTH RANGES

function decorateUnderground() {
  // Coal: 3–9 ores per chunk.
  placeOreVeins(10, 36, 78, 30, 3, 9);

  // Copper: less common.
  placeOreVeins(4, 33, 55, 12, 1, 5);

  // Iron.
  placeOreVeins(11, 42, 70, 17, 1, 5);

  // Gold.
  placeOreVeins(12, 56, 81, 10, 1, 5);

  // Diamond.
  placeOreVeins(13, 67, 86, 7, 1, 5);

  // Emerald.
  placeOreVeins(14, 76, 87, 4, 1, 5);

  addWaterPonds();
  addLavaPools();
}

decorateUnderground();

// FLUID FLOW SYSTEM

function fluidCellCovered(x, y) {
  if (y <= 0) return true;

  const above = world[y - 1]?.[x];

  const solidAbove =
    above !== 0 &&
    above !== 16 &&
    above !== 17;

  return solidAbove || !!structures[`${x},${y - 1}`];
}

function setFluidCell(x, y, type, sourceKey, distance) {
  if (x < 1 || x >= W - 1 || y < 1 || y >= H - 5) {
    return false;
  }

  if (world[y][x] !== 0 || structures[`${x},${y}`]) {
    return false;
  }

  world[y][x] = type;

  fluidFlows.set(fluidSourceKey(x, y), {
    type,
    sourceKey,
    distance
  });

  io.emit("tileUpdate", {
    x,
    y,
    tile: type,
    fluid: true
  });

  return true;
}

function removeFlowsForSource(sourceKey) {
  for (const [key, flow] of fluidFlows) {
    if (flow.sourceKey !== sourceKey) continue;

    const [x, y] = key.split(",").map(Number);

    if (world[y]?.[x] === flow.type) {
      world[y][x] = 0;

      io.emit("tileUpdate", {
        x,
        y,
        tile: 0,
        fluid: true
      });
    }

    fluidFlows.delete(key);
  }
}

function flowTick() {
  for (const source of fluidSources) {
    const sourceKey = fluidSourceKey(source.x, source.y);

    if (world[source.y]?.[source.x] !== source.type) continue;

    // A solid block above the source stops its flow.
    if (fluidCellCovered(source.x, source.y)) {
      removeFlowsForSource(sourceKey);
      continue;
    }

    const cells = [{
      x: source.x,
      y: source.y,
      distance: 0
    }];

    for (const [key, flow] of fluidFlows) {
      if (flow.sourceKey !== sourceKey) continue;

      const [x, y] = key.split(",").map(Number);

      cells.push({
        x,
        y,
        distance: flow.distance
      });
    }

    for (const cell of cells) {
      if (fluidCellCovered(cell.x, cell.y)) continue;

      const belowY = cell.y + 1;

      // Fluids flow downward first.
      if (belowY < H - 5 &&
          world[belowY]?.[cell.x] === 0 &&
          !structures[`${cell.x},${belowY}`]) {

        setFluidCell(
          cell.x,
          belowY,
          source.type,
          sourceKey,
          cell.distance
        );

        continue;
      }

      // If blocked underneath, fluids spread sideways.
      if (cell.distance >= source.radius) continue;

      const directions = Math.random() < 0.5
        ? [-1, 1]
        : [1, -1];

      for (const dx of directions) {
        if (world[cell.y]?.[cell.x + dx] === 0 &&
            !structures[`${cell.x + dx},${cell.y}`]) {

          setFluidCell(
            cell.x + dx,
            cell.y,
            source.type,
            sourceKey,
            cell.distance + 1
          );

          break;
        }
      }
    }
  }
}

setInterval(flowTick, 650);

// SKY CRYSTALS

const skyCrystals = [];
let nextSkyCrystalId = 1;

function animateSkyCrystal(crystal, targetY) {
  if (!skyCrystals.includes(crystal) || crystal.y >= targetY) return;

  crystal.y = Math.min(targetY, crystal.y + 9);

  io.emit("skyCrystalUpdate", crystal);

  if (crystal.y < targetY) {
    setTimeout(() => animateSkyCrystal(crystal, targetY), 100);
  }
}

function spawnSkyCrystal() {
  const x = 5 + Math.floor(Math.random() * (W - 10));

  let surface = 28;

  for (let y = 1; y < H; y++) {
    if ([1, 17].includes(world[y][x])) {
      surface = y;
      break;
    }
  }

  const targetY = Math.max(3, surface - 4) * TILE;

  const crystal = {
    id: nextSkyCrystalId++,
    x: x * TILE + 16,
    y: 2 * TILE
  };

  skyCrystals.push(crystal);

  io.emit("skyCrystalSpawn", crystal);

  animateSkyCrystal(crystal, targetY);
}

setInterval(() => {
  if (skyCrystals.length < 2 && Math.random() < 0.12) {
    spawnSkyCrystal();
  }
}, 60000);

// TREES AND BERRY BUSHES

const trees = [];
const berryBushes = [];

let nextTreeId = 1;
let nextBushId = 1;

function createTree(x, y, height) {
  return { id: nextTreeId++, x, y, height };
}

function createBerryBush(x, y) {
  return {
    id: nextBushId++,
    x,
    y,
    berries: true,
    regrowAt: 0
  };
}

function generateTrees() {
  for (let x = 5; x < W - 5; x++) {
    if (Math.random() > 0.075) continue;

    let surfaceY = -1;

    for (let y = 1; y < H; y++) {
      if (world[y][x] === 1) {
        surfaceY = y;
        break;
      }
    }

    if (surfaceY > 0 &&
        !trees.some(t => Math.abs(t.x - x) < 4)) {
      trees.push(
        createTree(x, surfaceY, 3 + Math.floor(Math.random() * 3))
      );
    }
  }
}

function generateBerryBushes() {
  for (let x = 3; x < W - 3; x++) {
    if (Math.random() > 0.055) continue;

    let surfaceY = -1;

    for (let y = 1; y < H; y++) {
      if (world[y][x] === 1) {
        surfaceY = y;
        break;
      }
    }

    if (surfaceY < 1) continue;

    const tooCloseToTree =
      trees.some(t => Math.abs(t.x - x) < 2);

    const tooCloseToBush =
      berryBushes.some(b => Math.abs(b.x - x) < 3);

    if (!tooCloseToTree && !tooCloseToBush) {
      berryBushes.push(createBerryBush(x, surfaceY));
    }
  }
}

generateTrees();
generateBerryBushes();

// PLAYER DATA

const players = Object.create(null);
const drops = [];
const structures = Object.create(null);

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "wood", "plank", "sticks", "fiber", "berries",
  "rope", "copper_ore", "copper_ingot", "iron_ore", "iron_ingot",
  "gold_ore", "gold_ingot", "coal", "diamond", "emerald", "obsidian",
  "crystal", "star_shard", "leather", "gel", "wood_sword", "wood_pick",
  "wood_shovel", "wood_hoe", "wood_axe", "stone_pick", "copper_pick",
  "iron_pick", "diamond_pick", "emerald_pick", "copper_sword",
  "grappling_hook", "glider", "wood_helmet", "wood_chest", "wood_legs",
  "wood_boots", "iron_helmet", "iron_chest", "iron_legs", "iron_boots",
  "gold_helmet", "gold_chest", "gold_legs", "gold_boots",
  "diamond_helmet", "diamond_chest", "diamond_legs", "diamond_boots",
  "emerald_helmet", "emerald_chest", "emerald_legs", "emerald_boots",
  "lantern", "campfire", "build_table", "workbench", "smelter", "wall",
  "platform", "healing_potion", "storm_bow", "wind_totem", "void_blink"
]);

function cleanStack(value) {
  if (!value || typeof value !== "object" ||
      !ITEM_IDS.has(value.item)) return null;

  const count = Number(value.count);

  if (!Number.isInteger(count) || count < 1 || count > 64) {
    return null;
  }

  return {
    item: value.item,
    count
  };
}

function cleanSlots(value, length) {
  return Array.from({ length }, (_, i) =>
    cleanStack(Array.isArray(value) ? value[i] : null)
  );
}

function cleanLook(value) {
  const fallback = {
    shirt: "#3b82f6",
    pants: "#34445f",
    skin: "#d9a078",
    hair: "#49301f"
  };

  const result = {};

  for (const key of Object.keys(fallback)) {
    const color =
      value && typeof value[key] === "string"
        ? value[key]
        : fallback[key];

    result[key] = /^#[0-9a-fA-F]{6}$/.test(color)
      ? color
      : fallback[key];
  }

  return result;
}

function validTile(x, y) {
  return Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 && x < W &&
    y >= 0 && y < H;
}

function closeEnough(player, x, y, distance = 180) {
  return Math.hypot(
    x * TILE + 16 - (player.x + 12),
    y * TILE + 16 - (player.y + 15)
  ) <= distance;
}

function makeDrop(x, y, item, amount, by) {
  const drop = {
    id: `${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
    x,
    y,
    item,
    amount
  };

  if (by) drop.by = by;

  drops.push(drop);
  io.emit("newDrop", drop);

  return drop;
}

function scheduleTreeRegrowth(x, y, height) {
  setTimeout(() => {
    if (world[y]?.[x] !== 1 ||
        trees.some(t => Math.abs(t.x - x) < 4)) return;

    const tree = createTree(x, y, height);

    trees.push(tree);
    io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

function scheduleBerryRegrowth(bush) {
  setTimeout(() => {
    const current = berryBushes.find(b => b.id === bush.id);
    if (!current) return;

    current.berries = true;
    current.regrowAt = 0;

    io.emit("berryBushUpdate", current);
  }, BERRY_REGROW_TIME);
}

// MULTIPLAYER

io.on("connection", socket => {

  socket.on("join", payload => {
    if (players[socket.id]) return;

    const token =
      payload && typeof payload === "object"
        ? payload.token
        : "";

    const key = sessions.get(token);

    if (!key || !accounts[key]) {
      socket.emit("auth:error", "Please log in again.");
      return;
    }

    const account = accounts[key];
    const saved = account.state || {};
    const look = cleanLook(payload.look || saved.look || {});

    let x = Number.isFinite(saved.x)
      ? saved.x
      : (8 + Math.floor(Math.random() * 10)) * TILE;

    let y = Number.isFinite(saved.y) ? saved.y : 350;

    if (!Number.isFinite(saved.y)) {
      const column = Math.floor(x / TILE);

      for (let row = 1; row < H; row++) {
        if (world[row][column] === 1 ||
            world[row][column] === 17) {
          y = row * TILE - 30;
          break;
        }
      }
    }

    x = clamp(x, 0, W * TILE - 24);
    y = clamp(y, 0, H * TILE - 30);

    socket.accountKey = key;

    const savedGear =
      saved.gear && typeof saved.gear === "object"
        ? saved.gear
        : {};

    const allowedGear = new Set([
      "wood", "iron", "gold", "diamond", "emerald"
    ]);

    const gearValue = slot => {
      const v = savedGear[slot];

      return typeof v === "string" &&
        allowedGear.has(v.split("_")[0]) &&
        /_(helmet|chest|legs|boots)$/.test(v)
        ? v
        : null;
    };

    const player = {
      id: socket.id,
      username: account.username,
      name: account.username,
      x,
      y,
      vx: 0,
      vy: 0,
      facing: 1,
      look,
      hp: 100,
      hotbar: cleanSlots(saved.hotbar, 8),
      gear: {
        helmet: gearValue("helmet"),
        chest: gearValue("chest"),
        legs: gearValue("legs"),
        boots: gearValue("boots")
      }
    };

    players[socket.id] = player;

    socket.emit("init", {
      id: socket.id,
      world,
      players,
      drops,
      structures,
      trees,
      berryBushes,
      skyCrystals,
      W,
      H,
      savedState: saved
    });

    socket.broadcast.emit("playerJoin", player);
  });

  socket.on("hotbar:sync", value => {
    const me = players[socket.id];

    if (!me || !Array.isArray(value)) return;

    me.hotbar = cleanSlots(value, 8);
  });

  socket.on("move", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const px = Number(p.x);
    const py = Number(p.y);
    const vx = Number(p.vx);
    const vy = Number(p.vy);

    if (Number.isFinite(px)) {
      me.x = clamp(px, 0, W * TILE - 24);
    }

    if (Number.isFinite(py)) {
      me.y = clamp(py, 0, H * TILE - 30);
    }

    me.vx = Number.isFinite(vx) ? clamp(vx, -900, 900) : 0;
    me.vy = Number.isFinite(vy) ? clamp(vy, -900, 900) : 0;
    me.facing = p.facing < 0 ? -1 : 1;

    if (p.look && typeof p.look === "object") {
      me.look = cleanLook(p.look);
    }

    socket.broadcast.emit("playerMove", me);
  });

  // MINING

  socket.on("break", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (!validTile(x, y) || !closeEnough(me, x, y, 180)) return;

    const tile = world[y][x];

    if (!tile || tile === 5 || tile === 16 || tile === 17) return;

    const tool = me.hotbar?.[Number(p.slot)]?.item;

    const tiers = {
      wood_pick: 1,
      stone_pick: 2,
      copper_pick: 3,
      iron_pick: 4,
      diamond_pick: 5,
      emerald_pick: 6
    };

    const tier = tiers[tool] || 0;

    const required = ({
      3: 1,
      4: 2,
      10: 1,
      11: 2,
      12: 4,
      13: 4,
      14: 5,
      15: 5,
      18: 6
    })[tile] || 0;

    if (tile === 18 && tier < 6) return;

    if (required && tier < required) {
      socket.emit(
        "mineDenied",
        "Your pickaxe is not strong enough for this material."
      );
      return;
    }

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) return;

    me.lastBreakAt = now;
    world[y][x] = 0;

    const item = ({
      1: "grass",
      2: "dirt",
      3: "stone",
      4: "copper_ore",
      6: "wall",
      7: "platform",
      8: "wood",
      9: "plank",
      10: "coal",
      11: "iron_ore",
      12: "gold_ore",
      13: "diamond",
      14: "emerald",
      15: "obsidian",
      18: "crystal"
    })[tile] || "stone";

    const drop = {
      id: `${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
      x: x * TILE + 16,
      y: y * TILE + 16,
      item,
      amount: 1
    };

    drops.push(drop);

    io.emit("tileUpdate", {
      x,
      y,
      tile: 0,
      drop,
      by: socket.id
    });
  });

  socket.on("breakSkyCrystal", payload => {
    const me = players[socket.id];

    const id = Number(
      payload && typeof payload === "object"
        ? payload.id
        : payload
    );

    const slot = Number(
      payload && typeof payload === "object"
        ? payload.slot
        : -1
    );

    if (!me ||
        !Number.isInteger(slot) ||
        me.hotbar?.[slot]?.item !== "emerald_pick") return;

    const index = skyCrystals.findIndex(c => c.id === id);

    if (index < 0) return;

    const crystal = skyCrystals[index];

    if (Math.hypot(
      me.x + 12 - crystal.x,
      me.y + 15 - crystal.y
    ) > 190) return;

    skyCrystals.splice(index, 1);

    makeDrop(crystal.x, crystal.y, "crystal", 1, socket.id);

    io.emit("skyCrystalRemove", crystal.id);
  });

  // TREES

  socket.on("breakTree", id => {
    const me = players[socket.id];

    if (!me) return;

    const index = trees.findIndex(t => t.id === Number(id));

    if (index < 0) return;

    const tree = trees[index];

    const centerX = tree.x * TILE + 16;
    const centerY = tree.y * TILE - tree.height * TILE / 2;

    if (Math.hypot(
      me.x + 12 - centerX,
      me.y + 15 - centerY
    ) > 190) return;

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) return;

    me.lastBreakAt = now;

    trees.splice(index, 1);

    const woodAmount = 2 + Math.floor(Math.random() * 4);
    const fiberAmount = 4 + Math.floor(Math.random() * 3);

    makeDrop(
      centerX,
      tree.y * TILE - 10,
      "wood",
      woodAmount,
      socket.id
    );

    makeDrop(
      centerX + 12,
      tree.y * TILE - 18,
      "fiber",
      fiberAmount,
      socket.id
    );

    io.emit("treeRemove", tree.id);

    scheduleTreeRegrowth(tree.x, tree.y, tree.height);
  });

  // BERRIES

  socket.on("harvestBerryBush", id => {
    const me = players[socket.id];

    const reply = result => socket.emit("berryHarvestResult", {
      id: Number(id),
      ...result
    });

    if (!me || !Number.isInteger(Number(id))) {
      return reply({ ok: false, reason: "Invalid berry bush." });
    }

    const bush = berryBushes.find(b => b.id === Number(id));

    if (!bush) {
      return reply({
        ok: false,
        reason: "That berry bush no longer exists."
      });
    }

    if (!closeEnough(me, bush.x, bush.y, 170)) {
      return reply({
        ok: false,
        reason: "Move closer to harvest the berries."
      });
    }

    if (!bush.berries) {
      return reply({
        ok: false,
        reason: "This bush is growing more berries."
      });
    }

    bush.berries = false;
    bush.regrowAt = Date.now() + BERRY_REGROW_TIME;

    io.emit("berryBushUpdate", bush);

    reply({
      ok: true,
      item: "berries",
      amount: 3
    });

    scheduleBerryRegrowth(bush);
  });

  // STRUCTURES

  socket.on("breakStructure", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (!validTile(x, y) || !closeEnough(me, x, y, 180)) return;

    const key = `${x},${y}`;
    const structure = structures[key];

    if (!structure || structure.kind !== "build_table") return;

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) return;

    me.lastBreakAt = now;

    delete structures[key];

    makeDrop(
      x * TILE + 16,
      y * TILE + 16,
      "build_table",
      1,
      socket.id
    );

    io.emit("structureUpdate", {
      key,
      value: null
    });
  });

  socket.on("place", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") => socket.emit("placementResult", {
      requestId: p?.requestId,
      ok,
      reason
    });

    if (!me || !p) {
      return reply(false, "Not connected to the world.");
    }

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));
    const tile = Number(p.tile);

    if (!validTile(x, y) ||
        world[y][x] !== 0 ||
        ![1, 2, 3, 6, 7, 8, 9].includes(tile) ||
        structures[`${x},${y}`]) {
      return reply(false, "That space is occupied.");
    }

    if (!closeEnough(me, x, y, 170)) {
      return reply(false, "Move closer to place that block.");
    }

    const overlaps =
      x * TILE < me.x + 24 &&
      (x + 1) * TILE > me.x &&
      y * TILE < me.y + 30 &&
      (y + 1) * TILE > me.y;

    if (overlaps) {
      return reply(false, "You cannot place a block inside yourself.");
    }

    world[y][x] = tile;

    io.emit("tileUpdate", { x, y, tile });

    reply(true);
  });

  socket.on("dropPickup", id => {
    const me = players[socket.id];

    if (!me || typeof id !== "string") return;

    const index = drops.findIndex(d => d.id === id);

    if (index < 0) return;

    const drop = drops[index];

    if (Math.hypot(
      drop.x - (me.x + 12),
      drop.y - (me.y + 15)
    ) > 65) return;

    drops.splice(index, 1);

    io.emit("dropRemove", id);

    socket.emit("picked", {
      id: drop.id,
      item: drop.item,
      amount: drop.amount || 1
    });
  });

  socket.on("structure", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") => socket.emit("placementResult", {
      requestId: p?.requestId,
      ok,
      reason
    });

    if (!me || !p ||
        !["campfire", "build_table", "workbench", "smelter", "lantern", "wind_totem"].includes(p.kind)) {
      return reply(false, "Invalid structure.");
    }

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (!validTile(x, y) ||
        !closeEnough(me, x, y, 170) ||
        world[y][x] ||
        structures[`${x},${y}`]) {
      return reply(false, "That space is occupied or too far away.");
    }

    const overlaps =
      x * TILE < me.x + 24 &&
      (x + 1) * TILE > me.x &&
      y * TILE < me.y + 30 &&
      (y + 1) * TILE > me.y;

    if (overlaps) {
      return reply(false, "You cannot place a structure inside yourself.");
    }

    const key = `${x},${y}`;

    structures[key] = {
      kind: p.kind,
      x,
      y
    };

    io.emit("structureUpdate", {
      key,
      value: structures[key]
    });

    reply(true);
  });

  // PLAYER COMBAT

  socket.on("attack", p => {
    const me = players[socket.id];

    if (!me || !p ||
        !Number.isFinite(Number(p.x)) ||
        !Number.isFinite(Number(p.y))) return;

    const now = Date.now();

    if (now - (me.lastAttackAt || 0) < 420) return;

    me.lastAttackAt = now;

    const slot = Number(p.slot);

    if (!Number.isInteger(slot) || slot < 0 || slot >= 8) return;

    const selectedStack = me.hotbar?.[slot];
    const selectedItem = selectedStack?.item;

    if (!selectedStack ||
        selectedStack.count < 1 ||
        !["wood_sword", "copper_sword"].includes(selectedItem)) return;

    const tx = Number(p.x);
    const ty = Number(p.y);

    const facing = Number(p.facing) < 0 ? -1 : 1;

    const originX = me.x + 12;
    const originY = me.y + 15;

    const inFront = x => (x - originX) * facing >= -8;

    const damage = selectedItem === "copper_sword" ? 14 : 8;

    let hit = false;

    for (const target of Object.values(players)) {
      if (!target || target.id === socket.id) continue;

      const cx = target.x + 12;
      const cy = target.y + 15;

      if (!inFront(cx) ||
          Math.hypot(cx - originX, cy - originY) > 82 ||
          Math.hypot(cx - tx, cy - ty) > 48) continue;

      target.hp = Math.max(
        0,
        (Number.isFinite(target.hp) ? target.hp : 100) - damage
      );

      io.emit("playerHealth", {
        id: target.id,
        hp: target.hp
      });

      if (target.hp <= 0) {
        target.hp = 100;
        target.x = (8 + Math.floor(Math.random() * 10)) * TILE;
        target.y = 350;

        io.emit("playerHealth", {
          id: target.id,
          hp: 100
        });

        io.emit("playerMove", target);
      }

      hit = true;
      break;
    }

    socket.emit("attackResult", { hit });
  });

  // ACCOUNT SAVING

  socket.on("account:save", state => {
    const key = socket.accountKey;

    if (!key || !accounts[key] ||
        !state || typeof state !== "object") return;

    const now = Date.now();

    if (now - (lastSaveAt.get(socket.id) || 0) < 1500) return;

    lastSaveAt.set(socket.id, now);

    const me = players[socket.id];

    const rawGear =
      state.gear && typeof state.gear === "object"
        ? state.gear
        : {};

    const gear = {};

    for (const slot of ["helmet", "chest", "legs", "boots"]) {
      const v = rawGear[slot];

      gear[slot] =
        typeof v === "string" &&
        /^(wood|iron|gold|diamond|emerald)_(helmet|chest|legs|boots)$/.test(v) &&
        v.endsWith("_" + slot)
          ? v
          : null;
    }

    const safe = {
      inventorySlots: cleanSlots(state.inventorySlots, 27),
      hotbar: cleanSlots(state.hotbar, 8),
      craftSlots: cleanSlots(state.craftSlots, 4),
      tableCraftSlots: cleanSlots(state.tableCraftSlots, 9),
      heldStack: cleanStack(state.heldStack),
      gear,

      x: me
        ? me.x
        : Number.isFinite(Number(state.x))
          ? clamp(Number(state.x), 0, W * TILE - 24)
          : 150,

      y: me
        ? me.y
        : Number.isFinite(Number(state.y))
          ? clamp(Number(state.y), 0, H * TILE - 30)
          : 350,

      look: cleanLook(me?.look || state.look || {}),

      xp: Number.isFinite(Number(state.xp))
        ? clamp(Math.floor(Number(state.xp)), 0, 1000000)
        : 0,

      level: Number.isFinite(Number(state.level))
        ? clamp(Math.floor(Number(state.level)), 1, 100000)
        : 1
    };

    if (me) {
      me.gear = gear;
      me.hotbar = safe.hotbar;
      io.emit("playerMove", me);
    }

    accounts[key].state = safe;
    saveAccounts();
  });

  socket.on("disconnect", () => {
    const me = players[socket.id];

    if (!me) return;

    const key = socket.accountKey;

    if (key && accounts[key]) {
      if (!accounts[key].state) {
        accounts[key].state = {
          inventorySlots: [],
          hotbar: [],
          gear: {}
        };
      }

      accounts[key].state.x = me.x;
      accounts[key].state.y = me.y;
      accounts[key].state.look = me.look;

      saveAccounts();
    }

    delete players[socket.id];
    lastSaveAt.delete(socket.id);

    io.emit("playerLeave", socket.id);
  });
});

app.get("/health", (_req, res) => {
  res.json({
    status: "online",
    players: Object.keys(players).length,
    world: `${W}x${H}`
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Forgebuild server listening on port ${PORT}`);
});
