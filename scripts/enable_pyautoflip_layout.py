"""Instrument the pinned PyAutoFlip saliency writer to report progress and split-screen frame ranges."""
from importlib.util import find_spec
from pathlib import Path

processor = Path(find_spec("pyautoflip").origin).parent / "core" / "processor.py"
source = processor.read_text()
marker = "                        if result is None:"
assert source.count(marker) == 1
source = source.replace(marker, """                        if result is not None:
                            if not split_ranges or split_ranges[-1][1] != total_frames_processed:
                                split_ranges.append([total_frames_processed, total_frames_processed])
                            split_ranges[-1][1] += 1
""" + marker)
start = source.index("    def _process_scenes_saliency(")
end = source.index("        return total_frames_processed", start)
body = source[start:end]
body = body.replace("        total_frames_processed = 0", "        split_ranges = []\n        total_frames_processed = 0", 1)
body += """        import json
        with open("cutso-layout.json", "w") as layout:
            json.dump(split_ranges, layout)
"""
# Report progress on stdout independently of tqdm's terminal formatting.
for marker, event in [
    ("            rel_crop_windows = saliency_cropper.process_scene", 'print("cutso_analyzing", flush=True)'),
    ("                current_frame = batch_end", 'print(f"cutso_frames={total_frames_processed}", flush=True)'),
]:
    assert body.count(marker) == 1
    indent = marker[:len(marker) - len(marker.lstrip())]
    body = body.replace(marker, indent + event + "\n" + marker)
processor.write_text(source[:start] + body + source[end:])
