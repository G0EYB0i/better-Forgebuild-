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

const W = 420, H = 180, TILE = 32; // 3 distinct 140-tile biomes
const TREE_REGROW_TIME = 60000;
const BERRY_REGROW_TIME = 45000;

// G0EY is the owner account. Matching is case-insensitive.
const OWNER_USERNAME = (
  process.env.OWNER_USERNAME || "G0EY"
).toLowerCase();
// Set OWNER_PASSWORD in your hosting environment before creating the owner account.
// This prevents another player from registering G0EY and receiving admin access.
const OWNER_PASSWORD = process.env.OWNER_PASSWORD || "Chestnut28";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const BANS_FILE = path.join(DATA_DIR, "bans.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

let accounts = {};

try {
  accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8"));
} catch (_) {}

let bannedUsers = new Set();

try {
  bannedUsers = new Set(
    JSON.parse(fs.readFileSync(BANS_FILE, "utf8"))
  );
} catch (_) {}

const sessions = new Map();
const lastSaveAt = new Map();
const chatHistory = [];
const MAX_CHAT_HISTORY = 100;

function saveAccounts() {
  const tmp = ACCOUNTS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(accounts));
  fs.renameSync(tmp, ACCOUNTS_FILE);
}

function saveBans() {
  const tmp = BANS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify([...bannedUsers]));
  fs.renameSync(tmp, BANS_FILE);
}

function cleanName(value) {
  return String(value || "").trim().slice(0, 16);
}

function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

// Keep the existing owner account synchronized with OWNER_PASSWORD.
// The password is stored as a salted scrypt hash, never as plain text.
if (OWNER_PASSWORD && accounts[OWNER_USERNAME]) {
  const ownerSalt = crypto.randomBytes(16).toString("hex");
  accounts[OWNER_USERNAME].salt = ownerSalt;
  accounts[OWNER_USERNAME].passwordHash = passwordHash(OWNER_PASSWORD, ownerSalt);
  saveAccounts();
}

function validCredentials(username, password) {
  return typeof username === "string" &&
    /^[a-zA-Z0-9_]{3,16}$/.test(username) &&
    typeof password === "string" &&
    password.length >= 8 &&
    password.length <= 128;
}

function isAdminAccount(key) {
  return key === OWNER_USERNAME;
}

// ======================================================
// ACCOUNT REGISTRATION
// ======================================================

app.post("/api/register", (req, res) => {
  const { username, password } = req.body || {};

  if (!validCredentials(username, password)) {
    return res.status(400).json({
      error: "Use a 3–16 character username (letters, numbers, underscores) and a password of at least 8 characters."
    });
  }

  const key = username.toLowerCase();

  if (bannedUsers.has(key)) {
    return res.status(403).json({
      error: "This username is banned from Forgebuild."
    });
  }

  if (accounts[key]) {
    return res.status(409).json({
      error: "That username is already taken."
    });
  }

  // The owner name must never be claimable by an ordinary registration.
  if (key === OWNER_USERNAME && (!OWNER_PASSWORD || password !== OWNER_PASSWORD)) {
    return res.status(403).json({
      error: "The owner account is reserved. Configure OWNER_PASSWORD on the server before registering it."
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

// ======================================================
// ACCOUNT LOGIN
// ======================================================

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};

  if (typeof username !== "string" || typeof password !== "string") {
    return res.status(400).json({
      error: "Enter your username and password."
    });
  }

  const key = username.toLowerCase();

  if (bannedUsers.has(key)) {
    return res.status(403).json({
      error: "This account is banned from Forgebuild."
    });
  }

  const account = accounts[key];

  if (!account) {
    return res.status(401).json({
      error: "Username or password is incorrect."
    });
  }

  const actual = Buffer.from(
    passwordHash(password, account.salt),
    "hex"
  );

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
    state: account.state || null,
    isAdmin: isAdminAccount(key)
  });
});

// ======================================================
// WORLD GENERATION
// ======================================================

function biomeAt(x) {
  const third = W / 3;
  if (x < third) return "normal";
  if (x < third * 2) return "cold";
  return "warm";
}

function surfaceAt(x) {
  const biome = biomeAt(x);
  const base = 27 + Math.floor(
    Math.sin(x * 0.11) * 3 +
    Math.sin(x * 0.037) * 5 +
    Math.sin(x * 0.019) * 2
  );
  if (biome === "warm") return base + Math.floor(Math.sin(x * 0.16) * 3 + Math.sin(x * 0.043) * 2);
  if (biome === "cold") return base + Math.floor(Math.sin(x * 0.075) * 2);
  return base;
}

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = surfaceAt(x);
      const biome = biomeAt(x);
      if (y < surface) return 0;
      if (y === surface) return biome === "cold" ? 23 : biome === "warm" ? 24 : 1;
      if (y >= 175) return 5;
      const depth = y - surface;
      if (biome === "cold" && depth <= 2 && Math.random() < 0.62) return 2;
      if (biome === "warm") {
        // The hot biome has a deep sandy surface layer, with scattered dirt patches.
        if (depth <= 7 && Math.random() < 0.68) return 24;
        if (depth <= 11 && Math.random() < 0.42) return 2;
      }
      const dirtChance = Math.max(0.045, 0.92 - depth * 0.027);
      if (Math.random() < dirtChance) return 2;
      if (y >= 116) {
        const darkStoneChance = Math.min(0.94, 0.42 + (y - 116) * 0.032);
        if (Math.random() < darkStoneChance) return 19;
      }
      return 3;
    })
  );
}
const world = generateWorld();

// ======================================================
// ORE GENERATION
// ======================================================

