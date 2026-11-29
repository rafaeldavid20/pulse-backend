import { ReturnToAgentAction } from '../actions/reviews/return-to-agent';
import { ReleaseIssueAction } from '../actions/issues/release-issue';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'crypto';
import { initializeApp, getApps } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { RequestReworkAction } from '../actions/reviews/request-rework';
import { runnerJobSigningPrivateKey } from '../common/secrets';
import { todayKey } from '../common/utils/dispatch-counter';
import { agentDispatchTrigger } from '../triggers/agent-dispatch';
import { buildMcpTransport } from '../mcp/server';
import { McpPrincipal } from '../mcp/auth';
import { enqueueRunnerJob } from '../common/utils/runner-jobs';
import { reworkRepositories } from '../common/utils/human-rework';

if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Firestore Emulator required.');
if (!getApps().length) initializeApp({ projectId: 'pulse-integration' });
const db = getFirestore();
const privateKey = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
runnerJobSigningPrivateKey.value = () => privateKey;

async function fixture() {
  const suffix = randomBytes(8).toString('hex');
  const workspaceId = `ws-human-${suffix}`, projectId = `project-${suffix}`, issueId = `issue-${suffix}`;
  const agentId = `dev-${suffix}`, qaId = `qa-${suffix}`, runnerId = `runner-${suffix}`;
  const owner = `human-${suffix}`, other = `other-${suffix}`, admin = `admin-${suffix}`;
  const refs = [{ repoFullName: 'owner/backend', branch: `pul/int-${suffix}`, prNumber: 1, prState: 'open', headSha: 'a'.repeat(40) }];
  const now = new Date().toISOString();
  const issue = { id: issueId, identifier: `INT-${parseInt(suffix.slice(0, 8), 16)}`, workspaceId, projectId, status: 'in_review',
    assigneeId: owner, responsibleMemberId: owner, execution: { agentId, mode: 'personal', assignedBy: owner },
    agent: { state: 'idle' }, git: refs[0], gitRefs: refs,
    review: { state: 'changes_requested', attempt: 1, reviewerId: qaId,
      findings: [{ id: 'finding-1', severity: 'major', status: 'open', repoFullName: 'owner/backend', message: 'Fix regression' }], history: [] } };
  await Promise.all([
    db.collection('workspaces').doc(workspaceId).set({ dailyDispatchLimit: 20, maxRunsPerIssue: 6 }),
    ...[[owner, 'member'], [other, 'member'], [admin, 'admin'], [agentId, 'member'], [qaId, 'member']].map(([uid, role]) => db.collection('members').doc(`${workspaceId}_${uid}`).set({ workspaceId, userId: uid, role, isAgent: [agentId, qaId].includes(uid) })),
    db.collection('issues').doc(issueId).set(issue),
    db.collection('projects').doc(projectId).set({ workspaceId, repoFullNames: ['owner/backend', 'owner/app'] }),
    db.collection('github_installations').doc(workspaceId).set({ workspaceId, repositoryFullNames: ['owner/backend', 'owner/app'] }),
    db.collection('agents').doc(agentId).set({ id: agentId, workspaceId, role: 'dev', kind: 'codex', ownerMemberId: owner, visibility: 'personal', enabled: true, autonomousMode: true, runnerId }),
    db.collection('agents').doc(qaId).set({ id: qaId, workspaceId, role: 'qa', kind: 'codex', enabled: true, qaMode: 'shadow', maxReviewAttempts: 2 }),
    db.collection('runners').doc(runnerId).set({ id: runnerId, workspaceId, ownerMemberId: owner, status: 'online', maxConcurrentJobs: 10,
      lastHeartbeatAt: now, readinessCheckedAt: now, readiness: { workspaceId, jobProtocolVersion: 3, partialRecoveryVersion: 1,
        identities: [{ agentId, kind: 'codex', role: 'dev' }], providers: { codex: { cli: true, session: true } },
        githubApps: ['owner/backend', 'owner/app'].map(repo => ({ repo, projectId, appId: '1', installationId: '2', slug: 'test-app', base: 'main', ready: true })) } }),
  ]);
  return { ...issue, issueId, agentId, qaId, runnerId, owner, other, admin };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const request = (f: Fixture, caller = f.owner, comment = 'Corregí los findings de QA y actualizá el mismo PR.') =>
  new RequestReworkAction({ actionCode: 'reviews.requestRework', data: { issueId: f.issueId, comment } }, caller).run();
async function counts(f: Fixture) {
  return { jobs: (await db.collection('runner_jobs').where('issueId', '==', f.issueId).get()).size,
    runs: (await db.collection('agent_runs').where('issueId', '==', f.issueId).get()).size,
    comments: (await db.collection('comments').where('issueId', '==', f.issueId).get()).size,
    budget: (await db.collection('agent_dispatch_counters').doc(`${f.workspaceId}_${todayKey()}`).get()).data()?.count || 0 };
}
async function trigger(f: Fixture) {
  const after = (await db.collection('issues').doc(f.issueId).get()).data()!;
  await agentDispatchTrigger.run({ params: { issueId: f.issueId }, data: {
    before: { data: () => ({ ...after, review: { ...after.review, state: 'pending' } }) }, after: { data: () => after },
  } } as any);
}

test('a human can authorize exactly one development run above budget with an audit record', async () => {
  const f = await fixture();
  await db.collection('workspaces').doc(f.workspaceId).update({maxRunsPerIssue:0, dailyDispatchLimit:0});
  const invoke = (caller: string, budgetExceptions: string[], requestId: string) => new RequestReworkAction({actionCode:'issues.requestDevelopment', data:{issueId:f.issueId, requestId, budgetExceptions}}, caller, undefined, 'issues.requestDevelopment').run();
  assert.equal((await invoke(f.owner, [], 'request000')).success, false);
  assert.equal((await invoke(f.other, ['issue-run-limit','daily-dispatch-limit'], 'request001')).success, false);
  const results = await Promise.all([invoke(f.owner, ['issue-run-limit','daily-dispatch-limit'], 'request002'), invoke(f.owner, ['issue-run-limit','daily-dispatch-limit'], 'request003')]);
  assert.equal(results.filter(r => r.success).length, 1);
  const run = (await db.collection('agent_runs').doc(results.find(r => r.success)!.data!.jobId).get()).data()!;
  assert.deepEqual(run.budgetOverride.reasons, ['issue-run-limit','daily-dispatch-limit']);
  assert.equal(run.budgetOverride.requestedBy, f.owner);
  assert.equal((await counts(f)).budget, 1);
  assert.equal((await db.collection('issues').doc(f.issueId).get()).data()!.manualBudgetHold, true);
  await trigger(f);
  assert.equal((await counts(f)).jobs, 1);
});

test('manual continuation resumes one pending repository handoff after an exceptional run', async () => {
  const f = await fixture();
  const entry = {repoFullName:'owner/app', requestedAt:new Date().toISOString(), summary:'Completar app'};
  await db.collection('issues').doc(f.issueId).update({manualBudgetHold:true, pendingRepoWork:[entry]});
  await db.collection('workspaces').doc(f.workspaceId).update({maxRunsPerIssue:0});
  await trigger(f);
  assert.equal((await db.collection('issues').doc(f.issueId).get()).data()!.pendingRepoWork[0].dispatchedAt, undefined, 'automatic dispatch must not consume the pending handoff');
  const invoke = (who: string, budgetExceptions: string[]) => new RequestReworkAction({actionCode:'issues.requestDevelopment', data:{issueId:f.issueId, requestId:'handoff-request-1', budgetExceptions}}, who, undefined, 'issues.requestDevelopment').run();
  const preview = await new RequestReworkAction({actionCode:'issues.developmentStatus', data:{issueId:f.issueId}}, f.owner, undefined, 'issues.developmentStatus').run();
  assert.equal(preview.data?.mode, 'handoff');
  assert.equal((await invoke(f.other, ['issue-run-limit'])).success, false);
  assert.equal((await invoke(f.owner, [])).success, false);
  const result = await invoke(f.owner, ['issue-run-limit']);
  assert.equal(result.success, true, JSON.stringify(result));
  const job = (await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.equal(job.mode, 'handoff'); assert.equal(job.repoFullName, 'owner/app');
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.ok(issue.pendingRepoWork[0].dispatchedAt); assert.equal(issue.manualBudgetHold, true);
  assert.equal((await invoke(f.owner, ['issue-run-limit'])).data?.jobId, job.id, 'the receipt is idempotent');
  assert.equal((await counts(f)).jobs, 1);
});

test('human request after shadow rejection signs the existing PR branch and preserves ownership, QA and findings', async () => {
  const f = await fixture();
  await trigger(f);
  assert.deepEqual(await counts(f), { jobs: 0, runs: 0, comments: 0, budget: 0 }, 'shadow QA must not dispatch automatically');
  const result = await request(f); assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(await counts(f), { jobs: 1, runs: 1, comments: 1, budget: 1 });
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(issue.status, 'in_progress'); assert.equal(issue.assigneeId, f.owner); assert.equal(issue.responsibleMemberId, f.owner);
  assert.deepEqual(issue.execution, f.execution); assert.deepEqual(issue.gitRefs, f.gitRefs);
  assert.deepEqual(issue.review.findings, f.review.findings); assert.deepEqual(issue.review.history, []);
  assert.equal(issue.review.attempt, 1); assert.equal(issue.review.reworkDispatchedForAttempt, 1); assert.equal(issue.runBudgetResetAt, undefined);
  assert.equal((await db.collection('agents').doc(f.qaId).get()).data()!.qaMode, 'shadow');
  const job = (await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.equal(job.mode, 'rework'); assert.deepEqual(job.contextRepos, ['owner/backend'], 'unrelated project repos have no PR branch to correct');
  assert.equal(job.publicationTargets[0].branch, f.git.branch); assert.equal(job.publicationTargets[0].repo, f.git.repoFullName);
  assert.equal((await db.collection('agent_runs').doc(job.id).get()).data()!.requestedBy, f.owner);
});

test('concurrent human requests and automatic enforce dispatch reserve exactly one correction', async () => {
  const f = await fixture();
  await db.collection('agents').doc(f.qaId).update({ qaMode: 'enforce' });
  await Promise.all([request(f), request(f), trigger(f)]);
  assert.equal((await counts(f)).jobs, 1); assert.equal((await counts(f)).runs, 1); assert.equal((await counts(f)).budget, 1);
  const comments = (await counts(f)).comments; assert.ok(comments <= 1);
  assert.equal((await db.collection('agents').doc(f.qaId).get()).data()!.qaMode, 'enforce');
});

test('automatic enforce rework continues to use the existing PR rather than inventing unrelated branches', async () => {
  const f = await fixture(); await db.collection('agents').doc(f.qaId).update({ qaMode: 'enforce' });
  await trigger(f); assert.deepEqual(await counts(f), { jobs: 1, runs: 1, comments: 0, budget: 1 });
  const job = (await db.collection('runner_jobs').where('issueId', '==', f.issueId).get()).docs[0].data();
  assert.deepEqual(job.contextRepos, ['owner/backend']); assert.equal(job.publicationTargets[0].branch, f.git.branch);
});

for (const caller of ['other', 'agentId', 'qaId'] as const) test(`human action rejects ${caller} without dispatching or changing the issue`, async () => {
  const f = await fixture(); const before = (await db.collection('issues').doc(f.issueId).get()).data();
  assert.equal((await request(f, f[caller])).success, false); assert.deepEqual(await counts(f), { jobs: 0, runs: 0, comments: 0, budget: 0 });
  assert.deepEqual((await db.collection('issues').doc(f.issueId).get()).data(), before);
});

test('public dev requires a human admin, while member-created personal access has no authority over other owners', async () => {
  const f = await fixture(); await db.collection('agents').doc(f.agentId).update({ visibility: 'public' });
  assert.equal((await request(f, f.owner)).success, false); assert.equal((await request(f, f.admin)).success, true);
});

test('enqueue revalidates closed, merged and newly added PRs after the initial human request snapshot', async () => {
  for (const change of ['closed', 'merged', 'new-pr']) {
    const f = await fixture();
    const contextRepos = reworkRepositories(f, ['owner/backend', 'owner/app'], 'owner/backend');
    const gitRefs = change === 'new-pr'
      ? [...f.gitRefs, { repoFullName: 'owner/app', branch: 'pul/new-app-pr', prNumber: 2, prState: 'open' }]
      : [{ ...f.gitRefs[0], prState: change }];
    await db.collection('issues').doc(f.issueId).update({ gitRefs, status: 'in_progress' });
    await assert.rejects(enqueueRunnerJob(db, {
      workspaceId: f.workspaceId, projectId: f.projectId, issueId: f.issueId, agentId: f.agentId,
      runnerId: f.runnerId, repoFullName: 'owner/backend', contextRepos, mode: 'rework',
    }, privateKey, 'runner-job-v1', { mode: 'rework', attempt: 1, requestedBy: f.owner, comment: 'Corregir QA' }));
    assert.deepEqual(await counts(f), { jobs: 0, runs: 0, comments: 0, budget: 0 });
  }
});

for (const [name, collection, patch] of [
  ['revoked Runner', 'runners', { revokedAt: new Date().toISOString() }],
  ['stale preparation', 'runners', { readinessCheckedAt: '2000-01-01T00:00:00Z' }],
  ['archived agent', 'agents', { archivedAt: new Date().toISOString() }],
  ['foreign agent', 'agents', { workspaceId: 'foreign' }],
  ['paused workspace', 'workspaces', { agentsPaused: true }],
  ['daily dispatch limit', 'workspaces', { dailyDispatchLimit: 0 }],
  ['issue run limit', 'workspaces', { maxRunsPerIssue: 0 }],
] as const) test(`human request respects ${name} and consumes nothing on failure`, async () => {
  const f = await fixture(); const id = collection === 'runners' ? f.runnerId : collection === 'agents' ? f.agentId : f.workspaceId;
  await db.collection(collection).doc(id).update(patch);
  assert.equal((await request(f)).success, false); assert.deepEqual(await counts(f), { jobs: 0, runs: 0, comments: 0, budget: 0 });
});

test('review limits, terminal issue and missing/closed PR never emit a new task or reset budgets', async () => {
  for (const patch of [{ 'review.attempt': 2 }, { status: 'done' }, { 'review.state': 'needs_human' }, { gitRefs: [{ repoFullName: 'owner/backend', prNumber: 1, prState: 'closed', branch: 'pul/closed' }] }]) {
    const f = await fixture(); await db.collection('issues').doc(f.issueId).update(patch);
    assert.equal((await request(f)).success, false); assert.equal((await counts(f)).jobs, 0);
    assert.equal((await db.collection('issues').doc(f.issueId).get()).data()!.runBudgetResetAt, undefined);
  }
});

async function mcp(f: Fixture, overrides: Partial<McpPrincipal> = {}) {
  const transport = await buildMcpTransport({ workspaceId: f.workspaceId, agentId: null, createdBy: f.owner, scopes: ['issues:write'], source: 'api_key', ...overrides });
  try {
    const response = await transport.handleRequest(new Request('http://localhost/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pulse_request_rework', arguments: { identifier: f.identifier, comment: 'Corregir los findings de QA.' } } }) }));
    const body: any = await response.json();
    return JSON.parse(body.result.content[0].text);
  } finally { await transport.close(); }
}
test('MCP personal access can request rework; missing scope and agent credentials are denied', async () => {
  const f = await fixture();
  assert.match((await mcp(f, { scopes: ['issues:read'] })).error, /scope/);
  assert.match((await mcp(f, { agentId: f.agentId })).error, /personal/);
  assert.match((await mcp(f, { agentId: f.qaId, scopes: ['reviews:write'] })).error, /scope/);
  assert.match((await mcp(f, { workspaceId: 'foreign' })).error, /No issue/);
  assert.equal((await counts(f)).jobs, 0);
  const result = await mcp(f); assert.ok(result.jobId, JSON.stringify(result)); assert.equal(result.mode, 'rework'); assert.equal((await counts(f)).jobs, 1);
});

