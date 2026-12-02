/** Acceptance check for src/services/jinTelegram.ts. Telegram is faked: no network. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  ensureTelegramTable,
  encryptToken,
  decryptToken,
  looksLikeBotToken,
  saveConfig,
  status,
  testConnection,
  sendMessage,
  pollOnce,
  isAllowedUser,
  parseAllowedUsers,
  activeToken,
  SETUP_STEPS,
} from '../../src/services/jinTelegram';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

const TOKEN = '8123456789:AAFakeTokenForTheCheckOnly_1234567890ab';

async function main() {
  check('the setup steps name BotFather and userinfobot', SETUP_STEPS.join(' ').includes('@BotFather') && SETUP_STEPS.join(' ').includes('@userinfobot'));
  check('a real shaped token is accepted', looksLikeBotToken(TOKEN) === true);
  check('a pasted username is refused as a token', looksLikeBotToken('@my_bot') === false);

  check('the token round trips through encryption', decryptToken(encryptToken(TOKEN)) === TOKEN);
  check('a tampered payload does not decrypt', decryptToken(encryptToken(TOKEN).slice(0, -4) + 'AAAA') === null);

  check('allowed ids parse and junk is dropped', parseAllowedUsers('123456, @name; 7890').join(',') === '123456,7890');

  const dir = mkdtempSync(join(tmpdir(), 'lj-tg-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    ensureTelegramTable(db);
    const empty = status(db);
    check('before setup the channel reports not configured with the steps', empty.configured === false && empty.steps.length === 5);

    const bad = saveConfig(db, { token: 'nope' });
    check('a malformed token is refused at save', bad.ok === false && bad.reason === 'token_format');

    const saved = saveConfig(db, { token: TOKEN, allowedUsers: '123456', homeChannel: '123456' });
    const after = status(db);
    check('the token is stored and only its last four digits are shown', saved.ok === true && after.configured === true && String(after.token_hint).endsWith(TOKEN.slice(-4)) && String(after.token_hint) !== TOKEN);
    check('the status never contains the token itself', JSON.stringify(after).includes(TOKEN) === false);

    const noNet = await testConnection(db, { fetchImpl: (async () => { throw new Error('offline'); }) as any });
    const failedState = status(db);
    check('a failed test is recorded as failed, not as connected', noNet.ok === false && failedState.last_test_ok === false && failedState.bot_username === null);

    const okFetch = (async () => ({ ok: true, json: async () => ({ ok: true, result: { username: 'JinLeadBot', first_name: 'Jin' } }) })) as any;
    const tested = await testConnection(db, { fetchImpl: okFetch });
    const connected = status(db);
    check('a real answer names the bot', tested.ok === true && connected.bot_username === 'JinLeadBot' && connected.last_test_ok === true);

    const sent = await sendMessage(db, 123456, 'hello', {
      fetchImpl: (async () => ({ ok: true, json: async () => ({ ok: true, result: { message_id: 77 } }) })) as any,
    });
    check('a send records the message id Telegram returned', sent.ok === true && sent.messageId === 77);

    const rejected = await sendMessage(db, 123456, 'hello', {
      fetchImpl: (async () => ({ ok: false, status: 403, json: async () => ({ ok: false, description: 'bot was blocked by the user' }) })) as any,
    });
    check('a refused send is not reported as sent', rejected.ok === false && String(rejected.reason).includes('blocked'));

    check('only a listed id may talk to Jin', isAllowedUser(db, '123456') === true && isAllowedUser(db, '999') === false);

    const poll = await pollOnce(
      db,
      async (message) => (message.text === 'status' ? 'All good' : null),
      {
        fetchImpl: (async () => ({
          ok: true,
          json: async () => ({
            ok: true,
            result: [
              { update_id: 10, message: { chat: { id: 123456 }, from: { id: 123456 }, text: 'status' } },
              { update_id: 11, message: { chat: { id: 999 }, from: { id: 999 }, text: 'status' } },
            ],
          }),
        })) as any,
      },
    );
    check('an unknown sender is ignored and the offset advances', poll.handled === 1 && poll.offset === 12);
    check('the stored token is readable for the poller only through the module', activeToken(db) === TOKEN);
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });
