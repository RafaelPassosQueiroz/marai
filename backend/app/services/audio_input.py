"""Bounded EBML/Opus duration inspection; no audio conversion in the Worker."""


def webm_duration(data):
    # Streaming WebM often omits Duration. Inspect block timestamps and Opus
    # packet durations instead of trusting a duration supplied by the browser.
    try:
        view = memoryview(data)
        scale, cluster, track = 1_000_000, 0, None
        end_time, count = 0, 0

        def vint(pos, identifier=False):
            first = view[pos]
            width = next(n for n in range(1, 9) if first & (1 << (8 - n)))
            if pos + width > len(view):
                raise ValueError()
            value = int.from_bytes(view[pos:pos + width], "big")
            if not identifier:
                value &= (1 << (7 * width)) - 1
            return value, pos + width, value == (1 << (7 * width)) - 1

        def walk(start, stop, depth=0):
            nonlocal scale, cluster, track, end_time, count
            if depth > 5:
                raise ValueError()
            pos = start
            while pos < stop:
                kind, pos, _ = vint(pos, True)
                size, pos, unknown = vint(pos)
                end = stop if unknown else pos + size
                if end > stop or end <= pos:
                    raise ValueError()
                if unknown and kind not in (0x18538067, 0x1F43B675):
                    raise ValueError()
                if kind == 0x1F43B675 and unknown:
                    # Streaming MediaRecorder clusters are siblings, even when
                    # their size is unknown. Flatten them rather than nesting
                    # every later cluster and rejecting long valid recordings.
                    cluster = 0
                    continue
                if kind in (0x18538067, 0x1549A966, 0x1654AE6B, 0xAE, 0x1F43B675, 0xA0):
                    if kind == 0x1F43B675:
                        cluster = 0
                    walk(pos, end, depth + 1)
                elif kind == 0x2AD7B1:
                    scale = int.from_bytes(view[pos:end], "big")
                elif kind == 0xD7:
                    if track is not None:
                        raise ValueError()
                    track = int.from_bytes(view[pos:end], "big")
                elif kind == 0x86 and bytes(view[pos:end]) != b"A_OPUS":
                    raise ValueError()
                elif kind == 0xE7:
                    cluster = int.from_bytes(view[pos:end], "big")
                elif kind in (0xA3, 0xA1):
                    number, p, _ = vint(pos)
                    if track is None or number != track or p + 4 > end:
                        raise ValueError()
                    relative = int.from_bytes(view[p:p + 2], "big", signed=True)
                    if view[p + 2] & 0x06:
                        raise ValueError()
                    toc = view[p + 3]
                    config = toc >> 3
                    frame_ms = (2.5 * (2 ** (config & 3)) if config >= 16
                                else 10 * (2 ** (config & 1)) if config >= 12
                                else (10, 20, 40, 60)[config & 3])
                    code = toc & 3
                    frames = 1 if code == 0 else 2 if code < 3 else view[p + 4] & 63
                    packet_ms = frame_ms * frames
                    if not 0 < packet_ms <= 120 or relative < 0:
                        raise ValueError()
                    end_time = max(end_time, (cluster + relative) * scale / 1e9 + packet_ms / 1000)
                    count += 1
                pos = end
        walk(0, len(view))
        return end_time if count and scale > 0 else None
    except (IndexError, ValueError, StopIteration, OverflowError):
        return None
