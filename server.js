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

const W = 1000, H = 300, TILE = 32; // five surface biomes plus Noxumbria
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
  const width = W / 5;
  if (x < width) return "normal";
  if (x < width * 2) return "cold";
  if (x < width * 3) return "warm";
  if (x < width * 4) return "jungle";
  return "savanna";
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
  if (biome === "jungle") return base + Math.floor(Math.sin(x * 0.13) * 4 + Math.sin(x * 0.031) * 3);
  if (biome === "savanna") return base + Math.floor(Math.sin(x * 0.09) * 2);
  return base;
}

function noxSurfaceAt(x) {
  // Much taller, sharper mountain chains with broad high ridges and deep valleys.
  const broad = Math.sin(x * 0.018) * 13;
  const ridge = Math.sin(x * 0.057) * 9;
  const jagged = Math.sin(x * 0.147) * 5;
  const peaks = Math.sin(x * 0.009 + 1.7) * 5;
  return Math.max(209, 229 + Math.floor(broad + ridge + jagged + peaks));
}

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = surfaceAt(x);
      const biome = biomeAt(x);
      // Five Greystone rows (Y=174..178), then exactly 30 empty rows (179..208).
      if (y >= 179 && y < 209) return 0;
      if (y >= 209) {
        const noxSurface = noxSurfaceAt(x);
        if (y < noxSurface) return 0;
        // The entire exposed Noxumbria surface is Nox ground. Some columns
        // carry the surface material 2–4 blocks down as irregular deposits.
        const groundFade = 2 + (Math.abs(x * 17 + Math.floor(Math.sin(x * 0.19) * 11)) % 3);
        if (y < noxSurface + groundFade && (y === noxSurface || ((x * 13 + y * 7) % 5 !== 0))) return 36;
        return 37;
      }
      if (y < surface) return 0;
      if (y === surface) return biome === "cold" ? 23 : biome === "warm" ? 24 : biome === "jungle" ? 26 : biome === "savanna" ? 27 : 1;
      if (y >= 174 && y < 179) return 35;
      if (y >= 179) return 5;
      const depth = y - surface;
      if (biome === "cold" && depth <= 2 && Math.random() < 0.62) return 2;
      if (biome === "jungle" && depth <= 2 && Math.random() < 0.78) return 2;
      if (biome === "savanna" && depth <= 4 && Math.random() < 0.42) return 2;
      if (biome === "warm") {
        // The hot biome has a deep sandy surface layer, with scattered dirt patches.
        if (depth <= 7 && Math.random() < 0.68) return 24;
        if (depth <= 11 && Math.random() < 0.42) return 2;
      }
      if (y >= 116) {
        const darkStoneChance = Math.min(0.98, 0.72 + (y - 116) * 0.025);
        if (Math.random() < darkStoneChance) return 19;
        return 3;
      }
      const dirtChance = Math.max(0.035, 0.88 - depth * 0.031);
      if (Math.random() < dirtChance) return 2;
      return 3;
    })
  );
}
const world = generateWorld();

// Noxumbria has a network of short, narrow tunnels with small water pockets.
// Each tunnel is deliberately much shorter and lower than the old large caverns.
for (let cx = 16; cx < W - 12; cx += 22 + Math.floor(Math.random() * 18)) {
  const cy = 238 + Math.floor(Math.random() * 51);
  const rx = 5 + Math.floor(Math.random() * 5);
  const ry = 2 + Math.floor(Math.random() * 2);
  for (let y = cy - ry; y <= cy + ry; y++) {
    for (let x = cx - rx; x <= cx + rx; x++) {
      const inside = Math.hypot((x - cx) / rx, (y - cy) / ry) <= 1;
      if (!inside || y < noxSurfaceAt(x) + 7 || y >= H - 2) continue;
      if (world[y]?.[x] === 37) {
        // Keep a narrow air passage along the upper half and fill the lower
        // pocket with red poison water.
        world[y][x] = y >= cy + 1 ? 38 : 0;
      }
    }
  }
}

// Red poison water has ONE world-generation source row: exactly Y=232.
// It fills empty columns downward until solid terrain stops it. The short
// tunnel pockets above also receive red water during world generation.
const NOX_WATER_SOURCE_Y = 232;
for (let x = 0; x < W; x++) {
  if (world[NOX_WATER_SOURCE_Y]?.[x] !== 0) continue;
  for (let y = NOX_WATER_SOURCE_Y; y < H - 1; y++) {
    if (world[y]?.[x] !== 0) break;
    world[y][x] = 38;
  }
}

// Rare black Spore patches appear only on the surface, in separated
// 30-block-wide regions rather than throughout the underground.
for (let groupX = 35 + Math.floor(Math.random()*35); groupX < W-30; groupX += 145 + Math.floor(Math.random()*125)) {
  const groupWidth = 30;
  let x = groupX + Math.floor(Math.random()*8);
  const end = Math.min(W-2, groupX+groupWidth);
  while (x < end) {
    if (Math.random() < 0.24) {
      const patchLength = 2 + Math.floor(Math.random()*5);
      for (let px=x; px<Math.min(end,x+patchLength); px++) {
        const sy=noxSurfaceAt(px);
        if (world[sy]?.[px] === 36) world[sy][px]=39;
      }
      x += patchLength;
    } else x++;
  }
}

// ======================================================
// NATURAL CAVE SYSTEMS
// Carve connected winding tunnels and chambers below the surface in
// every biome. This runs before ore and water placement so existing
// resources and the special Y=31 water layer keep their own rules.
// ======================================================
function carveCaveCircle(cx, cy, radius) {
  const r = Math.max(1, radius);
  for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
    for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
      if (x <= 1 || x >= W - 2 || y <= 35 || y >= 174) continue;
      if (Math.hypot(x - cx, y - cy) > r) continue;
      const tile = world[y]?.[x];
      if ([1,2,3,19,23,24,26,27].includes(tile)) world[y][x] = 0;
    }
  }
}

function carveCaveTunnel(startX, endX, startY, seedRadius = 1) {
  const direction = startX <= endX ? 1 : -1;
  let x = startX;
  let y = startY;
  let drift = 0;
  let chamberIn = 24 + Math.floor(Math.random() * 24);
  let step = 0;
  const routeY = [];
  while ((direction > 0 ? x <= endX : x >= endX) && step++ < W) {
    const radius = seedRadius + (Math.random() < 0.13 ? 1 : 0);
    carveCaveCircle(x, y, radius);
    routeY[x - Math.min(startX, endX)] = y;
    y += drift;
    if (Math.random() < 0.34) drift = Math.floor(Math.random() * 3) - 1;
    y = Math.max(43, Math.min(168, y));
    if (--chamberIn <= 0) {
      const chamberRadius = 3 + Math.floor(Math.random() * 3);
      carveCaveCircle(x, y, chamberRadius);
      chamberIn = 26 + Math.floor(Math.random() * 34);
    }
    x += direction;
  }
  return routeY;
}

