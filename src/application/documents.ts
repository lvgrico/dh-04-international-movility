import { createHash } from 'node:crypto';
import type { PoolClient, Pool } from 'pg';
import { E } from '../domain/errors';
import { DOCUMENT_TYPE_PATTERN, documentGaps, type DocumentGap, type LatestDocument } from '../domain/documents';
import type { Ctx } from '../domain/types';
import { appendAudit, appendOutbox, withTx } from '../infrastructure/db/unit-of-work';
import { adviserAssigned, assertCanRead, requireRole } from './authz';
import type { Deps } from './deps';

/**
 * Documents module (E2-ADR-008, BR-02, BR-07; closes Evaluation 3 limitation L-3).
 * The document store is SIMULATED: the bytes are hashed and discarded; only metadata is kept.
 * Lock order: application row first, then document rows (same as nomination: opportunity -> application).
 */
const MAX_BYTES = 1_048_576;
const UPLOADABLE_STATES = ['DRAFT', 'SUBMITTED', 'CORRECTION_REQUESTED', 'IN_ACADEMIC_REVIEW', 'READY_FOR_NOMINATION'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const today = (deps: Deps) => deps.clock().toISOString().slice(0, 10);

/** Required types of the version the application is pinned to (or the current one while it is a draft). */
async function requiredTypes(db: Pool | PoolClient, app: { opportunity_id: string; pinned_version_no: number | null }): Promise<string[]> {
  const r = await db.query(
    `SELECT v.required_document_types FROM requirement_version v JOIN opportunity o ON o.opportunity_id=v.opportunity_id
      WHERE v.opportunity_id=$1 AND v.version_no=COALESCE($2, o.current_version_no)`,
    [app.opportunity_id, app.pinned_version_no]);
  return r.rows[0]?.required_document_types ?? [];
}

async function latestVersions(db: Pool | PoolClient, applicationId: string): Promise<LatestDocument[]> {
  const r = await db.query(
    `SELECT DISTINCT ON (document_type) document_type, version_no, status, expires_on::text AS expires_on
       FROM document_version WHERE application_id=$1 ORDER BY document_type, version_no DESC`, [applicationId]);
  return r.rows.map((x) => ({ documentType: x.document_type, versionNo: x.version_no, status: x.status, expiresOn: x.expires_on }));
}

/** Used by the nomination guard (inside its transaction) and by the status query. */
export async function documentGapsFor(
  db: Pool | PoolClient, app: { application_id: string; opportunity_id: string; pinned_version_no: number | null }, onDate: string,
): Promise<{ required: string[]; gaps: DocumentGap[] }> {
  const required = await requiredTypes(db, app);
  return { required, gaps: documentGaps(required, await latestVersions(db, app.application_id), onDate) };
}

export async function uploadDocument(
  deps: Deps, ctx: Ctx, applicationId: string,
  input: { documentType?: string; fileName?: string; contentBase64?: string; expiresOn?: string | null },
) {
  requireRole(ctx.actor, 'student');
  const documentType = String(input.documentType ?? '');
  const fileName = String(input.fileName ?? '').trim();
  if (!DOCUMENT_TYPE_PATTERN.test(documentType)) throw E.validation('documentType must be an upper-case code such as PASSPORT');
  if (!fileName || fileName.length > 200) throw E.validation('fileName is required (max 200 characters)');
  const bytes = Buffer.from(String(input.contentBase64 ?? ''), 'base64');
  if (bytes.length === 0 || bytes.length > MAX_BYTES) throw E.validation(`contentBase64 must hold 1..${MAX_BYTES} bytes`);
  const expiresOn = input.expiresOn ?? null;
  if (expiresOn !== null && !DATE.test(expiresOn)) throw E.validation('expiresOn must be YYYY-MM-DD');
  if (expiresOn !== null && expiresOn < today(deps)) throw E.validation('The document is already expired (BR-08)');
  const sha256 = createHash('sha256').update(bytes).digest('hex');   // the bytes are not stored (simulated store)

  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app || app.student_subject !== ctx.actor.subject) throw E.notFound();
    if (!UPLOADABLE_STATES.includes(app.workflow_state)) throw E.invalidState(`Documents cannot be uploaded while the application is ${app.workflow_state}`);
    const required = await requiredTypes(c, app);
    if (!required.includes(documentType)) throw E.validation(`${documentType} is not required by this opportunity (required: ${required.join(', ') || 'none'})`);

    const versionNo = Number((await c.query(
      'SELECT COALESCE(max(version_no),0)+1 AS n FROM document_version WHERE application_id=$1 AND document_type=$2',
      [applicationId, documentType])).rows[0].n);
    const documentId = `DOC-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await c.query(
      `INSERT INTO document_version(document_id,application_id,document_type,version_no,file_name,sha256,size_bytes,expires_on,uploaded_by,uploaded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [documentId, applicationId, documentType, versionNo, fileName, sha256, bytes.length, expiresOn, ctx.actor.subject, deps.clock().toISOString()]);
    await appendAudit(c, { applicationId, targetType: 'document', targetId: documentId, actor: ctx.actor.subject, action: 'document.uploaded',
      beforeAfter: { documentType, versionNo, sha256, sizeBytes: bytes.length, expiresOn }, correlationId: ctx.correlationId });
    return { documentId, documentType, versionNo, status: 'SUBMITTED', sha256, sizeBytes: bytes.length, expiresOn };
  });
}