function decorateUnderground() {
  const veins = [
    { tile: 10, minY: 20, maxY: 40, count: 30 },
    { tile: 4, minY: 30, maxY: 50, count: 18 },
    { tile: 11, minY: 30, maxY: 100, count: 22 },
    { tile: 12, minY: 60, maxY: 90, count: 14 },
    { tile: 13, minY: 100, maxY: 120, count: 10 },
    { tile: 14, minY: 120, maxY: 169, count: 12 }
  ];

  for (const vein of veins) {
    for (let n = 0; n < vein.count; n++) {
      const startX =
        2 + Math.floor(Math.random() * (W - 4));

      const startY =
        vein.minY +
        Math.floor(
          Math.random() * (vein.maxY - vein.minY + 1)
        );

      const targetSize =
        5 + Math.floor(Math.random() * 3);

      const placedCells = [];
      const key = (x, y) => `${x},${y}`;
      const used = new Set();

      const canReplace = (x, y) =>
        x > 0 &&
        x < W - 1 &&
        y >= vein.minY &&
        y <= vein.maxY &&
        (
          world[y][x] === 2 ||
          world[y][x] === 3 ||
          world[y][x] === 19
        );

      if (!canReplace(startX, startY)) continue;

      world[startY][startX] = vein.tile;
      placedCells.push([startX, startY]);
      used.add(key(startX, startY));

      let attempts = 0;

      while (
        placedCells.length < targetSize &&
        attempts++ < 100
      ) {
        const [baseX, baseY] =
          placedCells[
            Math.floor(Math.random() * placedCells.length)
          ];

        const dirs = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
          [1, 1],
          [-1, 1],
          [1, -1],
          [-1, -1]
        ];

        const [dx, dy] =
          dirs[Math.floor(Math.random() * dirs.length)];

        const x = baseX + dx;
        const y = baseY + dy;
        const cellKey = key(x, y);

        if (used.has(cellKey) || !canReplace(x, y)) {
          continue;
        }

        world[y][x] = vein.tile;
        used.add(cellKey);
        placedCells.push([x, y]);
      }
    }
  }

  for (let n = 0; n < 8; n++) {
    const cx =
      8 + Math.floor(Math.random() * (W - 16));

    const cy =
      125 + Math.floor(Math.random() * 38);

    const radius =
      2 + Math.floor(Math.random() * 3);

    for (let y = cy - radius; y <= cy + radius; y++) {
      for (
        let x = cx - radius - 1;
        x <= cx + radius + 1;
        x++
      ) {
        if (!world[y] || x < 1 || x >= W - 1) continue;

        const d = Math.hypot(x - cx, y - cy);

        if (
          d <= radius &&
          (
            world[y][x] === 2 ||
            world[y][x] === 3 ||
            world[y][x] === 19
          )
        ) {
          world[y][x] = 16;
        } else if (
          d <= radius + 1 &&
          Math.random() < 0.3 &&
          (
            world[y][x] === 2 ||
            world[y][x] === 3 ||
            world[y][x] === 19
          )
        ) {
          world[y][x] = 15;
        }
      }
    }
  }
}

decorateUnderground();

// ======================================================
// SURFACE POOLS AND LIGHTWEIGHT FLUID FLOW
// ======================================================

const fluidFlow = new Map();
function flowKey(x, y) { return `${x},${y}`; }

function generateSurfacePools() {
  // Pools are only generated at Y=31 or lower. They occupy air cells only;
  // sand forms the floor and shoreline by replacing surface grass/dirt/stone.
  for (let biomeIndex = 0; biomeIndex < 3; biomeIndex++) {
    const left = biomeIndex * (W / 3) + 10;
    const right = (biomeIndex + 1) * (W / 3) - 10;
    let made = 0;
    for (let attempt = 0; attempt < 90 && made < 3; attempt++) {
      const center = left + Math.floor(Math.random() * (right - left));
      const centerSurface = surfaceAt(center);
      const width = 2 + Math.floor(Math.random() * 2);
      // Requiring the surface to be at least Y=32 keeps the water surface at Y>=31.
      if (centerSurface < 32) continue;
      let valid = true;
      for (let dx = -width - 1; dx <= width + 1; dx++) {
        const xx = center + dx;
        if (xx <= left || xx >= right || surfaceAt(xx) < 32) { valid = false; break; }
      }
      if (!valid) continue;
      for (let dx = -width - 1; dx <= width + 1; dx++) {
        const xx = center + dx;
        const surface = surfaceAt(xx);
        const inside = Math.abs(dx) <= width;
        // Shoreline/floor sand is only painted over natural surface materials.
        if ([1, 2, 3, 24].includes(world[surface]?.[xx])) world[surface][xx] = 24;
        if (!inside) continue;
        // Put a shallow water layer only into air cells at Y=31 or lower.
        const waterY = surface - 1;
        if (waterY >= 31 && world[waterY]?.[xx] === 0) {
          world[waterY][xx] = 17;
          if (fluidFlow.size < 260) fluidFlow.set(flowKey(xx, waterY), { type: 17, distance: 0 });
        }
        // Sand on the pool bottom; do not overwrite ore, structures, or bedrock.
        const bottomY = surface;
        if ([1, 2, 3, 24].includes(world[bottomY]?.[xx])) world[bottomY][xx] = 24;
      }
      made++;
    }
  }
}
generateSurfacePools();

function isFluidCovered(x, y) {
  if (y <= 0) return true;
  const above = world[y - 1]?.[x] || 0;
  return (above !== 0 && above !== 16 && above !== 17) || !!structures[`${x},${y - 1}`];
}

function fluidTick() {
  // Process a bounded batch. Water can spread sideways a short distance, but
  // sand pool floors stop it draining through the terrain.
  let processed = 0;
  for (const [key, cell] of fluidFlow) {
    if (processed++ >= 16) break;
    fluidFlow.delete(key);
    const [x, y] = key.split(',').map(Number);
    if (world[y]?.[x] !== cell.type || isFluidCovered(x, y)) continue;
    if (cell.distance >= 3 || fluidFlow.size >= 260) continue;
    for (const dx of (Math.random() < 0.5 ? [-1, 1] : [1, -1])) {
      const nx = x + dx;
      if (nx < 1 || nx >= W - 1 || y < 31 || world[y]?.[nx] !== 0 || structures[`${nx},${y}`]) continue;
      world[y][nx] = cell.type;
      fluidFlow.set(flowKey(nx, y), { type: cell.type, distance: cell.distance + 1 });
      io.emit('tileUpdate', { x: nx, y, tile: cell.type, fluid: true });
      break;
    }
  }
}
setInterval(fluidTick, 700);

// ======================================================
// PLAYERS, INVENTORY, AND STRUCTURES
// ======================================================

const players = Object.create(null);
const drops = [];
const structures = Object.create(null);

