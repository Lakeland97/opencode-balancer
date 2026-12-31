---
"@thelioo/opencode-balancer": patch
---

Carry a rolling or trim cut forward into every new turn instead of letting the low measured prompt from the trimmed request re-expand the next turn to the full history, so conversations no longer alternate between trimmed and full-context requests and repeatedly lose prompt-cache hits.
