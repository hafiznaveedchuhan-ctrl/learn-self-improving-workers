/**
 * How long a person's stored sign-in lives. The host renews its token while it lives. After that,
 * or once the connector refuses it, a run stops and the person signs in again.
 * Claude's working default for step 6's design call, not yet decided by the learner.
 */
export const STORED_SIGN_IN_DAYS = 7;
/** A person signs in to the portal once per working day. */
export const PORTAL_SESSION_HOURS = 8;
/** What the portal asks the connector for: who the person is, a refresh token, and supplier documents to read. */
export const CONNECT_SCOPE = "openid offline_access stockroom:ap.read";
/** The time a person has to sign in and consent at the connector. */
export const CONNECT_MINUTES = 10;
