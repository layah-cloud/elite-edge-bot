const TelegramBot = require('node-telegram-bot-api');
const { google } = require('googleapis');
const path = require('path');
const { pool } = require('./db');
const siteAccess = require('./site_access');

const CRYPTO_BIBLE_PATH = path.join(__dirname, 'crypto_bible.pdf');
const DCA_COURSE_PATH = path.join(__dirname, 'dca_course.pdf');
const EXIT_STRATEGY_PATH = path.join(__dirname, 'exit_strategy.pdf');
const TIME_BOTTOM_PATH = path.join(__dirname, 'time_the_bottom.pdf');
const STREAM_DCA_PATH = path.join(__dirname, 'stream_dca_breakdown.mp3');
const STREAM_EXIT_PATH = path.join(__dirname, 'stream_exit_strategy.mp3');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const GROUP_ID = process.env.TELEGRAM_GROUP_ID; // VIP broadcast channel
const CONNECTED_CHAT_ID = process.env.CONNECTED_CHAT_ID; // Connected discussion supergroup
const NOTIFY_CHAT_ID = process.env.NOTIFY_CHAT_ID; // @EECryptoTrade account ID for DM notifications

// Build set of monitored chat IDs
function getMonitoredIds() {
  const ids = new Set();
  if (GROUP_ID) ids.add(GROUP_ID);
  if (CONNECTED_CHAT_ID) ids.add(CONNECTED_CHAT_ID);
  return ids;
}

function isMonitoredChat(chatId) {
  const ids = getMonitoredIds();
  if (ids.size === 0) return true; // No filter = monitor all
  return ids.has(String(chatId));
}

// Previously we filtered join/leave events to the VIP channel only to prevent
// duplicate pending rows. That filter is no longer needed — the race-safe
// INSERT ... WHERE NOT EXISTS in handleNewMember now handles dedupe cleanly.
// Filtering to channel-only was dropping legitimate joins whose chat_member
// event only fired on the discussion group (e.g. Antwon, Apr 23).
// Accept join/leave events from any monitored chat now.
function isJoinLeaveChat(chatId) {
  return isMonitoredChat(chatId);
}

