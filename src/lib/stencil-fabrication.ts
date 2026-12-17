export type StencilFabricationMode = '3d' | 'laser';
export type ThreeDExportFormat = 'stl' | 'step';
export type PrimaryExportFormat = ThreeDExportFormat | 'dxf';

export function primaryStencilExportFormat(
  appMode: 'jig' | 'stencil',
  fabricationMode: StencilFabricationMode,
  default3dFormat: ThreeDExportFormat,
): PrimaryExportFormat {
  return appMode === 'stencil' && fabricationMode === 'laser' ? 'dxf' : default3dFormat;
}
