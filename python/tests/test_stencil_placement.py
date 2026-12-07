"""Board placement on an off-centre stencil (jig mode); no pytest dependency required.

The stencil, A/B windows and platter stay centred on the jig. Only the PCB
pocket (and everything that follows the board) moves to where the board's
openings were cut on the stencil.

Run: python python/tests/test_stencil_placement.py
"""
import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jig_generator as jg
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.TopAbs import TopAbs_IN, TopAbs_ON
from OCP.gp import gp_Pnt

BASE = {
    "pcb_size_x": 40, "pcb_size_y": 30, "pcb_thickness": 1.6,
    "pcb_pocket_clearance": 0.2, "pcb_outline_points": [], "pcb_outline_holes": [],
    "stencil_size_x": 70, "stencil_size_y": 60, "stencil_lip": 8,
    "screw_spacing": 0, "base_height": 4, "top_cover_height": 4,
    "jig_size": 110, "insert_height": 8, "platter_height": 4,
    "platter_margin": 5, "platter_corner_radius": 3, "outer_corner_radius": 3,
    "window_gap": 0.5, "eject_slot_width": 0, "pry_notch_sides": [],
    "corner_screw_d": 5, "post_clearance": 0.225, "peri_screw_d": 3.2,
    "use_hex_nut": True, "screw_spec": "M3",
}
# An L-shaped board: asymmetric about both axes, so flips and turns are visible.
L_BOARD = [[-20, -15], [20, -15], [20, 0], [0, 0], [0, 15], [-20, 15]]


def params(**changes):
    p = copy.deepcopy(BASE)
    p.update(changes)
    return p


def polys(p):
    return jg.get_polys(jg._jig_placed_params(copy.deepcopy(p)))


def inside(part, x, y, z):
    for solid in part.solids():
        classifier = BRepClass3d_SolidClassifier(solid.wrapped)
        classifier.Perform(gp_Pnt(x, y, z), 1e-6)
        if classifier.State() in (TopAbs_IN, TopAbs_ON):
            return True
    return False


def close(a, b, tol=0.02):
    return all(abs(x - y) <= tol for x, y in zip(a, b))


class ReversibleTrayGeometry(unittest.TestCase):
    def test_bottom_without_relief_or_offset_mirrors_the_outline_and_holes(self):
        hole = [[-5, 5], [-3, 5], [-3, 7], [-5, 7]]
        normalized = jg._jig_placed_params(params(pcb_outline_points=L_BOARD,
                                                  pcb_outline_holes=[hole], jig_print_side="bottom"))
        self.assertEqual(normalized["pcb_outline_holes"], [[[-5, -5], [-3, -5], [-3, -7], [-5, -7]]])
        slot, *_ = jg.get_polys(normalized)
        self.assertTrue(slot.covers(jg.ShapelyPoint(10, 10)))
        self.assertFalse(slot.covers(jg.ShapelyPoint(10, -10)))

    def test_common_tray_contains_a_slightly_asymmetric_board_both_ways_and_unions_holes(self):
        outline = [[-20, -15], [20, -15], [20, 11], [16, 15], [-20, 15]]
        hole = [[-9, 4], [-6, 4], [-6, 7], [-9, 7]]
        settings = params(pcb_outline_points=outline, pcb_outline_holes=[hole], reversible_jig_tray=True)
        self.assertTrue(jg.validate_component_relief(settings)["valid"])
        solid = jg.build_insert(settings)
        self.assertEqual(len(solid.solids()), 1)
        self.assertFalse(inside(solid, 19, -14, 7.6))
        self.assertFalse(inside(solid, 19, 14, 7.6))
        self.assertFalse(inside(solid, -7, 5, 1))
        self.assertFalse(inside(solid, -7, -5, 1))
        self.assertTrue(inside(solid, 0, 0, 6))

    def test_combines_both_relief_plans_and_keeps_the_deeper_floor(self):
        def pocket(ident, x, y, depth):
            return dict(id=ident, shape="rect", x=x, y=y, width=6, height=4, depth=depth)

        settings = params(reversible_jig_tray=True, component_relief_enabled=True,
                          component_relief_regions=[pocket("top", -5, 6, 2)],
                          component_relief_regions_peer=[pocket("bottom", -2, -6, 4)])
        self.assertEqual(jg.validate_component_relief(settings), {"valid": True})
        solid = jg.build_insert(settings)
        self.assertEqual(len(solid.solids()), 1)
        self.assertTrue(inside(solid, -7.5, 6, 3.5))  # Shallow pocket retains its floor here.
        self.assertFalse(inside(solid, -4, 6, 3.5))  # Both plans overlap here; the deeper one wins.
        self.assertFalse(inside(solid, 0, 6, 3.5))  # Bottom plan is mirrored into the physical tray.
        self.assertTrue(inside(solid, 0, 6, 2))
        self.assertTrue(inside(solid, 0, -6, 5.5))

    def test_rejects_a_common_opening_that_would_let_the_board_slide(self):
        # The combined rectangular pocket would allow drift towards the peer pose.
        settings = params(reversible_jig_tray=True, pcb_placement_peer={"x": 0.4, "y": 0, "quarter": 0})
        result = jg.validate_component_relief(settings)
        self.assertFalse(result["valid"], result)
        self.assertIn("两套独立", result["error"])

