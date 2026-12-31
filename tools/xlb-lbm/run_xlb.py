#!/usr/bin/env python3
"""XLB (Autodesk, Apache-2.0) D3Q19 adapter for the Datum wind-tunnel CFD.

Same command-line / output contract as tools/windtunnel-lbm/src/main.rs:

  run_xlb.py --stl model.stl --out dir \\
      --bounds x0,y0,z0,x1,y1,z1 --res 120 \\
      --inlet 0.06 --steps 720 --frames 48 --particles 900 --tau 0.8

Writes into --out: meta.json, field.json, particles.json.

The XLB grid is padded by one cell on every side relative to the Datum
field grid: the outer faces carry inlet/outlet/wall boundary conditions
and the interior [1:-1] is the field returned to the UI. The obstacle is
voxelized at cell centres with the same even-odd parity test semantics as
the Rust solver (trimesh `contains`).

This script runs in its OWN venv (tools/xlb-lbm/.venv) because XLB pulls
JAX/Warp; the Datum backend venv is untouched.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time

# CPU-only, before importing jax/xlb.
os.environ.setdefault("JAX_PLATFORMS", "cpu")
os.environ.setdefault("JAX_ENABLE_X64", "0")
# The old Intel i3-2130 in this machine has no CUDA; silence the probe noise.
os.environ.setdefault("WARP_ENABLE_CPU", "1")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--stl", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--bounds", required=True, help="x0,y0,z0,x1,y1,z1")
    p.add_argument("--res", type=int, default=120)
    p.add_argument("--inlet", type=float, default=0.06)
    p.add_argument("--steps", type=int, default=720)
    p.add_argument("--frames", type=int, default=48)
    p.add_argument("--particles", type=int, default=900)
    p.add_argument("--tau", type=float, default=0.8)
    return p.parse_args()


def main() -> int:
    args = parse_args()
    t_start = time.time()
    out_dir = args.out
    os.makedirs(out_dir, exist_ok=True)

    import numpy as np
    import trimesh

    import xlb
    from xlb.compute_backend import ComputeBackend
    from xlb.precision_policy import PrecisionPolicy
    from xlb.grid import grid_factory
    from xlb.operator.stepper import IncompressibleNavierStokesStepper
    from xlb.operator.boundary_condition import (
        FullwayBounceBackBC,
        HalfwayBounceBackBC,
        RegularizedBC,
        ExtrapolationOutflowBC,
    )
    from xlb.operator.macroscopic import Macroscopic

    vals = [float(x) for x in args.bounds.split(",")]
    if len(vals) != 6:
        raise SystemExit("bad --bounds, expected x0,y0,z0,x1,y1,z1")
    bx0, by0, bz0, bx1, by1, bz1 = vals

    mesh = trimesh.load_mesh(args.stl, process=False)
    if isinstance(mesh, trimesh.Scene):
        mesh = trimesh.util.concatenate(tuple(mesh.geometry.values()))
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise SystemExit("empty/invalid STL")
    mb = mesh.bounds  # [[minx,miny,minz],[maxx,maxy,maxz]]

    # ---- grid: identical convention to the Rust solver ----
    ex, ey, ez = bx1 - bx0, by1 - by0, bz1 - bz0
    max_ext = max(ex, ey, ez)
    dx = max_ext / max(20, min(240, int(args.res)))
    nx = max(8, math.ceil(ex / dx))
    ny = max(8, math.ceil(ey / dx))
    nz = max(8, math.ceil(ez / dx))
    ox, oy, oz = bx0, by0, bz0

    # ---- voxelize obstacle at cell centres (bbox region + 2 cells) ----
    i0 = max(0, int((mb[0][0] - ox) / dx) - 2)
    i1 = min(nx - 1, int((mb[1][0] - ox) / dx) + 2)
    j0 = max(0, int((mb[0][1] - oy) / dx) - 2)
    j1 = min(ny - 1, int((mb[1][1] - oy) / dx) + 2)
    k0 = max(0, int((mb[0][2] - oz) / dx) - 2)
    k1 = min(nz - 1, int((mb[1][2] - oz) / dx) + 2)

    centers: list[list[float]] = []
    flat_idx: list[int] = []
    for k in range(k0, k1 + 1):
        z = oz + (k + 0.5) * dx
        for j in range(j0, j1 + 1):
            y = oy + (j + 0.5) * dx
            base = (k * ny + j) * nx
            for i in range(i0, i1 + 1):
                centers.append([ox + (i + 0.5) * dx, y, z])
                flat_idx.append(base + i)

    t_vox = time.time()
    inside = mesh.contains(np.asarray(centers, dtype=np.float64)) if centers else np.zeros(0, dtype=bool)
    solid = np.zeros(nx * ny * nz, dtype=np.uint8)
    for s, flag in zip(flat_idx, inside):
        if bool(flag):
            solid[s] = 1
    solid_cells = int(solid.sum())
    print(f"[xlb] grid {nx}x{ny}x{nz} dx={dx:.3f} solid={solid_cells} voxel={time.time()-t_vox:.1f}s", flush=True)
    if solid_cells <= 0:
        raise SystemExit("XLB: модель не попала в сетку туннеля (solid_cells=0)")

    # ---- padded XLB grid (outer faces = BC, interior = Datum grid) ----
    NX, NY, NZ = nx + 2, ny + 2, nz + 2
    mask = np.zeros((NX, NY, NZ), dtype=np.uint8)  # axis order i,j,k
    nz_nx = nx * ny
    for s in np.nonzero(solid)[0]:
        i = int(s % nx)
        j = int((s // nx) % ny)
        k = int(s // nz_nx)
        mask[i + 1, j + 1, k + 1] = 1
    ii, jj, kk = np.nonzero(mask)
    obstacle_indices = [tuple(ii.tolist()), tuple(jj.tolist()), tuple(kk.tolist())]

    # ---- XLB setup (JAX CPU backend) ----
    pp = PrecisionPolicy.FP32FP32
    cb = ComputeBackend.JAX
    velocity_set = xlb.velocity_set.D3Q19(precision_policy=pp, compute_backend=cb)
    xlb.init(velocity_set=velocity_set, default_backend=cb, default_precision_policy=pp)
    grid = grid_factory((NX, NY, NZ), compute_backend=cb)

    box = grid.bounding_box_indices()
    box_no_edge = grid.bounding_box_indices(remove_edges=True)
    inlet = box_no_edge["left"]
    outlet = box_no_edge["right"]
    walls = [
        box["bottom"][d] + box["top"][d] + box["front"][d] + box["back"][d]
        for d in range(velocity_set.d)
    ]
    walls = np.unique(np.array(walls), axis=-1).tolist()

    bc_in = RegularizedBC("velocity", prescribed_value=(float(args.inlet), 0.0, 0.0), indices=inlet)
    bc_walls = FullwayBounceBackBC(indices=walls)
    bc_out = ExtrapolationOutflowBC(indices=outlet)
    bc_obs = HalfwayBounceBackBC(indices=obstacle_indices)
    bcs = [bc_walls, bc_in, bc_out, bc_obs]

    stepper = IncompressibleNavierStokesStepper(
        grid=grid, boundary_conditions=bcs, collision_type="BGK"
    )
    f0, f1, bc_mask, missing_mask = stepper.prepare_fields()
    macro = Macroscopic(
        compute_backend=cb,
        precision_policy=pp,
        velocity_set=xlb.velocity_set.D3Q19(precision_policy=pp, compute_backend=cb),
    )
    omega = 1.0 / max(0.5, float(args.tau))

    t_step = time.time()
    for step in range(int(args.steps)):
        f0, f1 = stepper(f0, f1, bc_mask, missing_mask, omega, step)
        f0, f1 = f1, f0
        if step % 100 == 0 or step == int(args.steps) - 1:
            print(f"[xlb] step {step + 1}/{args.steps} ({time.time()-t_step:.1f}s)", flush=True)

    rho, u = macro(f0)
    u = np.asarray(u, dtype=np.float32)      # (3, NX, NY, NZ), axes i,j,k
    rho = np.asarray(rho, dtype=np.float32)
    if rho.ndim == 4:
        rho = rho[0]

    # Interior [1:-1] -> (nx,ny,nz) indexed i,j,k; transpose to (k,j,i) flat.
    def to_datum(a: np.ndarray) -> np.ndarray:
        inner = a[1:-1, 1:-1, 1:-1]          # (nx,ny,nz) i,j,k
        return np.ascontiguousarray(np.transpose(inner, (2, 1, 0))).reshape(-1)

    du = to_datum(u[0])
    dv = to_datum(u[1])
    dw = to_datum(u[2])
    drho = to_datum(rho)
    du = np.nan_to_num(du, nan=0.0, posinf=0.0, neginf=0.0)
    dv = np.nan_to_num(dv, nan=0.0, posinf=0.0, neginf=0.0)
    dw = np.nan_to_num(dw, nan=0.0, posinf=0.0, neginf=0.0)
    np.clip(du, -0.3, 0.3, out=du)
    np.clip(dv, -0.3, 0.3, out=dv)
    np.clip(dw, -0.3, 0.3, out=dw)
    dp = (drho - 1.0) / 3.0

    # ---- diagnostics (same shape as the Rust meta) ----
    speed = np.sqrt(du * du + dv * dv + dw * dw)
    fluid = solid == 0
    speed_max = float(speed[fluid].max(initial=0.0))
    speed_mean = float(speed[fluid].mean()) if fluid.any() else 0.0

    i_min, i_max = nx, -1
    for s in np.nonzero(solid)[0]:
        i = int(s % nx)
        i_min = min(i_min, i)
        i_max = max(i_max, i)

    def region_mean(mask_cells: np.ndarray, arr: np.ndarray) -> float:
        sel = mask_cells & fluid
        return float(arr[sel].mean()) if sel.any() else 0.0

    # Per-cell i index in flat (k,j,i) layout: each flat row is i=0..nx-1.
    i_index = np.tile(np.arange(nx, dtype=np.int32), nz * ny)
    # tile order: for k in nz, j in ny: i=0..nx-1 -> matches flat layout.
    upstream_m = i_index < i_min - 3
    downstream_m = i_index > i_max + 3
    front_m = (i_index >= i_min - 3) & (i_index <= i_min + 1)
    p_up = region_mean(upstream_m, dp)
    p_dn = region_mean(downstream_m, dp)
    p_front = region_mean(front_m, dp)

    meta = {
        "solver": "xlb3d-d3q19",
        "engine": "XLB/JAX",
        "nx": nx, "ny": ny, "nz": nz,
        "dx": dx,
        "origin": [ox, oy, oz],
        "bounds": [bx0, by0, bz0, bx1, by1, bz1],
        "inlet_lattice": float(args.inlet),
        "steps": int(args.steps),
        "tau": float(args.tau),
        "cells": nx * ny * nz,
        "solid_cells": solid_cells,
        "model_bbox": [float(v) for v in (*mb[0], *mb[1])],
        "speed_max": speed_max,
        "speed_mean": speed_mean,
        "pressure_proxy": {
            "upstream": p_up,
            "front_face": p_front,
            "downstream": p_dn,
            "delta_front_minus_downstream": p_front - p_dn,
            "delta_upstream_minus_downstream": p_up - p_dn,
        },
        "elapsed_sec": round(time.time() - t_start, 1),
    }

    # ---- tracer particles (fallback visualisation; same schema as Rust) ----
    rng = np.random.default_rng(0x12345678)
    count = max(50, int(args.particles))
    pts: list[list[float]] = []
    guard = 0
    while len(pts) < count and guard < count * 60:
        guard += 1
        i = 1 + int(rng.random() * max(1, nx - 2))
        j = 1 + int(rng.random() * max(1, ny - 2))
        k = 1 + int(rng.random() * max(1, nz - 2))
        s = (k * ny + j) * nx + i
        if solid[s]:
            continue
        pts.append([ox + (i + 0.5) * dx, oy + (j + 0.5) * dx, oz + (k + 0.5) * dx])
    while len(pts) < count:
        pts.append([ox + 1.5 * dx, oy + ny * 0.5 * dx, oz + nz * 0.5 * dx])

    def cell_at(x: float, y: float, z: float):
        i = int(math.floor((x - ox) / dx))
        j = int(math.floor((y - oy) / dx))
        k = int(math.floor((z - oz) / dx))
        return i, j, k

    def is_solid_cell(i: int, j: int, k: int) -> bool:
        if i < 0 or j < 0 or k < 0 or i >= nx or j >= ny or k >= nz:
            return True
        return bool(solid[(k * ny + j) * nx + i])

    frames_n = max(10, int(args.frames))
    cells_per_frame = nx * 0.9 / frames_n
    substeps = 4
    inv_inlet = 1.0 / max(1e-4, float(args.inlet))
    frames_out = []
    for fidx in range(frames_n):
        frames_out.append({"t": fidx * 0.05, "points": [p[:] for p in pts]})
        for p in pts:
            for _ in range(substeps):
                i, j, k = cell_at(p[0], p[1], p[2])
                if is_solid_cell(i, j, k):
                    i = 1 + int(rng.random() * max(1, nx - 2))
                    j = 1 + int(rng.random() * max(1, ny - 2))
                    k = 1 + int(rng.random() * max(1, nz - 2))
                    p[0] = ox + (i + 0.5) * dx
                    p[1] = oy + (j + 0.5) * dx
                    p[2] = oz + (k + 0.5) * dx
                    break
                s = (k * ny + j) * nx + i
                vx, vy, vz = float(du[s]), float(dv[s]), float(dw[s])
                mag = math.sqrt(vx * vx + vy * vy + vz * vz)
                if not math.isfinite(mag) or mag < float(args.inlet) * 0.03:
                    i = 1 + int(rng.random() * max(1, nx - 2))
                    j = 1 + int(rng.random() * max(1, ny - 2))
                    k = 1 + int(rng.random() * max(1, nz - 2))
                    p[0] = ox + (i + 0.5) * dx
                    p[1] = oy + (j + 0.5) * dx
                    p[2] = oz + (k + 0.5) * dx
                    break
                rel = min(3.0, mag * inv_inlet)
                step_mm = cells_per_frame * rel / substeps * dx
                nx_ = p[0] + vx / mag * step_mm
                ny_ = p[1] + vy / mag * step_mm
                nz_ = p[2] + vz / mag * step_mm
                ti, tj, tk = cell_at(nx_, ny_, nz_)
                if is_solid_cell(ti, tj, tk) or ti >= nx - 2 or tj < 1 or tk < 1 or tj >= ny - 1 or tk >= nz - 1 or ti < 1:
                    i = 1 + int(rng.random() * max(1, nx - 2))
                    j = 1 + int(rng.random() * max(1, ny - 2))
                    k = 1 + int(rng.random() * max(1, nz - 2))
                    p[0] = ox + (i + 0.5) * dx
                    p[1] = oy + (j + 0.5) * dx
                    p[2] = oz + (k + 0.5) * dx
                    break
                p[0], p[1], p[2] = nx_, ny_, nz_

    def q4(a: np.ndarray) -> list[float]:
        return np.round(a.astype(np.float64), 4).tolist()

    field = {
        "nx": nx, "ny": ny, "nz": nz,
        "dx": dx,
        "origin": [ox, oy, oz],
        "u": q4(du), "v": q4(dv), "w": q4(dw),
        "solid": [int(x) for x in solid.tolist()],
    }

    with open(os.path.join(out_dir, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False)
    with open(os.path.join(out_dir, "field.json"), "w", encoding="utf-8") as f:
        json.dump(field, f, ensure_ascii=False)
    with open(os.path.join(out_dir, "particles.json"), "w", encoding="utf-8") as f:
        json.dump(frames_out, f, ensure_ascii=False)

    print("[xlb] DONE " + json.dumps({k: meta[k] for k in ("nx", "ny", "nz", "dx", "solid_cells", "speed_max", "elapsed_sec")}, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        import traceback
        traceback.print_exc()
        raise SystemExit(1)
