/**
 * Secret scrubbing and the hook privacy switches (reported privately 2026-12-02).
 *
 * Two halves. The unit half holds the scrubber to its promises: every
 * credential shape is replaced, ordinary text comes back byte for byte, and a
 * megabyte scrubs in well under a second. The end-to-end half runs the built
 * hook entry points (node build/index.js hook <name>) against a mock API on
 * 127.0.0.1 with HOME pointed at a temp folder, plants a canary secret in a
 * prompt, a shell command, a file write, a transcript and a diff, and reads
 * what the mock received.
 *
 * Nothing here touches the real ~/.cogmemai or the real API. Every secret is
 * assembled at runtime so the repository never contains a key-shaped literal.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrub, scrubClip, scrubDeep, redact, SECRET_PATTERNS } from '../build/scrub.js';
import { redact as guardRedact } from '../build/guard.js';
import { isOff } from '../build/privacy.js';
import { measure } from '../build/voice.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, '..', 'build', 'index.js');

// ── Fake secrets, built from parts ──────────────────────────

const j = (...parts) => parts.join('');
const body = (n) => 'a1B2c3D4e5F6g7H8'.repeat(Math.ceil(n / 16)).slice(0, n);
const hex = (n) => '0123456789abcdef'.repeat(Math.ceil(n / 16)).slice(0, n);
const b64 = (s) => Buffer.from(s).toString('base64url');

const FAKE = {
  anthropic: j('sk', '-ant-', 'api03-', body(40)),
  openai: j('sk', '-', 'proj-', body(48)),
  githubClassic: j('gh', 'p_', body(36)),
  githubOauth: j('gh', 'o_', body(36)),
  githubServer: j('gh', 's_', body(36)),
  githubPat: j('github', '_pat_', body(22), '_', body(40)),
  npm: j('np', 'm_', body(36)),
  slack: j('xo', 'xb-', '123456789012-', '1234567890123-', body(24)),
  stripeLive: j('sk', '_live_', body(24)),
  stripeRestricted: j('rk', '_live_', body(24)),
  google: j('AI', 'za', body(35)),
  awsId: j('AK', 'IA', 'IOSFODNN7EXAMPLE'),
  awsSecret: j('wJalrXUtnFEMI', '/K7MDENG/', 'bPxRfiCYEXAMPLEKEY'),
  sendgrid: j('S', 'G.', body(22), '.', body(43)),
  cogmemai: j('c', 'm_', hex(40)),
  jwt: j(b64('{"alg":"HS256","typ":"JWT"}'), '.', b64('{"sub":"1234567890","name":"Canary"}'), '.', body(43)),
  hexKey: j('0', 'x', hex(64)),
  password: 'Tr0ub4dor&3xyz',
  basic: Buffer.from('aladdin:opensesame').toString('base64'),
  gitlab: j('gl', 'pat-', body(20)),
  huggingface: j('h', 'f_', body(34)),
};
const pem = (kind) => j('-----BEGIN ', kind, 'PRIVATE KEY-----\n', [body(64), body(64), body(40) + '=='].join('\n'), '\n-----END ', kind, 'PRIVATE KEY-----');

// ── The scrubber: every shape is replaced ────────────────────

// [name, text, the secret that must be gone, text that must survive]
const SHAPES = [
  ['env assignment', `DB_PASSWORD=${FAKE.password}`, FAKE.password, 'DB_PASSWORD=[redacted:password]'],
  ['env assignment, quoted', `API_KEY="${body(32)}"`, body(32), 'API_KEY="[redacted:api-key]"'],
  ['shell export', `export SECRET_TOKEN=${body(30)}`, body(30), 'export SECRET_TOKEN=[redacted:'],
  ['shell export, single quotes', `export GITHUB_TOKEN='${body(30)}' && make`, body(30), "' && make"],
  ['JSON', `{"user": "bob", "client_secret": "${body(28)}", "port": 8080}`, body(28), '"client_secret": "[redacted:client-secret]", "port": 8080'],
  ['JSON, escaped inside a string', `curl -d "{\\"password\\":\\"${FAKE.password}\\"}" https://example.com/login`, FAKE.password, 'https://example.com/login'],
  ['YAML', `database:\n  host: db.internal\n  password: ${FAKE.password}\n  port: 5432`, FAKE.password, '  password: [redacted:password]\n  port: 5432'],
  ['YAML, quoted', `  api_key: '${body(30)}'`, body(30), "api_key: '[redacted:api-key]'"],
  ['ini', `[client]\npasswd = ${FAKE.password}`, FAKE.password, 'passwd = [redacted:password]'],
  ['access key', `ACCESS_KEY=${body(20)}`, body(20), 'ACCESS_KEY=[redacted:access-key]'],
  ['auth', `"auth": "${FAKE.basic}"`, FAKE.basic, '"auth": "[redacted:auth]"'],
  ['token in a query string', `GET /api/items?page=2&access_token=${body(24)}&sort=asc`, body(24), '&sort=asc'],
  ['password mid-sentence', `log in as admin, password: ${FAKE.password}, then open the report`, FAKE.password, 'then open the report'],
  ['connection string', `Server=db;Database=shop;User Id=sa;Password=${FAKE.password};Encrypt=true`, FAKE.password, ';Encrypt=true'],
  ['PHP define', `define( 'DB_PASSWORD', '${FAKE.password}' );`, FAKE.password, "define( 'DB_PASSWORD', '[redacted:password]' );"],
  ['command flag with =', `deploy --token=${body(26)} --region us-east-1`, body(26), '--region us-east-1'],
  ['command flag with a space', `deploy --password ${FAKE.password} --region us-east-1`, FAKE.password, '--region us-east-1'],
  ['Authorization: Bearer', `curl -H "Authorization: Bearer ${body(40)}" https://api.example.com/v1/items`, body(40), 'Authorization: Bearer [redacted:'],
  ['Authorization: Basic', `Authorization: Basic ${FAKE.basic}`, FAKE.basic, 'Authorization: Basic [redacted:basic-auth]'],
  ['Authorization in an object', `headers: { "Authorization": "Bearer ${body(40)}", "Accept": "application/json" }`, body(40), '"Accept": "application/json"'],
  ['bearer outside a header', `the request was sent with Bearer ${body(40)} and failed`, body(40), 'and failed'],
  ['header in quotes', `curl -H 'X-Api-Key: ${body(32)}' https://api.example.com/`, body(32), "https://api.example.com/"],
  ['URL userinfo', `git clone https://deploy:${FAKE.password}@git.example.com/org/repo.git`, FAKE.password, 'https://deploy:[redacted:url-password]@git.example.com/org/repo.git'],
  ['URL userinfo, database', `DATABASE_HOST=postgres://app:${body(20)}@db.internal:5432/shop`, body(20), '@db.internal:5432/shop'],
  ['AWS secret access key', `aws_secret_access_key = ${FAKE.awsSecret}`, FAKE.awsSecret, 'aws_secret_access_key = [redacted:aws-secret-key]'],
  ['AWS secret access key, env', `AWS_SECRET_ACCESS_KEY=${FAKE.awsSecret}`, FAKE.awsSecret, 'AWS_SECRET_ACCESS_KEY=[redacted:aws-secret-key]'],
  ['AWS access key id', `the id is ${FAKE.awsId} in us-east-1`, FAKE.awsId, 'in us-east-1'],
  ['Anthropic key', `key ${FAKE.anthropic} was pasted`, FAKE.anthropic, 'was pasted'],
  ['OpenAI style key', `OPENAI=${FAKE.openai} # prod`, FAKE.openai, '# prod'],
  ['OpenAI style key in prose', `use ${FAKE.openai} for the batch job`, FAKE.openai, 'for the batch job'],
  ['GitHub classic token', `push with ${FAKE.githubClassic} please`, FAKE.githubClassic, 'please'],
  ['GitHub OAuth token', `x ${FAKE.githubOauth} y`, FAKE.githubOauth, '[redacted:github-token]'],
  ['GitHub server token', `x ${FAKE.githubServer} y`, FAKE.githubServer, '[redacted:github-token]'],
  ['GitHub fine-grained token', `x ${FAKE.githubPat} y`, FAKE.githubPat, '[redacted:github-token]'],
  ['npm token', `//registry.npmjs.org/:_authToken=${FAKE.npm}`, FAKE.npm, '//registry.npmjs.org/:_authToken='],
  ['Slack token', `SLACK=${FAKE.slack}`, FAKE.slack, 'SLACK='],
  ['Stripe live key', `stripe.setKey("${FAKE.stripeLive}");`, FAKE.stripeLive, 'stripe.setKey("[redacted:stripe-key]");'],
  ['Stripe restricted key', `x ${FAKE.stripeRestricted} y`, FAKE.stripeRestricted, '[redacted:stripe-key]'],
  ['Google API key', `maps?key=${FAKE.google}&zoom=3`, FAKE.google, '&zoom=3'],
  ['SendGrid key', `mailer uses ${FAKE.sendgrid} today`, FAKE.sendgrid, 'today'],
  ['CogmemAi key', `configured with ${FAKE.cogmemai} last week`, FAKE.cogmemai, 'last week'],
  ['JWT', `cookie session=${FAKE.jwt}; Path=/`, FAKE.jwt, '; Path=/'],
  ['hex private key', `const signer = new Wallet("${FAKE.hexKey}");`, FAKE.hexKey, 'const signer = new Wallet("[redacted:hex-key]");'],
  ['hex private key, assignment', `PRIVATE_KEY=${FAKE.hexKey}`, FAKE.hexKey, 'PRIVATE_KEY='],
  ['mysql -p', `mysql -u root -p${FAKE.password} -e 'SELECT 1' shop`, FAKE.password, "-e 'SELECT 1' shop"],
  ['curl -u', `curl -u admin:${FAKE.password} https://example.com/admin`, FAKE.password, 'curl -u admin:[redacted:password] https://example.com/admin'],
  ['sshpass', `sshpass -p ${FAKE.password} ssh deploy@host uptime`, FAKE.password, 'ssh deploy@host uptime'],
  ['docker login', `docker login -u deploy -p ${FAKE.password} registry.example.com`, FAKE.password, 'registry.example.com'],
  ['a sentence that says it', `Connect to staging first. The database password is ${FAKE.password} and the user is app.`, FAKE.password, 'and the user is app.'],
  ['a numbered step', `1. Password: ${FAKE.password}\n2. Open the dashboard`, FAKE.password, '2. Open the dashboard'],
  ['name and value on two lines', `env:\n  - name: DB_PASSWORD\n    value: ${FAKE.password}\n  - name: DB_HOST\n    value: db.internal`, FAKE.password, '  - name: DB_HOST\n    value: db.internal'],
  ['positional setter', `wp config set DB_PASSWORD ${FAKE.password} --path=/var/www/shop`, FAKE.password, '--path=/var/www/shop'],
  ['SQL', `mysql -e "CREATE USER 'app'@'localhost' IDENTIFIED BY '${FAKE.password}'; FLUSH PRIVILEGES;"`, FAKE.password, 'FLUSH PRIVILEGES;'],
  ['basic auth tuple', `r = requests.get(url, auth=("deploy", "${FAKE.password}"), timeout=30)`, FAKE.password, 'auth=("deploy", "[redacted:password]"), timeout=30)'],
  ['setter call', `localStorage.setItem("token", "${body(30)}"); render();`, body(30), 'localStorage.setItem("token", "[redacted:token]"); render();'],
  ['WordPress salt', `define('AUTH_KEY',         '${body(64)}');`, body(64), "define('AUTH_KEY',         '[redacted:auth]');"],
  ['seed phrase', 'seed phrase: abandon ability able about above absent absorb abstract', 'abandon ability able about above absent absorb abstract', 'seed phrase: [redacted:seed-phrase]'],
  ['encryption key', `COGMEMAI_ENCRYPTION_KEY=${body(32)}`, body(32), 'COGMEMAI_ENCRYPTION_KEY=[redacted:'],
  // Key names beyond the English password words (3.34.1).
  ['credentials', `credentials = ${FAKE.password}`, FAKE.password, 'credentials = [redacted:credentials]'],
  ['cred, quoted', `db.cred = "${FAKE.password}"`, FAKE.password, 'db.cred = "[redacted:credentials]"'],
  ['creds in an env name', `export CREDS_B64=${Buffer.from(FAKE.password).toString('base64')}`, Buffer.from(FAKE.password).toString('base64'), 'export CREDS_B64=[redacted:credentials]'],
  ['creds in JSON', `{"creds": "${FAKE.password}", "region": "eu"}`, FAKE.password, '"creds": "[redacted:credentials]", "region": "eu"'],
  ['creds, name and value on two lines', `env:\n  - name: REGISTRY_CREDS\n    value: ${FAKE.password}\n  - name: REGION\n    value: eu`, FAKE.password, '  - name: REGION\n    value: eu'],
  ['access code', 'access_code = 99118822', '99118822', 'access_code = [redacted:access-code]'],
  ['German key name', `Passwort = ${FAKE.password}`, FAKE.password, 'Passwort = [redacted:password]'],
  ['German key name, Kennwort', `DB_KENNWORT=${FAKE.password}`, FAKE.password, 'DB_KENNWORT=[redacted:password]'],
  ['Russian key name', `пароль = ${FAKE.password}`, FAKE.password, 'пароль = [redacted:password]'],
  ['Russian key name, capitalised', `Пароль: ${FAKE.password}`, FAKE.password, 'Пароль: [redacted:password]'],
  ['French key name', `mot de passe: ${FAKE.password}`, FAKE.password, 'mot de passe: [redacted:password]'],
  ['French key name, space before the colon', `Mot de passe : ${FAKE.password}`, FAKE.password, 'Mot de passe : [redacted:password]'],
  ['Spanish key name', `contraseña: ${FAKE.password}`, FAKE.password, 'contraseña: [redacted:password]'],
  ['Portuguese key name', `senha = ${FAKE.password}`, FAKE.password, 'senha = [redacted:password]'],
  ['Dutch key name', `wachtwoord = ${FAKE.password}`, FAKE.password, 'wachtwoord = [redacted:password]'],
  ['Chinese key name, full-width colon', `密码：${FAKE.password}`, FAKE.password, '密码：[redacted:password]'],
  ['Japanese key name', `パスワード: ${FAKE.password}`, FAKE.password, 'パスワード: [redacted:password]'],
  ['full-width colon', `password：${FAKE.password}`, FAKE.password, 'password：[redacted:password]'],
  ['full-width equals', `password＝${FAKE.password}`, FAKE.password, 'password＝[redacted:password]'],
  ['full-width colon, then a full-width comma', `password：${FAKE.password}，然后重启服务`, FAKE.password, '，然后重启服务'],
  ['GitLab token', `mirror with ${FAKE.gitlab} tonight`, FAKE.gitlab, 'mirror with [redacted:gitlab-token] tonight'],
  ['Hugging Face token', `log in with ${FAKE.huggingface} first`, FAKE.huggingface, 'log in with [redacted:huggingface-token] first'],
];

test('every secret shape is replaced and the text around it survives', () => {
  for (const [name, text, secret, kept] of SHAPES) {
    const out = scrub(text);
    assert.ok(!out.includes(secret), `${name}: the secret is still there: ${out}`);
    // Not the whole secret, and not either end of it (markers aside: "github" is in one).
    const bare = out.replace(/\[redacted:[a-z0-9-]+\]/g, '');
    assert.ok(!bare.includes(secret.slice(0, 5)) && !bare.includes(secret.slice(-5)), `${name}: part of the secret is still there: ${out}`);
    assert.ok(out.includes('[redacted:'), `${name}: no marker in: ${out}`);
    assert.ok(out.includes(kept), `${name}: expected to keep ${JSON.stringify(kept)} in: ${out}`);
  }
});

test('an assignment keeps its key name and loses only the value', () => {
  assert.equal(scrub(`STRIPE_SECRET_KEY=${body(30)}`), 'STRIPE_SECRET_KEY=[redacted:secret]');
  assert.equal(scrub(`  "password": "${FAKE.password}",`), '  "password": "[redacted:password]",');
  assert.equal(scrub(`token: ${body(30)}`), 'token: [redacted:token]');
  assert.equal(scrub(`export API_KEY=${body(30)}`), 'export API_KEY=[redacted:api-key]');
  assert.equal(scrub(`client_secret = "${body(30)}"`), 'client_secret = "[redacted:client-secret]"');
});

test('a PEM private key block goes whole, in every form it arrives in', () => {
  for (const kind of ['', 'RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ']) {
    const block = pem(kind);
    const out = scrub(`before\n${block}\nafter`);
    assert.equal(out, 'before\n[redacted:private-key]\nafter', `kind "${kind}"`);
  }
  // As added lines of a diff.
  const diff = pem('RSA ').split('\n').map((l) => '+' + l).join('\n');
  const outDiff = scrub(`+++ b/id_rsa\n${diff}\n+# end`);
  assert.ok(!outDiff.includes(body(64)), outDiff);
  assert.match(outDiff, /^\+\+\+ b\/id_rsa\n\+\[redacted:private-key\]\n\+# end$/);
  // Inside a JSON string, where a line break is the two characters \n.
  const json = `{"type": "service_account", "private_key": "${pem('').replace(/\n/g, '\\n')}\\n", "client_email": "svc@example.com"}`;
  const outJson = scrub(json);
  assert.ok(!outJson.includes(body(64)), outJson);
  assert.ok(outJson.includes('"client_email": "svc@example.com"'), outJson);
  // Cut off before its END line: the key material still goes, the prose after it stays.
  const cut = `-----BEGIN PRIVATE KEY-----\n${body(64)}\n${body(64)}\n\nThe paragraph after the key is ordinary text.`;
  const outCut = scrub(cut);
  assert.ok(!outCut.includes(body(64)), outCut);
  assert.ok(outCut.includes('The paragraph after the key is ordinary text.'), outCut);
});

// ── The scrubber: ordinary text is left alone ────────────────

const ORDINARY = [
  'The token count is 4096 and the model stopped early.',
  'Use the auth token: it expires hourly, so refresh it first.',
  'Secret: this meeting is confidential, please do not forward.',
  'Password: required',
  'Basic authentication is fine for the staging site.',
  'Bearer tokens are sent in the Authorization header.',
  'Authorization: users must sign in before they can post.',
  'Pass the --password flag: it prompts when no value is given.',
  'I forgot my password, how do I reset it?',
  'The author: Jane Doe. The authority: nobody.',
  'max_tokens: 2000',
  'token_count = 128000',
  'tokenizer = AutoTokenizer.from_pretrained("gpt2")',
  'const token = getToken();',
  'const token = await fetchToken(url);',
  'const apiKey = process.env.API_KEY;',
  'this.password = password;',
  '  password: req.body.password,',
  '  token: userToken,',
  '  apiKey: string;',
  'function login(username: string, password: string): Promise<Session> {',
  'if (password === confirmPassword) {',
  'if token == "" { return errMissingToken }',
  'client = Client(token=os.environ["TOKEN"], timeout=30)',
  'login(username=user, password=pw)',
  'headers = {"Authorization": f"Bearer {token}"}',
  '"Authorization": "Bearer " + token,',
  'Authorization: Bearer ${GITHUB_TOKEN}',
  'curl -H "Authorization: Bearer $TOKEN" https://api.example.com/v1/items',
  'PASSWORD=$DB_PASSWORD',
  'API_KEY=<your-key-here>',
  'API_KEY=your_api_key_here',
  '"env": { "COGMEMAI_API_KEY": "cm_your_api_key_here" }',
  'Use Authorization: Bearer cm_YOUR_KEY or the COGMEMAI_API_KEY header.',
  'gcloud secrets versions access latest --secret db-password > pw.txt',
  'token: ${{ secrets.GH_TOKEN }}',
  'password: ********',
  'const SENSITIVE = ["password", "token", "secret", "authorization"];',
  '<input type="password" name="password" autocomplete="current-password">',
  '.token:hover { color: red; }',
  '.sk-spinner-wave-container-large-size { display: none; }',
  'npm_config_registry=https://registry.npmjs.org/',
  'C:\\Users\\dev\\project\\src\\password-reset\\index.ts',
  '/home/dev/.ssh/id_rsa.pub',
  '/var/www/shop.example.com/wp-content/plugins/token-gate/token-gate.php',
  'src/auth/secret-store.ts:42:  // token refresh',
  'git checkout 41cc9c303f17673357d57beb5f28f0e6b355cedd',
  'commit 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39 (HEAD -> main)',
  'index 83db48f..bf2a6f1 100644',
  'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  'id 550e8400-e29b-41d4-a716-446655440000 was not found',
  'the contract lives at 0x52908400098527886E0F7030069857D2E4169EE7 on Base',
  'https://example.com/docs/auth?page=2&sort=asc#tokens',
  'http://localhost:3000/assets/logo@2x.png',
  'ssh://git@github.com/example/repo.git',
  'git+https://github.com/example/repo.git@v1.2.3',
  '"integrity": "sha512-dGVzdGluZ3Rlc3Rpbmd0ZXN0aW5ndGVzdGluZ3Rlc3Rpbmd0ZXN0aW5n=="',
  'mkdir -p /tmp/build && find . -print | head',
  'docker run -p 8080:80 -u 1000:1000 nginx',
  'mysql -h db.internal -P 3306 -u root -p shop',
  'ssh -p 2222 deploy@host uptime',
  'The token is expired, so sign in again.',
  'The password is hashed with bcrypt before it is stored.',
  'The secret is that nobody reads the manual.',
  'password = input("Password: ")',
  'const answer = await prompt("API key: ");',
  "__('Password', 'my-textdomain')",
  "esc_html_e('Token', 'my-textdomain');",
  't("password", "Password")',
  '{"error": "invalid token: expired"}',
  '"message": "Token is invalid"',
  '<label for="password">Password:</label>',
  '| password | string | The account password |',
  '- name: author\n  value: Jane Doe',
  '- name: TOKEN_COUNT\n  value: 128000',
  'wp option update blogname "My Site"',
  'git config set user.name "Jane Doe"',
  "INSERT INTO users (name, password_hash) VALUES ('bob', ?);",
  'requests.get(url, auth=(user, pw))',
  'String password = scanner.nextLine();',
  'password := os.Getenv("DB_PASSWORD")',
  'api_key = ENV.fetch("API_KEY")',
  'tokenUrl: https://example.com/oauth/token',
  'token_expiry: 3600',
  'secretName: my-secret',
  'echo "$DOCKER_PASSWORD" | docker login -u deploy --password-stdin',
  'gh auth login --with-token < token.txt',
  'eyJhbGciOiJIUzI1NiJ9 is how the base64 of a JSON object starts',
  'The -----BEGIN CERTIFICATE----- line marks a public certificate.',
  'Die Straße ist naß. 日本語のテキスト. Ünïcödé stays as it is.',
  // The words added in 3.34.1, where they are not a key and its value.
  "fetch(url, { credentials: 'include' })",
  'fetch(url, { credentials: "same-origin", mode: "cors" })',
  'credentials: omit',
  'const credentials = await getCredentials();',
  'credentials = service_account.Credentials.from_service_account_file(path)',
  'withCredentials: true',
  'AWS_SHARED_CREDENTIALS_FILE=~/.aws/credentials',
  "credentialsId: 'deploy-key-id'",
  'The credentials are stored in the vault and rotated monthly.',
  'credentials: ${{ secrets.REGISTRY }}',
  'creds = load_creds()',
  'creds = userCreds',
  'cred = None',
  'credits: 100',
  'incredible: yes it is',
  'sacred = 5',
  'Das Passwort ist am Dienstag geändert worden.',
  'Passwort: siehe den Eintrag im Tresor',
  'mot de passe oublié ? Cliquez ici.',
  'contraseña incorrecta, intente de nuevo',
  'Забыли пароль? Нажмите здесь.',
  'access code: see the door panel',
  'Enter the access code 4 times to lock the keypad.',
  'access_code = params[:code]',
  '时间：2026-12-08 12:00',
  '注意：password123 太弱了',
  'from huggingface_hub import hf_hub_download',
  'path = hf_hub_download(repo_id="org/model", filename="config.json")',
  'hf_transformersmodelconfigurationloaderfactory = None',
  'A GitLab personal access token starts with glpat- and is shown once.',
  'glpat-<your-token-here>',
  '',
  'ok',
];

test('ordinary prose, code, paths, hashes and ids come back byte for byte', () => {
  for (const text of ORDINARY) {
    assert.equal(scrub(text), text, `changed: ${JSON.stringify(text)}`);
  }
  const page = ORDINARY.join('\n');
  assert.equal(scrub(page), page, 'the same lines as one document');
});

test('scrubbing twice changes nothing more', () => {
  for (const [name, text] of SHAPES) {
    const once = scrub(text);
    assert.equal(scrub(once), once, name);
  }
  const block = scrub(`x\n${pem('RSA ')}\ny`);
  assert.equal(scrub(block), block);
});

test('non-strings pass through, and scrubDeep reaches nested strings but not keys', () => {
  assert.equal(scrub(undefined), undefined);
  assert.equal(scrub(42), 42);
  const rec = scrubDeep({ ts: 't', tool: 'Bash', input: { command: `export API_KEY=${body(30)}`, n: 3, list: [`x ${FAKE.githubClassic}`] } });
  assert.deepEqual(rec, { ts: 't', tool: 'Bash', input: { command: 'export API_KEY=[redacted:api-key]', n: 3, list: ['x [redacted:github-token]'] } });
});

test('scrubClip scrubs before it cuts, so no half of a secret is left at the edge', () => {
  const lead = 'a'.repeat(390) + ' ';
  const text = lead + FAKE.githubClassic + ' and then a long tail ' + 'z'.repeat(2000);
  const out = scrubClip(text, 400, '...');
  assert.ok(!out.includes(FAKE.githubClassic.slice(0, 8)), out.slice(380));
  assert.ok(out.endsWith('...'));
  assert.ok(out.length <= 403);
  // Wherever the secret sits relative to the cut, none of it is left.
  for (let at = 340; at <= 410; at += 7) {
    const moved = 'b'.repeat(at) + ' ' + FAKE.githubClassic + ' tail';
    const cut = scrubClip(moved, 400, '...');
    assert.ok(!cut.includes(FAKE.githubClassic.slice(0, 8)), `secret starting at ${at}`);
  }
  // A long redaction ahead of the cut pulls later text into view; that text is scrubbed as well.
  const long = 'intro ' + pem('RSA ').replace(body(40) + '==', (body(64) + '\n').repeat(150) + body(40) + '==') + ' then ' + FAKE.githubClassic + ' ' + 'tail '.repeat(4000);
  const outLong = scrubClip(long, 400, '...');
  assert.ok(outLong.startsWith('intro [redacted:private-key] then [redacted:github-token] tail tail'), outLong.slice(0, 120));
  assert.ok(!outLong.includes(body(16)));
  assert.equal(scrubClip('short', 400, '...'), 'short');
});

// ── The scrubber: linear time ────────────────────────────────

test('one megabyte scrubs in well under a second, whatever it is made of', () => {
  const MB = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const inputs = {
    'prose with secrets scattered through it': fill(`The quick brown fox jumps over the lazy dog. password=${FAKE.password} and ${FAKE.githubClassic}\nsrc/app/main.ts line 42\n`),
    'source code': fill('  const token = await fetchToken(url);\n  if (password === confirm) { return { ok: true, apiKey: process.env.API_KEY }; }\n'),
    'one line with no blanks': fill('abcdefghij0123456789ABCDEFGHIJ_-'),
    'one line of base64': fill(Buffer.from('some bytes that repeat for a while ').toString('base64')),
    'assignment keys with no value': fill('password='),
    'unclosed quoted values': fill('password="'),
    'token prefixes that never finish': fill('eyJ'),
    'sk- runs': fill('sk-'),
    'URL separators': fill('://a:'),
    'BEGIN lines with no END line': fill('-----BEGIN PRIVATE KEY-----\n'),
    'bearer words': fill('Bearer '),
    'command names': fill('mysql curl docker login sshpass -p '),
    'colons and equals': fill('a: b = c: d = '),
    // The slowest inputs a search for slow inputs turned up.
    'keys with an index for a value': fill('token=['),
    'keys with a short value': fill('PASSWORD=x '),
    'quoted keys': fill('"password": "'),
    'flags': fill('--password '),
    'the word auth': fill('auth'),
    'name and value lines': fill('name: DB_PASSWORD\nvalue: '),
    'setter commands': fill('config set option update '),
  };
  for (const [name, text] of Object.entries(inputs)) {
    assert.equal(text.length, MB);
    const started = process.hrtime.bigint();
    const out = scrub(text);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(typeof out, 'string');
    assert.ok(ms < 1000, `${name}: ${ms.toFixed(0)} ms for 1 MB`);
  }
  const mixed = inputs['prose with secrets scattered through it'];
  const out = scrub(mixed);
  assert.ok(!out.includes(FAKE.password) && !out.includes(FAKE.githubClassic), 'secrets deep in a long input are replaced');
  assert.ok(out.includes('The quick brown fox jumps over the lazy dog.'));
});

// ── The patterns that moved keep their behaviour ─────────────

test('redact() and SECRET_PATTERNS behave as they did before they moved', () => {
  // The expression guard.ts held before it moved to scrub.ts.
  const OLD = /((?:password|passwd|pwd|token|secret|api[_-]?key|authorization)\s*[=:]\s*)\S+|(Bearer\s+)\S+|\b(cm_|sk-|ghp_|npm_)[A-Za-z0-9_\-]{6,}|(-p)(?=\S)\S+/gi;
  const old = (c) => c.replace(OLD, (_m, a, b, c2, d) => (a || b || c2 || d || '') + '[redacted]');
  const commands = [
    "mysql -u root -pS3cretPass -e 'SELECT 1' && curl -H 'Authorization: Bearer cm_abcdef123456' https://x/ password=hunter2",
    'export API_KEY=abc123 && npm publish',
    'find . -print',
    'echo token: xyz',
    'ls -la',
  ];
  for (const c of commands) {
    assert.equal(redact(c), old(c));
    assert.equal(guardRedact(c), old(c), 'guard.ts still exports the same function');
  }
  assert.equal(SECRET_PATTERNS.length, 7);
  const labels = SECRET_PATTERNS.map(([, what]) => what);
  assert.deepEqual(labels, ['an Anthropic API key', 'a SendGrid API key', 'a GitHub token', 'an AWS access key id', 'a CogmemAi API key', 'a private key', 'what looks like a raw private key']);
  const hit = (line) => (SECRET_PATTERNS.find(([pat]) => pat.test(line)) || [])[1];
  assert.equal(hit(`KEY = "${FAKE.anthropic}"`), 'an Anthropic API key');
  assert.equal(hit(FAKE.githubClassic), 'a GitHub token');
  assert.equal(hit('-----BEGIN RSA PRIVATE KEY-----'), 'a private key');
  assert.equal(hit('nothing to see'), undefined);
});

test('off, 0, false and no turn a switch off, in any case; anything else leaves it on', () => {
  for (const v of ['off', 'OFF', 'Off', '0', 'false', 'FALSE', 'no', 'No', ' off ']) assert.equal(isOff(v), true, v);
  for (const v of ['', undefined, 'on', '1', 'true', 'yes', 'offline', 'none']) assert.equal(isOff(v), false, String(v));
});

// ── End to end: the built hooks against a mock API ───────────

// One canary per place a secret can enter a session. Each has a shape the
// scrubber knows, and a neighbour sentence that must still arrive.
const CANARY = {
  prompt: j('gh', 'p_', 'PROMPT', body(30)),
  bash: j('Bash', 'C4nary&', 'pw9'),
  write: j('sk', '_live_', 'WRITE', body(20)),
  edit: j('AK', 'IA', 'EDIT', 'OSFODNN7EXAM'),
  transcriptUser: j('np', 'm_', 'USER', body(32)),
  transcriptAssistant: j('xo', 'xb-', '111122223333-', 'ASSIST', body(20)),
  lastMessage: j('AI', 'za', 'LAST', body(31)),
  diffTracked: j('gh', 'p_', 'TRACKED', body(30)),
  diffUntracked: j('Untr4cked', '&Canary', '77'),
  recall: j('gh', 'o_', 'RECALL', body(30)),
  notes: j('N0tes', '&Canary', '55'),
  draft: j('rk', '_live_', 'DRAFT', body(20)),
  action: j('gh', 'u_', 'ACTION', body(30)),
  work: j('sk', '-ant-', 'api03-', 'WORK', body(36)),
  summary: j('gh', 's_', 'SUMMARY', body(30)),
  extract: j('np', 'm_', 'EXTRACT', body(32)),
};
const ALL_CANARIES = Object.values(CANARY);
// Not a canary: a memory saved on purpose must arrive exactly as it was written.
const KEPT = j('gh', 'p_', 'KEPT', body(32));
/** A free-text field as the client sent it: base64 with a CMB64: mark on the paths that wrap it. */
const sentText = (v) => (typeof v === 'string' && v.startsWith('CMB64:') ? Buffer.from(v.slice(6), 'base64').toString('utf8') : v);

