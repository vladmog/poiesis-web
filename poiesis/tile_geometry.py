"""Plan registration marks and fit rigid machine poses in canvas inches.

The rough-placement tolerance bounds the displacement of the machine's center.
Every point in the inset footprint remains reachable under that translation
and rotation about the center, including the full length of a registration mark.
"""
from collections import Counter, deque
from itertools import combinations
from math import atan2, ceil, cos, degrees, dist, hypot, isfinite, radians, sin, sqrt

from .registration import PlotterPose


CROSS_ARM = 0.06
_MARK_SPACING = 0.20
_MAX_STATIONS = 256


def _rectangle(box):
    if len(box) != 4 or not all(isfinite(v) for v in box) or box[2] < box[0] or box[3] < box[1]:
        raise ValueError("Choose a finite canvas rectangle.")
    return tuple(box)


def _axis(low, high, travel, inset):
    usable = travel - 2*inset
    # The overlap after both rough-placement margins are removed must still
    # accommodate a third check mark off the shared edge.
    overlap = max(.45, .12*usable)
    if usable <= overlap + _MARK_SPACING:
        raise ValueError("Placement tolerance leaves too little reachable travel. Reduce the tolerance.")
    extra = max(0., high-low-usable)
    count = 1 + ceil(extra / (usable-overlap))
    if count > _MAX_STATIONS:
        raise ValueError("This drawing would take too many plotter positions.")
    if count == 1:
        return [(low + high - travel)/2]
    return [low-inset + i*extra/(count-1) for i in range(count)]


def _ticks(origins, travel, inset, limits):
    first, last = origins[0]+inset, origins[-1]+travel-inset
    if limits:
        first = max(first, limits[0]+CROSS_ARM+.02)
        last = min(last, limits[1]-CROSS_ARM-.02)
    ticks = [first, *((a+b+travel)/2 for a,b in zip(origins, origins[1:])), last]
    if any(b-a < _MARK_SPACING for a,b in zip(ticks,ticks[1:])):
        raise ValueError("The sheet is too narrow for distinct registration marks. Add a removable backing margin.")
    return ticks


def _capture_order(ids, marks):
    """Two distant initial targets, then the best independent check."""
    if len(ids) < 3:
        return list(ids)
    a,b = max(combinations(ids,2), key=lambda pair:dist(marks[pair[0]],marks[pair[1]]))
    remaining = [key for key in ids if key not in (a,b)]
    ax,ay = marks[a]
    bx,by = marks[b]
    c = max(remaining,key=lambda k:abs((bx-ax)*(marks[k][1]-ay)-(by-ay)*(marks[k][0]-ax)))
    return [a,b,c,*(key for key in remaining if key!=c)]


