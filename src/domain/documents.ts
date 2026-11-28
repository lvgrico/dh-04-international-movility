/**
 * Document rule for nomination (BR-02, closes Evaluation 3 limitation L-3). Pure: no SQL, no HTTP.
 * Only the LATEST version of each required type counts: an older accepted version does not cover a newer
 * rejected or unreviewed one (BR-07: versions are immutable, the newest one is the one under review).
 */
export type DocumentStatus = 'SUBMITTED' | 'ACCEPTED' | 'REJECTED';

export interface LatestDocument {
  documentType: string;
  versionNo: number;
  status: DocumentStatus;
  expiresOn: string | null;          // YYYY-MM-DD
}

export type DocumentGap = { documentType: string; reason: 'MISSING' | 'PENDING_REVIEW' | 'REJECTED' | 'EXPIRED' };

export const DOCUMENT_TYPE_PATTERN = /^[A-Z][A-Z_]{2,39}$/;

export function documentGaps(required: string[], latest: LatestDocument[], today: string): DocumentGap[] {
  const byType = new Map(latest.map((d) => [d.documentType, d]));
  const gaps: DocumentGap[] = [];
  for (const type of required) {
    const d = byType.get(type);
    if (!d) gaps.push({ documentType: type, reason: 'MISSING' });
    else if (d.status === 'REJECTED') gaps.push({ documentType: type, reason: 'REJECTED' });
    else if (d.status === 'SUBMITTED') gaps.push({ documentType: type, reason: 'PENDING_REVIEW' });
    else if (d.expiresOn && d.expiresOn < today) gaps.push({ documentType: type, reason: 'EXPIRED' });
  }
  return gaps;
}

export function describeGaps(gaps: DocumentGap[]): string {
  return gaps.map((g) => `${g.documentType} (${g.reason})`).join(', ');
}