let server;
let apiBase = '';
let requests = [];

/** Everything a request carried, with a base64 events batch decoded so a canary cannot hide inside it. */
function readable(req) {
  let text = req.body;
  try {
    const parsed = JSON.parse(req.body);
    if (typeof parsed.events_b64 === 'string') {
      text += '\n' + Buffer.from(parsed.events_b64.replace(/^CMB64:/, ''), 'base64').toString('utf8');
    }
  } catch {
    /* not JSON */
  }
  return text;
}
const to = (path) => requests.filter((r) => r.path === path);
const posts = () => requests.filter((r) => r.method === 'POST');

before(async () => {
  server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const path = (req.url || '').split('?')[0].replace(/^\/api/, '');
      requests.push({ method: req.method, path, body: data, auth: req.headers.authorization || '' });
      res.setHeader('Content-Type', 'application/json');
      if (failPaths.has(path)) {
        res.statusCode = 500;
        res.end('{"error":"mock failure"}');
        return;
      }
      if (path === '/cogmemai/intent-check') res.end(JSON.stringify({ judged: true, coverage: 100, violations: [], uncovered: [], covered: [], summary: 'ok' }));
      else if (path === '/cogmemai/smart-recall') res.end(JSON.stringify({ memories: [] }));
      else if (path === '/cogmemai/context') res.end(JSON.stringify({ formatted_context: '', total_count: 0 }));
      else if (path === '/cogmemai/memories') res.end(JSON.stringify({ memories: [] }));
      else if (path === '/cogmemai/intent') res.end(JSON.stringify({ exists: false }));
      else res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  // The sandboxes hold nothing worth keeping.
  for (const root of sandboxes) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the OS clears its temp folder */ }
  }
});

