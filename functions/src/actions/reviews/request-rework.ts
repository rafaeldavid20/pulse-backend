import { createHash } from 'crypto';
import { activityLease } from '../../common/utils/run-activity';
import { checkWorkspaceDispatchBudget } from '../../common/utils/dispatch-counter';
import { activeDevelopmentJob, developmentState, hasExecutionLease, terminalDevelopmentJob } from '../../common/utils/development-execution';
import { runnerPreflight } from '../../common/utils/runner-preflight';
import { getFirestore } from 'firebase-admin/firestore';
import { PlatformActionHandler } from '../../common/platform-actions/handler';
import { PlatformActionRequest } from '../../common/platform-actions/interfaces';
import { getWorkspaceMember } from '../../common/utils/agent-authorization';
import { assertHumanReworkRequester, reworkRepositories, returnedDevelopmentReview } from '../../common/utils/human-rework';
import { checkIssueRunBudget } from '../../common/utils/issue-run-budget';
import { runnerProjectRepoAccess } from '../../common/utils/project-repos';
import { resolveIssueRepo } from '../../common/utils/repo-resolution';
import { enqueueRunnerJob } from '../../common/utils/runner-jobs';
import { runnerJobSigningPrivateKey } from '../../common/secrets';
import { budgetBlocked, manualBudgetExceptions } from '../../common/utils/manual-budget';

/** Human development and rework share the signed queue; automatic mode and QA policy are preserved. */
export class RequestReworkAction extends PlatformActionHandler {
  constructor(request: PlatformActionRequest, callerUid?: string, callerEmail?: string, code: 'reviews.requestRework' | 'issues.requestDevelopment' | 'issues.developmentStatus' = 'reviews.requestRework') {
    super(code, request, callerUid, callerEmail);
  }

  protected async authorize(): Promise<boolean> {
    if (!this.caller.uid || !this.action.data.issueId) return false;
    const db = getFirestore();
    const issue = await db.collection('issues').doc(this.action.data.issueId).get();
    if (!issue.exists) return false;
    const [member, agent] = await Promise.all([
      getWorkspaceMember(db, issue.data()!.workspaceId, this.caller.uid),
      db.collection('agents').doc(this.caller.uid).get(),
    ]);
    return !!member && member.isAgent !== true && !agent.exists;
  }

