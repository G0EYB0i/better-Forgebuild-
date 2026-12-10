const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 25000, pingTimeout: 20000 });

app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const W = 180, H = 145, TILE = 32;
const TREE_REGROW_TIME = 60000;
const BERRY_REGROW_TIME = 45000;

// Local JSON storage replaces the external Supabase/Postgres requirement.
// On hosts with an ephemeral filesystem, this data can reset after a restart/redeploy.
const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "forgebuild-data.json");
const accounts = new Map();
const sessions = new Map();
const lastSaveAt = new Map();

function loadStore() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const [key, account] of Object.entries(data.accounts || {})) accounts.set(key, account);
    for (const [token, key] of Object.entries(data.sessions || {})) {
      if (accounts.has(key)) sessions.set(token, key);
    }
    console.log(`Loaded ${accounts.size} local Forgebuild account(s).`);
  } catch (error) {
    console.error("Could not load local account data:", error.message);
  }
}

function persistStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const data = {
      accounts: Object.fromEntries(accounts),
      sessions: Object.fromEntries(sessions)
    };
    const temporaryFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(data), "utf8");
    fs.renameSync(temporaryFile, DATA_FILE);
  } catch (error) {
    console.error("Could not persist local account data:", error.message);
  }
}

loadStore();

async function getAccount(key) {
  return accounts.get(key) || null;
}

async function getSessionAccountKey(token) {
  if (typeof token !== "string" || !token) return null;
  return sessions.get(token) || null;
}

async function createSession(token, key) {
  sessions.set(token, key);
  persistStore();
}

async function saveAccountState(key, state) {
  const account = accounts.get(key);
  if (!account) return;
  account.player_state = state;
  accounts.set(key, account);
  persistStore();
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

app.post("/api/register", async (req, res) => {
  try {
    const { username, password } = req.body || {};

    if (!validCredentials(username, password)) {
      return res.status(400).json({
        error: "Use a 3–16 character username (letters, numbers, underscores) and a password of at least 8 characters."
      });
    }

    const cleanUsername = cleanName(username);
    const key = cleanUsername.toLowerCase();
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = passwordHash(password, salt);

    if (accounts.has(key)) {
      return res.status(409).json({
        error: "That username is already taken."
      });
    }

    accounts.set(key, {
      username_key: key,
      username: cleanUsername,
      salt,
      password_hash: hash,
      player_state: null
    });

    persistStore();

    const token = crypto.randomBytes(32).toString("hex");
    await createSession(token, key);

    return res.json({
      token,
      username: cleanUsername,
      state: null
    });
  } catch (error) {
    console.error("Registration error:", error);
    return res.status(500).json({
      error: "Could not create the account. Please try again."
    });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};

    if (typeof username !== "string" || typeof password !== "string") {
      return res.status(400).json({
        error: "Enter your username and password."
      });
    }

    const key = username.trim().toLowerCase();
    const account = await getAccount(key);

    if (!account) {
      return res.status(401).json({
        error: "Username or password is incorrect."
      });
    }

    const actual = Buffer.from(passwordHash(password, account.salt), "hex");
    const expected = Buffer.from(account.password_hash, "hex");

    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      return res.status(401).json({
        error: "Username or password is incorrect."
      });
    }

    const token = crypto.randomBytes(32).toString("hex");
    await createSession(token, key);

    return res.json({
      token,
      username: account.username,
      state: account.player_state || null
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({
      error: "Could not log in. Please try again."
    });
  }
});

function generateWorld() {
  const map = Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = 27 + Math.floor(
        Math.sin(x * 0.11) * 3 + Math.sin(x * 0.037) * 5
      );

      if (y < surface) return 0;
      if (y === surface) return 1;
      if (y < surface + 5) return Math.random() < 0.12 ? 3 : 2;
      if (y >= H - 5) return 5;
      return y >= 105 ? 10 : 3;
    })
  );

  const veins = [
    { tile: 4, min: 30, max: 50, count: 95, size: 5 },
    { tile: 19, min: 20, max: 40, count: 120, size: 8 },
    { tile: 11, min: 30, max: 100, count: 150, size: 6 },
    { tile: 12, min: 60, max: 90, count: 65, size: 4 },
    { tile: 13, min: 100, max: 120, count: 32, size: 3 },
    { tile: 14, min: 120, max: 139, count: 18, size: 3 },
    { tile: 15, min: 110, max: 139, count: 24, size: 4 }
  ];

  for (const vein of veins) {
    for (let n = 0; n < vein.count; n++) {
      const cx = 3 + Math.floor(Math.random() * (W - 6));
      const cy = vein.min + Math.floor(
        Math.random() * (vein.max - vein.min + 1)
      );

      for (let j = 0; j < vein.size; j++) {
        const x = cx + Math.floor(Math.random() * 5) - 2;
        const y = cy + Math.floor(Math.random() * 5) - 2;

        if (
          x > 0 &&
          x < W - 1 &&
          y >= vein.min &&
          y <= vein.max &&
          map[y][x] !== 0 &&
          map[y][x] !== 1
        ) {
          map[y][x] = vein.tile;
        }
      }
    }
  }

  return map;
}

