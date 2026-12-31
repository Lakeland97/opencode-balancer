---
"@thelioo/opencode-balancer": patch
---

Make `use` adoption read the provider's routable models and rebuild the catalogue once for the whole batch instead of reloading once per chain row, so clicking `use` no longer stalls the balancer on large catalogues.