class PlacementGeometry(unittest.TestCase):
    def test_centred_placement_matches_the_legacy_jig(self):
        legacy = polys(params())
        placed = polys(params(pcb_placement={"x": 0, "y": 0, "quarter": 0}))
        for a, b in zip(legacy[:3], placed[:3]):
            self.assertTrue(close(a.bounds, b.bounds), (a.bounds, b.bounds))

    def test_offset_moves_only_the_pocket(self):
        slot, platter, window, _ = polys(params(pcb_placement={"x": 5, "y": -3, "quarter": 0}))
        self.assertTrue(close(slot.bounds, (-15.2, -18.2, 25.2, 12.2)), slot.bounds)
        # Platter and window stay centred on the stencil and contain the pocket.
        self.assertTrue(close(platter.bounds, (-27, -22, 27, 22)), platter.bounds)
        self.assertTrue(close(window.bounds, (-27.5, -22.5, 27.5, 22.5)), window.bounds)
        self.assertTrue(platter.contains(slot))

    def test_platter_grows_to_hold_a_pocket_near_the_sheet_edge(self):
        slot, platter, window, _ = polys(params(pcb_placement={"x": 10, "y": 0, "quarter": 0}))
        self.assertAlmostEqual(slot.bounds[2], 30.2, places=2)
        # The platter widens symmetrically to keep the stencil and jig centred.
        self.assertAlmostEqual(platter.bounds[2], 30.2, places=2)
        self.assertAlmostEqual(platter.bounds[0], -30.2, places=2)
        self.assertTrue(platter.buffer(1e-6).contains(slot))

    def test_quarter_turn_rotates_the_pocket(self):
        slot, _platter, _window, _ = polys(params(pcb_placement={"x": 0, "y": 0, "quarter": 1}))
        self.assertTrue(close(slot.bounds, (-15.2, -20.2, 15.2, 20.2)), slot.bounds)
        turned, _, _, _ = polys(params(pcb_outline_points=L_BOARD, pcb_placement={"x": 0, "y": 0, "quarter": 1}))
        # (20, -15) -> (15, 20): the notch of the L now opens towards -x, +y.
        self.assertTrue(turned.contains(jg.ShapelyPoint(10, 15)))
        self.assertFalse(turned.contains(jg.ShapelyPoint(-10, 10)))

    def test_bottom_side_is_flipped_before_placement_without_relief(self):
        top, _, _, _ = polys(params(pcb_outline_points=L_BOARD, pcb_placement={"x": 0, "y": 0, "quarter": 0}))
        bottom, _, _, _ = polys(params(pcb_outline_points=L_BOARD, jig_print_side="bottom",
                                       pcb_placement={"x": 0, "y": 0, "quarter": 0}))
        self.assertFalse(top.contains(jg.ShapelyPoint(10, 10)))
        self.assertTrue(top.contains(jg.ShapelyPoint(10, -10)))
        self.assertTrue(bottom.contains(jg.ShapelyPoint(10, 10)))
        self.assertFalse(bottom.contains(jg.ShapelyPoint(10, -10)))

    def test_bottom_side_is_flipped_once_with_relief(self):
        relief = dict(component_relief_enabled=True, component_relief_depth=3, jig_print_side="bottom",
                      component_relief_regions=[{"id": "u1", "shape": "rect", "x": -10, "y": 7, "width": 6, "height": 4}])
        p = jg._jig_placed_params(params(pcb_outline_points=L_BOARD, pcb_placement={"x": 2, "y": 1, "quarter": 1}, **relief))
        # Flip (x, -y), then turn (x, y) -> (-y, x), then move by (2, 1).
        self.assertIn([2 - 15, 1 + 20], p["pcb_outline_points"])  # (20, -15) -> (20, 15) -> (-15, 20)
        region = p["component_relief_regions"][0]
        self.assertAlmostEqual(region["x"], 2 + 7)
        self.assertAlmostEqual(region["y"], 1 - 10)
        self.assertEqual((region["width"], region["height"]), (4, 6))
        self.assertEqual(jg.validate_component_relief(params(pcb_outline_points=L_BOARD,
                         pcb_placement={"x": 2, "y": 1, "quarter": 1}, **relief)), {"valid": True})

    def test_relief_editing_stays_in_board_coordinates(self):
        relief = dict(component_relief_enabled=True, component_relief_depth=3, jig_print_side="top",
                      component_relief_regions=[
                          {"id": "a", "shape": "rect", "x": -5, "y": 0, "width": 4, "height": 4, "depth": 3},
                          {"id": "b", "shape": "rect", "x": 0, "y": 0, "width": 4, "height": 4, "depth": 3}])
        merged = jg.merge_component_relief(params(pcb_placement={"x": 9, "y": 4, "quarter": 2}, **relief), gap=2)
        self.assertTrue(merged["valid"], merged)
        self.assertEqual(len(merged["regions"]), 1)
        xs = [x for x, _ in merged["regions"][0].get("points", [])] or [merged["regions"][0]["x"]]
        self.assertLess(max(xs), 3)  # not moved to the placed position

    def test_invalid_placement_is_rejected(self):
        for bad in ({"x": float("nan"), "y": 0, "quarter": 0}, {"x": 0, "y": 0, "quarter": 5},
                    {"x": 0, "y": 400, "quarter": 0}, {"x": True, "y": 0, "quarter": 0}, [1, 2]):
            with self.assertRaises(ValueError):
                jg._jig_placed_params(params(pcb_placement=bad))