const world = generateWorld();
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

    if (surfaceY > 0 && !trees.some(t => Math.abs(t.x - x) < 4)) {
      trees.push(createTree(
        x,
        surfaceY,
        3 + Math.floor(Math.random() * 3)
      ));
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

    const tooCloseToTree = trees.some(t => Math.abs(t.x - x) < 2);
    const tooCloseToBush = berryBushes.some(b => Math.abs(b.x - x) < 3);

    if (!tooCloseToTree && !tooCloseToBush) {
      berryBushes.push(createBerryBush(x, surfaceY));
    }
  }
}

generateTrees();
generateBerryBushes();

const players = Object.create(null);
const drops = [];
const skyCrystals = [];
const dropVelocity = new Map();

setInterval(() => {
  let changed = false;

  for (const c of skyCrystals) {
    c.vy = Math.min(500, (c.vy || 0) + 700 * 0.05);

    const tx = Math.floor(c.x / TILE);
    const ty = Math.floor((c.y + c.vy * 0.05 + 12) / TILE);

    if (validTile(tx, ty) && world[ty][tx]) {
      c.y = ty * TILE - 13;
      c.vy = 0;
    } else {
      c.y += c.vy * 0.05;
    }

    io.emit("skyCrystalUpdate", c);
  }

  for (const d of drops) {
    let v = dropVelocity.get(d.id) || 0;

    v = Math.min(620, v + 950 * 0.05);

    const nx = d.x;
    const ny = d.y + v * 0.05;

    const tx = Math.floor(nx / TILE);
    const ty = Math.floor((ny + 8) / TILE);

    if (validTile(tx, ty) && world[ty][tx]) {
      d.y = ty * TILE - 9;
      v = 0;
    } else {
      d.y = ny;
    }

    dropVelocity.set(d.id, v);
    changed = true;
  }

  if (changed) io.emit("dropPhysics", drops);
}, 50);

