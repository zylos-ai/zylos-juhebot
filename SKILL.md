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

The current implementation receives and journals authenticated callbacks.
Message dispatch, outbound delivery and the media endpoint are pending.

## Sending Files

File and image delivery will become available in MR-3.