class PlacedTray(unittest.TestCase):
    def test_tray_pocket_moves_with_the_board(self):
        insert = jg.build_insert(params(pcb_placement={"x": 5, "y": -3, "quarter": 0}))
        top = BASE["insert_height"] - 0.5
        self.assertFalse(inside(insert, 5, -3, top))       # placed pocket is open
        self.assertFalse(inside(insert, 24, -3, top))      # its moved right edge
        self.assertTrue(inside(insert, -18, -3, top))      # old centred pocket edge is now platter
        self.assertTrue(inside(insert, 5, -3, BASE["insert_height"] - 2.5))  # pocket floor remains

    def test_frames_stay_centred(self):
        p = params(pcb_placement={"x": 5, "y": -3, "quarter": 0})
        for build in (jg.build_base, jg.build_cover):
            part = build(p)
            bb = part.bounding_box()
            self.assertAlmostEqual(bb.min.X, -bb.max.X, places=3)
            self.assertAlmostEqual(bb.min.Y, -bb.max.Y, places=3)
            # The A/B window is centred, not moved with the board.
            self.assertFalse(inside(part, -26, 0, 0.1 if build is jg.build_base else 3.9))


class SharedStencilFrames(unittest.TestCase):
    def shared_params(self):
        top = {"x": 4, "y": 15, "quarter": 0}
        bottom = {"x": 0, "y": -25, "quarter": 2}
        common = params(pcb_size_x=50, pcb_size_y=24, stencil_size_x=100, stencil_size_y=100,
                        stencil_lip=20, jig_size=135, screw_spacing=40)
        return (dict(common, jig_print_side="top", pcb_placement=top, pcb_placement_peer=bottom),
                dict(common, jig_print_side="bottom", pcb_placement=bottom, pcb_placement_peer=top))

    def test_shared_frames_use_both_slots_but_each_tray_only_cuts_its_own(self):
        top, bottom = self.shared_params()
        top_slot, top_platter, top_window, _ = polys(top)
        bottom_slot, bottom_platter, bottom_window, _ = polys(bottom)
        self.assertTrue(top_platter.equals(bottom_platter))
        self.assertTrue(top_window.equals(bottom_window))
        self.assertGreater(top_window.bounds[3], 37.7)  # both slot clearance and rim
        self.assertLess(top_window.bounds[3], 48.0)     # leaves the 1 mm grip after B bevel
        self.assertFalse(top_slot.intersects(bottom_slot))
        for build in (jg.build_base, jg.build_cover):
            frame = build(top)
            self.assertAlmostEqual(frame.volume, build(bottom).volume, places=5)
            self.assertFalse(inside(frame, 0, -35, 0.2), build.__name__)

        top_tray, bottom_tray = jg.build_insert(top), jg.build_insert(bottom)
        z = top["insert_height"] - 0.5
        self.assertFalse(inside(top_tray, 4, 15, z))
        self.assertTrue(inside(top_tray, 0, -25, z))
        self.assertFalse(inside(bottom_tray, 0, -25, z))
        self.assertTrue(inside(bottom_tray, 4, 15, z))
        # Both trays have the same post pattern as the common frame.
        post_x, post_y = jg.corner_screw_positions(top_window, top["jig_size"], top)[0]
        for tray in (top_tray, bottom_tray):
            self.assertFalse(inside(tray, post_x, post_y, z + 2))
            self.assertTrue(inside(tray, post_x + 3.5, post_y, z + 2))
        frame = jg.build_base(bottom)
        self.assertFalse(inside(frame, post_x, post_y, 0.2))
        self.assertTrue(inside(frame, post_x - 5.2, post_y, 0.2))

    def test_shared_bottom_tray_mirrors_board_hole_and_only_its_relief(self):
        _, bottom = self.shared_params()
        bottom.update(pcb_outline_holes=[[[-17, 5], [-15, 5], [-15, 7], [-17, 7]]],
                      component_relief_enabled=True, component_relief_depth=2,
                      component_relief_regions=[{"id": "b", "shape": "rect", "x": -10, "y": 6,
                                                 "width": 4, "height": 4}])
        tray = jg.build_insert(bottom)
        # Bottom mirror then 180° turn puts these features at (-x, y - 25).
        self.assertFalse(inside(tray, 16, -19, 0.2))
        self.assertTrue(inside(tray, -16, -19, 0.2))
        self.assertFalse(inside(tray, 10, -19, 5.5))
        self.assertTrue(inside(tray, -10, -19, 5.5))
        self.assertTrue(inside(tray, 10, -19, 4.0))

    def test_near_corner_slot_has_a_rim_after_the_platter_bevel(self):
        raw = params(stencil_size_x=100, stencil_size_y=100, jig_size=135,
                     stencil_lip=25, platter_corner_radius=8,
                     pcb_placement={"x": 19, "y": 22, "quarter": 0},
                     pcb_placement_peer={"x": -3, "y": -13, "quarter": 0})
        slot, platter, _, _ = polys(raw)
        self.assertTrue(platter.buffer(-0.75, join_style=2).covers(slot.buffer(0.39)))

    def test_near_edge_real_proportions_use_the_same_compact_interfaces(self):
        top = {"x": 0, "y": -35.95, "quarter": 2}
        bottom = {"x": 0, "y": -22.13, "quarter": 2}
        common = params(pcb_size_x=50, pcb_size_y=24, stencil_size_x=100, stencil_size_y=100,
                        jig_size=135, window_gap=0.4, screw_spacing=40)
        active_top = dict(common, jig_print_side="top", pcb_placement=top, pcb_placement_peer=bottom)
        active_bottom = dict(common, jig_print_side="bottom", pcb_placement=bottom, pcb_placement_peer=top)
        self.assertTrue(jg.validate_component_relief(active_top)["valid"])
        self.assertTrue(jg.validate_component_relief(active_bottom)["valid"])
        _, top_platter, top_window, _ = polys(active_top)
        _, bottom_platter, bottom_window, _ = polys(active_bottom)
        self.assertTrue(top_platter.equals(bottom_platter))
        self.assertTrue(top_window.equals(bottom_window))
        self.assertAlmostEqual(top_platter.bounds[1], -48.55)
        self.assertAlmostEqual(top_window.bounds[1], -48.95)
        self.assertEqual(len(top_platter.exterior.coords), 5)
        for build in (jg.build_base, jg.build_cover):
            frame = build(active_top)
            self.assertAlmostEqual(frame.volume, build(active_bottom).volume, places=5)
            contacting_z = 3.9999 if build is jg.build_base else 0.0001
            self.assertTrue(inside(frame, 0, -49.1, contacting_z))
            self.assertFalse(inside(frame, 0, -48.8, contacting_z))
        tray = jg.build_insert(active_top)
        self.assertTrue(inside(tray, 0, -48.45, 7.9999))  # wall stays at the top surface
        self.assertFalse(inside(tray, 0, -48.08, 7.9999))  # PCB slot is open

        # Preflighting a thin PCB's relief reuses the compact top footprint;
        # it must not accidentally test the old bevel or transform the peer twice.
        relief = dict(active_top, pcb_thickness=0.5, component_relief_enabled=True,
                      component_relief_regions=[{"id": "chip", "shape": "rect", "x": 0, "y": 0,
                                                 "width": 4, "height": 4, "depth": 2}])
        self.assertTrue(jg.validate_component_relief(relief)["valid"])
        self.assertTrue(inside(jg.build_insert(relief), 0, -48.45, 7.9))

        for p in (active_top, active_bottom):
            too_wide = dict(p, window_gap=0.5)
            self.assertFalse(jg.validate_component_relief(too_wide)["valid"])
            with self.assertRaisesRegex(ValueError, "压紧"):
                jg.build_base(too_wide)
            too_small = dict(p, stencil_lip=1.2)
            self.assertFalse(jg.validate_component_relief(too_small)["valid"])

    def test_peer_requires_an_active_placement(self):
        raw = params(pcb_placement_peer={"x": 5, "y": 0, "quarter": 0})
        self.assertFalse(jg.validate_component_relief(raw)["valid"])
        with self.assertRaises(ValueError):
            jg.build_base(raw)

    def test_rejects_peer_that_leaves_no_usable_grip(self):
        raw = params(pcb_placement={"x": 5, "y": 0, "quarter": 0},
                     pcb_placement_peer={"x": 13, "y": 0, "quarter": 0})
        self.assertFalse(jg.validate_component_relief(raw)["valid"])
        with self.assertRaisesRegex(ValueError, "压紧"):
            jg.build_cover(raw)

    def test_grip_uses_the_base_bevel_on_the_sheet_contact_face(self):
        # Nominal edge overlap is 1.8 mm. The A cover is still wide enough,
        # but after the B base's 1 mm bevel the actual band is only 0.8 mm.
        unsafe = params(stencil_lip=2.3, pcb_placement={"x": 2, "y": 0, "quarter": 0})
        self.assertFalse(jg.validate_component_relief(unsafe)["valid"])
        safe = dict(unsafe, stencil_lip=2.5)
        self.assertTrue(jg.validate_component_relief(safe)["valid"])

    def test_off_centre_board_can_fit_the_sheet_but_leave_too_little_grip(self):
        raw = params(pcb_placement={"x": 14.9, "y": 14.9, "quarter": 0})
        self.assertLess(14.9 + raw["pcb_size_x"] / 2, raw["stencil_size_x"] / 2)
        self.assertLess(14.9 + raw["pcb_size_y"] / 2, raw["stencil_size_y"] / 2)
        self.assertFalse(jg.validate_component_relief(raw)["valid"])
        for build in (jg.build_insert, jg.build_base, jg.build_cover):
            with self.subTest(builder=build.__name__), self.assertRaisesRegex(ValueError, "压紧"):
                build(raw)


