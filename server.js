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

const W = 180, H = 145, TILE = 32;
const BEDROCK_Y = 140;
const TREE_REGROW_TIME = 60000;
const BERRY_REGROW_TIME = 45000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

let accounts = {};
try {
  accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8"));
} catch (_) {}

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
      error: "Use a 3–16 character username (letters, numbers, underscores) and a password of at least 8 characters."
    });
  }

  const key = username.toLowerCase();

  if (accounts[key]) {
    return res.status(409).json({
      error: "That username is already taken."
    });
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
    return res.status(400).json({
      error: "Enter your username and password."
    });
  }

  const key = username.toLowerCase();
  const account = accounts[key];

  if (!account) {
    return res.status(401).json({
      error: "Username or password is incorrect."
    });
  }

  const actual = Buffer.from(passwordHash(password, account.salt), "hex");
  const expected = Buffer.from(account.passwordHash, "hex");

  if (
    actual.length !== expected.length ||
    !crypto.timingSafeEqual(actual, expected)
  ) {
    return res.status(401).json({
      error: "Username or password is incorrect."
    });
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

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface =
        27 +
        Math.floor(
          Math.sin(x * 0.11) * 3 +
          Math.sin(x * 0.037) * 5
        );

      if (y < surface) return 0;
      if (y === surface) return 1;
      if (y >= BEDROCK_Y) return 5;

      // Dirt gradually turns into stone as the player digs deeper.
      // By Y=139 the underground is completely stone.
      const depth = y - surface;

      const stoneChance = Math.min(
        1,
        Math.max(
          0,
          (depth - 2) /
          Math.max(1, BEDROCK_Y - surface - 3)
        )
      );

      return Math.random() < stoneChance ? 3 : 2;
    })
  );
}

const world = generateWorld();

// ORE GENERATION

function decorateUnderground() {

  // Ores only replace stone.
  // They cannot generate inside surface dirt or grass.

  function makeVein(
    tile,
    minY,
    maxY,
    minSize,
    maxSize,
    spreadX = 5,
    spreadY = 3
  ) {
    const count =
      minSize +
      Math.floor(Math.random() * (maxSize - minSize + 1));

    let x = 3 + Math.floor(Math.random() * (W - 6));
    let y = minY + Math.floor(Math.random() * (maxY - minY + 1));

    let placed = 0;
    let attempts = 0;

    while (placed < count && attempts < count * 12) {
      attempts++;

      if (
        x > 1 &&
        x < W - 1 &&
        y >= minY &&
        y <= maxY &&
        y < BEDROCK_Y &&
        world[y][x] === 3
      ) {
        world[y][x] = tile;
        placed++;
      }

      x = Math.max(
        2,
        Math.min(
          W - 3,
          x + Math.floor(Math.random() * 3) - 1
        )
      );

      y = Math.max(
        minY,
        Math.min(
          maxY,
          y + Math.floor(Math.random() * 3) - 1
        )
      );

      if (Math.random() < 0.22) {
        x = Math.max(
          2,
          Math.min(
            W - 3,
            x +
            Math.floor(Math.random() * (spreadX * 2 + 1)) -
            spreadX
          )
        );

        y = Math.max(
          minY,
          Math.min(
            maxY,
            y +
            Math.floor(Math.random() * (spreadY * 2 + 1)) -
            spreadY
          )
        );
      }
    }
  }

  // Coal: Y 20–40, large chunks of 20–40 blocks.
  for (let n = 0; n < 55; n++) {
    makeVein(10, 20, 40, 20, 40, 8, 4);
  }

  // Copper: Y 30–50.
  for (let n = 0; n < 85; n++) {
    makeVein(4, 30, 50, 1, 5, 3, 2);
  }

  // Iron: Y 30–100.
  for (let n = 0; n < 65; n++) {
    makeVein(11, 30, 100, 2, 7, 4, 3);
  }

  // Gold: Y 60–90.
  for (let n = 0; n < 42; n++) {
    makeVein(12, 60, 90, 1, 5, 3, 2);
  }

  // Diamonds: Y 100–120.
  for (let n = 0; n < 22; n++) {
    makeVein(13, 100, 120, 1, 4, 2, 2);
  }

  // Emeralds: Y 120–139.
  // Y=140 is reserved for bedrock.
  for (let n = 0; n < 12; n++) {
    makeVein(14, 120, 139, 1, 3, 2, 1);
  }

  // BEDROCK

  for (let x = 0; x < W; x++) {
    world[BEDROCK_Y][x] = 5;
  }

  // LAVA AND OBSIDIAN

  // Lava pools and surrounding obsidian generate only from
  // Y=110 to Y=139, replacing stone blocks only.

  for (let n = 0; n < 16; n++) {
    const cx = 8 + Math.floor(Math.random() * (W - 16));
    const cy = 110 + Math.floor(Math.random() * 30);
    const radius = 2 + Math.floor(Math.random() * 3);

    for (
      let y = cy - radius - 1;
      y <= cy + radius + 1;
      y++
    ) {
      for (
        let x = cx - radius - 1;
        x <= cx + radius + 1;
        x++
      ) {
        if (
          !world[y] ||
          x < 1 ||
          x >= W - 1 ||
          y < 110 ||
          y >= BEDROCK_Y
        ) continue;

        const d = Math.hypot(x - cx, y - cy);

        if (
          d <= radius &&
          world[y][x] === 3 &&
          Math.random() < 0.82
        ) {
          world[y][x] = 16;
        } else if (
          d <= radius + 1 &&
          world[y][x] === 3 &&
          Math.random() < 0.48
        ) {
          world[y][x] = 15;
        }
      }
    }
  }
}

