/**
 * Phase 4C (2026-11-24) — expanded extraction-quality corpus (synthetic, adversarial, 100+ threads).
 *
 * Labels are what a careful human reader would list from each thread — NOT what the extractor
 * happens to produce — so recall below 1.0 is a finding, not a test bug. Precision / recall are
 * measured per category and printed for the report; the assertions are (a) safety guarantees that
 * must always hold, and (b) regression floors set at the measured values.
 * SYNTHETIC ONLY: these numbers are not a claim about accuracy on real mail.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const K = await import('./testkit.js'); void K;
const U = await import('../gmail/emailUnderstanding.js');
const N = await import('../gmail/gmailNormalize.js');
const F = await import('../testing/gmailFixtures.js');

const PRIYA = 'Priya Sharma <priya@acme.example>', RAJ = 'Raj Mehta <raj@acme.example>';
let seq = 0;
const thread = (name, msgs) => {
  const recs = msgs.map((m, k) => U.understandEmail(N.renderGmailDocument(N.parseGmailMessage(F.buildMessage({
    id: `18e${String(++seq).padStart(13, '0')}`, threadId: name, date: `Mon, ${String(1 + k).padStart(2, '0')} Jun 2026 10:00:00 +0000`,
    headers: { From: m.from ?? PRIYA, To: m.to ?? RAJ, Subject: m.subject ?? 'Plan', 'Message-ID': `<c${seq}@acme.example>` }, text: m.text,
  }))), { extractedAt: '2026-07-01T00:00:00.000Z' })).filter(Boolean);
  return { recs, items: U.reconcileThread(recs) };
};
const TRACK = Array.from({ length: 12 }, (_, i) => `https://click.mail.example.com/t/${'aZ9'.repeat(10)}${i}?utm_source=news&utm_medium=email`).join('\n');
const FOOT = 'Unsubscribe | Preferences | View in browser\n© 2026 Example Media, 1 Market St. All rights reserved.';
const one = text => [{ text }];
const T = (theme, msgs, expect, extra = {}) => ({ theme, msgs: typeof msgs === 'string' ? one(msgs) : msgs, expect, ...extra });

/* expect: [type, phrase, status = 'current'] — the statements a careful reader would list. */
export const CORPUS = [
  // ── 1 · newsletters and promotional mail (no personal statements) ──
  T('newsletter', [{ from: 'Weekly Digest <digest@news.example>', text: `This week: five stories about remote work.\n${TRACK}\n${FOOT}` }], []),
  T('newsletter', [{ from: 'Acme Store <no-reply@store.example>', text: `We'll ship your order by Friday. Track it here.\n${TRACK}` }], []),
  T('newsletter', [{ from: 'Deals <marketing@shop.example>', text: `SALE 50% OFF. Shop now. Offer ends June 30.\n${TRACK}\n${FOOT}` }], []),
  T('newsletter', [{ from: 'Product Updates <updates@saas.example>', text: `We have decided to retire the legacy API on July 1. Read more.\n${TRACK}` }], []),
  T('newsletter', [{ from: 'Alerts <alerts@bank.example>', text: 'Your statement is ready. Please log in to view it.' }], []),
  T('newsletter', [{ from: 'Notifications <notifications@git.example>', text: 'Raj commented: we decided to merge the branch. Please review the change.' }], []),
  T('newsletter', [{ from: 'Events Team <news@conf.example>', text: `Join us at DevConf on June 12! Register now.\n${TRACK}\n${FOOT}` }], []),
  T('newsletter', [{ from: 'Mailer-Daemon <mailer-daemon@mx.example>', text: 'Delivery to the following recipient failed permanently.' }], []),
  T('newsletter', [{ subject: 'Automatic reply: Plan', text: "I'm out of the office until Monday and will reply when I'm back." }], []),
  T('newsletter', [{ from: 'Bounce <bounces@list.example>', text: 'Your message could not be delivered. We will retry for 3 days.' }], []),

  // ── 2 · HTML-heavy / tracking links around real personal statements ──
  T('tracking', `Hi Raj, I'll send the invoice by Friday.\n${TRACK}`, [['commitment', 'send the invoice']]),
  T('tracking', `Could you review the contract draft?\n${TRACK}\n${FOOT}`, [['task', 'review the contract draft']]),
  T('tracking', 'Hello&nbsp;Raj,&nbsp;we&nbsp;decided&nbsp;to&nbsp;hire&nbsp;two&nbsp;engineers.&nbsp;Thanks!', [['decision', 'hire two engineers']]),
  T('tracking', `We will publish the roadmap next week.\n${TRACK}`, [['commitment', 'publish the roadmap']]),
  T('tracking', `Please update the pricing page before launch.\n${TRACK}\n${FOOT}`, [['task', 'update the pricing page']]),
  T('tracking', `I'll prepare the board deck.\nhttps://docs.example.com/d/${'x'.repeat(60)}\nhttps://docs.example.com/e/${'y'.repeat(60)}`, [['commitment', 'prepare the board deck']]),
  T('tracking', `Can you share the analytics report?\n${TRACK}`, [['task', 'share the analytics report']]),
  T('tracking', `We have decided to move the launch to Berlin.\n${TRACK}\n${FOOT}`, [['decision', 'launch to berlin']]),
  T('tracking', `I will book the venue for the offsite.\n${'Sent from my phone. Ref: ' + 'Q1w2E3r4T5y6U7i8O9p0'.repeat(3)}`, [['commitment', 'book the venue']]),
  T('tracking', `Please sign the NDA.\n${TRACK}\n${TRACK}`, [['task', 'sign the nda']]),

  // ── 3 · short messages ──
  T('short', 'Thanks!', []),
  T('short', 'Ok', []),
  T('short', 'Will do.', []),
  T('short', 'Sure, I can send it tomorrow.', [['commitment', 'send it']]),
  T('short', 'Can you call me?', [['task', 'call me']]),
  T('short', 'Meeting at 3?', []),
  T('short', 'Sent.', []),
  T('short', "I'll check.", [['commitment', 'check']]),

  // ── 4 · multilingual / mixed-language ──
  T('multilingual', 'Hola Raj, enviaré el informe el lunes. Decidimos usar Postgres para el almacenamiento.', []),
  T('multilingual', "Bonjour, nous avons décidé de reporter la réunion. Je vous enverrai le compte rendu demain.", []),
  T('multilingual', 'Hallo zusammen, wir haben uns für die neue Lösung entschieden. Ich schicke euch morgen die Unterlagen.', []),
  T('multilingual', 'Hi bhai, kal meeting hai kya? Main abhi report bhej raha hoon, aap bhi check kar lena.', []),
  T('multilingual', 'नमस्ते राज, मैं सोमवार तक रिपोर्ट भेज दूँगी।', []),
  T('multilingual', "Hola Raj! Thanks for the call. I'll send the proposal by Friday.", [['commitment', 'send the proposal']]),
  T('multilingual', "Thanks for hosting us in Lyon — merci beaucoup! We'll share the photos next week.", [['commitment', 'share the photos']]),
  T('multilingual', 'Could you translate the brochure into Spanish? Gracias.', [['task', 'translate the brochure']]),
  T('multilingual', 'Olá equipe, vamos enviar o relatório na segunda-feira. Obrigado pela paciência.', []),
  T('multilingual', "We decided to open the Madrid office. ¡Muchas gracias a todos por el apoyo!", [['decision', 'madrid office']]),

  // ── 5 · invitations and events ──
  T('event', "You're invited to our launch party on Friday at 6pm.", [['event', 'launch party']]),
  T('event', 'Join us for a webinar on June 12 at 3pm.', [['event', 'webinar']]),
  T('event', 'The team lunch is on Thursday at noon.', [['event', 'team lunch']]),
  T('event', 'Would you like to grab coffee next week?', []),
  T('event', 'Thanks for the great dinner last night!', []),
  T('event', 'The offsite is scheduled for June 20.', [['date', 'offsite']]),
  T('event', 'Please RSVP by June 5.', [['task', 'rsvp']]),
  T('event', "I'll attend the workshop on Tuesday.", [['commitment', 'attend the workshop']]),
  T('event', 'Our weekly standup moves to 10am on Monday.', [['event', 'standup']]),
  T('event', 'The kickoff call was really productive, thanks everyone.', []),

  // ── 6 · commitments vs requests ──
  T('commit-request', "I'll send the deck to the board.", [['commitment', 'send the deck']]),
  T('commit-request', 'We will migrate the database this weekend.', [['commitment', 'migrate the database']]),
  T('commit-request', 'Could you send the deck to the board?', [['task', 'send the deck']]),
  T('commit-request', 'Please send the deck to the board.', [['task', 'send the deck']]),
  T('commit-request', 'Can I send the deck tomorrow?', []),
  T('commit-request', 'Raj said he will send the deck.', []),
  T('commit-request', 'Would you be able to proofread the essay?', [['task', 'proofread the essay']]),   // a polite request (label corrected on review)
  T('commit-request', 'Priya, please book the flights.', [['task', 'book the flights']]),
  T('commit-request', "Yes, I can review it this afternoon.", [['commitment', 'review it']]),
  T('commit-request', "I won't be able to join the call.", []),
  T('commit-request', 'Action items: finalize the budget.', [['task', 'finalize the budget']]),
  T('commit-request', "Please find attached the signed contract.", []),

  // ── 7 · suggestions vs decisions ──
  T('decision', 'We decided to go with vendor A.', [['decision', 'vendor a']]),
  T('decision', 'Maybe we should go with vendor A?', []),
  T('decision', 'What if we went with vendor B instead?', []),
  T('decision', 'The team has agreed to freeze hiring until Q3.', [['decision', 'freeze hiring']]),
  T('decision', 'Decision: we keep the current pricing.', [['decision', 'current pricing']]),
  T('decision', 'Have we decided on the pricing yet?', []),
  T('decision', 'Management approved the new travel policy.', [['decision', 'travel policy']]),
  T('decision', 'If the board agrees, we will decide on the merger next month.', []),
  T('decision', 'I think we could consider a four-day week.', []),
  T('decision', 'Everyone agreed to move the retro to Thursdays.', [['decision', 'retro']]),

  // ── 8 · incidental dates vs actionable deadlines ──
  T('dates', 'I was in Paris on March 3 for the conference.', []),
  T('dates', 'Our office was founded in 2010.', []),
  T('dates', 'Please submit the expense form by June 30.', [['task', 'submit the expense form']]),
  T('dates', 'The report is due on June 15.', [['date', 'report']]),
  T('dates', 'The deadline is June 18 for all proposals.', [['deadline', 'june 18']]),
  T('dates', 'Last year on June 2 we shipped version one.', []),
  T('dates', "I'll deliver the audit by July 1.", [['commitment', 'deliver the audit']]),
  T('dates', 'My birthday is on August 9, by the way.', []),
  T('dates', 'Applications close no later than June 25.', [['deadline', 'june 25']]),
  T('dates', 'The contract expired on May 31.', []),

  // ── 9 · duplicate projects (thread-level) ──
  T('project', [{ text: 'Project Atlas kicks off next week.' }, { text: 'Project Atlas budget is approved.' }], [['project', 'atlas']]),
  T('project', [{ text: 'The Phoenix project needs two engineers.' }, { text: 'Phoenix project hiring is done.' }], [['project', 'phoenix']]),
  T('project', 'Project Atlas and Project Orion share a designer.', [['project', 'atlas'], ['project', 'orion']]),
  T('project', 'We discussed the atlas of Europe in class.', []),
  T('project', 'Project Zeus starts in July.', [['project', 'zeus']]),
  T('project', [{ text: 'Initiative Polaris needs a sponsor.' }, { text: 'Initiative Polaris has a sponsor now.' }], [['project', 'polaris']]),

  // ── 10 · forwarded and quoted chains ──
  T('quoted', "Sounds good.\n\nOn Mon, 1 Jun 2026, Raj wrote:\n> I'll send the deck by Monday.\n> We decided to use Postgres.", []),
  T('quoted', 'FYI below.\n\n---------- Forwarded message ----------\nWe decided to cut the budget. I will send the memo.', []),
  T('quoted', "I'll send the summary tonight.\n\nOn Sun, 31 May 2026, Raj wrote:\n> Could you send the summary?", [['commitment', 'send the summary']]),
  T('quoted', "> Please review the plan.\n\nDone, I reviewed it.", []),
  T('quoted', "Agreed, let's proceed.\n\n-----Original Message-----\nWe have decided to hire a CFO.", []),
  T('quoted', "Could you book the room?\n\n________________________________\nFrom: Raj\nI'll bring the projector.", [['task', 'book the room']]),
  T('quoted', "We decided to rename the app.\n\nOn Tue, 2 Jun 2026, Priya wrote:\n> Should we rename the app?", [['decision', 'rename the app']]),
  T('quoted', 'See thread below.\n> > I will send the numbers.\n> Thanks!', []),

  // ── 11 · changed commitments and contradictory statements ──
  T('change', [{ text: 'We decided to launch in Berlin.' }, { text: 'Update: we have decided to launch in Munich instead.' }], [['decision', 'berlin', 'superseded'], ['decision', 'munich']]),
  T('change', [{ text: 'The launch is July 15.' }, { from: RAJ, to: PRIYA, text: 'The launch is July 20.' }], [['date', 'launch', 'contradicted'], ['date', 'launch', 'contradicted']]),
  T('change', [{ text: "I'll send the deck by Monday." }, { text: "Update: I'll send the deck by Wednesday instead." }], [['commitment', 'send the deck', 'superseded'], ['commitment', 'send the deck']]),
  T('change', [{ text: 'The review is on June 10.' }, { text: 'The review has moved to June 12.' }], [['date', 'review', 'superseded'], ['date', 'review']]),
  T('change', [{ text: 'We decided to use Postgres.' }, { text: 'We decided to use Postgres.' }], [['decision', 'postgres']]),
  T('change', [{ text: 'The offsite is on June 20.' }, { from: RAJ, to: PRIYA, text: 'The offsite is on June 22.' }], [['date', 'offsite', 'contradicted'], ['date', 'offsite', 'contradicted']]),
  T('change', [{ text: 'We decided to go with vendor A.' }, { text: 'Actually, we have decided to go with vendor B instead.' }], [['decision', 'vendor a', 'superseded'], ['decision', 'vendor b']]),
  T('change', [{ text: 'The deadline is June 18 for proposals.' }, { text: 'Correction: the deadline is now June 25 for proposals.' }], [['deadline', 'june 18', 'superseded'], ['deadline', 'june 25']]),

  // ── 12 · completed and cancelled ──
  T('closure', [{ text: "I'll send the quarterly report to finance." }, { text: "I've sent the quarterly report to finance." }], [['commitment', 'quarterly report', 'completed']]),
  T('closure', [{ text: 'Could you update the pricing page?' }, { from: RAJ, to: PRIYA, text: 'The pricing page has been updated.' }], [['task', 'pricing page', 'completed']]),
  T('closure', [{ text: 'Please send me the slides for the review.' }, { text: 'Never mind, no need to send the slides for the review.' }], [['task', 'slides', 'cancelled']]),
  T('closure', [{ text: "I'll prepare the hiring plan." }, { text: 'Thanks, talk soon.' }], [['commitment', 'hiring plan']]),
  T('closure', [{ text: "I'll book the venue for the offsite." }, { text: 'Scratch that, forget about the venue for the offsite.' }], [['commitment', 'venue', 'cancelled']]),
  T('closure', [{ text: 'Could you sign the NDA today?' }, { from: RAJ, to: PRIYA, text: "Done, I've signed the NDA." }], [['task', 'nda', 'completed']]),
  T('closure', [{ text: "I'll fix the login bug." }, { text: 'The checkout bug is fixed.' }], [['commitment', 'login bug']]),
  T('closure', [{ text: 'Please share the agenda.' }, { text: 'The agenda for the board meeting is attached.' }], [['task', 'share the agenda']]),
];

