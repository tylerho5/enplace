import { describe, expect, it } from "vitest";
import { mkdtempSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialReason, heldReason } from "../../src/memory/guard.js";

const held = (rel: string, text: string) => credentialReason(rel, Buffer.from(text));

describe("personal file credential guard", () => {
  it.each([
    [".env", "FOO=bar\n"],
    [".env.local", "FOO=bar\n"],
    ["certs/server.pem", "x"],
    ["keys/id_ed25519", "x"],
    [".npmrc", "registry=x\n"],
    ["credentials.json", "{}"],
    ["client_secret_123.json", "{}"],
  ])("holds a file named like a credential: %s", (rel, text) => {
    expect(held(rel, text)).toMatch(/name marks a credential/);
  });

  it.each([
    [".docker/config.json", "{}"],
    [".kube/config", "apiVersion: v1\n"],
    [".config/gh/hosts.yml", "github.com:\n"],
    [".aws/config", "[default]\nregion = us-east-1\n"],
    [".gnupg/pubring.kbx", "x"],
    ["notes/.ssh/config", "Host x\n"],
  ])("holds every file in a credential folder, whatever it holds: %s", (rel, text) => {
    expect(held(rel, text)).toMatch(/a folder that holds credentials/);
  });

  it.each([".vault-token", ".dockercfg", "kubeconfig", "staging.kubeconfig", ".s3cfg", ".boto", ".credentials.json", "auth.json", "oauth_creds.json"])("holds a credential file by its name: %s", (rel) => {
    expect(held(rel, "x")).toMatch(/name marks a credential/);
  });

  it.each([
    ["a Docker registry login", '{\n  "auths": {\n    "https://index.docker.io/v1/": { "auth": "dXNlcjpodW50ZXIy" }\n  }\n}\n'],
    ["a Kubernetes client key", "users:\n- name: me\n  user:\n    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlF\n"],
    ["a base64 private key elsewhere", `key: ${Buffer.from("-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n").toString("base64")}\n`],
    ["an npm auth token", "//registry.npmjs.org/:_authToken=abcdefgh1234\n"],
  ])("holds a copied config with %s, under any name", (_what, text) => {
    expect(held("plans/pasted.md", text)).toMatch(/looks like it holds/);
  });

  const R40 = "Q7vX2mK9pL4wR8tY1nB6cZ3hF5jD0sG2aE7uI9oP";
  it.each([
    ["a SECRET_KEY line", `SECRET_KEY=${R40}\n`],
    ["a prefixed secret key name", `STRIPE_SECRET_KEY=${R40}\n`],
    ["a secret_key_base", `secret_key_base: ${"0123456789abcdef".repeat(8)}\n`],
    ["a vendor key name", `ANTHROPIC_KEY=${R40}\n`],
    ["a JSON key", `{"key": "${R40}"}\n`],
    ["a Basic Authorization header", "Authorization: Basic dXNlcjpwYXNzMTIz\n"],
    ["a token Authorization header", "Authorization: token abc123def456ghi789\n"],
    ["a short password with symbols", "password: Tr0ub4dor&3\n"],
    ["a DB password", "DB_PASS=hunter22x\n"],
    ["an Azure account key", `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${R40}==;\n`],
    ["a Slack webhook", "url: https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF2/abcdEFGHijkl1234mnop\n"],
    ["a Stripe restricted key", `rk_live_${R40}\n`],
    ["a Vault token", `hvs.${R40}\n`],
    ["a DigitalOcean token", `dop_v1_${"a1b2c3d4".repeat(8)}\n`],
    ["a Hugging Face token", `hf_${R40.slice(0, 34)}\n`],
    ["a SendGrid key", `SG.${R40.slice(0, 22)}.${R40}\n`],
    ["a Google OAuth client secret", `GOCSPX-${R40.slice(0, 28)}\n`],
    ["a Shopify token", `shpat_${"0123456789abcdef".repeat(2)}\n`],
    ["a Telegram bot token", `123456789:AA${R40.slice(0, 33)}\n`],
    ["a Discord bot token", `MTk4NjIyNDgzNDcxOTI1MjQ4.Cl2FMQ.${R40.slice(0, 27)}\n`],
    ["an Azure SAS URL", `https://x.blob.core.windows.net/c?sv=2020-08-04&sig=${R40}%3D\n`],
    ["a Mailgun key", `key-${"0123456789abcdef".repeat(2)}\n`],
    ["a PuTTY key in a note", "PuTTY-User-Key-File-3: ssh-ed25519\n"],
    ["a Google access token in prose", `use ya29.${R40} for the call\n`],
    ["a Linear key in prose", `the key is lin_api_${R40}\n`],
    ["a Notion token in prose", `token ntn_${R40}\n`],
    ["a curl -u login", "curl -u admin:hunter22 https://api.example.com\n"],
    ["a curl --user login", "curl --user=admin:S3cret!pw https://api.example.com\n"],
  ])("holds a line with %s", (_what, text) => {
    expect(held("config/app.toml", `[app]\n${text}`)).toMatch(/looks like it holds/);
  });

  it("holds a file that is not text, which the patterns cannot read", () => {
    expect(credentialReason("plans/diagram.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 1, 2, 0, 3]))).toMatch(/not a text file/);
    expect(credentialReason("plans/notes.md", Buffer.from("\ufeffplain notes\r\n", "utf16le"))).toBeNull();
  });

  it("holds a password after a no-break space, in UTF-8 and UTF-16", () => {
    const line = "Password:\u00a0Hunter2024!\n";
    expect(credentialReason("notes/a.md", Buffer.from(line, "utf8"))).toMatch(/credential assignment/);
    expect(credentialReason("notes/a.md", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(line, "utf16le")]))).toMatch(/credential assignment/);
  });

  it("holds a credential in a UTF-16 file", () => {
    const text = "\ufeffGITHUB_TOKEN=ghp_a1B2c3D4e5F6g7H8i9J0kLmN\r\n";
    expect(credentialReason("notes.ps1", Buffer.from(text, "utf16le"))).toMatch(/access token/);
  });

  it("checks the bytes on disk even when an edit keeps the size and mtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-"));
    const file = join(dir, "notes.md");
    const clean = "token: aaaaaaaaaaaaaaaaaaaaaaaaaa\n";
    writeFileSync(file, clean);
    const { atime, mtime } = statSync(file);
    expect(heldReason(file, "notes.md")).toBeNull();
    writeFileSync(file, "token: ghp_a1B2c3D4e5F6g7H8i9J0k\n".slice(0, clean.length));
    utimesSync(file, atime, mtime);
    expect(heldReason(file, "notes.md")).toMatch(/looks like it holds/);
  });

  it.each([
    ["a private key", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n"],
    ["an access token", "token is ghp_a1B2c3D4e5F6g7H8i9J0kLmN\n"],
    ["an AWS key id", "AKIAIOSFODNN7EXAMPLE1\n"],
    ["a credential assignment", "export OPENAI_API_KEY=abc123def456ghi789jkl\n"],
    ["a JSON web token", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["a password in a URL", "postgres://app:s3cretpass9@db.internal:5432/app\n"],
  ])("holds text with %s and reports its line, never its value", (_what, text) => {
    const reason = held("plans/notes.md", `# Plan\n\n${text}`);
    expect(reason).toMatch(/line 3/);
    expect(reason).not.toContain(text.trim().slice(-8));
  });

  it.each([
    ["plain prose", "# Roadmap\n\nShip the token refresh flow, then rotate the API key.\n"],
    ["placeholders", "Set GITHUB_TOKEN=${{ secrets.GITHUB_TOKEN }} and API_KEY=<your-key>\nurl: postgres://user:<password>@host/db\n"],
    ["a package name", "Use sk-learn-metrics-helper for scoring.\n"],
    ["a public key file", "ssh-ed25519 AAAA"],
    ["a sample env file", "API_KEY=\n"],
    ["ordinary config", '{"auth": "required", "primary_key": "id", "token_count": 1500}\ncache_key: v2-deps-{{ checksum }}\npassword: required\npassport: X12345678\nUse the password manager.\n'],
    ["a base64 public certificate", `ca: ${Buffer.from("-----BEGIN CERTIFICATE-----\nMIIB\n").toString("base64")}\n`],
    ["a folder named like a tool", "Notes on .dockerignore and the kube rollout\n"],
  ])("lets %s through", (what, text) => {
    const rel = what === "a public key file" ? "keys/id_ed25519.pub" : what === "a sample env file" ? ".env.example" : "plans/roadmap.md";
    expect(held(rel, text)).toBeNull();
  });

  it.each([
    ["a query string", "curl 'https://api.example.com/v1/items?api_key=<YOUR_KEY>&api_secret=Q7wErTy9UiOp3AsD'\n"],
    ["a form body", "token=<TOKEN>&client_secret=Abcd1234Efgh5678Ijkl\n"],
  ])("finds a credential inside the value of a placeholder assignment: %s", (_what, text) => {
    expect(held("plans/notes.md", text)).toMatch(/credential assignment \(line 1\)/);
  });

  it.each([
    ["git signing keys", "[user]\n\tsigningkey = ~/.ssh/id_ed25519.pub\n\tsigningkey = 3AA5C34371567BD2\n"],
    ["code that reads a secret", 'password = os.environ["DB_PASSWORD"]\npassword = req.body.password;\nDB_PASSWORD = process.env.DB_PASSWORD\npassword_hash = generate_password_hash(pw)\n'],
    ["password sources", "password = getpass.getpass(prompt)\npassword = settings.DB_PASSWORD\npassword = vault.read(path)\npasswordFile=/run/secrets/db_password\npassword: $DB_PASSWORD\npassword: ${DB_PASSWORD}\npassword_reset_url: https://app.example.com/account/reset\n`{\"user\": $API_USER, \"password\": $API_PASSWORD}`\n"],
    ["prose about passwords", "The password field is required.\nRotate the passphrase yearly.\npassword: see the vault\nEvery hook must pass:\n.husky/pre-commit runs lint\nThe primary key: id\nThe new tests pass: `test_queue_drains_after_restart`\npassword:\n  valueFrom:\n    secretKeyRef: db\nAll hooks must pass:\n\n.husky/pre-commit runs lint\npassword:\n\n  valueFrom:\n"],
    ["names, URLs and paths", "secret_id: prod/rds/analytics-2024\nsecret_arn: arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db-AbCdEf\ntoken_url: https://auth.example.com/oauth2/v1/token\ncredentials_path: ~/.config/app/credentials2.json\ntokenizer: cl100k_base_tokenizer_v2\npasswordFile=/run/secrets/db_password\n"],
  ])("lets references to secrets through: %s", (_what, text) => {
    expect(held("notes/setup.md", text)).toBeNull();
  });

  it.each([
    "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "db_password=winter.fall2024",
    "password=correct[horse]battery9",
    "DB_PASSWORD=mysecret(2024)",
    "password: bluesky/42x",
    "PGPASSWORD=hunter~2024",
    "webhook_secret: https://discord.com/api/webhooks/123456789012345678/Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3",
    `INFURA_API_KEY=https://mainnet.infura.io/v3/${"0123456789abcdef".repeat(2)}`,
    "GITHUB_TOKEN_URL=https://example.com/hooks/a1b2c3d4e5f6g7h8i9j0k1l2",
    "client_secret=abc123def456.ghi789jkl012",
    "api_key=decode(ab12cd34ef56gh78ij90kl12)",
    "DB_PASSWORD=postgres://app:correct-horse-battery@db.internal/app",
    "password: https://admin:SuperSecretPass!@db.example.com",
    "redis_password=redis://:hunterhunter!@cache:6379",
    "password=Hunter(two)!x",
    "password = Winter[Snow]!",
    "PASSWORD=my(secret)pass",
    "db_password: Correct.Horse.Battery",
    "smtp_password=Abc.Def.Ghij",
    "password=/Xyzzy!plugh",
    "password=~Tr0ub4dor&3",
    "password=$ecretPass1",
    "password: $uperSecret!",
    "password=$ecur3Pass",
  ])("holds a secret that only looks like a reference: %s", (line) => {
    expect(held("notes/config.md", `${line}\n`)).toMatch(/looks like it holds/);
  });

  it.each([
    "pass: Hunter22!",
    "**Password:** Hunter2024!",
    "- **pass**: Coffee#2024",
    "`password`: Hunter2024!",
    "Password: `Hunter2024!`",
    "**Token:** a1b2c3d4e5f6a7b8c9d0e1f2",
    "pw: Hunter2024!",
    "PW=Hunter2024!",
    "root pw: Hunter2024!",
    "db_pw=Hunter2024!",
    "API key: 01234567-89ab-cdef-0123-456789abcdef",
    "Secret key: a1b2c3d4e5f6a7b8c9d0e1f2",
    "Password:\nHunter2024!",
    "Username: alice\nPassword:\nHunter2024!",
    "pass:\nHunter2024!",
    "DB_PASSWORD=\nHunter2024!",
    "token:\n  a1b2c3d4e5f6a7b8c9d0e1f2",
    "password =\n    'Hunter2024!'",
    '{\n  "password":\n    "Hunter2024!"\n}',
    "password: my_secret_pass",
    "DB_PASSWORD=super_secret_value",
    "Password:\n\nHunter2024!",
    "Username: alice\nPassword:\n\nHunter2024!",
    "token:\n\n  a1b2c3d4e5f6a7b8c9d0e1f2",
    "password:\n\n\nHunter2024!",
    "password:\n  Hunter2024! # rotated",
    "api_key:\n  a1b2c3d4e5f6a7b8c9d0e1f2  # staging",
    'password:\n  "Hunter2024!" # prod',
    "password =\n    'Hunter2024!'  # prod",
    "Password:\nHunter2024! (expires March)",
    "Password:\nHunter2024!, rotated monthly",
    "password:\n  Hunter2024!  // prod",
    "  password:\n    'Hunter2024!', // prod",
    "password =\n  Hunter2024! ; prod",
    "secret_key:\n  a1b2c3d4e5f6a7b8c9d0e1f2 -- staging",
    "secret:\n  a1b2c3d4e5f6a7b8c9d0e1f2 (staging)",
    "password\n= Hunter2024!",
    `password${" ".repeat(28)}= "Hunter2024!"`,
    `password${" ".repeat(17)}: Hunter2024!`,
    `API_KEY${" ".repeat(20)}= a1b2c3d4e5f6a7b8c9d0e1f2`,
    `password =${" ".repeat(70)}Hunter2024!`,
    "pass:\nHunter2024! (prod)",
    "pass =\nHunter2024! // prod",
    'password = os.getenv("DB_PASSWORD", "Hunter2024!")',
    'password = os.environ.get("DB_PASSWORD", "Hunter2024!")',
    'password = os.getenv("DB_PASSWORD") or "Hunter2024!"',
    'const password = process.env.DB_PASSWORD || "Hunter2024!";',
    'const password = process.env.DB_PASSWORD ?? "Hunter2024!";',
    "spring.security.oauth2.client.registration.azure-active-directory.client-secret=Xy7Qp2Lm9Rt4Wv8Kd3Nb",
    `${"A".repeat(50)}_SERVICE_ACCOUNT_PASSWORD=Hunter2024!`,
    'password = os.getenv("DB_PASSWORD", default="Hunter2024!")',
    "SECRET_KEY = config('SECRET_KEY', default='django-insecure-a1b2c3d4e5f6g7h8')",
    'password = os.getenv(\n    "DB_PASSWORD", "Hunter2024!"\n)',
    "pass=hunter2/xyz",
    "pass=correct/horse/battery",
    "pass: Spring.Rain.Day",
    "pass: dragon.fly",
    "pass=Correct.Horse.Battery",
    "pass = Hunter(two)!",
    "pass: Winter[Snow]!",
    "pass: Blue.Sky.Ocean => guest wifi",
    "pass: sun.flower => email",
    "pass: Blue.Sky.Ocean (?)",
    "pass: Pa.ss.wo.rd ? yes",
    "pass = Spring.Rain.Day;  // && note",
    "pass: Blue.Sky.Ocean && user bob",
    "pass: Blue(Sky)Ocean == mine",
    "pass: Spring.Rain.Day === login",
    "login: admin  pass: Hunter22!",
    "PASS=Hunter22x",
    '{"pass": "Hunter22!"}',
    "pass = Yk8xQ2mV9pL4wR8tY1nB6cZ3hF5jD0sG2a",
    "password=Sunshine)",
    "db_password: Wintertime]",
    "REDIS_URL=redis://:Hunter22xy@cache:6379/0",
    "broker_url = 'redis://:Hunter22xy@cache:6379/0'",
    "mysql -u root -pHunter22x app",
    "docker login -u deploy -p Hunter22x registry.example.com",
    "sshpass -p 'Hunter22x' ssh deploy@host",
    "redis-cli -h cache -a Hunter22xy ping",
    "mysqldump --password Hunter22x app",
    "<server><id>repo</id><password>Hunter22x</password></server>",
    '<add key="DbPassword" value="Hunter22x" />',
  ])("holds a password written as %s", (line) => {
    expect(held("notes/setup.md", `${line}\n`)).toMatch(/looks like it holds/);
  });

  it("lets command lines and XML without a password through", () => {
    expect(held("notes/setup.md", "ssh -p 2222 deploy@host\nmkdir -p /tmp/x\nmysql -u root -p app\ndocker login -u deploy --password-stdin\nredis-cli -h cache ping\n<password>${env.PW}</password>\n<add key=\"Timeout\" value=\"30s2x9\" />\n")).toBeNull();
  });

  it("holds code that names a value pass, since a pass line in notes is more often a password", () => {
    expect(held("tests/run.mjs", "results.push({ id: t.id, pass: result.status === 0 });\n")).toMatch(/credential assignment/);
  });

  it.each([
    'password = "correct horse battery staple"',
    "passphrase: correct horse battery staple",
  ])("holds a passphrase of several words: %s", (line) => {
    expect(held("notes/config.md", `${line}\n`)).toMatch(/passphrase/);
  });

  it("finds a credential after a placeholder that matches the same pattern first", () => {
    expect(held("plans/notes.md", "token = some-placeholder-words-here\nAPI_KEY=abc123def456ghi789jkl\n")).toMatch(/credential assignment \(line 2\)/);
  });

    it("scans a file of one long run of characters in linear time", () => {
    for (const ch of ["x", "a1", "a.", "x:", "eyJ", "eyJaaaaaaaaaaa.", "Authorization: Basic ", "https://a:", "-----BEGIN ", "a_key=", "sk-", "123456789:", "-u a:", "ya29.", "token=<x>&", "key-", "password=a/", "mysql -p", "--password ", "<password>", 'key="a" value="', "redis://:"]) {
      const started = performance.now();
      held("plans/big.md", ch.repeat(Math.floor((1 << 20) / ch.length)));
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });
});