decorateUnderground();

// WATER GENERATION

const WATER_LEVEL_Y = 32;
const fluidFlow = new Map();

function flowKey(x, y) {
  return `${x},${y}`;
}

function generateWaterTable() {
  for (let x = 1; x < W - 1; x++) {
    if (world[WATER_LEVEL_Y][x] !== 0) continue;

    world[WATER_LEVEL_Y][x] = 17;
    world[WATER_LEVEL_Y + 1][x] = 3;

    fluidFlow.set(
      flowKey(x, WATER_LEVEL_Y),
      { type: 17, distance: 0 }
    );
  }
}

generateWaterTable();

// WATER AND LAVA FLOW

function isFluidCovered(x, y) {
  if (y <= 0) return true;

  const above = world[y - 1]?.[x] || 0;

  return (
    (above !== 0 && above !== 16 && above !== 17) ||
    !!structures[`${x},${y - 1}`]
  );
}

function fluidTick() {
  const active = [];

  for (let y = 1; y < BEDROCK_Y; y++) {
    for (let x = 1; x < W - 1; x++) {
      const type = world[y][x];

      if (type === 16 || type === 17) {
        const key = flowKey(x, y);

        if (!fluidFlow.has(key)) {
          fluidFlow.set(key, {
            type,
            distance: 0
          });
        }

        active.push({
          x,
          y,
          ...fluidFlow.get(key)
        });
      }
    }
  }

  for (const cell of active) {
    if (
      world[cell.y]?.[cell.x] !== cell.type ||
      isFluidCovered(cell.x, cell.y)
    ) continue;

    const maxDistance = cell.type === 17 ? 10 : 4;
    const below = cell.y + 1;

    // Flow downward.
    if (
      below < BEDROCK_Y &&
      world[below][cell.x] === 0 &&
      !structures[`${cell.x},${below}`]
    ) {
      world[below][cell.x] = cell.type;

      fluidFlow.set(
        flowKey(cell.x, below),
        {
          type: cell.type,
          distance: cell.distance
        }
      );

      io.emit("tileUpdate", {
        x: cell.x,
        y: below,
        tile: cell.type,
        fluid: true
      });
    }

    if (cell.distance >= maxDistance) continue;

    // Flow sideways.
    for (
      const dx of (
        Math.random() < 0.5
          ? [-1, 1]
          : [1, -1]
      )
    ) {
      const nx = cell.x + dx;

      if (
        nx < 1 ||
        nx >= W - 1 ||
        world[cell.y][nx] !== 0 ||
        structures[`${nx},${cell.y}`]
      ) continue;

      world[cell.y][nx] = cell.type;

      fluidFlow.set(
        flowKey(nx, cell.y),
        {
          type: cell.type,
          distance: cell.distance + 1
        }
      );

      io.emit("tileUpdate", {
        x: nx,
        y: cell.y,
        tile: cell.type,
        fluid: true
      });

      break;
    }
  }
}