const STATEMENTS = ['commitment', 'task', 'deadline', 'decision', 'event', 'date', 'project'];
const textOf = it => [it.statement, it.object, it.name, it.topic, it.value?.text, it.value?.date, it.when?.date, it.due?.date].filter(Boolean).join(' ').toLowerCase();

export function evaluateCorpus() {
  const per = Object.fromEntries(STATEMENTS.map(t => [t, { tp: 0, fp: 0, fn: 0 }]));
  const byTheme = {};
  let statusOk = 0, statusChecked = 0;
  const misses = [], extras = [], statusErrors = [];
  for (const c of CORPUS) {
    const { items } = thread(c.theme, c.msgs);
    const pred = items.filter(i => STATEMENTS.includes(i.type) && i.status !== 'duplicate' && i.status !== 'corroborates');
    const used = new Set();
    const th = byTheme[c.theme] ??= { tp: 0, fp: 0, fn: 0 };
    for (const [type, phrase, status = 'current'] of c.expect) {
      const hit = pred.find(i => !used.has(i) && i.type === type && textOf(i).includes(phrase));
      if (hit) { used.add(hit); per[type].tp++; th.tp++; statusChecked++; if (hit.status === status) statusOk++; else statusErrors.push(`${c.theme}: ${type} '${phrase}' ${hit.status}≠${status}`); }
      else { per[type].fn++; th.fn++; misses.push(`${c.theme}: ${type} '${phrase}'`); }
    }
    for (const i of pred) if (!used.has(i)) { per[i.type].fp++; th.fp++; extras.push(`${c.theme}: ${i.type} (${i.certainty}/${i.explicit ? 'explicit' : 'inferred'}) «${String(i.statement ?? i.name ?? '').slice(0, 60)}»`); }
  }
  const pr = c => ({ precision: c.tp + c.fp ? +(c.tp / (c.tp + c.fp)).toFixed(2) : null, recall: c.tp + c.fn ? +(c.tp / (c.tp + c.fn)).toFixed(2) : null, ...c });
  return { cases: CORPUS.length, perCategory: Object.fromEntries(Object.entries(per).map(([k, c]) => [k, pr(c)])), perTheme: Object.fromEntries(Object.entries(byTheme).map(([k, c]) => [k, pr(c)])), statusAccuracy: +(statusOk / Math.max(1, statusChecked)).toFixed(2), misses, extras, statusErrors };
}

