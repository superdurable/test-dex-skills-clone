export type ApplicationInput = { applicationNumber: string; applicant: string; animal: string; visitNumber: string };
export type VisitInput = { visitNumber: string; applicationNumber?: string };
export type Decision = 'approved' | 'declined';
export type VisitResult = 'pass' | 'fail';
export type ApplicationState = ApplicationInput & { status: 'starting' | 'home_visit' | 'counselor_review' | 'approved' | 'declined' | 'withdrawing' | 'withdrawn'; stoppedVisitNumber?: string };
export const appId = (n: string) => `application-${Buffer.from(n).toString("base64url")}`;
export const visitId = (n: string) => `visit-${Buffer.from(n).toString("base64url")}`;
