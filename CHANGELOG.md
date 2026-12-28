# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-28

### Added

- Monitor account health, throttle callback resets, and add administrative controls for access and delivery.
- Group replies can mention members by name once the provider's member list format is verified; until then, mentions are sent as plain text.
- Send images and files through expiring HTTPS download links. Attachments need an
  HTTPS public address: set publicBaseUrl or configure one in Core. Incoming
  images and files show a placeholder for now.
- Queue authorized text replies with durable recovery, pacing, and owner notices
  for failed or uncertain delivery. When Core cannot accept a private message,
  the connected account tells the contact to try again later. A standalone
  `[MEDIA:]` line without an attachment is refused; send files with
  `c4-send --attach`.
- Add authenticated Juhebot callbacks, a durable event journal, and an API client.
- Dispatch authorized inbound messages with durable disposition records, group history, and explicit owner binding.
- Stdin delivery (`c4.delivery: stdin`) and native attachments (`c4_capabilities.attachments: true`): `src/lib/outbound.js` reads Core's delivery packet or the older argv form, checks attachments (plus an optional `allowAttachment()` location check, required for components that publish or register files; `withinDirectories()` helper) and sends a body with its files as one message through `sendWithAttachments()` in `scripts/send.js`.
- Caller-supplied per-message C4 session groups, omitted when absent or empty and gated by fresh reads of the option manifest beside the receiving script.
- `src/lib/session-group.js` mapping stub with Core's name limits, and `scripts/session-group.js <endpoint>` to look up a reply endpoint's session group.
- `src/lib/format.js`: `formatMessage()` and `escapeXml()` for inbound C4 content, in the zylos-lark / zylos-telegram layout, with tests.

### Changed

- Classify Juhebot API failures by delivery outcome, lock the persistent rate limiter on Linux and macOS, and require callback tokens of at least 32 URL-safe characters.
- Explicit test-file matching, helpers under `test/helpers/`, and development rules for test naming and discovery.

### Known Limitations

- Not yet verified against a live Juhebot account: callback headers, media upload/download and group member list decoding are implemented from the provider's documentation and covered by tests only.
- Single account, host install only (component sandbox not yet supported).

## [0.1.0] - 2026-12-24

### Added
- Initial release
- Basic functionality

### Upgrade Notes

Initial release. For fresh installation:

```bash
zylos add juhebot
```

No migration required.
