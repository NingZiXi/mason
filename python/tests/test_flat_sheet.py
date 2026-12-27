"""Frameless stencil sheets: a plain layer with the board centred on it.

Run: python python/tests/test_flat_sheet.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import jig_generator as jg
from test_stencil_placement import L_BOARD, inside, params


def square(x, y, half=1.0):
    return {"type": "rect", "polarity": "D", "parts": [{"polarity": "D", "holes": [], "points": [
        [x - half, y - half], [x + half, y - half], [x + half, y + half], [x - half, y + half]]}]}


# Asymmetric about both axes, so a wrong flip moves an opening.
PADS = [(-15, -10), (12, -8), (-12, 9)]


def sheet_params(side, size=(100, 90), **changes):
    return params(pcb_outline_points=L_BOARD, stencil_size_x=0, stencil_size_y=0,
                  stencil_thickness=0.3, stencil_filter_test_points=False, pad_shrink=0,
                  stencil_flat_sheet=True, stencil_sheet_x=size[0], stencil_sheet_y=size[1],
                  **{f"stencil_pads_{side}": [square(x, y) for x, y in PADS], **changes})


class FlatSheet(unittest.TestCase):
    def test_turned_over_sheet_matches_a_board_centred_in_the_jig(self):
        for side in ("top", "bottom"):
            with self.subTest(side=side):
                part = jg.build_stencil(sheet_params(side), side)
                jig = params(pcb_outline_points=L_BOARD, stencil_size_x=100, stencil_size_y=90,
                             jig_size=140, jig_print_side=side)
                slot, *_ = jg.get_polys(jg._jig_placed_params(jig))
                for x, y in PADS:
                    seen = x, -y if side == "bottom" else y
                    self.assertTrue(slot.covers(jg.ShapelyPoint(seen)))
                    # Turning the printed sheet over about X puts its bed face up.
                    self.assertFalse(inside(part, seen[0], -seen[1], 0.15))
                    self.assertTrue(inside(part, seen[0] + 1.5, -seen[1], 0.15))
                self.assertEqual(sum(len(face.inner_wires()) for face in part.faces()) / 2, len(PADS))

    def test_is_a_plain_sheet_of_the_requested_size(self):
        box = jg.build_stencil(sheet_params("top", size=(100, 80)), "top").bounding_box()
        for actual, expected in zip((*box.min, *box.max), (-50, -40, 0, 50, 40, 0.3)):
            self.assertAlmostEqual(actual, expected, places=4)

    def test_cut_file_uses_the_same_sheet_and_openings_as_the_print(self):
        p = dict(sheet_params("top"), laser_cutting=True)
        sheet = jg.inspect_stencil(p, "top")["sheet"]
        cut = jg.ShapelyPolygon(sheet["outline"], [o["outer"] for o in sheet["openings"]])
        self.assertAlmostEqual(cut.area * 0.3, jg.build_stencil(p, "top").volume, places=2)

    def test_kerf_grows_the_outline_and_shrinks_the_openings(self):
        p = dict(sheet_params("top"), laser_cutting=True, dxf_kerf_compensation_mm=0.2)
        sheet = jg.inspect_stencil(p, "top")["sheet"]
        self.assertAlmostEqual(max(x for x, _ in sheet["outline"]), 50.1, places=4)
        xs = [x for x, _ in sheet["openings"][0]["outer"]]
        self.assertAlmostEqual(max(xs) - min(xs), 1.8, places=4)

    def test_may_be_smaller_than_the_board_but_never_cuts_through_an_opening(self):
        # The board is 40 × 30; its openings span 29 × 21 and need a margin.
        self.assertGreater(jg.build_stencil(sheet_params("top", size=(38, 28)), "top").volume, 0)
        with self.assertRaisesRegex(ValueError, "超出平片范围"):
            jg.build_stencil(sheet_params("top", size=(30, 30)), "top")
        with self.assertRaisesRegex(ValueError, "长宽"):
            jg.build_stencil(sheet_params("top", size=(0, 30)), "top")

    def test_framed_stencil_and_editor_view_are_unchanged(self):
        p = sheet_params("top")
        framed = dict(p, stencil_flat_sheet=False)
        self.assertGreater(jg.build_stencil(framed, "top").bounding_box().max.Z, 1.5)
        self.assertNotIn("sheet", jg.inspect_stencil(framed, "top"))
        self.assertEqual(jg.inspect_stencil(p, "top"), jg.inspect_stencil(framed, "top"))


if __name__ == "__main__":
    unittest.main()