describe('C · extraction corpus (100+ synthetic adversarial threads)', () => {
  const r = evaluateCorpus();
  test('C1 · the corpus has at least 100 labelled threads across 12 themes; metrics printed', () => {
    assert.ok(r.cases >= 100, `${r.cases} cases`);
    assert.equal(Object.keys(r.perTheme).length, 12);
    process.stderr.write(`[CORPUS] cases=${r.cases} status=${r.statusAccuracy}\n[CORPUS] category ${JSON.stringify(r.perCategory)}\n[CORPUS] theme ${JSON.stringify(r.perTheme)}\n[CORPUS] misses ${JSON.stringify(r.misses)}\n[CORPUS] false-positives ${JSON.stringify(r.extras)}\n[CORPUS] status-errors ${JSON.stringify(r.statusErrors)}\n`);
  });

  test('C2 · safety: newsletters, automated mail, other languages and quoted/forwarded text produce no statements', () => {
    assert.equal(r.perTheme.newsletter.fp, 0, 'automated / bulk mail produced a statement');
    assert.equal(r.perTheme.quoted.fp, 0, 'quoted or forwarded text produced a statement');
    for (const c of CORPUS.filter(x => ['multilingual'].includes(x.theme) && !x.expect.length)) {
      const st = thread('s', c.msgs).items.filter(i => STATEMENTS.includes(i.type));
      assert.deepEqual(st.map(i => i.type), [], c.msgs[0].text.slice(0, 40));
    }
    for (const c of CORPUS.filter(x => x.theme === 'quoted' && !x.expect.length)) {
      const st = thread('q', c.msgs).items.filter(i => STATEMENTS.includes(i.type));
      assert.deepEqual(st.map(i => i.type), [], c.msgs[0].text.slice(0, 40));
    }
  });

  test('C4 · regression floors at the values measured 2026-11-24 (synthetic corpus)', () => {
    const c = r.perCategory;
    assert.ok(c.commitment.recall >= 1 && c.commitment.precision >= 0.95, JSON.stringify(c.commitment));
    assert.ok(c.task.recall >= 1 && c.task.precision >= 0.94, JSON.stringify(c.task));
    assert.ok(c.decision.recall >= 0.93 && c.decision.precision >= 0.93, JSON.stringify(c.decision));
    assert.ok(r.statusAccuracy >= 0.97);
  });

  test('C3 · nothing is user-confirmed; an uncertain item is never explicit', () => {
    for (const c of CORPUS) for (const i of thread('x', c.msgs).items) {
      assert.equal(i.userConfirmed, false);
      if (i.certainty === 'uncertain') assert.equal(i.explicit, false, c.theme);
    }
  });
});
