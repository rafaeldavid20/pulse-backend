import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { registerIssueReadTools } from '../mcp/tools/read-issues';
import { COMPACT_BUDGET, compactPage } from '../mcp/tools/compact-issue';

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Firestore emulator required');
if (!getApps().length) initializeApp({ projectId: 'pulse-integration' });
const db = getFirestore();
const workspaceId = `ws-compact-${process.pid}`;
const id = `issue-compact-${process.pid}`;
const projectId = `project-compact-${process.pid}`;
const criteria = [1, 2, 3].map(n => ({ id: `criterion-${n}`, text: `Criterion ${n}` }));
const description = 'Texto 😀 漢字 " \\ '.repeat(2500);

function handlers(workspace: string) {
  const map = new Map<string, Function>();
  registerIssueReadTools({ tool: (name: string, ...args: any[]) => map.set(name, args.at(-1)) } as any, { workspaceId: workspace } as any);
  return map;
}
async function readPages(map: Map<string, Function>, tool: string) {
  let continuation: string | undefined;
  let joined = '', count = 0, max = 0;
  do {
    const result = await map.get(tool)!({ identifier: id, view: 'compact', continuation });
    const bytes = Buffer.byteLength(JSON.stringify(result)) + 1024;
    max = Math.max(max, bytes);
    assert.ok(bytes <= COMPACT_BUDGET);
    const page = JSON.parse(result.content[0].text);
    assert.equal(page.format, 'json-fragments-v1');
    joined += page.fragment;
    continuation = page.continuation;
    count++;
  } while (continuation);
  return { data: JSON.parse(joined), count, max };
}

test('compact MCP pages reconstruct large Unicode fields and current findings while preserving IDs and isolation', async () => {
  await db.collection('projects').doc(projectId).set({ workspaceId, definitionOfDone: [{ id: 'dod-1', text: 'Terminado 😀', severity: 'major' }] });
  await db.collection('issues').doc(id).set({ id, workspaceId, identifier: 'TES-387', title: 'Synthetic', description, status: 'in_progress', projectId, acceptanceCriteria: criteria,
    review: { attempt: 1, state: 'changes_requested', history: [{ attempt: 1, findings: [{ id: 'old', status: 'open', message: 'old' }] }], findings: [{ id: 'current', status: 'open', severity: 'major', criterionId: 'criterion-2', message: 'fix' }, { id: 'fixed', status: 'fixed', message: 'fixed' }] }, gitRefs: [] });
  await db.collection('comments').doc(`comment-${process.pid}`).set({ issueId: id, workspaceId, body: 'long comment '.repeat(3000) });
  const map = handlers(workspaceId);
  for (const tool of ['pulse_get_issue', 'pulse_get_review_context']) {
    const { data, count, max } = await readPages(map, tool);
    assert.ok(count > 1);
    assert.equal(data.issue.description, description);
    assert.deepEqual(data.criteria, criteria);
    assert.equal(data.definitionOfDone[0].id, 'dod-1');
    assert.deepEqual(data.review.findings.map((f: any) => f.id), ['current']);
    assert.equal(data.review.findings[0].criterionId, 'criterion-2');
    assert.deepEqual({ identifier: data.issue.identifier, findingId: data.review.findings[0].id, resolution: 'fixed' }, { identifier: 'TES-387', findingId: 'current', resolution: 'fixed' });
    assert.deepEqual({ identifier: data.issue.identifier, checks: data.criteria.map((c: any) => ({ criterionId: c.id, result: 'met', evidence: 'fixture test' })) }, { identifier: 'TES-387', checks: criteria.map(c => ({ criterionId: c.id, result: 'met', evidence: 'fixture test' })) });
    const invalid = await map.get(tool)!({ identifier: id, view: 'compact', continuation: 'bad' });
    assert.match(JSON.parse(invalid.content[0].text).error, /Invalid/);
    const denied = await handlers('other-workspace').get(tool)!({ identifier: id, view: 'compact' });
    assert.equal(JSON.parse(denied.content[0].text).found, false);
    const full = await map.get(tool)!({ identifier: id });
    console.log(`${tool}: full=${Buffer.byteLength(JSON.stringify(full))} compact_pages=${count} max_envelope_bytes=${max}`);
  }
  // Simulate an inline-only client: it rejects output over 8192 bytes, without
  // writing or reading the CLI's temporary output files.
  await db.collection('issues').doc(id).update({ description: 'Reproduction inspired by TES-387', 'review.history': [{ attempt: 1, findings: [{ id: 'historical', status: 'open', message: 'historial '.repeat(2500) }] }] });
  for (const tool of ['pulse_get_issue', 'pulse_get_review_context']) {
    const full = await map.get(tool)!({ identifier: id });
    const compact = await map.get(tool)!({ identifier: id, view: 'compact' });
    const fullBytes = Buffer.byteLength(JSON.stringify(full)) + 1024;
    const compactBytes = Buffer.byteLength(JSON.stringify(compact)) + 1024;
    assert.ok(fullBytes > COMPACT_BUDGET);
    assert.ok(compactBytes <= COMPACT_BUDGET);
    const page = JSON.parse(compact.content[0].text);
    assert.equal(page.continuation, null);
    assert.equal(JSON.parse(page.fragment).review.findings[0].id, 'current');
    console.log(`inline simulation ${tool}: full=${fullBytes} compact=${compactBytes} limit=${COMPACT_BUDGET}`);
  }
  await db.collection('projects').doc(projectId).update({ definitionOfDone: [] });
  assert.deepEqual((await readPages(map, 'pulse_get_issue')).data.definitionOfDone, []);
});

test('fragments reconstruct oversized criteria, DoD and findings without loss or duplicates', () => {
  const value = { criteria: [{ id: 'c', text: '語😀'.repeat(6000) }], definitionOfDone: [{ id: 'd', text: '終😀'.repeat(6000) }], findings: [{ id: 'f', criterionId: 'c', message: '修😀'.repeat(6000) }] };
  let continuation: string | undefined, text = '', pages = 0;
  do {
    const response = compactPage(value, continuation);
    assert.ok(Buffer.byteLength(JSON.stringify(response)) + 1024 <= COMPACT_BUDGET);
    const page = JSON.parse(response.content[0].text);
    text += page.fragment;
    continuation = page.continuation;
    pages++;
  } while (continuation);
  assert.ok(pages > 3);
  assert.deepEqual(JSON.parse(text), value);
});