const failPaths = new Set();
const sandboxes = [];

/** A fresh HOME, a project folder and a transcript. Nothing outside the temp folder is read or written. */
function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cogmemai-scrub-')));
  sandboxes.push(root);
  const home = join(root, 'home');
  const project = join(root, 'canary-project');
  mkdirSync(home);
  mkdirSync(project);
  const transcript = join(root, 'transcript.jsonl');
  const lines = [
    { type: 'user', message: { role: 'user', content: `Please wire the publish step for the canary project and use ${CANARY.transcriptUser} as the registry token while you do.` } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `I added the publish step. The Slack webhook now posts with ${CANARY.transcriptAssistant} when a release finishes.` }] } },
    { type: 'user', message: { role: 'user', content: 'Good. Now make the release notes shorter and keep the changelog format we agreed.' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The release notes are down to five lines and the changelog format is unchanged.' }] } },
  ];
  writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { root, home, project, transcript, flagDir: join(home, '.cogmemai') };
}

// Loaded into every child process before the entry point: any request that is
// not to the loopback mock fails, so a test can never reach a real server.
const LOOPBACK_ONLY = 'data:text/javascript,' + encodeURIComponent([
  'const real = globalThis.fetch;',
  'globalThis.fetch = (input, init) => {',
  '  const url = String(typeof input === "string" ? input : (input && input.url) || input);',
  '  if (!url.startsWith("http://127.0.0.1:")) return Promise.reject(new Error("blocked by the test: " + url));',
  '  return real(input, init);',
  '};',
].join('\n'));

