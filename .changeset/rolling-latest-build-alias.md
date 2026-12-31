---
"@thelioo/opencode-balancer": patch
---

Treat a provider's rolling `(latest)` model name as the newest build in that model family when matching chains, so a chain for a build such as `1214` picks the provider's plain latest model ahead of a faster variant; keep rolling-only models as their own rows and fold duplicate rolling rows into the newest explicit build.
