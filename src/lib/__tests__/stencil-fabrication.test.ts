import { describe, expect, it } from "vitest";
import { primaryStencilExportFormat } from "../stencil-fabrication";

describe("stencil fabrication workflow", () => {
  it("uses the selected 3D format in printing mode and DXF in laser mode", () => {
    expect(primaryStencilExportFormat("stencil", "3d", "stl")).toBe("stl");
    expect(primaryStencilExportFormat("stencil", "3d", "step")).toBe("step");
    expect(primaryStencilExportFormat("stencil", "laser", "step")).toBe("dxf");
  });

  it("does not override the 3D export preference in jig mode", () => {
    expect(primaryStencilExportFormat("jig", "laser", "step")).toBe("step");
  });
});