def plan_tiles(bounds, travel, translation=.35, angle_deg=3., sheet=None):
    """Create a regular coverage grid with shared seam landmarks.

    Nominal origins are machine (0,0) on the canvas. Rows snake for the marking
    pass. Four widely spread page landmarks per drawing footprint and one check
    mark per seam are shared across neighbors, including on returning rows.
    """
    l,t,r,b = _rectangle(bounds)
    if len(travel)!=2 or any(not isfinite(v) or v<=0 for v in travel):
        raise ValueError("Plotter travel must be positive and finite.")
    if not isfinite(translation) or translation<0 or not isfinite(angle_deg) or not 0<=angle_deg<=45:
        raise ValueError("Choose a nonnegative placement tolerance and a rotation from 0 to 45 degrees.")
    sheet = _rectangle(sheet) if sheet is not None else None
    if sheet and (l<sheet[0]-1e-6 or t<sheet[1]-1e-6 or r>sheet[2]+1e-6 or b>sheet[3]+1e-6):
        raise ValueError("The selected sheet must contain the entire drawing.")
    width,height = travel
    inset = translation + hypot(width,height)*sin(radians(angle_deg)/2) + CROSS_ARM + .01
    xs = _axis(l,r,width,inset)
    ys = _axis(t,b,height,inset)
    if len(xs)*len(ys)>_MAX_STATIONS:
        raise ValueError("This drawing would take too many plotter positions.")
    xt = _ticks(xs,width,inset,(sheet[0],sheet[2]) if sheet else None)
    yt = _ticks(ys,height,inset,(sheet[1],sheet[3]) if sheet else None)
    marks = {}
    keys = {}

    def marker(key,x,y):
        if key not in keys:
            keys[key] = f"M{len(keys)+1}"
            marks[keys[key]] = [x,y]
        return keys[key]

    tiles = []
    known = set()
    for row,y in enumerate(ys):
        for col in (reversed(range(len(xs))) if row%2 else range(len(xs))):
            x = xs[col]
            ids = [marker(("corner",i,j),xt[i],yt[j]) for i,j in
                   ((col,row),(col+1,row),(col+1,row+1),(col,row+1))]
            for i in (col,col+1):
                if 0<i<len(xs):
                    # offset by less than half the conservatively reachable overlap
                    offset = min((xs[i-1]+width-inset-xt[i])*.85, (xt[i+1]-xt[i])*.35)
                    ids.append(marker(("vertical",i,row),xt[i]+offset,(yt[row]+yt[row+1])/2))
            for j in (row,row+1):
                if 0<j<len(ys):
                    offset = min((ys[j-1]+height-inset-yt[j])*.85, (yt[j+1]-yt[j])*.35)
                    ids.append(marker(("horizontal",col,j),(xt[col]+xt[col+1])/2,yt[j]+offset))
            capture = _capture_order([k for k in ids if k in known],marks)
            tiles.append({"id":f"T{len(tiles)+1}", "row":row, "col":col, "origin":[x,y],
                          "corner_marks":ids[:4], "marks":_capture_order(ids,marks), "capture":capture,
                          "draw":[k for k in ids if k not in known]})
            known.update(ids)
    return {"bounds":[l,t,r,b],"travel":list(travel),"margin":inset,"translation":translation,
            "angle_deg":angle_deg,"sheet":sheet,"tiles":tiles,"marks":marks}


def _survey_neighbors(tiles):
    cells = {(tile["row"],tile["col"]):i for i,tile in enumerate(tiles)}
    return [sorted(cells[p] for p in ((r-1,c),(r+1,c),(r,c-1),(r,c+1)) if p in cells)
            for r,c in ((tile["row"],tile["col"]) for tile in tiles)]


def _survey_stops(tiles, required, neighbors):
    # Grow from the cheapest connection to any outstanding drawing stop.
    first = min(required)
    selected = {first}
    while not required.issubset(selected):
        queue = deque(sorted(selected))
        parent = dict.fromkeys(selected)
        while queue:
            here = queue.popleft()
            if here in required and here not in selected:
                break
            for nxt in neighbors[here]:
                if nxt not in parent:
                    parent[nxt] = here
                    queue.append(nxt)
        else:
            raise ValueError("There is no connected sequence of survey placements.")
        while here not in selected:
            selected.add(here)
            here = parent[here]

    # A station touching two sides of the connected survey can close a loop
    # using a single extra placement. Prefer loops connecting the longest
    # independent chains. Limit extra stops so sparse sheets stay sparse.
    backbone = selected.copy()
    closure_budget = (len(selected)+2)//5
    for _ in range(closure_budget):
        best = None
        for candidate,adjacent in enumerate(neighbors):
            links = [n for n in adjacent if n in backbone]
            if candidate in selected or len(links)<2:
                continue
            detour = 0
            for start in links[:-1]:
                distances = {start:0}
                queue = deque([start])
                while queue:
                    here = queue.popleft()
                    for nxt in neighbors[here]:
                        if nxt in selected and nxt not in distances:
                            distances[nxt] = distances[here]+1
                            queue.append(nxt)
                detour = max(detour,*(distances[n] for n in links))
            score = (detour,len(links),-candidate)
            if best is None or score>best[0]:
                best = (score,candidate)
        if best is None:
            break
        selected.add(best[1])

    order = [first]
    pending = selected-{first}
    frontier = set(neighbors[first]) & pending
    while pending:
        previous = tiles[order[-1]]
        def distance_to_previous(i):
            tile = tiles[i]
            return abs(previous["row"]-tile["row"])+abs(previous["col"]-tile["col"]), i
        nxt = min(frontier,key=distance_to_previous)
        order.append(nxt)
        pending.remove(nxt)
        frontier.discard(nxt)
        frontier.update(pending.intersection(neighbors[nxt]))
    return order


