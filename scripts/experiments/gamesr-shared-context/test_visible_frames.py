import unittest

from visible_frames import decode, sample_locations, visible_switch


class FrameNumberTest(unittest.TestCase):
    def test_both_widths_and_rotation(self):
        for _, rows in sample_locations(180, 320):
            for width, frame_id in [(640, 1), (512, 2849), (512, 65535)]:
                with self.subTest(width=width, number=frame_id):
                    pixels = bytearray(180 * 320 * 3)
                    bits = frame_id | (int(width == 512) << 16)
                    for side, row in enumerate(rows):
                        for i, offset in enumerate(row):
                            if i in (0, 20):
                                color = (255, 0, 255)
                            elif i in (1, 19):
                                color = (0, 255, 255)
                            else:
                                color = (255 * (((bits >> (i - 2)) & 1) ^ side),) * 3
                            pixels[offset:offset + 3] = bytes(color)
                    self.assertEqual(decode(pixels, rows), (width, frame_id))
                    position = rows[1][7]
                    pixels[position:position + 3] = pixels[rows[0][7]:rows[0][7] + 3]
                    self.assertIsNone(decode(pixels, rows))

    def test_bracket_repeated_pixels_and_capture_stalls(self):
        ledger = [dict(width=640, frameId=5), dict(width=512, frameId=6)]
        samples = [[0, 2, 0, 0], [10, 14, 640, 5], [20, 50, 640, 5], [52, 58, 512, 6]]
        result = visible_switch(samples, ledger)
        self.assertEqual(result['gapBounds'], [6, 58])
        self.assertEqual(result['retainedSamples'], 2)
        self.assertEqual(result['missedAtBoundary'], 0)
        self.assertIsNone(visible_switch([*samples[:3], [50, 51, 0, 0], samples[3]], ledger))
        with self.assertRaises(ValueError):
            visible_switch([*samples, [65, 70, 512, 5]], ledger)
        with self.assertRaises(ValueError):
            visible_switch([*samples, [55, 70, 512, 6]], ledger)


if __name__ == '__main__':
    unittest.main()
