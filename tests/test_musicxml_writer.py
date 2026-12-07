#!/usr/bin/env python3
"""Regression tests for the exact-rational MusicXML writer (w14-rc.1 BUG-01/02)."""
from __future__ import annotations

from fractions import Fraction as F
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from musicbox_core.musicxml_writer import (  # noqa: E402
    DOT_MULTIPLIERS,
    NOTE_TYPE_QUARTER,
    _binary_pieces,
    _notation_pieces,
)

_BASE = dict(NOTE_TYPE_QUARTER)
_DOTS = dict(DOT_MULTIPLIERS)


def _piece_value(name: str, dots: int, normal: int, actual: int) -> F:
    return _BASE[name] * _DOTS[dots] * F(normal, actual)


class NotationPiecesTests(unittest.TestCase):
    def test_non_binary_durations_remain_representable(self) -> None:
        # Values observed in the w14-rc.1 500s (1/2048th tuplets) and the
        # 1219425 implicit-measure sliver that required <forward>.
        for duration in (F(1, 30), F(1, 60), F(23, 5), F(9, 4), F(13, 2), F(3, 5), F(7, 5)):
            with self.subTest(duration=str(duration)):
                pieces = _notation_pieces(duration)
                total = sum(
                    (_piece_value(name, dots, normal, actual) for name, dots, normal, actual in pieces),
                    F(0),
                )
                self.assertEqual(total, duration)
                self.assertTrue(all(name != "forward" for name, *_ in pieces))

    def test_tiny_rest_sliver_is_forwarded_not_dropped(self) -> None:
        sliver = F(1, 100000)
        pieces = _notation_pieces(sliver, allow_forward=True)
        self.assertEqual(pieces, [("forward", 0, 0, 0)])

    def test_binary_split_prefers_dotted_notation(self) -> None:
        pieces = _binary_pieces(F(9, 4))
        self.assertIsNotNone(pieces)
        total = sum((_piece_value(*piece) for piece in pieces), F(0))
        self.assertEqual(total, F(9, 4))
        self.assertIn(("half", 0, 1, 1), pieces)


if __name__ == "__main__":
    unittest.main()
