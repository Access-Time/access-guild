# Board runs on Convex, with scheduled functions for its own rules

Status: proposed. It needs the operator's approval.

Board was Vercel Board. Its data had Vercel Board's shape (fenced JSON in task text, string labels, worker records as thread replies, the report as an attachment), so the operator could not query it well. Its rules were hosted only: watchers that Board woke and ran again, a lease capped at 5 minutes, a 30-day event feed and `duplicate_id` used as a lock. The bridge had to pass the agents' raw Board calls through a gateway.

Board now lives in the hub, one Convex deployment (`apps/hub`). It keeps tasks of the kinds `review` and `explain` in typed tables, the agent registry, and an append-only log of task events that holds each attempt's history. The full report is one JSON file in Convex file storage. The task keeps a typed summary and a pointer to the file. Only hub functions write Board, each in one transaction with the event it logs.

Board's own rules run as Convex scheduled functions. Only this work is scheduled:

- **Lease expiry**: one check at each claim's or renewal's lease end. It acts only when the same epoch's lease has run out.
- **Delivery attempts**: the first after a task completes, then after 30 s, 2 min, 10 min and 30 min while GitHub does not answer. A publication gets at most five.
- **Delivery guards**: one for each delivery attempt, 2 minutes after its planned start. A guard closes a delivery attempt that never ended and schedules the next.
- **Review reactions**: 👀 on the first claim of a review task, and its withdrawal when the task fails.
- **Approval dismissals**: the App's approvals of superseded heads, after admission.
- **Report clean-up**: a daily cron job (03:00 UTC) that deletes report files older than one day that no task points to.

Rejected:

- Keep Vercel Board behind the bridge. Its data shape and its hosted-only rules stay, and every test needs Vercel Board's local backend.
- Run Vercel Board and the hub side by side, or put an abstraction over both. Two stores would have to agree on every task. The cutover starts Board empty instead, and the Vercel Board data stays as a read-only archive.

Consequences: the hub uses no Convex Cloud-only feature, so a self-hosted Convex backend stays possible. Convex counts subscription updates and scheduled runs as function calls; renewals that each schedule an expiry check are the largest steady cost, small for a few machines. A Convex document holds at most 1 MiB, so the report stays in file storage. Nothing else may add a queue, a scheduler or an application database.