def prune_survey(plan, drawing_stops):
    """Connect the selected drawing stops using face-adjacent survey positions.

    Shortest connector paths share already-kept bridges. Up to about one
    extra station per five retained positions may add independent observations
    on a return loop. This is a bounded heuristic for setup effort and drift;
    the drawing cover and all original footprint coordinates are preserved.
    Return the new grid and the original drawing route in its new indices.
    """
    tiles = plan["tiles"]
    drawing = list(dict.fromkeys(drawing_stops))
    required = set(drawing)
    if not required or any(type(i) is not int or not 0<=i<len(tiles) for i in required):
        raise ValueError("Choose valid drawing placements before planning the survey.")
    if len(required)==len(tiles):
        return plan,drawing
    order = _survey_stops(tiles,required,_survey_neighbors(tiles))
    uses = Counter(k for i in order for k in tiles[i]["marks"])
    mapping, marks, pruned = {}, {}, []
    for i in order:
        tile = tiles[i]
        corners = set(tile["corner_marks"]) if i in required else set()
        keep = [k for k in tile["marks"] if uses[k]>1 or k in corners]
        seen = [mapping[k] for k in keep if k in mapping]
        new = []
        for k in keep:
            if k not in mapping:
                key = f"M{len(mapping)+1}"
                mapping[k] = key
                marks[key] = plan["marks"][k]
                new.append(key)
        ids = [mapping[k] for k in keep]
        pruned.append({**tile,"id":f"T{len(pruned)+1}","marks":_capture_order(ids,marks),
                       "corner_marks":[mapping[k] for k in tile["corner_marks"] if k in keep],
                       "capture":_capture_order(seen,marks),"draw":new})
    reindex = {old:new for new,old in enumerate(order)}
    return {**plan,"tiles":pruned,"marks":marks},[reindex[i] for i in drawing]


def _pose(pose):
    return PlotterPose(x=pose["x"],y=pose["y"],angle=pose["angle"])


def to_world(pose, point):
    return _pose(pose).to_canvas(point)


def to_machine(pose, point):
    return _pose(pose).to_machine(point)


def _mean(points):
    return (sum(p[0] for p in points)/len(points),sum(p[1] for p in points)/len(points))


def fit_pose(world_points, machine_points):
    """Least-squares rigid pose mapping captures to known canvas marks.

    Return RMS and maximum correspondence errors in inches. Two samples alone
    cannot check absolute pose; after a pen-up third-point check the caller
    can reject mismatches or repeat the capture using these residuals.
    """
    if len(world_points)!=len(machine_points) or len(world_points)<2:
        raise ValueError("Capture at least two corresponding marks.")
    if any(len(p)!=2 or not all(isfinite(v) for v in p) for points in (world_points,machine_points) for p in points):
        raise ValueError("Registration coordinates must be finite.")
    wx,wy = _mean(world_points)
    mx,my = _mean(machine_points)
    dot = cross = 0.
    for (u,v),(x,y) in zip(machine_points,world_points):
        dot += (u-mx)*(x-wx)+(v-my)*(y-wy)
        cross += (u-mx)*(y-wy)-(v-my)*(x-wx)
    if hypot(dot,cross)<1e-10 or max(dist((mx,my),p) for p in machine_points)<.03:
        raise ValueError("The captured marks are too close together to establish an orientation.")
    a = atan2(cross,dot)
    pose = PlotterPose(wx-cos(a)*mx+sin(a)*my, wy-sin(a)*mx-cos(a)*my, degrees(a))
    errors = [dist(pose.to_canvas(m),w) for w,m in zip(world_points,machine_points)]
    return {**vars(pose),"rms":sqrt(sum(e*e for e in errors)/len(errors)),"max_error":max(errors)}


