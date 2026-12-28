---
"@thelioo/opencode-balancer": minor
---

Model chains now identify a target by provider and model: a chain may repeat a provider when the model differs (for example p1/m1 → p1/m2), while an exact duplicate target within one chain is rejected and the same provider/model may appear in different chains. The schema migrates existing chains in place, commands and RPC accept an optional model for move/remove, the Desktop and terminal editors address targets by provider and model, and routing, failover, sticky memory, compaction and trim use each target's own model id, window and existing model-limit behavior.
