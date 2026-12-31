---
"@thelioo/opencode-balancer": patch
---

Keep rolling `(latest)` variants such as `Fast (latest)` in their shared base family instead of promoting a versionless variant into a separate base row, and prevent an older pinned chain from falling through to a provider's unrelated versionless variant (such as `Ultrafast`) when that provider's rolling alias is excluded by the build ceiling.