def _linear_step(equations, size):
    """Solve the sparse linearized least squares by preconditioned CG.

    Each equation touches at most two stations. Keeping these short rows
    avoids a quadratic-size matrix on long sheets.
    """
    rhs = [0.] * size
    diagonal = [0.] * size
    for terms, rhs_value, weight in equations:
        for index, value in terms:
            rhs[index] += weight * value * rhs_value
            diagonal[index] += weight * value * value
    if any(d < 1e-12 for d in diagonal):
        raise ValueError("Registration network has unconstrained stations.")
    solution = [0.] * size
    residual = rhs.copy()
    direction = [v/d for v,d in zip(residual,diagonal)]
    magnitude = sum(v*p for v,p in zip(residual,direction))
    stop = max(1e-20, magnitude*1e-15)
    for _ in range(min(1200,size*2)):
        if magnitude <= stop:
            break
        product = [0.] * size
        for terms, _, weight in equations:
            along = weight*sum(direction[i]*v for i,v in terms)
            for i,v in terms:
                product[i] += along*v
        denom = sum(i*j for i,j in zip(product,direction))
        if denom <= 0:
            break
        alpha = magnitude/denom
        for i in range(size):
            solution[i] += alpha*direction[i]
            residual[i] -= alpha*product[i]
        preconditioned = [v/d for v,d in zip(residual,diagonal)]
        next_mag = sum(a*b for a,b in zip(preconditioned,residual))
        direction = [v+(next_mag/magnitude)*p for v,p in zip(preconditioned,direction)]
        magnitude = next_mag
    return solution


