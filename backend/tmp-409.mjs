import mysql from 'mysql2/promise';

const db = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: 'root', database: 'poms_verify' });
const [idx] = await db.query('SHOW INDEX FROM products');
console.log('unique indexes:', [...new Set(idx.filter((i) => i.Non_unique === 0).map((i) => i.Key_name))].join(', '));
console.log('unique cols:', idx.filter((i) => i.Non_unique === 0).map((i) => `${i.Key_name}.${i.Column_name}`).join(', '));
const [prev] = await db.query("SELECT id, sku, barcode, product_serial, name, section_id FROM products WHERE sku LIKE 'VERIFY-%'");
console.log('previous verify products:', JSON.stringify(prev));
const [[sec]] = await db.query("SELECT id FROM sections WHERE status='active' LIMIT 1");
const [[brand]] = await db.query('SELECT id FROM brands LIMIT 1');

const res = await fetch('http://127.0.0.1:5055/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'admin@bsc.local', password: 'Admin@123' }),
});
const token = (await res.json()).accessToken;

const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
const body = {
  name: 'Diag Shirt ' + rand, sku: 'DIAG-' + rand, brandId: brand.id, sectionId: sec.id,
  purchasePrice: 500, sellingPrice: 800, hsnSac: '6205', gender: 'men',
  colourIds: [], sizeIds: [], attributes: {},
};
const r = await fetch('http://127.0.0.1:5055/api/products', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
});
const payload = await r.json();
console.log(`POST /api/products -> ${r.status}`);
console.log(JSON.stringify(payload).slice(0, 600));
await db.end();
