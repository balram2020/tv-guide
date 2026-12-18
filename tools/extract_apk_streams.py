#!/usr/bin/env python3
"""Recover embedded stream URL candidates; never claim a runtime catalog is complete."""
import argparse
import base64
import hashlib
import json
import re
import struct
import zipfile
from pathlib import Path
from urllib.parse import unquote, urlsplit


def uleb(data, pos):
    value = 0
    for shift in range(0, 35, 7):
        byte = data[pos]
        pos += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, pos
    raise ValueError('Invalid ULEB128')


def dex_strings(data):
    count, offset = struct.unpack_from('<II', data, 56)
    for i in range(count):
        pos = struct.unpack_from('<I', data, offset + 4 * i)[0]
        _, pos = uleb(data, pos)
        yield data[pos:data.index(0, pos)].decode('utf-8', 'replace')


def resource_strings(data):
    # Android resource tables and binary XML share the RES_STRING_POOL_TYPE chunk.
    pos = struct.unpack_from('<H', data, 2)[0]
    while pos + 8 <= len(data):
        kind, header, size = struct.unpack_from('<HHI', data, pos)
        if size < 8 or pos + size > len(data):
            break
        if kind == 1:
            count, _, flags, start, _ = struct.unpack_from('<IIIII', data, pos + 8)
            for i in range(count):
                p = pos + start + struct.unpack_from('<I', data, pos + header + 4 * i)[0]
                if flags & 256:
                    for _ in range(2):
                        length = data[p]
                        p += 1
                        if length & 128:
                            length = ((length & 127) << 8) | data[p]
                            p += 1
                    yield data[p:p + length].decode('utf-8', 'replace')
                else:
                    length = struct.unpack_from('<H', data, p)[0]
                    p += 2
                    if length & 32768:
                        length = ((length & 32767) << 16) | struct.unpack_from('<H', data, p)[0]
                        p += 2
                    yield data[p:p + 2 * length].decode('utf-16le', 'replace')
        pos += size


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    urls = {}
    markers = set()
    dex = []
    errors = []
    with zipfile.ZipFile(args.apk) as archive:
        members = archive.namelist()
        for name in members:
            data = archive.read(name)
            strings = [s.decode('ascii') for s in re.findall(rb'[\x20-\x7e]{8,}', data)]
            strings.extend(s.decode('utf-16le') for s in re.findall(rb'(?:[\x20-\x7e]\x00){8,}', data))
            try:
                if data.startswith(b'dex\n'):
                    strings.extend(dex_strings(data))
                    dex.append({'member': name, 'bytes': len(data),
                                'class_definitions': struct.unpack_from('<I', data, 96)[0],
                                'string_count': struct.unpack_from('<I', data, 56)[0]})
                elif name == 'resources.arsc' or (name.endswith('.xml') and data[:2] == b'\x03\x00'):
                    strings.extend(resource_strings(data))
            except (ValueError, IndexError, struct.error) as exc:
                errors.append({'member': name, 'error': str(exc)})
            for string in strings:
                if any(token in string for token in ('sportzx-afe67', 'sportzx/v2/prk', 'DataHelper_help')):
                    markers.add(string)
                variants = [string, unquote(string.replace('\\/', '/'))]
                # Decode individual base64 tokens once; do not execute APK code.
                for token in re.findall(r'(?<![\w+/])[A-Za-z0-9+/]{24,}={0,2}(?![\w+/])', string):
                    try:
                        decoded = base64.b64decode(token + '=' * (-len(token) % 4), validate=True)
                        if b'http' in decoded:
                            variants.append(decoded.decode('utf-8', 'replace'))
                    except ValueError:
                        pass
                for variant in variants:
                    for url in re.findall(r'https?://[^\s<>"\x00-\x1f\x7f]+', variant):
                        url = url.rstrip("'\\,;)]}")
                        urls.setdefault(url, set()).add(name)
    streams = []
    for url, sources in sorted(urls.items()):
        if re.search(r'\.(?:m3u8?|mpd)(?:$|[?#])', urlsplit(url).path, re.I):
            streams.append({'url': url, 'sources': sorted(sources), 'playback_verified': False})
    protected = any('ijm' in name.lower() or 'ijiami' in name.lower() for name in members)
    report = {
        'apk': args.apk.name, 'sha256': hashlib.sha256(args.apk.read_bytes()).hexdigest(),
        'method': 'ZIP members, DEX string table, Android resource string pools, ASCII, UTF-16LE, URL escaping and base64',
        'archive_members_scanned': len(members), 'ijiami_markers_present': protected,
        'dex': dex, 'application_markers': sorted(markers), 'parsing_errors': errors,
        'stream_candidates': streams, 'stream_candidate_count': len(streams),
        'complete_channel_catalog_recovered': False,
        'status': 'unverified_candidates' if streams else 'no_embedded_stream_urls_recovered',
        'limitations': ['Static scanning cannot recover encrypted runtime code or remote channel responses.',
                        'URL candidates are not proof of playable channels or a complete catalog.'],
        'runtime_tool': 'https://github.com/Krainium/DarkDex',
        'runtime_requirements': 'Running Android target; rooted emulator/device or compatible Linux redroid host.',
        'all_url_candidates': [{'url': u, 'sources': sorted(s)} for u, s in sorted(urls.items())],
    }
    (args.output / 'sportzx-extraction-report.json').write_text(json.dumps(report, indent=2) + '\n')
    if streams:
        lines = ['#EXTM3U']
        for i, stream in enumerate(streams, 1):
            lines.extend([f'#EXTINF:-1 group-title="Unverified SportzX candidates",Stream candidate {i}', stream['url']])
        (args.output / 'sportzx-candidates.m3u').write_text('\n'.join(lines) + '\n')
    print(json.dumps({key: report[key] for key in ('status', 'archive_members_scanned', 'stream_candidate_count', 'parsing_errors')}, indent=2))


if __name__ == '__main__':
    main()