/** Run one hook the way Claude Code does: the built entry point, JSON on stdin. */
function runHook(box, name, input, extraEnv = {}) {
  return runEntry(box, ['hook', name], JSON.stringify(input), extraEnv);
}

/**
 * Run the built entry point with arguments and text on stdin, HOME in the
 * sandbox and the API at the mock. With `onStdout`, stdin stays open and the
 * callback is handed the output so far and the child, to end it when done.
 */
function runEntry(box, args, stdin = '', extraEnv = {}, onStdout = null) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^COGMEMAI_/i.test(k)) delete env[k];
  Object.assign(env, {
    HOME: box.home,
    USERPROFILE: box.home,
    COGMEMAI_API_URL: apiBase,
    COGMEMAI_API_KEY: 'cm_test_0000',
    ...extraEnv,
  });
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', LOOPBACK_ONLY, ENTRY, ...args], { env, cwd: box.project, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; if (onStdout) onStdout(stdout, child); });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${args.join(' ')} timed out; stderr: ${stderr}`)); }, 60000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    if (onStdout) child.stdin.write(stdin);
    else child.stdin.end(stdin);
  });
}

const SESSION = 'canary-session-1';
const eventsFile = (box) => join(box.flagDir, `events-${SESSION}.jsonl`);

/** The three hooks that write the events log: a prompt, a shell command, a file write and an edit. */
async function captureTurn(box, env = {}) {
  await runHook(box, 'context-reload', {
    session_id: SESSION, transcript_path: box.transcript, cwd: box.project,
    prompt: `Deploy the canary project to staging. The token is ${CANARY.prompt} and the region is us-east-1.`,
  }, env);
  await runHook(box, 'posttooluse', {
    session_id: SESSION, cwd: box.project, tool_name: 'Bash',
    tool_input: { command: `mysqldump -u root -p${CANARY.bash} shop > backup.sql && echo backup-finished`, description: 'Back up the shop database' },
  }, env);
  await runHook(box, 'posttooluse', {
    session_id: SESSION, cwd: box.project, tool_name: 'Write',
    tool_input: { file_path: join(box.project, 'config', 'billing.js'), content: `// billing settings\nexport const currency = "usd";\nexport const stripeKey = "${CANARY.write}";\n` },
  }, env);
  await runHook(box, 'posttooluse', {
    session_id: SESSION, cwd: box.project, tool_name: 'Edit',
    tool_input: { file_path: join(box.project, 'deploy.env'), old_string: 'AWS_REGION=us-east-1', new_string: `AWS_REGION=us-east-1\nAWS_ACCESS_KEY_ID=${CANARY.edit}` },
  }, env);
}