const clamp = (n, a, b) =>
  Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "dark_stone", "wood", "plank",
  "sticks", "fiber", "berries", "rope",
  "copper_ore", "copper_ingot",
  "iron_ore", "iron_ingot",
  "gold_ore", "gold_ingot",
  "coal", "diamond", "emerald",
  "obsidian", "crystal", "star_shard",
  "leather", "gel", "pork", "wool", "mutton", "beef", "horn", "snow", "ice", "sand",
  "wood_sword", "wood_pick", "wood_shovel",
  "wood_hoe", "wood_axe",
  "stone_pick", "copper_pick", "iron_pick",
  "diamond_pick", "emerald_pick",
  "copper_sword", "iron_sword", "gold_sword", "diamond_sword", "emerald_sword",
  "grappling_hook", "glider",
  "wood_helmet", "wood_chest", "wood_legs",
  "wood_boots",
  "iron_helmet", "iron_chest", "iron_legs",
  "iron_boots",
  "gold_helmet", "gold_chest", "gold_legs",
  "gold_boots",
  "diamond_helmet", "diamond_chest",
  "diamond_legs", "diamond_boots",
  "emerald_helmet", "emerald_chest",
  "emerald_legs", "emerald_boots",
  "lantern", "campfire", "build_table",
  "workbench", "smelter", "wall", "platform",
  "healing_potion", "storm_bow",
  "wind_totem", "void_blink",
  "admin_crown"
]);

function cleanStack(value) {
  if (
    !value ||
    typeof value !== "object" ||
    !ITEM_IDS.has(value.item)
  ) {
    return null;
  }

  const count = Number(value.count);

  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 64
  ) {
    return null;
  }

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

// ======================================================
// FLUID HELPERS — process only active water cells, not the whole map
// ======================================================

function isFluidCovered(x, y) {
  if (y <= 0) return true;
  const above = world[y - 1]?.[x] || 0;
  return (above !== 0 && above !== 16 && above !== 17) || !!structures[`${x},${y - 1}`];
}

function fluidTick() {
  // Rotate a small batch through the active set to avoid scanning 75,000+ tiles.
  const batch = Array.from(fluidFlow.entries()).slice(0, 48);
  for (const [key, cell] of batch) {
    fluidFlow.delete(key);
    const [x, y] = key.split(',').map(Number);
    if (world[y]?.[x] !== cell.type || isFluidCovered(x, y)) continue;
    const below = y + 1;
    let spread = false;
    if (below < H - 5 && world[below][x] === 0 && !structures[`${x},${below}`]) {
      world[below][x] = cell.type;
      fluidFlow.set(flowKey(x, below), { type: cell.type, distance: cell.distance });
      io.emit('tileUpdate', { x, y: below, tile: cell.type, fluid: true });
      spread = true;
    }
    if (cell.distance < 5) {
      for (const dx of (Math.random() < 0.5 ? [-1, 1] : [1, -1])) {
        const nx = x + dx;
        if (nx < 1 || nx >= W - 1 || world[y][nx] !== 0 || structures[`${nx},${y}`]) continue;
        world[y][nx] = cell.type;
        fluidFlow.set(flowKey(nx, y), { type: cell.type, distance: cell.distance + 1 });
        io.emit('tileUpdate', { x: nx, y, tile: cell.type, fluid: true });
        spread = true;
        break;
      }
    }
    if (spread && cell.distance < 5) fluidFlow.set(key, cell);
  }
}
setInterval(fluidTick, 1100);

// ======================================================
// SKY CRYSTALS
// ======================================================

const skyCrystals = [];
let nextSkyCrystalId = 1;

function animateSkyCrystal(crystal, targetY) {
  if (
    !skyCrystals.includes(crystal) ||
    crystal.y >= targetY
  ) {
    return;
  }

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
  const x =
    5 + Math.floor(Math.random() * (W - 10));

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

// Server-authoritative dropped-item physics. Clients receive the same positions.
const DROP_GRAVITY = 1050;
const DROP_MAX_FALL = 900;
let lastDropPhysicsAt = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.05, Math.max(0.01, (now - lastDropPhysicsAt) / 1000));
  lastDropPhysicsAt = now;
  if (!drops.length) return;

  for (const drop of drops) {
    if (!Number.isFinite(drop.vx)) drop.vx = 0;
    if (!Number.isFinite(drop.vy)) drop.vy = 0;
    drop.vy = Math.min(DROP_MAX_FALL, drop.vy + DROP_GRAVITY * dt);

    const nextX = clamp(drop.x + drop.vx * dt, 6, W * TILE - 6);
    const nextY = drop.y + drop.vy * dt;
    const tx = Math.floor(nextX / TILE);
    const footY = Math.floor((nextY + 7) / TILE);
    const floorTile = world[footY]?.[tx];
    const solidFloor = footY >= H || (floorTile && floorTile !== 16 && floorTile !== 17) ||
      Object.values(structures).some(st => st && st.x === tx && st.y === footY);

    drop.x = nextX;
    if (solidFloor && drop.vy >= 0) {
      drop.y = footY * TILE - 7;
      drop.vy = 0;
      drop.vx *= 0.72;
      if (Math.abs(drop.vx) < 5) drop.vx = 0;
    } else {
      drop.y = nextY;
    }

    // Keep drops within the playable world if terrain is missing below them.
    if (drop.y > H * TILE - 8) {
      drop.y = H * TILE - 8;
      drop.vy = 0;
      drop.vx = 0;
    }
  }
  io.emit("dropPhysics", drops);
}, 50);

setInterval(() => {
  if (
    skyCrystals.length < 2 &&
    Math.random() < 0.12
  ) {
    spawnSkyCrystal();
  }
}, 60000);

// ======================================================
// TREES AND BERRY BUSHES
// ======================================================

const trees = [];
const berryBushes = [];

let nextTreeId = 1;
let nextBushId = 1;

function createTree(x, y, height) {
  return {
    id: nextTreeId++,
    x,
    y,
    height,
    biome: biomeAt(x),
    type: biomeAt(x) === "cold" ? "pine" : biomeAt(x) === "warm" ? "palm" : "oak"
  };
}

