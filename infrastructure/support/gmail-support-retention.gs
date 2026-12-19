// IndieTix support email retention for the team Gmail mailbox.
// Moves support conversations to Trash 2 years after their last message, to
// match the Privacy Policy (Gmail empties Trash 30 days later). Covers:
// - copies the indietix.net forwarder sends (from indietix@indietix.net,
//   subject "[indietix.net] ...", originally sent to support@indietix.net)
// - BCC copies of replies sent from support@indietix.net
// Run previewOldSupportEmail first; then add a daily trigger for
// deleteOldSupportEmail.

const SUPPORT_QUERIES = [
  'from:indietix@indietix.net subject:"[indietix.net]" "support@indietix.net" older_than:2y',
  'from:support@indietix.net older_than:2y'
];

function oldSupportThreads_() {
  const cutoff = new Date();
  cutoff.setFullYear(cutoff.getFullYear() - 2);
  const found = new Map();
  for (const query of SUPPORT_QUERIES) {
    for (let start = 0; ; start += 100) {
      const threads = GmailApp.search(query, start, 100);
      if (threads.length === 0) break;
      // A thread with a newer message isn't 2 years past its last message yet.
      for (const thread of threads) {
        if (thread.getLastMessageDate() < cutoff) found.set(thread.getId(), thread);
      }
    }
  }
  return [...found.values()];
}

// Lists what would be deleted, without deleting anything.
function previewOldSupportEmail() {
  const threads = oldSupportThreads_();
  console.log(`${threads.length} support conversation(s) are past 2 years`);
  threads.slice(0, 50).forEach((t) => console.log(`${t.getLastMessageDate().toISOString().slice(0, 10)}  ${t.getFirstMessageSubject()}`));
}

function deleteOldSupportEmail() {
  const threads = oldSupportThreads_();
  for (let i = 0; i < threads.length; i += 100) {
    GmailApp.moveThreadsToTrash(threads.slice(i, i + 100));
  }
  console.log(`Moved ${threads.length} support conversation(s) to Trash`);
}