const development = (f: Fixture, requestId: string, caller = f.owner) =>
  new RequestReworkAction({ actionCode: 'issues.requestDevelopment', data: { issueId: f.issueId, requestId } }, caller, undefined, 'issues.requestDevelopment').run();
const developmentStatus = (f: Fixture) =>
  new RequestReworkAction({ actionCode: 'issues.developmentStatus', data: { issueId: f.issueId } }, f.owner, undefined, 'issues.developmentStatus').run();
async function initialFailure(f: Fixture) {
  await db.collection('issues').doc(f.issueId).update({ review: null, git: null, gitRefs: [], status: 'in_progress', agent: { state: 'blocked', blockedReason: 'Old preflight failure' } });
  await db.collection('agents').doc(f.agentId).update({ autonomousMode: false });
}

test('releasing incomplete QA corrections keeps the issue in progress and retryable', async () => {
  const f = await fixture();
  await db.collection('issues').doc(f.issueId).update({ status: 'in_progress', agent: { state: 'idle' } });
  const released = await new ReleaseIssueAction({ actionCode: 'issues.release', data: { id: f.issueId, reason: 'Quedan hallazgos por corregir.' } }, f.owner).run();
  assert.equal(released.success, true, JSON.stringify(released));
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(issue.status, 'in_progress');
  assert.equal(issue.review.state, 'changes_requested');
  assert.equal(issue.execution.agentId, f.agentId);
  const result = await development(f, 'continue-after-release');
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data!.mode, 'rework');
});