def solve_network(plan, observations, first_pose=None):
    """Recover the map from measured crosshairs and their actual pen locations.

    The first machine pose defines the canvas frame. Minimize disagreement at
    every repeated landmark simultaneously, with independent equal-precision
    observations. Eliminating the unknown landmark coordinate from the sum of
    squares gives each pair in a k-observation landmark weight 1/k. Return
    the mark map, shared-coordinate residuals in millimeters and the indices
    of stations that can independently remeasure the worst discrepancy.
    """
    tiles = plan["tiles"]
    known = {}
    readings = {}
    poses = []  # world position of local pivot, yaw in radians
    for i,tile in enumerate(tiles):
        obs = observations.get(tile["id"],{})
        if any(k not in obs for k in tile["marks"]):
            raise ValueError("Measure all registration marks before closing the survey.")
        local = [obs[k] for k in tile["marks"]]
        if any(len(p)!=2 or not all(isfinite(v) for v in p) for p in local):
            raise ValueError("Invalid registration measurement.")
        nominal = {"x":tile["origin"][0],"y":tile["origin"][1],"angle":tile.get("angle",0.)}
        if i==0:
            pose = first_pose or nominal
        else:
            keys = [k for k in tile["marks"] if k in known]
            try:
                pose = fit_pose([known[k] for k in keys],[obs[k] for k in keys])
            except ValueError:
                # A bad shared reading must still reach residual diagnosis.
                # The nominal pose only initializes the network optimization.
                pose = nominal
        pivot = _mean(local)
        poses.append([*to_world(pose,pivot), radians(pose["angle"])])
        for key,p in zip(tile["marks"],local):
            known.setdefault(key,to_world(pose,p))
            readings.setdefault(key,[]).append((i,p[0]-pivot[0],p[1]-pivot[1]))

    converged = True
    for _ in range(12):
        equations = []
        positions = {}
        for key,samples in readings.items():
            mapped = []
            for i,u,v in samples:
                x,y,a = poses[i]
                rx,ry = cos(a)*u-sin(a)*v, sin(a)*u+cos(a)*v
                mapped.append((i,x+rx,y+ry,rx,ry))
            positions[key] = [(x,y) for _,x,y,_,_ in mapped]
            for (i,x,y,rx,ry),(j,s,t,sx,sy) in combinations(mapped,2):
                # Translation and rotation about each station's local pivot.
                x_terms, y_terms = [], []
                for index,vx,vy,sign in ((i,rx,ry,1.),(j,sx,sy,-1.)):
                    if index:
                        base=3*(index-1)
                        x_terms.extend(((base,sign),(base+2,-sign*vy)))
                        y_terms.extend(((base+1,sign),(base+2,sign*vx)))
                equations.extend(((x_terms,s-x,1/len(mapped)),(y_terms,t-y,1/len(mapped))))
        if not equations:
            break
        step = _linear_step(equations,3*(len(tiles)-1))
        if max(abs(v) for v in step)<1e-9:
            break
        for i in range(1,len(tiles)):
            poses[i] = [v+d for v,d in zip(poses[i],step[3*(i-1):3*i])]
    else:
        converged = False

    adjusted = {k:list(_mean(points)) for k,points in positions.items()}
    repeats = {k:[(read[0],dist(p,adjusted[k])) for read,p in zip(readings[k],points)]
               for k,points in positions.items() if len(points)>1}
    worst_mark = max(repeats, key=lambda k:max(e for _,e in repeats[k]), default=None)
    errors = [error for samples in repeats.values() for _,error in samples]
    # The first machine frame is the physical datum. Other stations which
    # saw the worst mark can be recaptured without redefining the sheet.
    candidates = sorted(((i,e) for i,e in repeats.get(worst_mark,[]) if i),
                        key=lambda pair: -pair[1])
    report = {"rms_error_mm":25.4*sqrt(sum(e*e for e in errors)/len(errors)) if errors else 0.,
              "max_error_mm":25.4*max(errors,default=0.), "shared_mark_count":len(repeats),
              "worst_mark":worst_mark, "converged":converged}
    return adjusted, report, [i for i,_ in candidates]


def adjust_network(plan, observations, first_pose=None, *, tolerance=None):
    adjusted, quality, _ = solve_network(plan,observations,first_pose)
    if not quality["converged"]:
        raise ValueError("The registration map did not converge. Recheck the measured marks.")
    if tolerance is not None and quality["max_error_mm"] > 25.4*tolerance:
        raise ValueError(f"Recheck {quality['worst_mark']}. Registration disagrees by {quality['max_error_mm']:.2f} mm.")
    return adjusted


def pose_quality(pose, world_points, travel, marking_sigma_in, allowed_error_in=None):
    """Worst local target RMS, first-order 2D independent isotropic model.

    Sigma is the per-axis uncertainty of a measured mark correspondence.
    Two translation parameters contribute 2*sigma²/n. Rotation contributes
    d²*sigma²/sum(r²) at a target distance d from the mark centroid.
    """
    if len(world_points)<2 or not isfinite(marking_sigma_in) or marking_sigma_in<=0:
        raise ValueError("Estimate registration precision using two or more marks and a positive measurement uncertainty.")
    if allowed_error_in is not None and pose["max_error"]>allowed_error_in:
        raise ValueError(f"Recheck the marks. The largest registration discrepancy is {pose['max_error']*25.4:.2f} mm.")
    center = _mean(world_points)
    spread = sum(dist(center,p)**2 for p in world_points)
    if spread < 1e-10:
        raise ValueError("Spread the registration marks farther apart.")
    width,height = travel
    d = max(dist(center,to_world(pose,p)) for p in ((0,0),(width,0),(width,height),(0,height)))
    return marking_sigma_in*sqrt(2/len(world_points) + d*d/spread)
