/** Acceptance check for src/services/voiceAnswering.ts (F16). No network, no audio. */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  detectIntent,
  answerTurn,
  ensureVoiceTables,
  recordCall,
  listCalls,
  transcribeAudio,
  createVoiceAgent,
} from '../../src/services/voiceAnswering';

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { passed += 1; console.log(`PASS ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

async function main() {
  check('an Arabic booking request is understood', detectIntent('أبي أحجز موعد', 'ar').action === 'book');
  check('an English price question is understood', detectIntent('how much does it cost?', 'en').action === 'quote');
  check('a stop request is understood in Arabic', detectIntent('توقف عن الاتصال', 'ar').action === 'stop');
  check('an unclear line asks for clarification instead of guessing', detectIntent('mmm', 'en').action === 'clarify');

  const greeting = answerTurn({ transcript: '', locale: 'ar' });
  check('the agent greets in Arabic with no TTS bill', greeting.say.includes('السلام') && greeting.speakMode === 'client');
  const en = answerTurn({ transcript: 'I need a meeting', locale: 'en' });
  check('an English caller is answered in English and told about the booking link', en.locale === 'en' && en.action === 'book' && en.say.toLowerCase().includes('booking link'));

  const stuck = answerTurn({
    transcript: 'mmm',
    locale: 'en',
    history: [
      { role: 'agent', text: 'Sorry, I did not catch that. Would you like a meeting, a quote, or to speak to a person?' },
      { role: 'agent', text: 'Sorry, I did not catch that. Would you like a meeting, a quote, or to speak to a person?' },
    ],
  });
  check('after two clarifications the call goes to a person', stuck.action === 'human');

  const dir = mkdtempSync(join(tmpdir(), 'lj-voice-'));
  const db = new Database(join(dir, 'check.db'));
  try {
    ensureVoiceTables(db);
    recordCall(db, { callId: 'call-1', locale: 'ar', transcript: 'أبي موعد', turns: 1, outcome: 'book' }, 1);
    recordCall(db, { callId: 'call-1', locale: 'ar', transcript: 'أبي موعد بكرة', turns: 2, outcome: 'book' }, 1);
    const rows = listCalls(db, 1) as any[];
    check('a call is recorded once per call id and updated in place', rows.length === 1 && rows[0].turns === 2);

    const noStt = await transcribeAudio('/tmp/nope.wav', { env: {} });
    check('speech to text without a local command is a typed reason', noStt.ok === false && noStt.reason === 'stt_unconfigured:HERMES_LOCAL_STT_COMMAND');
    const badCmd = await transcribeAudio('/tmp/nope.wav', { command: 'definitely-not-a-binary' });
    check('a broken speech command fails cleanly', badCmd.ok === false && (badCmd.reason?.startsWith('stt_failed') || badCmd.reason?.startsWith('stt_exit')));

    const agent = createVoiceAgent({ db, transportConfigured: true });
    agent.greeting('call-2', 'en');
    const turn = await agent.turn('call-2', 'please book me in', 'en');
    check('a full turn answers and records the outcome', turn.action === 'book' && agent.history('call-2').length === 3);

    const deaf = createVoiceAgent({ db, transportConfigured: false });
    const refused = await deaf.turn('call-3', 'hello');
    check('without a telephony transport the agent says nothing rather than faking a call', refused.action === 'end' && refused.say === '');
  } finally {
    db.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => { console.log(`FAIL unexpected error — ${(error as Error).message}`); process.exit(1); });
