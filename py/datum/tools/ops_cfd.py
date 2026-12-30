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
             "Если задана деталь, строит 2D LBM-preview по сечению детали; иначе синтетический preview."))
async def cfd_sim(
    project: Project,
    part: Annotated[str | None, Arg(help="Деталь для обтекания (берётся сечение XY по середине Z)")] = None,
    frames: Annotated[int, Arg(help="Количество кадров")] = 24,
    gamma: Annotated[float, Arg(help="Циркуляция (synthetic режим)")] = 2.0,
    alpha: Annotated[float, Arg(help="Сжатие/втяжка (synthetic режим)")] = 0.5,
    nu: Annotated[float, Arg(help="Вязкость (synthetic режим)")] = 0.02,
    tunnel_length_mm: Annotated[float, Arg(help="Длина туннеля, мм")] = 600.0,
    tunnel_width_mm: Annotated[float, Arg(help="Ширина туннеля, мм")] = 200.0,
    tunnel_height_mm: Annotated[float, Arg(help="Высота туннеля, мм")] = 200.0,
    inlet_mps: Annotated[float, Arg(help="Скорость на входе, м/с")] = 10.0,
) -> dict[str, Any]:
    def run():
        pr = open_project(project)
        n = max(4, min(int(frames), 120))
        dt = 0.05
        tunnel = {"length": float(tunnel_length_mm), "width": float(tunnel_width_mm), "height": float(tunnel_height_mm), "inlet_mps": float(inlet_mps)}
        cfg_path = Path(pr.root) / "cfd" / "tunnel.json"
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        cfg_path.write_text(json.dumps({"tunnel": tunnel, "flow": {"gamma": gamma, "alpha": alpha, "nu": nu, "frames": n, "part": part}}, ensure_ascii=False, indent=2), encoding="utf-8")

        record = []
        mode = "synthetic-preview"
        assumptions = ["Synthetic preview flow (not CFD over project geometry).", "Tunnel config is stored but not yet used by a real solver."]

        if part:
            try:
                from datum.geom.measure import section_xy
                from shapely.geometry import Polygon, MultiPolygon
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
                # bounds around section + tunnel margin
                if sec.is_empty:
                    raise RuntimeError("сечение пустое")
                sx0, sy0, sx1, sy1 = sec.bounds
                pad_x = max((sx1-sx0)*1.5, 20.0)
                pad_y = max((sy1-sy0)*1.5, 20.0)
                bounds = (sx0-pad_x, sy0-pad_y, sx1+pad_x, sy1+pad_y)
                nxg, nyg = 180, 84
                mask = _rasterize_obstacle(sec, bounds, nxg, nyg)
                sim_frames = _lbm2d_frames(mask, frames=n, inlet=max(0.01, min(float(inlet_mps)/100.0, 0.2)))
                for k, (speed, _ux, _uy) in enumerate(sim_frames):
                    png = _frame_png_lbm(speed, mask, k, tunnel, part)
                    digest = pr.cache.put_blob(png, "png", kind="cfd-frame", meta={"frame": k, "solver": "lbm2d", "part": part})
                    record.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
                mode = "lbm2d-section-preview"
                assumptions = [
                    "2D LBM preview on XY section (not full 3D Navier-Stokes).",
                    "Obstacle is taken from the selected part section at mid-Z.",
                    "Visualization solver, not a validated engineering CFD result.",
                ]
            except Exception as e:
                # fallback to synthetic
                assumptions.append(f"Fallback to synthetic preview: {e}")
                record = []
                mode = "synthetic-preview"

        if not record:
            particles = [(-0.5 + (i % 20) / 19.0, -0.3 + (i // 20) / 15.0 * 0.6) for i in range(320)]
            for k in range(n):
                png = _frame_png_preview(particles, gamma, alpha, nu, k, tunnel)
                digest = pr.cache.put_blob(png, "png", kind="cfd-frame", meta={"frame": k, "solver": "preview-vortex"})
                record.append({"t": round(k * dt, 4), "url": f"/obj/{digest}.png"})
                advanced = []
                for x, z in particles:
                    ux, uz = _vortex_uv(x, z, gamma, alpha, nu)
                    nxp, nzp = x + dt * ux, z + dt * uz
                    if not (-0.5 <= nxp <= 0.5 and -0.3 <= nzp <= 0.3):
                        nxp, nzp = -0.5, (z + 0.3) % 0.6 - 0.3
                    advanced.append((nxp, nzp))
                particles = advanced

        playback = {"kind": "cfd", "frames": record, "dt": dt, "mode": mode, "part": part, "tunnel": tunnel, "assumes": assumptions}
        pdata = json.dumps(playback, ensure_ascii=False).encode("utf-8")
        pd = pr.cache.put_blob(pdata, "json", kind="cfd-playback", meta={"frames": n, "kind": "cfd", "mode": mode})
        return {"ok": True, "frames": n, "seconds": round(n * dt, 3), "mode": mode, "part": part, "tunnel": tunnel, "config": str(cfg_path.relative_to(pr.root)), "playback": {"url": f"/obj/{pd}.json"}, "events": [{"t": "cfd.result", "url": f"/obj/{pd}.json", "frames": n}], "report": f"Flow playback ({mode}): {n} кадров; config cfd/tunnel.json; playback /obj/{pd}.json"}
    return _guard(run)