function generateCaveSystems() {
  const biomeWidth = W / 5;
  for (let biomeIndex = 0; biomeIndex < 5; biomeIndex++) {
    const left = Math.floor(biomeIndex * biomeWidth) + 5;
    const right = Math.floor((biomeIndex + 1) * biomeWidth) - 6;
    const mainYs = [58, 94, 137].map(base => base + Math.floor(Math.random() * 15) - 7);
    const routes = mainYs.map(base => carveCaveTunnel(left, right, Math.max(46, Math.min(160, base)), 1));

    // Replace perfectly vertical shafts with short, crooked diagonal passages.
    for (const pair of [[0, 1], [1, 2]]) {
      for (let link = 0; link < 7; link++) {
        const x0 = left + 12 + Math.floor(Math.random() * Math.max(1, right - left - 24));
        const y0 = routes[pair[0]][x0-left];
        const y1 = routes[pair[1]][x0-left];
        if (!Number.isFinite(y0) || !Number.isFinite(y1)) continue;
        const span = 7 + Math.floor(Math.random()*8);
        const sign = Math.random()<0.5 ? -1 : 1;
        for(let n=0;n<=span;n++){
          const t=n/span, x=Math.max(left+2,Math.min(right-2,Math.round(x0+(Math.random()*2-1)*n*0.45)));
          const y=Math.round(y0+(y1-y0)*t + Math.sin(t*Math.PI*2)*sign*2);
          carveCaveCircle(x,y,1);
        }
      }
    }

    // Side tunnels curve instead of forming straight vertical stripes.
    for (let branch = 0; branch < 16; branch++) {
      let x=left+8+Math.floor(Math.random()*Math.max(1,right-left-16));
      let y=52+Math.floor(Math.random()*108);
      const length=12+Math.floor(Math.random()*27);
      let dx=Math.random()<0.5?-1:1,dy=Math.random()<0.5?-1:1;
      for(let n=0;n<length;n++){
        carveCaveCircle(x,y,Math.random()<0.12?2:1);
        if(Math.random()<0.32)dx=Math.random()<0.5?-1:1;
        if(Math.random()<0.36)dy=Math.random()<0.5?-1:1;
        x=Math.max(left+2,Math.min(right-2,x+dx));
        y=Math.max(44,Math.min(170,y+dy));
      }
      if(branch%4===0)carveCaveCircle(x,y,4+Math.floor(Math.random()*3));
    }

    // Rare cave mouths connect an underground passage to the surface.
    if(Math.random()<0.72){
      let x=left+20+Math.floor(Math.random()*Math.max(1,right-left-40));
      let y=surfaceAt(x)-1;
      const targetY=52+Math.floor(Math.random()*32);
      let drift=0;
      while(y<targetY){
        carveCaveCircle(x,y,1);
        if(Math.random()<0.28)drift=Math.floor(Math.random()*3)-1;
        x=Math.max(left+3,Math.min(right-3,x+drift));
        y++;
      }
      carveCaveCircle(x,targetY,3+Math.floor(Math.random()*3));
    }
  }
}

generateCaveSystems();

// ======================================================
// ORE GENERATION
// ======================================================

function decorateUnderground() {
  // Deposit counts are intentionally much higher so mining feels rewarding
  // across the full 1,000-block world. Each deposit remains a small cluster.
  const veins = [
    { tile: 10, minY: 20, maxY: 40, count: 165 },  // coal
    { tile: 4, minY: 30, maxY: 50, count: 110 },   // copper
    { tile: 11, minY: 30, maxY: 100, count: 130 }, // iron
    { tile: 12, minY: 60, maxY: 90, count: 85 },   // gold
    { tile: 13, minY: 100, maxY: 120, count: 65 }, // diamond
    { tile: 14, minY: 120, maxY: 169, count: 75 }, // emerald
  ];

  for (const vein of veins) {
    for (let n = 0; n < vein.count; n++) {
      const targetSize = 7 + Math.floor(Math.random() * 5);
      const placedCells = [];
      const key = (x, y) => `${x},${y}`;
      const used = new Set();

      const canReplace = (x, y) =>
        x > 0 && x < W - 1 &&
        y >= vein.minY && y <= vein.maxY &&
        (world[y]?.[x] === 2 || world[y]?.[x] === 3 || world[y]?.[x] === 19);

      // Retry start positions: cave openings and existing deposits should not
      // silently erase most of the requested veins.
      let startX = -1, startY = -1;
      for (let pick = 0; pick < 45; pick++) {
        const x = 2 + Math.floor(Math.random() * (W - 4));
        const y = vein.minY + Math.floor(Math.random() * (vein.maxY - vein.minY + 1));
        if (canReplace(x, y)) { startX = x; startY = y; break; }
      }
      if (startX < 0) continue;

      world[startY][startX] = vein.tile;
      placedCells.push([startX, startY]);
      used.add(key(startX, startY));
      let attempts = 0;
      while (placedCells.length < targetSize && attempts++ < 240) {
        const [baseX, baseY] = placedCells[Math.floor(Math.random() * placedCells.length)];
        const dirs = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]];
        const [dx, dy] = dirs[Math.floor(Math.random() * dirs.length)];
        const x = baseX + dx, y = baseY + dy, cellKey = key(x, y);
        if (used.has(cellKey) || !canReplace(x, y)) continue;
        world[y][x] = vein.tile;
        used.add(cellKey);
        placedCells.push([x, y]);
      }
    }
  }

  // Amethyst spawns as isolated single-block deposits, never multi-block veins.
  let amethystPlaced = 0;
  let amethystAttempts = 0;
  while (amethystPlaced < 135 && amethystAttempts++ < 45000) {
    const x = 2 + Math.floor(Math.random() * (W - 4));
    const y = 120 + Math.floor(Math.random() * 54);
    if (![3, 19].includes(world[y]?.[x])) continue;
    let nearby = false;
    for (let dy=-2;dy<=2;dy++) for(let dx=-2;dx<=2;dx++) if(world[y+dy]?.[x+dx]===28) nearby=true;
    if (nearby) continue;
    world[y][x]=28;
    amethystPlaced++;
  }

// Vesperite is craft-only and is never generated naturally.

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
// WORLD-GENERATED WATER: fill every open tile on Y=31, then let
// water descend through open columns until solid terrain stops it.
// This runs once during world generation; it is not an infinite source.
function generateWaterLayer() {
  const waterCells = [];

  // Every air space across the complete Y=31 row becomes water.
  for (let x = 1; x < W - 1; x++) {
    if (world[31]?.[x] === 0) {
      world[31][x] = 17;
      waterCells.push([x, 31]);
    }
  }

  // Each source column falls straight down through air and stops at
  // the first solid block. No lateral simulation or ongoing sources.
  for (let x = 1; x < W - 1; x++) {
    if (world[31]?.[x] !== 17) continue;
    for (let y = 32; y < H - 1; y++) {
      if (world[y][x] !== 0) break;
      world[y][x] = 17;
      waterCells.push([x, y]);
    }
  }

  // Any solid terrain directly touching generated water becomes sand.
  // Check four cardinal neighbors, and convert each adjacent solid once.
  const sandToMake = new Set();
  for (const [wx, wy] of waterCells) {
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const sx = wx + dx, sy = wy + dy;
      if (sx <= 0 || sx >= W - 1 || sy < 0 || sy >= H - 1) continue;
      const tile = world[sy][sx];
      if (tile !== 0 && tile !== 17 && tile !== 16) sandToMake.add(flowKey(sx, sy));
    }
  }
  for (const key of sandToMake) {
    const [sx, sy] = key.split(',').map(Number);
    world[sy][sx] = 24;
  }
}
function flowKey(x, y) { return `${x},${y}`; }
generateWaterLayer();