function createBerryBush(x, y) {
  return {
    id: nextBushId++,
    x,
    y,
    biome: biomeAt(x),
    type: biomeAt(x) === "cold" ? "frost" : biomeAt(x) === "warm" ? "desert" : "berry",
    berries: true,
    regrowAt: 0
  };
}

function safeSurfaceY(x) {
  for (let y = 2; y < H - 2; y++) {
    if (![1, 23, 24].includes(world[y]?.[x])) continue;
    // A plant needs exposed ground, not a submerged tile or an overhanging water/ice cell.
    if (world[y - 1]?.[x] !== 0) return -1;
    if ([16, 17, 25].includes(world[y - 2]?.[x])) return -1;
    return y;
  }
  return -1;
}

function generateTrees() {
  for (let x = 5; x < W - 5; x++) {
    if (Math.random() > 0.075) continue;
    const surfaceY = safeSurfaceY(x);
    if (surfaceY < 1) continue;
    const wetNearby = [-1, 0, 1].some(dx => [16, 17, 25].includes(world[surfaceY - 1]?.[x + dx]));
    if (wetNearby || trees.some(t => Math.abs(t.x - x) < 5)) continue;
    trees.push(createTree(x, surfaceY, 4 + Math.floor(Math.random() * 3)));
  }
}

function generateBerryBushes() {
  for (let x = 3; x < W - 3; x++) {
    if (Math.random() > 0.055) continue;
    const surfaceY = safeSurfaceY(x);
    if (surfaceY < 1) continue;
    const wetNearby = [-1, 0, 1].some(dx => [16, 17, 25].includes(world[surfaceY - 1]?.[x + dx]));
    const tooCloseToTree = trees.some(t => Math.abs(t.x - x) < 3);
    const tooCloseToBush = berryBushes.some(b => Math.abs(b.x - x) < 4);
    if (!wetNearby && !tooCloseToTree && !tooCloseToBush) berryBushes.push(createBerryBush(x, surfaceY));
  }
}

generateTrees();
generateBerryBushes();

// ------------------------------------------------------
// LOW-COUNT PASSIVE ANIMALS AND LIGHTWEIGHT SERVER AI
// ------------------------------------------------------
const animals = [];
let nextAnimalId = 1;
const ANIMAL_TYPES = ["cow", "sheep", "pig"];
function findSurfaceY(x) {
  for (let y = 1; y < H - 1; y++) {
    if ([1, 23, 24].includes(world[y]?.[x])) return y;
  }
  return surfaceAt(x);
}
function spawnAnimals() {
  // Six animals per biome, 18 total, with extra spacing to reduce crowding.
  for (let biomeIndex = 0; biomeIndex < 3; biomeIndex++) {
    const left = biomeIndex * (W / 3) + 8;
    const right = (biomeIndex + 1) * (W / 3) - 8;
    for (let i = 0; i < 6; i++) {
      let x = left + Math.floor(Math.random() * (right - left));
      let y = findSurfaceY(x);
      let tries = 0;
      while (tries++ < 20 && (world[y - 1]?.[x] !== 0 || [16,17,25].includes(world[y]?.[x]) || trees.some(t => Math.abs(t.x - x) < 2))) {
        x = left + Math.floor(Math.random() * (right - left));
        y = findSurfaceY(x);
      }
      if (world[y - 1]?.[x] !== 0 || [16,17,25].includes(world[y]?.[x])) continue;
      animals.push({
        id: nextAnimalId++,
        type: ANIMAL_TYPES[Math.floor(Math.random() * ANIMAL_TYPES.length)],
        x: x * TILE + 4, y: y * TILE - 25, direction: Math.random() < 0.5 ? -1 : 1,
        thinkAt: Date.now() + Math.random() * 3000, hp: 30, biome: biomeAt(x)
      });
    }
  }
}
spawnAnimals();
function animalGroundY(animal) {
  const tx = clamp(Math.floor((animal.x + 12) / TILE), 1, W - 2);
  return findSurfaceY(tx) * TILE - 25;
}
setInterval(() => {
  const now = Date.now();
  for (const a of animals) {
    if (now >= a.thinkAt) {
      a.direction = Math.random() < 0.48 ? 0 : (Math.random() < 0.5 ? -1 : 1);
      a.thinkAt = now + 1800 + Math.random() * 4200;
    }
    if (a.direction) {
      const speed = a.type === "pig" ? 18 : a.type === "sheep" ? 14 : 12;
      const nextX = a.x + a.direction * speed;
      const tx = clamp(Math.floor((nextX + 12) / TILE), 1, W - 2);
      const sy = findSurfaceY(tx);
      const safe = world[sy - 1]?.[tx] === 0 && ![16,17,25].includes(world[sy]?.[tx]);
      if (safe) a.x = clamp(nextX, 1, W * TILE - 25);
      else a.direction *= -1;
    }
    a.y = animalGroundY(a);
  }
  io.emit("animalUpdate", animals);
}, 1000);

function scheduleTreeRegrowth(x, y, height) {
  setTimeout(() => {
    if (
      ![1, 23, 24].includes(world[y]?.[x]) ||
      trees.some(t => Math.abs(t.x - x) < 4)
    ) {
      return;
    }

    const tree = createTree(x, y, height);

    trees.push(tree);
    io.emit("treeGrow", tree);
  }, TREE_REGROW_TIME);
}

function scheduleBerryRegrowth(bush) {
  setTimeout(() => {
    const current =
      berryBushes.find(b => b.id === bush.id);

    if (!current) return;

    current.berries = true;
    current.regrowAt = 0;

    io.emit("berryBushUpdate", current);
  }, BERRY_REGROW_TIME);
}

// ======================================================
// ADMIN INVENTORY HELPERS
// ======================================================

function addItemToInventory(player, item, amount) {
  if (!player.inventorySlots) {
    player.inventorySlots = Array(27).fill(null);
  }

  let left = amount;

  for (
    let i = 0;
    i < player.inventorySlots.length && left > 0;
    i++
  ) {
    const slot = player.inventorySlots[i];

    if (
      slot &&
      slot.item === item &&
      slot.count < 64
    ) {
      const add = Math.min(64 - slot.count, left);
      slot.count += add;
      left -= add;
    }
  }

  for (
    let i = 0;
    i < player.inventorySlots.length && left > 0;
    i++
  ) {
    if (!player.inventorySlots[i]) {
      const add = Math.min(64, left);

      player.inventorySlots[i] = {
        item,
        count: add
      };

      left -= add;
    }
  }

  if (left > 0) {
    makeDrop(
      player.x + 12,
      player.y + 15,
      item,
      left
    );
  }
}