async function startBot() {
  if (!TOKEN) {
    console.log('No TELEGRAM_BOT_TOKEN set — bot disabled');
    return null;
  }

  const ALLOWED_UPDATES = ['message', 'chat_member', 'my_chat_member', 'channel_post', 'chat_join_request'];

  // CRITICAL: Explicitly tell Telegram which update types to send us BEFORE starting polling.
  // node-telegram-bot-api serializes arrays incorrectly for Telegram's API.
  // We must call getUpdates with a properly JSON-encoded allowed_updates string.
  const https = require('https');

  function apiCall(method, queryParams = {}) {
    const params = new URLSearchParams(queryParams);
    const url = `https://api.telegram.org/bot${TOKEN}/${method}?${params}`;
    return new Promise((resolve, reject) => {
      https.get(url, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, raw: data }); }
        });
      }).on('error', reject);
    });
  }

  // Wait a few seconds for old instance to fully stop (Railway deploy overlap)
  console.log('[INIT] Waiting 5s for old instance to stop...');
  await new Promise(r => setTimeout(r, 5000));

  try {
    // Clear any stale webhook
    const wh = await apiCall('deleteWebhook', { drop_pending_updates: 'false' });
    console.log('[INIT] deleteWebhook:', JSON.stringify(wh));

    // Retry getUpdates up to 3 times to register allowed_updates
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await apiCall('getUpdates', {
        allowed_updates: JSON.stringify(ALLOWED_UPDATES),
        limit: '0',
        timeout: '0'
      });
      console.log(`[INIT] getUpdates attempt ${attempt}:`, JSON.stringify(result));
      if (result.ok) {
        console.log('[INIT] allowed_updates registered successfully:', JSON.stringify(ALLOWED_UPDATES));
        break;
      }
      if (result.error_code === 409) {
        console.log(`[INIT] 409 conflict (old instance still polling) — retrying in 5s...`);
        await new Promise(r => setTimeout(r, 5000));
      } else {
        break; // Other error, don't retry
      }
    }
  } catch (err) {
    console.error('[INIT] Failed to set allowed_updates:', err.message);
  }

  // Start polling WITHOUT autoStart so we can apply the processUpdate monkey-patch first
  // IMPORTANT: allowed_updates must be a JSON string, NOT an array.
  // node-telegram-bot-api uses qs library which serializes arrays as allowed_updates[0]=x
  // but Telegram API expects allowed_updates=["x","y"] (JSON-encoded string).
  const bot = new TelegramBot(TOKEN, {
    polling: {
      autoStart: false,
      params: {
        allowed_updates: JSON.stringify(ALLOWED_UPDATES)
      }
    }
  });
  console.log('Telegram bot started — monitoring for new members (message + chat_member + channel events)...');

  // Blueprint video course access on the website (VIP flag on their site account)
  if (siteAccess.enabled()) {
    try {
      await siteAccess.initSiteAccessTable();
      console.log('[SITE] Blueprint course access enabled:', siteAccess.COURSE_URL);
      siteAccess.checkKey().then(ok => console.log(`[SITE] WooCommerce key check: ${ok ? 'OK' : 'unexpected reply'}`)).catch(e => console.error('[SITE ERROR] WooCommerce key check FAILED:', e.message));
      setInterval(() => { siteAccess.syncAccess().catch(e => console.error('[SITE ERROR] sync:', e.message)); }, 30 * 60 * 1000);
      siteAccess.syncAccess().catch(e => console.error('[SITE ERROR] sync:', e.message));
    } catch (e) { console.error('[SITE ERROR] init:', e.message); }
  } else {
    console.log('[SITE] Blueprint course access disabled — missing WC_KEY / WC_SECRET');
  }
  console.log(`GROUP_ID (channel): ${GROUP_ID || 'NOT SET'}`);
  console.log(`CONNECTED_CHAT_ID (supergroup): ${CONNECTED_CHAT_ID || 'NOT SET'}`);
  console.log(`NOTIFY_CHAT_ID: ${NOTIFY_CHAT_ID || 'NOT SET (no DM notifications)'}`);
  console.log(`Monitoring chat IDs: ${[...getMonitoredIds()].join(', ') || 'ALL (no filter)'}`);

  // ── RAW UPDATE HANDLER — catches chat_member events the library might miss ──
  bot.on('raw_event', (update) => {
    // Log ALL raw updates for debugging
    if (update.chat_member) {
      console.log(`[RAW chat_member] Chat: ${update.chat_member.chat.id} (${update.chat_member.chat.title || 'unknown'})`);
      const oldStatus = update.chat_member.old_chat_member?.status;
      const newStatus = update.chat_member.new_chat_member?.status;
      const user = update.chat_member.new_chat_member?.user;
      console.log(`[RAW chat_member] ${user?.first_name} ${user?.last_name || ''}: ${oldStatus} → ${newStatus}`);
    }
    if (update.my_chat_member) {
      console.log(`[RAW my_chat_member] Chat: ${update.my_chat_member.chat.id} (${update.my_chat_member.chat.title || 'unknown'})`);
    }
  });

  // ── Shared helper: handle a new member joining ──
  async function handleNewMember(tgId, tgUsername, fullName) {
    // Check if already exists by telegram_id
    const existing = await pool.query(
      'SELECT id, status FROM members WHERE telegram_id = $1',
      [tgId]
    );

    if (existing.rows.length > 0) {
      if (existing.rows[0].status === 'archived') {
        await pool.query(
          `UPDATE members SET status='pending', archived_reason=NULL, archived_date=NULL,
           notes='Re-joined group — reactivated from archive', join_date=CURRENT_DATE WHERE id=$1`,
          [existing.rows[0].id]
        );
        console.log(`[REACTIVATED] ${fullName} (${tgId}) was archived — moved back to Pending`);
        if (NOTIFY_CHAT_ID) {
          try {
            await bot.sendMessage(NOTIFY_CHAT_ID, `\u{1F504} Returning member re-joined the group!\n\nName: ${fullName}\nUsername: ${tgUsername || 'No username'}\nTelegram ID: ${tgId}\n\nMoved back to Pending on CRM.`);
          } catch (e) { console.error('[NOTIFY ERROR]', e.message); }
        }
      } else {
        console.log(`[EXISTS] ${fullName} (${tgId}) already exists with status: ${existing.rows[0].status} — notifying`);
        if (NOTIFY_CHAT_ID) {
          try {
            await bot.sendMessage(NOTIFY_CHAT_ID, `\u{1F44B} Existing member re-joined the group!\n\nName: ${fullName}\nUsername: ${tgUsername || 'No username'}\nTelegram ID: ${tgId}\nCRM Status: ${existing.rows[0].status}\n\nNo CRM changes made — they already exist.`);
          } catch (e) { console.error('[NOTIFY ERROR]', e.message); }
        }
      }
      return;
    }

    // Check by username/name across both columns (handles swapped fields from bulk imports).
    // Case-insensitive AND whitespace-normalised search so "Kalem Mc Quillan" matches
    // CRM "Kalem McQuillan" — Telegram lets users put spaces inside surnames.
    if (tgUsername || fullName) {
      let existingByMatch = { rows: [] };
      if (tgUsername) {
        existingByMatch = await pool.query(
          `SELECT id, status FROM members
           WHERE REPLACE(LOWER(telegram_username), ' ', '') = REPLACE(LOWER($1), ' ', '')
              OR REPLACE(LOWER(full_name), ' ', '') = REPLACE(LOWER($1), ' ', '')`,
          [tgUsername]
        );
      }
      if (existingByMatch.rows.length === 0 && fullName) {
        existingByMatch = await pool.query(
          `SELECT id, status FROM members
           WHERE REPLACE(LOWER(full_name), ' ', '') = REPLACE(LOWER($1), ' ', '')
              OR REPLACE(LOWER(telegram_username), ' ', '') = REPLACE(LOWER($1), ' ', '')`,
          [fullName]
        );
      }

      if (existingByMatch.rows.length > 0) {
        const row = existingByMatch.rows[0];
        if (row.status === 'archived') {
          await pool.query(
            `UPDATE members SET telegram_id=$1::varchar, status='pending', archived_reason=NULL, archived_date=NULL,
             notes='Re-joined group — reactivated from archive', join_date=CURRENT_DATE WHERE id=$2`,
            [tgId, row.id]
          );
          console.log(`[REACTIVATED BY MATCH] ${fullName} (${tgUsername}) — moved back to Pending`);
        } else {
          await pool.query(
            'UPDATE members SET telegram_id=$1::varchar WHERE id=$2',
            [tgId, row.id]
          );
          console.log(`[UPDATED] ${fullName} (${tgUsername}) — added telegram_id ${tgId}`);
          if (NOTIFY_CHAT_ID) {
            try {
              await bot.sendMessage(NOTIFY_CHAT_ID, `\u{1F44B} Existing member re-joined the group!\n\nName: ${fullName}\nUsername: ${tgUsername || 'No username'}\nTelegram ID: ${tgId}\nCRM Status: ${row.status}\n\nTelegram ID updated on CRM.`);
            } catch (e) { console.error('[NOTIFY ERROR]', e.message); }
          }
        }
        return;
      }
    }

    // Brand new member — use WHERE NOT EXISTS to avoid race-condition duplicates
    // (same member joining VIP + discussion group fires two events at once).
    // Explicit $2::varchar cast — without it, pg-node infers `text` and Postgres
    // rejects "inconsistent types deduced for parameter $2" because telegram_id is varchar.
    const insertResult = await pool.query(
      `INSERT INTO members (telegram_username, telegram_id, full_name, join_date, status, notes)
       SELECT $1::varchar, $2::varchar, $3::varchar, CURRENT_DATE, 'pending', 'Auto-detected by bot'
       WHERE NOT EXISTS (SELECT 1 FROM members WHERE telegram_id = $2::varchar)
       RETURNING id`,
      [tgUsername, tgId, fullName]
    );
    if (insertResult.rows.length === 0) {
      console.log(`[SKIP DUPLICATE] ${fullName} (${tgId}) was just inserted by a concurrent event — skipping`);
      return;
    }

    console.log(`[ADDED] New member: ${fullName} (${tgUsername || tgId}) — added to Pending`);

    // Send DM notification
    if (NOTIFY_CHAT_ID) {
      try {
        const notifyMsg = `\u{1F195} New member joined the group!\n\nName: ${fullName}\nUsername: ${tgUsername || 'No username'}\nTelegram ID: ${tgId}\n\nAdded to Pending on CRM.`;
        await bot.sendMessage(NOTIFY_CHAT_ID, notifyMsg);
        console.log(`[NOTIFIED] Sent DM to ${NOTIFY_CHAT_ID} about ${fullName}`);
      } catch (notifyErr) {
        console.error(`[NOTIFY ERROR] Could not DM ${NOTIFY_CHAT_ID}:`, notifyErr.message);
      }
    }
  }

  // ── Shared helper: handle a member leaving ──
  // removedBy: { id, firstName, username } — the person who triggered the removal
  // If removedBy.id === tgId, the member left on their own
  async function handleMemberLeft(tgId, fullName, removedBy, tgUsername) {
    let existing = await pool.query(
      'SELECT id, status FROM members WHERE telegram_id = $1',
      [tgId]
    );

    // Also try by username if not found by ID
    if (existing.rows.length === 0 && tgUsername) {
      existing = await pool.query(
        'SELECT id, status FROM members WHERE telegram_username = $1',
        [tgUsername]
      );
    }

    if (existing.rows.length > 0 && existing.rows[0].status !== 'archived') {
      let reason;
      if (removedBy && String(removedBy.id) !== String(tgId)) {
        const adminName = removedBy.username ? `@${removedBy.username}` : removedBy.firstName;
        reason = `Removed by admin (${adminName})`;
      } else {
        reason = 'Left group themselves';
      }

      await pool.query(
        `UPDATE members SET status='archived', archived_reason=$1, archived_date=CURRENT_DATE WHERE id=$2`,
        [reason, existing.rows[0].id]
      );
      console.log(`[ARCHIVED] ${fullName} (${tgId}) — ${reason}`);

      // Switch off their Blueprint video course access on the website
      siteAccess.syncAccess(existing.rows[0].id).catch(e => console.error('[SITE ERROR] leave sync:', e.message));

      // Notify @EECryptoTrade
      if (NOTIFY_CHAT_ID) {
        try {
          const emoji = reason.startsWith('Removed') ? '🚫' : '👋';
          await bot.sendMessage(NOTIFY_CHAT_ID, `${emoji} Member left the group!\n\nName: ${fullName}\nTelegram ID: ${tgId}\nReason: ${reason}\n\nMoved to Removed on CRM.`);
        } catch (e) { console.error('[NOTIFY ERROR]', e.message); }
      }
    }
  }

  // /getid command — DM the bot to get your Telegram user ID
  bot.onText(/\/getid/, (msg) => {
    bot.sendMessage(msg.chat.id, `Your chat ID: ${msg.chat.id}\nYour user ID: ${msg.from.id}`);
  });

  // ── Google Drive DeFi Course Sharing ──
  // Members DM the bot with their email to receive view-only access to the DeFi course folder
  const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
  const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
  const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;
  const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID;

  let driveClient = null;
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REFRESH_TOKEN && GOOGLE_DRIVE_FOLDER_ID) {
    const oauth2Client = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET);
    oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });
    driveClient = google.drive({ version: 'v3', auth: oauth2Client });
    console.log('[DRIVE] Google Drive sharing enabled — folder:', GOOGLE_DRIVE_FOLDER_ID);
  } else {
    console.log('[DRIVE] Google Drive sharing disabled — missing env vars');
  }

  // Handle DMs with email addresses — share DeFi course folder
  bot.onText(/^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/, async (msg) => {
    // Only respond to DMs (private chats), not group messages
    if (msg.chat.type !== 'private') return;

    const email = msg.text.trim().toLowerCase();
    const tgId = String(msg.from.id);
    const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');

    console.log(`[DRIVE] Email received from ${fullName} (${tgId}): ${email}`);

    try {
      const tgUsername = msg.from.username ? `@${msg.from.username}` : null;
      const firstName = (msg.from.first_name || '').trim();

      // Try in order: telegram_id → telegram_username → exact full_name → first-name prefix
      // (covers manually-added members whose CRM row has only full_name set).
      let match = null;
      let matchedBy = null;

      const r1 = await pool.query(
        "SELECT id, status, full_name, telegram_id, telegram_username FROM members WHERE telegram_id = $1",
        [tgId]
      );
      if (r1.rows.length > 0) { match = r1.rows[0]; matchedBy = 'telegram_id'; }

      if (!match && tgUsername) {
        const r2 = await pool.query(
          "SELECT id, status, full_name, telegram_id, telegram_username FROM members WHERE LOWER(telegram_username) = LOWER($1)",
          [tgUsername]
        );
        if (r2.rows.length > 0) { match = r2.rows[0]; matchedBy = 'telegram_username'; }
      }

      if (!match && fullName) {
        const r3 = await pool.query(
          "SELECT id, status, full_name, telegram_id, telegram_username FROM members WHERE LOWER(full_name) = LOWER($1)",
          [fullName]
        );
        if (r3.rows.length > 0) { match = r3.rows[0]; matchedBy = 'full_name'; }
      }

      // Last-resort fuzzy: first-name prefix on full_name (e.g. CRM "Kalem McQuillan" vs TG "Kalem M.")
      if (!match && firstName && firstName.length >= 3) {
        const r4 = await pool.query(
          `SELECT id, status, full_name, telegram_id, telegram_username FROM members
           WHERE LOWER(full_name) LIKE LOWER($1)
             AND telegram_id IS NULL AND telegram_username IS NULL
             AND status IN ('active','pending')`,
          [`${firstName}%`]
        );
        // Only auto-match if there's exactly ONE unclaimed candidate — avoid silently linking the wrong record.
        if (r4.rows.length === 1) { match = r4.rows[0]; matchedBy = 'first_name_fuzzy'; }
      }

      if (!match) {
        await bot.sendMessage(msg.chat.id, "You need to be a VIP member to access this course. Please make sure you have clicked the link the sign up team gave you and requested to join.");
        console.log(`[DRIVE] Denied — ${fullName} (${tgId}) not found in CRM by id/username/name`);
        return;
      }
      if (match.status !== 'active' && match.status !== 'pending') {
        await bot.sendMessage(msg.chat.id, "You need to be a VIP member to access this course. Please make sure you have clicked the link the sign up team gave you and requested to join.");
        console.log(`[DRIVE] Denied — ${fullName} (${tgId}) status is ${match.status}`);
        return;
      }

      const memberId = match.id;
      console.log(`[DRIVE] Matched member ${memberId} (${match.full_name}) by ${matchedBy}`);

      // Backfill telegram_id/username on the matched row so we never have to fuzzy-match again.
      const needsTgId = !match.telegram_id;
      const needsTgUsername = !match.telegram_username && tgUsername;
      if (needsTgId || needsTgUsername) {
        await pool.query(
          `UPDATE members
           SET telegram_id = COALESCE(telegram_id, $1),
               telegram_username = COALESCE(telegram_username, $2),
               email = $3
           WHERE id = $4`,
          [tgId, tgUsername, email, memberId]
        );
        console.log(`[DRIVE] Backfilled tg fields for member ${memberId} (id=${needsTgId}, username=${needsTgUsername})`);
      } else {
        await pool.query('UPDATE members SET email = $1 WHERE id = $2', [email, memberId]);
        console.log(`[DRIVE] Stored email ${email} for member ID ${memberId}`);
      }

      // Member is active — send the Bull Market Blueprint + the Elite Edge Bible (no DeFi course since Dec 7 2026)
      await bot.sendMessage(msg.chat.id,
        `✅ You're in! Here's your Bull Market Blueprint, plus the Elite Edge Bible:\n\n🎬 The video course (9 short lessons)\n📉 The DCA Guide To Bitcoin\n⏱ How to Time the Bottom\n📈 The Exit Strategy\n🎙 2 live stream recordings\n📖 The Elite Edge Bible\n\nThe files are right here below, and your video course link comes last 👇`
      );

      // Send the Crypto Bible PDF
      try {
        await bot.sendDocument(msg.chat.id, CRYPTO_BIBLE_PATH, {
          caption: '📖 Here\'s your Elite Edge Bible! A must read.'
        }, { filename: 'Elite Edge Bible.pdf', contentType: 'application/pdf' });
        console.log(`[BIBLE] Sent Elite Edge Bible to ${fullName} (${tgId})`);
      } catch (bibleErr) {
        console.error(`[BIBLE ERROR] Failed to send Crypto Bible to ${fullName}:`, bibleErr.message);
      }

      // Send the DCA Course PDF
      try {
        await bot.sendDocument(msg.chat.id, DCA_COURSE_PATH, {
          caption: '📉 The DCA Guide To Bitcoin: By Layah and Gideon Heilpern'
        }, { filename: 'The DCA Guide To Bitcoin.pdf', contentType: 'application/pdf' });
        console.log(`[DCA] Sent DCA Guide To Bitcoin to ${fullName} (${tgId})`);
      } catch (dcaErr) {
        console.error(`[DCA ERROR] Failed to send DCA Course to ${fullName}:`, dcaErr.message);
      }

      // Send How to Time the Bottom PDF
      try {
        await bot.sendDocument(msg.chat.id, TIME_BOTTOM_PATH, {
          caption: '⏱ How to Time the Bottom: By Layah and Gideon Heilpern'
        }, { filename: 'How to Time the Bottom.pdf', contentType: 'application/pdf' });
        console.log(`[BOTTOM] Sent How to Time the Bottom to ${fullName} (${tgId})`);
      } catch (btmErr) {
        console.error(`[BOTTOM ERROR] Failed to send How to Time the Bottom to ${fullName}:`, btmErr.message);
      }

      // Send The Exit Strategy PDF
      try {
        await bot.sendDocument(msg.chat.id, EXIT_STRATEGY_PATH, {
          caption: '📈 The Exit Strategy: By Layah and Gideon Heilpern'
        }, { filename: 'The Exit Strategy.pdf', contentType: 'application/pdf' });
        console.log(`[EXIT] Sent The Exit Strategy to ${fullName} (${tgId})`);
      } catch (exitErr) {
        console.error(`[EXIT ERROR] Failed to send The Exit Strategy to ${fullName}:`, exitErr.message);
      }

      // Send the 2 live stream recordings
      for (const st of [
        { path: STREAM_DCA_PATH, title: 'Live stream: The DCA Breakdown, 16 Nov 2026', file: 'Live Stream - The DCA Breakdown (16 Nov 2026).mp3' },
        { path: STREAM_EXIT_PATH, title: 'Live stream: The Exit Strategy, 24 Sep 2025', file: 'Live Stream - The Exit Strategy (24 Sep 2025).mp3' },
      ]) {
        try {
          await bot.sendAudio(msg.chat.id, st.path, {
            caption: `🎙 ${st.title}`, title: st.title, performer: 'Layah Heilpern'
          }, { filename: st.file, contentType: 'audio/mpeg' });
          console.log(`[STREAM] Sent ${st.title} to ${fullName} (${tgId})`);
        } catch (stErr) {
          console.error(`[STREAM ERROR] Failed to send ${st.title} to ${fullName}:`, stErr.message);
        }
      }

      // Give them the Bull Market Blueprint video course on the website
      let siteNote = '';
      if (siteAccess.enabled()) {
        try {
          const { created } = await siteAccess.grantVip(memberId, email, match.full_name || fullName);
          const how = created
            ? `We've made you an account on layahheilpern.digital with ${email}. Check your email for the link to set your password (check spam too), then log in and watch here:`
            : `Log in on layahheilpern.digital with ${email} (tap "Lost your password?" if you don't know it), then watch here:`;
          await bot.sendMessage(msg.chat.id,
            `🎬 You also get The Bull Market Blueprint video course!\n\n${how}\n${siteAccess.COURSE_URL}\n\nYour access stays on while you're in the VIP group.`,
            { disable_web_page_preview: true }
          );
          siteNote = ` + Blueprint videos (${created ? 'new site account' : 'existing site account'})`;
        } catch (siteErr) {
          console.error(`[SITE ERROR] grant failed for ${email}:`, siteErr.message);
          siteNote = `\n\n⚠️ Blueprint video access FAILED: ${siteErr.message.slice(0, 200)}`;
          await bot.sendMessage(msg.chat.id, "🎬 Your video course access is being set up. We'll send you the link shortly.").catch(() => {});
        }
      }

      // Notify @EECryptoTrade
      if (NOTIFY_CHAT_ID) {
        try {
          const tgHandle = msg.from.username ? ` (@${msg.from.username})` : '';
          await bot.sendMessage(NOTIFY_CHAT_ID, `📚 Blueprint (3 guides + 2 streams) + Bible${siteNote} sent!\n\nMember: ${fullName}${tgHandle}\nEmail: ${email}`);
        } catch (e) { console.error('[NOTIFY ERROR]', e.message); }
      }

    } catch (err) {
      console.error(`[SEND ERROR] Failed for ${email}:`, err.message);
      if (err.message?.includes('invalid_grant')) {
        await bot.sendMessage(msg.chat.id, 'Sorry, there was an authentication issue. Please contact @EECryptoTrade.');
      } else {
        await bot.sendMessage(msg.chat.id, 'Sorry, something went wrong sharing the course. Please contact @EECryptoTrade and try again later.');
      }
    }
  });

  // Log all incoming events and passively capture telegram_ids
  bot.on('message', async (msg) => {
    console.log(`[MESSAGE] Chat: ${msg.chat.id} (${msg.chat.title || 'DM'}) | From: ${msg.from?.first_name || 'unknown'} | Type: ${msg.new_chat_members ? 'new_chat_members' : msg.left_chat_member ? 'left_chat_member' : 'text'}`);

    // Passively capture telegram_id for existing CRM members who don't have one stored
    // Also detect unknown members who aren't in CRM at all
    // Ignore Telegram system account, owner, admins, and signup team
    const IGNORED_IDS = new Set(['777000', '793173917', '1220776946', '6402066483']);
    if (msg.from && !msg.from.is_bot && isMonitoredChat(String(msg.chat.id)) && !IGNORED_IDS.has(String(msg.from.id))) {
      const tgId = String(msg.from.id);
      const tgUsername = msg.from.username ? `@${msg.from.username}` : null;
      const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');

      try {
        const byId = await pool.query('SELECT id, full_name FROM members WHERE telegram_id = $1::varchar', [tgId]);

        if (byId.rows.length > 0) {
          // Known member, already has TG ID stored — nothing to do
        } else {
          // Whitespace-normalised matching: "Kalem Mc Quillan" should match "Kalem McQuillan".
          let found = null;
          if (tgUsername) {
            const byUsername = await pool.query(
              `SELECT id, full_name FROM members
               WHERE REPLACE(LOWER(telegram_username), ' ', '') = REPLACE(LOWER($1), ' ', '')
                  OR REPLACE(LOWER(full_name), ' ', '') = REPLACE(LOWER($1), ' ', '')`,
              [tgUsername]
            );
            if (byUsername.rows.length > 0) found = byUsername.rows[0];
          }
          if (!found && fullName) {
            const byName = await pool.query(
              `SELECT id, full_name FROM members
               WHERE REPLACE(LOWER(full_name), ' ', '') = REPLACE(LOWER($1), ' ', '')
                  OR REPLACE(LOWER(telegram_username), ' ', '') = REPLACE(LOWER($1), ' ', '')`,
              [fullName]
            );
            if (byName.rows.length > 0) found = byName.rows[0];
          }

          if (found) {
            await pool.query('UPDATE members SET telegram_id = $1::varchar WHERE id = $2', [tgId, found.id]);
            console.log(`[ID CAPTURED] Stored telegram_id ${tgId} for ${found.full_name} (${tgUsername})`);
          } else {
            // Truly not found anywhere — race-safe insert with explicit varchar casts
            // so pg-node doesn't infer `text` and trigger "inconsistent types deduced".
            const unknownInsert = await pool.query(
              `INSERT INTO members (telegram_username, telegram_id, full_name, join_date, status, notes)
               SELECT $1::varchar, $2::varchar, $3::varchar, CURRENT_DATE, 'pending', 'Auto-detected from group chat — not previously in CRM'
               WHERE NOT EXISTS (SELECT 1 FROM members WHERE telegram_id = $2::varchar)
               RETURNING id`,
              [tgUsername, tgId, fullName]
            );
            if (unknownInsert.rows.length > 0) {
              console.log(`[UNKNOWN MEMBER ADDED] ${fullName} (${tgUsername || 'no username'}, ${tgId}) — added to CRM as pending`);
              try {
                await bot.sendMessage('6402066483',
                  `⚠️ Unknown member detected in VIP group:\n\n👤 ${fullName}\n📎 ${tgUsername || 'No username'}\n🆔 ${tgId}\n\nThey were not in the CRM. Added as Pending for review.`
                );
              } catch (notifyErr) { /* ignore notification failure */ }
            }
          }
        }
      } catch (e) {
        console.error('[ERROR] Passive member detection:', e.message);
      }
    }
  });

  // ── PRIMARY: chat_member update handler (reliable for supergroups) ──
  bot.on('chat_member', async (update) => {
    try {
      const chatId = String(update.chat.id);
      console.log(`[CHAT_MEMBER EVENT] Chat: ${chatId} (${update.chat.title || 'unknown'}) | Monitored: ${isJoinLeaveChat(chatId)}`);
      if (!isJoinLeaveChat(chatId)) return;

      const oldStatus = update.old_chat_member?.status;
      const newStatus = update.new_chat_member?.status;
      const member = update.new_chat_member?.user;

      if (!member || member.is_bot) return;

      // Detect JOIN: left/kicked → member/administrator
      if ((oldStatus === 'left' || oldStatus === 'kicked') &&
          (newStatus === 'member' || newStatus === 'administrator')) {
        const tgId = String(member.id);
        const tgUsername = member.username ? `@${member.username}` : null;
        const fullName = [member.first_name, member.last_name].filter(Boolean).join(' ');
        console.log(`[CHAT_MEMBER JOIN] ${fullName} (${tgUsername || tgId}) joined`);
        await handleNewMember(tgId, tgUsername, fullName);
      }

      // Detect LEAVE: member/administrator → left/kicked
      if ((oldStatus === 'member' || oldStatus === 'administrator') &&
          (newStatus === 'left' || newStatus === 'kicked')) {
        const tgId = String(member.id);
        const fullName = [member.first_name, member.last_name].filter(Boolean).join(' ');
        const tgUsername = member.username ? `@${member.username}` : null;
        const removedBy = update.from ? { id: String(update.from.id), firstName: update.from.first_name, username: update.from.username } : null;
        console.log(`[CHAT_MEMBER LEFT] ${fullName} (${tgId}) left/removed | By: ${removedBy?.username || removedBy?.firstName || 'unknown'}`);
        await handleMemberLeft(tgId, fullName, removedBy, tgUsername);
      }
    } catch (err) {
      console.error('[ERROR] chat_member handler failed:', err.message, err.stack);
    }
  });

  // ── FALLBACK: new_chat_members (still works for some group types) ──
  bot.on('new_chat_members', async (msg) => {
    try {
      const chatId = String(msg.chat.id);
      console.log(`[NEW MEMBER EVENT] Chat ID: ${chatId} | Monitored: ${isJoinLeaveChat(chatId)}`);

      if (!isJoinLeaveChat(chatId)) {
        console.log(`[SKIPPED] Chat ${chatId} — not in monitored list, ignoring join`);
        return;
      }

      for (const member of msg.new_chat_members) {
        if (member.is_bot) continue;
        const tgId = String(member.id);
        const tgUsername = member.username ? `@${member.username}` : null;
        const fullName = [member.first_name, member.last_name].filter(Boolean).join(' ');
        console.log(`[PROCESSING] New member: ${fullName} (${tgUsername || tgId})`);
        await handleNewMember(tgId, tgUsername, fullName);
      }
    } catch (err) {
      console.error('[ERROR] new_chat_members handler failed:', err.message, err.stack);
    }
  });

  // ── FALLBACK: left_chat_member ──
  bot.on('left_chat_member', async (msg) => {
    try {
      const chatId = String(msg.chat.id);
      if (!isJoinLeaveChat(chatId)) return;

      const member = msg.left_chat_member;
      if (member.is_bot) return;

      const tgId = String(member.id);
      const fullName = [member.first_name, member.last_name].filter(Boolean).join(' ');
      const tgUsername = member.username ? `@${member.username}` : null;
      // Fallback handler doesn't reliably tell us who removed — pass null
      await handleMemberLeft(tgId, fullName, null, tgUsername);
    } catch (err) {
      console.error('[ERROR] left_chat_member handler failed:', err.message, err.stack);
    }
  });

  bot.on('polling_error', (err) => {
    console.error('[POLLING ERROR]', err.message);
  });

  // ── SAFETY NET: Manually process chat_member from raw polling updates ──
  // node-telegram-bot-api may not emit 'chat_member' events for channels.
  // We intercept the raw polling response to handle them ourselves.
  const originalProcessUpdate = bot.processUpdate.bind(bot);
  bot.processUpdate = function(update) {
    // Log every single update type received
    const updateTypes = Object.keys(update).filter(k => k !== 'update_id');
    console.log(`[RAW UPDATE #${update.update_id}] Types: ${updateTypes.join(', ')}`);

    // If this is a chat_member update that the library might skip, handle it manually
    if (update.chat_member) {
      const cm = update.chat_member;
      const chatId = String(cm.chat.id);
      const oldStatus = cm.old_chat_member?.status;
      const newStatus = cm.new_chat_member?.status;
      const member = cm.new_chat_member?.user;

      console.log(`[RAW CHAT_MEMBER] Chat: ${chatId} (${cm.chat.title || 'unknown'}) | ${member?.first_name || '?'}: ${oldStatus} → ${newStatus} | Monitored: ${isJoinLeaveChat(chatId)}`);

      if (member && !member.is_bot && isJoinLeaveChat(chatId)) {
        const tgId = String(member.id);
        const tgUsername = member.username ? `@${member.username}` : null;
        const fullName = [member.first_name, member.last_name].filter(Boolean).join(' ');

        // JOIN: left/kicked → member/administrator
        if ((oldStatus === 'left' || oldStatus === 'kicked') &&
            (newStatus === 'member' || newStatus === 'administrator')) {
          console.log(`[RAW JOIN DETECTED] ${fullName} (${tgUsername || tgId})`);
          handleNewMember(tgId, tgUsername, fullName).catch(err => {
            console.error('[ERROR] raw chat_member join handler:', err.message);
          });
        }

        // LEAVE: member/administrator → left/kicked
        if ((oldStatus === 'member' || oldStatus === 'administrator') &&
            (newStatus === 'left' || newStatus === 'kicked')) {
          const removedBy = cm.from ? { id: String(cm.from.id), firstName: cm.from.first_name, username: cm.from.username } : null;
          console.log(`[RAW LEAVE DETECTED] ${fullName} (${tgId}) | By: ${removedBy?.username || removedBy?.firstName || 'unknown'}`);
          handleMemberLeft(tgId, fullName, removedBy, tgUsername).catch(err => {
            console.error('[ERROR] raw chat_member leave handler:', err.message);
          });
        }
      }
    }

    // ── Handle chat_join_request (channel/group requires admin approval to join) ──
    if (update.chat_join_request) {
      const jr = update.chat_join_request;
      const chatId = String(jr.chat.id);
      const user = jr.from;

      console.log(`[JOIN REQUEST] Chat: ${chatId} (${jr.chat.title || 'unknown'}) | User: ${user.first_name} ${user.last_name || ''} (@${user.username || 'none'}) | Monitored: ${isMonitoredChat(chatId)}`);

      if (user && !user.is_bot && isMonitoredChat(chatId)) {
        const tgId = String(user.id);
        const tgUsername = user.username ? `@${user.username}` : null;
        const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ');

        // Just log it — do NOT add to CRM yet. Wait for admin to approve.
        // Once approved, Telegram sends a chat_member event (left → member)
        // which triggers handleNewMember via the chat_member handler.
        console.log(`[JOIN REQUEST] ${fullName} (${tgUsername || tgId}) requested to join — waiting for admin approval`);
      }
    }

    // Still call the original so the library processes other update types normally
    return originalProcessUpdate(update);
  };

  // NOW start polling — after the processUpdate monkey-patch is in place
  bot.startPolling();
  console.log('[INIT] Polling started with allowed_updates:', JSON.stringify(ALLOWED_UPDATES));

  // Graceful shutdown — stop polling immediately when Railway sends SIGTERM during deploys
  // This prevents the old instance from competing with the new one for Telegram updates
  process.on('SIGTERM', () => {
    console.log('[SHUTDOWN] SIGTERM received — stopping Telegram polling...');
    bot.stopPolling();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    console.log('[SHUTDOWN] SIGINT received — stopping Telegram polling...');
    bot.stopPolling();
    process.exit(0);
  });

  return bot;
}

module.exports = { startBot };
