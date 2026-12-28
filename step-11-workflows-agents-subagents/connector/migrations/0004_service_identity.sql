-- Step 3: the AP worker's sign-in. One OAuth client is one worker for one company.
-- Deleting the row, or setting disabled, stops it at its next request.
create table "service_identity" (
  "clientId" text not null primary key references "oauthClient" ("clientId") on delete cascade,
  "organizationId" text not null references "organization" ("id") on delete cascade,
  "disabled" integer not null default 0,
  "createdAt" date not null default (datetime('now'))
);
