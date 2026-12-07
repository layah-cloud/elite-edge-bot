// Blueprint video course access on layahheilpern.digital for VIP members.
// The site lets a logged in user watch /blueprint-course/ if they bought the
// Blueprint OR their account has user meta ee_vip = "1". This module sets and
// clears that flag through the WooCommerce REST API.
//
// Grant: when a VIP DMs their email (find or create the site account, flag it).
// Revoke: when the CRM row stops being active/pending (left the group, removed,
// archived by hand). A sync runs on leave and every 30 minutes.

const { pool } = require('./db');

const WC_URL = (process.env.WC_URL || 'https://layahheilpern.digital').replace(/\/$/, '');
const WC_KEY = process.env.WC_KEY;
const WC_SECRET = process.env.WC_SECRET;
const COURSE_URL = `${WC_URL}/blueprint-course/`;
const VIP_META = 'ee_vip';

function enabled() {
  return Boolean(WC_KEY && WC_SECRET);
}

async function wc(method, pathAndQuery, body) {
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${WC_URL}/wp-json/wc/v3${pathAndQuery}${sep}consumer_key=${encodeURIComponent(WC_KEY)}&consumer_secret=${encodeURIComponent(WC_SECRET)}`;
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'elite-edge-bot' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const msg = (data && data.message) || String(text).slice(0, 200);
    throw new Error(`WC ${method} ${pathAndQuery} ${res.status}: ${msg}`);
  }
  return data;
}

async function initSiteAccessTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS site_access (
      member_id INTEGER PRIMARY KEY,
      email VARCHAR(255) NOT NULL,
      wc_customer_id INTEGER,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      granted_at TIMESTAMP DEFAULT NOW(),
      revoked_at TIMESTAMP
    )
  `);
}

async function findCustomer(email) {
  const list = await wc('GET', `/customers?email=${encodeURIComponent(email)}&role=all`);
  return Array.isArray(list) && list.length ? list[0] : null;
}

async function setFlag(customerId, on) {
  return wc('PUT', `/customers/${customerId}`, {
    meta_data: [{ key: VIP_META, value: on ? '1' : '0' }],
  });
}

// Returns { created: bool } on success. Throws on API failure.
async function grantVip(memberId, email, fullName) {
  let customer = await findCustomer(email);
  let created = false;
  if (!customer) {
    const parts = String(fullName || '').trim().split(/\s+/);
    // No password given: WooCommerce generates one and emails a "set your password" link.
    customer = await wc('POST', '/customers', {
      email,
      first_name: parts[0] || '',
      last_name: parts.slice(1).join(' '),
      meta_data: [{ key: VIP_META, value: '1' }],
    });
    created = true;
  } else {
    await setFlag(customer.id, true);
  }
  await pool.query(
    `INSERT INTO site_access (member_id, email, wc_customer_id, active, granted_at, revoked_at)
     VALUES ($1, $2, $3, TRUE, NOW(), NULL)
     ON CONFLICT (member_id) DO UPDATE
       SET email = EXCLUDED.email, wc_customer_id = EXCLUDED.wc_customer_id,
           active = TRUE, granted_at = NOW(), revoked_at = NULL`,
    [memberId, email, customer.id]
  );
  console.log(`[SITE] VIP access ON for member ${memberId} ${email} (wc ${customer.id}, ${created ? 'new account' : 'existing account'})`);
  return { created };
}

// Make the site flag match the CRM status for one member, or for everyone.
async function syncAccess(memberId) {
  if (!enabled()) return;
  const params = [];
  let where = '';
  if (memberId) { params.push(memberId); where = 'WHERE sa.member_id = $1'; }
  const { rows } = await pool.query(
    `SELECT sa.member_id, sa.email, sa.wc_customer_id, sa.active, m.status
       FROM site_access sa LEFT JOIN members m ON m.id = sa.member_id ${where}`,
    params
  );
  for (const r of rows) {
    const shouldHave = r.status === 'active' || r.status === 'pending';
    if (shouldHave === r.active || !r.wc_customer_id) continue;
    try {
      await setFlag(r.wc_customer_id, shouldHave);
      await pool.query(
        `UPDATE site_access SET active = $1, revoked_at = ${shouldHave ? 'NULL' : 'NOW()'} WHERE member_id = $2`,
        [shouldHave, r.member_id]
      );
      console.log(`[SITE] VIP access ${shouldHave ? 'ON' : 'OFF'} for member ${r.member_id} ${r.email} (CRM status ${r.status})`);
    } catch (e) {
      console.error(`[SITE ERROR] sync member ${r.member_id}:`, e.message);
    }
  }
}

// Startup check that the key works (read only).
async function checkKey() {
  const list = await wc('GET', '/customers?per_page=1&role=all');
  return Array.isArray(list);
}

module.exports = { enabled, checkKey, initSiteAccessTable, grantVip, syncAccess, COURSE_URL };