function savePlayerInventory(player, key) {
  if (!player || !key || !accounts[key]) return;

  const oldState = accounts[key].state || {};

  accounts[key].state = {
    ...oldState,
    inventorySlots: cleanSlots(player.inventorySlots, 27),
    hotbar: cleanSlots(player.hotbar, 8),
    crownEquipped: player.crownEquipped === true
  };

  saveAccounts();
}

// ======================================================
// SOCKET CONNECTIONS
// ======================================================

io.on("connection", socket => {

  // ----------------------------------------------------
  // JOIN
  // ----------------------------------------------------

  socket.on("join", payload => {
    if (players[socket.id]) return;

    const token =
      payload && typeof payload === "object"
        ? payload.token
        : "";

    const key = sessions.get(token);

    if (!key || !accounts[key]) {
      socket.emit(
        "auth:error",
        "Please log in again."
      );
      return;
    }

    if (bannedUsers.has(key)) {
      socket.emit(
        "auth:error",
        "This account is banned from Forgebuild."
      );
      socket.disconnect(true);
      return;
    }

    const account = accounts[key];
    const saved = account.state || (account.state = {});
    const admin = isAdminAccount(key);

    // Only the authenticated owner account receives the immortal crown.
    saved.inventorySlots = cleanSlots(saved.inventorySlots, 27);
    saved.hotbar = cleanSlots(saved.hotbar, 8);
    if (admin) {
      const ownsCrown = [...saved.inventorySlots, ...saved.hotbar]
        .some(stack => stack && stack.item === "admin_crown");
      if (!ownsCrown && saved.gear?.crown !== "admin_crown") {
        const empty = saved.inventorySlots.findIndex(slot => !slot);
        if (empty >= 0) saved.inventorySlots[empty] = { item: "admin_crown", count: 1 };
        else {
          const hotbarEmpty = saved.hotbar.findIndex(slot => !slot);
          if (hotbarEmpty >= 0) saved.hotbar[hotbarEmpty] = { item: "admin_crown", count: 1 };
        }
      }
    } else {
      saved.inventorySlots = saved.inventorySlots.map(stack => stack?.item === "admin_crown" ? null : stack);
      saved.hotbar = saved.hotbar.map(stack => stack?.item === "admin_crown" ? null : stack);
      if (saved.gear) saved.gear.crown = null;
      saved.crownEquipped = false;
    }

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
      "wood",
      "iron",
      "gold",
      "diamond",
      "emerald"
    ]);

    const gearValue = slot => {
      const v = savedGear[slot];
      if (slot === "crown") return admin && v === "admin_crown" ? "admin_crown" : null;
      return (
        typeof v === "string" &&
        allowedGear.has(v.split("_")[0]) &&
        /_(helmet|chest|legs|boots)$/.test(v)
      )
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
      inventorySlots: cleanSlots(saved.inventorySlots, 27),
      isAdmin: admin,
      flying: false,
      crownEquipped: admin && (savedGear.crown === "admin_crown" || saved.crownEquipped === true),
      gear: {
        helmet: gearValue("helmet"),
        chest: gearValue("chest"),
        legs: gearValue("legs"),
        boots: gearValue("boots"),
        crown: gearValue("crown") || (admin && saved.crownEquipped === true ? "admin_crown" : null)
      }
    };

    players[socket.id] = player;
    player.crownEquipped = admin && player.gear.crown === "admin_crown";
    if (admin && !player.crownEquipped &&
        ![...player.inventorySlots, ...player.hotbar].some(stack => stack?.item === "admin_crown")) {
      addItemToInventory(player, "admin_crown", 1);
      saved.inventorySlots = player.inventorySlots;
    }
    saved.gear = { ...(saved.gear || {}), ...player.gear };
    saved.crownEquipped = player.crownEquipped;
    if (admin) saveAccounts();

    socket.emit("init", {
      id: socket.id,
      world,
      players,
      drops,
      structures,
      trees,
      berryBushes,
      animals,
      skyCrystals,
      W,
      H,
      savedState: saved,
      isAdmin: admin,
      crownEquipped: player.crownEquipped
    });

    socket.emit("chat:history", chatHistory);
    socket.emit("admin:state", { isAdmin: admin, flying: player.flying });
    socket.broadcast.emit("playerJoin", player);
  });

  // ----------------------------------------------------
  // WORLD CHAT AND ADMIN COMMANDS
  // ----------------------------------------------------

  const handleChatInput = raw => {
    const me = players[socket.id];
    if (!me) return;

    const supplied = raw && typeof raw === "object"
      ? (raw.text ?? raw.command ?? "")
      : raw;
    if (typeof supplied !== "string") return;

    const message = supplied.trim().slice(0, 240);
    if (!message) return;

    const pushChat = entry => {
      chatHistory.push(entry);
      while (chatHistory.length > MAX_CHAT_HISTORY) chatHistory.shift();
      io.emit("chat:message", entry);
    };

    const tell = text => {
      socket.emit("chat:message", {
        username: "Server",
        text: String(text).slice(0, 240),
        isAdmin: false,
        system: true,
        time: Date.now()
      });
    };

    if (!message.startsWith("/")) {
      pushChat({
        username: me.username,
        text: message,
        isAdmin: me.isAdmin === true,
        system: false,
        time: Date.now()
      });
      return;
    }

    // Commands are authorized using the authenticated account key, never a client name.
    if (!me.isAdmin || socket.accountKey !== OWNER_USERNAME || !isAdminAccount(socket.accountKey)) {
      tell("You do not have permission to use commands.");
      socket.emit("admin:result", { ok: false, message: "You do not have permission to use commands." });
      return;
    }

    const args = message.slice(1).trim().split(/\s+/);
    const command = (args.shift() || "").toLowerCase();

    if (command === "help") {
      tell("Admin commands: /give <item> [amount], /craft or /craftall, /fly, /kick <username>, /ban <username>, /unban <username>");
      return;
    }

    if (command === "give") {
      // Accept either /give iron_ore 12 or /give iron ore 12.
      let amount = 1;
      if (args.length > 1 && /^\d+$/.test(String(args[args.length - 1]))) {
        amount = clamp(Math.floor(Number(args.pop()) || 1), 1, 64);
      }
      const rawItem = args.join(" ").trim().toLowerCase();
      const item = rawItem.replace(/[\s-]+/g, "_");
      if (!ITEM_IDS.has(item)) {
        tell("Unknown item: " + item);
        socket.emit("admin:result", { ok: false, message: "Unknown item: " + item });
        return;
      }
      addItemToInventory(me, item, amount);
      savePlayerInventory(me, socket.accountKey);
      socket.emit("admin:inventory", { inventorySlots: me.inventorySlots, hotbar: me.hotbar });
      socket.emit("admin:result", { ok: true, message: "Granted " + amount + " " + item + "." });
      tell("Granted " + amount + " " + item + ".");
      return;
    }

    if (command === "craft" || command === "craftall") {
      for (const item of ITEM_IDS) addItemToInventory(me, item, 1);
      savePlayerInventory(me, socket.accountKey);
      socket.emit("admin:inventory", { inventorySlots: me.inventorySlots, hotbar: me.hotbar });
      socket.emit("admin:result", { ok: true, message: "Granted every item without requiring materials." });
      tell("Granted every item. No materials required.");
      return;
    }

    if (command === "fly") {
      me.flying = !me.flying;
      socket.emit("admin:status", { flying: me.flying });
      socket.emit("admin:state", { isAdmin: true, flying: me.flying });
      socket.emit("admin:result", { ok: true, message: "Flight " + (me.flying ? "enabled." : "disabled.") });
      tell("Flight " + (me.flying ? "enabled." : "disabled."));
      io.emit("playerMove", me);
      return;
    }

    if (command === "kick" || command === "ban" || command === "unban") {
      const targetName = String(args[0] || "").toLowerCase();
      if (!/^[a-z0-9_]{3,16}$/.test(targetName)) {
        tell("Usage: /" + command + " <username>");
        return;
      }
      if (targetName === OWNER_USERNAME) {
        tell("You cannot target the owner account.");
        return;
      }
      if (command === "unban") {
        const removed = bannedUsers.delete(targetName);
        saveBans();
        tell(removed ? targetName + " was unbanned." : targetName + " was not banned.");
        return;
      }
      if (command === "ban") {
        bannedUsers.add(targetName);
        saveBans();
      }
      const targetSocket = [...io.sockets.sockets.values()].find(s => s.accountKey === targetName);
      if (targetSocket) {
        targetSocket.emit("server:notice", command === "ban"
          ? "You have been banned from Forgebuild."
          : "You were kicked by an administrator.");
        targetSocket.disconnect(true);
      }
      tell(targetName + (command === "ban" ? " was banned." : " was kicked."));
      return;
    }

    tell("Unknown command. Use /help.");
  };

  socket.on("chat:send", handleChatInput);
  socket.on("admin:command", handleChatInput);

  // ----------------------------------------------------
  // CROWN OF IMMORTALITY
  // ----------------------------------------------------

  socket.on("crown:equip", enabled => {
    const me = players[socket.id];
    if (!me) return;

    if (!me.isAdmin || socket.accountKey !== OWNER_USERNAME) {
      socket.emit("crown:result", { ok: false, reason: "The Crown belongs to the owner account." });
      return;
    }

    // The owner account is guaranteed an Admin Crown by the server on join.
    me.crownEquipped = enabled === true;
    me.gear = me.gear || {};
    me.gear.crown = me.crownEquipped ? "admin_crown" : null;
    if (me.crownEquipped) me.hp = 100;

    const account = accounts[socket.accountKey];
    if (account) {
      account.state = {
        ...(account.state || {}),
        inventorySlots: cleanSlots(me.inventorySlots, 27),
        hotbar: cleanSlots(me.hotbar, 8),
        gear: { ...(account.state?.gear || {}), ...(me.gear || {}), crown: me.gear.crown },
        crownEquipped: me.crownEquipped
      };
      saveAccounts();
    }

    socket.emit("crown:result", { ok: true, equipped: me.crownEquipped });
    io.emit("playerMove", me);
  });

  // ----------------------------------------------------
  // HOTBAR SYNC
  // ----------------------------------------------------

  socket.on("hotbar:sync", value => {
    const me = players[socket.id];

    if (!me || !Array.isArray(value)) return;

    me.hotbar = cleanSlots(value, 8);
  });

  // ----------------------------------------------------
  // PLAYER MOVEMENT
  // ----------------------------------------------------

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

  // ----------------------------------------------------
  // BLOCK MINING
  // ----------------------------------------------------

  socket.on("break", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (
      !validTile(x, y) ||
      !closeEnough(me, x, y, 180)
    ) {
      return;
    }

    const tile = world[y][x];

    if (
      !tile ||
      tile === 5 ||
      tile === 16 ||
      tile === 17
    ) {
      return;
    }

    const tool =
      me.hotbar?.[Number(p.slot)]?.item;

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
      18: 6,
      19: 4
    })[tile] || 0;

    if (tile === 19 && tier < 4) return;
    if (tile === 18 && tier < 6) return;

    const correctTier =
      !required || tier >= required;

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) {
      return;
    }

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
      18: "crystal",
      19: "dark_stone",
      23: "snow",
      24: "sand",
      25: "ice"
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

  // ----------------------------------------------------
  // SKY CRYSTAL MINING
  // ----------------------------------------------------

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
    ) {
      return;
    }

    const index =
      skyCrystals.findIndex(c => c.id === id);

    if (index < 0) return;

    const crystal = skyCrystals[index];

    if (
      Math.hypot(
        me.x + 12 - crystal.x,
        me.y + 15 - crystal.y
      ) > 190
    ) {
      return;
    }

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

  // ----------------------------------------------------
  // TREE BREAKING
  // ----------------------------------------------------

  socket.on("breakTree", id => {
    const me = players[socket.id];

    if (!me) return;

    const index =
      trees.findIndex(t => t.id === Number(id));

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
    ) {
      return;
    }

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) {
      return;
    }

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

  // ----------------------------------------------------
  // BERRY BUSHES
  // ----------------------------------------------------

  socket.on("harvestBerryBush", id => {
    const me = players[socket.id];

    const reply = result =>
      socket.emit("berryHarvestResult", {
        id: Number(id),
        ...result
      });

    if (
      !me ||
      !Number.isInteger(Number(id))
    ) {
      return reply({
        ok: false,
        reason: "Invalid berry bush."
      });
    }

    const bush =
      berryBushes.find(b => b.id === Number(id));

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

  // ----------------------------------------------------
  // BUILD TABLE BREAKING
  // ----------------------------------------------------

  socket.on("breakStructure", p => {
    const me = players[socket.id];

    if (!me || !p) return;

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));

    if (
      !validTile(x, y) ||
      !closeEnough(me, x, y, 180)
    ) {
      return;
    }

    const key = `${x},${y}`;
    const structure = structures[key];

    if (
      !structure ||
      structure.kind !== "build_table"
    ) {
      return;
    }

    const now = Date.now();

    if (now - (me.lastBreakAt || 0) < 180) {
      return;
    }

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

  // ----------------------------------------------------
  // BLOCK PLACEMENT
  // ----------------------------------------------------

  socket.on("place", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") =>
      socket.emit("placementResult", {
        requestId: p?.requestId,
        ok,
        reason
      });

    if (!me || !p) {
      return reply(
        false,
        "Not connected to the world."
      );
    }

    const x = Math.floor(Number(p.x));
    const y = Math.floor(Number(p.y));
    const tile = Number(p.tile);

    if (
      !validTile(x, y) ||
      world[y][x] !== 0 ||
      ![1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 19, 20, 21, 22, 23, 24, 25].includes(tile) ||
      structures[`${x},${y}`]
    ) {
      return reply(
        false,
        "That space is occupied."
      );
    }

    if (!closeEnough(me, x, y, 170)) {
      return reply(
        false,
        "Move closer to place that block."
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

  // ----------------------------------------------------
  // PLAYER ITEM DROPS
  // ----------------------------------------------------

  socket.on("item:drop", payload => {
    const me = players[socket.id];
    if (!me || !payload || typeof payload.item !== "string") return;
    const item = payload.item;
    const amount = Math.max(1, Math.min(64, Math.floor(Number(payload.amount) || 1)));
    if (!ITEM_IDS.has(item)) return;

    // The client syncs its hotbar first; verify and remove the requested stack server-side.
    const slot = (me.hotbar || []).findIndex(stack => stack && stack.item === item && stack.count >= amount);
    if (slot < 0) return;
    me.hotbar[slot].count -= amount;
    if (me.hotbar[slot].count <= 0) me.hotbar[slot] = null;
    savePlayerInventory(me, socket.accountKey);

    const facing = me.facing === -1 ? -1 : 1;
    const drop = makeDrop(
      clamp(me.x + 12 + facing * TILE, 8, W * TILE - 8),
      me.y + 16,
      item,
      amount,
      socket.id
    );
    drop.vx = facing * 95;
    drop.vy = -75;
    drop.pickupAfter = Date.now() + 1400;
    io.emit("dropPhysics", drops);
  });

  // ----------------------------------------------------
  // PICKING UP DROPS
  // ----------------------------------------------------

  socket.on("dropPickup", id => {
    const me = players[socket.id];

    if (!me || typeof id !== "string") return;

    const index =
      drops.findIndex(d => d.id === id);

    if (index < 0) return;

    const drop = drops[index];
    if (drop.by === socket.id && Date.now() < (drop.pickupAfter || 0)) return;

    if (
      Math.hypot(
        drop.x - (me.x + 12),
        drop.y - (me.y + 15)
      ) > 65
    ) {
      return;
    }

    drops.splice(index, 1);

    io.emit("dropRemove", id);

    socket.emit("picked", {
      id: drop.id,
      item: drop.item,
      amount: drop.amount || 1
    });
  });

  // ----------------------------------------------------
  // STRUCTURE PLACEMENT
  // ----------------------------------------------------

  socket.on("structure", p => {
    const me = players[socket.id];

    const reply = (ok, reason = "") =>
      socket.emit("placementResult", {
        requestId: p?.requestId,
        ok,
        reason
      });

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
      return reply(
        false,
        "Invalid structure."
      );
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

  // ----------------------------------------------------
  // PLAYER-ONLY COMBAT
  // ----------------------------------------------------

  socket.on("attack", p => {
    const me = players[socket.id];

    if (
      !me ||
      !p ||
      !Number.isFinite(Number(p.x)) ||
      !Number.isFinite(Number(p.y))
    ) {
      return;
    }

    const now = Date.now();

    if (now - (me.lastAttackAt || 0) < 420) {
      return;
    }

    me.lastAttackAt = now;

    const slot = Number(p.slot);

    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= 8
    ) {
      return;
    }

    const selectedStack = me.hotbar?.[slot];
    const selectedItem = selectedStack?.item;

    if (
      !selectedStack ||
      selectedStack.count < 1 ||
      ![
        "wood_sword",
        "copper_sword"
      ].includes(selectedItem)
    ) {
      return;
    }

    const tx = Number(p.x);
    const ty = Number(p.y);
    const facing = Number(p.facing) < 0 ? -1 : 1;

    const originX = me.x + 12;
    const originY = me.y + 15;

    const inFront = x =>
      (x - originX) * facing >= -8;

    const damage =
      selectedItem === "copper_sword"
        ? 14
        : 8;

    let hit = false;

    for (const target of Object.values(players)) {
      if (
        !target ||
        target.id === socket.id
      ) {
        continue;
      }

      const cx = target.x + 12;
      const cy = target.y + 15;

      if (
        !inFront(cx) ||
        Math.hypot(
          cx - originX,
          cy - originY
        ) > 82 ||
        Math.hypot(
          cx - tx,
          cy - ty
        ) > 48
      ) {
        continue;
      }

      // Crown makes the wearer immune to player attacks.
      if (target.crownEquipped === true) {
        socket.emit("attackResult", {
          hit: true,
          protected: true
        });

        hit = true;
        break;
      }

      target.hp = Math.max(
        0,
        (
          Number.isFinite(target.hp)
            ? target.hp
            : 100
        ) - damage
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

    socket.emit("attackResult", {
      hit
    });
  });

  // ----------------------------------------------------
  // ANIMAL HARVESTING: server validates range, tool and drops.
  // ----------------------------------------------------
  socket.on("animal:attack", payload => {
    const me = players[socket.id];
    if (!me || !payload || !Number.isFinite(Number(payload.id))) return;
    const now = Date.now();
    if (now - (me.lastAnimalAttackAt || 0) < 420) return;
    me.lastAnimalAttackAt = now;
    const animal = animals.find(a => a.id === Number(payload.id));
    if (!animal || Math.hypot(animal.x + 12 - (me.x + 12), animal.y + 12 - (me.y + 15)) > 100) return;
    const slot = Number(payload.slot);
    const held = me.hotbar?.[slot]?.item;
    if (!Number.isInteger(slot) || !["wood_sword","copper_sword","iron_sword","gold_sword","diamond_sword","emerald_sword"].includes(held)) return;
    const damage = ({wood_sword:8,copper_sword:12,iron_sword:16,gold_sword:14,diamond_sword:22,emerald_sword:26})[held];
    animal.hp -= damage;
    if (animal.hp <= 0) {
      const products = animal.type === "pig" ? [["pork",2 + Math.floor(Math.random()*2)]] : animal.type === "sheep" ? [["wool",1 + Math.floor(Math.random()*2)],["mutton",1 + Math.floor(Math.random()*2)]] : [["leather",1 + Math.floor(Math.random()*2)],["horn",1],["beef",2 + Math.floor(Math.random()*2)]];
      for (const [item, amount] of products) makeDrop(animal.x + 12, animal.y + 12, item, amount, socket.id);
      animals.splice(animals.indexOf(animal), 1);
      io.emit("animalRemove", animal.id);
    } else {
      animal.direction = Math.random() < 0.5 ? -1 : 1;
      animal.thinkAt = now + 300;
      io.emit("animalUpdate", animals);
    }
    socket.emit("animalHit", { id: animal.id, hp: Math.max(0, animal.hp) });
  });

  // ----------------------------------------------------
  // ACCOUNT SAVING
  // ----------------------------------------------------

  socket.on("account:save", state => {
    const key = socket.accountKey;

    if (
      !key ||
      !accounts[key] ||
      !state ||
      typeof state !== "object"
    ) {
      return;
    }

    const now = Date.now();

    if (
      now - (lastSaveAt.get(socket.id) || 0) < 1500
    ) {
      return;
    }

    lastSaveAt.set(socket.id, now);

    const me = players[socket.id];

    const rawGear =
      state.gear &&
      typeof state.gear === "object"
        ? state.gear
        : {};

    const gear = {};

    for (
      const slot of [
        "helmet",
        "chest",
        "legs",
        "boots",
        "crown"
      ]
    ) {
      const v = rawGear[slot];

      if (slot === "crown") {
        gear.crown = isAdminAccount(key) && v === "admin_crown" ? "admin_crown" : null;
      } else {
        gear[slot] =
          typeof v === "string" &&
          /^(wood|iron|gold|diamond|emerald)_(helmet|chest|legs|boots)$/.test(v) &&
          v.endsWith("_" + slot)
            ? v
            : null;
      }
    }

    const safeInventory = cleanSlots(state.inventorySlots, 27);
    const safeHotbar = cleanSlots(state.hotbar, 8);
    if (!isAdminAccount(key)) {
      for (const slots of [safeInventory, safeHotbar]) {
        for (let i = 0; i < slots.length; i++) {
          if (slots[i]?.item === "admin_crown") slots[i] = null;
        }
      }
      gear.crown = null;
    }

    const safe = {
      inventorySlots: safeInventory,
      hotbar: safeHotbar,

      craftSlots: cleanSlots(
        state.craftSlots,
        4
      ),

      tableCraftSlots: cleanSlots(
        state.tableCraftSlots,
        9
      ),

      heldStack: cleanStack(
        state.heldStack
      ),

      gear,

      crownEquipped: isAdminAccount(key) && gear.crown === "admin_crown",

      x: me
        ? me.x
        : (
            Number.isFinite(Number(state.x))
              ? clamp(
                  Number(state.x),
                  0,
                  W * TILE - 24
                )
              : 150
          ),

      y: me
        ? me.y
        : (
            Number.isFinite(Number(state.y))
              ? clamp(
                  Number(state.y),
                  0,
                  H * TILE - 30
                )
              : 350
          ),

      look: cleanLook(
        me?.look || state.look || {}
      ),

      xp: Number.isFinite(Number(state.xp))
        ? clamp(
            Math.floor(Number(state.xp)),
            0,
            1000000
          )
        : 0,

      level: Number.isFinite(Number(state.level))
        ? clamp(
            Math.floor(Number(state.level)),
            1,
            100000
          )
        : 1
    };

    if (me) {
      me.gear = gear;
      me.crownEquipped = isAdminAccount(key) && gear.crown === "admin_crown";
      me.hotbar = safe.hotbar;
      me.inventorySlots = safe.inventorySlots;

      io.emit("playerMove", me);
    }

    accounts[key].state = safe;
    saveAccounts();
  });

  // ----------------------------------------------------
  // DISCONNECT
  // ----------------------------------------------------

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
      accounts[key].state.crownEquipped =
        me.crownEquipped === true;
      accounts[key].state.gear = { ...(accounts[key].state.gear || {}), ...(me.gear || {}) };

      accounts[key].state.inventorySlots =
        cleanSlots(me.inventorySlots, 27);

      accounts[key].state.hotbar =
        cleanSlots(me.hotbar, 8);

      saveAccounts();
    }

    delete players[socket.id];
    lastSaveAt.delete(socket.id);

    io.emit("playerLeave", socket.id);
  });
});

// ======================================================
// SERVER STATUS
// ======================================================

app.get("/health", (_req, res) => {
  res.json({
    status: "online",
    players: Object.keys(players).length,
    world: `${W}x${H}`
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Forgebuild server listening on port ${PORT}`
  );
});
