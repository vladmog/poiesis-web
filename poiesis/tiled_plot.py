"""Two-pass plot jobs. Stroke coordinates and registration coordinates are canvas inches."""
from itertools import combinations
from math import atan2, degrees, dist, fsum, isfinite
from . import planning, tile_geometry as geo, tile_ink as ink
from .geometry import bbox
from .registration import PlotterPose


def length(line):
    return fsum(dist(a,b) for a,b in zip(line,line[1:]))


def thumbnail(lines, budget=1400):
    """A bounded overview only. Never use the thumbnail for planning or driving."""
    stride = max(1, (len(lines)+budget//5-1)//(budget//5))
    chosen = lines[::stride]
    limit = max(2,budget//max(1,len(chosen)))
    return [line if len(line)<=limit else [line[round(i*(len(line)-1)/(limit-1))] for i in range(limit)]
            for line in chosen]


def freeze(project, items, scope_area=None):
    if scope_area and project.areas.area_excluded(scope_area):
        raise ValueError("This region is excluded from plotting.")
    frozen, papers = [], set()
    for art, quad, _ in items:
        _, lines = planning.placed_paths(art, quad, project.path, project.areas, scope_area)
        if not lines:
            continue
        frozen.extend(line for line in lines if len(line) >= 2)
        ancestry = (project.areas.get(key) for key in [art.area, *project.areas.ancestors(art.area)])
        paper = next((a for a in ancestry if a.kind=="paper" or (a.kind is None and a.parent is None)), None)
        papers.add(paper.id if paper else None)
    if not frozen:
        raise ValueError("The selection has no enabled pen strokes.")
    sheet=None
    if len(papers)==1 and None not in papers:
        sheet=project.areas.resolve_checked(papers.pop())
    return frozen,sheet


def make_plan(paths, sheet, travel, tolerance, angle):
    frame=PlotterPose()
    limits=None
    if sheet:
        a,b,_,_=sheet
        frame=PlotterPose(*a,degrees(atan2(b[1]-a[1],b[0]-a[0])))
        corners=[frame.to_machine(p) for p in sheet]
        if max(abs(corners[2][0]-corners[1][0]),abs(corners[2][1]-corners[3][1]),abs(corners[3][0]))<1e-5:
            limits=bbox([corners])
        else:
            frame=PlotterPose()
    local=bbox(frame.machine_paths(paths))
    plan=geo.plan_tiles(local,travel,tolerance,angle,sheet=limits)
    for tile in plan['tiles']:
        tile['origin']=frame.to_canvas(tile['origin'])
        tile['angle']=frame.angle
    plan['marks']={k:frame.to_canvas(p) for k,p in plan['marks'].items()}
    plan['bounds']=bbox(paths)
    plan['sheet']=sheet
    draw_stops = ink.drawing_route(paths, [nominal(t) for t in plan["tiles"]], travel, margin=plan["margin"])
    plan, mapped_route = geo.prune_survey(plan, draw_stops)
    plan["planned_route"] = mapped_route
    if sheet and limits is None:
        # For skew stock, verify the complete marks against its actual perimeter.
        from .areas import express_within
        for x,y in plan['marks'].values():
            h=geo.CROSS_ARM
            uv=express_within(sheet,[(x-h,y),(x+h,y),(x,y-h),(x,y+h)])
            if any(c<0 or c>1 for p in uv for c in p):
                raise ValueError("The registration marks need more material around this selection.")
    return plan


def nominal(tile):
    return {'x':tile['origin'][0],'y':tile['origin'][1],'angle':tile.get('angle',0.)}


def tile(job):
    return job['tiles'][job['index']]


def required(job):
    if job.get("survey_recheck"):
        return tile(job)["marks"]
    if job.get("landmark_mode"):
        return list(job["alternatives"])
    return tile(job)['capture' if job['phase']=='survey' else 'marks']


def predicted_mark(job, mark):
    locations = {**job["marks"], **job.get("alternatives", {})}
    pose = job["pose"] or nominal(tile(job))
    # One point supplies translation while the planned rail supplies yaw.
    if not job["pose"] and len(job["captures"]) == 1:
        first, measured = next(iter(job["captures"].items()))
        mapped = geo.to_world(pose, measured)
        pose = {**pose, "x": pose["x"] + locations[first][0] - mapped[0],
                        "y": pose["y"] + locations[first][1] - mapped[1]}
    return geo.to_machine(pose, locations[mark])


def later_tiles(job):
    route=job['route']
    return [job['tiles'][i] for i in route[route.index(job['index'])+1:]]


def reserved(job):
    return {m for t in later_tiles(job) for m in t['marks']}


def mark_paths(job):
    if job.get("survey_recheck"):
        return []
    lines=[]
    for m in tile(job)['draw']:
        x,y=job['marks'][m]
        a=geo.CROSS_ARM
        lines.extend([[(x-a,y),(x+a,y)],[(x,y-a),(x,y+a)]])
    return lines


def ledger_key(job):
    return 'mark_done' if job['phase']=='survey' else 'done'


def compute(job,paths):
    """Validate observed pose and compute the exact candidate before offering Run."""
    if job['stage'] in ('running','review') or job['phase']=='done':
        return []
    needed=required(job)
    captures=job['captures']
    locations={**job['marks'], **job.get('alternatives', {})}
    pose=job['pose']
    recheck = job.get("survey_recheck")
    job['issue']=recheck["message"] if recheck else ''
    if len(captures)>=2:
        try:
            worlds=[locations[k] for k in captures]
            pose=geo.fit_pose(worlds,list(captures.values()))
            pose["estimated_error_mm"]=25.4*geo.pose_quality(pose,worlds,job["travel"],.01)
        except ValueError as exc:
            job.update(pose=None,stage='align',issue=str(exc))
            return []
        job['pose']=pose
    use_landmarks=job.get("landmark_mode",False) and not recheck
    enough=len(captures)>=3 if use_landmarks else all(k in captures for k in needed)
    if not pose or not enough:
        job['stage']='align'
        return []
    rotation_error=abs((pose['angle']-nominal(tile(job))['angle']+180)%360-180)
    if rotation_error > max(15,job['angle_deg']+5):
        job.update(stage="align",issue="The measured orientation differs from the suggested rail. Check the mark identities and plotter direction.")
        return []
    if recheck:
        # The estimated map can be the very thing that is wrong. Submit the
        # fresh independent readings to the full network before judging them.
        job.update(stage='complete',issue='')
        return []
    if pose.get('max_error',0)>job['error_limit']:
        job.update(stage='align',issue='The marks disagree by %.2f mm. Recapture the displaced mark.'%(pose['max_error']*25.4))
        return []
    if use_landmarks:
        # Three almost collinear picks give poor protection against a mistaken
        # landmark. Require a triangle with a useful cross-track extent.
        points=[locations[k] for k in captures]
        baseline=max(dist(a,b) for a,b in combinations(points,2))
        twice_area=max(abs((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]))
                       for a,b,c in combinations(points,3))
        if baseline<.25 or twice_area/baseline<.08:
            job.update(stage="align",issue="Capture a third landmark farther off the line between the first two.")
            return []
    travel=job['travel']
    if job['phase']=='survey':
        lines=mark_paths(job)
        for line in lines:
            for p in line:
                if not reachable(geo.to_machine(pose,p),travel):
                    job.update(stage='align',issue='A new crosshair is beyond travel. Move toward it and recapture the marks.')
                    return []
        runs=ink.allocate(lines,job['mark_done'],pose,travel)
    else:
        keepouts=[(*job['marks'][k],job['patch_radius']) for k in reserved(job)]
        poses=[nominal(t) for t in later_tiles(job)]
        runs=ink.allocate(paths,job['done'],pose,travel,keepouts,whole_stroke_poses=poses,margin=job['margin'])
        after=ink.commit(job['done'],runs)
        gaps=ink.uncovered(paths,after,poses,travel)
        if gaps:
            job.update(stage='align',issue='This placement leaves unfinished ink beyond the remaining stops. Move closer to the suggested footprint and realign.')
            return []
    job['stage']='ready' if runs else 'complete'
    return runs


def reachable(point,travel):
    return all(isfinite(p) and -1e-9<=p<=lim+1e-9 for p,lim in zip(point,travel))


def reset_pose(job):
    job.update(captures={},pose=None,stage='align',issue='')


def survey_measurements(job):
    # Retain the actual jogs. Newly drawn centers are known motor coordinates.
    # A recovered placement can use already-drawn ink as an auxiliary reference.
    return {k:job["captures"].get(k,geo.to_machine(job["pose"],job["marks"][k])) for k in tile(job)["marks"]}


def _finish_survey(job,paths):
    marks, quality, suspects = geo.solve_network(job,job["observations"],nominal(job["tiles"][0]))
    quality["limit_mm"] = 25.4*job["error_limit"]
    job["survey_quality"] = quality
    if not quality["converged"] or quality["max_error_mm"] > quality["limit_mm"]:
        # A discrepancy between two readings does not prove which is wrong.
        # If an independent repeat still disagrees, visit the other contributor.
        attempts = job.setdefault("survey_recheck_counts", {})
        index = min(suspects,key=lambda i:attempts.get(job["tiles"][i]["id"],0))
        station = job["tiles"][index]["id"]
        attempts[station] = attempts.get(station,0)+1
        mark = quality["worst_mark"]
        message = (f"Readings at {mark} disagree by {quality['max_error_mm']:.2f} mm. "
                   f"Return to {station} and recapture its marks.")
        reset_pose(job)
        job.update(index=index,issue=message,survey_measurements=None,landmark_mode=False,
                   survey_recheck={"station":station,"mark":mark,"attempt":attempts[station],"message":message})
        return
    route = job.get('planned_route') or ink.drawing_route(paths,[nominal(t) for t in job['tiles']],job['travel'],margin=job['margin'])
    job.update(marks=marks,phase='draw',index=route[0],route=route,survey_recheck=None)
    reset_pose(job)


def next_station(job,paths):
    if job['stage']!='complete':
        raise ValueError('Finish the current position first.')
    t=tile(job)
    if job['phase']=='survey':
        if job.get("survey_recheck"):
            measurements = {k:job["captures"][k] for k in t["marks"]}
        else:
            measurements = job.get('survey_measurements') or survey_measurements(job)
        job['observations'][t['id']]=measurements
        job.update(survey_measurements=None,mark_done={})
        if job.get("survey_recheck") or job['index']+1==len(job['tiles']):
            _finish_survey(job,paths)
            return
        job['index']+=1
    elif not ink.remaining(paths,job['done']):
        job.update(phase='done',stage='complete')
        return
    else:
        future=later_tiles(job)
        if not future:
            raise ValueError('There is unfinished ink outside the last placement.')
        job['index']=job['route'][job['route'].index(job['index'])+1]
    reset_pose(job)


def partial(runs, mm):
    lengths=[length(r['path']) for r in runs]
    total=sum(lengths)
    if not isfinite(mm) or mm<0 or mm>total*25.4+1e-6:
        raise ValueError('Choose a point on the interrupted batch.')
    left=mm/25.4
    result=[]
    for r,size in zip(runs,lengths):
        if left<=0:
            break
        if left>=size-1e-10:
            result.append(r)
            left-=size
        else:
            result.append({**r,'end':r['start']+(r['end']-r['start'])*left/size})
            break
    return result