setInterval(fluidTick, 700);

// SKY CRYSTALS

const skyCrystals = [];
let nextSkyCrystalId = 1;

function animateSkyCrystal(crystal, targetY) {
  if (!skyCrystals.includes(crystal) || crystal.y >= targetY) return;

  crystal.y = Math.min(targetY, crystal.y + 9);

  io.emit("skyCrystalUpdate", crystal);

  if (crystal.y < targetY) {
    setTimeout(
      () => animateSkyCrystal(crystal, targetY),
      100
    );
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
  return {
    id: nextTreeId++,
    x,
    y,
    height
  };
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

    if (
      surfaceY > 0 &&
      !trees.some(t => Math.abs(t.x - x) < 4)
    ) {
      trees.push(
        createTree(
          x,
          surfaceY,
          3 + Math.floor(Math.random() * 3)
        )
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
      berryBushes.push(
        createBerryBush(x, surfaceY)
      );
    }
  }
}

generateTrees();
generateBerryBushes();

// GAME DATA

const players = Object.create(null);
const drops = [];
const structures = Object.create(null);

const clamp = (n, a, b) =>
  Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "wood", "plank", "sticks", "fiber", "berries",
  "rope", "copper_ore", "copper_ingot", "iron_ore", "iron_ingot", "gold_ore", "gold_ingot",
  "coal", "diamond", "emerald", "obsidian", "crystal", "star_shard", "leather", "gel", "wood_sword", "wood_pick",
  "wood_shovel", "wood_hoe", "wood_axe", "stone_pick", "copper_pick", "iron_pick", "diamond_pick", "emerald_pick", "copper_sword",
  "grappling_hook", "glider", "wood_helmet", "wood_chest", "wood_legs",
  "wood_boots", "iron_helmet", "iron_chest", "iron_legs", "iron_boots", "gold_helmet", "gold_chest", "gold_legs", "gold_boots",
  "diamond_helmet", "diamond_chest", "diamond_legs", "diamond_boots", "emerald_helmet", "emerald_chest", "emerald_legs", "emerald_boots",
  "lantern", "campfire", "build_table", "workbench", "smelter", "wall", "platform", "healing_potion", "storm_bow", "wind_totem", "void_blink"
]);

function cleanStack(value) {
  if (!value || typeof value !== "object" || !ITEM_IDS.has(value.item)) {
    return null;
  }

  const count = Number(value.count);

  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 64
  ) return null;

  return {
    item: value.item,
    count
  };
}

function cleanSlots(value, length) {
  return Array.from(
    { length },
    (_, i) => cleanStack(
      Array.isArray(value) ? value[i] : null
    )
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

    result[key] =
      /^#[0-9a-fA-F]{6}$/.test(color)
        ? color
        : fallback[key];
  }

  return result;
}

