// index.mjs - ES Modules version of the Lambda handler
import serverless from 'serverless-http';
import app, { rebuildAllEventPages } from './app.mjs';

const http = serverless(app);

// This is the Lambda function handler. A scheduled run sends
// {"indietixTask": "rebuild-event-pages"} (nightly public event pages, see
// PUBLIC EVENT PAGES in app.mjs); everything else is a web request.
export const handler = async (event, context) => {
  if (event && event.indietixTask === 'rebuild-event-pages') return rebuildAllEventPages();
  return http(event, context);
};
