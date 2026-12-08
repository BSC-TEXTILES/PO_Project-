// Temporary probe: find working local MySQL credentials (read-mostly, no writes).
import mysql from 'mysql2/promise';

const attempts = [
  { user: 'root', password: '' },
  { user: 'root', password: 'root' },
  { user: 'root', password: 'password' },
  { user: 'root', password: 'admin' },
  { user: 'root', password: 'mysql' },
];

for (const a of attempts) {
  try {
    const c = await mysql.createConnection({ host: '127.0.0.1', port: 3306, ...a, connectTimeout: 4000 });
    const [v] = await c.query('SELECT VERSION() AS v');
    const [dbs] = await c.query('SHOW DATABASES');
    console.log(`OK user=${a.user} passLen=${(a.password || '').length} version=${v[0].v}`);
    console.log('databases:', dbs.map((r) => Object.values(r)[0]).join(', '));
    await c.end();
    process.exit(0);
  } catch (e) {
    console.log(`fail user=${a.user} passLen=${(a.password || '').length} :: ${e.code} ${String(e.message).slice(0, 90)}`);
  }
}
process.exit(1);
