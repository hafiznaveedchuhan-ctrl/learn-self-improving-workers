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
/**
 * Step 7's design call. Claude's working defaults, not yet decided by the learner.
 * Two events are the same when they have the sender's same event id, or when the same document has the
 * same content in our own records. A corrected total is new content, so it starts a new run.
 */
export const EVENT_MEMORY_DAYS = 30;
/** How often the outer loop sends a refused triage back to its session before the run has failed. */
export const FEEDBACK_ROUNDS = 2;

/**
 * Step 11. Claude's working defaults, not yet decided by the learner.
 * The agent host takes no more documents than this in one session. The rest of a payment run waits for a person.
 */
export const MOST_EXCEPTIONS = 40;
/** How often a payment run looks at its agent's session by itself, every 5 minutes, before it goes on without it. */
export const AGENT_LOOKS = 6;
/** Waiting actions on one approvals page. A form with all of them ticked stays under the portal's limit. */
export const MOST_ON_PAGE = 200;

/**
 * Step 14. The most that one session may cost. A run sets this much of the month's budget aside until its real cost is
 * known, and the host gets it as the session's cap. Keep them equal to the budgets in agent/policies.yaml: a test compares them.
 */
export const SESSION_DOLLARS = 0.15;
export const MONTH_END_DOLLARS = 5;

/** Step 15. The most that one reading of a file may cost, as in reading_budget of agent/policies.yaml. The same test compares them. */
export const READING_DOLLARS = 0.03;
/** Claude's working defaults, not yet decided by the learner. A file that failed this often waits for a person. */
export const MOST_TRIES = 3;
/** Files that one payment run reads. The next run takes the rest. */
export const MOST_FILES_A_RUN = 20;

/** Step 18. The most that one dream may cost, as in dream_budget of agent/policies.yaml. The same test compares them. */
export const DREAM_DOLLARS = 0.3;
/** Claude's working defaults, not yet decided by the learner. A dream reads two weeks, so a week whose dream failed is read by the next one. */
export const DREAM_LOOK_BACK_DAYS = 14;
/** The host takes no more sessions than this in one dream. The newest ones go first. */
export const MOST_DREAM_SESSIONS = 100;
/** A weekly dream starts on a Sunday from this hour on, by the company's own clock, so its candidates are there on Monday. */
export const DREAM_WEEKDAY = "Sun";
export const DREAM_FROM_HOUR = 3;
/** The host's loop stops after 10 minutes. The answer needs a little longer. */
export const DREAM_WAIT_SECONDS = 660;
/** A dream that is at work for longer than this has died. The clock ends it. */
export const DREAM_DEAD_MINUTES = 30;

/** Up to this day of a month, the month-end job is still the one of the month before. Claude's working default, not yet decided by the learner. */
export const MONTH_END_UNTIL_DAY = 10;

/** A webhook older or newer than this is refused, so a copied one can't be sent again later. */
export const WEBHOOK_MINUTES = 5;
/** A morning triage starts at the company's own time, or up to this much later if the clock missed it. */
export const MORNING_LASTS_HOURS = 3;
/** How often a run's session is looked at while it works. */
export const CHECK_SECONDS = 10;
/** The time a person has to sign in and consent at the connector. */
export const CONNECT_MINUTES = 10;

/**
 * Step 20. Claude's working default, not yet decided by the learner. How long a run may keep a case without a word. It is
 * longer than a payment run waits for its agent, so only a run that died loses one. A dead run's case is free after this time.
 */
export const LEASE_MINUTES = 60;
/** Claude's working defaults, not yet decided by the learner. For so long a clerk's answer is given to later runs, and the same question is not asked again. */
export const ANSWER_DAYS = 30;
export const ANSWERS_A_DOCUMENT = 2;

/** Step 21. Claude's working defaults, not yet decided by the learner. The weekly sample is made on a Monday from this hour on, by the company's own clock. */
export const REVIEW_WEEKDAY = "Mon";
export const REVIEW_FROM_HOUR = 5;

/** Step 19. Orders for the regression runner in one answer. */
export const MOST_ORDERS = 10;
/** How often a high-risk case runs in a regression run. Step 8's design call sets it in evals/target.json, and a test compares them. */
export const HIGH_RISK_RUNS = 3;
/** Claude's working defaults, not yet decided by the learner. A published lesson is compared for a week with the week before it. */
export const WATCH_DAYS = 7;
/** The share of accepted runs may fall by this much before the monitor says so, and it needs so many runs on both sides. */
export const ACCEPTED_DROP = 0.1;
export const FEWEST_RUNS_TO_COMPARE = 5;

/** Step 23. For so many days a closed invoice can be disputed. The action layer decides it (actions/src/billing.ts), and a test compares them. */
export const DISPUTE_DAYS = 60;

/** Step 22. The schedule of the slo job, exactly as in cloudflare.config.ts. Every other bell is the clock's. */
export const SLO_SCHEDULE = "*/5 * * * *";
