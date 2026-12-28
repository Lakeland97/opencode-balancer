---
"@thelioo/opencode-balancer": minor
---

`use` is now a toggle: activating the same pending credential again clears the pending pick, returning its credential and chain rows to their normal state without restoring a cooldown, trail, or park. Activating a different credential still moves the pick. The `use` RPC result reports whether the credential is pending, the Desktop and terminal panels show `cancel` while a pick is pending, and `/balancer use` follows the same toggle.