const stopInput = (box) => ({
  session_id: SESSION, transcript_path: box.transcript, cwd: box.project, stop_hook_active: false,
  last_assistant_message: `Deployment finished for the canary project. The maps key ${CANARY.lastMessage} is now set in the staging environment.`,
});

function assertNoCanary(text, where) {
  for (const c of ALL_CANARIES) assert.ok(!text.includes(c), `${where} contains a canary (${c.slice(0, 6)}...)`);
}

test('end to end: a prompt, a shell command, a write and an edit reach the disk and the API scrubbed', async () => {
  const box = sandbox();
  requests = [];
  await captureTurn(box);

  // On disk first: the log is scrubbed before it is written.
  const onDisk = readFileSync(eventsFile(box), 'utf8');
  assertNoCanary(onDisk, 'the events log on disk');
  assert.equal(onDisk.trim().split('\n').length, 4, 'one line per event');
  assert.ok(onDisk.includes('Deploy the canary project to staging.'), 'the prompt text around the secret is kept');
  assert.ok(onDisk.includes('the region is us-east-1'));
  assert.ok(onDisk.includes('echo backup-finished'), 'the command around the secret is kept');
  assert.ok(onDisk.includes('export const currency'), 'the file text around the secret is kept');
  assert.ok(onDisk.includes('AWS_ACCESS_KEY_ID='), 'the key name of an assignment is kept');
  assert.ok(onDisk.includes('[redacted:'));

  await runHook(box, 'stop', stopInput(box));

  const events = to('/cogmemai/extract-events');
  const summary = to('/cogmemai/session-summary');
  const extract = to('/cogmemai/extract');
  assert.equal(events.length, 1, 'the events batch was sent once');
  assert.equal(summary.length, 1, 'the session summary was sent once');
  assert.equal(extract.length, 1, 'the auto-extract was sent once');
  for (const r of requests) assertNoCanary(readable(r), `the body sent to ${r.path}`);

  const sentEvents = readable(events[0]);
  assert.ok(sentEvents.includes('Deploy the canary project to staging.'));
  assert.ok(sentEvents.includes('echo backup-finished'));
  assert.ok(sentEvents.includes('export const currency'));
  assert.ok(sentEvents.includes('[redacted:github-token]') && sentEvents.includes('[redacted:stripe-key]') && sentEvents.includes('[redacted:aws-access-key-id]') && sentEvents.includes('[redacted:password]'));

  const sentSummary = JSON.parse(summary[0].body).summary;
  assert.ok(sentSummary.includes('Please wire the publish step for the canary project'), 'the task text is kept');
  assert.ok(sentSummary.includes('Deployment finished for the canary project.'), 'the final response text is kept');
  assert.ok(sentSummary.includes('[redacted:'));

  const sentExtract = JSON.parse(extract[0].body);
  assert.ok(sentExtract.user_message.includes('Now make the release notes shorter'));
  assert.ok(sentExtract.user_message.includes('[redacted:npm-token]'));
  assert.ok(sentExtract.assistant_response.includes('I added the publish step.'));
  assert.ok(sentExtract.assistant_response.includes('[redacted:slack-token]'));

  assert.ok(!existsSync(eventsFile(box)), 'the events log is removed once it is sent');
});

