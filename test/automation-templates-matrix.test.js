// Recette des dix modèles d'automatisation : données et événements simulés, aucune IA, aucun réseau, aucune base réelle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createStudio } from '../src/studio.js';
import { loadAgentFiles } from '../src/agent-files.js';
import { createAutomationRunner } from '../src/automation-run.js';
import { AUTOMATION_TEMPLATES } from '../src/automation-templates.js';
import { nextSlots } from '../src/automation-schedule.js';

const { profiles } = loadAgentFiles(fileURLToPath(new URL('../.claude/agents', import.meta.url)));
const setup = () => { const s = createStudio(':memory:', { automationIdentity: 'matrix-pc', shopConnector: null, env: {} }); s.syncAgentFiles(profiles); return s; };

test('ten templates ship, each inactive, without AI, daily at 09:00 Europe/Paris', () => {
  assert.equal(AUTOMATION_TEMPLATES.length, 10);
  assert.equal(new Set(AUTOMATION_TEMPLATES.map((t) => t.agentSlug)).size, 10, 'one distinct agent per template');
  for (const t of AUTOMATION_TEMPLATES) {
    assert.equal(t.allowAi, false, t.name);
    assert.deepEqual(t.trigger, { kind: 'time', schedule: { kind: 'daily', time: '09:00', zone: 'Europe/Paris' } }, t.name);
    assert.ok(t.perDay <= 5 && t.cooldownMinutes >= 60, `${t.name}: bounded frequency`);
  }
});

test('09:00 Paris maps to 08:00Z in winter and 07:00Z in summer, and never repeats across the clock change', () => {
  const [t] = AUTOMATION_TEMPLATES;
  assert.equal(nextSlots(t.trigger.schedule, '2026-12-06T12:00:00Z', 1)[0], '2026-12-07T08:00:00.000Z');
  assert.equal(nextSlots(t.trigger.schedule, '2027-07-01T12:00:00Z', 1)[0], '2027-07-02T07:00:00.000Z');
  const around = nextSlots(t.trigger.schedule, '2027-03-26T12:00:00Z', 3);
  assert.deepEqual(around, ['2027-03-27T08:00:00.000Z', '2027-03-28T07:00:00.000Z', '2027-03-29T07:00:00.000Z']);
  assert.equal(new Set(around).size, around.length);
});

test('every template is saved disabled, refuses activation without a designated executor, and a manual run never calls an AI engine', async () => {
  const s = setup();
  try {
    for (const t of AUTOMATION_TEMPLATES) {
      const saved = s.automation.save(t);
      assert.equal(saved.enabled, false, `${t.name} must start disabled`);
      assert.throws(() => s.automation.activate(saved.id, { confirm: true }), (e) => e.status === 409, `${t.name}: no executor, no activation`);
    }
    assert.equal(s.automation.list().filter((r) => r.enabled).length, 0);
    s.automation.designate({ confirm: true });
    const runner = createAutomationRunner({ studio: s });
    for (const rule of s.automation.list()) s.automation.manual(rule.id, { confirm: true });
    for (let i = 0; i < 40 && s.automation.history().some((h) => ['queued', 'collecting', 'evaluating'].includes(h.state)) || i === 0; i += 1) await runner.tick(); // one active occurrence at a time (LIMITS.active)
    const history = s.automation.history();
    assert.equal(history.length, 10, 'one occurrence per manual run, none duplicated by repeated polling');
    for (const h of history) assert.ok(['done', 'blocked'].includes(h.state), `occurrence ends honestly (got ${h.state})`);
    assert.equal(s.comm.recentRuns().length, 0, 'no AI run was started');
    assert.equal(s.comm.listTasks().length, 0, 'no AI task was created');
    assert.equal(s.automation.list().filter((r) => r.enabled).length, 0, 'running manually never enables a rule');
  } finally { s.close(); }
});

test('general suspension: no manual occurrence of any template produces a mission, and resuming enables nothing', async () => {
  const s = setup();
  try {
    s.automation.designate({ confirm: true });
    const ids = AUTOMATION_TEMPLATES.map((t) => s.automation.save(t).id);
    s.automation.pause(true);
    for (const id of ids) { try { s.automation.manual(id, { confirm: true }); } catch (e) { assert.equal(e.status, 409); } }
    const runner = createAutomationRunner({ studio: s });
    await runner.tick(); await runner.tick();
    assert.equal(s.listMissions().length, 0, 'suspended: no mission created');
    assert.equal(s.comm.listTasks().length, 0);
    assert.ok(!s.automation.history().some((h) => ['done', 'dispatched'].includes(h.state)), 'suspended: nothing completes or dispatches');
    s.automation.pause(false);
    assert.equal(s.automation.list().filter((r) => r.enabled).length, 0, 'resuming does not enable anything');
  } finally { s.close(); }
});

// --- plafonds d'exécutions : une automatisation ne contourne jamais le quota local ---------------------------------------------
import { createOrchestrator } from '../src/comm-run.js';
test('un quota journalier atteint garde la tâche d’une automatisation en file : aucun modèle appelé, rien d’exécuté en douce', async () => {
  const s = createStudio(':memory:', { automationIdentity: 'caps-pc', shopConnector: null, env: {} });
  s.syncAgentFiles(profiles);
  try {
    let calls = 0;
    s.comm.setLimits({ runsPerDay: 1 });
    s.comm.startRun({ agentId: s.comm.agentOfSlug('sophia'), kind: 'reply' }); // le quota du jour est déjà consommé par ailleurs
    s.automation.designate({ confirm: true });
    const d = s.automation.save({ name: 'Suivi', agentSlug: 'olivia', objective: 'Résumer les états accessibles', sources: ['missions'], allowAi: true, trigger: { kind: 'time', schedule: { kind: 'daily', time: '09:00' } } });
    s.automation.activate(d.id, { confirm: true, ai: true }); s.automation.manual(d.id, { confirm: true });
    const worker = createAutomationRunner({ studio: s }); await worker.tick();
    const orch = createOrchestrator({ studio: s, profiles: () => profiles, runner: async () => { calls += 1; return 'ne doit pas être appelé'; } });
    orch.pump(); await orch.idle(); await worker.tick();
    assert.equal(calls, 0);
    assert.equal(orch.activity().lastPump.quota, true);
    assert.equal(s.comm.listTasks({ state: 'queued' }).length, 1, 'la tâche attend demain, elle n’est ni perdue ni lancée');
  } finally { s.close(); }
});
