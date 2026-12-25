---
name: juhebot
version: 0.1.0
description: Connect a personal WeChat account to Zylos through Juhebot webhooks.
type: communication

lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-juhebot
    entry: src/index.js
    data_dir: ~/zylos/components/juhebot
  hooks:
    configure: hooks/configure.js
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - state/
    - journal/
    - outbox/
    - media/

http_routes:
  - path: /juhebot/webhook/*
    type: reverse_proxy
    target: localhost:3497
  - path: /juhebot/media/*
    type: reverse_proxy
    target: localhost:3497

c4:
  delivery: stdin
c4_capabilities:
  attachments: true

upgrade:
  repo: zylos-ai/zylos-juhebot
  branch: main

config:
  required:
    - name: JUHEBOT_API_BASE
      description: HTTPS API base shown in the Juhebot account console
    - name: JUHEBOT_APP_KEY
      description: Juhebot application key
      sensitive: true
    - name: JUHEBOT_APP_SECRET
      description: Juhebot application secret
      sensitive: true
    - name: JUHEBOT_CALLBACK_TOKEN
      description: Random webhook path secret of at least 32 URL-safe characters
      sensitive: true

dependencies:
  - comm-bridge
---

# Juhebot

Juhebot phase one runs on the host. Keep owner alerts on Dashboard or a
separate messaging channel because Juhebot suppresses Core system notices.

The callback listener defaults to signature verification. The provider's
actual signature and test callback headers require verification in the
real-account test stage. The API base is explicitly configured until the
provider hostname is confirmed.

The component journals authenticated callbacks and dispatches allowed inbound
messages. Group messages wake an agent only when they mention or quote the
connected account. Text replies are queued for delivery.

Set the owner before accepting private messages. Use
`node src/admin.js recent-senders` to find a WeChat ID and
`node src/admin.js set-owner <wxid>` to bind it. Use
`node src/admin.js reset-owner` to clear the binding.

## Sending Replies

Keep WeChat replies brief. The sender converts Markdown to plain text and
queues segments of up to 500 characters. A successful submission confirms that
the reply is queued. The worker rechecks sending permission and account status
before each segment. Delivery failures are reported to the configured owner
alert destination.

## Sending Files

File and image sends use the component's HTTPS media route. Set
`media.publicBaseUrl` when the deployment does not provide
`AGENT_PUBLIC_BASE_URL`. Disable access logging for `/juhebot/media/*` at the
reverse proxy to keep temporary download URLs out of logs.

The CDN media flows need real-account validation. Inbound images and files
currently display a download-failed placeholder while the provider response
format is being verified.

## Group Mentions

Group replies support explicit member names. An unresolved name stays plain
text. The provider roster response and the mobile display of mentions still
require real-account validation. Until the roster layout is verified, group
replies use plain-text delivery.

## Account Setup and Health

Register the instance with `node src/admin.js add-account <alias> <guid> <wxid>`.
Bind the owner, then use `set-callback` and `test-callback`. The callback test
checks reachability. Send a controlled WeChat message to verify end-to-end
delivery. The health check reports offline accounts and extended callback
silence through the owner alert channel.

Use `node src/admin.js help` to list commands. `queue list` shows persisted
delivery states, and `queue cancel <job>` requests cancellation of unsent
segments. `replay <key>` explicitly queues a retained inbound message whose
prior delivery outcome is unknown.