class TwoPocketTray(unittest.TestCase):
    def shared_params(self, **overrides):
        # C4B-sized tray with both sides in the same physical stencil orientation.
        p = params(pcb_size_x=50, pcb_size_y=24, stencil_size_x=100, stencil_size_y=100,
                   jig_size=135, stencil_lip=8, shared_stencil_tray=True, jig_print_side="top",
                   pcb_placement={"x": 0.02, "y": 22.05, "quarter": 2, "stencil_flipped": True},
                   pcb_placement_peer={"x": 0, "y": -22.13, "quarter": 2, "stencil_flipped": True})
        p.update(overrides)
        return p

    def test_one_physical_solid_has_both_pockets_at_the_same_datum(self):
        raw = self.shared_params()
        self.assertEqual(jg.validate_component_relief(raw), {"valid": True})
        tray = jg.build_insert(raw)
        self.assertEqual(len(tray.solids()), 1)
        z = raw["insert_height"] - 0.5
        for y in (22.05, -22.13):
            self.assertFalse(inside(tray, 0, y, z), y)
            self.assertTrue(inside(tray, 0, y, 6), y)
        self.assertTrue(inside(tray, 0, 0, z))  # real locating wall between slots

    def test_each_pocket_has_its_own_mirrored_hole_relief_and_eject(self):
        # A canonical (-16,+6) hole becomes (+16,+16.05) in the top slot,
        # (+16,-16.13) in the bottom slot (mirror before the half turn).
        hole = [[-17, 5], [-15, 5], [-15, 7], [-17, 7]]
        # Same ID is allowed because the two faces are independently authored.
        def region(depth, x, y):
            return {"id": "component", "shape": "rect", "x": x, "y": y,
                    "width": 4, "height": 4, "depth": depth}
        raw = self.shared_params(pcb_outline_holes=[hole], eject_slot_width=22.0,
                                 eject_hole_diameter=8, component_relief_enabled=True,
                                 component_relief_regions=[region(1, -10, 6)],
                                 component_relief_regions_peer=[region(4, -10, 6)])
        self.assertEqual(jg.validate_component_relief(raw), {"valid": True})
        tray = jg.build_insert(raw)
        self.assertEqual(len(tray.solids()), 1)
        for y in (16.05, -16.13):
            self.assertFalse(inside(tray, 16, y, 0.2), y)
            self.assertTrue(inside(tray, -16, y, 0.2), y)
        for y in (22.05, -22.13):
            self.assertFalse(inside(tray, 0, y, 0.2), y)
            self.assertTrue(inside(tray, 6, y, 0.2), y)
        self.assertFalse(inside(tray, 10, 16.05, 5.8))
        self.assertTrue(inside(tray, 10, 16.05, 5.0))
        self.assertFalse(inside(tray, 10, -16.13, 3.0))
        self.assertTrue(inside(tray, 10, -16.13, 2.0))
        self.assertTrue(inside(tray, -10, -16.13, 5.8))

        swapped = dict(raw, jig_print_side="bottom", pcb_placement=raw["pcb_placement_peer"],
                       pcb_placement_peer=raw["pcb_placement"],
                       component_relief_regions=raw["component_relief_regions_peer"],
                       component_relief_regions_peer=raw["component_relief_regions"])
        self.assertAlmostEqual(jg.build_insert(swapped).volume, tray.volume, places=6)

    def test_overhang_follows_each_pocket_through_mirror_rotation_and_offset(self):
        edge = {"id": "antenna", "shape": "rect", "x": 8, "y": -11.5,
                "width": 9, "height": 7, "overhang": True}
        raw = self.shared_params(component_relief_enabled=True,
                                 component_relief_regions=[edge], component_relief_regions_peer=[edge])
        self.assertEqual(jg.validate_component_relief(raw), {"valid": True})
        tray = jg.build_insert(raw)
        self.assertTrue(tray.is_valid)
        self.assertEqual(len(tray.solids()), 1)
        for y in (36.05, -36.13):
            self.assertFalse(inside(tray, -8, y, 7.5))
            self.assertTrue(inside(tray, -8, y, 3.3))
            self.assertTrue(inside(tray, 8, y, 7.5))
        self.assertTrue(inside(tray, 0, 0, 7.5))

    def test_overhang_protects_the_other_slot_and_shared_wall(self):
        edge = {"id": "antenna", "shape": "rect", "x": 0, "y": 11.5,
                "width": 10, "height": 8, "overhang": True}
        raw = self.shared_params(component_relief_enabled=True, component_relief_regions=[edge],
                                 pcb_placement={"x": 0, "y": 14, "quarter": 2},
                                 pcb_placement_peer={"x": 0, "y": -14, "quarter": 2})
        self.assertFalse(jg.validate_component_relief(raw)["valid"])
        # Each pocket misses the other's slot, but the two notches together
        # would remove the small locating wall between them.
        facing = dict(edge, y=10)
        self.assertTrue(jg.validate_component_relief(dict(raw, component_relief_regions=[facing]))["valid"])
        self.assertFalse(jg.validate_component_relief(dict(raw, component_relief_regions=[facing],
                                                         component_relief_regions_peer=[facing]))["valid"])

    def test_bottom_editor_merges_only_its_own_regions_at_shared_height(self):
        def region(identity, x, depth):
            return {"id": identity, "shape": "rect", "x": x, "y": 0,
                    "width": 4, "height": 4, "depth": depth}
        same_sheet = self.shared_params(component_relief_enabled=True)
        raw = dict(same_sheet, jig_print_side="bottom", pcb_placement=same_sheet["pcb_placement_peer"],
                   pcb_placement_peer=same_sheet["pcb_placement"],
                   component_relief_regions=[region("a", -5, 6), region("b", 2, 6)],
                   component_relief_regions_peer=[region("a", 12, 1)])
        merged = jg.merge_component_relief(raw, selected_ids=["a", "b"])
        self.assertTrue(merged["valid"], merged)
        self.assertEqual(merged["merged"], 1)
        self.assertEqual(merged["regions"][0]["depth"], 6)
        self.assertAlmostEqual(merged["regions"][0]["x"], -1.5)
        raw["component_relief_regions"] = merged["regions"]
        tray = jg.build_insert(raw)
        # Deeper bottom relief extends the common height to 8.8. The two
        # pockets share a 7.2 mm support datum, not the old 6.4 mm plane.
        self.assertTrue(inside(tray, 8, -22.13, 7.1))
        self.assertFalse(inside(tray, 8, -22.13, 7.3))
        self.assertTrue(inside(tray, 8, 22.05, 7.1))
        self.assertFalse(inside(tray, 8, 22.05, 7.3))
        self.assertTrue(inside(tray, 1, -22.13, 1.1))
        self.assertFalse(inside(tray, 1, -22.13, 1.3))

    def test_opposing_takeout_notches_keep_a_real_separator(self):
        # One user can enable opposite takeout notches; each notch must not
        # bite through the 0.4 mm wall left between the PCB slots.
        raw = self.shared_params(pcb_placement={"x": 0, "y": 14, "quarter": 0},
                                 pcb_placement_peer={"x": 0, "y": -14, "quarter": 0},
                                 pry_notch_sides=["up", "down"])
        self.assertEqual(jg.validate_component_relief(raw), {"valid": True})
        tray = jg.build_insert(raw)
        self.assertTrue(inside(tray, 0, 0, 7.5))
        self.assertFalse(inside(tray, 0, 27, 7.5))
        self.assertFalse(inside(tray, 0, -27, 7.5))

    def test_invalid_shared_tray_never_builds_a_one_pocket_fallback(self):
        poses = self.shared_params()
        missing = dict(poses, pcb_placement_peer=None)
        flipped = dict(poses, pcb_placement_peer=dict(poses["pcb_placement_peer"], stencil_flipped=False))
        overlapping = dict(poses, pcb_placement_peer=dict(poses["pcb_placement_peer"], y=15))
        narrow_wall = dict(poses, pcb_placement_peer=dict(poses["pcb_placement_peer"], y=-2.6))
        unsupported = dict(poses, component_relief_enabled=True, component_relief_regions_peer=[{
            "id": "all", "shape": "rect", "x": 0, "y": 0, "width": 51, "height": 25, "through": True,
        }])
        for p, explanation in ((missing, "位置"), (flipped, "朝向"), (overlapping, "重叠"),
                               (narrow_wall, "间隔"), (unsupported, "承托")):
            with self.subTest(explanation=explanation):
                decision = jg.validate_component_relief(p)
                self.assertFalse(decision["valid"])
                self.assertIn(explanation, decision["error"])
                with self.assertRaisesRegex(ValueError, explanation):
                    jg.build_insert(p)


if __name__ == "__main__":
    unittest.main()
