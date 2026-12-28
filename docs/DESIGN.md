# Juhebot phase one

The service listens on loopback for Caddy to forward callback and media
requests. The receiver validates the path token and callback credentials
before writing each item to the daily journal. It acknowledges persisted
batches and leaves incomplete writes for platform retry. Test callbacks
report reachability without entering the journal.

The API client restricts endpoints by caller. A persisted token bucket
under the component state directory shares the quota across host processes.
Linux hosts use the `flock` utility from util-linux. macOS hosts use
`/usr/bin/perl` for file locking. The rate limiter supports those two platforms.

Outbound replies go through a durable queue under the component data directory.
`send.js` checks the send permission, heartbeat and account status, then publishes
a job in FIFO order. A single worker holds the sender lock, waits a configurable
interval between sends, and rechecks permission and account status before each
segment. It never resends a segment whose result is unknown. Account health
polling runs independently of the sender and refreshes the last confirmed status.
