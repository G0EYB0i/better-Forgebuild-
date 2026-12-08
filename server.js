const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Pool } = require("pg");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 25000, pingTimeout: 20000 });
app.use(express.json({ limit: "100kb" }));
app.use(express.static(path.join(__dirname, "public")));

const W = 180, H = 90, TILE = 32;
const TREE_REGROW_TIME = 60000;
const BERRY_REGROW_TIME = 45000;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing. Add your Supabase Session Pooler connection string in Render Environment Variables.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

const sessions = new Map();
const lastSaveAt = new Map();

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS accounts (
      username_key TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      player_state JSONB DEFAULT NULL
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token TEXT PRIMARY KEY,
      username_key TEXT NOT NULL REFERENCES accounts(username_key) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function createSession(token, key) {
  await pool.query(
    "INSERT INTO auth_sessions (token, username_key) VALUES ($1, $2)",
    [token, key]
  );
  sessions.set(token, key);
}

async function getSessionAccountKey(token) {
  const cached = sessions.get(token);
  if (cached) return cached;

  const result = await pool.query(
    "SELECT username_key FROM auth_sessions WHERE token = $1",
    [token]
  );
  if (!result.rows.length) return null;

  const key = result.rows[0].username_key;
  sessions.set(token, key);
  return key;
}

async function getAccount(key) {
  const result = await pool.query(
    "SELECT username_key, username, salt, password_hash, player_state FROM accounts WHERE username_key = $1",
    [key]
  );
  if (!result.rows.length) return null;

  const row = result.rows[0];
  return {
    key: row.username_key,
    username: row.username,
    salt: row.salt,
    passwordHash: row.password_hash,
    state: row.player_state || null
  };
}

async function saveAccountState(key, state) {
  await pool.query(
    "UPDATE accounts SET player_state = $2::jsonb WHERE username_key = $1",
    [key, JSON.stringify(state)]
  );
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

    const key = username.toLowerCase();
    const salt = crypto.randomBytes(16).toString("hex");
    const token = crypto.randomBytes(32).toString("hex");
    const displayName = cleanName(username);
    const hash = passwordHash(password, salt);

    const inserted = await pool.query(
      `INSERT INTO accounts (username_key, username, salt, password_hash, player_state)
       VALUES ($1, $2, $3, $4, NULL)
       ON CONFLICT (username_key) DO NOTHING
       RETURNING username`,
      [key, displayName, salt, hash]
    );

    if (!inserted.rowCount) {
      return res.status(409).json({ error: "That username is already taken." });
    }

    await createSession(token, key);
    return res.json({ token, username: displayName, state: null });
  } catch (error) {
    console.error("Registration error:", error);
    return res.status(500).json({ error: "Could not create your account. Please try again." });
  }
});

app.post("/api/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};

    if (typeof username !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Enter your username and password." });
    }

    const key = username.toLowerCase();
    const account = await getAccount(key);

    if (!account) {
      return res.status(401).json({ error: "Username or password is incorrect." });
    }

    const actual = Buffer.from(passwordHash(password, account.salt), "hex");
    const expected = Buffer.from(account.passwordHash, "hex");

    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      return res.status(401).json({ error: "Username or password is incorrect." });
    }

    const token = crypto.randomBytes(32).toString("hex");
    await createSession(token, key);

    return res.json({
      token,
      username: account.username,
      state: account.state || null
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({ error: "Could not log in. Please try again." });
  }
});

function generateWorld() {
  return Array.from({ length: H }, (_, y) =>
    Array.from({ length: W }, (_, x) => {
      const surface = 27 + Math.floor(
        Math.sin(x * 0.11) * 3 + Math.sin(x * 0.037) * 5
      );

      if (y < surface) return 0;
      if (y === surface) return 1;
      if (y < surface + 5) return Math.random() < 0.12 ? 3 : 2;
      if (y > H - 5) return 5;

      const r = Math.random();
      return r < 0.035 ? 4 : r < 0.10 ? 3 : 2;
    })
  );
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
const structures = Object.create(null);

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

const ITEM_IDS = new Set([
  "grass", "dirt", "stone", "wood", "plank", "sticks", "fiber", "berries",
  "rope", "copper_ore", "copper_ingot", "iron_ore", "iron_ingot",
  "crystal", "star_shard", "leather", "gel", "wood_sword", "wood_pick",
  "wood_shovel", "wood_hoe", "wood_axe", "stone_pick", "copper_sword",
  "grappling_hook", "glider", "wood_helmet", "copper_chest", "wood_legs",
  "swift_boots", "lantern", "campfire", "build_table", "workbench",
  "wall", "platform", "healing_potion", "storm_bow", "wind_totem",
  "void_blink"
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

    let key;
    try {
      key = await getSessionAccountKey(token);
    } catch (error) {
      console.error("Session lookup error:", error);
      socket.emit("auth:error", "Could not verify your login. Please reconnect.");
      return;
    }

    if (!key) {
      socket.emit("auth:error", "Please log in again.");
      return;
    }

    let account;
    try {
      account = await getAccount(key);
    } catch (error) {
      console.error("Account load error:", error);
      socket.emit("auth:error", "Could not load your account. Please reconnect.");
      return;
    }

    if (!account) {
      sessions.delete(token);
      socket.emit("auth:error", "Please log in again.");
      return;
    }

    const saved = account.state || {};
    const look = cleanLook(payload.look || saved.look || {});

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
      W,
      H,
      savedState: saved
    });

    socket.broadcast.emit("playerJoin", player);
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
    ) > 65) {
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
      !["campfire", "build_table", "workbench", "lantern", "wind_totem"].includes(p.kind)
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
    structures[key] = { kind: p.kind, x, y };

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
    if (!me) return;

    const key = socket.accountKey;

    if (key) {
      try {
        const account = await getAccount(key);
        const saved = account?.state || {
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

initializeDatabase()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`Forgebuild server listening on port ${PORT}`);
      console.log("Supabase account database connected.");
    });
  })
  .catch(error => {
    console.error("Could not connect to Supabase:", error);
    process.exit(1);
  });
