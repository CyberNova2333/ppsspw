import unittest

from summarize_640_stages import drained_intervals, fence_intervals, summarize


class QueueStagesTest(unittest.TestCase):
    def test_same_poll_and_cpu_submission(self):
        def fence(queued, busy, ready):
            return dict(queued=queued, lastBusy=busy, ready=ready)
        stages = dict(before=fence(10, 29, 35), input=fence(11, 29, 35),
                      afterLoad=fence(18, 65, 70), low=fence(19, 65, 70))
        row = fence_intervals(stages, fence(21, 71, 76))
        self.assertEqual(row['bounds']['input'], [0, 6])
        self.assertEqual(row['bounds']['afterLoad'], [30, 41])
        self.assertEqual(row['bounds']['low'], [0, 5])
        before_low = sum(row['elapsed'][k] for k in ('prior', 'input', 'afterLoad', 'low'))
        self.assertEqual(before_low - row['issueMs'], 51)
        self.assertEqual(row['reconstructionMarkerWaitMs'], 51)
        already_done = fence_intervals(stages, fence(72, 72, 76))
        self.assertEqual(already_done['bounds']['present'][0], 0)

    def test_serial_measurement_excludes_previous_empty_read(self):
        def read(start, ready, empty):
            return dict(start=start, ready=ready, emptyMs=empty)
        stages = dict(before=read(10, 30, 2), input=read(35, 44, 3),
                      afterLoad=read(60, 90, 4), low=read(95, 100, 1))
        row = drained_intervals(stages)
        self.assertEqual(row['elapsed'],
                         {'prior': 20, 'input': 12, 'afterLoad': 43, 'low': 6})
        self.assertEqual(row['blockingMs']['afterLoad'], 30)
        self.assertEqual(row['emptyMs']['afterLoad'], 4)

    def test_phase_uses_first_marker_and_flags_completion_after_release(self):
        stages = {key: dict(start=10 + i, ready=11 + i, emptyMs=0)
                  for i, key in enumerate(('before', 'input', 'afterLoad', 'low'))}
        draw = {'width': 640, 'ready': 16,
                'queue640': {'extra': 38, 'inFlight': 1, 'drained': True, 'stages': stages}}
        phases = [{'at': 5, 'name': 'heavy', 'passes': 64}, {'at': 15, 'name': 'release', 'passes': 0}]
        row, = summarize({'tag': 'trace', 'phases': phases, 'submits': {'draw': [draw]}})
        self.assertEqual((row['phase'], row['workerPasses'], row['crossedPhase']), ('heavy', 64, True))

    def test_censored_marker_stays_with_its_draw(self):
        draw = {'width': 640, 'frameId': 5, 'ready': 40,
                'queue640': {'extra': 38, 'inFlight': 1, 'drained': False, 'stages': {'low': None}}}
        rows = summarize({'tag': 'trace', 'phases': [], 'submits': {'draw': [{}, draw]}})
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['drawIndex'], rows[0]['frameId'], rows[0]['censored']), (1, 5, True))
