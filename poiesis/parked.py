"""Determine which document owners are wholly outside the registered bed."""


def touches_bed(points, travel, *, closed=True):
    """Separating-axis test for a convex frame (or a two-point stroke)."""
    if not points:
        return False
    w, h = travel
    bed = ((0, 0), (w, 0), (w, h), (0, h))
    if (max(p[0] for p in points) < -1e-9 or min(p[0] for p in points) > w+1e-9 or
            max(p[1] for p in points) < -1e-9 or min(p[1] for p in points) > h+1e-9):
        return False
    axes = []
    ends = points[1:] + points[:1] if closed else points[1:]
    for a, b in zip(points, ends):
        axes.append((a[1] - b[1], b[0] - a[0]))
    for dx, dy in axes:
        frame = [dx*x + dy*y for x, y in points]
        limits = [dx*x + dy*y for x, y in bed]
        if max(frame) < min(limits)-1e-9 or min(frame) > max(limits)+1e-9:
            return False
    return True


def parked_items(project, pieces, travel):
    machine = project.plotter_pose.to_machine
    areas = set()
    for area in project.areas.ordered():
        quad, _ = project.areas.try_resolve(area.id)
        if quad and not touches_bed(list(map(machine, quad)), travel):
            areas.add(area.id)
    drawings = set()
    for piece in pieces:
        frame = list(map(machine, piece["effect_quad"]))
        if touches_bed(frame, travel):
            continue
        # Stacks can move ink outside its original placement frame.
        if piece["plot_path_count"]:
            continue
        lines = project.plotter_pose.machine_paths(piece["polylines"])
        if any(touches_bed([a,b], travel, closed=False)
               for line in lines for a,b in zip(line,line[1:])):
            continue
        drawings.add(piece["artwork"])
    # A parent edit can affect children anywhere, including detached children.
    locked = {a.area for a in project.artworks.ordered() if a.id not in drawings and a.area}
    locked.update(a.id for a in project.areas.ordered() if a.id not in areas)
    for aid in locked:
        areas.discard(aid)
        areas.difference_update(project.areas.ancestors(aid))
    return {"areas": sorted(areas), "artworks": sorted(drawings)}
