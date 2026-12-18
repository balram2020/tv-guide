# SportzX extraction result

## Static APK scan

`tools/extract_apk_streams.py` statically scanned all 1,952 archive entries in `SportzX_new_v3.2.apk` (SHA-256 `98afe8b8c22c96c3b1021bfd9432e660a7cfae209d5d308d21f41cb971d2f44f`). The APK is packed with Ijiami (`classes.dex` exposes only 4 class definitions and 474 strings), so static extraction recovered `0` embedded stream URLs (`sportzx-extraction-report.json`).

## Runtime extraction and stream verification

Runtime inspection inside an Android 13 (`arm64-v8a`) emulator recovered the app's remote catalog, 46 playlists, and category UI entries (`9,079` playlist candidates plus `216` non-tokenized UI-discovered URLs). Multi-stage HTTP/HLS validation (two live playlist/segment progression checks 60s apart, video codec track verification, and CORS check) passed `1,811` streams out of `1,924` progressing non-`ip`-parameter candidates.

Generated artifacts in `tv-guide/`:

- `sportzx_data.js` (`SPORTZX_CHANNELS`): `110` India channels (`115` servers) and `1,588` International channels (`1,662` servers)
- `extracted/sportzx-india.m3u`: `115` India `#EXTINF` stream entries
- `extracted/sportzx-international.m3u`: `1,662` International `#EXTINF` stream entries
