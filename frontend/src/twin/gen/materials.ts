/** Shared materials of the generated models. Shared means shared: they are never disposed with a scene
 * (`userData.shared`), and one uniform drives the wind for every plant. */
import * as THREE from 'three'

export const WIND = { time: { value: 0 }, strength: { value: 0.35 }, dir: { value: new THREE.Vector2(0.8, 0.6) } }
/** 1 while a map layer colours the crops: plants then show the layer colour, shaded, instead of their own. */
export const LAYER = { value: 0 }

const keep = <T extends THREE.Material>(m: T): T => { m.userData.shared = true; return m }

/** Foliage: vertex colours x instance colour, both sides lit alike, swaying by the `sway` attribute. */
export function plantMaterial(o: { layer?: boolean } = {}): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = WIND.time; sh.uniforms.uWind = WIND.strength; sh.uniforms.uDir = WIND.dir; sh.uniforms.uLayer = o.layer ? LAYER : { value: 0 }
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float sway;\nuniform float uTime, uWind, uLayer;\nuniform vec2 uDir;')
      .replace('#include <color_vertex>', `#include <color_vertex>
        #if defined( USE_INSTANCING_COLOR )
          if (uLayer > 0.5) vColor.rgb = instanceColor.rgb * (0.35 + 1.5 * dot(color.rgb, vec3(0.3, 0.6, 0.1)));
        #endif`)
      .replace('#include <project_vertex>', `
        vec4 wPos = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          wPos = instanceMatrix * wPos;
        #endif
        wPos = modelMatrix * wPos;
        // slow gusts rolling over the field plus a quick flutter, both scaled by how flexible the vertex is
        float gust = sin(dot(wPos.xy, uDir) * 0.16 - uTime * 1.3) * 0.6 + sin(dot(wPos.xy, uDir.yx) * 0.43 - uTime * 2.1) * 0.4;
        float bend = sway * uWind * (0.35 + 0.65 * gust);
        wPos.xy += uDir * bend * 0.22 + vec2(sin(uTime * 5.0 + wPos.x * 3.1), cos(uTime * 4.3 + wPos.y * 2.7)) * sway * uWind * 0.02;
        wPos.z -= abs(bend) * 0.05;
        vec4 mvPosition = viewMatrix * wPos;
        gl_Position = projectionMatrix * mvPosition;`)
    // the leaf normals already face the sky: do not turn them round for the back side (it would go black)
    sh.fragmentShader = sh.fragmentShader.replace('#include <normal_fragment_begin>', 'float faceDirection = 1.0;\nvec3 normal = normalize( vNormal );\nvec3 nonPerturbedNormal = normal;')
  }
  mat.customProgramCacheKey = () => 'arcadia-plant'
  return mat
}
/** The one foliage material for trees, hedges, grass and weeds, and the one for crops (which follows map layers). */
export const FOLIAGE = keep(plantMaterial())
export const CROP = keep(plantMaterial({ layer: true }))

/** Hard surfaces, coloured per vertex. */
export const SURFACES = {
  /** walls, wood, concrete, soil, sacks */ matte: keep(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 })),
  /** machine paint */ paint: keep(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.05, clearcoat: 0.5, clearcoatRoughness: 0.25 })),
  /** galvanised steel, aluminium, axles */ metal: keep(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.38, metalness: 0.85 })),
  /** tyres, tracks, cables, mats */ rubber: keep(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 })),
  /** windows, lenses, solar cells */ glass: keep(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.08, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0.05 })),
  /** lamps, LEDs, screens: always bright */ glow: keep(new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false })),
}
export type Surface = keyof typeof SURFACES