// ======================================================
// PLAYERS, INVENTORY, AND STRUCTURES
// ======================================================

const players = Object.create(null);
const drops = [];
const structures = Object.create(null);

// Shared world clock: 15 minutes of day followed by 15 minutes of night.
const WORLD_PHASE_MS = 15 * 60 * 1000;
let worldPhase = "day";
let worldPhaseStartedAt = Date.now();
let worldPhaseEndsAt = worldPhaseStartedAt + WORLD_PHASE_MS;
let worldPhaseTimer = null;
function publishWorldTime() {
  io.emit("world:time", {
    phase: worldPhase,
    startedAt: worldPhaseStartedAt,
    endsAt: worldPhaseEndsAt
  });
}
function setWorldPhase(phase) {
  worldPhase = phase === "night" ? "night" : "day";
  worldPhaseStartedAt = Date.now();
  worldPhaseEndsAt = worldPhaseStartedAt + WORLD_PHASE_MS;
  if (worldPhaseTimer) clearTimeout(worldPhaseTimer);
  publishWorldTime();
  worldPhaseTimer = setTimeout(() => {
    setWorldPhase(worldPhase === "day" ? "night" : "day");
  }, WORLD_PHASE_MS);
  if (typeof worldPhaseTimer.unref === "function") worldPhaseTimer.unref();
}
setWorldPhase("day");

const clamp = (n, a, b) =>
  Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "dark_stone", "wood", "plank",
  "sticks", "gravewood", "gravewood_sticks", "fiber", "berries", "rope",
  "copper_ore", "copper_ingot",
  "iron_ore", "iron_ingot",
  "gold_ore", "gold_ingot",
  "coal", "diamond", "emerald",
  "obsidian", "crystal", "star_shard", "amethyst", "vesperite_ore", "vesperite_ingot", "greystone", "glass", "antitoxin_coating", "fire_res_wood", "nox_ground", "nox_stone", "nox_poison_water", "nox_spore", "ruby_chest",
  "leather", "gel", "pork", "wool", "mutton", "beef", "horn", "snow", "ice", "sand", "torch",
  "wood_sword", "wood_pick", "wood_shovel", "mace", "thunder_hammer", "sky_gauntlet", "sky_potion", "shield",
  "graysoul_scythe", "horn_quarterstaff", "death_maul", "assassin_kusarigama",
  "wood_hoe", "wood_axe",
  "stone_pick", "copper_pick", "iron_pick", "gold_pick", "diamond_pick", "emerald_pick",
  "stone_shovel", "copper_shovel", "iron_shovel", "gold_shovel", "diamond_shovel", "emerald_shovel",
  "stone_axe", "copper_axe", "iron_axe", "gold_axe", "diamond_axe", "emerald_axe",
  "stone_hoe", "copper_hoe", "iron_hoe", "gold_hoe", "diamond_hoe", "emerald_hoe",
  "copper_sword", "iron_sword", "gold_sword", "diamond_sword", "emerald_sword",
  "grappling_hook", "glider", "bucket", "water_bucket",
  "wood_helmet", "wood_chest", "wood_legs",
  "wood_boots",
  "vesperite_pick", "vesperite_shovel", "vesperite_axe", "vesperite_hoe", "vesperite_sword",
  "vesperite_helmet", "vesperite_chest", "vesperite_legs", "vesperite_boots",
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