test('releasing a returned human review also keeps the correction in progress', async () => {
  const f = await fixture();
  await db.collection('issues').doc(f.issueId).update({ status: 'in_progress', agent: { state: 'idle' }, runBudgetResetBy: f.owner, runBudgetResetAt: new Date().toISOString(), review: { state: 'pending', attempt: 0, history: [{ ...f.review, state: 'needs_human' }] } });
  const released = await new ReleaseIssueAction({ actionCode: 'issues.release', data: { id: f.issueId, reason: 'Quedan correcciones.' } }, f.owner).run();
  assert.equal(released.success, true, JSON.stringify(released));
  assert.equal((await db.collection('issues').doc(f.issueId).get()).get('status'), 'in_progress');
  assert.equal((await development(f, 'resume-returned-review')).data!.mode, 'rework');
});

for (const status of ['todo', 'in_progress']) {
  test(`manual development selects task or all QA corrections from ${status}`, async () => {
    const fresh = await fixture();
    await initialFailure(fresh);
    await db.collection('issues').doc(fresh.issueId).update({ status });
    assert.equal((await development(fresh, `start-${status}`)).data!.mode, 'task');
    const reviewed = await fixture();
    await db.collection('issues').doc(reviewed.issueId).update({ status });
    const result = await development(reviewed, `correct-${status}`);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.data!.mode, 'rework');
    const job = (await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
    assert.equal(job.mode, 'rework');
    const comment = (await db.collection('comments').doc(`cmt-${job.id}`).get()).data()!;
    assert.match(comment.body, /incluso los marcados como corregidos/);
  });
}

