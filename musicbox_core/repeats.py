"""Expand matching, explicitly bounded barline repeats in performance order."""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from fractions import Fraction as F
from typing import Any
import xml.etree.ElementTree as ET

from music21 import bar, repeat, stream


def _measure_order(root: ET.Element) -> list[int] | None:
    parts = root.findall("part")
    if not parts or root.find(".//ending") is not None:
        return None
    jump_attrs = {"dacapo", "dalsegno", "tocoda", "fine", "forward-repeat", "segno", "coda", "time-only"}
    if any(jump_attrs.intersection(s.attrib) for s in root.iter("sound")):
        return None
    if root.find(".//direction-type/segno") is not None or root.find(".//direction-type/coda") is not None:
        return None
    part_marks = []
    size = len(parts[0].findall("measure"))
    for part in parts:
        measures = part.findall("measure")
        if len(measures) != size:
            return None
        marks = []
        inside = False
        for index, measure in enumerate(measures):
            for line in measure.findall("barline"):
                for mark in line.findall("repeat"):
                    direction = mark.get("direction")
                    location = line.get("location", "right")
                    count = mark.get("times", "2")
                    if set(mark.attrib) - {"direction", "times"} or count not in {str(i) for i in range(2, 9)}:
                        return None
                    if direction == "forward" and location == "left" and not inside and "times" not in mark.attrib:
                        inside = True
                    elif direction == "backward" and location == "right" and inside:
                        inside = False
                    else:
                        return None
                    marks.append((index, direction, int(count)))
        if inside or not marks:
            return None
        part_marks.append(marks)
    if any(marks != part_marks[0] for marks in part_marks[1:]):
        return None

    # Use music21 for repeat semantics; its skeleton only needs barlines and unique measure numbers.
    skeleton = stream.Part()
    measures = [stream.Measure(number=index + 1) for index in range(size)]
    for index, direction, times in part_marks[0]:
        if direction == "forward":
            measures[index].leftBarline = bar.Repeat(direction="start")
        else:
            measures[index].rightBarline = bar.Repeat(direction="end", times=times)
    for measure in measures:
        skeleton.insert(measure.number - 1, measure)
    try:
        expander = repeat.Expander(skeleton)
        return expander.measureMap() if expander.isExpandable() else None
    except repeat.ExpanderException:
        return None


def expand_written_repeats(
    raw_xml: bytes, parsed: dict[str, Any], initial_bpm: F | None
) -> list[dict[str, Any]]:
    """Rebase exact parsed events, preserving written locations, divisions, transpositions and ties."""
    if not any(issue["code"] == "unexpanded_navigation" for issue in parsed["errors"]):
        return []
    root = ET.fromstring(raw_xml)
    for element in root.iter():
        element.tag = element.tag.split("}")[-1]
    order = _measure_order(root)
    if order is None:
        return []

    by_index = {}
    for kind in ("events", "measures", "attributes", "tempos"):
        groups = defaultdict(list)
        for item in parsed[kind]:
            groups[item["measure_index"]].append(item)
        by_index[kind] = groups
        parsed[kind] = []

    written_tempos = sorted((t["onset"], t["qpm"]) for group in by_index["tempos"].values() for t in group)
    tempo_onsets = [t[0] for t in written_tempos]
    written_meter = {}
    meter = [("4", "4")]
    for written in range(len(by_index["measures"])):
        for attr in by_index["attributes"][written]:
            if attr["kind"] == "time":
                meter = attr["value"]
                break
        written_meter[written] = meter

    position = F(0)
    previous = -1
    source_map = []
    for play, written in enumerate(order):
        original = by_index["measures"][written][0]
        source_map.append({"source_index": written, "source_measure": original["measure"]})
        jump = written != previous + 1
        for kind, groups in by_index.items():
            for item in groups[written]:
                shifted = {**item, "measure_index": play}
                if "onset" in item:
                    shifted["onset"] = position + item["onset"] - original["onset"]
                if kind == "events":
                    shifted["written_measure_index"] = written
                elif kind == "measures":
                    shifted["measure"] = str(play + 1)
                parsed[kind].append(shifted)
        if jump:
            # A repeat jumps back to the tempo and meter in force at its entrance.
            loc = {"part": original["part"], "measure": original["measure"], "measure_index": play}
            index = bisect_right(tempo_onsets, original["onset"]) - 1
            bpm = written_tempos[index][1] if index >= 0 else initial_bpm
            if bpm is not None and not any(t["onset"] == original["onset"] for t in by_index["tempos"][written]):
                parsed["tempos"].append({**loc, "onset": position, "qpm": bpm, "source": "repeat_entrance"})
            parsed["attributes"].append({**loc, "kind": "time", "value": written_meter[written]})
        position += original["length"]
        previous = written
    parsed["total_q"] = position
    parsed["errors"] = [issue for issue in parsed["errors"] if issue["code"] != "unexpanded_navigation"]
    return source_map
