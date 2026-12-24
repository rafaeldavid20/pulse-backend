import { createHash } from 'crypto';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { textResult } from './read';

// Budget includes the complete JSON-RPC envelope, not just the text block.
export const COMPACT_BUDGET = 8192;
const RPC_ALLOWANCE = 1024;

export async function compactIssue(workspaceId: string, identifier: string, continuation?: string) {
  const db = getFirestore();
  const fields = ['id', 'identifier', 'workspaceId', 'title', 'description', 'status', 'projectId', 'acceptanceCriteria', 'review.state', 'review.attempt', 'review.findings', 'review.prs', 'gitRefs', 'git'];
  let query = db.collection('issues').where('workspaceId', '==', workspaceId) as FirebaseFirestore.Query;
  query = identifier.startsWith('issue-') ? query.where(FieldPath.documentId(), '==', identifier) : query.where('identifier', '==', identifier.toUpperCase());
  const snap = await query.select(...fields).limit(1).get();
  if (snap.empty) return textResult({ found: false });
  const doc = snap.docs[0];
  const issue = doc.data();
  const project = issue.projectId ? await db.collection('projects').doc(issue.projectId).get() : null;
  const dod = project?.exists && project.data()?.workspaceId === workspaceId ? project.data()?.definitionOfDone || [] : [];
  const data = {
    found: true,
    issue: { id: doc.id, identifier: issue.identifier, title: issue.title, description: issue.description, status: issue.status },
    criteria: (issue.acceptanceCriteria || []).filter((c: any) => c.accepted !== false),
    definitionOfDone: dod,
    review: { attempt: issue.review?.attempt, state: issue.review?.state, findings: (issue.review?.findings || []).filter((f: any) => f.status === 'open'), prs: issue.review?.prs || [] },
    gitRefs: Array.isArray(issue.gitRefs) && issue.gitRefs.length > 0
      ? issue.gitRefs : issue.git?.repoFullName && issue.git?.prNumber !== undefined ? [issue.git] : [],
  };
  return compactPage(data, continuation);
}

export function compactPage(data: unknown, continuation?: string) {
  const serialized = JSON.stringify(data);
  const chars = Array.from(serialized);
  const digest = createHash('sha256').update(serialized).digest('hex');
  let offset = 0;
  if (continuation) {
    try {
      const cursor = JSON.parse(Buffer.from(continuation, 'base64url').toString('utf8'));
      if (cursor.digest !== digest || !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0 || cursor.offset >= chars.length) throw new Error();
      offset = cursor.offset;
    } catch { return textResult({ error: 'Invalid or stale continuation; restart from the first page.' }); }
  }
  const page = (end: number) => textResult({ format: 'json-fragments-v1', fragment: chars.slice(offset, end).join(''), continuation: end < chars.length ? Buffer.from(JSON.stringify({ digest, offset: end })).toString('base64url') : null });
  let low = offset + 1, high = chars.length, end = offset;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(page(mid)), 'utf8') + RPC_ALLOWANCE <= COMPACT_BUDGET) { end = mid; low = mid + 1; } else high = mid - 1;
  }
  if (end === offset) throw new Error('Compact response budget too small');
  return page(end);
}
