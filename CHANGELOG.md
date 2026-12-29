# Changelog

## 2.9.1 - 2026-12-29

### Fixed

- Keep prompt autocomplete strictly in the human's voice instead of flipping into assistant offers or check-ins (such as "Let me know if you want..." or "I'll update...") after completed drafts by anchoring speaker perspective and fencing `<user_draft>`.
- Stop autocomplete from restating or glossing constraints already present in the draft, and replace timid hedging with decisive forward continuations.
- Cut uncached per-keystroke input tokens by moving static dismissal rules into the cached system prompt, omitting empty `priorExchanges`, and tightening the uncached tail while staying above the prompt-cache token floor.
