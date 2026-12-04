"""Read a GameSR frame stamp from RGB888 compositor pixels. No GL readback is involved."""
from argparse import ArgumentParser
from pathlib import Path


def sample_locations(width, height, rect=(0, 0, 1, 1)):
    """Yield pixel offsets for landscape game canvases in rotated or bottom-up buffers."""
    left, top, span_x, span_y = rect
    for rotation in (0, 90, 180, 270):
        w, h = (width, height) if rotation % 180 == 0 else (height, width)
        if w < h:
            continue
        for flip in (False, True):
            def offset(cell, row):
                x = round((left + span_x * (.29 + .42 * (cell + .5) / 32)) * (w - 1))
                y = round((top + span_y * (.08 + .06 * row)) * (h - 1))
                if flip:
                    y = h - 1 - y
                if rotation == 90:
                    x, y = width - 1 - y, x
                elif rotation == 180:
                    x, y = width - 1 - x, height - 1 - y
                elif rotation == 270:
                    x, y = y, height - 1 - x
                if not (0 <= x < width and 0 <= y < height):
                    raise ValueError('Frame stamp falls outside the captured display')
                return 3 * (y * width + x)

            yield (rotation, flip), [[offset(i, row) for i in range(21)] for row in (.25, .75)]


def decode(pixels, locations):
    """Return (input width, frame ID), or None for raw/unreadable content."""
    for row in locations:
        for cell in (0, 1, 19, 20):
            at = row[cell]
            r, g, b = pixels[at:at + 3]
            if b <= 185:
                return None
            if cell in (0, 20):
                if r <= 185 or g >= 75:
                    return None
            elif r >= 75 or g <= 185:
                return None
    value = 0
    for i in range(2, 19):
        a, b = locations[0][i], locations[1][i]
        top, bottom = pixels[a:a + 3], pixels[b:b + 3]
        if min(top) > 185 and max(bottom) < 75:
            value |= 1 << (i - 2)
        elif max(top) >= 75 or min(bottom) <= 185:
            return None
    frame_id = value & 65535
    return (512 if value >> 16 else 640, frame_id) if frame_id else None


def visible_switch(samples, ledger):
    """Bracket both first appearances with actual, independently timed display reads.

    Each row is [request start, reply end, decoded width, decoded ID]. Unmarked
    pixels use (0, 0). Both clocks are in host monotonic milliseconds. The
    interval includes response time, polling gaps and uncertainty at both ends.
    """
    submitted = {r['frameId']: r['width'] for r in ledger}
    if len(submitted) != len(ledger) or 0 in submitted:
        raise ValueError('Invalid frame IDs in the draw ledger')
    previous_end = float('-inf')
    last_id = 0
    changes = []
    for index, (start, end, width, number) in enumerate(samples):
        if start < previous_end or end < start:
            raise ValueError('Unordered display sample times')
        previous_end = end
        if (width, number) != (0, 0):
            if submitted.get(number) != width or number < last_id:
                raise ValueError('Display frame does not match the draw ledger')
            last_id = number
        if not changes or (width, number) != changes[-1][1:]:
            changes.append((index, width, number))

    for pos, (new_index, width, number) in enumerate(changes):
        if width != 512:
            continue
        if not pos or changes[pos - 1][1] != 640:
            return None
        old_index, _, old_number = changes[pos - 1]
        if old_index == 0:
            return None
        old = [samples[old_index - 1][0], samples[old_index][1]]
        new = [samples[new_index - 1][0], samples[new_index][1]]
        return dict(last640=old_number, first512=number, oldOnset=old, newOnset=new,
                    gapBounds=[max(0, new[0] - old[1]), new[1] - old[0]],
                    missedAtBoundary=number - old_number - 1,
                    firstSubmitted512=next((r['frameId'] for r in ledger if r['width'] == 512), None),
                    retainedSamples=new_index - old_index)
    return None


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('image', type=Path)
    parser.add_argument('--rect', nargs=4, type=float, metavar=('LEFT', 'TOP', 'WIDTH', 'HEIGHT'),
                        default=(0, 0, 1, 1), help='Normalized game canvas in landscape display coordinates')
    args = parser.parse_args()
    from PIL import Image
    with Image.open(args.image) as image:
        pixels = image.convert('RGB').tobytes()
        for _, positions in sample_locations(*image.size, args.rect):
            match = decode(pixels, positions)
            if match:
                print(f'width={match[0]} frame={match[1]}')
                break
        else:
            parser.exit(1, 'No enhanced frame number found\n')
