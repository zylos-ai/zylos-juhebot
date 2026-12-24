# Juhebot phase one

The service listens on loopback for Caddy to forward callback and media
requests. The receiver validates the path token and callback credentials
before writing each item to the daily journal. It acknowledges persisted
batches and leaves incomplete writes for platform retry. Test callbacks
report reachability without entering the journal.

The API client restricts endpoints by caller. A persisted token bucket
under the component state directory shares the quota across host processes.
The host requires the `flock` utility from util-linux.

Message dispatch, outbound delivery, media transfer, and health administration
are implemented in subsequent changes.
