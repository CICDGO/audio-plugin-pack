# Vendored Kotone (MIT)

`server/vendor/kotone/` contains the pure-Python FairPlay SPC/CKC module from
[`SyngUp/Kotone`](https://github.com/SyngUp/Kotone), pinned to commit
`ed1618b640e09cccba9c447673118d2ca8119ea2` (version 0.2.0). The upstream MIT
license is included at `server/vendor/kotone/LICENSE`.

Only the SPC generator, CKC parser/unwrapper and their local dependencies are
vendored. No native binaries are included. Local Apple Music decoding uses it
from `server/fairplay_local.py`; `cryptography` provides AES-128-CBC.
