"""Простая CFD/flow-песочница для режима аэротрубы.

Сейчас это не полноценный 3D CFD по геометрии модели:
- preview playback (аналитическое поле) — всегда доступен;
- 2D LBM-сечение по детали (если выбрана деталь) — упрощённый реальный решатель
  на решётке (D2Q9) для визуализации обтекания сечения.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any

from datum.tools.ops_base import Project, _guard, open_project
from datum.tools.registry import Arg, op


def _cfd_progress_file(pr_root) -> Path:
    return Path(pr_root) / ".datum" / "cfd" / "progress.json"


def _write_cfd_progress(path: Path, data: dict[str, Any]) -> None:
    """Атомарно обновить файл прогресса (его читает опросная операция и UI)."""
    import json as _json
    import os as _os
    import time as _time
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {"ts": _time.time(), **data}
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(_json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        _os.replace(tmp, path)
    except Exception:
        # Прогресс — не тот канал, из-за которого должен падать расчёт.
        pass


@op("cfd_tunnel", cli_name="cfd-tunnel", group="cfd", isolate=False,
    title="Показать картинку потока (legacy)",
    summary="Загрузить PNG из output/ как flow-изображение (legacy).")
async def cfd_tunnel(
    project: Project,
    image: Annotated[str | None, Arg(help="PNG в проекте; по умолчанию output/flow_tunnel.png")] = None,
) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        root = Path(pr.root)
        rel = image or "output/flow_tunnel.png"
        source = root / rel
        if not source.is_file():
            return {"error": f"Нет файла {rel}"}
        blob = source.read_bytes()
        digest = pr.cache.put_blob(blob, "png", kind="cfd", meta={"source": rel, "bytes": len(blob)})
        path = pr.cache.blob_path(digest, "png")
        shown = (str(path.relative_to(root)) if path is not None and path.is_relative_to(root) else str(path))
        verdict = {}
        vfile = root / "output" / "cfd_verdict.json"
        if vfile.is_file():
            try:
                verdict = json.loads(vfile.read_text(encoding="utf-8"))
            except Exception:
                verdict = {}
        report = f"Картинка: {shown}"
        if verdict:
            report += f"\nВердикт: {verdict.get('verdict')}; тяга {verdict.get('numbers', {}).get('thrust_N')} N"
        return {"image": {"url": f"/obj/{digest}.png", "path": shown}, "verdict": verdict.get("verdict"), "numbers": verdict.get("numbers", {}), "report": report}
    return _guard(run)


def _vortex_uv(x: float, z: float, gamma: float, alpha: float, nu: float):
    import math
    r2 = x * x + z * z
    r = math.sqrt(r2)
    core = 4.0 * nu / max(alpha, 1e-12)
    swirl = 0.0 if r < 1e-12 else gamma / (2 * math.pi * r) * (1.0 - math.exp(-r2 / core))
    ur = -alpha * r
    ux = ur * (x / r) - swirl * (z / r) if r > 1e-12 else 0.0
    uz = ur * (z / r) + swirl * (x / r) if r > 1e-12 else 0.0
    return ux, uz


def _frame_png_preview(particles, gamma, alpha, nu, index, tunnel):
    import io, math
    from PIL import Image, ImageDraw
    w, h = 900, 560
    img = Image.new("RGB", (w, h), (14, 18, 26))
    d = ImageDraw.Draw(img)
    left, right, bottom, top = 30, w - 30, h - 50, 30
    d.rectangle([left, top, right, bottom], outline=(70, 85, 105), width=2)
    d.text((32, 12), f"Wind tunnel preview (synthetic) — frame {index:03d}", fill=(200, 212, 228))
    d.text((32, h - 28), f"tunnel LxWxH={tunnel['length']}x{tunnel['width']}x{tunnel['height']}mm inlet={tunnel['inlet_mps']}m/s", fill=(140, 160, 180))
    mx0, my0 = int(w * 0.45), int(h * 0.45)
    d.rectangle([mx0, my0, int(w * 0.58), int(h * 0.62)], outline=(120, 140, 160), width=2)
    d.text((mx0 + 6, my0 + 6), "model", fill=(150, 165, 185))
    def px(x, z):
        return (int(left + (x + 0.5) * (right - left)), int(bottom - (z + 0.3) / 0.6 * (bottom - top)))
    for x, z in particles:
        ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
        speed = min(math.hypot(ux, uz) / 1.2, 1.0)
        colour = (int(70 + 180 * speed), int(180 + 60 * (1 - speed)), int(235 - 170 * speed))
        sx, sy = px(x, z)
        d.ellipse([sx - 2, sy - 2, sx + 2, sy + 2], fill=colour)
    buf = io.BytesIO(); img.save(buf, format="PNG"); return buf.getvalue()


def _rasterize_obstacle(polys, bounds, nx, ny):
    import numpy as np
    x0, y0, x1, y1 = bounds
    xs = np.linspace(x0, x1, nx)
    ys = np.linspace(y0, y1, ny)
    mask = np.zeros((ny, nx), dtype=bool)
    # simple point-in-polygon via shapely prepared if available
    try:
        from shapely.geometry import Point
        from shapely.prepared import prep
        p = prep(polys)
        for iy, y in enumerate(ys):
            for ix, x in enumerate(xs):
                if p.contains(Point(float(x), float(y))):
                    mask[iy, ix] = True
        return mask
    except Exception:
        # fallback: no obstacle
        return mask


def _lbm2d_frames(mask, frames=24, inlet=0.08):
    """Very small D2Q9 LBM for visualization (not a validated CFD solver)."""
    import numpy as np
    ny, nx = mask.shape
    # lattice
    w = np.array([4/9,1/9,1/9,1/9,1/9,1/36,1/36,1/36,1/36])
    cx = np.array([0,1,0,-1,0,1,-1,-1,1])
    cy = np.array([0,0,1,0,-1,1,1,-1,-1])
    opp = np.array([0,3,4,1,2,7,8,5,6])
    rho = np.ones((ny,nx))
    u = np.zeros((2,ny,nx))
    u[0,:,:] = inlet
    # equilibrium
    def feq(rho,u):
        cu = 3*(cx[:,None,None]*u[0]+cy[:,None,None]*u[1])
        usq = u[0]**2+u[1]**2
        return w[:,None,None]*rho*(1+cu+0.5*cu*cu-1.5*usq)
    f = feq(rho,u)
    tau = 0.7
    out = []
    steps_per_frame = 20
    for frame in range(frames):
        for _ in range(steps_per_frame):
            # collide
            rho = np.sum(f, axis=0)
            rho = np.where(rho==0,1,rho)
            u[0] = np.sum(f*cx[:,None,None], axis=0)/rho
            u[1] = np.sum(f*cy[:,None,None], axis=0)/rho
            # inlet/outlet simple
            u[0, :, 0] = inlet; u[1, :, 0] = 0.0
            rho[:,0] = 1.0
            rho[:,-1] = rho[:,-2]
            u[:, -1, :] = u[:, -2, :]
            fe = feq(rho,u)
            f += -(1.0/tau)*(f-fe)
            # bounce-back obstacle
            for i in range(9):
                f[i, mask] = f[opp[i], mask]
            # stream
            for i in range(9):
                f[i] = np.roll(np.roll(f[i], cx[i], axis=1), cy[i], axis=0)
        speed = np.sqrt(u[0]**2+u[1]**2)
        out.append((speed.copy(), u[0].copy(), u[1].copy()))
    return out


def _frame_png_lbm(speed, mask, index, tunnel, part_name):
    import io
    import numpy as np
    from PIL import Image, ImageDraw
    ny, nx = speed.shape
    # color map simple
    v = speed.copy()
    vmax = float(np.percentile(v[~mask], 95)) if np.any(~mask) else 1.0
    vmax = max(vmax, 1e-6)
    t = np.clip(v / vmax, 0, 1)
    r = (40 + 200*t).astype(np.uint8)
    g = (120 + 80*(1-t)).astype(np.uint8)
    b = (220 - 170*t).astype(np.uint8)
    img_arr = np.stack([r,g,b], axis=2)
    img_arr[mask] = np.array([90, 95, 105], dtype=np.uint8)
    img = Image.fromarray(img_arr, mode='RGB').resize((900, 420), Image.NEAREST)
    d = ImageDraw.Draw(img)
    d.text((10, 8), f"LBM 2D section flow — {part_name} — frame {index:03d}", fill=(230,235,240))
    d.text((10, 398), f"tunnel {tunnel['length']}x{tunnel['width']}x{tunnel['height']}mm inlet={tunnel['inlet_mps']}m/s (preview solver)", fill=(210,220,230))
    buf = io.BytesIO(); img.save(buf, format='PNG'); return buf.getvalue()


@op("cfd_sim", cli_name="cfd-sim", group="cfd", isolate=False,
    title="Сгенерировать playback потока (аэротруба, preview)",
    summary=("Генерирует flow playback для режима аэротрубы. "
             "Поддерживает несколько preview-солверов (synthetic/lbm2d/potential2d/auto)."))
async def cfd_sim(
    project: Project,
    part: Annotated[str | None, Arg(help="Деталь для обтекания (берётся сечение XY по середине Z)")] = None,
    pose: Annotated[str, Arg(help="Поза модели как в окне: print (с placement.yaml) | assembly (без placement)")] = "print",
    solver: Annotated[str, Arg(help="auto|synthetic|lbm2d|potential2d|lbm3d|xlb3d")] = "auto",
    frames: Annotated[int, Arg(help="Количество кадров")] = 24,
    gamma: Annotated[float, Arg(help="Циркуляция (synthetic режим)")] = 2.0,
    alpha: Annotated[float, Arg(help="Сжатие/втяжка (synthetic режим)")] = 0.5,
    nu: Annotated[float, Arg(help="Вязкость (synthetic режим)")] = 0.02,
    tunnel_length_mm: Annotated[float, Arg(help="Длина туннеля, мм")] = 600.0,
    tunnel_width_mm: Annotated[float, Arg(help="Ширина туннеля, мм")] = 200.0,
    tunnel_height_mm: Annotated[float, Arg(help="Высота туннеля, мм")] = 200.0,
    inlet_mps: Annotated[float, Arg(help="Скорость на входе, м/с")] = 10.0,
    pose_move: Annotated[list[float] | None, Arg(help="Испытательная поза трубы: сдвиг поверх assembly-геометрии, мм")] = None,
    pose_rotate: Annotated[list[float] | None, Arg(help="Испытательная поза трубы: поворот X,Y,Z поверх assembly-геометрии, градусы")] = None,
) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        n = max(4, min(int(frames), 120))
        dt = 0.05
        tunnel = {"length": float(tunnel_length_mm), "width": float(tunnel_width_mm), "height": float(tunnel_height_mm), "inlet_mps": float(inlet_mps)}
        # Испытательная поза трубы — отдельный от печатного placement.yaml
        # жёсткий трансформ поверх assembly-геометрии (поворот вокруг центра
        # габарита + сдвиг в мм).
        tunnel_pose = None
        if (pose_move and any(abs(float(v)) > 1e-9 for v in pose_move)) or \
           (pose_rotate and any(abs(float(v)) > 1e-9 for v in pose_rotate)):
            from datum.doc import placement as _P
            tunnel_pose = _P.Placement(
                move=tuple(float(v) for v in (pose_move or [0, 0, 0])),
                rotate=tuple(float(v) for v in (pose_rotate or [0, 0, 0])),
            )
        cfg_path = Path(pr.root) / "cfd" / "tunnel.json"
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(json.dumps({
            "tunnel": tunnel,
            "pose": {"move": list(tunnel_pose.move) if tunnel_pose else [0, 0, 0],
                     "rotate": list(tunnel_pose.rotate) if tunnel_pose else [0, 0, 0]},
            "flow": {"gamma": gamma, "alpha": alpha, "nu": nu, "frames": n, "part": part},
        }, ensure_ascii=False, indent=2), encoding="utf-8")

        record = []
        mode = "synthetic-preview"
        assumptions = ["Synthetic preview flow (not CFD over project geometry).", "Tunnel config is stored but not yet used by a real solver."]
        solver_name = (solver or "auto").lower().strip()
        try:
            import json as _json, time as _time
            from pathlib import Path as _Path
            _log = _Path(r"C:\Temp\datum-cfd.log")
            _log.parent.mkdir(parents=True, exist_ok=True)
            with _log.open("a", encoding="utf-8") as _f:
                _f.write(_json.dumps({"ts": _time.time(), "op": "cfd_sim", "solver": solver, "solver_name": solver_name, "part": part, "frames": frames}, ensure_ascii=False) + "\n")
        except Exception:
            pass

        def run_lbm2d():
            from datum.geom.measure import section_xy
            build = pr.build([part])
            br = build[part]
            solid = br.solid
            if solid is None:
                raise RuntimeError(br.error or "деталь не собрана")
            bb = getattr(solid, "bbox", None)
            if bb is None:
                raise RuntimeError("у детали нет bbox")
            zmid = (float(bb[2]) + float(bb[5])) / 2.0
            sec = section_xy(solid, zmid)
            if sec.is_empty:
                raise RuntimeError("сечение пустое")
            sx0, sy0, sx1, sy1 = sec.bounds
            pad_x = max((sx1-sx0)*1.5, 20.0)
            pad_y = max((sy1-sy0)*1.5, 20.0)
            bounds = (sx0-pad_x, sy0-pad_y, sx1+pad_x, sy1+pad_y)
            nxg, nyg = 180, 84
            mask = _rasterize_obstacle(sec, bounds, nxg, nyg)
            sim_frames = _lbm2d_frames(mask, frames=n, inlet=max(0.01, min(float(inlet_mps)/100.0, 0.2)))
            rec = []
            for k, (speed, _ux, _uy) in enumerate(sim_frames):
                png = _frame_png_lbm(speed, mask, k, tunnel, part)
                digest = pr.cache.put_blob(png, "png", kind="cfd-frame", meta={"frame": k, "solver": "lbm2d", "part": part})
                rec.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
            return rec, "lbm2d-section-preview", [
                "2D LBM preview on XY section (not full 3D Navier-Stokes).",
                "Obstacle is taken from the selected part section at mid-Z.",
                "Visualization solver, not a validated engineering CFD result.",
            ]

        def run_potential2d():
            # Simple potential-flow-like velocity field around section (2D, steady) visualized as moving tracers.
            from datum.geom.measure import section_xy
            build = pr.build([part])
            br = build[part]
            solid = br.solid
            if solid is None:
                raise RuntimeError(br.error or "деталь не собрана")
            bb = getattr(solid, "bbox", None)
            if bb is None:
                raise RuntimeError("у детали нет bbox")
            zmid = (float(bb[2]) + float(bb[5])) / 2.0
            sec = section_xy(solid, zmid)
            if sec.is_empty:
                raise RuntimeError("сечение пустое")
            sx0, sy0, sx1, sy1 = sec.bounds
            pad_x = max((sx1-sx0)*1.5, 20.0)
            pad_y = max((sy1-sy0)*1.5, 20.0)
            bounds = (sx0-pad_x, sy0-pad_y, sx1+pad_x, sy1+pad_y)
            nxg, nyg = 180, 84
            mask = _rasterize_obstacle(sec, bounds, nxg, nyg)
            # precompute simple velocity field from distance-to-obstacle + uniform inlet
            import numpy as np
            u = np.ones((nyg, nxg), dtype=float) * 1.0
            v = np.zeros((nyg, nxg), dtype=float)
            # crude deflection: push flow away from obstacle using gradient of occupancy blur
            occ = mask.astype(float)
            for _ in range(18):
                occ = (occ + np.roll(occ,1,0)+np.roll(occ,-1,0)+np.roll(occ,1,1)+np.roll(occ,-1,1)) / 5.0
            gy, gx = np.gradient(occ)
            u = u + gx * 2.0
            v = v + gy * 2.0
            u[mask] = 0.0; v[mask] = 0.0
            # normalize
            sp = np.sqrt(u*u+v*v) + 1e-6
            u = u / sp; v = v / sp
            # render moving tracer dots over steady field
            pts_x = np.random.uniform(0, nxg-1, 500)
            pts_y = np.random.uniform(0, nyg-1, 500)
            rec = []
            for k in range(n):
                # draw field magnitude as background
                speed = np.sqrt(u*u+v*v)
                png = _frame_png_lbm(speed, mask, k, tunnel, part)  # reuse renderer
                # add dots by drawing onto png? simpler: render custom frame
                # custom frame
                import io as _io
                from PIL import Image, ImageDraw
                base = Image.open(_io.BytesIO(png)).convert('RGBA')
                d = ImageDraw.Draw(base)
                for pxp, pyp in zip(pts_x, pts_y):
                    ix = int(np.clip(pxp,0,nxg-1)); iy = int(np.clip(pyp,0,nyg-1))
                    sx = int(pxp / (nxg-1) * 899); sy = int(pyp / (nyg-1) * 419)
                    d.ellipse([sx-2,sy-2,sx+2,sy+2], fill=(255,255,255,220))
                    pts_x[:] = pts_x + u[iy, ix] * 1.8
                    pts_y[:] = pts_y + v[iy, ix] * 1.8
                    # wrap
                pts_x[:] = np.where((pts_x<0)|(pts_x>=nxg)|(pts_y<0)|(pts_y>=nyg), np.random.uniform(0, nxg*0.1, size=pts_x.shape), pts_x)
                pts_y[:] = np.where((pts_x<0)|(pts_x>=nxg)|(pts_y<0)|(pts_y>=nyg), np.random.uniform(0, nyg-1, size=pts_y.shape), pts_y)
                # redraw with updated positions next frame; but easier to step before drawing next
                buf = _io.BytesIO(); base.convert('RGB').save(buf, format='PNG')
                digest = pr.cache.put_blob(buf.getvalue(), "png", kind="cfd-frame", meta={"frame": k, "solver": "potential2d", "part": part})
                rec.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
            return rec, "potential2d-section-preview", [
                "2D potential-flow-like preview on XY section (not Navier-Stokes).",
                "Obstacle from selected part section at mid-Z; steady field + tracer animation.",
                "Visualization only.",
            ]

        def run_synthetic():
            rec = []
            particles = [(-0.5 + (i % 20) / 19.0, -0.3 + (i // 20) / 15.0 * 0.6) for i in range(320)]
            for k in range(n):
                png = _frame_png_preview(particles, gamma, alpha, nu, k, tunnel)
                digest = pr.cache.put_blob(png, "png", kind="cfd-frame", meta={"frame": k, "solver": "preview-vortex"})
                rec.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
                advanced = []
                for x, z in particles:
                    ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
                    nxp, nzp = x + dt * ux, z + dt * uz
                    if not (-0.5 <= nxp <= 0.5 and -0.3 <= nzp <= 0.3):
                        nxp, nzp = -0.5, (z + 0.3) % 0.6 - 0.3
                    advanced.append((nxp, nzp))
                particles[:] = advanced
            return rec, "synthetic-preview", ["Synthetic preview flow (not CFD over project geometry)."]

        def run_lbm3d():
            import subprocess, tempfile, os, json as _json
            import trimesh as _trimesh
            from datum.io.export import _mesh, _atomic_bytes, _verify
            from datum.geom.measure import bbox as _bbox

            # Use selected part, or all project parts when none selected.
            target_parts = [part] if part else list(pr.parts.keys())
            if not target_parts:
                raise RuntimeError("В проекте нет деталей для CFD.")

            # Pose must match the 3D viewport: print = placement.yaml applied
            # (r.solid already carries the transform), assembly = as built.
            # Do NOT re-apply placements here: build() already applies them, and
            # applying again (especially around origin instead of bbox centre)
            # puts the CFD model somewhere else than the visible model.
            pose_norm = pose if pose in ("print", "assembly") else "print"
            build = pr.build(target_parts, pose=pose_norm)
            meshes = []
            for name in target_parts:
                br = build.get(name)
                if br is None or br.solid is None:
                    continue
                solid_for_cfd = br.solid
                # Испытательная поза трубы применяется к assembly-геометрии
                # каноническим placement-преобразованием (вокруг центра габарита).
                if tunnel_pose is not None and not tunnel_pose.identity:
                    from datum.doc import placement as _P
                    solid_for_cfd = _P.apply(solid_for_cfd, tunnel_pose)
                verts, faces, volume, note = _mesh(solid_for_cfd)
                if len(faces) == 0:
                    continue
                m = _trimesh.Trimesh(vertices=verts, faces=faces, process=False)
                meshes.append(m)

            if not meshes:
                raise RuntimeError("Не удалось собрать геометрию деталей для CFD.")

            mesh = _trimesh.util.concatenate(meshes) if len(meshes) > 1 else meshes[0]
            mb = mesh.bounds  # [[minx,miny,minz],[maxx,maxy,maxz]]

            # Tunnel box in the same world coordinates as the viewport: centred
            # on the bed (x,y), standing on Z=0.
            bed = [float(v) for v in (getattr(pr, "bed", None) or (256.0, 256.0, 256.0))]
            L = max(50.0, float(tunnel["length"]))
            W = max(20.0, float(tunnel["width"]))
            H = max(20.0, float(tunnel["height"]))
            bx0, bx1 = bed[0] / 2.0 - L / 2.0, bed[0] / 2.0 + L / 2.0
            by0, by1 = bed[1] / 2.0 - W / 2.0, bed[1] / 2.0 + W / 2.0
            bz0, bz1 = 0.0, H
            bounds = [bx0, by0, bz0, bx1, by1, bz1]

            overlaps = (
                mb[1][0] >= bx0 and mb[0][0] <= bx1
                and mb[1][1] >= by0 and mb[0][1] <= by1
                and mb[1][2] >= bz0 and mb[0][2] <= bz1
            )
            if not overlaps:
                raise RuntimeError(
                    "Модель вне объёма аэротрубы: bbox модели "
                    f"[{mb[0][0]:.1f}, {mb[0][1]:.1f}, {mb[0][2]:.1f}]..[{mb[1][0]:.1f}, {mb[1][1]:.1f}, {mb[1][2]:.1f}], "
                    f"тоннель [{bx0:.1f}, {by0:.1f}, {bz0:.1f}]..[{bx1:.1f}, {by1:.1f}, {bz1:.1f}]. "
                    "Увеличь туннель или перемести модель внутрь него."
                )

            try:
                import json as _json, time as _time
                with Path(r"C:\Temp\datum-cfd.log").open("a", encoding="utf-8") as _f:
                    _f.write(_json.dumps({
                        "ts": _time.time(), "op": "cfd_sim.mesh",
                        "parts": len(meshes), "faces": int(len(mesh.faces)), "verts": int(len(mesh.vertices)),
                        "pose": pose_norm, "model_bbox": [round(float(v), 2) for v in (*mb[0], *mb[1])],
                        "bounds": [round(v, 2) for v in bounds],
                    }, ensure_ascii=False) + "\n")
            except Exception:
                pass

            stl_name = (part or "scene").replace("/", "_").replace("\\", "_")
            stl_path = pr.root / ".datum" / "cfd" / f"cfd_{stl_name}.stl"
            stl_path.parent.mkdir(parents=True, exist_ok=True)
            progress_path = _cfd_progress_file(pr.root)
            _write_cfd_progress(progress_path, {
                "phase": "mesh", "engine": solver_name, "percent": 3,
                "message": "Подготовка геометрии и STL…",
            })
            _atomic_bytes(stl_path, lambda tmp: tmp.write_bytes(mesh.export(file_type="stl")))
            try:
                _verify(stl_path, float(mesh.volume) if mesh.is_volume else 0.0, len(mesh.faces))
            except Exception:
                pass

            repo = Path(__file__).resolve().parents[3]

            # Lattice inlet is a numerical parameter, not a physical m/s value:
            # keep it in the stable range of the D3Q19 solver.
            inlet_lat = max(0.02, min(float(inlet_mps) / 166.7, 0.06))

            # Adaptive lattice resolution: aim for ~11 cells across the model's
            # largest bbox dimension so a rotated/thin part is resolved as its
            # real shape instead of a coarse axis-aligned staircase, capped to
            # keep the preview interactive on a laptop CPU.
            m_ext = max(float(mb[1][a] - mb[0][a]) for a in range(3))
            domain_ext = max(L, W, H)

            # Two real 3D engines share the same STL/bounds/field contract:
            #  - lbm3d:  native Rust D3Q19 (fast, rayon-parallel)
            #  - xlb3d:  Autodesk XLB D3Q19 via JAX/Warp in a dedicated venv
            #            (tools/xlb-lbm/.venv; see tools/xlb-lbm/requirements.txt)
            if solver_name == "xlb3d":
                xlb_py = os.environ.get("DATUM_XLB_PYTHON") or str(
                    repo / "tools" / "xlb-lbm" / ".venv" / "Scripts" / "python.exe"
                )
                xlb_run = repo / "tools" / "xlb-lbm" / "run_xlb.py"
                if not Path(xlb_py).exists() or not xlb_run.exists():
                    raise RuntimeError(
                        "XLB 3D (xlb3d) не установлен: нужен интерпретатор "
                        f"{xlb_py} и {xlb_run}. Создай отдельный venv и поставь "
                        "зависимости из tools/xlb-lbm/requirements.txt "
                        "(переменная DATUM_XLB_PYTHON может указать другой python)."
                    )
                # JAX/XLA + Python: чуть грубее сетка и короче прогон по умолчанию,
                # чтобы расчёт оставался интерактивным на CPU.
                res = int(max(80, min(128, round(domain_ext / max(m_ext / 9.0, 1e-6)))))
                engine_prefix = [xlb_py, str(xlb_run)]
                # Должно быть меньше wall_seconds (1200 c) джоб-раннера сервера.
                run_timeout = 1100
                engine_exe = xlb_py
            else:
                exe = os.environ.get("DATUM_WINDTUNNEL_LBM")
                if not exe:
                    guess = repo / "tools" / "windtunnel-lbm" / "target" / "release" / "windtunnel-lbm.exe"
                    exe = str(guess) if guess.exists() else "windtunnel-lbm"
                res = int(max(120, min(168, round(domain_ext / max(m_ext / 11.0, 1e-6)))))
                engine_prefix = [exe]
                run_timeout = 600
                engine_exe = exe

            bounds_csv = ",".join(f"{v:.4f}" for v in bounds)
            bounds_args = [f"--bounds={bounds_csv}"] if solver_name == "xlb3d" else ["--bounds", bounds_csv]

            with tempfile.TemporaryDirectory(prefix="datum-lbm3d-") as td:
                td = Path(td)
                cmd = [
                    *engine_prefix,
                    "--stl", str(stl_path), "--out", str(td),
                    *bounds_args,
                    "--res", str(res),
                    "--inlet", f"{inlet_lat:.4f}",
                    "--steps", str(max(200, n * 15)),
                    "--frames", str(max(20, n)),
                    "--particles", "900",
                    "--tau", "0.8",
                ]
                import json as _json, time as _time, re as _re, threading as _threading
                total_steps = max(200, n * 15)
                _write_cfd_progress(progress_path, {
                    "phase": "solve", "engine": solver_name, "percent": 6,
                    "step": 0, "steps": total_steps, "message": "Запуск решателя…",
                })
                try:
                    with Path(r"C:\Temp\datum-cfd.log").open("a", encoding="utf-8") as _f:
                        _f.write(_json.dumps({"ts": _time.time(), "op": "cfd_sim.exec", "engine": solver_name, "exe": engine_exe, "cmd": cmd}, ensure_ascii=False) + "\n")
                except Exception:
                    pass
                # Потоковое чтение stdout: решатель печатает CFD_PROGRESS /
                # [xlb] step, а мы транслируем это в progress.json для UI.
                t_start = _time.time()
                proc = subprocess.Popen(
                    cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=True, bufsize=1, encoding="utf-8", errors="replace",
                )
                timed_out = {"v": False}

                def _kill_on_timeout():
                    timed_out["v"] = True
                    try:
                        proc.kill()
                    except Exception:
                        pass

                timer = _threading.Timer(run_timeout, _kill_on_timeout)
                timer.daemon = True
                timer.start()
                out_lines: list[str] = []
                last_pct = -1
                try:
                    for raw_line in proc.stdout:
                        line = raw_line.rstrip("\r\n")
                        out_lines.append(line)
                        if len(out_lines) > 240:
                            del out_lines[:-240]
                        step = steps = None
                        if line.startswith("CFD_PROGRESS"):
                            parts_p = line.split()
                            try:
                                step, steps = int(parts_p[1]), int(parts_p[2])
                            except (IndexError, ValueError):
                                step = steps = None
                        else:
                            m = _re.search(r"\[xlb\]\s*step\s+(\d+)\s*/\s*(\d+)", line)
                            if m:
                                step, steps = int(m.group(1)), int(m.group(2))
                        if step and steps:
                            pct = 8 + int(80 * step / max(1, steps))
                            if pct != last_pct or step >= steps:
                                last_pct = pct
                                _write_cfd_progress(progress_path, {
                                    "phase": "solve", "engine": solver_name, "percent": pct,
                                    "step": step, "steps": steps,
                                    "elapsed": round(_time.time() - t_start, 1),
                                    "message": f"Шаг {step}/{steps}",
                                })
                    proc.wait()
                finally:
                    timer.cancel()
                rc = proc.returncode
                stdout_tail = "\n".join(out_lines[-40:])
                try:
                    with Path(r"C:\Temp\datum-cfd.log").open("a", encoding="utf-8") as _f:
                        _f.write(_json.dumps({"ts": _time.time(), "op": "cfd_sim.exec_done", "rc": rc, "timed_out": timed_out["v"], "stdout_tail": stdout_tail[-1200:]}, ensure_ascii=False) + "\n")
                except Exception:
                    pass
                if timed_out["v"]:
                    _write_cfd_progress(progress_path, {"phase": "error", "engine": solver_name, "percent": 100, "message": f"Таймаут {run_timeout} c"})
                    raise RuntimeError(f"{solver_name}: расчёт превысил лимит {run_timeout} c и был остановлен.")
                if rc != 0:
                    _write_cfd_progress(progress_path, {"phase": "error", "engine": solver_name, "percent": 100, "message": "Ошибка решателя"})
                    raise RuntimeError(stdout_tail.strip()[:4000] or f"{solver_name} failed")
                _write_cfd_progress(progress_path, {
                    "phase": "post", "engine": solver_name, "percent": 92,
                    "message": "Сохранение поля и загрузка в сцену…",
                })
                meta = _json.loads((td / "meta.json").read_text(encoding="utf-8"))
                # Rust знает только lattice-скорость; физическое значение приходит
                # из UI (и используется лишь для подбора lattice-параметра).
                meta["inlet_mps_requested"] = float(inlet_mps)
                meta["inlet_lattice_used"] = float(inlet_lat)
                particles = _json.loads((td / "particles.json").read_text(encoding="utf-8"))
                if int(meta.get("solid_cells", 0)) <= 0:
                    raise RuntimeError(
                        "LBM3D: модель не попала в сетку туннеля (solid_cells=0). "
                        f"bbox модели {meta.get('model_bbox')}, тоннель {meta.get('bounds')}."
                    )
                field_digest = None
                vtk_digest = None
                field_path = td / "field.json"
                vtk_path = td / "velocity.vtk"
                if field_path.exists():
                    field_digest = pr.cache.put_blob(field_path.read_bytes(), "json", kind="cfd-field", meta={"solver": solver_name, "part": part, "dx": meta.get("dx")})
                if vtk_path.exists():
                    vtk_digest = pr.cache.put_blob(vtk_path.read_bytes(), "vtk", kind="cfd-vtk", meta={"solver": solver_name, "part": part})
                if not isinstance(particles, list) or len(particles) == 0:
                    raise RuntimeError(f"{solver_name} вернул пустой playback (frames={len(particles) if isinstance(particles, list) else type(particles).__name__}). Проверь STL/деталь.")
                engine_solver = str(meta.get("solver") or "lbm3d-d3q19")
                playback = {"kind": "cfd3d", "solver": engine_solver, "mode": "lbm3d-navier-stokes", "engine": solver_name, "part": part, "pose": pose_norm, "tunnel": tunnel, "bounds": bounds, "meta": meta, "frames": particles}
                pd = pr.cache.put_blob(_json.dumps(playback).encode("utf-8"), "json", kind="cfd3d-playback", meta={"part": part, "engine": solver_name})
                pp = meta.get("pressure_proxy") or {}
                elapsed = meta.get("elapsed_sec")
                report = (
                    f"3D LBM ({engine_solver}"
                    + (f", {elapsed:.0f} c" if isinstance(elapsed, (int, float)) else "")
                    + f"): parts={part or 'all'} ({pose_norm}), "
                    f"тоннель {L:.0f}x{W:.0f}x{H:.0f} мм, сетка {meta.get('nx')}x{meta.get('ny')}x{meta.get('nz')} (dx={meta.get('dx'):.2f} мм), "
                    f"ячеек модели={meta.get('solid_cells')}, шагов={meta.get('steps')}, кадров={len(particles)}; "
                    f"давление: перед моделью={float(pp.get('front_face', 0.0)):.4f}, позади={float(pp.get('downstream', 0.0)):.4f} "
                    f"(перепад {float(pp.get('delta_front_minus_downstream', 0.0)):.4f})."
                )
                _write_cfd_progress(progress_path, {
                    "phase": "done", "engine": solver_name, "percent": 100,
                    "step": total_steps, "steps": total_steps,
                    "message": "Готово",
                })
                return {
                    "ok": True,
                    "frames": len(particles),
                    "mode": "lbm3d-navier-stokes",
                    "solver": solver_name,
                    "part": part,
                    "pose": pose_norm,
                    "tunnel": tunnel,
                    "bounds": bounds,
                    "config": str(cfg_path.relative_to(pr.root)),
                    "playback": {"url": f"/obj/{pd}.json", "kind": "cfd3d"},
                    "field": ({"url": f"/obj/{field_digest}.json"} if field_digest else None),
                    "vtk": ({"url": f"/obj/{vtk_digest}.vtk"} if vtk_digest else None),
                    "meta": meta,
                    "assumes": [
                        f"3D D3Q19 LBM solver ({engine_solver}; incompressible Navier-Stokes approximation).",
                        "Voxelized STL obstacle inside the tunnel box, uniform grid, bounce-back walls, velocity inlet / pressure outlet.",
                        *(["XLB engine: BGK collision via JAX CPU backend in tools/xlb-lbm/.venv."] if solver_name == "xlb3d" else []),
                        "Grid is coarse and lattice units are not physical m/s: visualization / engineering preview quality, not certified CFD.",
                    ],
                    "events": [{"t": "cfd.result", "url": f"/obj/{pd}.json", "frames": len(particles)}],
                    "report": report,
                }

        try:
            if solver_name in ("lbm3d", "xlb3d"):
                result = run_lbm3d()
                try:
                    import json as _json, time as _time
                    from pathlib import Path as _Path
                    with _Path(r"C:\Temp\datum-cfd.log").open("a", encoding="utf-8") as _f:
                        _f.write(_json.dumps({
                            "ts": _time.time(), "op": "cfd_sim.result", "solver": solver_name,
                            "mode": result.get("mode"), "frames": result.get("frames"),
                            "playback": (result.get("playback") or {}).get("url"),
                            "field": (result.get("field") or {}).get("url"),
                            "meta": result.get("meta"),
                        }, ensure_ascii=False) + "\n")
                except Exception:
                    pass
                try:
                    if hasattr(pr.cache, "append_history"):
                        pr.cache.append_history("cfd_sim", {"part": part, "solver": solver_name, "mode": result.get("mode")}, {"playback": result.get("playback", {}).get("url")})
                except Exception:
                    pass
                return result
            if solver_name == "synthetic":
                record, mode, assumptions = run_synthetic()
            elif solver_name == "lbm2d":
                if not part:
                    raise RuntimeError("LBM2D требует выбранную деталь (part).")
                record, mode, assumptions = run_lbm2d()
            elif solver_name == "potential2d":
                if not part:
                    raise RuntimeError("Potential2D требует выбранную деталь (part).")
                record, mode, assumptions = run_potential2d()
            elif solver_name == "auto":
                if part:
                    try:
                        record, mode, assumptions = run_lbm2d()
                    except Exception as e:
                        assumptions = [f"LBM2D fallback: {e}"]
                        record, mode, a2 = run_synthetic(); assumptions += a2
                else:
                    record, mode, assumptions = run_synthetic()
            else:
                raise RuntimeError(f"Неизвестный solver: {solver_name}")
        except Exception as e:
            # Log the real error
            try:
                import json as _json, time as _time
                from pathlib import Path as _Path
                with _Path(r"C:\Temp\datum-cfd.log").open("a", encoding="utf-8") as _f:
                    _f.write(_json.dumps({"ts": _time.time(), "op": "cfd_sim.error", "solver": solver_name, "part": part, "error": str(e)}, ensure_ascii=False) + "\n")
            except Exception:
                pass
            # For explicit 3D solvers, don't hide the error behind synthetic fallback.
            if solver_name in ("lbm3d", "xlb3d"):
                try:
                    _write_cfd_progress(_cfd_progress_file(pr.root), {
                        "phase": "error", "engine": solver_name, "percent": 100,
                        "message": str(e)[:300],
                    })
                except Exception:
                    pass
                raise
            assumptions.append(f"Fallback to synthetic preview: {e}")
            record, mode, a2 = run_synthetic(); assumptions += a2

        playback = {"kind": "cfd", "frames": record, "dt": dt, "mode": mode, "solver": solver_name, "part": part, "tunnel": tunnel, "assumes": assumptions}
        pdata = json.dumps(playback, ensure_ascii=False).encode("utf-8")
        pd = pr.cache.put_blob(pdata, "json", kind="cfd-playback", meta={"frames": n, "kind": "cfd", "mode": mode})
        return {"ok": True, "frames": n, "seconds": round(n * dt, 3), "mode": mode, "solver": solver_name, "part": part, "tunnel": tunnel, "config": str(cfg_path.relative_to(pr.root)), "playback": {"url": f"/obj/{pd}.json"}, "events": [{"t": "cfd.result", "url": f"/obj/{pd}.json", "frames": n}], "report": f"Flow playback ({mode}, solver={solver_name}): {n} кадров; config cfd/tunnel.json; playback /obj/{pd}.json"}

    # ВАЖНО: run() содержит многоминутный subprocess.run решателя. Прямой вызов
    # в async-функции блокировал бы цикл событий сервера: все остальные запросы
    # окна (включая part_place от манипулятора) вставали в очередь и применялись
    # пачкой в момент завершения расчёта — это выглядело как «сброс поворота».
    import asyncio
    return await asyncio.to_thread(_guard, run)


@op("cfd_progress", cli_name="cfd-progress", group="cfd", isolate=False,
    title="Прогресс CFD-расчёта",
    summary="Текущая фаза и процент выполнения последнего/идущего расчёта аэротрубы (читает файл состояния).")
async def cfd_progress(project: Project) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        path = _cfd_progress_file(pr.root)
        if not path.exists():
            return {"ok": True, "running": False, "phase": "idle", "percent": 0}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return {"ok": True, "running": False, "phase": "unknown", "percent": 0}
        phase = str(data.get("phase") or "")
        data["ok"] = True
        data["running"] = phase not in ("done", "error")
        data.setdefault("percent", 0 if phase != "done" else 100)
        return data

    return _guard(run)