function resolveGiveItem(raw) {
  let key = String(raw || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  key = key.replace(/vestpirtie|vespirtie|vespertite/g, "vesperite").replace(/[\s-]+/g, "_");
  const aliases = {
    vesperite_pickaxe: "vesperite_pick",
    vesperite_chestplate: "vesperite_chest",
    vesperite_leggings: "vesperite_legs",
    vesperite_helmet: "vesperite_helmet",
    vesperite_boots: "vesperite_boots",
    vesperite_mace: "mace", vesperite_ore: "vesperite_ore",
    vesperite_ingot: "vesperite_ingot", vesperite_sword: "vesperite_sword"
  };
  return aliases[key] || key;
}

function cleanStack(value) {
  if (!value || typeof value !== "object") return null;
  // Migrate saved Hollow Cores into the replacement Amethyst item.
  if (value.item === "hollow_core") value = { ...value, item: "amethyst" };
  if (!ITEM_IDS.has(value.item)) return null;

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
// SKY CRYSTALS
// ======================================================

const skyCrystals = [];
let nextSkyCrystalId = 1;

function animateSkyCrystal(crystal) {
  if (!skyCrystals.includes(crystal)) return;
  const nextY = crystal.y + 7;
  const tx = Math.floor(crystal.x / TILE);
  const footTileY = Math.floor((nextY + 12) / TILE);
  const tile = world[footTileY]?.[tx];
  const blocked = footTileY >= H || (tile !== undefined && tile !== 0 && tile !== 16 && tile !== 17);
  if (blocked) {
    crystal.y = footTileY * TILE - 13;
    crystal.landed = true;
    io.emit("skyCrystalUpdate", crystal);
    return;
  }
  crystal.y = nextY;
  io.emit("skyCrystalUpdate", crystal);
  setTimeout(() => animateSkyCrystal(crystal), 50);
}

function spawnSkyCrystal() {
  const x = 5 + Math.floor(Math.random() * (W - 10));
  const crystal = { id: nextSkyCrystalId++, x: x * TILE + 16, y: 2 * TILE, landed: false };
  skyCrystals.push(crystal);
  io.emit("skyCrystalSpawn", crystal);
  setTimeout(() => animateSkyCrystal(crystal), 50);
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
    skyCrystals.length < 4 &&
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
    type: biomeAt(x) === "cold" ? "pine" : biomeAt(x) === "warm" ? "palm" : biomeAt(x) === "jungle" ? "jungle" : biomeAt(x) === "savanna" ? "dead" : "oak"
  };
}

function createBerryBush(x, y) {
  return {
    id: nextBushId++,
    x,
    y,
    biome: biomeAt(x),
    type: biomeAt(x) === "cold" ? "frost" : biomeAt(x) === "warm" ? "desert" : biomeAt(x) === "jungle" ? "jungle" : biomeAt(x) === "savanna" ? "dead" : "berry",
    berries: true,
    regrowAt: 0
  };
}

function safeSurfaceY(x) {
  for (let y = 2; y < H - 2; y++) {
    if (![1, 23, 24, 26, 27].includes(world[y]?.[x])) continue;
    // A plant needs exposed ground, not a submerged tile or an overhanging water/ice cell.
    if (world[y - 1]?.[x] !== 0) return -1;
    if ([16, 17, 25].includes(world[y - 2]?.[x])) return -1;
    return y;
  }
  return -1;
}

function generateTrees() {
  for (let x = 5; x < W - 5; x++) {
    const density = biomeAt(x) === "jungle" ? 0.22 : biomeAt(x) === "savanna" ? 0.035 : 0.075;
    if (Math.random() > density) continue;
    const surfaceY = safeSurfaceY(x);
    if (surfaceY < 1) continue;
    const wetNearby = [-1, 0, 1].some(dx => [16, 17, 25].includes(world[surfaceY - 1]?.[x + dx]));
    if (wetNearby || trees.some(t => Math.abs(t.x - x) < 5)) continue;
    const biome = biomeAt(x);
    const height = biome === "jungle" ? 8 + Math.floor(Math.random() * 5) : biome === "savanna" ? 5 + Math.floor(Math.random() * 3) : 4 + Math.floor(Math.random() * 3);
    trees.push(createTree(x, surfaceY, height));
  }
}

function generateBerryBushes() {
  for (let x = 3; x < W - 3; x++) {
    const density = biomeAt(x) === "jungle" ? 0.19 : biomeAt(x) === "savanna" ? 0.025 : 0.055;
    if (Math.random() > density) continue;
    const surfaceY = safeSurfaceY(x);
    if (surfaceY < 1) continue;
    const wetNearby = [-1, 0, 1].some(dx => [16, 17, 25].includes(world[surfaceY - 1]?.[x + dx]));
    const tooCloseToTree = trees.some(t => Math.abs(t.x - x) < 3);
    const tooCloseToBush = berryBushes.some(b => Math.abs(b.x - x) < 4);
    if (!wetNearby && !tooCloseToTree && !tooCloseToBush) berryBushes.push(createBerryBush(x, surfaceY));
  }
}

generateTrees();

// Noxumbria trees grow on its blue ground and yield heat-resistant wood.
for (let x = 5; x < W - 5; x += 12 + Math.floor(Math.random() * 15)) {
  if (Math.random() > 0.72) continue;
  const noxY = noxSurfaceAt(x);
  if (world[noxY]?.[x] !== 36) continue;
  const tree = createTree(x, noxY, 3);
  tree.type = Math.random() < 0.5 ? "nox_red" : "nox_blue";
  tree.woodItem = "gravewood";
  trees.push(tree);
}
generateBerryBushes();

// ------------------------------------------------------
// LOW-COUNT PASSIVE ANIMALS AND LIGHTWEIGHT SERVER AI
// ------------------------------------------------------
const animals = [];
let nextAnimalId = 1;
let waterPhysicsStarted = false;
const ANIMAL_TYPES = ["cow", "sheep", "pig"];
function findSurfaceY(x) {
  for (let y = 1; y < H - 1; y++) {
    if ([1, 23, 24, 26, 27].includes(world[y]?.[x])) return y;
  }
  return surfaceAt(x);
}
function spawnAnimals() {
  // Six animals per biome, 18 total, with extra spacing to reduce crowding.
  for (let biomeIndex = 0; biomeIndex < 5; biomeIndex++) {
    const left = biomeIndex * (W / 5) + 8;
    const right = (biomeIndex + 1) * (W / 5) - 8;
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
    if (now >= a.thinkAt && now >= (a.stunnedUntil || 0)) {
      a.direction = Math.random() < 0.48 ? 0 : (Math.random() < 0.5 ? -1 : 1);
      a.thinkAt = now + 1800 + Math.random() * 4200;
    }
    if (now < (a.stunnedUntil || 0)) { a.direction = 0; }
    if (a.direction && now >= (a.stunnedUntil || 0)) {
      const speed = a.type === "pig" ? 34 : a.type === "sheep" ? 27 : 23;
      const nextX = a.x + a.direction * speed * 0.1;
      const tx = clamp(Math.floor((nextX + 12) / TILE), 1, W - 2);
      const sy = findSurfaceY(tx);
      const safe = world[sy - 1]?.[tx] === 0 && ![16,17,25].includes(world[sy]?.[tx]);
      if (safe) a.x = clamp(nextX, 1, W * TILE - 25);
      else a.direction *= -1;
    }
    const groundY = animalGroundY(a);
    if (!Number.isFinite(a.vy)) a.vy = 0;
    if (a.y < groundY || a.vy < 0) {
      a.vy = Math.min(620, a.vy + 95);
      a.y += a.vy * 0.1;
      if (a.y >= groundY) { a.y = groundY; a.vy = 0; }
    } else {
      a.y = groundY;
      a.vy = 0;
    }
  }
  io.emit("animalUpdate", animals);
}, 100);

