# Filter Lists

Bold Browser has two independent, isolated filter engines (Phase 8):

## Network filtering (`src/main/adblock/engine.js`)

Supports a subset of established adblock filter syntax:

    ||domain.tld^
    ||domain.tld^$third-party
    ||domain.tld^$script,image
    @@||domain.tld^
    ! comment

`resources/filterlists/starter.txt` is a small, hand-written, illustrative
bundled fallback used only before the first successful list download —
it is NOT a maintained blocklist and must not be shipped as if it were
one.

## Cosmetic filtering (`src/main/adblock/cosmeticEngine.js`)

A separate rule syntax, separate data, separate engine — deliberately not
sharing code or data with network filtering:

    ##selector              (hide on every site)
    domain.tld##selector    (hide only on domain.tld + subdomains)
    domain.tld#@#selector   (exception)
    ! comment

Only ever produces CSS (`selector { display: none !important; }`) —
never JavaScript. `isPlausibleSelector()` rejects any rule containing
`{`, `}`, `<`, or `>` before it's added to the engine, so a corrupted or
malicious list can't smuggle in anything other than a hide rule.
`resources/filterlists/cosmetic-starter.txt` is the same kind of
small illustrative bundled fallback as the network starter list — not a
maintained list.

## Before a real release

- Point `FilterListManager`'s configured list URL(s) in
  `src/main/main.js` (`getFilterListManager`) at a real, actively
  maintained, appropriately licensed filter list.
- Consider adding a `FilterListManager`-style download/validate/atomic-swap
  pipeline for the cosmetic list too (currently loaded directly from the
  bundled file only — no network update path yet for cosmetic rules).
- Record any real list's source and license in `THIRD_PARTY_NOTICES.txt`.
- Never bypass `FilterListManager`'s validate -> atomic-swap pipeline for
  the network list.