test('manual initial preflight recovery needs neither status cycling nor autonomous mode', async () => {
  const f = await fixture(); await initialFailure(f);
  assert.equal((await developmentStatus(f)).data!.available, true);
  const result = await development(f, 'initial-manual'); assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data!.mode, 'task');
  const after = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(after.status, 'in_progress'); assert.equal(after.assigneeId, f.owner); assert.deepEqual(after.execution, f.execution);
  assert.equal(after.agent.blockedReason, undefined);
  assert.equal((await db.collection('agents').doc(f.agentId).get()).data()!.autonomousMode, false);
  assert.equal((await developmentStatus(f)).data!.state, 'queued');
});

test('TES-294 residual claim and rework mark recover both PR branches and preserve each retry receipt', async () => {
  const f = await fixture();
  const refs = [...f.gitRefs, { repoFullName: 'owner/app', branch: 'pul/existing-app', prNumber: 2, prState: 'draft', headSha: 'b'.repeat(40) }];
  await db.collection('issues').doc(f.issueId).update({ gitRefs: refs, status: 'in_progress', 'agent.state': 'claimed', 'agent.claimedBy': f.agentId, 'agent.claimedAt': new Date().toISOString(), 'review.reworkDispatchedForAttempt': 1 });
  await db.collection('agents').doc(f.agentId).update({ autonomousMode: false });
  const result = await development(f, 'recover-rework-1'); assert.equal(result.success, true, JSON.stringify(result));
  const job = (await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.equal(job.mode, 'rework'); assert.deepEqual(job.contextRepos, ['owner/app', 'owner/backend']);
  assert.deepEqual(job.publicationTargets.map((t: any) => t.branch).sort(), refs.map(r => r.branch).sort());
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(issue.agent.claimedBy, undefined); assert.equal(issue.assigneeId, f.owner);
  assert.deepEqual(issue.gitRefs, refs); assert.deepEqual(issue.review.findings, f.review.findings); assert.deepEqual(issue.review.history, []);
  await db.collection('runner_jobs').doc(job.id).update({ status: 'failed' });
  assert.equal((await developmentStatus(f)).data!.state, 'failed');
  const retried = await development(f, 'recover-rework-2'); assert.equal(retried.success, true, JSON.stringify(retried));
  assert.notEqual(retried.data!.jobId, job.id); assert.equal((await counts(f)).jobs, 2);
  assert.equal((await db.collection('development_requests').where('issueId', '==', f.issueId).get()).size, 2);
});

test('request IDs deduplicate concurrency, network retries, reload and terminal completion', async () => {
  const f = await fixture(); await initialFailure(f);
  const results = await Promise.all(Array.from({ length: 5 }, () => development(f, 'same-network-request')));
  assert.ok(results.every(r => r.success), JSON.stringify(results));
  assert.equal(new Set(results.map(r => r.data!.jobId)).size, 1);
  assert.equal((await counts(f)).jobs, 1); assert.equal((await counts(f)).budget, 1);
  const id = results[0].data!.jobId;
  await db.collection('runner_jobs').doc(id).update({ status: 'expired', expiresAt: '2000-01-01T00:00:00Z' });
  assert.equal((await development(f, 'same-network-request')).data!.jobId, id);
  await db.collection('issues').doc(f.issueId).update({ status: 'done' });
  assert.equal((await development(f, 'same-network-request')).data!.jobId, id);
  assert.equal((await development(f, 'new-request-closed')).success, false); assert.equal((await counts(f)).jobs, 1);
});

for (const kind of ['pending', 'delivered', 'lease', 'run-lease'] as const) test(`live ${kind} blocks recovery regardless of stale claim date`, async () => {
  const f = await fixture(); await initialFailure(f);
  await db.collection('issues').doc(f.issueId).update({ 'agent.state': 'claimed', 'agent.claimedAt': '2000-01-01T00:00:00Z' });
  const future = new Date(Date.now() + 60_000).toISOString();
  if (kind === 'lease') await db.collection('issues').doc(f.issueId).update({ agentActivity: { host: { role: 'dev', expiresAt: future } } });
  else if (kind === 'run-lease') await db.collection('agent_runs').doc(`live-${f.issueId}`).set({ issueId: f.issueId, workspaceId: f.workspaceId, role: 'dev', activityExpiresAt: future });
  else await db.collection('runner_jobs').doc(`live-${f.issueId}`).set({ id: `live-${f.issueId}`, issueId: f.issueId, agentId: f.agentId, runnerId: 'a-different-runner', mode: 'task', status: kind, issuedAt: new Date().toISOString(), expiresAt: future });
  const before = (await db.collection('issues').doc(f.issueId).get()).data();
  const status = await developmentStatus(f); assert.equal(status.data!.active, true); assert.equal(status.data!.available, false);
  assert.equal(status.data!.state, ['lease', 'run-lease'].includes(kind) ? 'running' : 'queued');
  assert.equal((await development(f, 'must-not-dispatch')).success, false);
  assert.deepEqual((await db.collection('issues').doc(f.issueId).get()).data(), before); assert.equal((await counts(f)).budget, 0);
});

test('expired jobs/leases reconcile transactionally; distinct concurrent requests reserve one replacement', async () => {
  const f = await fixture(); await initialFailure(f);
  const old = db.collection('runner_jobs').doc(`rjob-old-${f.issueId}`);
  await old.set({ id:old.id, workspaceId:f.workspaceId, projectId:f.projectId, issueId: f.issueId, agentId: f.agentId, runnerId: f.runnerId, repoFullName:'owner/backend', contextRepos:['owner/backend','owner/app'], issuedAt:'1999-12-31T00:00:00Z', mode: 'task', status: 'delivered', expiresAt: '2000-01-01T00:00:00Z' });
  await db.collection('issues').doc(f.issueId).update({ 'agent.state': 'claimed', agentActivity: { old: { role: 'dev', expiresAt: '2000-01-01T00:00:00Z' } } });
  const results = await Promise.all([development(f, 'replacement-one'), development(f, 'replacement-two')]);
  assert.equal(results.filter(r => r.success).length, 1); assert.equal((await counts(f)).budget, 1);
  assert.equal((await old.get()).data()!.status, 'expired');
});

for (const [name, collection, patch] of [
  ['Runner offline', 'runners', { status: 'offline' }], ['capacity', 'runners', { maxConcurrentJobs: 1 }],
  ['cost budget', 'workspaces', { issueCostCapUsd: 1 }], ['paused workspace', 'workspaces', { agentsPaused: true }],
] as const) test(`manual recovery reports ${name} without consuming budget`, async () => {
  const f = await fixture(); await initialFailure(f);
  await db.collection(collection).doc(collection === 'runners' ? f.runnerId : f.workspaceId).update(patch);
  if (name === 'capacity') await db.collection('runner_jobs').doc(`other-${f.issueId}`).set({ issueId: 'another-issue', agentId: 'another-agent', runnerId: f.runnerId, status: 'pending', expiresAt: new Date(Date.now() + 60_000).toISOString() });
  if (name === 'cost budget') await db.collection('agent_runs').doc(`spent-${f.issueId}`).set({ issueId: f.issueId, workspaceId: f.workspaceId, costUsd: 2 });
  const status = await developmentStatus(f); assert.equal(status.data!.available, false); assert.ok(status.data!.reason);
  assert.equal((await development(f, 'blocked-manual')).success, false); assert.equal((await counts(f)).budget, 0);
});

test('preflight failure can recover with the same explicit request after Runner reconnects', async () => {
  const f = await fixture(); await initialFailure(f);
  await db.collection('runners').doc(f.runnerId).update({ status: 'offline' });
  assert.equal((await development(f, 'preflight-retry')).success, false);
  await db.collection('runners').doc(f.runnerId).update({ status: 'online', lastHeartbeatAt: new Date().toISOString() });
  assert.equal((await development(f, 'preflight-retry')).success, true); assert.equal((await counts(f)).jobs, 1);
});

test('manual development enforces human ownership and requires reopening terminal issues', async () => {
  for (const caller of ['other', 'agentId', 'qaId'] as const) {
    const f = await fixture(); await initialFailure(f);
    assert.equal((await development(f, 'permission-check', f[caller])).success, false); assert.equal((await counts(f)).jobs, 0);
  }
  for (const status of ['done', 'canceled']) {
    const f = await fixture(); await initialFailure(f); await db.collection('issues').doc(f.issueId).update({ status });
    assert.equal((await development(f, 'closed-issue')).success, false); assert.match((await developmentStatus(f)).data!.reason, /Reabrí/);
  }
});

test('enqueue revalidates permission, repository, lease and agent capacity after a ready preview', async () => {
  for (const change of ['permission', 'repository', 'lease', 'agent-capacity']) {
    const f = await fixture(); await initialFailure(f);
    assert.equal((await developmentStatus(f)).data!.available, true);
    if (change === 'permission') await db.collection('members').doc(`${f.workspaceId}_${f.owner}`).delete();
    if (change === 'repository') await db.collection('projects').doc(f.projectId).update({ repoFullNames: ['owner/app'] });
    if (change === 'lease') await db.collection('agent_runs').doc(`late-${f.issueId}`).set({ issueId: f.issueId, agentId: f.agentId, workspaceId: f.workspaceId, activityExpiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (change === 'agent-capacity') await db.collection('agent_runs').doc(`other-live-${f.issueId}`).set({ issueId: 'another-issue', agentId: f.agentId, workspaceId: f.workspaceId, activityExpiresAt: new Date(Date.now() + 60_000).toISOString() });
    await assert.rejects(enqueueRunnerJob(db, {
      workspaceId: f.workspaceId, projectId: f.projectId, issueId: f.issueId, agentId: f.agentId, runnerId: f.runnerId,
      repoFullName: 'owner/backend', contextRepos: ['owner/backend', 'owner/app'], mode: 'task',
    }, privateKey, 'runner-job-v1', { mode: 'task', requestedBy: f.owner, requestId: `race-${change}` }));
    assert.equal((await counts(f)).jobs, 0); assert.equal((await counts(f)).budget, 0);
  }
});

async function returnedFixture() {
  const f = await fixture();
  const previous = { ...f.review, state: 'needs_human', attempt: 2 };
  await db.collection('issues').doc(f.issueId).update({ status: 'in_progress',
    review: { state: 'pending', attempt: 0, history: [previous] },
    runBudgetResetAt: new Date().toISOString(), runBudgetResetBy: f.owner });
  return { ...f, previous };
}
const returnedRequest = (f: Fixture, op: 'issues.requestDevelopment' | 'issues.developmentStatus', requestId = 'returned-request') =>
  new RequestReworkAction({ actionCode: op, data: { issueId: f.issueId, requestId } }, f.owner, undefined, op).run();

test('TES-294: legacy human return is available and resumes archived findings in the same PRs', async () => {
  const f = await returnedFixture();
  const preview = await returnedRequest(f, 'issues.developmentStatus');
  assert.equal(preview.success, true); assert.equal(preview.data?.available, true, JSON.stringify(preview));
  assert.equal(preview.data?.mode, 'rework');
  assert.equal((await db.collection('issues').doc(f.issueId).get()).data()!.review.state, 'pending', 'preview must not mutate');
  const result = await returnedRequest(f, 'issues.requestDevelopment');
  assert.equal(result.success, true, JSON.stringify(result));
  const job = (await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.equal(job.mode, 'rework'); assert.equal(job.publicationTargets[0].branch, f.git.branch);
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(issue.review.state, 'changes_requested'); assert.equal(issue.review.attempt, 0);
  assert.deepEqual(issue.review.findings, f.previous.findings); assert.equal(issue.review.reviewerId, f.qaId);
  assert.deepEqual(issue.review.history, [f.previous]);
  assert.deepEqual(issue.gitRefs, f.gitRefs); assert.deepEqual(issue.execution, f.execution);
  const replay = await returnedRequest(f, 'issues.requestDevelopment');
  assert.equal(replay.data?.jobId, job.id); assert.equal((await counts(f)).jobs, 1);
});

test('TES-294: Devolver al agente queues a continuation without requiring an autonomous agent', async () => {
  const f = await fixture();
  await db.collection('agents').doc(f.agentId).update({ autonomousMode: false });
  await db.collection('issues').doc(f.issueId).update({ 'review.state': 'needs_human', 'review.attempt': 2 });
  const result = await new ReturnToAgentAction({ actionCode: 'reviews.returnToAgent', data: {
    issueId: f.issueId, comment: 'Corregir el finding pendiente en los mismos PRs.',
  } }, f.owner).run();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data?.development.success, true, JSON.stringify(result));
  const job = (await db.collection('runner_jobs').doc(result.data!.development.data.jobId).get()).data()!;
  assert.equal(job.mode, 'rework'); assert.equal(job.publicationTargets[0].branch, f.git.branch);
  assert.equal((await counts(f)).jobs, 1);
});

test('returned pending review stays recoverable after offline failure without losing archived findings', async () => {
  const f = await returnedFixture();
  await db.collection('runners').doc(f.runnerId).update({ status: 'offline' });
  const before = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal((await returnedRequest(f, 'issues.requestDevelopment')).success, false);
  assert.deepEqual((await db.collection('issues').doc(f.issueId).get()).data(), before);
  await db.collection('runners').doc(f.runnerId).update({ status: 'online' });
  assert.equal((await returnedRequest(f, 'issues.requestDevelopment')).success, true);
});

test('ordinary pending QA or a zero attempt without a recorded human return cannot start rework', async () => {
  for (const reset of [false, true]) {
    const f = await returnedFixture();
    await db.collection('issues').doc(f.issueId).update(reset ? { 'review.history': [] } : { runBudgetResetBy: '' });
    assert.equal((await returnedRequest(f, 'issues.requestDevelopment')).success, false);
    assert.equal((await counts(f)).jobs, 0);
  }
});

test('returned review is revalidated against concurrent review changes at enqueue', async () => {
  const f = await returnedFixture();
  await db.collection('issues').doc(f.issueId).update({ 'review.state': 'needs_human' });
  await assert.rejects(enqueueRunnerJob(db, { workspaceId: f.workspaceId, projectId: f.projectId,
    issueId: f.issueId, agentId: f.agentId, runnerId: f.runnerId, repoFullName: 'owner/backend',
    contextRepos: ['owner/backend'], mode: 'rework' }, privateKey, 'runner-job-v1',
    { mode: 'rework', attempt: 0, requestedBy: f.owner, requestId: 'returned-stale' }));
  assert.equal((await counts(f)).jobs, 0);
});

test('returned attempt-zero rework can retry a failed job without renewing the human budget grant', async () => {
  const f = await returnedFixture();
  assert.equal((await request(f, f.other)).success, false, 'return metadata must not grant another member permission');
  const reset = (await db.collection('issues').doc(f.issueId).get()).data()!.runBudgetResetAt;
  const first = await returnedRequest(f, 'issues.requestDevelopment', 'returned-first');
  assert.equal(first.success, true, JSON.stringify(first));
  assert.equal((await returnedRequest(f, 'issues.developmentStatus')).data?.available, false, 'live job blocks another request');
  await db.collection('runner_jobs').doc(first.data!.jobId).update({ status: 'failed' });
  const second = await returnedRequest(f, 'issues.requestDevelopment', 'returned-second');
  assert.equal(second.success, true, JSON.stringify(second));
  assert.notEqual(first.data?.jobId, second.data?.jobId);
  const issue = (await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(issue.runBudgetResetAt, reset); assert.equal(issue.review.attempt, 0);
  assert.deepEqual(issue.review.findings, f.previous.findings);
});

test('manual retry signs the exact failed partial commits for the original Runner', async () => {
  const f=await fixture(); const previousId=`rjob-old-${f.issueId}`; const head='b'.repeat(40);
  await db.collection('runner_jobs').doc(previousId).set({id:previousId,workspaceId:f.workspaceId,projectId:f.projectId,issueId:f.issueId,agentId:f.agentId,runnerId:f.runnerId,repoFullName:'owner/backend',contextRepos:['owner/backend'],mode:'rework',status:'failed',issuedAt:'2026-01-01T00:00:00Z',publication:{execution:'failed',repositories:[{repo:'owner/backend',branch:f.git.branch,sha:head,stage:'pending'}]}});
  await db.collection('runners').doc(f.runnerId).update({'readiness.partialRecoveryVersion':1});
  const result=await request(f); assert.equal(result.success,true,JSON.stringify(result));
  const job=(await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.equal(job.continuationOf,previousId); assert.deepEqual(job.continuationHeads,[{repo:'owner/backend',headSha:head}]);
  assert.match(job.signature,/^[A-Za-z0-9_-]+$/);
});

test('a Runner without partial recovery support does not start a conflicting retry', async () => {
  const f=await fixture(); const previousId=`rjob-old-${f.issueId}`;
  await db.collection('runner_jobs').doc(previousId).set({id:previousId,workspaceId:f.workspaceId,projectId:f.projectId,issueId:f.issueId,agentId:f.agentId,runnerId:f.runnerId,repoFullName:'owner/backend',contextRepos:['owner/backend'],mode:'rework',status:'failed',issuedAt:'2026-01-01T00:00:00Z',publication:{execution:'failed',repositories:[{repo:'owner/backend',branch:f.git.branch,sha:'b'.repeat(40),stage:'pending'}]}});
  await db.collection('runners').doc(f.runnerId).update({'readiness.partialRecoveryVersion':null});
  const result=await request(f); assert.equal(result.success,false);
  assert.equal((await db.collection('runner_jobs').where('issueId','==',f.issueId).get()).size,1);
});

test('manual development continues an existing open PR without a QA rejection', async () => {
  const f=await fixture();
  await db.collection('issues').doc(f.issueId).update({status:'in_progress',review:FieldValue.delete()});
  const result=await development(f,'continue-existing-pr');
  assert.equal(result.success,true,JSON.stringify(result));
  const job=(await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  const target=job.publicationTargets.find((entry:any)=>entry.repo==='owner/backend');
  assert.equal(job.mode,'task'); assert.equal(target.branch,f.git.branch); assert.equal(target.existingBranch,true);
});

test('a multi-repo failed run recovers unpublished repos while reworking the existing PR', async () => {
  const f=await fixture(); const previousId=`rjob-old-${f.issueId}`;
  await db.collection('runner_jobs').doc(previousId).set({id:previousId,workspaceId:f.workspaceId,projectId:f.projectId,issueId:f.issueId,agentId:f.agentId,runnerId:f.runnerId,repoFullName:'owner/backend',contextRepos:['owner/backend','owner/app'],mode:'task',status:'failed',issuedAt:'2026-01-01T00:00:00Z',publication:{execution:'failed',repositories:[{repo:'owner/backend',branch:'pul/old',sha:'b'.repeat(40),stage:'pending'},{repo:'owner/app',branch:'pul/old',sha:'c'.repeat(40),stage:'pending'}]}});
  const result=await request(f); assert.equal(result.success,true,JSON.stringify(result));
  const job=(await db.collection('runner_jobs').doc(result.data!.jobId).get()).data()!;
  assert.deepEqual(job.contextRepos,['owner/app','owner/backend']);
  assert.equal(job.publicationTargets.find((t:any)=>t.repo==='owner/backend').branch,f.git.branch);
  assert.equal(job.publicationTargets.find((t:any)=>t.repo==='owner/app').newBranch,true);
  assert.equal(job.continuationHeads.length,2);
});

test('one development action returns an escalated QA rejection and resumes the same PR idempotently', async () => {
  const f=await fixture();
  await db.collection('issues').doc(f.issueId).update({status:'in_progress','review.state':'needs_human','review.attempt':2,'review.previousAssigneeId':f.agentId});
  const preview=await developmentStatus(f); assert.equal(preview.success,true,JSON.stringify(preview));
  assert.equal(preview.data!.available,true); assert.equal(preview.data!.mode,'rework');
  const first=await development(f,'resume-escalated-01'); assert.equal(first.success,true,JSON.stringify(first));
  const again=await development(f,'resume-escalated-01'); assert.equal(again.success,true,JSON.stringify(again));
  assert.equal(first.data!.jobId,again.data!.jobId);
  const job=(await db.collection('runner_jobs').doc(first.data!.jobId).get()).data()!;
  assert.equal(job.mode,'rework'); assert.equal(job.publicationTargets[0].branch,f.git.branch);
  const after=(await db.collection('issues').doc(f.issueId).get()).data()!;
  assert.equal(after.review.history.at(-1).state,'needs_human');
  assert.equal(after.review.history.at(-1).findings[0].message,'Fix regression');
});
