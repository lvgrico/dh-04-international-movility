/**
 * CR-04 rules that do not need a database (Destination Suspension and Emergency Mobility Replanning).
 * A disruption is a fact about OPPORTUNITIES; how each affected application is handled is a separate record
 * (E4-ADR-001), so the application workflow state is never overwritten by a suspension (CR-04-BR-02).
 */
import type { NominationStatus, WorkflowState } from './types';

export const DISRUPTION_TYPES = ['SUSPENDED', 'CANCELLED', 'NOMINATIONS_SUSPENDED', 'VIRTUAL_ONLY', 'DEPARTURE_POSTPONED'] as const;
export type DisruptionType = (typeof DISRUPTION_TYPES)[number];

/** Stage of an application at the moment it is affected (CR-04-BR-03: each stage is treated differently). */
export type DisruptionStage = 'DRAFT' | 'IN_REVIEW' | 'READY_FOR_NOMINATION' | 'NOMINATED' | 'ADMITTED' | 'ACCEPTED';

export const STUDENT_OPTIONS = ['WAIT', 'ALTERNATIVE', 'POSTPONE', 'VIRTUAL', 'WITHDRAW'] as const;
export type StudentOption = (typeof STUDENT_OPTIONS)[number];

export type HandlingStatus = 'ON_HOLD' | 'OPTION_RECORDED' | 'REVIEW_REQUIRED' | 'RESOLVED';

/** Handling statuses that keep the application paused (no nomination, no acceptance, no offer expiry). */
export const PAUSED_HANDLING: HandlingStatus[] = ['ON_HOLD', 'OPTION_RECORDED', 'REVIEW_REQUIRED'];

const TERMINAL_NOMINATION: NominationStatus[] = ['REFUSED', 'DECLINED', 'OFFER_EXPIRED', 'REVOKED'];

/** null = the application is not affected (already closed, or its nomination already ended). */
export function stageOf(state: WorkflowState, nomination: NominationStatus | null): DisruptionStage | null {
  switch (state) {
    case 'DRAFT': return 'DRAFT';
    case 'SUBMITTED': case 'CORRECTION_REQUESTED': case 'IN_ACADEMIC_REVIEW': return 'IN_REVIEW';
    case 'READY_FOR_NOMINATION': return 'READY_FOR_NOMINATION';
    case 'NOMINATED':
      if (!nomination || TERMINAL_NOMINATION.includes(nomination)) return null;
      return nomination === 'AWAITING_HOST_DECISION' ? 'NOMINATED' : nomination === 'ADMITTED' ? 'ADMITTED' : 'ACCEPTED';
    default: return null;        // REJECTED, WITHDRAWN, RETURNED_FOR_REAPPLICATION
  }
}

/**
 * Options the student may record, by stage (team proposal, to be confirmed with the Mobility Coordinator).
 * Postponing or switching to virtual only makes sense once Horizon has nominated the student.
 */
export function allowedOptions(stage: DisruptionStage): StudentOption[] {
  switch (stage) {
    case 'DRAFT': case 'IN_REVIEW': case 'READY_FOR_NOMINATION': return ['WAIT', 'ALTERNATIVE', 'WITHDRAW'];
    case 'NOMINATED': return ['WAIT', 'ALTERNATIVE', 'POSTPONE', 'WITHDRAW'];
    case 'ADMITTED': case 'ACCEPTED': return ['WAIT', 'ALTERNATIVE', 'POSTPONE', 'VIRTUAL', 'WITHDRAW'];
  }
}

/** Recording an option never resumes the application: only a withdrawal closes the case. */
export function handlingAfter(option: StudentOption): HandlingStatus {
  if (option === 'WITHDRAW') return 'RESOLVED';
  if (option === 'WAIT') return 'ON_HOLD';
  return 'OPTION_RECORDED';
}
