// index.mjs - ES Modules version of the Lambda handler
import serverless from 'serverless-http';
import app, { rebuildAllEventPages, syncAllMemberships, withVenueConfigStore } from './app.mjs';

const http = serverless(app);

// This is the Lambda function handler. A scheduled run sends
// {"indietixTask": "rebuild-event-pages"} (nightly public event pages, see
// PUBLIC EVENT PAGES in app.mjs) and {"indietixTask": "sync-memberships"}
// every 15 minutes (MEMBERSHIP SQUARE SYNC); everything else is a web request.
export const handler = async (event, context) => {
  // Scheduled runs get their own venue-settings store, like web requests
  if (event && event.indietixTask === 'rebuild-event-pages') return withVenueConfigStore(() => rebuildAllEventPages());
  if (event && event.indietixTask === 'sync-memberships') return withVenueConfigStore(() => syncAllMemberships());
  return http(event, context);
};
