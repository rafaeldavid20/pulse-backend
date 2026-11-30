import { getFirestore } from 'firebase-admin/firestore';
import { PlatformActionHandler } from '../../common/platform-actions/handler';
import { PlatformActionRequest } from '../../common/platform-actions/interfaces';
import { cleanUndefined } from '../../common/utils/clean';
import { AgentKind, AgentRole, AgentQaMode, AgentVisibility } from '../../common/domain.generated';
import { getWorkspaceMember, isWorkspaceAdmin } from '../../common/utils/agent-authorization';

const AGENT_ROLES: AgentRole[] = ['dev', 'qa'];
const AGENT_QA_MODES: AgentQaMode[] = ['shadow', 'enforce'];
const AGENT_KINDS: AgentKind[] = ['claude', 'codex', 'gemini', 'antigravity', 'chatgpt'];
const AGENT_VISIBILITIES: AgentVisibility[] = ['personal', 'public'];

/**
 * Creates an agent as a real workspace `member` — not a special case in the
 * assignee selectors, which already read from `members`. `role` is mirrored
 * onto the member as `agentRole` so those selectors can group Humanos / Dev /
 * QA without reading `agents`, which is Admin-SDK-only. `agents/{agentId}`
 * keeps the operational bits (repo defaults, concurrency limits) that don't
 * belong on a `Member`.
 */
export class CreateAgentAction extends PlatformActionHandler {
  private workspaceId?: string;

  constructor(request: PlatformActionRequest, callerUid?: string, callerEmail?: string) {
    super('agents.create', request, callerUid, callerEmail);
    this.workspaceId = request.data?.workspaceId;
  }

  protected async authorize(): Promise<boolean> {
    if (!this.workspaceId) return false;
    return this.isWorkspaceMember(this.workspaceId);
  }

  protected async handleAction(): Promise<Record<string, any>> {
    const db = getFirestore();
    const data = this.action.data;

    if (!data.workspaceId || !data.agentId || !data.kind || !data.displayName) {
      throw new Error('Parámetros requeridos faltantes: workspaceId, agentId, kind, displayName.');
    }
    if (data.role !== undefined && !AGENT_ROLES.includes(data.role)) {
      throw new Error(`role inválido: '${data.role}'. Debe ser 'dev' o 'qa'.`);
    }
    if (!AGENT_KINDS.includes(data.kind)) {
      throw new Error(`kind inválido: '${data.kind}'. Debe ser 'claude', 'codex', 'gemini', 'antigravity' o 'chatgpt'.`);
    }
    const visibility: AgentVisibility = data.visibility ?? 'personal';
    if (!AGENT_VISIBILITIES.includes(visibility)) {
      throw new Error(`visibility inválida: '${visibility}'. Debe ser 'personal' o 'public'.`);
    }
    const callerMember = await getWorkspaceMember(db, data.workspaceId, this.caller.uid!);
    if (visibility === 'public' && !isWorkspaceAdmin(callerMember)) {
      throw new Error('Solo un admin puede crear un agente público.');
    }
    if (data.prPublicationMode !== undefined && !['draft', 'ready'].includes(data.prPublicationMode)) {
      throw new Error("prPublicationMode inválido. Debe ser 'draft' o 'ready'.");
    }
    if (data.qaMode !== undefined && !AGENT_QA_MODES.includes(data.qaMode)) {
      throw new Error(`qaMode inválido: '${data.qaMode}'. Debe ser 'shadow' o 'enforce'.`);
    }
    const role: AgentRole = data.role ?? 'dev';

    const agent = {
      id: data.agentId,
      workspaceId: data.workspaceId,
      kind: data.kind,
      ownerMemberId: this.caller.uid,
      visibility,
      runnerId: data.runnerId,
      allowedRepos: data.allowedRepos,
      role,
      prPublicationMode: data.prPublicationMode ?? 'draft',
      displayName: data.displayName,
      defaultRepo: data.defaultRepo,
      defaultTeamId: data.defaultTeamId,
      reviewRepo: data.reviewRepo,
      maxConcurrentIssues: data.maxConcurrentIssues ?? 1,
      maxReviewAttempts: data.maxReviewAttempts ?? 2,
      enabled: data.enabled ?? true,
      autonomousMode: data.autonomousMode ?? false,
      // Default 'shadow' al crear un agente QA (D17): antes de dejarlo mover
      // issues, hay que saber si su criterio coincide con el humano.
      qaMode: role === 'qa' ? (data.qaMode ?? 'shadow') : data.qaMode,
      createdAt: new Date().toISOString(),
    };
    await db.collection('agents').doc(data.agentId).set(cleanUndefined(agent));

    const memberId = `${data.workspaceId}_${data.agentId}`;
    const member = {
      id: memberId,
      workspaceId: data.workspaceId,
      userId: data.agentId,
      email: `${data.agentId}@agents.pulse.local`,
      displayName: data.displayName,
      role: 'member',
      isAgent: true,
      agentKind: data.kind,
      agentRole: role,
      joinedAt: new Date().toISOString(),
    };
    await db.collection('members').doc(memberId).set(cleanUndefined(member));

    return { agent, member };
  }
}
