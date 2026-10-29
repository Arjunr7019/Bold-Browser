# Bundled filters

`easylist.txt` and `easyprivacy.txt` are unmodified snapshots from the supplied
adblock-rust archive, under `data/easylist.to/easylist/`. Both identify version
202609012039, commit 00cb5769c58e9993e9ccd41ea8a4249022b276ef in their headers.

Attribution: The EasyList authors (https://easylist.to/).
Used under Creative Commons Attribution-ShareAlike 3.0 Unported:
https://creativecommons.org/licenses/by-sa/3.0/
License statement: https://easylist.to/pages/licence.html
Source: https://github.com/easylist/easylist

The browser uses a valid cached copy of each list when available, otherwise its
bundled snapshot. It checks for updates at startup and every 24 hours. Failed
updates retain working copies. Downloads use the official EasyList endpoints.

Updates and startup caches must contain parsed, unique network blocking rules.
Comments, cosmetic rules, exceptions and disabled rules do not count toward
coverage. EasyList and EasyPrivacy require at least 10,000 blockers and half the
bundled snapshot's count; updates must also retain at least half the count of the
valid cached version. Rejected updates leave the existing cache untouched.

The handwritten `starter.txt` remains only as a legacy test/reference list.
`cosmetic-starter.txt` supplies the existing basic cosmetic fallback.

`bold-supplemental.txt` contains locally maintained host rules for reported
coverage gaps. Both engines always load it alongside the selected upstream
lists, so subscription updates cannot remove these rules. Host anchors limit
each rule to the named host and its subdomains. The `important` option preserves
these explicit blocks against upstream filter exceptions; browser protection
switches still apply.
Path-scoped entries such as `vk.com/rtrg` block that endpoint, its query variants
and child paths while leaving unrelated routes on the same site available.

The user-reported Turtlecute script probes are covered by script rules scoped
to `adblock.turtlecute.org` in `bold-supplemental.txt`. Its two cosmetic probes
use domain-specific selectors in `cosmetic-starter.txt`, which the browser
injects with either network engine, including for elements added after load.
