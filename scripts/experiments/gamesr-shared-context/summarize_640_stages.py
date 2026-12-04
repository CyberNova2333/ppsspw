"""Export per-draw GPU stage observations from GameSR Android acceptance JSON."""
import argparse
import json
from pathlib import Path


STAGES = ('before', 'input', 'afterLoad', 'low')


def fence_intervals(stages, draw):
    """Include the polling bracket and account for CPU submission overlap."""
    first = stages['before']
    prior_wait = first['ready'] - first['queued']
    spans = {'prior': prior_wait}
    bounds = {'prior': [max(0, first['lastBusy'] - first['queued']), prior_wait]}
    previous = first
    for key, marker in [(s, stages[s]) for s in STAGES[1:]] + [('present', draw)]:
        spans[key] = marker['ready'] - previous['ready']
        # Command order is known. Two notifications in one poll do not show
        # that the work took zero time on the GPU.
        lower = max(0, marker['lastBusy'] - previous['ready'])
        # The final draw is registered after fenceSync. Only a later timeout
        # can establish a positive lower bound for that fence.
        if key == 'present' and marker['lastBusy'] <= marker['queued']:
            lower = 0
        bounds[key] = [lower, max(0, marker['ready'] - previous['lastBusy'])]
        previous = marker
    issue_ms = stages['low']['queued'] - first['queued']
    old_wait = stages['low']['ready'] - stages['low']['queued']
    return {'elapsed': spans, 'bounds': bounds, 'issueMs': issue_ms,
            'reconstructionMarkerWaitMs': old_wait}


def drained_intervals(stages):
    # Each probe performs a second identical empty read. Remove that previous
    # control from the interval; keep the current control's cost explicit.
    spans = {}
    previous_end = None
    for key in STAGES:
        marker = stages[key]
        spans['prior' if key == 'before' else key] = marker['ready'] - (previous_end if previous_end is not None else marker['start'])
        previous_end = marker['ready'] + marker['emptyMs']
    return {'elapsed': spans, 'emptyMs': {k: stages[k]['emptyMs'] for k in STAGES},
            'blockingMs': {k: stages[k]['ready'] - stages[k]['start'] for k in STAGES}}


def summarize(run):
    result = []
    phases = run['phases']
    for index, draw in enumerate(run['submits']['draw']):
        trace = draw.get('queue640')
        if not trace:
            continue
        stages = trace['stages']
        drained = trace['drained']
        row = {'tag': run['tag'], 'drawIndex': index, 'width': draw['width'],
               'extra': trace['extra'], 'inFlight': trace['inFlight'], 'drained': drained}
        result.append(row)
        if 'frameId' in draw:
            row['frameId'] = draw['frameId']
        if 'ready' not in draw or any('ready' not in (stages.get(k) or {}) for k in STAGES):
            row['censored'] = True
            continue
        start = stages['before']['start' if drained else 'queued']
        current = [p for p in phases if p['at'] <= start]
        phase = current[-1] if current else None
        end_phase = next((p for p in phases if p['at'] > start), None)
        row.update(phase=phase['name'] if phase else None,
                   workerPasses=phase['passes'] if phase else None,
                   crossedPhase=bool(end_phase and end_phase['at'] < draw['ready']))
        row.update(drained_intervals(stages) if drained else fence_intervals(stages, draw))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('files', type=Path, nargs='+', help='Acceptance run JSON files')
    args = parser.parse_args()
    for file in args.files:
        for row in summarize(json.loads(file.read_text())):
            print(json.dumps(row, ensure_ascii=False, allow_nan=False))
