"""Build a separate GameSR acceptance preview from an existing player build."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('player', type=Path, help='Built player directory containing index.html')
    parser.add_argument('output', type=Path, help='New directory for the instrumented player')
    parser.add_argument('--native-core', type=Path,
                        help='Build directory produced with native-present.patch')
    args = parser.parse_args()
    experiment = Path(__file__).resolve().parent
    public = experiment.parents[2] / 'wasm-page/public'
    player, output = args.player.resolve(), args.output.resolve()
    if output.exists() or output.is_relative_to(player):
        parser.error('Choose a new output directory outside the input player')
    if not (player / 'index.html').is_file():
        parser.error('The player directory must contain index.html')
    build = args.native_core.resolve() if args.native_core else player / 'build-wasm'
    artifacts = [build / f'PPSSPPSDL.{suffix}' for suffix in ('js', 'wasm', 'data')]
    for artifact in artifacts:
        if not artifact.is_file():
            parser.error(f'Missing core artifact: {artifact.name}')
    if args.native_core and b'ppsspwGameSrPresent' not in artifacts[0].read_bytes():
        parser.error('The supplied native core lacks the GameSR present callback')
    print('Selected core SHA-256', hashlib.sha256(artifacts[1].read_bytes()).hexdigest())
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        stage = Path(scratch) / 'player'
        shutil.copytree(player, stage)
        if args.native_core:
            (stage / 'build-wasm').mkdir(exist_ok=True)
            for artifact in artifacts:
                shutil.copy2(artifact, stage / 'build-wasm' / artifact.name)
        for name in ('frameflow-bridge.js', 'frameflow/webgl2-backend.js', 'ppsspp-runtime.js'):
            shutil.copy2(public / name, stage / name)
        subprocess.run(['patch', '--batch', '--fuzz=0', '-p1', '-i', str(experiment / 'preview.patch')],
                       cwd=stage, check=True)
        for name in ('shared.js', 'frame-number.js', 'first-512.js', 'raw-512-recovery.js', 'qa-observe.js', 'stress.js'):
            shutil.copy2(experiment / name, stage / name)
        stage.rename(output)


if __name__ == '__main__':
    main()