function validTile(x, y) {
  return (
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    x < W &&
    y >= 0 &&
    y < H
  );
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
    if (
      world[y]?.[x] !== 1 ||
      trees.some(t => Math.abs(t.x - x) < 4)
    ) return;

    const tree = createTree(x, y, height);

    trees.push(tree);
    io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

function scheduleBerryRegrowth(bush) {
  setTimeout(() => {
    const current = berryBushes.find(
      b => b.id === bush.id
    );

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
    const look = cleanLook(
      payload.look || saved.look || {}
    );

    let x = Number.isFinite(saved.x)
      ? saved.x
      : (8 + Math.floor(Math.random() * 10)) * TILE;

    let y = Number.isFinite(saved.y)
      ? saved.y
      : 350;

    if (!Number.isFinite(saved.y)) {
      const column = Math.floor(x / TILE);

      for (let row = 1; row < H; row++) {
        if (
          world[row][column] === 1 ||
          world[row][column] === 17
        ) {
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

      return (
        typeof v === "string" &&
        allowedGear.has(v.split("_")[0]) &&
        /_(helmet|chest|legs|boots)$/.test(v)
      ) ? v : null;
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

    me.vx = Number.isFinite(vx)
      ? clamp(vx, -900, 900)
      : 0;

    me.vy = Number.isFinite(vy)
      ? clamp(vy, -900, 900)
      : 0;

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

    if (
      !validTile(x, y) ||
      !closeEnough(me, x, y, 180)
    ) return;

    const tile = world[y][x];

    if (
      !tile ||
      tile === 5 ||
      tile === 16 ||
      tile === 17
    ) return;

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

    const correctTier = !required || tier >= required;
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

    let drop = null;

    if (correctTier) {
      drop = {
        id: `${Date.now()}-${crypto.randomBytes(5).toString("hex")}`,
        x: x * TILE + 16,
        y: y * TILE + 16,
        item,
        amount: 1
      };

      drops.push(drop);
    }

    io.emit("tileUpdate", {
      x,
      y,
      tile: 0,
      drop,
      by: socket.id,
      noDrop: !correctTier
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

    if (
      !me ||
      !Number.isInteger(slot) ||
      me.hotbar?.[slot]?.item !== "emerald_pick"
    ) return;

    const index = skyCrystals.findIndex(
      c => c.id === id
    );

    if (index < 0) return;

    const crystal = skyCrystals[index];

    if (
      Math.hypot(
        me.x + 12 - crystal.x,
        me.y + 15 - crystal.y
      ) > 190
    ) return;

    skyCrystals.splice(index, 1);

    makeDrop(
      crystal.x,
      crystal.y,
      "crystal",
      1,
      socket.id
    );

    io.emit("skyCrystalRemove", crystal.id);
  });

  // TREES

  socket.on("breakTree", id => {
    const me = players[socket.id];

    if (!me) return;

    const index = trees.findIndex(
      t => t.id === Number(id)
    );

    if (index < 0) return;

    const tree = trees[index];

    const centerX = tree.x * TILE + 16;
    const centerY =
      tree.y * TILE - tree.height * TILE / 2;

    if (
      Math.hypot(
        me.x + 12 - centerX,
        me.y + 15 - centerY
      ) > 190
    ) return;

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) return;

    me.lastBreakAt = now;

    trees.splice(index, 1);

    const woodAmount =
      2 + Math.floor(Math.random() * 4);

    const fiberAmount =
      4 + Math.floor(Math.random() * 3);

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

    scheduleTreeRegrowth(
      tree.x,
      tree.y,
      tree.height
    );
  });

  // BERRIES

  socket.on("harvestBerryBush", id => {
    const me = players[socket.id];

    const reply = result => {
      socket.emit("berryHarvestResult", {
        id: Number(id),
        ...result
      });
    };

    if (
      !me ||
      !Number.isInteger(Number(id))
    ) {
      return reply({
        ok: false,
        reason: "Invalid berry bush."
      });
    }

    const bush = berryBushes.find(
      b => b.id === Number(id)
    );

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

  // BUILD TABLE

  socket.on("breakStructure", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (
      !validTile(x, y) ||
      !closeEnough(me, x, y, 180)
    ) return;

    const key = `${x},${y}`;
    const structure = structures[key];

    if (
      !structure ||
      structure.kind !== "build_table"
    ) return;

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

  // BLOCK PLACEMENT

  socket.on("place", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") => {
      socket.emit("placementResult", {
        requestId: p?.requestId,
        ok,
        reason
      });
    };

    if (!me || !p) {
      return reply(false, "Not connected to the world.");
    }

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));
    const tile = Number(p.tile);

    if (
      !validTile(x, y) ||
      world[y][x] !== 0 ||
      ![1, 2, 3, 6, 7, 8, 9].includes(tile) ||
      structures[`${x},${y}`]
    ) {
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
      return reply(
        false,
        "You cannot place a block inside yourself."
      );
    }

    world[y][x] = tile;

    io.emit("tileUpdate", {
      x,
      y,
      tile
    });

    reply(true);
  });

  // PICKING UP DROPS

  socket.on("dropPickup", id => {
    const me = players[socket.id];

    if (!me || typeof id !== "string") return;

    const index = drops.findIndex(
      d => d.id === id
    );

    if (index < 0) return;

    const drop = drops[index];

    if (
      Math.hypot(
        drop.x - (me.x + 12),
        drop.y - (me.y + 15)
      ) > 65
    ) return;

    drops.splice(index, 1);

    io.emit("dropRemove", id);

    socket.emit("picked", {
      id: drop.id,
      item: drop.item,
      amount: drop.amount || 1
    });
  });

  // STRUCTURES

  socket.on("structure", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") => {
      socket.emit("placementResult", {
        requestId: p?.requestId,
        ok,
        reason
      });
    };

    if (
      !me ||
      !p ||
      ![
        "campfire",
        "build_table",
        "workbench",
        "smelter",
        "lantern",
        "wind_totem"
      ].includes(p.kind)
    ) {
      return reply(false, "Invalid structure.");
    }

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (
      !validTile(x, y) ||
      !closeEnough(me, x, y, 170) ||
      world[y][x] ||
      structures[`${x},${y}`]
    ) {
      return reply(
        false,
        "That space is occupied or too far away."
      );
    }

    const overlaps =
      x * TILE < me.x + 24 &&
      (x + 1) * TILE > me.x &&
      y * TILE < me.y + 30 &&
      (y + 1) * TILE > me.y;

    if (overlaps) {
      return reply(
        false,
        "You cannot place a structure inside yourself."
      );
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

    if (
      !me ||
      !p ||
      !Number.isFinite(Number(p.x)) ||
      !Number.isFinite(Number(p.y))
    ) return;

    const now = Date.now();

    if (now - (me.lastAttackAt || 0) < 420) return;

    me.lastAttackAt = now;

    const slot = Number(p.slot);

    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= 8
    ) return;

    const selectedStack = me.hotbar?.[slot];
    const selectedItem = selectedStack?.item;

    if (
      !selectedStack ||
      selectedStack.count < 1 ||
      !["wood_sword", "copper_sword"].includes(selectedItem)
    ) return;

    const tx = Number(p.x);
    const ty = Number(p.y);
    const facing = Number(p.facing) < 0 ? -1 : 1;

    const originX = me.x + 12;
    const originY = me.y + 15;

    const inFront = x =>
      (x - originX) * facing >= -8;

    const damage =
      selectedItem === "copper_sword" ? 14 : 8;

    let hit = false;

    for (const target of Object.values(players)) {
      if (!target || target.id === socket.id) continue;

      const cx = target.x + 12;
      const cy = target.y + 15;

      if (
        !inFront(cx) ||
        Math.hypot(cx - originX, cy - originY) > 82 ||
        Math.hypot(cx - tx, cy - ty) > 48
      ) continue;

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
        target.x =
          (8 + Math.floor(Math.random() * 10)) * TILE;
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

    if (
      !key ||
      !accounts[key] ||
      !state ||
      typeof state !== "object"
    ) return;

    const now = Date.now();

    if (
      now - (lastSaveAt.get(socket.id) || 0) < 1500
    ) return;

    lastSaveAt.set(socket.id, now);

    const me = players[socket.id];

    const rawGear =
      state.gear && typeof state.gear === "object"
        ? state.gear
        : {};

    const gear = {};

    for (const slot of [
      "helmet",
      "chest",
      "legs",
      "boots"
    ]) {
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
        : (
            Number.isFinite(Number(state.x))
              ? clamp(Number(state.x), 0, W * TILE - 24)
              : 150
          ),

      y: me
        ? me.y
        : (
            Number.isFinite(Number(state.y))
              ? clamp(Number(state.y), 0, H * TILE - 30)
              : 350
          ),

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

  // DISCONNECT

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
