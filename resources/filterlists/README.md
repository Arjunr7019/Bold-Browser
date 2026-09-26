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

The handwritten `starter.txt` remains only as a legacy test/reference list.
`cosmetic-starter.txt` supplies the existing basic cosmetic fallback.