  protected async handleAction(): Promise<Record<string, any>> {
    const db = getFirestore();
    const { issueId, requestId } = this.action.data;
    const statusOnly = this.actionCode === 'issues.developmentStatus';
    const exceptions = statusOnly ? [] : manualBudgetExceptions(this.action.data.budgetExceptions);
    if (!statusOnly && (requestId !== undefined || this.actionCode === 'issues.requestDevelopment') && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId))) throw new Error('La solicitud necesita un identificador válido para poder reintentar sin duplicar el trabajo.');
    const issue = (await db.collection('issues').doc(issueId).get()).data()!;
    const escalated = issue.review?.state === 'needs_human' && ['todo', 'in_progress'].includes(issue.status);
    const returnedReview = returnedDevelopmentReview(issue);
    const review = escalated ? { ...issue.review, state: 'changes_requested', attempt: 0 } : returnedReview || issue.review;
    const pendingHandoff = (issue.pendingRepoWork || []).find((entry: any) => !entry.dispatchedAt);
    const mode = pendingHandoff ? 'handoff' : review?.state === 'changes_requested' ? 'rework' : 'task';
    const instruction = mode === 'rework' ? 'Revisá todos los hallazgos del intento vigente de QA, incluso los marcados como corregidos; verificá que sus cambios estén en los PR publicados, resolvé los que falten y continuá los mismos PRs.' : 'Desarrollá la issue y cumplí todos sus criterios de aceptación.';
    const supplied = this.action.data.comment;
    const commentLimit = this.actionCode === 'reviews.requestRework' ? 4000 : 3700;
    if (supplied !== undefined && (typeof supplied !== 'string' || !supplied.trim() || supplied.length > commentLimit)) throw new Error(`Escribí un comentario para el agente (máximo ${commentLimit} caracteres).`);
    const comment = this.actionCode === 'reviews.requestRework' ? supplied ?? '' : supplied ? `${instruction}\n\nIndicaciones adicionales: ${supplied.trim()}` : instruction;
    if (typeof comment !== 'string' || !comment.trim() || comment.length > 4000) {
      throw new Error('Escribí un comentario para el agente (máximo 4000 caracteres).');
    }
    const [jobs, runs] = await Promise.all([
      db.collection('runner_jobs').where('issueId', '==', issueId).get(),
      db.collection('agent_runs').where('issueId', '==', issueId).get(),
    ]);
    const state = developmentState(issue, jobs.docs.map(s => s.data()), runs.docs.map(s => s.data()));
    try {
      const agentId = issue.execution?.agentId || issue.assigneeId;
      if (!agentId) throw new Error('Elegí un agente ejecutor habilitado en el detalle del issue.');
      const agent = (await db.collection('agents').doc(agentId).get()).data();
      if (!agent || agent.workspaceId !== issue.workspaceId || agent.role !== 'dev' || !agent.enabled || agent.archivedAt || !agent.runnerId) {
        throw new Error('Elegí un agente dev habilitado con Pulse Runner. Revisá su configuración en Ajustes de agentes.');
      }
      const callerUid = this.caller.uid!;
      assertHumanReworkRequester(callerUid, await getWorkspaceMember(db, issue.workspaceId, callerUid), agent, issue);
      if (!statusOnly && requestId) {
        const key = createHash('sha256').update(`${issueId}:${callerUid}:${requestId}`).digest('hex');
        const receipt = await db.collection('development_requests').doc(key).get();
        if (receipt.exists) return { issueId, jobId: receipt.data()!.jobId, mode: receipt.data()!.mode, replayed: true };
      }
      if (!['todo', 'in_progress', 'in_review'].includes(issue.status)) throw new Error('Reabrí el issue y pasalo a Por hacer antes de ejecutar desarrollo.');
      if (state.active) throw new Error('Hay un job en cola o una ejecución viva. Esperá a que termine; consultá el diagnóstico del Runner.');
      if (mode === 'task' && (issue.review?.state || issue.status === 'in_review' || (issue.gitRefs || [issue.git]).some((ref: any) => ref?.prNumber && (ref.merged || !['open', 'draft'].includes(ref.prState))))) throw new Error('Resolvé la revisión o el PR cerrado antes de iniciar desarrollo. Para una revisión escalada, usá Devolver al agente.');
      if (this.actionCode === 'reviews.requestRework' && mode !== 'rework') throw new Error('Solo se puede solicitar una corrección cuando QA pidió cambios.');
      const qaId = review?.reviewerId || review?.dispatchedTo;
      const qa = qaId ? (await db.collection('agents').doc(qaId).get()).data() : undefined;
      const attempt = review?.attempt;
      if (mode === 'rework' && (!Number.isInteger(attempt) || (attempt < 1 && !returnedReview && !escalated) || attempt >= (qa?.maxReviewAttempts ?? 2))) {
        throw new Error('No quedan intentos de revisión disponibles; usá la recuperación de una revisión escalada.');
      }
      const budget = await checkIssueRunBudget(db, issue.workspaceId, issueId, undefined, exceptions.filter((e): e is 'issue-run-limit' | 'issue-cost-cap' => e.startsWith('issue-')));
      if (!budget.withinBudget) throw budgetBlocked(budget.reason, budget.limit ?? budget.capUsd);
      const installations = await db.collection('github_installations').where('workspaceId', '==', issue.workspaceId).get();
      const authorized: string[] = installations.docs.flatMap((doc) => doc.data().suspendedAt ? [] : doc.data().repositoryFullNames || []);
      const access = await runnerProjectRepoAccess(db, issue, authorized);
      if (!access) throw new Error('Configurá los repositorios autorizados del proyecto antes de solicitar una corrección.');
      const { repoFullName } = await resolveIssueRepo(db, { ...issue, id: issueId }, { agentId });
      const flaggedRepo = review?.findings?.find((finding: any) => finding.status === 'open' && ['major', 'blocker'].includes(finding.severity) && finding.repoFullName)?.repoFullName;
      const target = pendingHandoff?.repoFullName || flaggedRepo || repoFullName;
      if (!target) throw new Error('No se pudo resolver el repositorio a corregir.');
      let contextRepos = mode === 'rework' ? reworkRepositories(issue, access.repos, target) : access.repos;
      if (mode === 'rework') {
        const previous = jobs.docs.map(s => s.data()).filter(j => j.mode !== 'review').sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)))[0];
        const source = previous?.continuationOf && !previous.publication && ['validate-job', 'local-preflight', 'load-run-config', 'prepare-worktrees'].includes(previous.failure?.phase) ? jobs.docs.find(s => s.id === previous.continuationOf)?.data() : previous;
        if (previous && terminalDevelopmentJob(previous) && source && source.publication?.execution !== 'completed') {
          const originalRepos: string[] = source.contextRepos || [source.repoFullName];
          if (originalRepos.some(repo => !access.repos.includes(repo))) throw new Error('Los repositorios del trabajo anterior ya no están autorizados. Revisá el diagnóstico antes de continuar.');
          contextRepos = [...new Set([...contextRepos, ...originalRepos])].sort();
        }
      }
      if (!access.repos.includes(target)) throw new Error('Elegí un repositorio destino autorizado por el proyecto y GitHub.');
      const runner = (await db.collection('runners').doc(agent.runnerId).get()).data();
      const preflight = runnerPreflight({ ...agent, id: agentId }, runner ? { ...runner, id: agent.runnerId } : null, issue.workspaceId, contextRepos, mode, Date.now(), true);
      if (runner?.readiness?.jobProtocolVersion === 3 && contextRepos.some(repo => !runner.readiness.githubApps?.some((binding: any) => binding.projectId === access.projectId && binding.repo === repo && binding.ready))) throw new Error('Configurá y verificá una GitHub App local para cada repositorio del trabajo en el Runner.');
      if (!preflight.ready) throw new Error(preflight.problems.map(p => `${p.message} ${p.action}`).join(' '));
      const previousJob = jobs.docs.map(s => s.data()).filter(j => j.mode !== 'review').sort((a, b) => String(b.issuedAt).localeCompare(String(a.issuedAt)))[0];
      if (terminalDevelopmentJob(previousJob) && previousJob?.publication?.execution === 'completed' && previousJob.publication.repositories?.length) throw new Error('Hay una publicación pendiente. Usá Reintentar publicación para conservar los PR existentes.');
      if (previousJob?.status === 'canceled' && previousJob.continuationOf && !previousJob.publication) throw new Error('La recuperación anterior fue cancelada. Revisá los worktrees conservados antes de continuar.');
      if (state.partialRecovery && runner?.readiness?.partialRecoveryVersion !== 1) throw new Error('Actualizá el Runner original para revisar y recuperar el trabajo parcial antes de continuar.');
      if (mode === 'task' && (issue.gitRefs || [issue.git]).some((ref: any) => ref?.prNumber) && runner?.readiness?.partialRecoveryVersion !== 1) throw new Error('Actualizá el Runner para continuar el PR existente.');
      if (statusOnly) {
        const preview = await db.runTransaction(tx => checkWorkspaceDispatchBudget(tx, db, issue.workspaceId, false));
        if (!preview.allowed) throw preview.reason === 'paused' ? new Error('Los agentes están pausados. Reanudalos en Ajustes de agentes.') : budgetBlocked(preview.reason, preview.limit ?? preview.capUsd);
        const agentJobs = await db.collection('runner_jobs').where('agentId', '==', agentId).get();
        const others = new Set(agentJobs.docs.filter(s => s.data().issueId !== issueId && activeDevelopmentJob(s.data())).map(s => s.data().issueId));
        const agentRuns = await db.collection('agent_runs').where('agentId', '==', agentId).get();
        for (const snap of agentRuns.docs) if (snap.data().issueId !== issueId && activityLease(snap.data())) others.add(snap.data().issueId);
        const agentIssues = await db.collection('issues').where('workspaceId', '==', issue.workspaceId).get();
        for (const snap of agentIssues.docs) if (snap.id !== issueId && (snap.data().execution?.agentId || snap.data().assigneeId) === agentId && hasExecutionLease(snap.data(), [])) others.add(snap.id);
        if (others.size >= (agent.maxConcurrentIssues ?? 1)) throw new Error('El agente alcanzó su capacidad de issues activos. Esperá a que termine otra ejecución.');
        const runnerJobs = await db.collection('runner_jobs').where('runnerId', '==', agent.runnerId).get();
        if (runnerJobs.docs.filter(s => activeDevelopmentJob(s.data())).length >= (runner!.maxConcurrentJobs || 1)) throw new Error('El Runner alcanzó su capacidad de jobs activos. Esperá a que termine otro job.');
        return { ...state, mode, available: true };
      }
      if (escalated) {
        const { ReturnToAgentAction } = await import('./return-to-agent');
        const returned = await new ReturnToAgentAction({actionCode:'reviews.returnToAgent', data:{issueId, comment:comment.trim(), requestId, budgetExceptions:exceptions}}, callerUid).run();
        if (!returned.success || !returned.data?.development?.success || !returned.data.development.data?.jobId) throw new Error(returned.data?.development?.error || returned.error || 'No se pudo iniciar la corrección; revisá el diagnóstico y reintentá.');
        return {issueId, jobId:returned.data.development.data.jobId, mode:'rework'};
      }
      const job = await enqueueRunnerJob(db, {
        workspaceId: issue.workspaceId, projectId: access.projectId, issueId, agentId,
        runnerId: agent.runnerId, repoFullName: target, contextRepos, mode,
      }, runnerJobSigningPrivateKey.value(), 'runner-job-v1', mode === 'rework' ? { mode, attempt, requestedBy: callerUid, comment: comment.trim(), budgetExceptions: exceptions, ...(requestId ? { requestId } : {}) } : mode === 'handoff' ? { mode, requestedAt: pendingHandoff.requestedAt, requestedBy: callerUid, requestId, budgetExceptions: exceptions } : { mode, requestedBy: callerUid, requestId, budgetExceptions: exceptions });
      return { issueId, jobId: job.id, mode };
    } catch (error) {
      if (!statusOnly) throw error;
      return { ...state, mode, available: false, reason: error instanceof Error ? error.message : 'No se pudo verificar la disponibilidad.' };
    }
  }
}