function scheduleTreeRegrowth(x, y, height, treeType = null, woodItem = null) {
  setTimeout(() => {
    if (
      ![1, 23, 24, 26, 27, 36].includes(world[y]?.[x]) ||
      trees.some(t => Math.abs(t.x - x) < 4)
    ) {
      return;
    }

    const tree = createTree(x, y, height);
    if (treeType) tree.type = treeType;
    if (woodItem) tree.woodItem = woodItem;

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
  if (item === "ruby_chest") {
    if (String(player?.username || "").toLowerCase() !== "ant_king" || player.rubyChestGranted === true) return;
    player.rubyChestGranted = true;
  }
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
    hotbar: cleanSlots(player.hotbar, 9),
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
    saved.hotbar = cleanSlots(saved.hotbar, 9);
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
      "emerald", "vesperite"
    ]);

    const gearValue = slot => {
      const v = savedGear[slot];
      if (slot === "crown") return admin && v === "admin_crown" ? "admin_crown" : null;
      if (slot === "shield") return v === "shield" ? "shield" : null;
      if (slot === "chest" && v === "ruby_chest") return key === "ant_king" ? "ruby_chest" : null;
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
      spawnX: x,
      spawnY: y,
      vx: 0,
      vy: 0,
      facing: 1,
      look,
      hp: 100,
      hotbar: cleanSlots(saved.hotbar, 9).map(stack => key !== "ant_king" && stack?.item === "ruby_chest" ? null : stack),
      inventorySlots: cleanSlots(saved.inventorySlots, 27).map(stack => key !== "ant_king" && stack?.item === "ruby_chest" ? null : stack),
      isAdmin: admin,
      rubyChestGranted: saved.rubyChestGranted === true,
      flying: false,
      noclip: false,
      noxumbriaDiscovered: saved.noxumbriaDiscovered === true,
      noxCoated: saved.noxCoated === true,
      crownEquipped: admin && (savedGear.crown === "admin_crown" || saved.crownEquipped === true),
      gear: {
        helmet: gearValue("helmet"),
        chest: gearValue("chest"),
        legs: gearValue("legs"),
        boots: gearValue("boots"),
        shield: gearValue("shield"),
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
    if (key === "ant_king" && saved.rubyChestGranted !== true) {
      const alreadyHasRuby = player.gear.chest === "ruby_chest" ||
        [...player.inventorySlots, ...player.hotbar].some(stack => stack?.item === "ruby_chest");
      if (!alreadyHasRuby) addItemToInventory(player, "ruby_chest", 1);
      saved.rubyChestGranted = true;
      player.rubyChestGranted = true;
      saved.inventorySlots = player.inventorySlots;
      saved.hotbar = player.hotbar;
    }
    saved.inventorySlots = player.inventorySlots;
    saved.hotbar = player.hotbar;
    saved.gear = { ...(saved.gear || {}), ...player.gear };
    saved.crownEquipped = player.crownEquipped;
    saved.noxumbriaDiscovered = player.noxumbriaDiscovered === true;
    if (admin || key === "ant_king") saveAccounts();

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
      crownEquipped: player.crownEquipped,
      worldTime: { phase: worldPhase, startedAt: worldPhaseStartedAt, endsAt: worldPhaseEndsAt }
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
      tell("Admin commands: /give <item> [amount], /give list, /give all, /craft or /craftall, /fly, /noclip, /ores, /day, /night, /tp <player|x y>, /tphere <player>, /tpspawn, /kick <username>, /ban <username>, /unban <username>");
      return;
    }

    if (command === "day" || command === "night") {
      setWorldPhase(command);
      tell("World time set to " + command + ". The next cycle change is in 15 minutes.");
      return;
    }

    if (command === "noclip") {
      me.noclip = !me.noclip;
      socket.emit("admin:status", { flying: !!me.flying, noclip: me.noclip });
      socket.emit("admin:state", { isAdmin: true, flying: !!me.flying, noclip: me.noclip });
      tell("No-clip " + (me.noclip ? "enabled. You can pass through blocks." : "disabled."));
      io.emit("playerMove", me);
      return;
    }

    if (command === "ores") {
      me.showOreMap = !me.showOreMap;
      socket.emit("admin:oreMap", { enabled: me.showOreMap });
      tell("Ore map visibility " + (me.showOreMap ? "enabled for you only." : "disabled."));
      return;
    }

    if (command === "tp" || command === "teleport") {
      if (args.length === 1) {
        const wanted = String(args[0]).toLowerCase();
        const target = Object.values(players).find(p => p && String(p.username || p.name || "").toLowerCase() === wanted);
        if (!target) { tell("Player not found: " + args[0]); return; }
        me.x = clamp(target.x, 0, W * TILE - 24);
        me.y = clamp(target.y, 0, H * TILE - 30);
      } else if (args.length >= 2 && Number.isFinite(Number(args[0])) && Number.isFinite(Number(args[1]))) {
        // Coordinates are world tile coordinates, not pixels.
        me.x = clamp(Math.floor(Number(args[0])) * TILE, 0, W * TILE - 24);
        me.y = clamp(Math.floor(Number(args[1])) * TILE, 0, H * TILE - 30);
      } else {
        tell("Usage: /tp <player> OR /tp <tileX> <tileY>"); return;
      }
      me.vx = 0; me.vy = 0;
      socket.emit("admin:teleport", { x: me.x, y: me.y });
      io.emit("playerMove", me);
      tell("Teleported.");
      return;
    }

    if (command === "tphere") {
      const wanted = String(args[0] || "").toLowerCase();
      const entry = Object.entries(players).find(([, p]) => p && String(p.username || p.name || "").toLowerCase() === wanted);
      if (!entry) { tell("Player not found: " + (args[0] || "")); return; }
      const [targetId, target] = entry;
      target.x = clamp(me.x + 40, 0, W * TILE - 24);
      target.y = clamp(me.y, 0, H * TILE - 30);
      target.vx = 0; target.vy = 0;
      io.to(targetId).emit("admin:teleport", { x: target.x, y: target.y });
      io.emit("playerMove", target);
      tell("Teleported " + target.username + " to you.");
      return;
    }

    if (command === "tpspawn") {
      const spawnX = Number.isFinite(Number(me.spawnX)) ? Number(me.spawnX) : 5 * TILE;
      const spawnY = Number.isFinite(Number(me.spawnY)) ? Number(me.spawnY) : 20 * TILE;
      me.x = clamp(spawnX, 0, W * TILE - 24);
      me.y = clamp(spawnY, 0, H * TILE - 30);
      me.vx = 0; me.vy = 0;
      socket.emit("admin:teleport", { x: me.x, y: me.y });
      io.emit("playerMove", me);
      tell("Teleported to spawn.");
      return;
    }

    if (command === "give") {
      // /give list displays every registered item/material that /give accepts.
      if (String(args[0] || "").toLowerCase() === "list") {
        const ids = [...ITEM_IDS].sort();
        const lines = [];
        let line = "Give items (" + ids.length + "): ";
        for (const id of ids) {
          const piece = (line.endsWith(": ") ? "" : ", ") + id;
          if ((line + piece).length > 230) {
            lines.push(line);
            line = id;
          } else {
            line += piece;
          }
        }
        if (line) lines.push(line);
        for (const part of lines) tell(part);
        return;
      }

      // /give all grants one of every registered item/material.
      if (String(args[0] || "").toLowerCase() === "all") {
        let granted = 0;
        for (const id of ITEM_IDS) {
          if (id === "ruby_chest" && String(me.username || "").toLowerCase() !== "ant_king") continue;
          addItemToInventory(me, id, 1);
          granted++;
        }
        savePlayerInventory(me, socket.accountKey);
        socket.emit("admin:inventory", { inventorySlots: me.inventorySlots, hotbar: me.hotbar });
        socket.emit("admin:result", { ok: true, message: "Granted one of each of " + granted + " available items/materials." });
        tell("Granted one of each of " + granted + " available items/materials. Extra items may have dropped if your inventory was full.");
        return;
      }

      // Accept either /give iron_ore 12 or /give iron ore 12.
      let amount = 1;
      if (args.length > 1 && /^\d+$/.test(String(args[args.length - 1]))) {
        amount = clamp(Math.floor(Number(args.pop()) || 1), 1, 64);
      }
      const rawItem = args.join(" ").trim();
      const item = resolveGiveItem(rawItem);
      if (!ITEM_IDS.has(item)) {
        tell("Unknown item: " + item);
        socket.emit("admin:result", { ok: false, message: "Unknown item: " + item });
        return;
      }
      if (item === "ruby_chest" && me.username.toLowerCase() !== "ant_king") {
        tell("Ruby Chestplate is bound to ant_king.");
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
        hotbar: cleanSlots(me.hotbar, 9),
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

    me.hotbar = cleanSlots(value, 9);
  });

  // Antitoxin is consumed once and permanently coats the player until death.
  socket.on("antitoxin:apply", payload => {
    const me = players[socket.id];
    const slot = Math.floor(Number(payload?.slot));
    if (!me || !Number.isInteger(slot) || slot < 0 || slot >= 9) return;
    const held = me.hotbar?.[slot];
    if (!held || held.item !== "antitoxin_coating" || me.noxCoated) {
      socket.emit("antitoxin:result", { ok: false, hotbar: me?.hotbar || [], coated: me?.noxCoated === true, message: me?.noxCoated ? "Your Antitoxin Coating is already active." : "You need an Antitoxin Coating in that hotbar slot." });
      return;
    }
    held.count--;
    if (held.count <= 0) me.hotbar[slot] = null;
    me.noxCoated = true;
    const account = accounts[socket.accountKey];
    if (account) {
      account.state = { ...(account.state || {}), hotbar: cleanSlots(me.hotbar, 9), noxCoated: true };
      saveAccounts();
    }
    socket.emit("antitoxin:result", { ok: true, hotbar: me.hotbar, coated: true, message: "Antitoxin Coating applied. You can safely breathe in Noxumbria." });
    io.emit("playerMove", me);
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

    const stunned = Date.now() < (me.stunnedUntil || 0);
    if (!stunned && Number.isFinite(px)) me.x = clamp(px, 0, W * TILE - 24);
    if (!stunned && Number.isFinite(py)) me.y = clamp(py, 0, H * TILE - 30);
    me.vx = stunned ? 0 : (Number.isFinite(vx) ? clamp(vx, -900, 900) : 0);
    me.vy = stunned ? 0 : (Number.isFinite(vy) ? clamp(vy, -900, 900) : 0);

    me.facing = p.facing < 0 ? -1 : 1;
    if (p.gear && typeof p.gear === "object") {
      const validTiers = "wood|iron|gold|diamond|emerald|vesperite";
      for (const slot of ["helmet", "chest", "legs", "boots"]) {
        const item = p.gear[slot];
        me.gear[slot] = typeof item === "string" && new RegExp(`^(?:${validTiers})_${slot}$`).test(item) ? item : null;
      }
      me.gear.shield = p.gear.shield === "shield" ? "shield" : null;
      if (me.isAdmin) me.gear.crown = p.gear.crown === "admin_crown" ? "admin_crown" : null;
    }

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
      emerald_pick: 6,
      vesperite_pick: 7,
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
      19: 4,
      28: 6,
      32: 6,
      33: 6,
      35: 7
    })[tile] || 0;

    if (tile === 19 && tier < 4) return;
    if ((tile === 18 || tile === 33) && tier < 6) return;
    if (tile === 35 && tool !== "vesperite_pick") return;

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
      28: "amethyst",
      32: "crystal",
      33: "vesperite_ore",
      23: "snow",
      24: "sand",
      25: "ice",
      34: "torch",
      35: "greystone",
      36: "nox_ground",
      37: "nox_stone",
      38: "nox_poison_water",
      39: "nox_spore"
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
      !["emerald_pick", "vesperite_pick"].includes(me.hotbar?.[slot]?.item)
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
      tree.woodItem || "wood",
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
      tree.height,
      tree.type,
      tree.woodItem || null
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
  // WATER BUCKET: scoop one water tile or pour it back out.
  // ----------------------------------------------------
  socket.on("bucket:use", payload => {
    const me = players[socket.id];
    if (!me || !payload) return;
    const x = Math.floor(Number(payload.x)), y = Math.floor(Number(payload.y));
    if (!validTile(x, y) || !closeEnough(me, x, y, 170)) return;
    const slot = Math.floor(Number(payload.slot));
    if (slot < 0 || slot >= 8) return;
    const held = me.hotbar?.[slot];
    if (!held || !["bucket", "water_bucket"].includes(held.item)) return;
    if (held.item === "bucket" && world[y][x] === 17) {
      world[y][x] = 0;
      held.item = "water_bucket";
      io.emit("tileUpdate", { x, y, tile: 0 });
    } else if (held.item === "water_bucket" && world[y][x] === 0) {
      world[y][x] = 17;
      held.item = "bucket";
      io.emit("tileUpdate", { x, y, tile: 17 });
    } else return;
    savePlayerInventory(me, socket.accountKey);
    socket.emit("bucketResult", { hotbar: me.hotbar, inventorySlots: me.inventorySlots, message: held.item === "bucket" ? "Water placed." : "Water collected." });
  });

  // A finite pool only moves downward into open cells. No source regeneration.
  if (!waterPhysicsStarted) {
    waterPhysicsStarted = true;
    setInterval(() => {
    const moved = [];
    for (let y = H - 2; y >= 31; y--) {
      for (let x = 1; x < W - 1; x++) {
        if (world[y][x] !== 17 || world[y + 1][x] !== 0) continue;
        world[y][x] = 0;
        world[y + 1][x] = 17;
        moved.push({ x, y, tile: 0 }, { x, y: y + 1, tile: 17 });
      }
    }
    for (const update of moved) io.emit("tileUpdate", update);
    }, 350);
  }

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
      ![0, 16, 17].includes(world[y][x]) ||
      ![1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 32, 34, 35, 36, 37, 38, 39].includes(tile) ||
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
    if (drop.item === "ruby_chest" && String(me.username || "").toLowerCase() !== "ant_king") return;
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
        "lantern"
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

  // Each equipped armor piece contributes damage resistance. Higher tiers
  // protect more, and the total armor contribution is capped at 60%.
  function playerDamageReduction(target) {
    const tierReduction = { wood: 0.05, iron: 0.09, gold: 0.11, diamond: 0.14, emerald: 0.16, vesperite: 0.22, ruby: 0.20 };
    let armorReduction = 0;
    for (const slot of ["helmet", "chest", "legs", "boots"]) {
      const item = target.gear?.[slot];
      if (typeof item !== "string") continue;
      const tier = item.split("_")[0];
      armorReduction += tierReduction[tier] || 0;
    }
    armorReduction = Math.min(0.64, armorReduction);
    const shieldMultiplier = target.gear?.shield === "shield" ? 0.72 : 1;
    return 1 - (1 - armorReduction) * shieldMultiplier;
  }

  function damagePlayer(target, rawDamage) {
    if (!target || target.crownEquipped === true) return 0;
    const reduction = playerDamageReduction(target);
    const dealt = Math.max(1, Math.ceil(rawDamage * (1 - reduction)));
    target.hp = Math.max(0, (Number.isFinite(target.hp) ? target.hp : 100) - dealt);
    io.emit("playerHealth", { id: target.id, hp: target.hp });
    if (target.hp <= 0) {
      const victimSocket = io.sockets.sockets.get(target.id);
      const victimKey = victimSocket?.accountKey;
      const victimState = victimKey && accounts[victimKey] ? (accounts[victimKey].state || {}) : {};
      const protectedRuby = target.username?.toLowerCase() === "ant_king";
      const loot = [];
      for (const stack of [
        ...(target.inventorySlots || []), ...(target.hotbar || []),
        ...(victimState.craftSlots || []), ...(victimState.tableCraftSlots || []),
        victimState.heldStack
      ]) {
        if (stack?.item && Number(stack.count) > 0) loot.push({ item: stack.item, count: stack.count });
      }
      for (const [slot, item] of Object.entries(target.gear || {})) {
        if (item && slot !== "crown") {
          if (item === "ruby_chest" && protectedRuby) loot.push({ item, count: 1 });
          else loot.push({ item, count: 1 });
        }
      }
      target.inventorySlots = Array(27).fill(null);
      target.hotbar = Array(9).fill(null);
      target.gear = { helmet:null, chest:null, legs:null, boots:null, shield:null, crown:target.gear?.crown || null };
      target.crownEquipped = target.gear.crown === "admin_crown";
      target.noxCoated = false;
      for (const stack of loot) {
        if (stack.item === "ruby_chest" && !protectedRuby) continue;
        const d = makeDrop(target.x + 12, target.y + 15, stack.item, stack.count, target.id);
        if (d) d.pickupAfter = Date.now() + 1800;
      }
      target.hp = 100;
      target.x = clamp(Number.isFinite(target.spawnX) ? target.spawnX : 8 * TILE, 0, W * TILE - 24);
      target.y = clamp(Number.isFinite(target.spawnY) ? target.spawnY : 350, 0, H * TILE - 30);
      target.vx = 0;
      target.vy = 0;
      if (victimSocket) {
        victimSocket.emit("player:death", {
          x: target.x, y: target.y,
          inventorySlots: target.inventorySlots,
          hotbar: target.hotbar,
          gear: target.gear,
          craftSlots: Array(4).fill(null),
          tableCraftSlots: Array(9).fill(null),
          heldStack: null
        });
        victimSocket.emit("server:notice", "You died. Your items dropped where you were defeated.");
      }
      if (victimKey && accounts[victimKey]) {
        accounts[victimKey].state = {
          ...(accounts[victimKey].state || {}),
          inventorySlots: target.inventorySlots,
          hotbar: target.hotbar,
          gear: target.gear,
          craftSlots: Array(4).fill(null),
          tableCraftSlots: Array(9).fill(null),
          heldStack: null,
          x: target.x,
          y: target.y,
          crownEquipped: target.crownEquipped,
          noxCoated: false
        };
        saveAccounts();
      }
      io.emit("playerHealth", { id: target.id, hp: 100 });
      io.emit("playerMove", target);
    }
    return dealt;
  }

  // Noxumbria entry is permanently recorded per account. Its atmosphere is
  // hazardous without an applied Antitoxin Coating; red poison water still damages everyone.
  socket.on("noxumbria:hazard", () => {
    const me = players[socket.id];
    if (!me || me.y < 209 * TILE) return;
    if (!me.noxumbriaDiscovered) {
      me.noxumbriaDiscovered = true;
      const account = accounts[socket.accountKey];
      if (account) {
        account.state = { ...(account.state || {}), noxumbriaDiscovered: true };
        saveAccounts();
      }
      socket.emit("noxumbria:discovered", { discovered: true });
    }
    if (!me.noxCoated) {
      if (Date.now() - (me.lastNoxBurnAt || 0) >= 900) {
        me.lastNoxBurnAt = Date.now();
        damagePlayer(me, 1000);
      }
      return;
    }
    const tx = Math.floor((me.x + 12) / TILE);
    const ty = Math.floor((me.y + 15) / TILE);
    if ([38].includes(world[ty]?.[tx]) && Date.now() - (me.lastNoxPoisonAt || 0) >= 900) {
      me.lastNoxPoisonAt = Date.now();
      damagePlayer(me, 8);
    }
  });

  socket.on("attack", p => {
    const me = players[socket.id];
    if (!me || !p) return;
    const now = Date.now();
    const slot = Number(p.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= 9) return;
    const selectedItem = me.hotbar?.[slot]?.item;
    const swords = ["wood_sword","copper_sword","iron_sword","gold_sword","diamond_sword","emerald_sword","vesperite_sword"];
    const weapons = [...swords,"mace","thunder_hammer","sky_gauntlet","graysoul_scythe","horn_quarterstaff","death_maul","assassin_kusarigama"];
    if (!weapons.includes(selectedItem)) return;
    const cooldowns = {horn_quarterstaff:3000,death_maul:30000,graysoul_scythe:850,assassin_kusarigama:420,mace:2000,thunder_hammer:10000};
    const cooldown = cooldowns[selectedItem] || 420;
    me.weaponCooldowns ||= {};
    if (now - (me.weaponCooldowns[selectedItem] || 0) < cooldown) return;
    me.weaponCooldowns[selectedItem] = now;
    me.lastAttackAt = now;
    const facing = Number(p.facing) < 0 ? -1 : 1;
    const ox = me.x + 12, oy = me.y + 15;
    const damageMap = {wood_sword:8,copper_sword:12,iron_sword:16,gold_sword:19,diamond_sword:22,emerald_sword:26,vesperite_sword:34,mace:12,thunder_hammer:22,sky_gauntlet:18,graysoul_scythe:16,horn_quarterstaff:7,death_maul:20,assassin_kusarigama:16};
    let damage = damageMap[selectedItem] || 8;
    if (selectedItem === "mace") {
      const fallSpeed = Math.max(0, Number(me.vy) || 0);
      damage = Math.min(65, damage + Math.floor(fallSpeed / 22));
    }
    const radius = selectedItem === "thunder_hammer" ? 150 : selectedItem === "graysoul_scythe" ? 145 : 128;
    let hit = false;
    for (const target of Object.values(players)) {
      if (!target || target.id === socket.id) continue;
      const targetDx = target.x + 12 - ox, targetDy = target.y + 15 - oy;
      const inRange = selectedItem === "thunder_hammer" ? Math.abs(targetDx) <= 210 && Math.abs(targetDy) <= 62 : Math.hypot(targetDx, targetDy) <= radius;
      if (!inRange) continue;
      damagePlayer(target, damage);
      if (selectedItem === "thunder_hammer") {
        const dx = target.x - me.x; target.vx = (dx < 0 ? -1 : 1) * 330; target.vy = -180;
        target.stunnedUntil = now + 1800;
        io.emit("playerStun", {id:target.id, until:target.stunnedUntil});
      }
      if (selectedItem === "graysoul_scythe") {
        target.vy = -560; target.vx += facing * 95; target.onGround = false;
        io.emit("playerMove", target);
      }
      hit = true;
    }
    for (const animal of [...animals]) {
      if (!animal) continue;
      const animalDx = animal.x + 12 - ox, animalDy = animal.y + 12 - oy;
      const animalInRange = selectedItem === "thunder_hammer" ? Math.abs(animalDx) <= 210 && Math.abs(animalDy) <= 62 : Math.hypot(animalDx, animalDy) <= radius;
      if (!animalInRange) continue;
      animal.hp -= damage;
      if (selectedItem === "thunder_hammer") { animal.stunnedUntil = now + 1800; animal.direction = 0; }
      if (selectedItem === "graysoul_scythe") { animal.vy = -560; animal.stunnedUntil = now + 700; animal.direction = facing; }
      hit = true;
      if (animal.hp <= 0) {
        const products = animal.type === "pig" ? [["pork",2 + Math.floor(Math.random()*2)]] : animal.type === "sheep" ? [["wool",1 + Math.floor(Math.random()*2)],["mutton",1 + Math.floor(Math.random()*2)]] : [["leather",1 + Math.floor(Math.random()*2)],["horn",1],["beef",2 + Math.floor(Math.random()*2)]];
        for (const [item, amount] of products) makeDrop(animal.x + 12, animal.y + 12, item, amount, socket.id);
        animals.splice(animals.indexOf(animal),1); io.emit("animalRemove",animal.id);
      }
    }
    if (selectedItem === "graysoul_scythe" && hit) {
      me.hp = Math.min(100, (Number(me.hp) || 100) + 8);
      socket.emit("playerHealth", {id:socket.id,hp:me.hp});
    }
    if (selectedItem === "mace" && hit) {
      me.vy = -390; me.vx += facing * 115; me.onGround = false;
      socket.emit("combat:rebound", {vx:me.vx,vy:me.vy});
    }
    socket.emit("attackResult", {hit, weapon:selectedItem, damage, shockwave:selectedItem === "thunder_hammer", healed:selectedItem === "graysoul_scythe" && hit ? 8 : 0});
  });

  socket.on("kusarigama:throw", payload => {
    const me = players[socket.id];
    if (!me || !payload) return;
    const slot = Number(payload.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= 9 || me.hotbar?.[slot]?.item !== "assassin_kusarigama") return;
    const now = Date.now();
    if (now - (me.lastKusarigamaThrowAt || 0) < 6500) return;
    me.lastKusarigamaThrowAt = now;
    const facing = Number(payload.facing) < 0 ? -1 : 1;
    const ox = me.x + 12, oy = me.y + 15, maxRange = 7 * TILE;
    let targetPlayer = null, targetAnimal = null, best = Infinity;
    for (const target of Object.values(players)) {
      if (!target || target.id === socket.id) continue;
      const dx = target.x + 12 - ox, dy = target.y + 15 - oy;
      const along = dx * facing;
      if (along < 0 || along > maxRange || Math.abs(dy) > 34 || Math.abs(dy) + along * 0.12 > 45) continue;
      if (along < best) { best = along; targetPlayer = target; targetAnimal = null; }
    }
    for (const animal of animals) {
      const dx = animal.x + 12 - ox, dy = animal.y + 12 - oy;
      const along = dx * facing;
      if (along < 0 || along > maxRange || Math.abs(dy) > 34 || along >= best) continue;
      best = along; targetAnimal = animal; targetPlayer = null;
    }
    if (targetPlayer) {
      targetPlayer.stunnedUntil = now + 4000;
      targetPlayer.vx = 0; targetPlayer.vy = 0;
      io.emit("playerStun", {id:targetPlayer.id, until:targetPlayer.stunnedUntil});
      io.emit("playerMove", targetPlayer);
      socket.emit("kusarigama:result", {hit:true,target:"player"});
    } else if (targetAnimal) {
      targetAnimal.stunnedUntil = now + 4000;
      targetAnimal.direction = 0;
      io.emit("animalUpdate", animals);
      socket.emit("kusarigama:result", {hit:true,target:"animal"});
    } else socket.emit("kusarigama:result", {hit:false});
  });

  socket.on("combat:ability", payload => {
    const me = players[socket.id];
    if (!me || !payload) return;
    const slot = Number(payload.slot);
    if (!Number.isInteger(slot) || slot < 0 || slot >= 8) return;
    const held = me.hotbar?.[slot]?.item;
    const now = Date.now();
    if (held === "sky_potion") {
      me.invisibleUntil = Date.now() + 8000;
      io.emit("playerMove", me);
      socket.emit("combat:abilityResult", {kind:"invisible",until:me.invisibleUntil,hotbar:me.hotbar});
    } else if (held === "wind_totem") {
      me.vy = -760; me.vx += (me.facing || 1) * 90; me.onGround = false;
      io.emit("playerMove", me);
      socket.emit("combat:abilityResult", {kind:"wind",hotbar:me.hotbar,vx:me.vx,vy:me.vy});
    } else if (held === "sky_gauntlet") {
      if (now - (me.lastGauntletAt || 0) < 3000) return;
      me.lastGauntletAt = now;
      const facing = Number(payload.facing) < 0 ? -1 : 1;
      // Hold the burst velocity briefly so normal ground friction does not cancel the lunge.
      me.vx = facing * 900; me.vy = Math.min(Number(me.vy)||0, -55); me.onGround = false;
      const ox=me.x+12, oy=me.y+15;
      for (const target of Object.values(players)) {
        if (!target || target.id===socket.id) continue;
        const dx=target.x+12-ox, dy=target.y+15-oy;
        if (dx*facing>=-10 && dx*facing<=260 && Math.abs(dy)<55) {
          damagePlayer(target, 18);
        }
      }
      for (const animal of [...animals]) {
        const dx=animal.x+12-ox, dy=animal.y+12-oy;
        if (dx*facing>=-10 && dx*facing<=260 && Math.abs(dy)<55) {
          animal.hp-=18;
          if (animal.hp<=0) {
            const products=animal.type==="pig"?[["pork",2]]:animal.type==="sheep"?[["wool",1],["mutton",1]]:[["leather",1],["horn",1],["beef",2]];
            for (const [item,amount] of products) makeDrop(animal.x+12,animal.y+12,item,amount,socket.id);
            animals.splice(animals.indexOf(animal),1); io.emit("animalRemove",animal.id);
          }
        }
      }
      socket.emit("combat:abilityResult",{kind:"lunge",vx:me.vx,vy:me.vy,lungeMs:285,hotbar:me.hotbar});
    }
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
    if (!Number.isInteger(slot) || !["wood_sword","copper_sword","iron_sword","gold_sword","diamond_sword","emerald_sword","mace","thunder_hammer","sky_gauntlet"].includes(held)) return;
    const damage = ({wood_sword:8,copper_sword:12,iron_sword:16,gold_sword:19,diamond_sword:22,emerald_sword:26,mace:12,thunder_hammer:22,sky_gauntlet:18})[held];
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
        "shield",
        "crown"
      ]
    ) {
      const v = rawGear[slot];

      if (slot === "crown") {
        gear.crown = isAdminAccount(key) && v === "admin_crown" ? "admin_crown" : null;
      } else if (slot === "shield") {
        gear.shield = v === "shield" ? "shield" : null;
      } else {
        gear[slot] =
          (slot === "chest" && key === "ant_king" && v === "ruby_chest")
            ? "ruby_chest"
            : (typeof v === "string" &&
              /^(wood|iron|gold|diamond|emerald|vesperite)_(helmet|chest|legs|boots)$/.test(v) &&
              v.endsWith("_" + slot) ? v : null);
      }
    }

    const safeInventory = cleanSlots(state.inventorySlots, 27).map(stack => key !== "ant_king" && stack?.item === "ruby_chest" ? null : stack);
    const safeHotbar = cleanSlots(state.hotbar, 9).map(stack => key !== "ant_king" && stack?.item === "ruby_chest" ? null : stack);
    if (!isAdminAccount(key)) {
      for (const slots of [safeInventory, safeHotbar]) {
        for (let i = 0; i < slots.length; i++) {
          if (slots[i]?.item === "admin_crown") slots[i] = null;
        }
      }
      gear.crown = null;
    }

    if (me) me.gear = { ...(me.gear || {}), ...gear };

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
      noxumbriaDiscovered: me?.noxumbriaDiscovered === true || accounts[key].state?.noxumbriaDiscovered === true,
      noxCoated: me?.noxCoated === true || state.noxCoated === true,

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
        cleanSlots(me.hotbar, 9);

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
