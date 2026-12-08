import * as THREE from 'three';
import type { PlacementBandConfig, ProximityMaskConfig } from '../core/types';

export interface ScatterPoint2 {
  x: number;
  z: number;
}

/** True when (x, z) is closer than minSpacing to a point already accepted. */
export function violatesMinSpacing(
  x: number,
  z: number,
  placed: readonly ScatterPoint2[],
  minSpacing: number,
): boolean {
  if (minSpacing <= 0 || placed.length === 0) {
    return false;
  }

  const minSq = minSpacing * minSpacing;
  for (const point of placed) {
    const dx = x - point.x;
    const dz = z - point.z;
    if ((dx * dx) + (dz * dz) < minSq) {
      return true;
    }
  }
  return false;
}

/**
 * Keep a surface normal's lean from world up inside maxDegrees.
 * 90 leaves a downward-free slope untouched. 0 stands the normal straight up.
 */
export function clampNormalTilt(
  x: number,
  y: number,
  z: number,
  maxDegrees: number,
): { x: number; y: number; z: number } {
  const length = Math.hypot(x, y, z);
  if (length < 1e-8) {
    return { x: 0, y: 1, z: 0 };
  }

  const nx = x / length;
  const ny = y / length;
  const nz = z / length;
  const maxAngle = Math.max(0, Math.min(90, maxDegrees)) * Math.PI / 180;
  const angle = Math.acos(Math.max(-1, Math.min(1, ny)));
  if (angle <= maxAngle + 1e-4) {
    return { x: nx, y: ny, z: nz };
  }

  const horizontal = Math.hypot(nx, nz);
  if (horizontal < 1e-8) {
    return { x: 0, y: 1, z: 0 };
  }

  const scale = Math.sin(maxAngle) / horizontal;
  return {
    x: nx * scale,
    y: Math.cos(maxAngle),
    z: nz * scale,
  };
}

/**
 * Yaw around the aligned up axis.
 * Euler Y after alignment spins in the parent frame and increases tilt.
 */
export function composeAlignedYaw(
  normalX: number,
  normalY: number,
  normalZ: number,
  yawRadians: number,
): { x: number; y: number; z: number; w: number } {
  const axis = new THREE.Vector3(normalX, normalY, normalZ);
  if (axis.lengthSq() < 1e-8) {
    axis.set(0, 1, 0);
  } else {
    axis.normalize();
  }

  const align = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis);
  const yaw = new THREE.Quaternion().setFromAxisAngle(axis, yawRadians);
  yaw.multiply(align);
  return { x: yaw.x, y: yaw.y, z: yaw.z, w: yaw.w };
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (edge1 <= edge0) {
    return value >= edge1 ? 1 : 0;
  }
  const t = clamp01((value - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Smooth acceptance weight (0..1) for a scalar value against a feathered min/max band.
 */
export function evaluatePlacementBand(value: number, band?: PlacementBandConfig | null): number {
  if (!band) return 1;
  if (!Number.isFinite(band.min) || !Number.isFinite(band.max) || band.max < band.min) {
    return 0;
  }
  const feather = Math.max(0, Number.isFinite(band.feather) ? (band.feather ?? 0) : 0);
  if (feather <= 0) {
    return value >= band.min && value <= band.max ? 1 : 0;
  }
  const rising = smoothstep(band.min - feather, band.min, value);
  const falling = 1 - smoothstep(band.max, band.max + feather, value);
  return clamp01(rising * falling);
}

function distanceSqPointToSegmentXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-12) {
    return (px - ax) ** 2 + (pz - az) ** 2;
  }
  const t = clamp01(((px - ax) * dx + (pz - az) * dz) / lenSq);
  const cx = ax + t * dx;
  const cz = az + t * dz;
  return (px - cx) ** 2 + (pz - cz) ** 2;
}

function distanceSqPointToBoxXZ(px: number, pz: number, box: THREE.Box3): number {
  const dx = px < box.min.x ? box.min.x - px : px > box.max.x ? px - box.max.x : 0;
  const dz = pz < box.min.z ? box.min.z - pz : pz > box.max.z ? pz - box.max.z : 0;
  return dx * dx + dz * dz;
}

/**
 * Evaluate all proximity exclusion/inclusion masks in XZ space (returns 0..1 weight).
 */
export function evaluateProximityMasks(
  x: number,
  _y: number,
  z: number,
  masks?: readonly ProximityMaskConfig[] | null,
): number {
  if (!masks || masks.length === 0) return 1;

  let weight = 1;
  for (const mask of masks) {
    let minDistSq = Infinity;
    if (mask.points) {
      for (const pt of mask.points) {
        const dSq = (x - pt.x) ** 2 + (z - pt.z) ** 2;
        if (dSq < minDistSq) minDistSq = dSq;
      }
    }
    if (mask.polyline && mask.polyline.length > 0) {
      if (mask.polyline.length === 1) {
        const pt = mask.polyline[0];
        const dSq = (x - pt.x) ** 2 + (z - pt.z) ** 2;
        if (dSq < minDistSq) minDistSq = dSq;
      } else {
        for (let i = 0; i < mask.polyline.length - 1; i++) {
          const a = mask.polyline[i];
          const b = mask.polyline[i + 1];
          const dSq = distanceSqPointToSegmentXZ(x, z, a.x, a.z, b.x, b.z);
          if (dSq < minDistSq) minDistSq = dSq;
        }
      }
    }
    if (mask.bounds) {
      for (const box of mask.bounds) {
        const dSq = distanceSqPointToBoxXZ(x, z, box);
        if (dSq < minDistSq) minDistSq = dSq;
      }
    }

    if (!Number.isFinite(minDistSq)) continue;

    const dist = Math.sqrt(minDistSq);
    const radius = Math.max(0, mask.radius);
    const falloff = Math.max(0, mask.falloff ?? 0);
    let maskWeight = 1;
    if (mask.mode === 'exclude') {
      if (dist <= radius) {
        maskWeight = 0;
      } else if (falloff > 0 && dist < radius + falloff) {
        maskWeight = smoothstep(radius, radius + falloff, dist);
      }
    } else {
      if (dist <= radius) {
        maskWeight = 1;
      } else if (falloff > 0 && dist < radius + falloff) {
        maskWeight = 1 - smoothstep(radius, radius + falloff, dist);
      } else {
        maskWeight = 0;
      }
    }
    weight *= maskWeight;
    if (weight <= 0) return 0;
  }

  return clamp01(weight);
}
