// Temporary verification setup: builds a throwaway database (poms_verify) from the
// project's own migrations so the API can be exercised for real. Never touches
// any existing database.
import fs from 'node:fs/promises';
import path from 'node:path';
import mysql from 'mysql2/promise';

const DB = 'poms_verify';
const dir = path.join(process.cwd(), 'database', 'mysql');

const admin = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: 'root', multipleStatements: true });
await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
await admin.query(`CREATE DATABASE \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);

const conn = await mysql.createConnection({
  host: '127.0.0.1', port: 3306, user: 'root', password: 'root', database: DB, multipleStatements: true,
});

const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
for (const f of files) {
  const sql = await fs.readFile(path.join(dir, f), 'utf8');
  try {
    await conn.query(sql);
    console.log(`OK   ${f}`);
  } catch (e) {
    console.log(`FAIL ${f} :: ${e.code || ''} ${String(e.message).slice(0, 200)}`);
  }
}

const [tables] = await conn.query('SHOW TABLES');
console.log(`tables=${tables.length}`);
const names = tables.map((t) => Object.values(t)[0]);
for (const t of ['users', 'roles', 'permissions', 'purchase_orders', 'purchase_order_items', 'products', 'settings', 'divisions', 'departments', 'sections', 'suppliers', 'brands', 'colours', 'sizes']) {
  if (!names.includes(t)) console.log(`MISSING TABLE: ${t}`);
}
const [u] = await conn.query('SELECT COUNT(*) AS c FROM users').catch(() => [[{ c: -1 }]]);
console.log('users rows =', u[0].c);
await conn.end();
await admin.end();