test('end to end: a log written by an older version is scrubbed again when it is flushed', async () => {
  const box = sandbox();
  requests = [];
  mkdirSync(box.flagDir, { recursive: true });
  writeFileSync(eventsFile(box), JSON.stringify({ ts: 't', type: 'user_message', text: `old log line, token ${CANARY.prompt} here` }) + '\n' +
    JSON.stringify({ ts: 't', tool: 'Bash', input: { command: `curl -u admin:${CANARY.bash} https://example.com/old` } }) + '\n');
  await runHook(box, 'stop', stopInput(box));
  const events = to('/cogmemai/extract-events');
  assert.equal(events.length, 1);
  const sent = readable(events[0]);
  assertNoCanary(sent, 'the flushed batch');
  assert.ok(sent.includes('old log line') && sent.includes('https://example.com/old'));
});

test('end to end: the precompact summary is scrubbed too', async () => {
  const box = sandbox();
  requests = [];
  await runHook(box, 'precompact', { session_id: SESSION, transcript_path: box.transcript, cwd: box.project });
  const summary = to('/cogmemai/session-summary');
  assert.equal(summary.length, 1);
  assertNoCanary(summary[0].body, 'the precompact summary');
  assert.ok(JSON.parse(summary[0].body).summary.includes('Please wire the publish step for the canary project'));
});

/**
 * Put a session marker, a topic index and a last user message in place, so
 * the next prompt takes the smart-recall path and has a topic to ask about.
 */
function primeSmartRecall(box) {
  mkdirSync(box.flagDir, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(box.flagDir, `session-${SESSION}`), JSON.stringify({ timestamp: now, session_id: SESSION, project_id: 'canary-project', last_smart_recall: 0, last_smart_topics: [] }));
  writeFileSync(join(box.flagDir, 'topics-canary-project.json'), JSON.stringify({ timestamp: now, topics: [{ subject: 'staging_deploy', keywords: ['staging', 'deploy', 'rotate'], count: 3, avg_importance: 8 }] }));
  writeFileSync(box.transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: `Rotate the staging deploy credential ${CANARY.recall} and then redeploy the canary project.` } }) + '\n');
}

test('end to end: the smart-recall query is the user message with secrets replaced', async () => {
  const box = sandbox();
  requests = [];
  primeSmartRecall(box);
  await runHook(box, 'context-reload', { session_id: SESSION, transcript_path: box.transcript, cwd: box.project, prompt: 'go ahead' });
  const recalls = to('/cogmemai/smart-recall');
  assert.equal(recalls.length, 1, 'smart recall asked once');
  assertNoCanary(recalls[0].body, 'the smart-recall query');
  const message = JSON.parse(recalls[0].body).message;
  assert.ok(message.includes('Rotate the staging deploy credential [redacted:github-token] and then redeploy the canary project.'), message);
});

/** A project with one commit, a tracked file changed to hold a canary, a new file holding another, and a cached intent. */
function reviewSandbox() {
  const box = sandbox();
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: box.project, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(box.project, 'settings.js'), 'export const region = "us-east-1";\nexport const retries = 3;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  writeFileSync(join(box.project, 'settings.js'), `export const region = "us-east-1";\nexport const deployToken = "${CANARY.diffTracked}";\nexport const retries = 5;\n`);
  writeFileSync(join(box.project, 'mailer.js'), `// mailer settings\nexport const host = "smtp.example.com";\nexport const smtpPassword = "${CANARY.diffUntracked}";\n`);
  mkdirSync(box.flagDir, { recursive: true });
  const id = basename(box.project).replace(/[^a-zA-Z0-9_-]/g, '_');
  writeFileSync(join(box.flagDir, `intent-${id}.md`), '# Intent\nKeep deployment settings in settings.js. NEVER commit credentials.\n');
  return box;
}

const haveGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

test('end to end: the intent review sends the diff with secrets replaced, not the lines dropped', { skip: !haveGit }, async () => {
  const box = reviewSandbox();
  requests = [];
  const run = await runHook(box, 'guard-review', { session_id: SESSION, cwd: box.project, stop_hook_active: false });
  const checks = to('/cogmemai/intent-check');
  assert.equal(checks.length, 1, 'the intent check was asked once; stderr: ' + run.stderr);
  for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
  const diff = JSON.parse(checks[0].body).diff;
  assert.ok(diff.includes('export const deployToken = "[redacted:github-token]";'), 'the tracked line is sent with its value replaced: ' + diff);
  assert.ok(diff.includes('export const smtpPassword = "[redacted:password]";'), 'the new file line is sent with its value replaced: ' + diff);
  assert.ok(diff.includes('export const retries = 5;'), 'the other changed lines are sent as they are');
  assert.ok(diff.includes('export const host = "smtp.example.com";'));
  // The local check read the real working tree and still reports the key.
  assert.match(run.stdout, /Possible secret added to tracked source: a GitHub token/);
});

