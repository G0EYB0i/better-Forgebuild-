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
    state: account.state || null
  });
});
