---
"@thelioo/opencode-balancer": patch
---

Make model chains provider-agnostic: rows group by exposed model, every target keeps its own provider package, and a local dispatch provider encodes each hop and fails over across protocols.