test('end to end: with no repository, the review reads the scrubbed events log and still names the key', async () => {
  const box = sandbox();
  requests = [];
  mkdirSync(box.flagDir, { recursive: true });
  writeFileSync(join(box.flagDir, 'intent-canary-project.md'), '# Intent\nKeep billing settings in config/billing.js. NEVER commit credentials.\n');
  await captureTurn(box);
  const run = await runHook(box, 'guard-review', { session_id: SESSION, cwd: box.project, stop_hook_active: false });
  const checks = to('/cogmemai/intent-check');
  assert.equal(checks.length, 1, 'the intent check was asked once; stderr: ' + run.stderr);
  for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
  const diff = JSON.parse(checks[0].body).diff;
  assert.ok(diff.includes('+AWS_ACCESS_KEY_ID=[redacted:aws-access-key-id]'), diff);
  assert.ok(diff.includes('+export const currency = "usd";'), diff);
  assert.ok(diff.includes('+export const stripeKey = "[redacted:stripe-key]";'), diff);
  // The key is gone from the log, and the note about it is still raised from its marker.
  assert.match(run.stdout, /Possible secret added to tracked source: an AWS access key id/);
});

// The sends an assistant asks for, each driven through the built entry point.

test('end to end: migrate gate sends the team notes with secrets replaced', async () => {
  const box = sandbox();
  requests = [];
  const run = await runEntry(box, ['migrate', 'gate', 'Pilot workload', '--notes', `Rotated the staging database password: ${CANARY.notes} before the cutover window.`]);
  const checks = to('/cogmemai/intent-check');
  assert.equal(checks.length, 1, 'the gate asked once; stderr: ' + run.stderr);
  for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
  const work = JSON.parse(checks[0].body).work;
  assert.ok(work.includes('Migration phase: Pilot workload'), work);
  assert.ok(work.includes('Rotated the staging database password: [redacted:password] before the cutover window.'), work);
});

test('end to end: voice check sends the draft with secrets replaced', async () => {
  const box = sandbox();
  requests = [];
  mkdirSync(box.flagDir, { recursive: true });
  const sample = 'I built the first version in a weekend. It was ugly, but it worked, and that was the point. The server was cheap. We paid about twelve dollars a month for it, and nobody complained, which surprised me.';
  writeFileSync(join(box.flagDir, 'voice-global.json'), JSON.stringify({
    name: 'own voice', who: 'Tester', description: 'Plain, short sentences in the first person.', rules: [], metrics: measure(sample),
    scope: 'global', project_id: '', samples: [], learned_at: '', version: 'test',
  }));
  const draft = join(box.root, 'draft.md');
  writeFileSync(draft, `I moved the billing job to the new server on Tuesday. It took an hour, and the only surprise was the key. The restricted key is ${CANARY.draft} and I pasted it here by mistake. Nobody noticed, which says something about how we review drafts.`);
  const run = await runEntry(box, ['voice', 'check', draft]);
  const checks = to('/cogmemai/intent-check');
  assert.ok(checks.length >= 1, 'the draft was sent for review; stdout: ' + run.stdout + ' stderr: ' + run.stderr);
  for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
  const work = JSON.parse(checks[0].body).work;
  assert.ok(work.includes('I moved the billing job to the new server on Tuesday.'), work);
  assert.ok(work.includes('The restricted key is [redacted:stripe-key] and I pasted it here by mistake.'), work);
});

test('end to end: the guard_check and review_work tools send their text with secrets replaced', async () => {
  const box = sandbox();
  requests = [];
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const input =
    rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'scrub-test', version: '1' } }) +
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' +
    rpc(2, 'tools/call', { name: 'guard_check', arguments: { action: `git push https://${CANARY.action}@github.com/example/repo.git main`, context: `The user asked for a push with the token ${CANARY.action} today.` } }) +
    rpc(3, 'tools/call', { name: 'review_work', arguments: { work: `Wired the summariser and set ANTHROPIC_API_KEY=${CANARY.work} in the deploy script, then ran the suite.`, intent: `Ship the summariser. The key ${CANARY.work} must never be committed.` } });
  const done = (out, child) => {
    const ids = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).id; } catch { return null; } });
    if (ids.includes(2) && ids.includes(3)) child.stdin.end();
  };
  const run = await runEntry(box, [], input, {}, done);
  const guard = to('/cogmemai/guard-check');
  const review = to('/cogmemai/intent-check');
  assert.equal(guard.length, 1, 'guard_check reached the mock; stderr: ' + run.stderr);
  assert.equal(review.length, 1, 'review_work reached the mock; stderr: ' + run.stderr);
  for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
  const sentGuard = JSON.parse(guard[0].body);
  assert.ok(sentGuard.action.includes('git push https://') && sentGuard.action.includes('@github.com/example/repo.git main'), sentGuard.action);
  assert.ok(sentGuard.context.includes('The user asked for a push with the token [redacted:github-token] today.'), sentGuard.context);
  const sentReview = JSON.parse(review[0].body);
  assert.ok(sentReview.work.includes('Wired the summariser and set ANTHROPIC_API_KEY=[redacted:anthropic-key] in the deploy script, then ran the suite.'), sentReview.work);
  assert.ok(sentReview.intent.includes('Ship the summariser.') && sentReview.intent.includes('must never be committed.'), sentReview.intent);
});

/** Drive the stdio server with tool calls numbered from 2, and return once each has answered. */
async function callTools(box, calls) {
  const rpc = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
  const input =
    rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'scrub-test', version: '1' } }) +
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n' +
    calls.map(([name, args], i) => rpc(i + 2, 'tools/call', { name, arguments: args })).join('');
  const done = (out, child) => {
    const ids = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).id; } catch { return null; } });
    if (calls.every((_, i) => ids.includes(i + 2))) child.stdin.end();
  };
  return runEntry(box, [], input, {}, done);
}

test('end to end: the save_session_summary and extract_memories tools send their session text with secrets replaced', async () => {
  const box = sandbox();
  requests = [];
  const run = await callTools(box, [
    ['save_session_summary', { summary: `Rotated the CI token to ${CANARY.summary} and redeployed staging. Next: update the runbook.` }],
    ['extract_memories', {
      user_message: `Remember that the publish step reads ${CANARY.extract} from the registry config.`,
      assistant_response: `Noted. I set NPM_TOKEN=${CANARY.extract} in the deploy script.`,
      previous_context: `Earlier the user pasted ${CANARY.extract} into the chat.`,
    }],
  ]);
  const summaries = to('/cogmemai/session-summary');
  const extracts = to('/cogmemai/extract');
  assert.equal(summaries.length, 1, 'save_session_summary reached the mock; stderr: ' + run.stderr);
  assert.equal(extracts.length, 1, 'extract_memories reached the mock; stderr: ' + run.stderr);
  const summary = sentText(JSON.parse(summaries[0].body).summary);
  assertNoCanary(summary, 'the summary sent by save_session_summary');
  assert.equal(summary, 'Rotated the CI token to [redacted:github-token] and redeployed staging. Next: update the runbook.');
  const extract = JSON.parse(extracts[0].body);
  for (const field of ['user_message', 'assistant_response', 'previous_context']) {
    assertNoCanary(String(sentText(extract[field])), `${field} sent by extract_memories`);
  }
  assert.equal(sentText(extract.user_message), 'Remember that the publish step reads [redacted:npm-token] from the registry config.');
  assert.equal(sentText(extract.assistant_response), 'Noted. I set NPM_TOKEN=[redacted:npm-token] in the deploy script.');
  assert.equal(sentText(extract.previous_context), 'Earlier the user pasted [redacted:npm-token] into the chat.');
});

test('end to end: a memory saved on purpose is stored exactly as it was written', async () => {
  const box = sandbox();
  requests = [];
  const content = `The deploy token for the canary project is ${KEPT} and DB_PASSWORD=${FAKE.password} on staging.`;
  const run = await callTools(box, [
    ['save_memory', { content, subject: 'canary_deploy_token', memory_type: 'context', category: 'ops', importance: 5, scope: 'project' }],
  ]);
  const stores = to('/cogmemai/store');
  assert.equal(stores.length, 1, 'save_memory reached the mock; stderr: ' + run.stderr);
  assert.equal(sentText(JSON.parse(stores[0].body).content), content);
});

