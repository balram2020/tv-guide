# SportzX extraction result

## Static APK scan

`tools/extract_apk_streams.py` statically scanned all 1,952 archive entries in `SportzX_new_v3.2.apk` (SHA-256 `98afe8b8c22c96c3b1021bfd9432e660a7cfae209d5d308d21f41cb971d2f44f`). The APK is packed with Ijiami (`classes.dex` exposes only 4 class definitions and 474 strings), so static extraction recovered `0` embedded stream URLs (`sportzx-extraction-report.json`).

## Runtime extraction and stream verification

Runtime inspection inside an Android 13 (`arm64-v8a`) emulator recovered the app's remote catalog, 46 playlists, and category UI entries (`9,079` playlist candidates plus `216` non-tokenized UI-discovered URLs). Multi-stage HTTP/HLS validation (two live playlist/segment progression checks 60s apart, video codec track verification, and CORS check) passed `1,811` streams out of `1,924` progressing non-`ip`-parameter candidates.

Generated artifacts in `tv-guide/`:

- `sportzx_data.js` (`SPORTZX_CHANNELS`): `110` India channels (`115` servers) and `1,588` International channels (`1,662` servers)
- `extracted/sportzx-india.m3u`: `115` India `#EXTINF` stream entries
- `extracted/sportzx-international.m3u`: `1,662` International `#EXTINF` stream entries

## Playback diagnosis (December 2026)

The unchecked export contains `9,295` distinct URLs, with `414` tagged India. The earlier capture passed a media check for `1,811` URLs (`115` India). It also recorded `548` HTTP 403 responses and `727` HTTP 404 responses. Its `3,352` "encrypted" results mean the old capture did not verify keys; they are not proof that every one of those streams is unplayable. The browser verifier now tests reachable AES-128 keys as well as segments.

The neighboring `iptv/streams/in.m3u` contains `1,894` URL entries. Only `118` are identical to URLs in this raw export; `102` of those had passed the earlier capture. These are historical observations, not a current availability guarantee.

The browser requires a reachable CORS/HLS proxy for sources with custom headers, HTTP URLs, or servers that block cross-origin access. The guide and both SportzX pages now test their proxy before using it. If no proxy passes, the verification page preserves saved results and reports a proxy error. HTTP 403 from an upstream source can still mean an expired token, login requirement, or geographic restriction; changing the URL alone cannot establish access.

Live checks from this workspace could not be completed because its network could not resolve either configured Cloudflare proxy hostname. Use `sportzx-check.html` in a networked browser for fresh results, and distinguish those results from the historical capture column.

### Root causes found in the captured sources

The app's **India** category (`source 5`) pointed to a remotely hosted static M3U. It had `72` URL entries. Eight contained signed tokens whose recorded expiry dates were in July 2025; those URLs cannot be made current by changing the browser's user agent or adding a proxy. Eight entries were MPEG-DASH (`.mpd`), which this HLS player cannot play. The public HLS candidate export retained `46` entries from that category, with only `6` passing the earlier media check and `17` returning HTTP 403.

The **India New** category (`source 95`) pointed to another remote M3U. The export retained `339` entries: `105` passed the earlier media check, while `106` timed out and `80` returned HTTP 404. `114` entries used numeric IP addresses. Those failures suggest dead servers or missing access, not a playlist syntax problem. The Sony URLs from the India category use `dish.slivcdn.com`; the captured requests returned HTTP 403. An authorized, current source URL or valid service access would be needed for those channels.

The source collector read `15,087` M3U entries. It excluded `4,532` protected, private, or unsupported entries and another `915` entries with other formats or non-channel content. Consequently, `sportzx-raw.m3u` is an export of **public HLS candidates**, not every URL ever present in SportzX. The browser now sorts earlier media passes first and can verify only the URLs matching a search/filter, so Star, Zee, and Sony can be tested without scanning all `9,295` candidates.

### Local playback route

On macOS, run `tools/start-tv-guide.command` from Finder, or run `node tools/local-server.mjs` inside `tv-guide/` and open `http://127.0.0.1:8765/index.html`. This serves the HTML and the existing HLS proxy on your own computer, so the browser does not depend on a Cloudflare proxy deployment. It still needs your network to reach each upstream stream. The local server binds to `127.0.0.1` only.

### Additional open source India playlists

The TV Guide import dialog can fetch these lists again when you use it. Imports skip duplicate stream URLs, non-HTTPS or non-HLS entries, and URLs with detectable expired tokens. Imported entries remain candidates until played or checked from your network.

| Source | Playlist | Evidence and limit |
| --- | --- | --- |
| [Nexonic IPTV](https://github.com/nexonic-technologies/nexonic-iptv) | [India playlist](https://nexonic-technologies.github.io/nexonic-iptv/playlists/countries/in.m3u) | Repository documents broadcaster evidence and media-byte checks three times daily. Its checks run from GitHub, so geography can still differ. |
| [Gnaidu IPTV](https://github.com/gnaidu05/Iptv) | [India active playlist](https://raw.githubusercontent.com/gnaidu05/iptv/main/playlists/india-active.m3u) | Repository documents weekly HLS-manifest checks. Inspection of the current file found an expired JWT-bearing Zee Telugu News URL, so "active" is not sufficient evidence for every entry. |
| [iptv-org](https://github.com/iptv-org/iptv) | [India country playlist](https://iptv-org.github.io/iptv/countries/in.m3u) | Broad community catalogue. The local `iptv/` checkout is from November 2026 and contains many candidates already in the guide. |

[Free-TV's India list](https://github.com/Free-TV/IPTV/blob/master/lists/india.md) is smaller and includes public broadcaster and news streams such as NDTV and ABP. Its NDTV India Akamai URL was added as a mirror to the existing guide channel. Repositories that publish opaque user/password stream paths, expired signed URLs, or unexplained numeric-IP relays were not treated as credible new sources.

Sony Max from Gnaidu's current active playlist was added to the India guide. Sony KAL Hindi was already present through the SportzX capture, which passed an earlier media check for its URL. Neither URL has been confirmed live from this workspace. The existing StarPlus and Zee News URLs already occur in the current Gnaidu list, so duplicating those guide cards would not improve playback.

The guide contains stream entries only. Official website redirect cards were removed. The captured sources did not produce a media-passing HLS URL for Star Gold, Zee TV, or Sony SAB, so those channels are absent from the playable list.