export async function decideDocument(
  deps: Deps, ctx: Ctx, applicationId: string, documentId: string, input: { decision?: string; reason?: string },
) {
  requireRole(ctx.actor, 'adviser');
  if (input.decision !== 'ACCEPT' && input.decision !== 'REJECT') throw E.validation('decision must be ACCEPT or REJECT');
  if (input.decision === 'REJECT' && !input.reason?.trim()) throw E.validation('reason is mandatory when rejecting');

  return withTx(deps.pool, async (c) => {
    const app = (await c.query('SELECT * FROM application WHERE application_id=$1 FOR UPDATE', [applicationId])).rows[0];
    if (!app) throw E.notFound();
    if (!(await adviserAssigned(c, ctx.actor.subject, app.opportunity_id))) throw E.forbidden('Application is outside your assigned opportunities');
    const doc = (await c.query('SELECT * FROM document_version WHERE document_id=$1 AND application_id=$2 FOR UPDATE', [documentId, applicationId])).rows[0];
    if (!doc) throw E.notFound();
    const newest = Number((await c.query(
      'SELECT max(version_no) AS n FROM document_version WHERE application_id=$1 AND document_type=$2', [applicationId, doc.document_type])).rows[0].n);
    if (doc.version_no !== newest) throw E.invalidState(`Only the latest version (v${newest}) of ${doc.document_type} can be reviewed`);
    if (doc.status !== 'SUBMITTED') throw E.invalidState(`This version was already reviewed (${doc.status})`);

    const status = input.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';
    const reason = input.reason?.trim() || null;
    await c.query('UPDATE document_version SET status=$2, reviewed_by=$3, reviewed_at=$4, review_reason=$5 WHERE document_id=$1',
      [documentId, status, ctx.actor.subject, deps.clock().toISOString(), reason]);
    await appendAudit(c, { applicationId, targetType: 'document', targetId: documentId, actor: ctx.actor.subject,
      action: `document.${status.toLowerCase()}`, beforeAfter: { documentType: doc.document_type, versionNo: doc.version_no, from: 'SUBMITTED', to: status },
      reason, correlationId: ctx.correlationId });
    await appendOutbox(c, 'DocumentReviewed', { to: app.student_subject, template: 'document-reviewed', applicationId, documentType: doc.document_type, status });
    return { documentId, documentType: doc.document_type, versionNo: doc.version_no, status, reason };
  });
}

export async function listDocuments(deps: Deps, ctx: Ctx, applicationId: string) {
  const app = (await deps.pool.query('SELECT * FROM application WHERE application_id=$1', [applicationId])).rows[0];
  if (!app) throw E.notFound();
  await assertCanRead(deps.pool, ctx.actor, app);
  const versions = (await deps.pool.query(
    `SELECT document_id AS "documentId", document_type AS "documentType", version_no AS "versionNo", file_name AS "fileName",
            sha256, size_bytes AS "sizeBytes", expires_on::text AS "expiresOn", status, uploaded_at AS "uploadedAt",
            reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", review_reason AS "reviewReason"
       FROM document_version WHERE application_id=$1 ORDER BY document_type, version_no`, [applicationId])).rows;
  return { applicationId, ...(await documentGapsFor(deps.pool, app, today(deps))), versions };
}