test('end to end: COGMEMAI_INTENT_REVIEW=off sends no diff and the local checks still run', { skip: !haveGit }, async () => {
  for (const value of ['off', 'OFF', '0', 'false', 'No']) {
    const box = reviewSandbox();
    requests = [];
    const run = await runHook(box, 'guard-review', { session_id: SESSION, cwd: box.project, stop_hook_active: false }, { COGMEMAI_INTENT_REVIEW: value });
    assert.equal(to('/cogmemai/intent-check').length, 0, `no intent check with COGMEMAI_INTENT_REVIEW=${value}`);
    for (const r of requests) assertNoCanary(r.body, `the body sent to ${r.path}`);
    assert.match(run.stdout, /Possible secret added to tracked source: a GitHub token/, 'the local secrets check still ran');
  }
});

test('end to end: COGMEMAI_CAPTURE=off records nothing and uploads nothing', async () => {
  for (const value of ['off', 'OFF', '0', 'false', 'No']) {
    const box = sandbox();
    requests = [];
    const env = { COGMEMAI_CAPTURE: value };
    await captureTurn(box, env);
    assert.ok(!existsSync(eventsFile(box)), `no events log on disk with COGMEMAI_CAPTURE=${value}`);
    await runHook(box, 'stop', stopInput(box), env);
    await runHook(box, 'precompact', { session_id: SESSION, transcript_path: box.transcript, cwd: box.project }, env);
    for (const path of ['/cogmemai/extract-events', '/cogmemai/extract', '/cogmemai/session-summary', '/cogmemai/store']) {
      assert.equal(to(path).length, 0, `no request to ${path} with COGMEMAI_CAPTURE=${value}`);
    }
    for (const r of requests) assertNoCanary(readable(r), `the body sent to ${r.path}`);
  }
});

test('end to end: COGMEMAI_CAPTURE=off removes a log left by an earlier run without sending it', async () => {
  const box = sandbox();
  requests = [];
  await captureTurn(box);
  assert.ok(existsSync(eventsFile(box)));
  await runHook(box, 'stop', stopInput(box), { COGMEMAI_CAPTURE: 'off' });
  assert.ok(!existsSync(eventsFile(box)), 'the leftover log is removed');
  assert.equal(to('/cogmemai/extract-events').length, 0);
});

test('end to end: the switches are also read from the cogmemai entry in ~/.claude.json', async () => {
  const box = sandbox();
  requests = [];
  writeFileSync(join(box.home, '.claude.json'), JSON.stringify({ mcpServers: { cogmemai: { env: { COGMEMAI_API_KEY: 'cm_test_0000', COGMEMAI_CAPTURE: 'off' } } } }));
  await captureTurn(box, { COGMEMAI_API_KEY: undefined });
  await runHook(box, 'stop', stopInput(box), { COGMEMAI_API_KEY: undefined });
  assert.ok(!existsSync(eventsFile(box)));
  assert.equal(posts().length, 0, 'no uploads when the server entry says capture is off');
});

async function everyHook(box, env) {
  await runHook(box, 'sessionstart', { session_id: SESSION, cwd: box.project }, env);
  await captureTurn(box, env);
  // A second prompt in the same session takes the smart-recall path.
  await runHook(box, 'context-reload', { session_id: SESSION, transcript_path: box.transcript, cwd: box.project, prompt: `And rotate ${CANARY.prompt} afterwards.` }, env);
  await runHook(box, 'guard-review', { session_id: SESSION, cwd: box.project, stop_hook_active: false }, env);
  await runHook(box, 'stop', stopInput(box), env);
  await runHook(box, 'precompact', { session_id: SESSION, transcript_path: box.transcript, cwd: box.project }, env);
}

test('end to end: local mode makes no request at all and records nothing, key or no key', { skip: !haveGit }, async () => {
  // A key is configured, as the setup wizard does for local mode.
  const box = reviewSandbox();
  requests = [];
  await everyHook(box, { COGMEMAI_MODE: 'local' });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [], 'local mode with a key in the environment');
  assert.ok(!existsSync(eventsFile(box)), 'no events log in local mode');

  // Markers and a topic index left by earlier cloud use must not reopen the smart-recall path.
  const boxPrimed = sandbox();
  requests = [];
  primeSmartRecall(boxPrimed);
  await runHook(boxPrimed, 'context-reload', { session_id: SESSION, transcript_path: boxPrimed.transcript, cwd: boxPrimed.project, prompt: 'go ahead' }, { COGMEMAI_MODE: 'local' });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [], 'local mode with a primed smart recall');

  // The mode and the key both come from ~/.claude.json, which is all a hook has to go on.
  const box2 = reviewSandbox();
  requests = [];
  writeFileSync(join(box2.home, '.claude.json'), JSON.stringify({ mcpServers: { cogmemai: { env: { COGMEMAI_API_KEY: 'cm_test_0000', COGMEMAI_MODE: 'local' } } } }));
  await everyHook(box2, { COGMEMAI_API_KEY: undefined });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [], 'local mode read from ~/.claude.json');
  assert.ok(!existsSync(eventsFile(box2)));

  // No key anywhere resolves to local as well.
  const box3 = reviewSandbox();
  requests = [];
  await everyHook(box3, { COGMEMAI_API_KEY: undefined });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [], 'no key');
  assert.ok(!existsSync(eventsFile(box3)), 'no events log without a key');
});

test('end to end: hybrid and cloud modes still upload', async () => {
  for (const mode of ['hybrid', 'cloud']) {
    const box = sandbox();
    requests = [];
    await captureTurn(box, { COGMEMAI_MODE: mode });
    await runHook(box, 'stop', stopInput(box), { COGMEMAI_MODE: mode });
    assert.equal(to('/cogmemai/extract-events').length, 1, mode);
    assert.equal(to('/cogmemai/session-summary').length, 1, mode);
    assert.equal(to('/cogmemai/extract').length, 1, mode);
    for (const r of requests) assertNoCanary(readable(r), `${mode}: the body sent to ${r.path}`);
  }
});

test('end to end: a failed flush keeps the log for one more try, then removes it', async () => {
  const box = sandbox();
  requests = [];
  failPaths.add('/cogmemai/extract-events');
  try {
    await captureTurn(box);
    await runHook(box, 'stop', stopInput(box));
    assert.ok(existsSync(eventsFile(box)), 'kept after the first failure');
    assert.ok(existsSync(eventsFile(box) + '.retry'), 'and marked for one retry');
    // The summary was saved, so its 15 minute cooldown flag would stop the next run short.
    for (const f of readdirSync(box.flagDir)) if (f.startsWith('summary-')) writeFileSync(join(box.flagDir, f), JSON.stringify({ timestamp: 0 }));
    await runHook(box, 'stop', stopInput(box));
    assert.equal(to('/cogmemai/extract-events').length, 2, 'tried twice');
    assert.ok(!existsSync(eventsFile(box)), 'removed after the second failure');
    assert.ok(!existsSync(eventsFile(box) + '.retry'));
  } finally {
    failPaths.delete('/cogmemai/extract-events');
  }
});

test('end to end: the Stop hook removes events logs older than 24 hours and nothing else', async () => {
  const box = sandbox();
  requests = [];
  mkdirSync(box.flagDir, { recursive: true });
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  const stale = join(box.flagDir, 'events-some-old-session.jsonl');
  const staleRetry = stale + '.retry';
  const fresh = join(box.flagDir, 'events-another-session.jsonl');
  const other = join(box.flagDir, 'guard-rules-global.json');
  for (const f of [stale, staleRetry, fresh, other]) writeFileSync(f, '{"ts":"t","type":"user_message","text":"x"}\n');
  for (const f of [stale, staleRetry, other]) utimesSync(f, old, old);
  // stop_hook_active returns before any upload; the cleanup still runs.
  await runHook(box, 'stop', { ...stopInput(box), stop_hook_active: true });
  assert.ok(!existsSync(stale), 'the stale log is removed');
  assert.ok(!existsSync(staleRetry), 'and its retry marker');
  assert.ok(existsSync(fresh), 'a recent log stays');
  assert.ok(existsSync(other), 'a file that is not an events log stays, whatever its age');
  assert.equal(posts().length, 0);
});
