// Temporary diagnostic: reports which env files define DB settings and whether
// each one can actually connect. Never prints passwords.
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const dir = process.cwd();
for (const f of ['.env', '.env.production']) {
  const p = path.join(dir, f);
  if (!fs.existsSync(p)) {
    console.log(`--- ${f}: MISSING`);
    continue;
  }
  const parsed = dotenv.parse(fs.readFileSync(p));
  const keys = Object.keys(parsed);
  const dbKeys = keys.filter((k) => /^(DB_|DATABASE_URL|MYSQL|DB\b)/i.test(k));
  console.log(`--- ${f}: ${keys.length} keys total`);
  console.log(`    db keys: ${dbKeys.join(', ') || '(none)'}`);
  const cfg = {
    host: parsed.DB_HOST,
    port: Number(parsed.DB_PORT || 3306),
    user: parsed.DB_USER,
    password: parsed.DB_PASSWORD,
    database: parsed.DB_NAME,
    connectTimeout: 5000,
  };
  console.log(`    host=${cfg.host} port=${cfg.port} user=${cfg.user} db=${cfg.database} passLen=${(cfg.password || '').length}`);
  if (!cfg.host || !cfg.user || !cfg.database) {
    console.log('    SKIP: incomplete DB_* settings');
    continue;
  }
  try {
    const c = await mysql.createConnection(cfg);
    const [v] = await c.query('SELECT VERSION() AS v');
    const [t] = await c.query('SHOW TABLES');
    console.log(`    CONNECT OK  version=${v[0].v}  tables=${t.length}`);
    if (t.length) {
      const names = t.map((row) => Object.values(row)[0]);
      console.log(`    has purchase_orders=${names.includes('purchase_orders')} products=${names.includes('products')} users=${names.includes('users')}`);
    }
    await c.end();
  } catch (e) {
    console.log(`    CONNECT FAIL ${e.code || ''} ${e.errno || ''} :: ${String(e.message).slice(0, 140)}`);
  }
}