setInterval(() => {
  if (Math.random() < 0.08) {
    const c = {
      id: `sky-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      x: (10 + Math.floor(Math.random() * (W - 20))) * TILE + 16,
      y: 8,
      vy: 0
    };

    skyCrystals.push(c);
    io.emit("skyCrystalSpawn", c);
  }
}, 12000);

const structures = Object.create(null);

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "wood", "plank", "sticks", "fiber", "berries",
  "rope", "copper_ore", "copper_ingot", "iron_ore", "iron_ingot",
  "crystal", "star_shard", "leather", "gel", "wood_sword", "wood_pick",
  "wood_shovel", "wood_hoe", "wood_axe", "stone_pick", "copper_sword",
  "iron_sword", "gold_sword", "diamond_sword", "emerald_sword",
  "grappling_hook", "glider", "wood_helmet", "copper_chest", "wood_legs",
  "campfire", "build_table", "workbench",
  "wall", "platform", "wind_totem", "dark_stone", "obsidian",
  "gold_ore", "gold_ingot", "coal", "diamond", "emerald",
  "iron_pick", "diamond_pick", "emerald_pick", "copper_pick",
  "wood_chest", "wood_boots", "wood_helmet", "iron_helmet", "iron_chest",
  "iron_legs", "iron_boots", "gold_helmet", "gold_chest", "gold_legs",
  "gold_boots", "diamond_helmet", "diamond_chest", "diamond_legs",
  "diamond_boots", "emerald_helmet", "emerald_chest", "emerald_legs",
  "emerald_boots"
]);

function cleanStack(value) {
  if (!value || typeof value !== "object" || !ITEM_IDS.has(value.item)) {
    return null;
  }

  const count = Number(value.count);

  if (!Number.isInteger(count) || count < 1 || count > 64) {
    return null;
  }

  return { item: value.item, count };
}

function cleanSlots(value, length) {
  return Array.from(
    { length },
    (_, i) => cleanStack(Array.isArray(value) ? value[i] : null)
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
    const color = value && typeof value[key] === "string"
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
    if (world[y]?.[x] !== 1 || trees.some(t => Math.abs(t.x - x) < 4)) {
      return;
    }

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

io.on("connection", socket => {
  socket.on("join", async payload => {
    if (players[socket.id]) return;

    const token = payload && typeof payload === "object"
      ? payload.token
      : "";

    try {
      const key = await getSessionAccountKey(token);

      if (!key) {
        socket.emit("auth:error", "Please log in again.");
        return;
      }

      const account = await getAccount(key);

      if (!account) {
        socket.emit("auth:error", "Please log in again.");
        return;
      }

      const saved = account.player_state || {};
      const look = cleanLook(payload?.look || saved.look || {});

      let x = Number.isFinite(saved.x)
        ? saved.x
        : (8 + Math.floor(Math.random() * 10)) * TILE;

      let y = Number.isFinite(saved.y) ? saved.y : 350;

      if (!Number.isFinite(saved.y)) {
        const column = Math.floor(x / TILE);

        for (let row = 1; row < H; row++) {
          if (world[row][column] === 1) {
            y = row * TILE - 30;
            break;
          }
        }
      }

      x = clamp(x, 0, W * TILE - 24);
      y = clamp(y, 0, H * TILE - 30);

      socket.accountKey = key;

      const player = {
        id: socket.id,
        username: account.username,
        name: account.username,
        x,
        y,
        vx: 0,
        vy: 0,
        facing: 1,
        look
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
    } catch (error) {
      console.error("Join error:", error);
      socket.emit("auth:error", "Could not load your account. Please try again.");
    }
  });

  socket.on("move", p => {
    const me = players[socket.id];
    if (!me || !p) return;

    const px = Number(p.x);
    const py = Number(p.y);
    const vx = Number(p.vx);
    const vy = Number(p.vy);

    if (Number.isFinite(px)) me.x = clamp(px, 0, W * TILE - 24);
    if (Number.isFinite(py)) me.y = clamp(py, 0, H * TILE - 30);

    me.vx = Number.isFinite(vx) ? clamp(vx, -900, 900) : 0;
    me.vy = Number.isFinite(vy) ? clamp(vy, -900, 900) : 0;
    me.facing = p.facing < 0 ? -1 : 1;

    if (p.look && typeof p.look === "object") {
      me.look = cleanLook(p.look);
    }

    if (p.gear && typeof p.gear === "object") me.gear = p.gear;

    socket.broadcast.emit("playerMove", me);
  });

  socket.on("break", p => {
    const me = players[socket.id];
    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (!validTile(x, y) || !closeEnough(me, x, y, 180)) return;

    const tile = world[y][x];
    if (!tile || tile === 5) return;

    const now = Date.now();
    if (now - (me.lastBreakAt || 0) < 180) return;
    me.lastBreakAt = now;

    world[y][x] = 0;

    const item =
      tile === 1 ? "grass" :
      tile === 2 ? "dirt" :
      tile === 3 ? "stone" :
      tile === 4 ? "copper_ore" :
      tile === 19 ? "coal" :
      tile === 11 ? "iron_ore" :
      tile === 12 ? "gold_ore" :
      tile === 13 ? "diamond" :
      tile === 14 ? "emerald" :
      tile === 15 ? "obsidian" :
      tile === 10 ? "dark_stone" :
      tile === 6 ? "wall" :
      tile === 7 ? "platform" :
      tile === 8 ? "wood" :
      tile === 9 ? "plank" :
      "stone";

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

  socket.on("breakTree", id => {
    const me = players[socket.id];
    if (!me) return;

    const index = trees.findIndex(t => t.id === Number(id));
    if (index < 0) return;

    const tree = trees[index];

    const centerX = tree.x * TILE + 16;
    const centerY = tree.y * TILE - tree.height * TILE / 2;

    if (Math.hypot(me.x + 12 - centerX, me.y + 15 - centerY) > 190) {
      return;
    }

    const now = Date.now();
    if (now - (me.lastBreakAt || 0) < 180) return;
    me.lastBreakAt = now;

    trees.splice(index, 1);

    makeDrop(
      centerX,
      tree.y * TILE - 10,
      "wood",
      4 + Math.floor(Math.random() * 4),
      socket.id
    );

    // Trees have a 25% chance to drop fiber as well.
    if (Math.random() < 0.25) {
      makeDrop(centerX + 12, tree.y * TILE - 18, "fiber", 1, socket.id);
    }

    io.emit("treeRemove", tree.id);
    scheduleTreeRegrowth(tree.x, tree.y, tree.height);
  });

  socket.on("harvestBerryBush", id => {
    const me = players[socket.id];

    const reply = (result) => {
      socket.emit("berryHarvestResult", {
        id: Number(id),
        ...result
      });
    };

    if (!me || !Number.isInteger(Number(id))) {
      return reply({ ok: false, reason: "Invalid berry bush." });
    }

    const bush = berryBushes.find(b => b.id === Number(id));

    if (!bush) {
      return reply({ ok: false, reason: "That berry bush no longer exists." });
    }

    if (!closeEnough(me, bush.x, bush.y, 170)) {
      return reply({ ok: false, reason: "Move closer to harvest the berries." });
    }

    if (!bush.berries) {
      return reply({ ok: false, reason: "This bush is growing more berries." });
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

    makeDrop(x * TILE + 16, y * TILE + 16, "build_table", 1, socket.id);

    io.emit("structureUpdate", {
      key,
      value: null
    });
  });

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
      ![1, 2, 3, 6, 7, 8, 9, 10, 15].includes(tile) ||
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
      return reply(false, "You cannot place a block inside yourself.");
    }

    world[y][x] = tile;
    io.emit("tileUpdate", { x, y, tile });

    reply(true);
  });

  socket.on("breakSkyCrystal", data => {
    const me = players[socket.id];
    if (!me || !data || typeof data.id !== "string") return;

    const slot = Number(data.slot);
    const held = me.hotbar?.[slot]?.item;

    if (held !== "emerald_pick") return;

    const index = skyCrystals.findIndex(c => c.id === data.id);
    if (index < 0) return;

    const crystal = skyCrystals[index];

    if (Math.hypot(
      crystal.x - (me.x + 12),
      crystal.y - (me.y + 15)
    ) > 180) return;

    skyCrystals.splice(index, 1);
    io.emit("skyCrystalRemove", data.id);

    makeDrop(crystal.x, crystal.y, "crystal", 1, socket.id);
  });

  socket.on("item:drop", data => {
    const me = players[socket.id];

    if (!me || !data || !ITEM_IDS.has(data.item)) return;

    const amount = Math.max(1, Math.min(1, Number(data.amount) || 1));

    makeDrop(me.x + 12, me.y + 12, data.item, amount, socket.id);
  });

  socket.on("hotbar:sync", bar => {
    const me = players[socket.id];
    if (me && Array.isArray(bar)) me.hotbar = bar.slice(0, 8);
  });

  socket.on("attack", data => {
    const attacker = players[socket.id];
    if (!attacker || !data) return;

    const tx = Number(data.x);
    const ty = Number(data.y);

    if (!Number.isFinite(tx) || !Number.isFinite(ty)) return;

    const target = Object.values(players).find(p =>
      p.id !== socket.id &&
      Math.hypot((p.x + 12) - tx, (p.y + 15) - ty) < 30 &&
      Math.hypot(
        (p.x + 12) - (attacker.x + 12),
        (p.y + 15) - (attacker.y + 15)
      ) < 100
    );

    if (!target) return;

    const held = typeof data.item === "string" ? data.item : "";
    const weapon = held;

    const damage =
      weapon === "wood_sword" ? 7 :
      weapon === "copper_sword" ? 10 :
      weapon === "iron_sword" ? 14 :
      weapon === "gold_sword" ? 13 :
      weapon === "diamond_sword" ? 18 :
      weapon === "emerald_sword" ? 22 :
      1;

    target.hp = Math.max(
      0,
      (Number.isFinite(target.hp) ? target.hp : 100) - damage
    );

    io.emit("playerHealth", {
      id: target.id,
      hp: target.hp
    });

    socket.emit("attackResult", {
      hit: true,
      damage
    });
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
    dropVelocity.delete(id);

    io.emit("dropRemove", id);

    socket.emit("picked", {
      id: drop.id,
      item: drop.item,
      amount: drop.amount || 1
    });
  });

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
      !["campfire", "build_table", "workbench", "wind_totem"].includes(p.kind)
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

  socket.on("account:save", async state => {
    const key = socket.accountKey;

    if (!key || !state || typeof state !== "object") {
      return;
    }

    const now = Date.now();

    if (now - (lastSaveAt.get(socket.id) || 0) < 1500) {
      return;
    }

    lastSaveAt.set(socket.id, now);

    const me = players[socket.id];

    const rawGear = state.gear && typeof state.gear === "object"
      ? state.gear
      : {};

    const gear = {
      helmet: ITEM_IDS.has(rawGear.helmet) && String(rawGear.helmet).includes("helmet")
        ? rawGear.helmet : null,

      chest: ITEM_IDS.has(rawGear.chest) && String(rawGear.chest).includes("chest")
        ? rawGear.chest : null,

      legs: ITEM_IDS.has(rawGear.legs) && String(rawGear.legs).includes("legs")
        ? rawGear.legs : null,

      boots: ITEM_IDS.has(rawGear.boots) && String(rawGear.boots).includes("boots")
        ? rawGear.boots : null
    };

    const safe = {
      inventorySlots: cleanSlots(state.inventorySlots, 27),
      hotbar: cleanSlots(state.hotbar, 8),
      craftSlots: cleanSlots(state.craftSlots, 4),
      tableCraftSlots: cleanSlots(state.tableCraftSlots, 9),
      heldStack: cleanStack(state.heldStack),
      gear,

      x: me
        ? me.x
        : (Number.isFinite(Number(state.x))
          ? clamp(Number(state.x), 0, W * TILE - 24)
          : 150),

      y: me
        ? me.y
        : (Number.isFinite(Number(state.y))
          ? clamp(Number(state.y), 0, H * TILE - 30)
          : 350),

      look: cleanLook(me?.look || state.look || {}),

      xp: Number.isFinite(Number(state.xp))
        ? clamp(Math.floor(Number(state.xp)), 0, 1000000)
        : 0,

      level: Number.isFinite(Number(state.level))
        ? clamp(Math.floor(Number(state.level)), 1, 100000)
        : 1
    };

    try {
      await saveAccountState(key, safe);
    } catch (error) {
      console.error("Account save error:", error);
    }
  });

  socket.on("disconnect", async () => {
    const me = players[socket.id];
    const key = socket.accountKey;

    if (me && key) {
      try {
        const account = await getAccount(key);
        const saved = account?.player_state || {
          inventorySlots: [],
          hotbar: [],
          gear: {}
        };

        saved.x = me.x;
        saved.y = me.y;
        saved.look = me.look;

        await saveAccountState(key, saved);
      } catch (error) {
        console.error("Disconnect save error:", error);
      }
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
  console.log("Forgebuild local account storage is ready (no Supabase required).");
  console.log(`Forgebuild server listening on port ${PORT}`);
});
