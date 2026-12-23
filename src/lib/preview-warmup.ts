import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";

const ENVIRONMENT_BLUR = 0.06;
const POLL_MS = 16;

/** Internals of PMREMGenerator (three 0.185). They only allow its filter shaders
 * to be linked ahead of time; without them generation still works, just slower. */
type PmremInternals = {
  _setSize?: (size: number) => void;
  _allocateTargets?: () => THREE.WebGLRenderTarget;
  _blurMaterial?: THREE.Material | null;
  _ggxMaterial?: THREE.Material | null;
};

function generate(generator: THREE.PMREMGenerator, room: RoomEnvironment) {
  const target = generator.fromScene(room, ENVIRONMENT_BLUR);
  room.dispose();
  generator.dispose();
  return target;
}

/** Reflections for metal parts, available immediately at the cost of a stall. */
export function createPreviewEnvironment(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  return generate(new THREE.PMREMGenerator(renderer), new RoomEnvironment());
}

/** Start linking every shader of an object, then wait without blocking the UI.
 * Resolves false once cancelled. Unlike compileAsync this tolerates materials
 * and renderers that are disposed while the driver is still working. */
export async function linkShaders(renderer: THREE.WebGLRenderer, object: THREE.Object3D, camera: THREE.Camera,
  cancelled: () => boolean, scene?: THREE.Scene, target: THREE.WebGLRenderTarget | null = null): Promise<boolean> {
  const previous = renderer.getRenderTarget();
  let materials: Set<THREE.Material>;
  try {
    // The output target is part of the shader variant.
    renderer.setRenderTarget(target);
    materials = renderer.compile(object, camera, scene) as Set<THREE.Material>;
  } finally {
    renderer.setRenderTarget(previous);
  }
  const pending = () => [...materials].some(material => {
    const program = (renderer.properties.get(material) as { currentProgram?: { isReady(): boolean } }).currentProgram;
    return program ? !program.isReady() : false;
  });
  do {
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
    if (cancelled()) return false;
  } while (pending());
  return true;
}

/** The same environment without the stall: link in parallel first, then render. */
export async function warmPreviewEnvironment(renderer: THREE.WebGLRenderer, cancelled: () => boolean): Promise<THREE.WebGLRenderTarget | null> {
  const generator = new THREE.PMREMGenerator(renderer);
  const internals = generator as unknown as PmremInternals;
  const room = new RoomEnvironment();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  let target: THREE.WebGLRenderTarget | undefined;
  try {
    internals._setSize?.(256);
    target = internals._allocateTargets?.();
    if (target) {
      const filters = new THREE.Group();
      for (const material of [internals._blurMaterial, internals._ggxMaterial]) {
        if (material) filters.add(new THREE.Mesh(new THREE.BufferGeometry(), material));
      }
      const ready = await Promise.all([
        linkShaders(renderer, room, camera, cancelled, undefined, target),
        linkShaders(renderer, filters, camera, cancelled, undefined, target),
      ]);
      if (ready.includes(false)) { room.dispose(); generator.dispose(); return null; }
    }
    return generate(generator, room);
  } finally {
    target?.dispose();
  }
}
